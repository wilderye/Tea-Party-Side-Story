const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { harness: originalHarness } = require('./play-processing.browser.cjs');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const harness = originalHarness.replace('<meta charset="utf-8">', '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">');
const server = http.createServer(async (request, response) => {
    try {
        const name = decodeURIComponent(new URL(request.url, 'http://test').pathname.slice(1));
        if (!name) { response.setHeader('Content-Type', 'text/html; charset=utf-8'); return response.end(harness); }
        if (name === 'favicon.ico') { response.statusCode = 204; return response.end(); }
        const file = path.resolve(root, name);
        if (!file.startsWith(root + path.sep) || !/\.(js|css|svg|woff2)$/.test(file)) { response.statusCode = 404; return response.end(); }
        response.setHeader('Content-Type', name.endsWith('.css') ? 'text/css' : name.endsWith('.svg') ? 'image/svg+xml'
            : name.endsWith('.woff2') ? 'font/woff2' : 'text/javascript');
        response.end(await fs.readFile(file));
    } catch (error) { response.statusCode = 500; response.end(error.message); }
});
const button = (scope, name) => scope.getByRole('button', { name, exact: true }).filter({ visible: true });
async function open(page, route, id) {
    await button(page, '打开小剧场面板').click();
    const panel = page.locator(':is(#teahouse-panel,.tea-panel-surface[data-active=true])');
    await button(panel, '剧场演出').click();
    if (route === 'chat') {
        await button(panel, '历史记录').click();
        await panel.locator(`[data-chat-id="${id}"] .play-history-open`).click();
    }
    const surface = route === 'chat' ? panel.locator('.play-branch-page').filter({ visible: true }) : panel.locator(`[data-record="${id}"]`);
    await surface.locator('.play-assistant-message').last().waitFor();
    return { panel, surface, reply: surface.locator('.play-assistant-message').last() };
}
const settle = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
async function chatLayout(ui) {
    return ui.surface.evaluate(node => {
        const feed = node.querySelector('.play-chat-feed'), content = feed.querySelector('.play-feed-content');
        const compose = node.querySelector('.play-compose'), last = content.querySelector('.play-assistant-message:last-child');
        const actions = last?.querySelector('.play-message-actions');
        return { feedHeight: feed.clientHeight, contentHeight: content.getBoundingClientRect().height,
            contentGap: compose.getBoundingClientRect().top - content.getBoundingClientRect().bottom,
            actionGap: actions ? compose.getBoundingClientRect().top - actions.getBoundingClientRect().bottom : null,
            bottomPadding: parseFloat(getComputedStyle(content).paddingBottom),
            inputBottom: compose.getBoundingClientRect().bottom, pageBottom: node.getBoundingClientRect().bottom,
            remaining: feed.scrollHeight - feed.clientHeight - feed.scrollTop };
    });
}
async function assertChatLayout(ui) {
    const layout = await chatLayout(ui);
    assert.ok(Math.abs(layout.inputBottom - layout.pageBottom) <= 1, 'I17 input stays at the bottom');
    if (layout.contentHeight <= layout.feedHeight + 1 || layout.remaining <= 1) {
        assert.ok(Math.abs(layout.contentGap) <= 1, 'I17 content meets the input area without unused space below');
        assert.ok(Math.abs(layout.actionGap - layout.bottomPadding) <= 1, 'I17 final actions retain only the normal content padding');
    }
    return layout;
}
async function check(page, ui, text, active = false, saving = false) {
    assert.equal(await button(ui.reply, '重新生成').isDisabled(), active || saving, 'I02/I14 regenerate permission');
    const continuation = ui.reply.getByRole('button', { name: '续写', exact: true, includeHidden: true });
    assert.equal(await continuation.evaluate(node => !node.hidden && !node.disabled), !!text && !active && !saving, 'I02/I15 continue body rule');
    assert.equal(await ui.reply.locator('.play-waiting').count() > 0, active && !text, 'I14 actual waiting only');
    assert.equal(await ui.reply.locator('.is-generating').count() > 0, active, 'I14 actual generation style only');
    assert.equal(await ui.panel.getByText('结束未完成回复', { exact: true }).count(), 0, 'I14 no finish entry');
    assert.doesNotMatch(await ui.reply.innerText(), /这次生成未完成，没有已保存的正文/);
    assert.ok(await ui.panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1), 'I17 no horizontal overflow');
    await button(ui.reply, '重新生成').scrollIntoViewIfNeeded();
    assert.ok(await button(ui.reply, '重新生成').evaluate(node => {
        const box = node.getBoundingClientRect(), top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return node.contains(top);
    }), 'I17 action reachable');
    assert.equal(await page.locator('vite-error-overlay,nextjs-portal').count(), 0);
    if (await ui.surface.evaluate(node => node.classList.contains('play-branch-page'))) await assertChatLayout(ui);
}
async function verifyChatReading(page, ui, id, viewport) {
    const short = await assertChatLayout(ui);
    await page.setViewportSize({ width: viewport.width, height: viewport.height + 160 });
    await settle(page);
    const taller = await assertChatLayout(ui);
    assert.ok(taller.contentHeight < taller.feedHeight, 'I17 short transcript has available space');
    assert.ok(Math.abs(taller.actionGap - short.actionGap) <= 1, 'I17 extra viewport space stays above the transcript');
    await page.setViewportSize(viewport); await settle(page);
    await page.evaluate(async id => {
        for (let index = 0; index < 2; index++) {
            const chat = await testHistory.getChat(id), resultId = crypto.randomUUID();
            const result = chat.messages.find(message => message.role === 'assistant').results[0];
            await testHistory.begin({ roundId: id, chatMode: true, operation: 'send', prompt: '故事里的客人走了进来。',
                character: ctx.characters[0], context: result.context, resultId, startedAt: new Date().toISOString() });
            await testHistory.saveResult(id, resultId, { text: Array.from({ length: 20 }, (_, paragraph) =>
                `第${paragraph + 1}段。窗外的雨慢慢停了下来，客人坐在桌边，听他说起远方的故事。`).join('\n\n'),
                status: 'complete', finishedAt: new Date().toISOString() });
        }
    }, id);
    await page.reload(); await page.waitForFunction(() => window.ready);
    ui = await open(page, 'chat', id);
    const feed = ui.surface.locator('.play-chat-feed');
    assert.ok((await chatLayout(ui)).contentHeight > (await chatLayout(ui)).feedHeight, 'I17 long transcript scrolls');
    await button(ui.reply, '重新生成').click();
    await page.waitForFunction(() => runtime.getStates().some(job => job.phase === 'generating'));
    const story = '他推开窗，晚风吹进屋里。\n\n远处的灯光映在湿润的街道上。';
    await page.evaluate(story => emitGeneration(story), story); await settle(page);
    await feed.evaluate(node => { node.scrollTop = 0; }); await settle(page);
    const reading = () => feed.evaluate(node => {
        const heading = node.closest('.play-branch-page').querySelector('.play-chat-heading');
        const top = Math.max(node.getBoundingClientRect().top, heading.getBoundingClientRect().bottom);
        const anchor = [...node.querySelectorAll('[data-read-anchor]')].find(item =>
            item.getClientRects().length && item.getBoundingClientRect().height && item.getBoundingClientRect().bottom > top + 1);
        return { anchor: anchor?.dataset.readAnchor, offset: anchor ? anchor.getBoundingClientRect().top - top : null,
            remaining: node.scrollHeight - node.clientHeight - node.scrollTop };
    });
    const original = await reading();
    assert.ok(original.anchor && original.remaining > 100, 'I17 reader is viewing an earlier message');
    const extended = story + '\n\n他转身，给客人倒了一杯热茶。';
    for (const command of ['text', 'finish']) {
        await page.evaluate(({ command, text }) => { if (command === 'text') emitGeneration(text); else finishGeneration(text); }, { command, text: extended });
        if (command === 'finish') await page.waitForFunction(() => runtime.getStates().length === 0 && !runtime.session.hasUnsaved());
        await settle(page);
        const current = await reading();
        assert.equal(current.anchor, original.anchor, 'I17 updates keep the same earlier paragraph');
        assert.ok(Math.abs(current.offset - original.offset) <= 1, 'I17 updates do not shift the reading position');
        assert.ok(current.remaining > 100, 'I17 updates do not pull the reader to the bottom');
    }
    if (process.env.TEA_QA_DIR) await page.screenshot({ path: path.join(process.env.TEA_QA_DIR, `reading-layout-${viewport.width}.png`) });
    await feed.evaluate(node => { node.scrollTop = node.scrollHeight; }); await settle(page);
    await ui.reply.getByText('他转身，给客人倒了一杯热茶。', { exact: true }).waitFor();
    await assertChatLayout(ui);
    assert.equal(await button(ui.reply, '重新生成').isDisabled(), false);
}
async function verify(browser, url, viewport, route) {
    const context = await browser.newContext({ viewport, isMobile: viewport.width <= 760, hasTouch: viewport.width <= 760 });
    const page = await context.newPage(), errors = [], heights = new Map();
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (['error', 'warning'].includes(message.type())) errors.push(message.text()); });
    try {
        await page.goto(url); await page.waitForFunction(() => window.ready);
        assert.equal(page.url(), url); assert.equal(await page.title(), '小剧场设置与原文编辑验证');
        assert.equal(await page.evaluate(() => innerWidth), viewport.width);
        const id = await page.evaluate(() => seed.a);
        for (const text of ['', '已保存正文', '长正文。\n\n'.repeat(30)]) for (const status of (text ? ['complete', 'unfinished', 'stopped', 'failed'] : ['stopped', 'unfinished', 'failed'])) {
            await page.evaluate(async ({ id, text, status }) => {
                const chat = await testHistory.getChat(id), old = chat.messages[1].results[0];
                const resultId = crypto.randomUUID();
                await testHistory.begin({ roundId: id, operation: 'regenerate', replaceResultId: old.id,
                    character: ctx.characters[0], context: old.context, resultId, startedAt: new Date().toISOString() });
                await testHistory.saveResult(id, resultId, { text, status, finishedAt: status === 'unfinished' ? null : new Date().toISOString(),
                    ...(status === 'failed' ? { error: { code: 'generation_failed', message: '模拟模型失败' } } : {}) });
            }, { id, text, status });
            await page.reload(); await page.waitForFunction(() => window.ready);
            const ui = await open(page, route, id);
            await check(page, ui, text);
            assert.ok((await ui.panel.innerText()).includes('茶话会'), 'page not blank');
            const height = await ui.reply.locator(route === 'record' ? '.play-result' : '.play-results').evaluate(node => node.getBoundingClientRect().height);
            if (!heights.has(text)) heights.set(text, height);
            if (status === 'unfinished') assert.ok(Math.abs(height - heights.get(text)) <= 2, 'I17 historic state does not enlarge body');
            if (status === 'unfinished' && text === '已保存正文' && process.env.TEA_QA_DIR) {
                await page.screenshot({ path: path.join(process.env.TEA_QA_DIR, `restored-${route}-${viewport.width}.png`) });
            }
        }
        await page.reload(); await page.waitForFunction(() => window.ready);
        let ui = await open(page, route, id);
        await button(ui.reply, '重新生成').click();
        await page.waitForFunction(() => typeof finishGeneration === 'function');
        await check(page, ui, '', true);
        await page.evaluate(() => emitGeneration('本页尚未保存的片段'));
        await page.reload(); await page.waitForFunction(() => window.ready);
        ui = await open(page, route, id);
        await check(page, ui, '');
        assert.equal(await page.evaluate(() => runtime.getStates().length), 0, 'I12 real reload discards old jobs');
        assert.equal(await page.evaluate(() => captured.length), 0, 'I13 reopening does not send model request');
        await button(ui.reply, '重新生成').click();
        await page.waitForFunction(() => typeof finishGeneration === 'function');
        await page.evaluate(() => finishGeneration('雨声渐停，他合上书，走到窗边。'));
        await page.waitForFunction(() => runtime.getStates().length === 0 && !runtime.session.hasUnsaved());
        await ui.reply.getByText('雨声渐停，他合上书，走到窗边。', { exact: true }).waitFor();
        await check(page, ui, '雨声渐停，他合上书，走到窗边。');
        for (const outcome of ['success', 'failure']) {
            const calls = await page.evaluate(() => captured.length);
            await page.evaluate(outcome => {
                const save = testHistory.saveResult;
                window.originalSave = save; window.releaseSave = null;
                testHistory.saveResult = async (...args) => {
                    await new Promise(resolve => window.releaseSave = resolve);
                    if (outcome === 'failure') throw Error('synthetic storage failure');
                    return save(...args);
                };
            }, outcome);
            await button(ui.reply, '重新生成').click();
            await page.waitForFunction(calls => captured.length > calls && runtime.getStates().some(job => job.phase === 'generating'), calls);
            await page.evaluate(() => finishGeneration('雨声渐停，他合上书，走到窗边。'));
            await page.waitForFunction(() => typeof releaseSave === 'function' && runtime.session.pendingOperations().some(operation => operation.saving));
            await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
            assert.equal(await page.evaluate(() => runtime.getStates().length), 0, 'I05 task released independently of save');
            await check(page, ui, '雨声渐停，他合上书，走到窗边。', false, true);
            await page.evaluate(() => releaseSave());
            await page.waitForFunction(() => !runtime.session.pendingOperations().some(operation => operation.saving));
            await page.evaluate(() => { testHistory.saveResult = originalSave; });
            await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
            await check(page, ui, '雨声渐停，他合上书，走到窗边。');
        }
        await button(ui.reply, '续写').click();
        await page.waitForFunction(() => runtime.getStates().some(job => job.phase === 'generating'));
        await page.evaluate(() => { emitGeneration('雨声渐停，他合上书，走到窗边。窗外的灯还亮着。'); finishGeneration('雨声渐停，他合上书，走到窗边。窗外的灯还亮着。'); });
        await page.waitForFunction(() => runtime.getStates().length === 0 && !runtime.session.hasUnsaved());
        await ui.reply.getByText('雨声渐停，他合上书，走到窗边。窗外的灯还亮着。', { exact: true }).waitFor();
        assert.equal(await page.evaluate(id => testHistory.getChat(id).then(chat => chat.messages[1].results.length), id), 1, 'I09 continuation preserves version count');
        assert.deepEqual(await page.evaluate(() => ctx.chat), [{ mes: '原聊天', is_user: false }], 'I16 main chat untouched');
        if (process.env.TEA_QA_DIR) await page.screenshot({ path: path.join(process.env.TEA_QA_DIR, `resumed-${route}-${viewport.width}.png`) });
        if (route === 'chat') await verifyChatReading(page, ui, id, viewport);
        assert.deepEqual(errors, []);
        console.log(JSON.stringify({ url, viewport, route, passed: true, states: 11, realReload: true, readingLayout: route === 'chat', errors }));
    } finally { await context.close(); }
}
(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    if (process.env.TEA_QA_DIR) await fs.mkdir(process.env.TEA_QA_DIR, { recursive: true });
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    try {
        const url = `http://127.0.0.1:${server.address().port}/`;
        for (const viewport of [{ width: 1332, height: 896 }, { width: 390, height: 844 }, { width: 320, height: 740 }]) {
            for (const route of ['record', 'chat']) await verify(browser, url, viewport, route);
        }
    } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error); process.exitCode = 1; });
