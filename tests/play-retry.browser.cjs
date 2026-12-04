// Browser plugin not available. Playwright/Edge uses synthetic characters,
// settings, history and HTTP replies; no real Tavern profile is accessed.
// Flow: settings -> retry switches/numbers -> send -> countdown -> retry or stop.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { harness: originalHarness } = require('./play-processing.browser.cjs');
const http = require('node:http'), fs = require('node:fs/promises'), path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const harness = originalHarness.replace('<meta charset="utf-8">', '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">')
    .replace("import {createTheatrePanel} from '/panel.js';", `import {createTheatrePanel} from '/panel.js';
import {createPreparedPlayRequest} from '/play-request.js';
import {createDiagnostics} from '/diagnostics.js';
const diagnostics=window.diagnostics=createDiagnostics({storage:localStorage});`)
    .replace(/prepareRequest:async request=>\{window\.captured\.push\(request\.environment\);[\s\S]*?\}\}\}\);/, `
diagnostics,prepareRequest:async request=>{
    window.captured.push(request.environment);window.capturedPrompts.push(request.prompt);
    ctx.getRequestHeaders=()=>({'Content-Type':'application/json'});
    ctx.extractMessageFromData=data=>data.text;
    return createPreparedPlayRequest(ctx,{messages:[{role:'user',content:request.prompt}],
        model:'synthetic-model',chat_completion_source:request.environment.api.mode==='custom'?'custom':'openai',stream:false},
        {prefix:request.continueMessage,continueExtra:request.continueExtra,reasoning:{extractReasoningFromData:data=>data.thought||''}});
}});`)
    .replace('{...libraryActions,playground:runtime,promptFavorites}', '{...libraryActions,playground:runtime,promptFavorites,diagnostics}');
assert.notEqual(harness, originalHarness);
assert.ok(harness.includes('return createPreparedPlayRequest'));
const streamingHarness = originalHarness.replace('<meta charset="utf-8">', '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">')
    .replace('window.captured=[];window.capturedPrompts=[];', `settings.playRetry={rateLimit:true,empty:true,maxRetries:10,intervalSeconds:0.05};
window.captured=[];window.capturedPrompts=[];window.requestAttempts=0;`)
    .replace(/prepareRequest:async request=>\{window\.captured\.push\(request\.environment\);[\s\S]*?\}\}\}\);/, `prepareRequest:async request=>{
    let attempts=0;window.captured.push(request.environment);window.streamBase=request.continueMessage||'';
    return{send:({onText,signal})=>{
        window.requestAttempts++;attempts++;
        if(attempts===1)return Promise.resolve(window.streamBase);
        return new Promise((resolve,reject)=>{window.emitGeneration=onText;window.finishGeneration=resolve;
            signal.addEventListener('abort',()=>reject(signal.reason),{once:true});});
    }};
}});`);
assert.ok(streamingHarness.includes('window.requestAttempts++'));
const server = http.createServer(async (request, response) => {
    try {
        const url = new URL(request.url, 'http://test'), name = url.pathname.slice(1);
        if (!name) {
            response.setHeader('Content-Type', 'text/html; charset=utf-8');
            return response.end(url.searchParams.has('stream-ui') ? streamingHarness : harness);
        }
        if (name === 'favicon.ico') { response.statusCode = 204; return response.end(); }
        if (name === 'api/plugins/tea-prompt-capture/stream') { response.statusCode = 204; return response.end(); }
        const file = path.resolve(root, name);
        if (!file.startsWith(root + path.sep) || !/\.(js|css|svg|woff2)$/.test(file)) { response.statusCode = 404; return response.end(); }
        response.setHeader('Content-Type', name.endsWith('.css') ? 'text/css' : name.endsWith('.svg') ? 'image/svg+xml' : name.endsWith('.woff2') ? 'font/woff2' : 'text/javascript');
        response.end(await fs.readFile(file));
    } catch (error) { response.statusCode = 500; response.end(error.message); }
});

