import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createPlaySession } from '../play-session.js';
import { createPlayground } from '../playground.js';
import { getPlayActionPermission } from '../play-message-context.js';
import { playStartRound, PlayHistoryError } from '../play-history.js';
import { memoryFiles, characterA, contextA, deferred, time } from './play-fixture.js';

const turn = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate) {
    for (let index = 0; index < 200; index++) { if (predicate()) return; await turn(); }
    assert.fail('Invariant schedule did not settle');
}

function assertPermissions(chat, model, query = getPlayActionPermission) {
    const message = chat.messages.at(-1);
    for (const result of message.results) for (const action of ['again', 'continue']) {
        const occupied = model.active.has(result.id) || model.saving.has(result.id);
        const allowed = !occupied && (action === 'again' || !!result.text?.trim());
        for (const target of [{ chat, messageId: message.id }, { round: playStartRound(chat) }]) {
            assert.equal(query(action, { ...target, resultId: result.id }).available, allowed,
                `I01/I02/I14 ${action} ${result.id} ${result.status}`);
        }
    }
}

test('I01/I02/I14/I15 历史字段变换不改变实际占用和正文规则', () => {
    const user = { id: 'user', role: 'user', text: '虚构提示词' };
    const model = { active: new Set(), saving: new Set() };
    for (const status of ['unfinished', 'preparing', 'generating', 'retry-wait', 'complete', 'stopped', 'failed']) {
        for (const text of ['', '已保存正文']) for (const work of ['none', 'generation', 'closed', 'saving', 'failed', 'waiting']) {
            const result = { id: 'result', status, text, startedAt: time(0), finishedAt: status === 'unfinished' ? null : time(1) };
            const chat = { id: 'chat', startMessageIds: ['user', 'assistant'], messages: [user,
                { id: 'assistant', role: 'assistant', results: [result], selectedResultId: result.id }] };
            model.active = new Set(work === 'generation' ? [result.id] : []);
            model.saving = new Set(work === 'saving' ? [result.id] : []);
            const jobs = ['generation', 'closed'].includes(work)
                ? [{ resultId: result.id, messageId: 'assistant', phase: 'generating', closed: work === 'closed' }] : [];
            const pending = ['saving', 'failed', 'waiting'].includes(work)
                ? [{ kind: 'result', resultId: result.id, saving: work === 'saving', failed: work === 'failed' }] : [];
            assertPermissions(chat, model, (action, target) => getPlayActionPermission(action, { ...target, jobs, pending }));
        }
    }
});

test('I04/I07 队列只报告正在执行的目标，无关失败不重复执行或传播', async () => {
    for (const order of [[0, 1], [1, 0]]) {
        const ids = ['a', 'b'], persisted = new Map(), calls = [], gates = [deferred(), deferred()];
        const history = { getChat: async () => ({ format: 2, id: 'chat', revision: 'saved', startMessageIds: [], messages: [
            { id: 'assistant', role: 'assistant', results: ids.map(id => ({ id, text: '原文', status: 'unfinished' })) }] }),
        saveResult: async (chatId, id, update) => {
            calls.push(id); await gates[ids.indexOf(id)].promise; persisted.set(id, structuredClone(update));
        } };
        const session = createPlaySession(history);
        await session.getChat('chat');
        const changes = order.map(index => session.finish('chat', ids[index], { text: ids[index], status: 'complete' }));
        const results = changes.map(change => change.completion.catch(error => error));
        await until(() => calls.length === 1);
        assert.deepEqual(session.pendingOperations().filter(item => item.saving).map(item => item.resultId), [ids[order[0]]], 'I07 one executing item');
        gates[order[0]].reject(Error('synthetic storage failure'));
        await results[0];
        await until(() => calls.length === 2);
        assert.deepEqual(session.pendingOperations().filter(item => item.saving).map(item => item.resultId), [ids[order[1]]], 'I04 independent target advances');
        gates[order[1]].resolve(); await results[1];
        assert.deepEqual(calls, order.map(index => ids[index]), 'I04 no automatic failed replay');
        assert.equal(persisted.has(ids[order[1]]), true);
        assert.equal(session.hasUnsaved(), true, 'I07 valid failed body retained');
        assert.equal(session.pendingOperations().some(item => item.saving), false, 'I02 execution released');
    }
});

test('I07 失效保存不重建目标、不保留未保存标记', async () => {
    for (const code of ['result_missing', 'message_missing', 'chat_missing', 'result_finished']) {
        const session = createPlaySession({ getChat: async () => ({ format: 2, id: 'chat', messages: [
            { id: 'assistant', role: 'assistant', results: [{ id: 'result', text: '正文' }] }] }),
        saveResult: async () => { throw new PlayHistoryError(code, 'synthetic removed target'); } });
        await session.getChat('chat');
        await assert.rejects(session.finish('chat', 'result', { text: '正文' }).completion, { code });
        assert.equal(session.hasUnsaved(), false, `I07 ${code}`);
        assert.equal(session.pendingOperations().length, 0);
    }
});

