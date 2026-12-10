import { PlaygroundError } from './playground.js';
import { createResilientPlayStorage } from './play-storage.js';

export const SUPPORTED_TAURITAVERN_ABI = 2;

export function detectHost(globalObject = globalThis) {
    const tt = globalObject?.__TAURITAVERN__;
    if (!tt || typeof tt !== 'object') {
        if (globalObject?.__TAURI_RUNNING__) {
            return { kind: 'tauritavern', abiVersion: null, abiSupported: false, ready: null };
        }
        return { kind: 'sillytavern', abiVersion: null, abiSupported: false, ready: null };
    }
    const abiVersion = tt.abiVersion ?? null;
    return {
        kind: 'tauritavern',
        abiVersion,
        abiSupported: abiVersion === SUPPORTED_TAURITAVERN_ABI,
        ready: tt.ready ?? null,
    };
}

export function waitForHostReady(host, { timeoutMs = 5000 } = {}) {
    if (!host || host.kind !== 'tauritavern') return Promise.resolve({ ok: true, host });
    if (!host.abiSupported) {
        return Promise.resolve({
            ok: false,
            reason: 'unsupported_abi',
            error: new Error(`TauriTavern 宿主接口版本不受支持（当前：${String(host.abiVersion)}，需要：${SUPPORTED_TAURITAVERN_ABI}）。`),
        });
    }
    if (!host.ready || typeof host.ready.then !== 'function') {
        return Promise.resolve({ ok: true, host });
    }
    return new Promise(resolve => {
        let settled = false;
        const finish = result => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(result);
        };
        const timer = setTimeout(() => {
            finish({
                ok: false,
                reason: 'ready_timeout',
                error: new DOMException(`TauriTavern 初始化超时（${timeoutMs}ms）。`, 'TimeoutError'),
            });
        }, timeoutMs);
        timer?.unref?.();
        Promise.resolve(host.ready).then(
            () => finish({ ok: true, host }),
            error => finish({ ok: false, reason: 'ready_rejected', error: error instanceof Error ? error : new Error(String(error)) }),
        );
    });
}

function createPassthroughRegexEngine() {
    return {
        degraded: true,
        SCRIPT_TYPES: {},
        regex_placement: { MD_DISPLAY: 0, USER_INPUT: 1, AI_OUTPUT: 2, SLASH_COMMAND: 3, WORLD_INFO: 5, REASONING: 6 },
        getCurrentPresetAPI: () => '',
        getCurrentPresetName: () => '',
        getScriptsByType: () => [],
        runRegexScript: (_script, text) => text,
    };
}

export function createDegradedHostAdapter({ ctx, diagnostics, cause, reason = 'degraded', fetchImpl, timeoutMs } = {}) {
    const message = reason === 'unsupported_abi'
        ? '当前 TauriTavern 版本过旧，暂不支持小剧场生成（请更新 TauriTavern）。'
        : '当前 TauriTavern 适配层未就绪，已进入降级模式，本次没有发送。';
    const prepareRequest = async () => {
        throw new PlaygroundError('host_adapter_degraded', message, { cause });
    };
    prepareRequest.resolveContext = async () => {
        throw new PlaygroundError('host_adapter_degraded', message, { cause });
    };
    prepareRequest.ready = () => Promise.resolve({ degraded: true });
    prepareRequest.isReady = () => true;
    prepareRequest.capture = () => ({});

    let warned = false;
    const loadRegex = async (_character, { manual = false } = {}) => {
        if (manual) throw new Error(message);
        if (!warned) {
            warned = true;
            diagnostics?.warn('TauriTavern 适配层降级，暂不应用酒馆正则', cause);
        }
        return createPassthroughRegexEngine();
    };

    const storage = typeof ctx === 'function'
        ? createResilientPlayStorage({
            getHeaders: () => ctx().getRequestHeaders(),
            uuid: () => ctx().uuidv4(),
            diagnostics,
            fetchImpl,
            timeoutMs,
        })
        : null;

    const missingCtxError = () => new Error('当前缺少酒馆上下文，暂不能写入文件。');
    const files = storage?.files ?? {
        readFile: async () => null,
        readJsonWithBackup: async () => null,
        writeFile: async () => { throw missingCtxError(); },
        writeValidatedJson: async () => { throw missingCtxError(); },
        removeFile: async () => { throw missingCtxError(); },
        isReadOnly: () => true,
    };

    return {
        degraded: true,
        reason,
        cause,
        prepareRequest,
        loadRegex,
        renderer: null,
        files,
        history: storage?.history,
        fetchModels: async () => {
            throw new PlaygroundError('host_adapter_degraded', message, { cause });
        },
        dispose: async () => {
            await storage?.flushPending?.();
        },
    };
}

export async function resolveHostAdapter({
    ctx,
    settings,
    diagnostics,
    host = detectHost(),
    timeoutMs = 5000,
    importAdapter = () => import('./adapters/tauritavern/index.js'),
} = {}) {
    if (!host || host.kind !== 'tauritavern') return null;
    const readiness = await waitForHostReady(host, { timeoutMs });
    if (!readiness.ok) {
        diagnostics?.error('等待 TauriTavern 宿主就绪', readiness.error, { reason: readiness.reason, abiVersion: host.abiVersion });
        return createDegradedHostAdapter({ ctx, diagnostics, cause: readiness.error, reason: readiness.reason });
    }
    try {
        const mod = await importAdapter();
        if (typeof mod?.createTauriTavernAdapter !== 'function') {
            throw new Error('TauriTavern 适配层入口缺少 createTauriTavernAdapter。');
        }
        return await mod.createTauriTavernAdapter({ ctx, settings, diagnostics, host });
    } catch (error) {
        diagnostics?.error('载入 TauriTavern 适配层', error);
        return createDegradedHostAdapter({ ctx, diagnostics, cause: error, reason: 'adapter_init_failed' });
    }
}
