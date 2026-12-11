import { createPlayHistory, PlayHistoryError, readPlayIndex, PLAY_HISTORY_INDEX } from './play-history.js';
import { createHistoryLock, HISTORY_FILE_TIMEOUT } from './play-storage-lock.js';

const readMethods = ['listCharacters', 'listRounds', 'getRound', 'createRoundReader', 'listFavorites', 'getFavorite',
    'getFavoriteWindow', 'getChatPreview', 'getChatSearch', 'createChatDirectoryReader', 'getChatWindow', 'getChatMetadata', 'getMessageBody', 'getChat'];
export const playHistoryMethods = [...readMethods, 'begin', 'saveResult', 'editPrompt', 'editResult', 'renameCharacter',
    'addFavorite', 'addManualFavorite', 'editFavorite', 'removeFavorite', 'removePrompt', 'removeReply',
    'listChats', 'createBranch', 'setMessageVersion', 'renameChat', 'editMessage', 'removeMessage', 'truncateChat', 'deleteChat',
    'addChatFavorite', 'syncChatFavorite', 'setMessagesHidden', 'setUserIdentity', 'ensureChat'];
const workerVersion = 18;
const BACKUP_FILE_NAMES = new Map([
    ['teahouse-play-index.json', 'teahouse-play-index.backup.json'],
    ['teahouse-manuscripts.json', 'teahouse-manuscripts.backup.json'],
    ['teahouse-index.json', 'teahouse-index.backup.json'],
]);
const RESILIENT_BACKUP_TARGETS = new Set([
    PLAY_HISTORY_INDEX,
    'teahouse-manuscripts.json',
    'teahouse-index.json',
]);

function encodeBase64Text(text) {
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 8192) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    }
    return btoa(binary);
}

function isUnsupportedHostWriteError(body) {
    return /web host does not support/i.test(String(body ?? ''));
}

function createHostReadOnlyError(cause) {
    const error = new Error('当前环境（Web Host 预览模式）不支持写入本地文件，已切换为只读降级模式。',
        cause ? { cause } : undefined);
    error.code = 'host_read_only';
    return error;
}

function raceWithTimeout(promise, timeoutMs, message = `文件写入超时（${timeoutMs}ms）`) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            reject(new DOMException(message, 'TimeoutError'));
        }, timeoutMs);
        timer?.unref?.();
        promise.then(
            value => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(value);
            },
            error => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                reject(error);
            },
        );
    });
}

export function backupFileName(name) {
    const mapped = BACKUP_FILE_NAMES.get(name);
    if (mapped) return mapped;
    return name.endsWith('.json') ? name.slice(0, -5) + '.backup.json' : name + '.backup.json';
}

export async function readJsonTextWithBackup(readFile, name, validate, onWarning) {
    const primaryText = await readFile(name);
    let primaryError = null;
    if (primaryText !== null) {
        try {
            const parsed = JSON.parse(primaryText);
            if (validate) validate(parsed);
            return primaryText;
        } catch (error) {
            primaryError = error;
        }
    }
    const backup = backupFileName(name);
    let backupText = null;
    try {
        backupText = await readFile(backup);
    } catch {
        if (primaryError) throw primaryError;
        return null;
    }
    if (backupText !== null) {
        try {
            const parsed = JSON.parse(backupText);
            if (validate) validate(parsed);
            onWarning?.(`主文件 ${name} 损坏或缺失，已从备份副本 ${backup} 恢复`, primaryError ?? new Error('主文件不存在'));
            return backupText;
        } catch {
            if (primaryError) throw primaryError;
            return null;
        }
    }
    if (primaryError) throw primaryError;
    return null;
}

export function createPlayCleanup() {
    const tasks = [];
    let running = false;
    async function drain() {
        if (running) return;
        running = true;
        try {
            while (tasks.length) {
                const { names, removeFile, onWarning, operation } = tasks.shift();
                for (const name of names) {
                    try { await removeFile(name); }
                    catch (error) { onWarning?.(operation, error); }
                }
            }
        } finally { running = false; }
    }
    return (names, removeFile, onWarning, operation) => {
        if (!names.length) return;
        if (tasks.length >= 64) { onWarning?.(operation, new Error('清理队列已满')); return; }
        tasks.push({ names: [...names], removeFile, onWarning, operation });
        void drain();
    };
}