async function verifyStreaming(page, url, viewport) {
    await page.goto(`${url}?stream-ui`); await page.waitForFunction(() => window.ready);
    assert.equal(page.url(), `${url}?stream-ui`); assert.equal(await page.title(), '小剧场设置与原文编辑验证');
    await page.getByRole('button', { name: '打开小剧场面板', exact: true }).click();
    const panel = page.locator(':is(#teahouse-panel,.tea-panel-surface[data-active=true])');
    const button = name => panel.getByRole('button', { name, exact: true }).filter({ visible: true });
    const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await button('剧场演出').click();
    const retryText = '正在进行第 1/10 次自动重试。';
    async function checkStream(surface, label) {
        await surface.getByText(retryText, { exact: true }).waitFor();
        assert.equal(await page.evaluate(() => runtime.getStates().length), 1);
        assert.equal(await surface.locator('.play-assistant-message .play-stop').filter({ visible: true }).count(), 0);
        await page.evaluate(() => emitGeneration(`${window.streamBase} \n`)); await settle();
        assert.equal(await surface.getByText(retryText, { exact: true }).isVisible(), true, '空白和续写原文仍不算新正文');
        await page.evaluate(() => emitGeneration(window.streamBase + Array.from({ length: 35 }, (_, index) => `模拟正文第${index + 1}段。`).join('\n\n')));
        await surface.getByText('模拟正文第35段。', { exact: true }).last().waitFor(); await settle();
        assert.equal(await surface.getByText(retryText, { exact: true }).isVisible(), false, '重试出字后立即隐藏提示');
        assert.equal(await surface.locator('.play-assistant-message .play-stop').filter({ visible: true }).count(), 0);
        const samples = await surface.evaluate(node => new Promise(resolve => {
            const feed = node.querySelector('.play-feed'), ai = [...feed.querySelectorAll('.play-assistant-message')].at(-1);
            const footer = ai.querySelector('.play-message-actions'), input = node.querySelector('.play-input-row'), samples = [];
            const sample = () => {
                const gap = input.getBoundingClientRect().top - footer.getBoundingClientRect().bottom;
                samples.push({ gap, bottomDistance: feed.scrollHeight - feed.clientHeight - feed.scrollTop,
                    marginBottom: getComputedStyle(ai).marginBottom });
            };
            sample(); emitGeneration(runtime.getState().text + '\n\n' + '本次新增正文。\n\n'.repeat(4));
            requestAnimationFrame(() => { sample(); requestAnimationFrame(() => { sample(); resolve(samples); }); });
        }));
        assert.ok(samples.every(sample => Math.abs(sample.bottomDistance) < 1), `${label}正文更新的每一帧都跟随底部：${JSON.stringify(samples)}`);
        assert.ok(samples.every(sample => Math.abs(sample.gap - samples[0].gap) < 1), `${label}新增文字不会占入底部空白：${JSON.stringify(samples)}`);
        assert.equal(samples[0].marginBottom, '0px');
        const branch = label !== 'original';
        if (branch) {
            const expectedGap = viewport.width > 1200 ? 42 : viewport.width > 760 ? 40 : 34;
            assert.ok(Math.abs(samples[0].gap - expectedGap) < 1, `分支只保留正文容器和输入区留白：${samples[0].gap}`);
            const feed = surface.locator('.play-feed');
            await feed.evaluate(node => { node.scrollTop -= 200; }); await settle();
            const anchor = await feed.evaluate(node => {
                const top = node.getBoundingClientRect().top;
                const paragraph = [...node.querySelectorAll('[data-read-anchor]')].find(item => item.getBoundingClientRect().bottom > top + 130);
                return { id: paragraph.dataset.readAnchor, offset: paragraph.getBoundingClientRect().top - top };
            });
            await page.evaluate(() => emitGeneration(runtime.getState().text + '\n\n向上阅读时新增的正文。'));
            await settle();
            const after = await feed.evaluate((node, anchor) => node.querySelector(`[data-read-anchor="${anchor.id}"]`).getBoundingClientRect().top - node.getBoundingClientRect().top, anchor);
            assert.ok(Math.abs(after - anchor.offset) < 1, '向上阅读时收到正文保持原段落位置');
            await feed.evaluate(node => { node.scrollTop = node.scrollHeight; }); await settle();
        }
        if (process.env.TEA_QA_DIR) {
            await fs.mkdir(process.env.TEA_QA_DIR, { recursive: true });
            await page.screenshot({ path: path.join(process.env.TEA_QA_DIR, `retry-stream-${label}-${viewport.width}.png`) });
        }
        if (label === 'branch') {
            await surface.getByRole('button', { name: '停止所有生成', exact: true }).click(); await page.waitForFunction(() => runtime.getStates().length === 0);
            await settle();
            assert.equal(await surface.locator('.play-assistant-message').last().locator('.play-results').getAttribute('data-status'), 'stopped');
        } else {
            await page.evaluate(() => finishGeneration(runtime.getState().text));
            await page.waitForFunction(() => runtime.getStates().length === 0);
        }
        await settle();
        assert.equal(await surface.locator('.play-stop').filter({ visible: true }).count(), 0);
        console.log(`PASS retry streaming ${label} ${viewport.width}: prompt cleared, composer stop available, same-frame scrolling (${JSON.stringify(samples)})`);
    }
    const original = panel.locator('.play-page:not(.play-history-page):not(.play-branch-page)').filter({ visible: true }).first();
    await panel.getByRole('textbox', { name: '小剧场提示词', exact: true }).fill('模拟重试出字');
    await button('发送小剧场').click(); await checkStream(original, 'original');
    await button('历史记录').click();
    const seedId = await page.evaluate(() => seed.a);
    await panel.locator(`.play-history-directory [data-chat-id="${seedId}"] .play-history-open`).click();
    const branch = panel.locator('.play-branch-page').filter({ visible: true });
    await branch.getByRole('textbox', { name: '分支聊天输入', exact: true }).fill('模拟分支重试出字');
    await branch.locator('.play-send').click(); await checkStream(branch, 'branch');
    await branch.locator('.play-assistant-message').last().getByRole('button', { name: '续写', exact: true }).click();
    await checkStream(branch, 'continuation');
}

