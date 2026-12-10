import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    SUPPORTED_TAURITAVERN_ABI,
    detectHost,
    waitForHostReady,
    createDegradedHostAdapter,
    resolveHostAdapter,
} from '../play-host-resolver.js';
import { registerTheatreGeneration, TEAHOUSE_MACRO_SESSION_KEY } from '../generation.js';
import { extractMacroEnv, registerTheatreMacros } from '../macro-registration.js';
import { createPlayDisplay } from '../play-processing.js';
import { createPlayChatFavorites } from '../play-chat-favorites.js';
import { playBodyFile } from '../play-history.js';
import { PlaygroundError } from '../playground.js';
import { memoryFiles } from './play-fixture.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('静态依赖守卫：原版根目录不静态引入 TauriTavern 适配层，适配层不使用 fn.toString 或 new Function', async () => {
    const entries = await fs.readdir(root, { withFileTypes: true });
    const rootJsFiles = entries
        .filter(entry => entry.isFile() && entry.name.endsWith('.js'))
        .map(entry => entry.name);

    for (const file of rootJsFiles) {
        const source = await fs.readFile(path.join(root, file), 'utf8');
        if (file === 'play-host-resolver.js') {
            assert.doesNotMatch(source, /^\s*import\s+[^()]*['"][^'"]*adapters\/tauritavern/m);
            assert.match(source, /import\(\s*['"]\.\/adapters\/tauritavern\/index\.js['"]\s*\)/);
        } else {
            assert.doesNotMatch(source, /adapters\/tauritavern/, `${file} 不应引用 adapters/tauritavern`);
        }
    }

    const adapterDir = path.join(root, 'adapters', 'tauritavern');
    const adapterFiles = (await fs.readdir(adapterDir, { withFileTypes: true }))
        .filter(entry => entry.isFile() && entry.name.endsWith('.js'))
        .map(entry => entry.name);
    assert.ok(adapterFiles.length >= 10);

    for (const file of adapterFiles) {
        const source = await fs.readFile(path.join(adapterDir, file), 'utf8');
        assert.doesNotMatch(source, /\.toString\s*\(/, `${file} 不得使用 .toString() 反解析源码`);
        assert.doesNotMatch(source, /\bnew\s+Function\b/, `${file} 不得使用 new Function`);
        assert.doesNotMatch(source, /\beval\s*\(/, `${file} 不得使用 eval`);
    }
});

test('宿主探测与 ABI/超时/异常降级矩阵', async () => {
    const stHost = detectHost({});
    assert.equal(stHost.kind, 'sillytavern');
    assert.equal(stHost.abiSupported, false);

    let imported = false;
    const stAdapter = await resolveHostAdapter({
        host: stHost,
        importAdapter: async () => { imported = true; return {}; },
    });
    assert.equal(stAdapter, null);
    assert.equal(imported, false);

    const wrongAbiHost = detectHost({ __TAURITAVERN__: { abiVersion: 99, ready: Promise.resolve() } });
    assert.equal(wrongAbiHost.kind, 'tauritavern');
    assert.equal(wrongAbiHost.abiSupported, false);
    const wrongAbiAdapter = await resolveHostAdapter({
        ctx: () => ({ getRequestHeaders: () => ({}), uuidv4: () => 'u-abi' }),
        host: wrongAbiHost,
        importAdapter: async () => { imported = true; return {}; },
    });
    assert.equal(imported, false);
    assert.equal(wrongAbiAdapter.degraded, true);
    assert.equal(wrongAbiAdapter.reason, 'unsupported_abi');
    assert.equal(wrongAbiAdapter.files.isReadOnly(), false);
    await assert.rejects(() => wrongAbiAdapter.prepareRequest(), err => err instanceof PlaygroundError && err.code === 'host_adapter_degraded' && /版本过旧/.test(err.message));
    await assert.rejects(() => wrongAbiAdapter.fetchModels(), err => err instanceof PlaygroundError && err.code === 'host_adapter_degraded');
    const autoRegex = await wrongAbiAdapter.loadRegex({ avatar: 'a.png', name: 'A' });
    assert.equal(autoRegex.degraded, true);
    assert.equal(autoRegex.runRegexScript({}, '原文'), '原文');
    await assert.rejects(() => wrongAbiAdapter.loadRegex({ avatar: 'a.png', name: 'A' }, { manual: true }), /版本过旧/);

    const legacyAbiV1Host = detectHost({ __TAURITAVERN__: { abiVersion: 1, ready: Promise.resolve() } });
    assert.equal(legacyAbiV1Host.kind, 'tauritavern');
    assert.equal(legacyAbiV1Host.abiSupported, false);
    const legacyAbiV1Adapter = await resolveHostAdapter({
        host: legacyAbiV1Host,
        importAdapter: async () => { imported = true; return {}; },
    });
    assert.equal(legacyAbiV1Adapter.degraded, true);
    assert.equal(legacyAbiV1Adapter.reason, 'unsupported_abi');

    const legacyTauriRunningHost = detectHost({ __TAURI_RUNNING__: true });
    assert.equal(legacyTauriRunningHost.kind, 'tauritavern');
    assert.equal(legacyTauriRunningHost.abiSupported, false);
    const legacyTauriRunningAdapter = await resolveHostAdapter({
        host: legacyTauriRunningHost,
        importAdapter: async () => { imported = true; return {}; },
    });
    assert.equal(legacyTauriRunningAdapter.degraded, true);
    assert.equal(legacyTauriRunningAdapter.reason, 'unsupported_abi');

    const hangingHost = detectHost({ __TAURITAVERN__: { abiVersion: SUPPORTED_TAURITAVERN_ABI, ready: new Promise(() => {}) } });
    const timedOut = await waitForHostReady(hangingHost, { timeoutMs: 25 });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.reason, 'ready_timeout');

    const rejectedHost = detectHost({ __TAURITAVERN__: { abiVersion: SUPPORTED_TAURITAVERN_ABI, ready: Promise.reject(new Error('boot fail')) } });
    const rejected = await resolveHostAdapter({
        host: rejectedHost,
        importAdapter: async () => { imported = true; return {}; },
    });
    assert.equal(imported, false);
    assert.equal(rejected.degraded, true);
    assert.equal(rejected.reason, 'ready_rejected');

    const okHost = detectHost({ __TAURITAVERN__: { abiVersion: SUPPORTED_TAURITAVERN_ABI, ready: Promise.resolve() } });
    const initFailed = await resolveHostAdapter({
        host: okHost,
        importAdapter: async () => { throw new Error('module missing'); },
    });
    assert.equal(initFailed.degraded, true);
    assert.equal(initFailed.reason, 'adapter_init_failed');

    const fakeAdapter = { degraded: false, marker: 'ok' };
    const loaded = await resolveHostAdapter({
        host: okHost,
        importAdapter: async () => ({ createTauriTavernAdapter: async () => fakeAdapter }),
    });
    assert.equal(loaded, fakeAdapter);

    const manualDegraded = createDegradedHostAdapter({ reason: 'adapter_init_failed' });
    assert.equal(manualDegraded.degraded, true);
    assert.equal(manualDegraded.renderer, null);
});

test('双引擎宏注册与 TEAHOUSE_MACRO_SESSION_KEY 会话隔离', async () => {
    const fakeEnv = { extra: { [TEAHOUSE_MACRO_SESSION_KEY]: { marker: 1 } } };
    assert.equal(extractMacroEnv(fakeEnv), fakeEnv);
    assert.equal(extractMacroEnv({ env: fakeEnv }), fakeEnv);
    assert.equal(extractMacroEnv('arg', { env: fakeEnv }), fakeEnv);
    assert.equal(extractMacroEnv('plain'), null);

    const registeredNew = new Map();
    const preProcessors = [];
    const handlers = {
        community: env => `all:${env?.extra?.[TEAHOUSE_MACRO_SESSION_KEY]?.marker ?? 'none'}`,
        favorites: env => `fav:${env?.extra?.[TEAHOUSE_MACRO_SESSION_KEY]?.marker ?? 'none'}`,
    };
    await registerTheatreMacros(
        { powerUserSettings: { experimental_macro_engine: true } },
        handlers,
        async () => ({
            macros: {
                registry: { registerMacro: (name, def) => registeredNew.set(name, def) },
                engine: { addPreProcessor: fn => preProcessors.push(fn) },
            },
        }),
    );
    assert.equal(registeredNew.get('teaPartyTheatreInternal').handler({ env: fakeEnv }), 'all:1');
    assert.equal(registeredNew.get('teaPartyFavoriteTheatreInternal').handler({ env: fakeEnv }), 'fav:1');
    assert.equal(preProcessors[0]('{{茶话会小剧场}}'), '{{teaPartyTheatreInternal}}');

    const registeredLegacy = new Map();
    await registerTheatreMacros({
        powerUserSettings: { experimental_macro_engine: false },
        registerMacro: (name, fn) => registeredLegacy.set(name, fn),
    }, handlers);
    assert.equal(registeredLegacy.get('茶话会小剧场'), handlers.community);
    assert.equal(registeredLegacy.get('我收藏的小剧场'), handlers.favorites);

    const listeners = new Map();
    const registeredLegacyMacros = new Map();
    const settings = { enabled: true, showGore: false, favorites: { b: true }, lastId: 'main-prev', lastFavoriteId: 'fav-prev' };
    let savedCount = 0;
    const entries = new Map([
        ['a', { id: 'a', title: '剧场A', type: 'preset', body: '你好 {{user}}', tags: [] }],
        ['b', { id: 'b', title: '剧场B', type: 'preset', body: '收藏 {{user}}', tags: [] }],
    ]);
    const ctx = {
        powerUserSettings: { experimental_macro_engine: false },
        eventSource: { on: (name, fn) => listeners.set(name, fn) },
        eventTypes: { GENERATION_STARTED: 'start', GENERATION_AFTER_COMMANDS: 'after', GENERATION_ENDED: 'end', GENERATION_STOPPED: 'stop' },
        registerMacro: (name, fn) => registeredLegacyMacros.set(name, fn),
        substituteParams: text => text.replace('{{user}}', 'HOST_USER'),
    };
    await registerTheatreGeneration(
        () => ctx,
        { settings, entries },
        Promise.resolve(),
        () => { savedCount++; },
    );

    const session = { choices: {}, texts: {}, used: new Set(), missing: new Set(), original: {}, resolving: false };
    const env = {
        extra: { [TEAHOUSE_MACRO_SESSION_KEY]: session },
        functions: { substitute: text => text.replace('{{user}}', 'ISOLATED_USER') },
    };
    const first = registeredLegacyMacros.get('茶话会小剧场')(env);
    const second = registeredLegacyMacros.get('茶话会小剧场')(env);
    const fav = registeredLegacyMacros.get('我收藏的小剧场')(env);

    assert.equal(first, second);
    assert.match(first, /ISOLATED_USER/);
    assert.equal(fav, '收藏 ISOLATED_USER');
    assert.equal(settings.lastId, 'main-prev');
    assert.equal(settings.lastFavoriteId, 'fav-prev');
    assert.equal(savedCount, 0);
});

test('降级态收藏缓存写入 degraded 标记并在正则引擎恢复后自动覆盖与回收旧正文文件', async () => {
    const f = memoryFiles();
    const round = await f.begin({ character: { avatar: 'alice.png', name: 'Alice' }, prompt: '开场白' });
    await f.store.saveResult(round.id, round.results[0].id, {
        status: 'complete',
        finishedAt: new Date().toISOString(),
        text: '原始文本 <secret>隐藏</secret>',
    }, round.revision);
    const savedChat = await f.store.getChat(round.id);

    let mode = 'degraded';
    const settings = { playHiddenTags: 'secret', playRegexEnabled: true, playRegexOverrides: {} };
    const ctx = () => ({
        characters: [{ avatar: 'alice.png', name: 'Alice', data: { extensions: { regex_scripts: [] } } }],
        characterId: 0,
        extensionSettings: { regex: [] },
    });

    const loadRegex = async (_character, { manual = false } = {}) => {
        if (mode === 'degraded') {
            if (manual) throw new Error('引擎未就绪');
            return {
                degraded: true,
                SCRIPT_TYPES: {},
                regex_placement: { MD_DISPLAY: 0, AI_OUTPUT: 2, USER_INPUT: 1 },
                getCurrentPresetAPI: () => '',
                getCurrentPresetName: () => '',
                getScriptsByType: () => [],
                runRegexScript: (_s, text) => text,
            };
        }
        return {
            degraded: false,
            SCRIPT_TYPES: { GLOBAL: 0 },
            regex_placement: { MD_DISPLAY: 0, AI_OUTPUT: 2, USER_INPUT: 1 },
            getCurrentPresetAPI: () => '',
            getCurrentPresetName: () => '',
            getScriptsByType: () => [{ id: 'r1', scriptName: '替换', findRegex: '原始文本', replaceString: '恢复后文本', placement: [2], markdownOnly: true, runOnEdit: false, disabled: false }],
            runRegexScript: (_s, text) => text.replace('原始文本', '恢复后文本'),
        };
    };

    const display = createPlayDisplay(ctx, settings, loadRegex);
    await display.ensure({ avatar: 'alice.png', name: 'Alice' });
    assert.equal(display.degraded, true);
    await assert.rejects(() => display.refresh({ avatar: 'alice.png', name: 'Alice' }, { manual: true }), /引擎未就绪/);

    const chatFavorites = createPlayChatFavorites(f.store, display);
    const added = await chatFavorites.add(savedChat.id);
    assert.equal(added.sourceRevision, savedChat.revision);
    const degradedEntries = added.cache ?? [];
    assert.ok(degradedEntries.length > 0);
    assert.equal(degradedEntries.some(entry => entry.degraded === true), true);
    const firstBodyFiles = degradedEntries.map(entry => playBodyFile(entry.cacheId, entry.cacheRevision));
    assert.ok(firstBodyFiles.length > 0);
    for (const file of firstBodyFiles) assert.equal(f.files.has(file), true);

    mode = 'healthy';
    await display.refresh({ avatar: 'alice.png', name: 'Alice' });
    assert.equal(display.degraded, false);

    const synced = await chatFavorites.sync(added.id);
    const syncedEntries = synced.cache ?? [];
    assert.ok(syncedEntries.length > 0);
    assert.equal(syncedEntries.some(entry => entry.degraded === true), false);
    assert.ok(synced.messages.some(msg => (msg.text || '').includes('恢复后文本')));
    for (const oldFile of firstBodyFiles) assert.equal(f.files.has(oldFile), false);
});

test('降级态下未调用 refresh 且角色缺头像时 sync 不误清除 degraded 标记', async () => {
    const f = memoryFiles();
    const round = await f.begin({ character: { avatar: 'alice.png', name: 'Alice' }, prompt: '开场白' });
    await f.store.saveResult(round.id, round.results[0].id, {
        status: 'complete',
        finishedAt: new Date().toISOString(),
        text: '原始正文',
    }, round.revision);
    const savedChat = await f.store.getChat(round.id);

    const ctx = () => ({ characters: [], characterId: undefined, extensionSettings: { regex: [] } });
    const degradedLoader = async () => ({
        degraded: true,
        SCRIPT_TYPES: {},
        regex_placement: { MD_DISPLAY: 0, AI_OUTPUT: 2, USER_INPUT: 1 },
        getCurrentPresetAPI: () => '',
        getCurrentPresetName: () => '',
        getScriptsByType: () => [],
        runRegexScript: (_s, text) => text,
    });
    const firstDisplay = createPlayDisplay(ctx, { playRegexEnabled: true }, degradedLoader);
    await firstDisplay.ensure({ avatar: 'alice.png', name: 'Alice' });
    const added = await createPlayChatFavorites(f.store, firstDisplay).add(savedChat.id);
    assert.equal(added.cache.some(entry => entry.degraded === true), true);

    await f.store.renameCharacter('alice.png', null);
    const freshDisplay = createPlayDisplay(ctx, { playRegexEnabled: true }, degradedLoader);
    const synced = await createPlayChatFavorites(f.store, freshDisplay).sync(added.id);
    assert.equal(freshDisplay.degraded, true);
    assert.equal(synced.cache.some(entry => entry.degraded === true), true);
});

test('降级壳在非 Web Host 下保留本地读写与备份恢复，仅在 Web Host 时切换只读', async () => {
    const store = new Map([
        ['teahouse-manuscripts.json', '{truncated'],
        ['teahouse-manuscripts.backup.json', JSON.stringify({ format: 1, entries: [{ id: 'local:1' }] })],
    ]);
    let fail500 = false;
    let webHostMode = false;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
        if (url === '/user/files/teahouse-manuscripts.json' && fail500) {
            return new Response('server busy', { status: 500 });
        }
        if (url.startsWith('/user/files/')) {
            const name = url.slice('/user/files/'.length);
            if (!store.has(name)) return new Response('', { status: 404 });
            return new Response(store.get(name), { status: 200 });
        }
        if (url === '/api/files/upload') {
            if (webHostMode) {
                return new Response('Web Host does not support upload_user_file', { status: 500 });
            }
            const body = JSON.parse(init.body);
            store.set(body.name, Buffer.from(body.data, 'base64').toString('utf8'));
            return new Response('{}', { status: 200 });
        }
        if (url === '/api/files/delete') {
            const body = JSON.parse(init.body);
            store.delete(body.path.replace(/^user\/files\//, ''));
            return new Response('{}', { status: 200 });
        }
        return new Response('', { status: 404 });
    };
    try {
        const degraded = createDegradedHostAdapter({
            ctx: () => ({ getRequestHeaders: () => ({}), uuidv4: () => 'u1' }),
            reason: 'unsupported_abi',
        });
        assert.equal(degraded.files.isReadOnly(), false);
        const recovered = await degraded.files.readJsonWithBackup('teahouse-manuscripts.json', v => v);
        assert.deepEqual(recovered, { format: 1, entries: [{ id: 'local:1' }] });

        await degraded.files.writeValidatedJson('teahouse-manuscripts.json', { format: 1, entries: [{ id: 'local:2' }] });
        assert.deepEqual(
            JSON.parse(store.get('teahouse-manuscripts.json')),
            { format: 1, entries: [{ id: 'local:2' }] },
        );

        fail500 = true;
        await assert.rejects(() => degraded.files.readJsonWithBackup('teahouse-manuscripts.json', v => v), /HTTP 500/);
        fail500 = false;

        webHostMode = true;
        await assert.rejects(() => degraded.files.writeFile('readonly.json', '{}'), err => err.code === 'host_read_only');
        assert.equal(degraded.files.isReadOnly(), true);
    } finally {
        globalThis.fetch = origFetch;
    }
});