async function generationFixture() {
    const files = memoryFiles(), initial = await files.begin();
    await files.store.saveResult(initial.id, initial.results[0].id, { text: '版本原文', status: 'complete', finishedAt: time(1) });
    const calls = [], saves = [], save = files.store.saveResult.bind(files.store), begin = files.store.begin.bind(files.store);
    let fail = false, clock = 10;
    files.store.saveResult = async (...args) => {
        if (fail) throw Error('synthetic storage failure');
        const value = await save(...args); saves.push(args[1]); return value;
    };
    files.store.begin = async (...args) => { const value = await begin(...args); saves.push(args[0].resultId); return value; };
    const makeService = () => createPlayground({ history: files.store, uuid: randomUUID, now: () => time(clock++),
        captureEnvironment: () => ({ character: characterA, context: contextA }), isCurrent: () => true,
        prepareRequest: async request => ({ send: options => {
            assert.ok(saves.includes(request.generationId), 'I06 start saved before model request');
            const gate = deferred(); calls.push({ request, options, gate }); return gate.promise;
        } }) });
    const service = makeService(); await service.getChat(initial.id);
    return { ...files, service, makeService, calls, saves, id: initial.id, oldId: initial.results[0].id, fail: value => { fail = value; } };
}

test('I02/I03/I05/I06/I08—I11 生成命令与异步结果变换保持正文、数量和选择', async () => {
    for (const route of ['round', 'chat']) for (const operation of ['again', 'continue', 'another']) for (const outcome of ['complete', 'failed', 'stopped']) {
        const f = await generationFixture(), chat = f.service.session.currentChat(f.id), message = chat.messages[1];
        const start = () => route === 'round'
            ? operation === 'again' ? f.service.regenerate(f.id, f.oldId) : operation === 'continue'
                ? f.service.continueResult(f.id, f.oldId) : f.service.generateAnother(f.id)
            : operation === 'again' ? f.service.regenerateChat(f.id, message.id, f.oldId) : operation === 'continue'
                ? f.service.continueChat(f.id, message.id, f.oldId) : f.service.generateChatVersion(f.id, message.id);
        const task = start();
        await until(() => f.calls.length === 1);
        const call = f.calls[0], id = call.request.generationId, prefix = operation === 'continue' ? '版本原文' : '';
        assert.equal(f.service.getStates().length, 1, 'I03 one active operation');
        if (operation !== 'another') await assert.rejects(start(), { code: 'busy' });
        for (const text of [prefix + '片段', prefix + '完整新文', prefix + '完整新文']) call.options.onText(text);
        if (operation === 'another') await f.service.setMessageVersion(f.id, message.id, f.oldId, id);
        if (outcome === 'complete') call.gate.resolve(prefix + '完整新文');
        else if (outcome === 'failed') call.gate.reject(Error('synthetic model failure'));
        else f.service.stop(id);
        await task;
        const beforeLate = f.service.session.currentChat(f.id);
        call.options.onText('迟到内容'); call.options.onReasoning({ reasoning: '迟到思考' }); call.gate.resolve('迟到结果');
        await turn();
        assert.deepEqual(f.service.session.currentChat(f.id), beforeLate, 'I05 old callbacks inert');
        assert.equal(f.service.getStates().length, 0, 'I05 task released');
        assertPermissions(beforeLate, { active: new Set(), saving: new Set() }, (action, target) => f.service.getActionPermission(action, target));
        const saved = await f.createStore().getChat(f.id), results = saved.messages[1].results;
        assert.equal(results.length, operation === 'another' ? 2 : 1, 'I09 version count');
        assert.equal(results.find(result => result.id === id).text, prefix + '完整新文', 'I10 snapshot appended once');
        if (operation === 'another') {
            assert.equal(results[0].text, '版本原文', 'I11 independent body');
            assert.equal(saved.messages[1].selectedResultId, f.oldId, 'I11 later selection preserved');
        }
        const result = results.find(result => result.id === id);
        await f.store.saveResult(f.id, id, result);
        assert.deepEqual((await f.createStore().getChat(f.id)).messages[1].results, results, 'I08 repeated save idempotent');
    }
});