// Shared by the page and the HTTP worker. A timeout includes reading the body.
export function createPlayFiles(getHeaders, beforeWrite = async () => {}) {
    async function checkResponse(response) {
        if (!response.ok) {
            const text = await response.text();
            throw new Error(`HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}${text ? `\n${text}` : ''}`);
        }
    }
    async function mutate(url, body) {
        await beforeWrite();
        const response = await fetch(url, { method: 'POST', headers: getHeaders(),
            body: JSON.stringify(body), signal: AbortSignal.timeout(HISTORY_FILE_TIMEOUT) });
        await checkResponse(response);
        await response.text();
    }
    return {
        async readFile(name) {
            const response = await fetch(`/user/files/${name}`, { cache: 'no-store', signal: AbortSignal.timeout(HISTORY_FILE_TIMEOUT) });
            if (response.status === 404) return null;
            await checkResponse(response);
            return response.text();
        },
        async writeFile(name, text) {
            const bytes = new TextEncoder().encode(text);
            let binary = '';
            for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
            await mutate('/api/files/upload', { name, data: btoa(binary) });
        },
        removeFile: name => mutate('/api/files/delete', { path: `user/files/${name}` }),
    };
}

// The page fallback and the shared worker use the same HTTP lock and history
// rules. Reading files never opens the lock database or requires a worker.
export function createHttpPlayHistory(getHeaders, uuid, withLock = createHistoryLock(), onWarning, cleanup = createPlayCleanup()) {
    let check;
    return createPlayHistory({ ...createPlayFiles(getHeaders, () => check()), uuid, onWarning,
        enqueueCleanup: (names, operation) => {
            const headers = new Headers(getHeaders());
            cleanup(names, createPlayFiles(() => headers).removeFile, onWarning, operation);
        },
        withLock: (run, signal) => withLock(async assertOwner => {
            check = assertOwner;
            try { return await run(); }
            finally { check = null; }
        }, signal) });
}

