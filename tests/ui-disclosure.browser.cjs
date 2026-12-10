const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const root = path.resolve(__dirname, '..');

const harness = `<!doctype html><meta charset="utf-8"><title>弹窗交互回归</title>
<style>body{margin:0;padding:16px}dialog{padding:16px;border:1px solid #999}</style>
<dialog id="outer"><div id="host"></div><button id="after" type="button">外部按钮</button></dialog>
<script type="module">
const tracked = new Map();
const origAdd = document.addEventListener.bind(document);
const origRemove = document.removeEventListener.bind(document);
document.addEventListener = function(type, listener, options) {
    if (['pointerdown', 'focusin', 'keydown'].includes(type)) {
        const key = type + ':' + Boolean(typeof options === 'object' ? options?.capture : options);
        if (!tracked.has(key)) tracked.set(key, new Set());
        tracked.get(key).add(listener);
    }
    return origAdd(type, listener, options);
};
document.removeEventListener = function(type, listener, options) {
    if (['pointerdown', 'focusin', 'keydown'].includes(type)) {
        const key = type + ':' + Boolean(typeof options === 'object' ? options?.capture : options);
        tracked.get(key)?.delete(listener);
    }
    return origRemove(type, listener, options);
};
window.activeDocListenerCount = () => [...tracked.values()].reduce((sum, set) => sum + set.size, 0);

import { createPageJump } from '/ui.js';
let currentPage = 0;
window.selectedPages = [];
const outer = document.getElementById('outer');
outer.showModal();
const host = document.getElementById('host');
const jump = createPageJump({
    getPage: () => currentPage,
    getPages: () => 5,
    onSelect: async target => { currentPage = target; window.selectedPages.push(target); jump.update(); },
});
jump.update();
host.append(jump.node);
window.jump = jump;
window.outerDialog = outer;
window.ready = true;
</script>`;

(async () => {
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    try {
        const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.route('http://tea.test/**', async route => {
            const pathname = new URL(route.request().url()).pathname;
            if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: harness });
            const relative = pathname.slice(1);
            if (!['ui.js', 'ui-disclosure.js'].includes(relative)) return route.abort();
            await route.fulfill({ contentType: 'text/javascript', body: await fs.readFile(path.join(root, relative)) });
        });
        await page.goto('http://tea.test/');
        await page.waitForFunction(() => window.ready);
        assert.equal(await page.evaluate(() => window.activeDocListenerCount()), 0);

        const summary = page.getByRole('button', { name: '跳转到某页', exact: true });
        const input = page.getByRole('textbox', { name: '跳转页码', exact: true });
        const confirm = page.getByRole('button', { name: '确认跳转', exact: true });
        const after = page.getByRole('button', { name: '外部按钮', exact: true });

        await summary.click();
        assert.equal(await page.evaluate(() => window.jump.node.open), true);
        assert.equal(await page.evaluate(() => window.activeDocListenerCount()), 3);

        await input.fill('3');
        await page.evaluate(() => {
            const field = document.querySelector('input[aria-label="跳转页码"]');
            field.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
        });
        assert.equal(await page.evaluate(() => window.jump.node.open), true);
        await confirm.click();
        assert.deepEqual(await page.evaluate(() => window.selectedPages), [2]);
        assert.equal(await page.evaluate(() => window.jump.node.open), false);
        assert.equal(await page.evaluate(() => window.activeDocListenerCount()), 0);

        await summary.click();
        assert.equal(await page.evaluate(() => window.jump.node.open), true);
        await page.keyboard.press('Escape');
        assert.equal(await page.evaluate(() => window.jump.node.open), false);
        assert.equal(await page.evaluate(() => window.outerDialog.open), true);
        assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('summary')), true);
        assert.equal(await page.evaluate(() => window.activeDocListenerCount()), 0);

        await summary.click();
        assert.equal(await page.evaluate(() => window.jump.node.open), true);
        await page.keyboard.press('Tab');
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => window.jump.node.open), false);
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'after');
        assert.equal(await page.evaluate(() => window.activeDocListenerCount()), 0);

        await summary.click();
        assert.equal(await page.evaluate(() => window.jump.node.open), true);
        await after.click();
        assert.equal(await page.evaluate(() => window.jump.node.open), false);
        assert.equal(await page.evaluate(() => window.activeDocListenerCount()), 0);

        await summary.click();
        assert.equal(await page.evaluate(() => window.activeDocListenerCount()), 3);
        await page.evaluate(() => { window.jump.dispose(); window.jump.node.remove(); });
        assert.equal(await page.evaluate(() => window.activeDocListenerCount()), 0);

        assert.deepEqual(errors, []);
        console.log(JSON.stringify({ passed: true, checks: 'ui-disclosure pointer/webkit-focusout/escape/tab/outside/dispose' }));
    } finally {
        await browser.close();
    }
})();