async function verify(page, url, viewport) {
    const calls = [];
    let responses = [];
    await page.route('**/api/backends/chat-completions/generate', async route => {
        calls.push({ body: route.request().postData(), at: Date.now() });
        const next = responses.shift() || { status: 429, json: { error: { message: 'synthetic rate limit', code: 429 } } };
        await route.fulfill(next);
    });
    const panel = page.locator(':is(#teahouse-panel,.tea-panel-surface[data-active=true])');
    const button = name => panel.getByRole('button', { name, exact: true }).filter({ visible: true });
    const retry = panel.locator('.play-retry-settings');
    const rateLimit = retry.getByRole('checkbox', { name: '429 时重试', exact: true });
    const http500 = retry.getByRole('checkbox', { name: '500 时重试', exact: true });
    const http503 = retry.getByRole('checkbox', { name: '503 时重试', exact: true });
    const empty = retry.getByRole('checkbox', { name: '空内容时重试', exact: true });
    const maxRetries = retry.getByRole('spinbutton', { name: '自动重试次数', exact: true });
    const interval = retry.getByRole('spinbutton', { name: '重试间隔（秒）', exact: true });
    const input = panel.getByRole('textbox', { name: '小剧场提示词', exact: true });
    const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem('processingSettings')).playRetry);
    const idle = () => page.waitForFunction(() => runtime.getStates().length === 0);
    const openSettings = async () => { await button('设置').click(); await retry.scrollIntoViewIfNeeded(); };
    const closeSettings = () => button(viewport.width > 760 ? '设置' : '返回剧场演出').click();
    const send = async prompt => { await input.fill(prompt); await button('发送小剧场').click(); };
    const screenshot = async name => {
        if (!process.env.TEA_QA_DIR) return;
        await fs.mkdir(process.env.TEA_QA_DIR, { recursive: true });
        await page.screenshot({ path: path.join(process.env.TEA_QA_DIR, `retry-${name}-${viewport.width}.png`) });
    };
    const latest = async () => page.evaluate(async () => {
        const rows = await runtime.listRounds((await runtime.listCharacters()).find(character => character.avatar === 'A.png').id);
        return runtime.getRound(rows.at(-1).id);
    });
    await page.goto(url); await page.waitForFunction(() => window.ready);
    assert.equal(page.url(), url); assert.equal(await page.title(), '小剧场设置与原文编辑验证');
    await page.getByRole('button', { name: '打开小剧场面板', exact: true }).click();
    await button('剧场演出').click(); await openSettings();
    assert.equal(await rateLimit.isChecked(), false); assert.equal(await http500.isChecked(), false);
    assert.equal(await http503.isChecked(), false); assert.equal(await empty.isChecked(), false);
    assert.equal(await maxRetries.inputValue(), '3'); assert.equal(await interval.inputValue(), '2');
    const layout = await retry.evaluate(section => {
        const rect = node => {
            const box = node.getBoundingClientRect();
            return { x: box.x, y: box.y, right: box.right, bottom: box.bottom, width: box.width, height: box.height };
        };
        const group = section.parentElement;
        return { heading: group.querySelector('h3').textContent, next: group.nextElementSibling.querySelector('h3').textContent,
            descriptions: section.querySelectorAll('p').length,
            conditions: [...section.querySelectorAll('.play-retry-condition')].map(rect),
            numbers: [...section.querySelectorAll('.play-retry-number')].map(field => ({
                name: rect(field.firstChild), input: rect(field.querySelector('input')), unit: field.querySelector('.play-retry-unit').textContent,
            })) };
    });
    assert.equal(layout.heading, '自动重试'); assert.equal(layout.next, '插件日志'); assert.equal(layout.descriptions, 0);
    assert.equal(layout.conditions.length, 4);
    assert.equal(layout.conditions[0].y, layout.conditions[1].y, '前两个重试条件同一行');
    const [count, spacing] = layout.numbers;
    assert.deepEqual(layout.numbers.map(field => field.unit), ['次', '秒']);
    assert.ok(layout.numbers.every(field => field.input.height === 36 && field.input.width === 72), '两端数字框均为72×36，不随页面宽度撑开');
    if (viewport.width > 760) {
        assert.ok(layout.conditions.every(item => item.y === layout.conditions[0].y), '电脑端四个重试条件同一行');
        assert.ok(Math.abs(count.name.y + count.name.height / 2 - count.input.y - count.input.height / 2) <= 1);
        assert.ok(count.name.right < count.input.x && spacing.name.right < spacing.input.x, '电脑端名称在左，输入框在右');
        assert.equal(count.input.x, spacing.input.x, '两行数字框对齐');
        assert.ok(spacing.input.y >= count.input.bottom + 12, '电脑端两项上下排列');
        assert.ok(count.input.width <= 100, '短数字不占满页面宽度');
    } else {
        assert.equal(layout.conditions[2].y, layout.conditions[3].y, '手机端后两个重试条件同一行');
        assert.ok(layout.conditions[2].y >= layout.conditions[0].bottom, '手机端重试条件分两行排列');
        assert.ok(Math.abs(layout.conditions[0].x - layout.conditions[2].x) <= 1 && Math.abs(layout.conditions[1].x - layout.conditions[3].x) <= 1, '手机端两列对齐');
        assert.ok(layout.conditions.every(item => item.height <= 46), '手机端重试条件不换行撑高');
        assert.ok(count.name.bottom + 7 <= count.input.y && spacing.name.bottom + 7 <= spacing.input.y, '手机端名称在上，输入框在下');
        assert.equal(count.input.y, spacing.input.y, '手机端两组并排且输入框对齐');
        assert.ok(count.input.right < spacing.input.x);
    }
    await screenshot('defaults');
    await rateLimit.check(); await http500.check(); await http503.check(); await empty.check(); await maxRetries.fill('2');
    assert.deepEqual(await saved(), { rateLimit: true, http500: true, http503: true, empty: true, maxRetries: 2, intervalSeconds: 2 });
    await maxRetries.fill('-1'); await interval.click(); assert.equal(await maxRetries.inputValue(), '2');
    await interval.fill(''); await rateLimit.click(); assert.equal(await interval.inputValue(), '2');
    await rateLimit.check();
    const bounds = await retry.evaluate(node => ({ left: node.getBoundingClientRect().left, right: node.getBoundingClientRect().right,
        overflow: node.scrollWidth - node.clientWidth }));
    assert.ok(bounds.left >= 0 && bounds.right <= viewport.width && bounds.overflow <= 1);
    await screenshot('settings'); await closeSettings();

    responses = [{ status: 429, json: { error: { message: 'synthetic rate limit', code: 429 } } },
        { json: { text: '', thought: 'discarded thought' } }, { json: { text: '自动重试成功的正文',
            futureProvider: { state: 'keep-unknown-metadata', values: ['provider-new-state'] } } }];
    await send('重试验证');
    await panel.getByText('遇到 429，2 秒后进行第 1/2 次自动重试。', { exact: true }).waitFor();
    assert.equal(await panel.locator('.play-assistant-message .play-stop').filter({ visible: true }).count(), 0, '只有一条生成时使用输入框旁的停止按钮');
    assert.equal(await button('停止所有生成').isEnabled(), true);
    await screenshot('countdown');
    await panel.getByText('遇到 429，1 秒后进行第 1/2 次自动重试。', { exact: true }).waitFor();
    await panel.getByText('遇到空内容，2 秒后进行第 2/2 次自动重试。', { exact: true }).waitFor();
    await idle(); await panel.getByText('自动重试成功的正文', { exact: true }).waitFor();
    assert.equal(calls.length, 3); assert.ok(calls.every(call => call.body === calls[0].body));
    assert.ok(calls[1].at - calls[0].at >= 1900 && calls[2].at - calls[1].at >= 1900);
    const round = await latest(); assert.equal(round.results.length, 1); assert.equal(round.results[0].status, 'complete');
    assert.equal(round.results[0].extra.reasoning, '');
    assert.equal(await page.evaluate(() => captured.length), 1);
    await screenshot('success');

    await send('停止等待');
    await panel.getByText('遇到 429，2 秒后进行第 1/2 次自动重试。', { exact: true }).waitFor();
    await button('停止所有生成').click(); await idle();
    await page.waitForTimeout(2100);
    assert.equal(calls.length, 4); assert.equal((await latest()).results[0].status, 'stopped');
    const timeline = await page.evaluate(() => diagnostics.export());
    assert.match(timeline, /开始第 2\/2 次自动重试/); assert.doesNotMatch(timeline, /discarded thought|自动重试成功的正文/);

    responses = [{ status: 500, json: { error: true } },
        { status: 503, json: { error: { message: 'synthetic unavailable', code: 503 } } },
        { json: { text: '500和503重试成功' } }];
    await send('500和503倒计时验证');
    await panel.getByText('遇到 500，2 秒后进行第 1/2 次自动重试。', { exact: true }).waitFor();
    await panel.getByText('遇到 503，2 秒后进行第 2/2 次自动重试。', { exact: true }).waitFor();
    await idle(); await panel.getByText('500和503重试成功', { exact: true }).waitFor();
    assert.equal(calls.length, 7);

    await openSettings(); await rateLimit.uncheck(); await http500.uncheck(); await http503.uncheck(); await interval.fill('0.1'); await closeSettings();
    await send('仅空内容重试'); await idle();
    assert.equal(calls.length, 8); assert.equal((await latest()).results[0].status, 'failed');
    responses = [{ status: 500, json: { error: true } }];
    await send('关闭500不重试'); await idle(); assert.equal(calls.length, 9); assert.equal((await latest()).results[0].status, 'failed');
    responses = [{ status: 503, json: { error: { code: 503, message: 'unavailable' } } }];
    await send('关闭503不重试'); await idle(); assert.equal(calls.length, 10); assert.equal((await latest()).results[0].status, 'failed');
    responses = [{ json: { text: '' } }, { json: { text: '单独开启空内容重试成功' } }];
    await send('空内容单独开关'); await idle(); assert.equal(calls.length, 12);
    assert.equal((await latest()).results[0].text, '单独开启空内容重试成功');

    await openSettings(); await rateLimit.check(); await http500.check(); await http503.check(); await empty.uncheck(); await closeSettings();
    responses = [{ json: { text: '' } }]; await send('仅状态码重试'); await idle(); assert.equal(calls.length, 13);
    responses = [{ status: 429, json: { error: 'rate limited' } }, { json: { text: '单独开启429重试成功' } }];
    await send('429单独开关'); await idle(); assert.equal(calls.length, 15);

    await openSettings(); await empty.check(); await closeSettings();
    await send('次数用尽'); await idle();
    assert.equal(calls.length, 18); assert.match((await latest()).results[0].error.message, /已自动重试 2 次/);
    await panel.getByText('synthetic rate limit\n已自动重试 2 次。', { exact: true }).waitFor();
    await screenshot('exhausted');

    await page.reload(); await page.waitForFunction(() => window.ready);
    await page.getByRole('button', { name: '打开小剧场面板', exact: true }).click();
    await button('剧场演出').click(); await openSettings();
    assert.equal(await rateLimit.isChecked(), true); assert.equal(await http500.isChecked(), true);
    assert.equal(await http503.isChecked(), true); assert.equal(await empty.isChecked(), true);
    assert.equal(await maxRetries.inputValue(), '2'); assert.equal(await interval.inputValue(), '0.1');
    assert.equal(calls.length, 18, '刷新页面不恢复已结束的自动重试');
    const logs = panel.locator('.tea-diagnostics').filter({ visible: true });
    await logs.getByRole('button', { name: '查看日志', exact: true }).click();
    const text = await logs.locator('.tea-log-list').innerText();
    assert.match(text, /keep-unknown-metadata/); assert.match(text, /provider-new-state/);
    assert.doesNotMatch(text, /自动重试成功的正文|discarded thought/);
    const received = await page.evaluate(() => diagnostics.read().entries.filter(entry => entry.received));
    assert.ok(received.every(entry => entry.requestId && entry.attempt > 0));
    assert.deepEqual([...new Set(received.slice(0, 3).map(entry => entry.attempt))], [1, 2, 3]);
    const downloading = page.waitForEvent('download');
    await logs.getByRole('button', { name: '导出日志', exact: true }).click();
    const exported = await fs.readFile(await (await downloading).path(), 'utf8');
    assert.match(exported, /keep-unknown-metadata/); assert.doesNotMatch(exported, /自动重试成功的正文|discarded thought/);
    await logs.getByRole('button', { name: '查看日志', exact: true }).scrollIntoViewIfNeeded();
    await screenshot('logs');
}

