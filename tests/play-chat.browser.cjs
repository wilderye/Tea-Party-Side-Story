// Browser plugin not available. Use the repository's synthetic panel harness.
// Flow: original pair -> new branch -> chat -> history/search -> favorites -> return.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { harness } = require('./play-processing.browser.cjs');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const server = http.createServer(async (request, response) => {
    try {
        const name = new URL(request.url, 'http://test').pathname.slice(1);
        if (!name) { response.setHeader('Content-Type', 'text/html; charset=utf-8'); return response.end(harness); }
        if (name === 'favicon.ico') { response.statusCode = 204; return response.end(); }
        if (name === 'thumbnail') { response.setHeader('Content-Type','image/svg+xml'); return response.end('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#739785"/></svg>'); }
        if (!/^(?:[\w-]+\.(?:js|css)|vendor\/markdown-it\.js|assets\/tea-party\.svg|assets\/fonts\/[\w-]+\.woff2)$/.test(name)) {
            response.statusCode = 404; return response.end();
        }
        response.setHeader('Content-Type', name.endsWith('.css') ? 'text/css' : name.endsWith('.svg') ? 'image/svg+xml'
            : name.endsWith('.woff2') ? 'font/woff2' : 'text/javascript');
        response.end(await fs.readFile(path.join(root, name)));
    } catch (error) { response.statusCode = 500; response.end(error.message); }
});
const settle = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
async function expandReplyTools(message) {
    const more = message.getByRole('button', { name: '更多回复操作', exact: true });
    if (await more.isVisible()) await more.click();
}
async function screenshot(page, name) {
    if (!process.env.TEA_QA_DIR) return;
    await fs.mkdir(process.env.TEA_QA_DIR, { recursive: true });
    await page.screenshot({ path: path.join(process.env.TEA_QA_DIR, name) });
}
async function verifyDeletionControls(page, branch, viewport) {
    const activate = async locator => viewport.width <= 760 ? locator.tap() : locator.click();
    const input = branch.getByRole('textbox', { name: '分支聊天输入', exact: true });
    await input.fill('取消删除后保留的草稿');
    await settle(page);
    await branch.evaluate(node => {
        const measure = message => {
            const rect = message.getBoundingClientRect();
            const parts = [message.querySelector('.play-user-text,.play-results'), message.querySelector('.play-message-meta'),
                message.querySelector('.play-message-avatar'), ...message.querySelectorAll('.play-header-actions button,.play-message-actions button')];
            return parts.map(part => {
                const box = part.getBoundingClientRect();
                const visible = !!part.getClientRects().length;
                return { width: box.width, height: box.height, x: visible ? box.x - rect.x : 0, y: visible ? box.y - rect.y : 0, visible };
            });
        };
        window.deleteBaseline = [...node.querySelectorAll('[data-message-id]')].map(message => ({
            message, body: message.querySelector('.play-user-text,.play-results'),
            anchors: [...message.querySelectorAll('[data-read-anchor]')], geometry: measure(message),
            disabled: [...message.querySelectorAll('button')].map(button => button.disabled),
        }));
        window.measureDeleteMessage = measure;
        window.deleteMenuNodes = [...node.querySelector('.play-chat-menu .tea-sort-menu').children];
        window.deleteCalls = [];
        window.deleteOriginals = { getChatWindow: runtime.getChatWindow, process: runtime.display.process };
        runtime.getChatWindow = (...args) => { deleteCalls.push('read'); return deleteOriginals.getChatWindow(...args); };
        runtime.display.process = (...args) => { deleteCalls.push('process'); return deleteOriginals.process(...args); };
    });
    const enter = async () => {
        await activate(branch.getByRole('button', { name: '聊天操作', exact: true }));
        await activate(branch.getByRole('button', { name: '删除', exact: true }));
        await settle(page);
        assert.equal(await branch.locator('.play-delete-selected,.play-delete-checkbox:checked').count(), 0, '进入时包括最新楼层在内全部未选中');
        assert.equal(await branch.getByRole('button', { name: '确认删除', exact: true }).isDisabled(), true);
        assert.equal(await branch.locator('.play-delete-controls span').textContent(), '请选择要从哪里开始删除');
        assert.equal(await branch.locator('[data-chat-action]:not([data-chat-action="more"]):not([data-chat-action="inspect"]):not([data-chat-action="favorite"]):not(:disabled)').filter({ visible: true }).count(), 0);
        assert.equal(await branch.locator('[data-chat-action="more"], [data-chat-action="inspect"], [data-chat-action="favorite"]').evaluateAll(buttons => buttons.every(button => !button.disabled)), true);
    };
    const verifyGeometry = async () => {
        assert.equal(await branch.evaluate(node => deleteBaseline.every(saved => {
            const current = measureDeleteMessage(saved.message);
            return saved.body === saved.message.querySelector('.play-user-text,.play-results')
                && saved.anchors.every(anchor => saved.body.contains(anchor))
                && saved.geometry.every((part, index) => Object.keys(part).every(key => typeof part[key] === 'number'
                    ? Math.abs(part[key] - current[index][key]) < 1 : part[key] === current[index][key]))
                && deleteMenuNodes.every((button, index) => button === node.querySelector('.play-chat-menu .tea-sort-menu').children[index]);
        })), true, '删除选择不重建正文或菜单，正文、头像和原有按钮的尺寸与相对位置不变');
    };
    await enter(); await verifyGeometry();
    assert.equal(await branch.evaluate(node => [...node.querySelectorAll('.play-delete-checkbox')].every(checkbox => {
        const message = checkbox.closest('[data-message-id]').getBoundingClientRect(), box = checkbox.getBoundingClientRect();
        const feed = node.querySelector('.play-chat-feed').getBoundingClientRect(), avatar = checkbox.parentElement.querySelector('.play-message-avatar').getBoundingClientRect();
        return Math.abs(box.x - message.x - (matchMedia('(max-width:760px)').matches ? 10 : -24)) < 1
            && Math.abs(box.y - message.y - 24) < 1 && box.width === 18 && box.height === 18
            && box.left >= feed.left && (box.right <= avatar.left || box.left >= avatar.right || box.bottom <= avatar.top || box.top >= avatar.bottom);
    })), true, '小方框沿用手机位置，电脑仅横移，且不被裁切或遮挡头像');
    await branch.locator('.play-header-actions').first().click({ force: true });
    await branch.getByRole('button', { name: '生成新版本', exact: true }).click({ force: true });
    await branch.evaluate(node => {
        for (const tools of node.querySelectorAll('.play-header-actions,.play-message-actions')) {
            tools.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        }
    });
    assert.equal(await branch.locator('.play-delete-selected').count(), 0, '禁用按钮及工具区不能选中删除起点');
    assert.equal(await branch.locator('.play-edit-form').count(), 0);
    const controls = branch.locator('.play-delete-controls');
    await branch.locator('.play-delete-checkbox').last().click();
    assert.equal(await branch.locator('.play-delete-selected').count(), 1);
    await controls.getByRole('button', { name: '取消', exact: true }).click();
    await settle(page); await verifyGeometry();
    assert.equal(await branch.locator('.play-delete-checkbox,.play-delete-selected').count(), 0);
    assert.equal(await input.inputValue(), '取消删除后保留的草稿');
    assert.equal(await page.evaluate(() => deleteBaseline.every(saved => [...saved.message.querySelectorAll('button')]
        .every((button, index) => button.disabled === saved.disabled[index]))), true, '取消后恢复原有权限，原本禁用的按钮仍禁用');
    await enter(); await verifyGeometry();
    await branch.locator('.play-chat-feed').evaluate(node => node.dispatchEvent(new Event('scroll')));
    await settle(page); await verifyGeometry();
    await page.evaluate(() => runtime.publish({ roundId: 'another-chat', phase: 'generating', resultId: 'another-result' }));
    await settle(page);
    assert.equal(await branch.locator('[data-chat-action]:not([data-chat-action="more"]):not([data-chat-action="inspect"]):not([data-chat-action="favorite"]):not(:disabled)').filter({ visible: true }).count(), 0, '其他聊天状态通知不会启用删除模式中会改动聊天的按钮');
    assert.equal(await page.evaluate(() => deleteCalls.length), 0, '进入、取消不读取聊天或重新处理显示文字');
    await page.evaluate(() => {
        runtime.getChatWindow = deleteOriginals.getChatWindow; runtime.display.process = deleteOriginals.process;
        deleteBaseline = null; deleteMenuNodes = null; deleteOriginals = null;
    });
}
async function verifyDeletionNavigation(page, url, viewport) {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await page.goto(url); await page.waitForFunction(() => window.ready);
    assert.equal(page.url(), url);
    assert.match(await page.title(), /小剧场/);
    await page.getByRole('button', { name: '打开小剧场面板', exact: true }).click();
    const panel = page.locator(':is(#teahouse-panel,.tea-panel-surface[data-active=true])');
    const button = (scope, name) => scope.getByRole('button', { name, exact: true }).filter({ visible: true });
    const activate = locator => viewport.width <= 760 ? locator.tap() : locator.click();
    assert.match(await panel.innerText(), /茶话会/);
    await button(panel, '剧场演出').click(); await panel.locator('[data-record]').first().waitFor();
    const id = await page.evaluate(async () => {
        const source = await runtime.getChat(seed.a), branch = await runtime.createBranch(source.id, source.messages[1].id);
        const text = Array.from({ length: 18 }, (_, index) => `虚构段落 ${index + 1}。` + '用于检查删除时的阅读按钮。'.repeat(6)).join('\n\n');
        for (let index = 0; index < 14; index++) {
            const resultId = crypto.randomUUID(), stamp = new Date().toISOString();
            await testHistory.begin({ roundId: branch.id, chatMode: true, operation: 'send', character: ctx.characters[0],
                prompt: `删除阅读定位${index}\n\n${text}`, resultId, startedAt: stamp, context: source.messages[1].results[0].context });
            await testHistory.saveResult(branch.id, resultId, { text: `虚构 AI 消息 ${index}\n\n${text}`, status: 'complete', finishedAt: stamp });
        }
        return branch.id;
    });
    const original = await page.evaluate(id => runtime.getChat(id), id), mainChat = await page.evaluate(() => structuredClone(ctx.chat));
    await button(panel, '历史记录').click(); await panel.locator(`[data-chat-id="${id}"] .play-history-open`).click();
    const branch = panel.locator('.play-branch-page'), feed = branch.locator('.play-chat-feed');
    await branch.locator(`[data-message-id="${original.messages.at(-1).id}"]`).waitFor(); await settle(page);
    assert.equal(await branch.locator('[data-message-id]').count(), 24);
    const input = branch.getByRole('textbox', { name: '分支聊天输入', exact: true, includeHidden: true });
    await input.fill('删除时保留的未发送草稿');
    const controls = branch.locator('.play-delete-controls'), description = controls.locator('span');
    const enter = async () => {
        await activate(button(branch, '聊天操作')); await activate(button(branch, '删除')); await settle(page);
    };
    await enter(); await activate(branch.locator('.play-delete-checkbox').last());
    const selectedDescription = await description.textContent();
    assert.equal(selectedDescription, '将删除所选消息到最后，共 1 条消息');
    for (const role of ['assistant', 'user']) {
        const message = branch.locator(`.play-${role}-message`).last(), top = button(message, '回到这条消息开头');
        await top.scrollIntoViewIfNeeded(); await settle(page);
        await screenshot(page, `deletion-top-${role}-${viewport.width}.png`);
        assert.equal(await top.isEnabled(), true, '删除选择期间，长文的回顶按钮仍然可用');
        await activate(top); await settle(page);
        const visibleTop = await feed.evaluate(node => Math.max(node.getBoundingClientRect().top,
            matchMedia('(max-width:760px)').matches ? document.querySelector('.play-chat-heading').getBoundingClientRect().bottom : 0));
        assert.ok(Math.abs((await message.boundingBox()).y - visibleTop - 10) < 2, '删除时回顶准确显示消息开头');
        assert.equal(await description.textContent(), selectedDescription, '回顶不改变删除起点');
        await activate(button(message, role === 'user' ? '更多消息操作' : '更多回复操作'));
        if (role === 'assistant') {
            await activate(button(message, '查看实际提示词'));
            const viewer = panel.getByRole('dialog', { name: '实际发送的提示词', exact: true });
            await viewer.waitFor(); await activate(button(viewer, '关闭提示词查看')); await viewer.waitFor({ state: 'detached' });
            assert.equal(await description.textContent(), selectedDescription, '查看提示词不改变删除起点');
        }
        const favorite = message.locator('[data-chat-action="favorite"]');
        assert.equal(await favorite.isEnabled(), true);
        await activate(favorite); assert.equal(await favorite.getAttribute('aria-pressed'), 'true');
        await page.waitForFunction(() => !runtime.favoriteOperations.hasPending());
        await activate(favorite); assert.equal(await favorite.getAttribute('aria-pressed'), 'false');
        await page.waitForFunction(() => !runtime.favoriteOperations.hasPending());
        assert.equal(await description.textContent(), selectedDescription, '收藏及取消收藏不改变删除起点');
        assert.equal(await message.locator('[data-chat-action="edit"], [data-chat-action="remove"], [data-chat-action="visibility"]').evaluateAll(buttons => buttons.every(button => button.disabled)), true);
    }
    const jump = button(branch, '跳到最新消息');
    await jump.waitFor(); assert.equal(await jump.isEnabled(), true); await activate(jump);
    await page.waitForFunction(() => {
        const node = document.querySelector('.play-chat-feed');
        return node.scrollHeight - node.clientHeight - node.scrollTop < 2;
    });
    assert.equal(await description.textContent(), selectedDescription, '回底不改变删除起点');
    assert.equal(await branch.locator('.play-delete-checkbox:checked').count(), 1);
    await activate(button(controls, '取消')); await settle(page);
    assert.equal(await input.inputValue(), '删除时保留的未发送草稿');
    await button(branch, '关闭聊天页面').click();
    const directory = panel.locator('.play-history-directory'), search = directory.getByRole('searchbox', { name: '搜索历史记录', exact: true });
    if (!await search.isVisible()) await button(directory, '搜索历史记录').click();
    await search.fill('删除阅读定位0');
    await page.waitForFunction(() => document.querySelectorAll('.play-history-directory .play-history-row').length === 1);
    await directory.locator(`[data-chat-id="${id}"] .play-history-open`).click();
    const first = branch.locator(`[data-message-id="${original.messages[2].id}"]`);
    await first.waitFor(); await button(branch, '显示后面的消息').waitFor(); await settle(page);
    await enter(); await activate(first.locator('.play-delete-checkbox'));
    const count = original.messages.length - 2, expectedDescription = `将删除所选消息到最后，共 ${count} 条消息`;
    assert.equal(await description.textContent(), expectedDescription);
    await activate(button(branch, '显示后面的消息'));
    await branch.locator(`[data-message-id="${original.messages.at(-1).id}"]`).waitFor(); await settle(page);
    assert.equal(await description.textContent(), expectedDescription, '显示后面的消息保留删除起点');
    assert.equal(await branch.locator('.play-delete-checkbox:checked').count(), count);
    await feed.evaluate(node => { node.scrollTop = 0; }); await settle(page);
    await activate(jump); await settle(page);
    assert.equal(await branch.locator('[data-message-id]').count(), 24);
    assert.equal(await branch.locator('.play-delete-checkbox:checked').count(), 24, '删除起点移出显示范围后，后续消息仍保持选中');
    assert.equal(await description.textContent(), expectedDescription);
    await feed.evaluate(node => { node.scrollTop = 0; }); await settle(page);
    await activate(button(branch, '显示更早的消息')); await first.waitFor(); await settle(page);
    assert.equal(await description.textContent(), expectedDescription, '显示更早的消息后恢复原删除起点');
    assert.equal(await branch.locator('.play-delete-checkbox:checked').count(), count);
    await first.getByRole('button', { name: '回到这条消息开头', exact: true }).scrollIntoViewIfNeeded(); await settle(page);
    assert.equal(await first.getByRole('button', { name: '回到这条消息开头', exact: true }).isEnabled(), true, '新显示的更早消息也可以回顶');
    await screenshot(page, `deletion-navigation-${viewport.width}.png`);
    await activate(button(controls, '确认删除'));
    await page.waitForFunction(id => runtime.getChat(id).then(chat => chat.messages.length === 2), id);
    await controls.waitFor({ state: 'hidden' });
    const after = await page.evaluate(id => runtime.getChat(id), id);
    assert.deepEqual(after.messages, original.messages.slice(0, 2), '确认删除只删除指定消息及后续消息');
    assert.deepEqual(await page.evaluate(() => ctx.chat), mainChat);
    assert.equal(await page.evaluate(() => captured.length), 0, '阅读、收藏和删除不调用模型');
    assert.equal(await input.inputValue(), '删除时保留的未发送草稿');
    assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    assert.equal(await page.locator('vite-error-overlay, nextjs-portal').count(), 0);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ viewport, deletionNavigation: 'message top, latest, earlier/later ranges, prompt inspection, favorites, retained selection and precise deletion', passed: true }));
}
async function verifyReadingControls(page, panel, branch, viewport) {
    const feed = branch.locator('.play-chat-feed'), ai = branch.locator('.play-assistant-message').first();
    const title = branch.locator('.play-chat-heading');
    const tabs = panel.locator('.play-chat-catalog .tea-mobile-tabs');
    const offset = locator => locator.evaluate(node => -new DOMMatrixReadOnly(getComputedStyle(node).transform).m42 || 0);
    const top = ai.getByRole('button', { name: '回到这条消息开头', exact: true });
    const jump = branch.getByRole('button', { name: '跳到最新消息', exact: true });
    const branchButton = ai.getByRole('button', { name: '创建分支', exact: true, includeHidden: true });
    assert.equal(await branchButton.evaluate(node => !!node.closest('.play-message-meta')), true, '分支按钮在回复顶部');
    assert.equal(await ai.locator('.play-message-actions').getByRole('button', { name: '创建分支', exact: true }).count(), 0);
    await settle(page); await top.waitFor();
    const buttons = await ai.evaluate(node => {
        const top = node.querySelector('.play-message-top').getBoundingClientRect(), footer = node.querySelector('footer').getBoundingClientRect();
        return { right: top.right, footerRight: footer.right };
    });
    assert.ok(Math.abs(buttons.right - buttons.footerRight) < 2, '回顶按钮在回复右下角');
    await top.click(); await settle(page);
    const visibleTop = await feed.evaluate(node => {
        const heading = document.querySelector('.play-chat-heading');
        return Math.max(node.getBoundingClientRect().top, matchMedia('(max-width:760px)').matches ? heading.getBoundingClientRect().bottom : 0);
    });
    assert.ok(Math.abs((await ai.boundingBox()).y - visibleTop - 10) < 2, '回到回复开头且不被标题遮住');
    await jump.waitFor(); await screenshot(page, `branch-controls-${viewport.width}.png`);
    if (viewport.width <= 760) {
        const before = await feed.boundingBox();
        const touchScroll = async pixels => {
            await feed.evaluate((node, pixels) => {
                const point = new Touch({ identifier: 1, target: node, clientX: 180, clientY: 400 });
                node.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [point] }));
                node.scrollTop += pixels;
                node.dispatchEvent(new TouchEvent('touchend', { bubbles: true, touches: [] }));
            }, pixels);
            await settle(page); await feed.evaluate(node => node.dispatchEvent(new Event('scrollend')));
        };
        await touchScroll(22);
        assert.equal(await offset(tabs), 22); assert.equal(await offset(title), 22, '标题和栏目按相同距离移动');
        await touchScroll(120);
        const height = await title.evaluate(node => node.offsetHeight);
        assert.equal(await offset(title), 44 + height, '栏目及整个标题均收起');
        assert.ok((await title.boundingBox()).y + (await title.boundingBox()).height <= before.y + 1);
        const after = await feed.boundingBox();
        assert.equal(after.y, before.y); assert.equal(after.height, before.height, '标题收起不改变正文滚动区域');
        await screenshot(page, `branch-collapsed-${viewport.width}.png`);
        await touchScroll(-22);
        assert.equal(await offset(title), 22 + height, '反向滑动立即展开标题');
        await touchScroll(-120);
        assert.equal(await offset(title), 0); assert.equal(await offset(tabs), 0, '反向滑动完全展开');
        await touchScroll(22);
        const reading = await feed.evaluate(node => {
            const top = document.querySelector('.play-chat-heading').getBoundingClientRect().bottom;
            const anchor = [...node.querySelectorAll('[data-read-anchor]')].find(item => item.getBoundingClientRect().bottom > top + 1);
            return { id: anchor.dataset.readAnchor, offset: anchor.getBoundingClientRect().top - top };
        });
        await panel.getByRole('button', { name: '关闭面板', exact: true }).filter({ visible: true }).click();
        await panel.waitFor({ state: 'detached' });
        await page.getByRole('button', { name: '打开小剧场面板', exact: true }).click(); await settle(page);
        const restored = await feed.evaluate((node, reading) => {
            const top = document.querySelector('.play-chat-heading').getBoundingClientRect().bottom;
            return node.querySelector(`[data-read-anchor="${reading.id}"]`).getBoundingClientRect().top - top;
        }, reading);
        assert.ok(Math.abs(restored - reading.offset) < 2, `标题半收起时关闭再打开，按可见正文上边缘恢复阅读 ${reading.offset} → ${restored}`);
    }
    await jump.click(); await settle(page);
    assert.ok(await feed.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop < 2), '回底到最新消息');
    assert.equal(await jump.isVisible(), false, '回到底部后隐藏回底按钮');
}
async function verifyConcurrentControls(page, panel, branch) {
    const input = branch.getByRole('textbox', { name: '分支聊天输入', exact: true });
    const send = branch.locator('.play-send');
    await input.fill('并发分支A'); await send.click();
    await page.waitForFunction(() => runtime.getStates().some(job => job.phase === 'generating'));
    await page.evaluate(() => emitGeneration('并发A已收到正文\n\n'.repeat(45)));
    const latest = branch.locator('.play-assistant-message').last();
    await latest.getByText('并发A已收到正文', { exact: true }).first().waitFor();
    assert.equal(await latest.locator('.play-stop').isVisible(), false, '仅一份任务时使用输入框旁的停止按钮');
    assert.equal(await send.getAttribute('aria-label'), '停止所有生成');
    assert.equal(await branch.locator('.play-stop-all').count(), 0);
    await page.evaluate(async () => {
        const a = runtime.getStates()[0], chat = await runtime.getChat(a.roundId), b = await runtime.createBranch(chat.id, chat.messages[1].id);
        const character = ctx.characters.find(character => character.avatar === a.characterAvatar);
        void runtime.sendChat(b.id, { character, characterId: b.characterId, prompt: '并发分支B' });
    });
    await page.waitForFunction(() => runtime.getStates().filter(job => job.phase === 'generating').length === 2);
    await latest.locator('.play-stop').waitFor();
    assert.equal(await latest.locator('footer .play-result-status').count(), 0);
    const boxes = await latest.evaluate(node => {
        const stop = node.querySelector('.play-stop').getBoundingClientRect(), top = node.querySelector('.play-message-top').getBoundingClientRect();
        return { stop: { left: stop.left, right: stop.right, top: stop.top, bottom: stop.bottom },
            top: { left: top.left, right: top.right, top: top.top, bottom: top.bottom } };
    });
    assert.ok(boxes.stop.bottom <= boxes.top.top || boxes.stop.right <= boxes.top.left || boxes.top.right <= boxes.stop.left,
        '停止与回顶互不重叠；分支按钮在页头');
    await input.fill('尚未发送');
    assert.equal(await send.getAttribute('aria-label'), '停止所有生成');
    await latest.locator('.play-stop').click();
    await page.waitForFunction(() => runtime.getStates().length === 1);
    await latest.getByText('并发A已收到正文', { exact: true }).first().waitFor();
    assert.equal(await latest.locator('.play-stop').isVisible(), false);
    assert.equal(await latest.locator('footer').innerText().then(text => /已停止|正在生成|正在重试/.test(text)), false);
    assert.equal(await send.getAttribute('data-icon'), 'stop', '另一分支仍在生成时保留共同的总停止');
    await screenshot(page, `branch-stopped-${await page.evaluate(() => innerWidth)}.png`);
    await input.fill('');
    assert.equal(await send.getAttribute('aria-label'), '停止所有生成');
    await input.press('Control+Enter'); await settle(page);
    assert.equal(await page.evaluate(() => runtime.getStates().length), 1);
    await send.click(); await page.waitForFunction(() => runtime.getStates().length === 0);
    assert.equal(await send.getAttribute('aria-label'), '发送消息');
    await input.fill('快捷键停止当前分支'); await send.click();
    await page.waitForFunction(() => runtime.getStates().some(job => job.phase === 'generating'));
    await input.fill('快捷键停止后保留的草稿');
    await input.press('Control+Enter'); await settle(page);
    assert.equal(await page.evaluate(() => runtime.getStates().length), 1);
    assert.equal(await input.inputValue(), '快捷键停止后保留的草稿');
    await send.click(); await page.waitForFunction(() => runtime.getStates().length === 0);
    await input.fill(''); await settle(page);
    assert.equal(await input.evaluate(node => node.clientHeight), 44);
}
async function verify(page, url, viewport) {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await page.goto(url); await page.waitForFunction(() => window.ready);
    assert.equal(page.url(), url); assert.equal(await page.title(), '小剧场设置与原文编辑验证');
    await page.getByRole('button', { name: '打开小剧场面板', exact: true }).click();
    const panel = page.locator(':is(#teahouse-panel,.tea-panel-surface[data-active=true])'), button = name => panel.getByRole('button', { name, exact: true }).filter({ visible: true });
    await button('剧场演出').click();
    const seedId = await page.evaluate(() => seed.a);
    const original = panel.locator(`[data-record="${seedId}"]`);
    await original.locator('.play-assistant-message').waitFor();
    const originalFeed = panel.locator('.play-feed').filter({ visible: true });
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 200)));
    await originalFeed.evaluate(node => { node.scrollTop = 140; }); await settle(page);
    const oldScroll = await originalFeed.evaluate(node => node.scrollTop);
    await expandReplyTools(original);
    await original.getByRole('button', { name: '创建分支', exact: true }).click();
    const branch = panel.locator('.play-branch-page').filter({ visible: true });
    await branch.locator('[data-message-id]').first().waitFor();
    assert.equal(await button('历史记录').getAttribute('aria-pressed'), 'false');
    const branchId = await page.evaluate(async () => (await runtime.listChats((await runtime.listCharacters()).find(c => c.avatar === 'A.png').id)).find(row => row.branched).id);
    assert.notEqual(branchId, seedId);
    assert.equal(await branch.locator('[data-message-id]').count(), 2);
    await verifyReadingControls(page, panel, branch, viewport);
    const input = branch.getByRole('textbox', { name: '分支聊天输入', exact: true });
    await input.fill('多行待发送内容\n第二行\n第三行'); await settle(page);
    assert.ok(await input.evaluate(node => node.clientHeight > 44), '分支输入使用游玩记录的增高规则');
    await input.fill('给这段剧情接上下一幕'); await settle(page);
    assert.equal(await input.evaluate(node => node.clientHeight), 44, '删到一行后缩回');
    await button('发送消息').click();
    await page.waitForFunction(() => runtime.getStates().some(job => job.phase === 'generating'));
    await settle(page);
    assert.equal(await input.inputValue(), '');
    assert.equal(await input.evaluate(node => node.clientHeight), 44, '发送清空后输入框恢复一行');
    assert.equal(await branch.locator('footer .play-result-status').count(), 0, '不在按钮下另加生成状态');
    assert.equal(await branch.locator('.play-assistant-message').last().locator('.play-stop').isVisible(), false, '单份生成使用输入框旁的停止按钮');
    const generatingTools = await branch.locator('.play-assistant-message').last().locator('.play-header-actions').evaluate(tools =>
        [...tools.querySelectorAll('button')].filter(button => button.getClientRects().length).map(button => button.getAttribute('aria-label')));
    assert.deepEqual(generatingTools, ['收藏演出记录', '编辑回复原文', '更多回复操作'],
        '电脑和手机生成中都保留更多回复操作入口');
    await input.fill('下一轮尚未发送的草稿');
    assert.equal(await branch.getByRole('button', { name: '停止所有生成', exact: true }).count(), 1);
    assert.equal(await button('发送消息').count(), 0, '本分支生成时同一按钮切换为停止');
    assert.equal(await input.locator('..').locator('.play-send').getAttribute('aria-label'), '停止所有生成');
    await button('关闭聊天页面').click();
    await original.waitFor(); await settle(page);
    const returnScroll = await originalFeed.evaluate(node => node.scrollTop);
    assert.ok(Math.abs(returnScroll - oldScroll) < 3, `返回保留来源阅读位置：${oldScroll} → ${returnScroll}`);
    await page.evaluate(() => { emitGeneration('续聊后的最新AI回复'); finishGeneration('续聊后的最新AI回复'); });
    await page.waitForFunction(() => runtime.getStates().length === 0);
    await button('历史记录').click();
    const directory = panel.locator('.play-history-directory').filter({ visible: true });
    await directory.locator(`[data-chat-id="${branchId}"]`).waitFor();
    assert.equal(await directory.locator('.play-history-row').count(), 3, '当前角色两个对子与一个新分支都显示');
    assert.match(await directory.locator(`[data-chat-id="${branchId}"]`).innerText(), /续聊后的最新AI回复/);
    await screenshot(page, `chat-history-${viewport.width}.png`);
    if (viewport.width <= 760) await directory.getByRole('button', { name: '搜索历史记录', exact: true }).click();
    const search = directory.getByRole('searchbox', { name: '搜索历史记录', exact: true });
    await search.fill('给这段剧情接上下一幕');
    await page.waitForFunction(() => document.querySelectorAll('.play-history-row').length === 1);
    await directory.locator(`[data-chat-id="${branchId}"]`).locator('.play-history-open').click();
    await branch.locator('[data-message-id]').nth(3).waitFor();
    assert.equal(await input.inputValue(), '下一轮尚未发送的草稿');
    const oldAi = branch.locator('.play-assistant-message').first();
    assert.equal(await oldAi.locator('.play-count').isVisible(), false);
    assert.equal(await oldAi.getByRole('button', { name: '重新生成', exact: true }).count(), 0);
    await branch.getByText('续聊后的最新AI回复', { exact: true }).waitFor();
    await branch.getByRole('button', { name: '聊天操作', exact: true }).click();
    await branch.getByRole('button', { name: '收藏该聊天', exact: true }).click();
    await branch.getByRole('button', { name: '聊天操作', exact: true }).click();
    await branch.getByRole('button', { name: '取消收藏该聊天', exact: true }).waitFor();
    await page.waitForFunction(() => !runtime.favoriteOperations.hasPending());
    await screenshot(page, `branch-chat-${viewport.width}.png`);
    await branch.getByRole('button', { name: '聊天操作', exact: true }).click();
    await button('我的收藏').click();
    await button('演出记录').click();
    if (viewport.width <= 760) await panel.locator('.tea-story').filter({ visible: true }).first().click();
    await panel.locator('.play-favorite-content').getByText('续聊后的最新AI回复', { exact: true }).waitFor();
    assert.equal(await panel.locator('.play-favorite-reading[data-active=true] .play-sent-prompt-action').count(), 0,
        '整条聊天收藏不显示回复旁的查看提示词按钮');
    assert.equal(await panel.getByRole('button', { name: '编辑演出记录收藏', exact: true }).filter({ visible: true }).count(), 0);
    await button('前往分支').click();
    await branch.getByText('续聊后的最新AI回复', { exact: true }).waitFor();
    await button('关闭聊天页面').click();
    await panel.locator('.play-favorite-content').getByText('续聊后的最新AI回复', { exact: true }).waitFor();
    if (viewport.width <= 760) await button('返回收藏目录').click();
    await button('剧场演出').click();
    if (!await directory.isVisible()) await button('历史记录').click();
    await directory.locator(`[data-chat-id="${branchId}"]`).waitFor();
    await directory.locator(`[data-chat-id="${branchId}"]`).locator('.play-history-open').click();
    await branch.getByText('续聊后的最新AI回复', { exact: true }).waitFor();
    await input.fill('重开后保留草稿');
    await button('关闭面板').click(); await panel.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: '打开小剧场面板', exact: true }).click();
    await branch.getByText('续聊后的最新AI回复', { exact: true }).waitFor();
    assert.equal(await input.inputValue(), '重开后保留草稿');
    const latest = branch.locator('.play-assistant-message').last();
    await latest.getByRole('button', { name: '生成新版本', exact: true }).click();
    await page.waitForFunction(() => runtime.getStates().some(job => job.phase === 'generating'));
    await page.evaluate(() => { emitGeneration('新版本二'); finishGeneration('新版本二'); });
    await page.waitForFunction(() => runtime.getStates().length === 0);
    await latest.getByText('新版本二', { exact: true }).waitFor();
    assert.equal(await latest.locator('.play-count').getAttribute('aria-label'), '第 2 / 2 个结果，选择历史结果');
    await latest.getByRole('button', { name: '上一个结果', exact: true }).click();
    await latest.getByText('续聊后的最新AI回复', { exact: true }).waitFor();
    await latest.getByRole('button', { name: '收藏演出记录', exact: true }).click();
    await latest.getByRole('button', { name: '取消收藏', exact: true }).waitFor();
    await page.waitForFunction(() => !runtime.favoriteOperations.hasPending());
    await latest.getByRole('button', { name: '下一个结果', exact: true }).click();
    await latest.getByText('新版本二', { exact: true }).waitFor();
    const singleId = await page.evaluate(async () => (await runtime.listFavorites()).find(row => row.source.resultId).id);
    await button('我的收藏').click();
    await panel.locator(`.tea-story[data-id="${singleId}"]`).filter({ visible: true }).waitFor();
    await panel.locator(`.tea-story[data-id="${singleId}"]`).filter({ visible: true }).click();
    await panel.locator('.play-favorite-content').getByText('续聊后的最新AI回复', { exact: true }).waitFor();
    await button('前往分支').click();
    await latest.getByText('新版本二', { exact: true }).waitFor();
    assert.equal(await latest.locator('.play-count').getAttribute('aria-label'), '第 2 / 2 个结果，选择历史结果', '单条收藏跳转保留当前版本');
    await latest.getByRole('button', { name: '续写', exact: true }).click();
    await page.waitForFunction(() => runtime.getStates().some(job => job.phase === 'generating'));
    await page.evaluate(() => { emitGeneration('新版本二继续'); finishGeneration('新版本二继续'); });
    await page.waitForFunction(() => runtime.getStates().length === 0);
    await latest.getByText('新版本二继续', { exact: true }).waitFor();
    await latest.getByRole('button', { name: '重新生成', exact: true }).click();
    await page.waitForFunction(() => runtime.getStates().some(job => job.phase === 'generating'));
    await page.evaluate(() => { emitGeneration('重新生成的正文'); finishGeneration('重新生成的正文'); });
    await page.waitForFunction(() => runtime.getStates().length === 0);
    await latest.getByText('重新生成的正文', { exact: true }).waitFor();
    assert.equal(await latest.locator('.play-count').getAttribute('aria-label'), '第 2 / 2 个结果，选择历史结果');
    const firstUser = branch.locator('.play-user-message').first(), firstEdit = viewport.width <= 760 ? panel.locator('.play-edit-sheet') : firstUser;
    await firstUser.getByRole('button', { name: '修改用户消息', exact: true }).click();
    await firstEdit.getByRole('textbox', { name: '用户消息原文', exact: true }).fill('较早的用户消息修改');
    await firstEdit.getByRole('button', { name: '保存', exact: true }).click();
    await firstUser.getByText('较早的用户消息修改', { exact: true }).waitFor();
    await latest.getByText('重新生成的正文', { exact: true }).waitFor();
    await branch.getByRole('button', { name: '聊天操作', exact: true }).click();
    await branch.getByRole('button', { name: '删除', exact: true }).click();
    assert.equal(await branch.getByRole('button', { name: '确认删除', exact: true }).isDisabled(), true);
    assert.equal(await branch.locator('.play-delete-selected').count(), 0);
    await branch.locator('.play-user-text').first().click();
    assert.equal(await branch.locator('.play-delete-selected').count(), 4);
    await branch.getByRole('button', { name: '确认删除', exact: true }).click();
    await branch.getByText('输入内容，开始这段剧情。', { exact: true }).waitFor();
    const emptyChat = await page.evaluate(id => runtime.getChat(id), branchId);
    assert.equal(emptyChat.messages.length, 0);
    await input.fill('清空后新的起始'); await button('发送消息').click();
    await page.waitForFunction(() => runtime.getStates().some(job => job.phase === 'generating'));
    await page.evaluate(() => { emitGeneration('清空后的AI回复'); finishGeneration('清空后的AI回复'); });
    await page.waitForFunction(() => runtime.getStates().length === 0);
    await branch.getByText('清空后的AI回复', { exact: true }).waitFor();
    await branch.getByRole('button', { name: '聊天操作', exact: true }).click();
    await branch.getByRole('button', { name: '删除该聊天', exact: true }).click();
    await panel.locator('.play-favorite-content').getByText('续聊后的最新AI回复', { exact: true }).waitFor();
    await assert.rejects(page.evaluate(id => runtime.getChat(id), branchId));
    if (viewport.width <= 760) await button('返回收藏目录').click();
    const wholeId = await page.evaluate(async () => (await runtime.listFavorites()).find(row => row.source.type === 'chat').id);
    await panel.locator(`.tea-story[data-id="${wholeId}"]`).filter({ visible: true }).click();
    await panel.locator('.play-favorite-content').getByText('清空后的AI回复', { exact: true }).waitFor();
    assert.equal(await button('前往分支').isDisabled(), true);
    await page.reload(); await page.waitForFunction(() => window.ready);
    await page.getByRole('button', { name: '打开小剧场面板', exact: true }).click();
    assert.equal(await button('茶会选集').getAttribute('aria-pressed'), 'true', '刷新后默认茶会选集');
    await button('剧场演出').click();await button('历史记录').click();
    if (viewport.width <= 760) await directory.getByRole('button',{name:'搜索历史记录',exact:true}).click();
    const searchAgain=directory.getByRole('searchbox',{name:'搜索历史记录',exact:true});
    for(const term of ['默认隐藏的思考','默认隐藏状态','全局标记','乙的旧记录']){
        await searchAgain.fill(term);await directory.getByText('没有找到符合条件的聊天。',{exact:true}).waitFor();
    }
    await searchAgain.fill('全局已处理');await directory.locator(`[data-chat-id="${seedId}"]`).waitFor();
    assert.equal(await directory.locator('.play-history-row').count(),1);
    await directory.locator(`[data-chat-id="${seedId}"]`).locator('.play-history-open').click();
    await branch.locator('[data-message-id]').nth(1).waitFor();
    await input.fill('原对子自己的草稿');
    await button('设置').click();
    const settingsArea=panel.locator('.tea-settings').filter({visible:true});
    await settingsArea.getByRole('textbox',{name:'隐藏标签',exact:true}).fill('');
    await button(viewport.width<=760?'返回剧场演出':'设置').click();
    await branch.locator('.play-prose').getByText('状态卡：默认隐藏状态',{exact:false}).waitFor();
    assert.equal(await input.inputValue(),'原对子自己的草稿');
    await button('设置').click();
    await settingsArea.getByRole('textbox',{name:'隐藏标签',exact:true}).fill('think,thinking,update,status');
    await button(viewport.width<=760?'返回剧场演出':'设置').click();
    if(viewport.width<=760)await button('选择角色').click();
    await panel.locator('.play-people').filter({visible:true}).getByRole('button',{name:'测试乙',exact:true}).click();
    await directory.locator(`[data-chat-id="${await page.evaluate(()=>seed.b)}"]`).waitFor();
    assert.equal(await directory.locator('.play-history-row').count(),1);
    if(viewport.width<=760)await button('选择角色').click();
    await panel.locator('.play-people').filter({visible:true}).getByRole('button',{name:'测试甲',exact:true}).click();
    await directory.locator(`[data-chat-id="${seedId}"]`).locator('.play-history-open').click();
    assert.equal(await input.inputValue(),'原对子自己的草稿');
    const searchSamples=await page.evaluate(async()=>{
        const {playSearchText}=await import('/play-render.js');
        return [playSearchText('<!doctype html><html><head><style>.secret{display:none}</style></head><body><p>可搜索正文</p><p hidden>隐藏甲</p><p aria-hidden="true">隐藏乙</p><div style="display:none">隐藏丙</div><script>隐藏脚本</script></body></html>'),
            playSearchText('**加粗搜索词**\n\n```text\n完整代码内容\n```')];
    });
    assert.equal(searchSamples[0],'可搜索正文');assert.match(searchSamples[1],/加粗搜索词.*完整代码内容/);
    await expandReplyTools(oldAi);
    await oldAi.getByRole('button',{name:'创建分支',exact:true}).click();
    await branch.locator('[data-message-id]').nth(1).waitFor();
    assert.equal(await input.inputValue(),'','新分支不复制草稿');
    await button('历史记录').click();await directory.waitFor();

    const longId=await page.evaluate(async()=>{
        const original=await runtime.getChat(seed.a),branch=await runtime.createBranch(original.id,original.messages[1].id);
        for(let i=0;i<28;i++){
            const stamp=new Date().toISOString(),resultId=crypto.randomUUID();
            await testHistory.begin({roundId:branch.id,chatMode:true,operation:'send',character:ctx.characters[0],
                prompt:'长对话用户'+i,resultId,startedAt:stamp,context:original.messages[1].results[0].context});
            await testHistory.saveResult(branch.id,resultId,{text:'长对话AI'+i+'\n\n'+'正文段落。'.repeat(80),status:'complete',finishedAt:stamp});
        }
        ui.refresh();return branch.id;
    });
    await button('历史记录').click();await button('历史记录').click();
    await searchAgain.fill('');await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,200)));
    await directory.locator(`[data-chat-id="${longId}"]`).waitFor();
    const opened=Date.now();await directory.locator(`[data-chat-id="${longId}"]`).locator('.play-history-open').click();
    await branch.getByText(/长对话AI27/).waitFor();
    assert.ok(await branch.locator('[data-message-id]').count()<=24,'长对话初次只建立末尾24条消息');
    await settle(page);const longFeed=branch.locator('.play-chat-feed');
    assert.ok(await longFeed.evaluate(node=>node.scrollHeight-node.clientHeight-node.scrollTop<4),'无阅读位置从最底部打开');
    await branch.getByRole('button', { name: '聊天操作', exact: true }).click();
    await branch.getByRole('button', { name: '删除', exact: true }).click();
    assert.equal(await branch.locator('.play-delete-checkbox:checked').count(), 0);
    await branch.locator('.play-delete-checkbox').first().click();
    assert.equal(await branch.locator('.play-delete-checkbox:checked').count(), 24);
    await branch.getByRole('button',{name:'显示更早的消息',exact:true}).click();
    assert.equal(await branch.locator('[data-message-id]').count(),48);
    assert.equal(await branch.locator('.play-delete-checkbox').count(), 48);
    assert.equal(await branch.locator('.play-delete-checkbox:checked').count(), 24, '显示更早消息沿用已有删除起点');
    assert.equal(await branch.locator('.play-delete-checkbox').first().isChecked(), false);
    assert.equal(await branch.locator('.play-delete-controls span').textContent(), '将删除所选消息到最后，共 24 条消息');
    await branch.locator('.play-delete-controls').getByRole('button', { name: '取消', exact: true }).click();
    await longFeed.evaluate(node=>node.scrollTop=120);await settle(page);
    const scroll=await longFeed.evaluate(node=>{
        const top=node.getBoundingClientRect().top,anchor=[...node.querySelectorAll('[data-message-id]')].find(item=>item.getBoundingClientRect().bottom>top+1);
        return{id:anchor.dataset.messageId,offset:anchor.getBoundingClientRect().top-top};
    });
    await button('历史记录').click();await directory.locator(`[data-chat-id="${longId}"]`).locator('.play-history-open').click();
    await branch.locator('[data-message-id]').first().waitFor();await settle(page);
    const anchor=await longFeed.evaluate((node,id)=>node.querySelector(`[data-message-id="${id}"]`).getBoundingClientRect().top-node.getBoundingClientRect().top,scroll.id);
    assert.ok(Math.abs(anchor-scroll.offset)<4,`恢复本次阅读位置 ${scroll.offset} → ${anchor}`);
    await branch.getByRole('button',{name:'跳到最新消息',exact:true}).click();await settle(page);
    await branch.getByText(/长对话AI27/).waitFor();
    assert.ok(await branch.locator('[data-message-id]').count()<=24,'回底只建立最新24条消息');
    assert.ok(await longFeed.evaluate(node=>node.scrollHeight-node.clientHeight-node.scrollTop<2),'从较早楼层直接回到未展开的最新消息');
    const firstFloor=branch.locator('.play-assistant-message').first(),firstFloorId=await firstFloor.getAttribute('data-message-id');
    await page.evaluate(async({id,messageId})=>{
        const chat=await runtime.getChat(id),message=chat.messages.find(message=>message.id===messageId);
        await runtime.editMessage(id,messageId,{text:'<div><p>高度变化前</p><button onclick="document.getElementById(\'more\').innerHTML=\'<p>增加的网页内容</p>\'.repeat(20)">展开网页</button><div id="more"></div></div>',expectedText:message.results[0].text,resultId:message.selectedResultId});
    },{id:longId,messageId:firstFloorId});
    await button('历史记录').click();await directory.locator(`[data-chat-id="${longId}"]`).locator('.play-history-open').click();
    await settle(page);
    const frame=branch.locator('iframe.play-web-output').first();await frame.waitFor();
    await longFeed.evaluate((node,id)=>{node.scrollTop+=node.querySelector(`[data-message-id="${id}"]`).getBoundingClientRect().top-node.getBoundingClientRect().top;},firstFloorId);await settle(page);
    await frame.contentFrame().getByRole('button',{name:'展开网页',exact:true}).waitFor();
    await page.waitForFunction(()=>parseFloat(document.querySelector('.play-branch-page iframe.play-web-output')?.style.height)>0);
    await longFeed.evaluate((node,id)=>{node.scrollTop+=node.querySelector(`[data-message-id="${id}"]`).getBoundingClientRect().top-node.getBoundingClientRect().top;},firstFloorId);await settle(page);
    const oldHeight=await frame.evaluate(node=>parseFloat(node.style.height));
    const beforeHeightChange=await longFeed.evaluate((node,id)=>node.querySelector(`[data-message-id="${id}"]`).getBoundingClientRect().top-node.getBoundingClientRect().top,firstFloorId);
    await frame.contentFrame().getByRole('button',{name:'展开网页',exact:true}).evaluate(node=>node.click());
    await page.waitForFunction(height=>parseFloat(document.querySelector('.play-branch-page iframe.play-web-output')?.style.height)>height+100,oldHeight);
    await settle(page);
    const afterHeightChange=await longFeed.evaluate((node,id)=>node.querySelector(`[data-message-id="${id}"]`).getBoundingClientRect().top-node.getBoundingClientRect().top,firstFloorId);
    assert.ok(Math.abs(afterHeightChange-beforeHeightChange)<4,`网页高度变化保持消息位置 ${beforeHeightChange} → ${afterHeightChange}`);
    await button('关闭面板').click();await panel.waitFor({state:'detached'});
    await page.getByRole('button',{name:'打开小剧场面板',exact:true}).click();
    await branch.locator('iframe.play-web-output').first().contentFrame().getByRole('button',{name:'展开网页',exact:true}).waitFor();
    await branch.getByRole('button',{name:'聊天操作',exact:true}).click();
    await branch.getByRole('button',{name:'收藏该聊天',exact:true}).click();
    await page.waitForFunction(() => !runtime.favoriteOperations.hasPending());
    await button('我的收藏').click();await button('演出记录').click();
    const longFavorite=await page.evaluate(async id=>(await runtime.listFavorites()).find(row=>row.source.chatId===id).id,longId);
    if(viewport.width<=760)await panel.locator(`.tea-story[data-id="${longFavorite}"]`).click();
    await panel.locator('.play-favorite-content').getByRole('button',{name:'显示更多聊天内容',exact:true}).waitFor();
    assert.equal(await panel.locator('.play-favorite-content > .play-message').count(),24);
    await panel.locator('.play-favorite-content').getByRole('button',{name:'显示更多聊天内容',exact:true}).click();
    assert.equal(await panel.locator('.play-favorite-content > .play-message').count(),48);
    console.log(JSON.stringify({viewport,additional:'hidden/regex search, character scope, drafts, branch return, long transcript, lazy favorites',openAndChecksMs:Date.now()-opened}));
    await button('前往分支').click();
    await branch.locator('[data-message-id]').first().waitFor();
    await input.fill('本分支保存失败检查');await button('发送消息').click();
    await page.waitForFunction(()=>runtime.getStates().some(job=>job.phase==='generating'));
    await page.evaluate(()=>{window.failSave=true;emitGeneration('保存失败仍保留的正文');finishGeneration('保存失败仍保留的正文');});
    await branch.getByText('保存失败仍保留的正文',{exact:true}).waitFor();
    await page.waitForFunction(()=>runtime.getStates().length===0);
    assert.equal(await branch.getByRole('button',{name:'重试保存',exact:true}).count(),0);
    await page.evaluate(()=>window.failSave=false);
    await page.evaluate(id=>runtime.session.flush(id),longId);
    await page.waitForFunction(()=>runtime.getStates().length===0);
    await branch.getByText('保存失败仍保留的正文',{exact:true}).waitFor();
    await page.evaluate(async id=>{
        const chat=await runtime.getChat(id),stamp=new Date().toISOString(),resultId=crypto.randomUUID();
        await testHistory.begin({roundId:id,chatMode:true,operation:'send',character:ctx.characters[0],prompt:'刷新中断',
            resultId,startedAt:stamp,context:chat.messages.at(-1).results[0].context});
        await testHistory.saveResult(id,resultId,{text:'已保存中断片段',status:'unfinished',finishedAt:null});
    },longId);
    await page.reload();await page.waitForFunction(()=>window.ready);
    await page.getByRole('button',{name:'打开小剧场面板',exact:true}).click();
    await button('剧场演出').click();await button('历史记录').click();
    await directory.locator(`[data-chat-id="${longId}"]`).locator('.play-history-open').click();
    await branch.getByText('已保存中断片段',{exact:true}).waitFor();
    assert.equal(await branch.getByRole('button',{name:'结束未完成回复',exact:true}).count(),0);
    const restoredReply=branch.locator('.play-assistant-message').last();
    assert.equal(await restoredReply.getByRole('button',{name:'重新生成',exact:true}).isDisabled(),false);
    assert.equal(await restoredReply.getByRole('button',{name:'续写',exact:true}).isDisabled(),false);
    await verifyConcurrentControls(page, panel, branch);
    assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1), '无横向溢出');
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ viewport, passed: true, checks: 'branch, followup, stop, history, search, favorite, return, reopen, responsive', errors }));
}
async function verifyRequestedControls(page, url, viewport) {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await page.goto(url); await page.waitForFunction(() => window.ready);
    assert.equal(page.url(), url); assert.equal(await page.title(), '小剧场设置与原文编辑验证');
    await page.getByRole('button', { name: '打开小剧场面板', exact: true }).click();
    const panel = page.locator(':is(#teahouse-panel,.tea-panel-surface[data-active=true])'), button = name => panel.getByRole('button', { name, exact: true }).filter({ visible: true });
    await button('剧场演出').click();
    const seedId = await page.evaluate(() => seed.a), original = panel.locator(`[data-record="${seedId}"]`);
    await original.locator('.play-assistant-message').waitFor(); await expandReplyTools(original);
    await original.getByRole('button', { name: '创建分支', exact: true }).click();
    const branch = panel.locator('.play-branch-page').filter({ visible: true });
    await branch.locator('[data-message-id]').nth(1).waitFor();
    const a = await page.evaluate(async () => (await runtime.listChats((await runtime.getChat(seed.a)).characterId)).find(row => row.branched).id);
    assert.equal(await button('历史记录').getAttribute('aria-pressed'), 'false');
    assert.match(await branch.locator('.play-chat-name').innerText(), /分支#1/);
    const header = branch.locator('.play-chat-heading');
    assert.equal(await header.evaluate(node => node.offsetHeight), viewport.width <= 760 ? 40 : 36);
    assert.equal(await header.evaluate(node => getComputedStyle(node).borderBottomWidth), '0px');
    assert.equal(await branch.locator('.play-chat-name').evaluate(node => getComputedStyle(node).fontSize), '14px');
    await expandReplyTools(branch);
    await branch.getByRole('button', { name: '创建分支', exact: true }).click();
    await branch.locator('.play-chat-title-branch').getByText('· 分支#2', { exact: true }).waitFor();
    await button('关闭聊天页面').click();
    await branch.locator('.play-chat-title-branch').getByText('· 分支#1', { exact: true }).waitFor();
    await button('关闭聊天页面').click(); await original.waitFor();
    assert.equal(await button('历史记录').getAttribute('aria-pressed'), 'false');
    await button('历史记录').click();
    const directory = panel.locator('.play-history-directory').filter({ visible: true });
    await directory.locator(`[data-chat-id="${a}"]`).waitFor();
    assert.equal(await button('历史记录').getAttribute('aria-pressed'), 'true');
    await button('历史记录').click(); await original.waitFor();
    assert.equal(await button('历史记录').getAttribute('aria-pressed'), 'false');
    await button('历史记录').click(); await directory.waitFor();
    if (viewport.width <= 760) await directory.getByRole('button', { name: '搜索历史记录', exact: true }).click();
    const search = directory.getByRole('searchbox', { name: '搜索历史记录', exact: true });
    await search.fill('分支#1');
    await page.waitForFunction(() => document.querySelectorAll('.play-history-row').length === 1);
    const row = directory.locator(`[data-chat-id="${a}"]`);
    await page.evaluate(() => { ctx.callGenericPopup = async (_text, type) => type === ctx.POPUP_TYPE.CONFIRM ? 1 : '新名称 · 分支#1'; });
    await row.getByRole('button', { name: '修改聊天名称', exact: true }).click();
    await row.getByText('新名称 · 分支#1', { exact: true }).waitFor();
    assert.equal(await directory.isVisible(), true); assert.equal(await search.inputValue(), '分支#1');
    await row.locator('.play-history-open').click();
    await branch.locator('[data-message-id]').nth(1).waitFor();
    assert.equal(await button('历史记录').getAttribute('aria-pressed'), 'false');
    await button('关闭聊天页面').click(); await directory.waitFor();
    assert.equal(await search.inputValue(), '分支#1');
    await row.locator('.play-history-open').click();
    await branch.locator('[data-message-id]').nth(1).waitFor();
    const menu = branch.locator('.play-chat-menu');
    await branch.getByRole('button', { name: '聊天操作', exact: true }).click();
    await header.click(); assert.equal(await menu.evaluate(node => node.open), false);
    await branch.getByRole('button', { name: '聊天操作', exact: true }).click();
    await branch.getByRole('button', { name: '收藏该聊天', exact: true }).click();
    assert.equal(await menu.evaluate(node => node.open), false);
    await page.waitForFunction(() => !runtime.favoriteOperations.hasPending());
    const firstUser = branch.locator('.play-user-message').first();
    const mobile = viewport.width <= 760, sheet = panel.locator('.play-edit-sheet');
    await firstUser.getByRole('button', { name: '修改用户消息', exact: true }).click();
    if (mobile) {
        const field = sheet.getByRole('textbox', { name: '用户消息原文', exact: true });
        await field.fill('尚未保存的用户修改');
        assert.equal(await branch.locator('.play-assistant-message').first().getByRole('button', { name: '创建分支', exact: true, includeHidden: true }).isDisabled(), true);
        await page.evaluate(() => ui.refresh());
        assert.equal(await field.inputValue(), '尚未保存的用户修改', '刷新不覆盖编辑页草稿');
        assert.equal((await page.evaluate(id => runtime.getChat(id), a)).messages[0].text, '测试小剧场', '保存前不应用编辑框内容');
        await sheet.getByRole('button', { name: '保存', exact: true }).click();
    } else {
        await firstUser.getByRole('textbox', { name: '用户消息原文', exact: true }).fill('尚未保存的用户修改');
        assert.equal(await branch.locator('.play-assistant-message').first().getByRole('button', { name: '创建分支', exact: true, includeHidden: true }).isDisabled(), true);
        await button('历史记录').click(); await directory.waitFor();
        assert.equal((await page.evaluate(id => runtime.getChat(id), a)).messages[0].text, '测试小剧场', '切换页面不应用编辑框内容');
        await row.locator('.play-history-open').click();
        await firstUser.getByRole('textbox', { name: '用户消息原文', exact: true }).waitFor();
        assert.equal(await firstUser.getByRole('textbox', { name: '用户消息原文', exact: true }).inputValue(), '尚未保存的用户修改');
        await button('关闭聊天页面').click(); await directory.waitFor();
        await row.locator('.play-history-open').click();
        assert.equal(await firstUser.getByRole('textbox', { name: '用户消息原文', exact: true }).inputValue(), '尚未保存的用户修改');
        await firstUser.getByRole('button', { name: '保存', exact: true }).click();
    }
    await firstUser.getByText('尚未保存的用户修改', { exact: true }).waitFor();
    assert.equal((await page.evaluate(id => runtime.getChat(id), a)).messages[0].text, '尚未保存的用户修改');
    const ai = branch.locator('.play-assistant-message').first(), aiEdit = mobile ? sheet : ai;
    const aiOriginal = (await page.evaluate(id => runtime.getChat(id), a)).messages[1].results[0].text;
    await ai.getByRole('button', { name: '编辑回复原文', exact: true }).click();
    await aiEdit.getByRole('textbox', { name: '回复原文', exact: true }).fill('尚未保存的回复修改');
    if (mobile) await page.evaluate(() => [...document.querySelectorAll('.tea-panel-surface[data-active=true] button[aria-label="关闭面板"]')].find(node => node.getClientRects().length).click());
    else await button('关闭面板').click();
    await panel.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: '打开小剧场面板', exact: true }).click();
    assert.equal(await aiEdit.getByRole('textbox', { name: '回复原文', exact: true }).inputValue(), '尚未保存的回复修改');
    if (!mobile) {
        await button('历史记录').click(); await directory.waitFor(); await search.fill('');
        await directory.locator(`[data-chat-id="${seedId}"]`).waitFor();
        await directory.locator(`[data-chat-id="${seedId}"]`).locator('.play-history-open').click();
        await branch.locator('[data-message-id]').nth(1).waitFor();
        assert.equal(await branch.getByRole('textbox', { name: '回复原文', exact: true }).count(), 0, '编辑框属于对应聊天');
        await button('关闭聊天页面').click(); await directory.waitFor();
        await row.locator('.play-history-open').click();
        assert.equal(await ai.getByRole('textbox', { name: '回复原文', exact: true }).inputValue(), '尚未保存的回复修改');
    }
    await page.evaluate(() => { window.failSave = true; });
    await aiEdit.getByRole('button', { name: '保存', exact: true }).click();
    await ai.getByText('尚未保存的回复修改', { exact: true }).waitFor();
    await page.waitForFunction(()=>runtime.session.hasUnsaved());
    await button('历史记录').click(); await directory.waitFor(); await row.locator('.play-history-open').click();
    assert.equal(await ai.getByText('尚未保存的回复修改', { exact: true }).count(), 1);
    await page.evaluate(() => { window.failSave = false; });
    await ai.getByRole('button', { name: '编辑回复原文', exact: true }).click();
    await aiEdit.getByRole('button', { name: '保存', exact: true }).click();
    await page.evaluate(id=>runtime.session.flush(id),a);
    assert.equal((await page.evaluate(id => runtime.getChat(id), a)).messages[1].results[0].text, '尚未保存的回复修改');
    await verifyDeletionControls(page, branch, viewport);
    assert.equal(await branch.locator('.play-delete-selected').count(), 0);
    assert.equal(await branch.getByRole('button', { name: '确认删除', exact: true }).isDisabled(), true);
    await settle(page);
    assert.equal(await branch.getByRole('button', { name: '生成新版本', exact: true }).isVisible(), true, '删除模式保留消息操作按钮原位');
    assert.equal(await branch.getByRole('button', { name: '生成新版本', exact: true }).isDisabled(), true);
    await firstUser.locator('.play-user-text').click();
    assert.equal(await branch.locator('.play-delete-selected').count(), 2);
    assert.equal(await branch.getByRole('checkbox').first().isChecked(), true);
    await ai.getByRole('checkbox').click();
    assert.equal(await branch.locator('.play-delete-selected').count(), 1);
    assert.equal(await firstUser.getByRole('checkbox').isChecked(), false);
    await screenshot(page, `requested-delete-${viewport.width}.png`);
    const beforeDelete = await page.evaluate(id => runtime.getChat(id), a);
    await page.evaluate(() => {
        window.failSave = true; window.deleteFailure = null;
        window.deleteOriginal = runtime.truncateChat;
        runtime.truncateChat = async (...args) => {
            try { return await deleteOriginal(...args); }
            catch (error) { window.deleteFailure = error.message; throw error; }
        };
    });
    await branch.getByRole('button', { name: '确认删除', exact: true }).click();
    await page.waitForFunction(() => deleteFailure === '模拟保存失败');
    await settle(page);
    assert.equal(await branch.locator('[data-message-id]').count(), 2, '保存失败不提前移除正文');
    assert.deepEqual(await page.evaluate(id => runtime.getChat(id), a), beforeDelete, '保存失败保留完整聊天');
    assert.equal(await branch.locator('.play-delete-selected').count(), 1, '保存失败保留已选择的删除范围');
    await page.evaluate(() => { window.failSave = false; runtime.truncateChat = deleteOriginal; deleteOriginal = null; });
    await branch.getByRole('button', { name: '确认删除', exact: true }).click();
    await branch.locator('.play-assistant-message').waitFor({ state: 'detached' });
    assert.equal((await page.evaluate(id => runtime.getChat(id), a)).messages.length, 1);
    await button('关闭聊天页面').click(); await directory.waitFor();
    await page.evaluate(() => { ctx.callGenericPopup = async () => 0; });
    await row.getByRole('button', { name: '删除该聊天', exact: true }).click();
    assert.equal(await row.isVisible(), true, '取消删除保留目录记录');
    await page.evaluate(() => { ctx.callGenericPopup = async () => 1; });
    await row.getByRole('button', { name: '删除该聊天', exact: true }).click();
    await row.waitFor({ state: 'detached' });
    assert.equal(await directory.isVisible(), true); await assert.rejects(page.evaluate(id => runtime.getChat(id), a));
    const child = await page.evaluate(async () => (await runtime.listChats((await runtime.getChat(seed.a)).characterId)).find(row => row.name.endsWith('分支#2')));
    await search.fill('');
    await directory.locator(`[data-chat-id="${child.id}"]`).locator('.play-history-open').click();
    await branch.locator('[data-message-id]').nth(1).waitFor();
    const longName = '在小镇的雨夜遇见久未谋面的朋友，然后一起等待末班车 · 分支#2';
    await page.evaluate(async ({ id, name }) => { await runtime.renameChat(id, name); ui.refresh(); }, { id: child.id, name: longName });
    await branch.locator('.play-chat-title-text').getByText(longName.split(' · ')[0], { exact: true }).waitFor();
    await branch.locator('.play-chat-feed').evaluate(node => { node.scrollTop = 0; });
    await settle(page);
    assert.ok(await branch.locator('.play-chat-close').evaluate(node => node.getBoundingClientRect().right <= node.closest('.play-branch-page').getBoundingClientRect().right + 1));
    await screenshot(page, `requested-header-${viewport.width}.png`);
    assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ viewport, requestedControls: 'title, close return stack, history selection, directory rename/delete, outside menu, deletion selection, editing retained and explicit save', passed: true }));
}

(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/`;
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    try {
        for (const viewport of [{ width: 1332, height: 896 }, { width: 390, height: 844 }, { width: 320, height: 640 }]) {
            const deletion = await browser.newContext({ viewport, hasTouch: viewport.width <= 760 });
            await verifyDeletionNavigation(await deletion.newPage(), url, viewport); await deletion.close();
            const context = await browser.newContext({ viewport });
            await verify(await context.newPage(), url, viewport); await context.close();
            const controls = await browser.newContext({ viewport, hasTouch: viewport.width <= 760 });
            await verifyRequestedControls(await controls.newPage(), url, viewport); await controls.close();
        }
        const viewport = { width: 390, height: 844 }, context = await browser.newContext({ viewport });
        await context.addInitScript(() => {
            const supports = CSS.supports.bind(CSS);
            CSS.supports = (property, value) => property === 'field-sizing' ? false : supports(property, value);
        });
        await verify(await context.newPage(), url, viewport); await context.close();
    } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error); process.exitCode = 1; });