export function createBrowserPlayHistory(ctx, diagnostics) {
    const onWarning = (operation, error) => diagnostics?.warn(operation, error);
    if (globalThis.navigator?.locks?.request) {
        const files = createPlayFiles(() => ctx().getRequestHeaders()), cleanup = createPlayCleanup();
        return createPlayHistory({ ...files, uuid: () => ctx().uuidv4(), onWarning,
            enqueueCleanup: (names, operation) => {
                const headers = new Headers(ctx().getRequestHeaders());
                cleanup(names, createPlayFiles(() => headers).removeFile, onWarning, operation);
            },
            withLock: (run, signal) => navigator.locks.request('teahouse-play-history', { signal }, run) });
    }
    const local = createHttpPlayHistory(() => ctx().getRequestHeaders(), () => ctx().uuidv4(), undefined, onWarning);
    let worker, connecting, ready, timer, workerUnavailable = typeof SharedWorker !== 'function';
    const pending = new Map();
    function fail(cause = new DOMException('演出记录后台保存未能在 5 秒内连接。', 'TimeoutError')) {
        onWarning('演出记录后台保存连接中断', cause);
        workerUnavailable = true;
        clearTimeout(timer);
        worker?.port.close(); worker = null;
        ready?.(null); ready = null;
        for (const { reject } of pending.values()) reject(new PlayHistoryError('history_worker_unavailable',
            '演出记录保存连接已中断，请重试保存。', { cause }));
        pending.clear();
    }
    function connect() {
        if (workerUnavailable) return null;
        if (connecting) return connecting;
        ({ promise: connecting, resolve: ready } = Promise.withResolvers());
        try {
            worker = new SharedWorker(new URL(`./play-storage-worker.js?v=${workerVersion}`, import.meta.url),
                { type: 'module', name: `teahouse-play-history-v${workerVersion}` });
        } catch (error) { fail(error); return connecting; }
        timer = setTimeout(fail, 5000);
        worker.onerror = event => {
            event.preventDefault();
            fail(event.error ?? Object.assign(new Error(event.message || '演出记录后台保存发生错误。'),
                { file: event.filename, line: event.lineno, column: event.colno }));
        };
        worker.port.onmessageerror = () => fail(new Error('演出记录后台保存返回了无法读取的消息。'));
        worker.port.onmessage = ({ data }) => {
            if (workerUnavailable) return;
            if (data?.warning) { onWarning(data.warning.operation, data.warning.error); return; }
            if (data?.ready === true) {
                clearTimeout(timer); ready?.(worker.port); ready = null;
                return;
            }
            const task = pending.get(data?.id);
            if (!task) return;
            pending.delete(data.id);
            if (data.error) task.reject(Object.assign(new PlayHistoryError(data.error.code ?? 'history_io_failed', data.error.message), data.error));
            else task.resolve(data.value);
        };
        return connecting;
    }
    async function waitForConnection(signal) {
        signal?.throwIfAborted();
        const connection = connect();
        if (!signal || !connection) return connection;
        return new Promise((resolve, reject) => {
            const cleanup = () => signal.removeEventListener('abort', abort);
            const abort = () => { cleanup(); reject(signal.reason); };
            signal.addEventListener('abort', abort, { once: true });
            connection.then(port => { cleanup(); resolve(port); }, error => { cleanup(); reject(error); });
        });
    }
    return Object.fromEntries(playHistoryMethods.map(method => [method, async (...args) => {
        if (readMethods.includes(method) || method === 'listChats') return local[method](...args);
        const signal = method === 'begin' ? args[1]?.signal : undefined;
        const port = await waitForConnection(signal);
        signal?.throwIfAborted();
        if (!port || workerUnavailable) return local[method](...args);
        const id = ctx().uuidv4();
        const headers = Object.fromEntries(new Headers(ctx().getRequestHeaders()));
        return new Promise((resolve, reject) => {
            // The worker acknowledges cancellation only before its commit starts.
            // A commit already in progress returns normally and is saved as stopped.
            const abort = () => { try { port.postMessage({ id, cancel: true }); } catch (error) { fail(error); } };
            const cleanup = () => signal?.removeEventListener('abort', abort);
            pending.set(id, { resolve: value => { cleanup(); resolve(value); }, reject: error => { cleanup(); reject(error); } });
            signal?.addEventListener('abort', abort, { once: true });
            try { port.postMessage({ id, method, args: method === 'begin' ? [args[0]] : args, headers }); }
            catch (error) { pending.delete(id); cleanup(); reject(error); }
        });
    }]));
}