(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    let browser;
    try {
        browser = await chromium.launch({ channel: 'msedge', headless: true });
        const url = `http://127.0.0.1:${server.address().port}/`;
        for (const viewport of [{ width: 1332, height: 896 }, { width: 390, height: 844 }, { width: 320, height: 700 }]) {
            const context = await browser.newContext({ viewport, isMobile: viewport.width < 760, hasTouch: viewport.width < 760 });
            const page = await context.newPage(), errors = [];
            page.on('pageerror', error => errors.push(error.message));
            page.on('console', message => { if (['error', 'warning'].includes(message.type())) errors.push(message.text()); });
            try {
                await verify(page, url, viewport);
                // Simulated HTTP 429/500/503 requests intentionally produce browser HTTP errors.
                assert.deepEqual(errors.filter(message => !/Failed to load resource: the server responded with a status of (?:429|500|503)/.test(message)), []);
                console.log(`PASS automatic retry ${viewport.width}x${viewport.height}: defaults, persistence, switches, shared limit, identical HTTP payload, countdown, stop and layout (${url})`);
            } finally { await context.close(); }
            const streaming = await browser.newContext({ viewport, isMobile: viewport.width < 760, hasTouch: viewport.width < 760 });
            const streamingPage = await streaming.newPage(), streamingErrors = [];
            streamingPage.on('pageerror', error => streamingErrors.push(error.message));
            streamingPage.on('console', message => { if (['error', 'warning'].includes(message.type())) streamingErrors.push(message.text()); });
            try {
                await verifyStreaming(streamingPage, url, viewport);
                assert.deepEqual(streamingErrors, []);
            } finally { await streaming.close(); }
        }
    } finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error); process.exitCode = 1; });