test('I02/I04/I06 有效失败正文按依赖补存，独立版本不受失败阻挡', async () => {
    for (const action of ['again', 'continue']) {
        const f = await generationFixture(), task = f.service.generateAnother(f.id);
        await until(() => f.calls.length === 1);
        const call = f.calls[0], id = call.request.generationId;
        f.fail(true); call.gate.resolve('未保存正文'); await task;
        assertPermissions(f.service.session.currentChat(f.id), { active: new Set(), saving: new Set() }, (action, target) => f.service.getActionPermission(action, target));
        const before = f.service.session.currentChat(f.id);
        assert.equal(await (action === 'again' ? f.service.regenerate(f.id, id) : f.service.continueResult(f.id, id)), null);
        assert.deepEqual(f.service.session.currentChat(f.id), before, 'I06 dependency failure leaves target intact');
        assert.equal(f.calls.length, 1, 'I06 no model request after failed dependency');
        const independent = f.service.regenerate(f.id, f.oldId);
        await until(() => f.calls.length === 2);
        f.calls[1].gate.resolve('独立版本'); await independent;
        assert.equal(f.service.session.currentResult(f.id, id).text, '未保存正文', 'I04 body retained');
        f.fail(false);
        const retry = action === 'again' ? f.service.regenerate(f.id, id) : f.service.continueResult(f.id, id);
        await until(() => f.calls.length === 3);
        assert.ok(f.saves.includes(id), 'I06 necessary dependency confirmed');
        f.calls[2].gate.resolve((action === 'continue' ? '未保存正文' : '') + '完成'); await retry;
        await f.service.session.flush(f.id);
        assert.equal(f.service.session.hasUnsaved(), false);
    }
});

test('I12/I13 重建页面只恢复实际保存内容，读取不伪造结束或请求', async () => {
    for (const text of ['', '实际保存正文']) for (const written of [false, true]) {
        const f = memoryFiles(), chat = await f.begin();
        const patch = { text, status: 'unfinished', finishedAt: null };
        const acknowledgement = deferred(), entered = deferred();
        const oldPage = createPlaySession({ ...f.store, saveResult: async (...args) => {
            if (written) await f.store.saveResult(...args);
            entered.resolve(); await acknowledgement.promise;
        } });
        await oldPage.getChat(chat.id);
        const oldSave = oldPage.finish(chat.id, chat.results[0].id, patch).completion;
        await entered.promise;
        const before = new Map(f.files), requests = [];
        const service = createPlayground({ history: f.createStore(), captureEnvironment: () => ({ character: characterA, context: contextA }),
            isCurrent: () => true, prepareRequest: async request => { requests.push(request); return { send: async () => '新正文' }; } });
        const restored = await service.getChat(chat.id);
        assert.equal(restored.messages[1].results[0].text, written ? text : '', `I12 written=${written}`);
        assert.equal(service.getStates().length, 0, 'I12 no inherited work');
        assertPermissions(restored, { active: new Set(), saving: new Set() }, (action, target) => service.getActionPermission(action, target));
        assert.deepEqual(f.files, before, 'I13 reads do not write terminal state');
        assert.equal(requests.length, 0);
        assert.equal('finishUnfinishedChat' in service, false, 'I14 no artificial finish API');
        acknowledgement.resolve(); await oldSave;
    }
});

test('I02/I05/I09—I13 固定种子的合法命令序列保持产品不变量', async () => {
    for (const seed of [7, 31, 103]) {
        let state = seed;
        const choose = count => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % count; };
        const f = await generationFixture(), commands = [];
        for (let step = 0; step < 12; step++) {
            const before = await f.service.getChat(f.id), message = before.messages[1];
            const target = message.results[choose(message.results.length)], operation = ['again', 'continue', 'another'][choose(3)];
            const outcome = ['complete', 'failed', 'stopped'][choose(3)], count = f.calls.length;
            commands.push({ operation, target: message.results.indexOf(target), outcome });
            try {
                const task = operation === 'again' ? f.service.regenerate(f.id, target.id) : operation === 'continue'
                    ? f.service.continueResult(f.id, target.id) : f.service.generateAnother(f.id);
                await until(() => f.calls.length > count);
                const call = f.calls.at(-1), id = call.request.generationId;
                const text = (operation === 'continue' ? target.text : '') + `第${step}次新内容`;
                call.options.onText(text); call.options.onText(text);
                if (outcome === 'complete') call.gate.resolve(text);
                else if (outcome === 'failed') call.gate.reject(Error('synthetic request failure'));
                else f.service.stop(id);
                await task;
                const after = f.service.session.currentChat(f.id), results = after.messages[1].results;
                assert.equal(results.length, message.results.length + (operation === 'another' ? 1 : 0), 'I09');
                assert.equal(results.find(result => result.id === id).text, text, 'I10');
                for (const untouched of message.results.filter(result => result.id !== target.id || operation === 'another')) {
                    assert.deepEqual(results.find(result => result.id === untouched.id), untouched, 'I11');
                }
                call.options.onText('迟到正文'); call.options.onReasoning({ reasoning: '迟到思考' });
                await turn(); assert.deepEqual(f.service.session.currentChat(f.id), after, 'I05');
                if (choose(3) === 0) {
                    const fresh = f.makeService();
                    assert.deepEqual(await fresh.getChat(f.id), await f.createStore().getChat(f.id), 'I12');
                    f.service = fresh;
                }
                assertPermissions(await f.service.getChat(f.id), { active: new Set(), saving: new Set() },
                    (action, target) => f.service.getActionPermission(action, target));
            } catch (error) { error.message += `\nseed=${seed} commands=${JSON.stringify(commands)}`; throw error; }
        }
    }
});
