import test from 'node:test';
import assert from 'node:assert/strict';
import { createPluginUpdater } from '../plugin-update.js';
import { registerHooks } from 'node:module';
import { randomUUID } from 'node:crypto';

function fixture({ type = 'local', name = 'Tea-Party-Side-Story', branch = 'codex/testing' } = {}) {
    const calls = [], errors = [], handlers = new Map();
    const version = { currentBranchName: branch, currentCommitHash: '1234567890', isUpToDate: false };
    handlers.set('/api/extensions/discover', () => Response.json([{ name: `third-party/${name}`, type }]));
    handlers.set('/api/extensions/version', () => Response.json(version));
    handlers.set('/api/extensions/update', () => Response.json({ isUpToDate: false, shortCommitHash: 'abcdefg' }));
    const updater = createPluginUpdater({
        ctx: () => ({ getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'synthetic' }) }),
        pluginUrl: `https://tavern.test/scripts/extensions/third-party/${encodeURIComponent(name)}/index.js`,
        fetchRequest: async (url, options) => { calls.push({ url, options }); return handlers.get(url)(options); },
        onError: (error, phase) => errors.push({ error, phase }),
    });
    return { updater, calls, errors, handlers, version };
}

for (const type of ['local', 'global']) for (const branch of ['main', 'codex/testing']) {
    test(`${type} 安装检查并更新 ${branch}，保持安装位置和分支`, async () => {
        const { updater, calls, errors } = fixture({ type, branch, name: '茶话会测试目录' });
        await updater.check({ background: true });
        assert.deepEqual(updater.getState(), { phase: 'available', branch, commit: '1234567890' });
        await updater.update();
        assert.equal(updater.getState().phase, 'updated');
        assert.equal(errors.length, 0);
        assert.deepEqual(calls.map(call => call.url), ['/api/extensions/discover', '/api/extensions/version', '/api/extensions/update']);
        for (const { options } of calls.slice(1)) {
            assert.equal(options.method, 'POST');
            assert.deepEqual(JSON.parse(options.body), { extensionName: '茶话会测试目录', global: type === 'global' });
            assert.equal(options.headers['X-CSRF-Token'], 'synthetic');
        }
        assert.equal(calls[1].options.priority, 'low');
        assert.equal(calls[2].options.priority, undefined);
        await updater.check(); await updater.update();
        assert.equal(calls.length, 3, '已安装的新代码等待刷新，不再重复更新');
    });
}

test('已经最新时不执行更新，仍能手动重新检查', async () => {
    const { updater, calls, version } = fixture();
    version.isUpToDate = true;
    await updater.check(); await updater.update();
    assert.equal(updater.getState().phase, 'current');
    assert.equal(calls.length, 2);
    version.isUpToDate = false;
    await updater.check();
    assert.equal(updater.getState().phase, 'available');
    assert.equal(calls.filter(call => call.url === '/api/extensions/discover').length, 1);
});

test('重复检查和重复更新只执行一个请求，更新中不会交叉检查', async () => {
    const { updater, calls, handlers } = fixture();
    const checkGate = Promise.withResolvers();
    handlers.set('/api/extensions/version', () => checkGate.promise);
    const first = updater.check();
    assert.equal(updater.check(), first);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(updater.getState().phase, 'checking');
    checkGate.resolve(Response.json({ currentBranchName: 'main', currentCommitHash: '1234567', isUpToDate: false }));
    await first;
    const updateGate = Promise.withResolvers();
    handlers.set('/api/extensions/update', () => updateGate.promise);
    const second = updater.update();
    assert.equal(updater.update(), second); assert.equal(updater.check(), second);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(updater.getState().phase, 'updating');
    updateGate.resolve(Response.json({ isUpToDate: false }));
    await second;
    assert.equal(calls.length, 3);
});

test('检查失败保持可重试，不将网络错误当成已经最新', async () => {
    const { updater, errors, handlers } = fixture();
    handlers.set('/api/extensions/version', () => new Response('', { status: 503 }));
    await updater.check();
    assert.equal(updater.getState().phase, 'check-failed');
    assert.equal(errors[0].error.message, 'HTTP 503');
    handlers.set('/api/extensions/version', () => Response.json({ currentBranchName: 'main', currentCommitHash: '1234567', isUpToDate: true }));
    await updater.check();
    assert.equal(updater.getState().phase, 'current');
});

test('检查超时覆盖响应正文读取，超时后可以重新检查', async () => {
    const { updater, handlers, errors } = fixture();
    handlers.set('/api/extensions/version', options => ({ ok: true, json: async () => {
        assert.ok(options.signal instanceof AbortSignal);
        throw new DOMException('Synthetic timeout', 'TimeoutError');
    } }));
    await updater.check();
    assert.equal(updater.getState().phase, 'check-failed');
    assert.equal(errors[0].error.name, 'TimeoutError');
});

test('更新失败后重试先重新检查，不重复已经执行的安装', async () => {
    const { updater, calls, handlers, version } = fixture();
    await updater.check();
    handlers.set('/api/extensions/update', () => { throw new TypeError('Synthetic network failure'); });
    await updater.update();
    assert.equal(updater.getState().phase, 'update-failed');
    assert.equal(calls.filter(call => call.url === '/api/extensions/update').length, 1);
    version.isUpToDate = true;
    await updater.update();
    assert.equal(calls.filter(call => call.url === '/api/extensions/update').length, 1);
    assert.equal(updater.getState().phase, 'updated', '网络错误之后确认代码已更新，等待刷新生效');
});