export function createResilientPlayStorage({
    getHeaders,
    uuid,
    diagnostics,
    fetchImpl = (...args) => fetch(...args),
    timeoutMs = HISTORY_FILE_TIMEOUT,
} = {}) {
    const onWarning = (operation, error) => diagnostics?.warn(operation, error);
    const cleanup = createPlayCleanup();
    let readOnly = false;
    let queue = Promise.resolve();
    const inFlightTargets = new Map();

    function enqueue(run, signal) {
        signal?.throwIfAborted();
        const task = queue.then(() => {
            signal?.throwIfAborted();
            return run();
        });
        queue = task.then(() => {}, () => {});
        return task;
    }

    async function waitTargetSettled(name) {
        const active = inFlightTargets.get(name);
        if (active) {
            await raceWithTimeout(active, timeoutMs, `等待文件写入完成超时（${timeoutMs}ms）`);
        }
    }

    async function rawReadFile(name) {
        await waitTargetSettled(name);
        const response = await fetchImpl(`/user/files/${name}`, {
            cache: 'no-store',
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (response.status === 404) return null;
        if (!response.ok) {
            const text = await response.text();
            throw new Error(`HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}${text ? `\n${text}` : ''}`);
        }
        return response.text();
    }

    async function rawPost(url, payload, targetKey) {
        if (readOnly) throw createHostReadOnlyError();
        await waitTargetSettled(targetKey);
        const rawOperation = (async () => {
            const response = await fetchImpl(url, {
                method: 'POST',
                headers: getHeaders(),
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(timeoutMs),
            });
            const body = await response.text();
            if (!response.ok) {
                if (isUnsupportedHostWriteError(body)) {
                    readOnly = true;
                    onWarning('检测到只读宿主环境，已禁用写入与后台清理', new Error(body || `HTTP ${response.status}`));
                    throw createHostReadOnlyError();
                }
                throw new Error(`HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}${body ? `\n${body}` : ''}`);
            }
            return body;
        })();

        const settledTracker = rawOperation.then(() => {}, () => {});
        inFlightTargets.set(targetKey, settledTracker);
        settledTracker.finally(() => {
            if (inFlightTargets.get(targetKey) === settledTracker) {
                inFlightTargets.delete(targetKey);
            }
        });

        return raceWithTimeout(rawOperation, timeoutMs);
    }

    async function rawWriteFile(name, text) {
        await rawPost('/api/files/upload', { name, data: encodeBase64Text(text) }, name);
    }

    async function rawRemoveFile(name) {
        await rawPost('/api/files/delete', { path: `user/files/${name}` }, name);
    }

    async function writeBackupQuietly(name, text) {
        const backup = backupFileName(name);
        try {
            await rawWriteFile(backup, text);
        } catch (error) {
            onWarning(`更新备份文件 ${backup} 失败（主文件已保存）`, error);
        }
    }

    function readTextWithBackup(name, validate) {
        return readJsonTextWithBackup(rawReadFile, name, validate, onWarning);
    }

    const files = {
        async readFile(name) {
            if (name === PLAY_HISTORY_INDEX) {
                return readTextWithBackup(name, readPlayIndex);
            }
            return rawReadFile(name);
        },
        async readJsonWithBackup(name, validate) {
            const text = await readTextWithBackup(name, validate);
            if (text === null) return null;
            const parsed = JSON.parse(text);
            return validate ? validate(parsed) : parsed;
        },
        async writeFile(name, text) {
            if (name === PLAY_HISTORY_INDEX) {
                readPlayIndex(JSON.parse(text));
            }
            await enqueue(async () => {
                await rawWriteFile(name, text);
                if (RESILIENT_BACKUP_TARGETS.has(name)) {
                    await writeBackupQuietly(name, text);
                }
            });
        },
        async writeValidatedJson(name, value, validate) {
            if (validate) validate(value);
            const text = JSON.stringify(value);
            await enqueue(async () => {
                await rawWriteFile(name, text);
                await writeBackupQuietly(name, text);
            });
        },
        async removeFile(name) {
            await enqueue(() => rawRemoveFile(name));
        },
        isReadOnly: () => readOnly,
    };

    const historyFiles = {
        readFile: files.readFile,
        async writeFile(name, text) {
            if (name === PLAY_HISTORY_INDEX) {
                readPlayIndex(JSON.parse(text));
            }
            await rawWriteFile(name, text);
            if (name === PLAY_HISTORY_INDEX) {
                await writeBackupQuietly(name, text);
            }
        },
        removeFile: rawRemoveFile,
    };

    const history = createPlayHistory({
        ...historyFiles,
        uuid,
        onWarning,
        enqueueCleanup: (names, operation) => {
            if (readOnly || !names.length) return;
            cleanup(names, name => {
                if (readOnly) return Promise.resolve();
                return enqueue(() => rawRemoveFile(name));
            }, onWarning, operation);
        },
        withLock: (run, signal) => enqueue(run, signal),
    });

    async function flushPending() {
        await queue;
        await Promise.allSettled([...inFlightTargets.values()]);
    }

    return { files, history, flushPending, isReadOnly: () => readOnly };
}
