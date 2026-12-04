import { createPlayHistory, readPlayIndex, PLAY_HISTORY_INDEX } from '../../play-history.js';
import { createPlayCleanup, backupFileName, readJsonTextWithBackup } from '../../play-storage.js';
import { HISTORY_FILE_TIMEOUT } from '../../play-storage-lock.js';

const BACKUP_TARGETS = new Set([
    PLAY_HISTORY_INDEX,
    'teahouse-manuscripts.json',
    'teahouse-index.json',
]);

function encodeBase64(text) {
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 8192) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    }
    return btoa(binary);
}

function isUnsupportedWriteError(body) {
    return /web host does not support/i.test(String(body ?? ''));
}

function createReadOnlyError(cause) {
    const error = new Error('当前环境（Web Host 预览模式）不支持写入本地文件，已切换为只读降级模式。');
    error.code = 'host_read_only';
    if (cause) error.cause = cause;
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

export function createTtStorage({
    getHeaders,
    uuid,
    diagnostics,
    fetchImpl = (...args) => fetch(...args),
    timeoutMs = HISTORY_FILE_TIMEOUT,
}) {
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
        if (active) await active;
    }

    async function rawReadFile(name) {
        const active = inFlightTargets.get(name);
        if (active) await raceWithTimeout(active, timeoutMs, `等待文件写入完成超时（${timeoutMs}ms）`);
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
        if (readOnly) throw createReadOnlyError();
        await waitTargetSettled(targetKey);
        const rawOperation = (async () => {
            const response = await fetchImpl(url, {
                method: 'POST',
                headers: getHeaders(),
                body: JSON.stringify(payload),
            });
            const body = await response.text();
            if (!response.ok) {
                if (isUnsupportedWriteError(body)) {
                    readOnly = true;
                    onWarning('检测到只读宿主环境，已禁用写入与后台清理', new Error(body || `HTTP ${response.status}`));
                    throw createReadOnlyError();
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
        await rawPost('/api/files/upload', { name, data: encodeBase64(text) }, name);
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
                if (BACKUP_TARGETS.has(name)) {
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