test('更新接口返回本来已经最新时，也完成刷新前的成功状态', async () => {
    const { updater, handlers } = fixture();
    await updater.check();
    handlers.set('/api/extensions/update', () => Response.json({ isUpToDate: true }));
    await updater.update();
    assert.equal(updater.getState().phase, 'updated');
});

test('非 Git 安装和不完整返回值不显示已经最新', async () => {
    const { updater, handlers } = fixture();
    for (const data of [{}, { isUpToDate: true, currentBranchName: '', currentCommitHash: '' }, { isUpToDate: 'false' }]) {
        handlers.set('/api/extensions/version', () => Response.json(data));
        await updater.check();
        assert.equal(updater.getState().phase, 'check-failed');
    }
});

test('找不到自己的安装时不会猜测目录或更新其他插件', async () => {
    const { updater, calls, handlers } = fixture();
    handlers.set('/api/extensions/discover', () => Response.json([{ name: 'third-party/Other', type: 'local' }]));
    await updater.check(); await updater.update();
    assert.equal(updater.getState().phase, 'check-failed');
    assert.deepEqual(calls.map(call => call.url), ['/api/extensions/discover']);
});

test('订阅收到状态变化，读取副本不能改写内部状态', async () => {
    const { updater } = fixture();
    const phases = [];
    const unsubscribe = updater.subscribe(state => phases.push(state.phase));
    updater.getState().phase = 'updated';
    await updater.check();
    assert.deepEqual(phases, ['checking', 'available']);
    unsubscribe(); await updater.update();
    assert.equal(phases.length, 2);
});

test('内部更新成功先显示成功再直接刷新，不检查生成、保存或未保存内容', async () => {
    const nodes = [], calls = [], toasts = [];
    const hooks = registerHooks({ load(url, context, next) {
        if (new URL(url).pathname.endsWith('/panel.js')) return { format: 'module', shortCircuit: true, source: `
            export function element(tag,text,className) {
                const node={tag,textContent:text,className,children:[],classList:{add(){}},
                    append(...items){this.children.push(...items)},setAttribute(){},addEventListener(){}};
                globalThis.pluginUpdateNodes.push(node);return node;
            }
            export function textButton(text,action) {const node=element('button',text);node.action=action;return node;}
            export function createTheatrePanel(ctx,state,actions) {
                state.saving=state.updating=true;
                actions.playground.getStates=()=>{throw Error('不应检查生成状态')};
                actions.playground.session.hasUnsaved=()=>{throw Error('不应检查保存状态')};
                return {refresh(){},refreshStatus(){},open(){}};
            }
        ` };
        const result = next(url, context);
        if (new URL(url).pathname.endsWith('/index.js')) return { ...result,
            source: String(result.source).replace('pluginUrl: import.meta.url',
                "pluginUrl: 'https://tavern.test/scripts/extensions/third-party/Tea-Party-Side-Story/index.js'") };
        return result;
    } });
    const context = { extensionSettings: { teahouse: { enabled: true, favorites: {}, libraryUrl: '' } }, chat: [],
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }), saveSettingsDebounced() {}, registerMacro() {},
        eventTypes: {}, eventSource: { on() {} }, SlashCommandParser: { addCommandObject() {} }, SlashCommand: { fromProps: value => value } };
    const previous = Object.fromEntries(['SillyTavern', 'document', 'fetch', 'location', 'toastr', 'pluginUpdateNodes']
        .map(key => [key, globalThis[key]]));
    let reloads = 0;
    Object.assign(globalThis, { pluginUpdateNodes: nodes, SillyTavern: { getContext: () => context },
        document: { querySelector: selector => selector.startsWith('#extensions_settings') ? { append() {} } : null },
        location: { reload() {
            assert.ok(nodes.some(node => node.tag === 'button' && node.textContent === '成功' && node.hidden === false));
            reloads++;
        } }, toastr: { error: message => toasts.push(message) },
        fetch: async (url, options = {}) => {
            const value = String(url); calls.push({ value, options });
            if (value === '/api/extensions/discover') return Response.json([{ name: 'third-party/Tea-Party-Side-Story', type: 'local' }]);
            if (value === '/api/extensions/version') return Response.json({ currentBranchName: 'main', currentCommitHash: '1234567', isUpToDate: false });
            if (value === '/api/extensions/update') return Response.json({ isUpToDate: false });
            if (value.endsWith('/manifest.json')) return Response.json({ version: '0.5.3' });
            if (value.endsWith('/config.json')) return Response.json({});
            return new Response('', { status: 404 });
        },
    });
    try {
        const app = await import(`../index.js?plugin-update=${randomUUID()}`);
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(nodes.some(node => node.textContent === '版本：0.5.3'));
        await Promise.all([app.updatePlugin(), app.updatePlugin()]);
        assert.equal(reloads, 1, '重复点击只有一次刷新');
        assert.equal(calls.filter(call => call.value === '/api/extensions/update').length, 1);
        assert.deepEqual(toasts, []);
    } finally { Object.assign(globalThis, previous); hooks.deregister(); }
});
