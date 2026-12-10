// Invariant-based regression tests for host theme isolation:
// 1. Shell & viewport geometry invariant (mobile fullscreen, desktop centered bounds)
// 2. Opaque surface & zero-bleed pixel invariant across views and hostile CSS
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { harness } = require('./play-processing.browser.cjs');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');

const root = path.resolve(__dirname, '..');

const scenarios = [
    {
        name: 'transparent-theme-variables',
        variables: {
            BodyColor: '#3a3537',
            EmColor: '#7a7074',
            UnderlineColor: '#9e5c6f',
            QuoteColor: '#7b4e5c',
            BlurTintColor: 'transparent',
            ChatTintColor: 'rgba(255, 255, 255, 0.08)',
            BorderColor: 'rgba(140, 110, 118, 0.35)',
        },
        headCss: `
            html, body { background: transparent !important; }
            .mes_text { background: transparent !important; }
        `,
        bodyCss: '',
        safari: false,
    },
    {
        name: 'wildcard-transparent-backgrounds',
        variables: {
            BodyColor: '#3a3537',
            EmColor: '#7a7074',
            UnderlineColor: '#9e5c6f',
            QuoteColor: '#7b4e5c',
            BlurTintColor: 'rgba(252, 246, 248, 0.96)',
            ChatTintColor: 'rgba(255, 250, 251, 0.35)',
            BorderColor: 'rgba(140, 110, 118, 0.35)',
        },
        headCss: `
            .popup { background: rgba(255, 255, 255, 0.12) !important; }
            .popup * { background: transparent !important; background-color: transparent !important; }
            dialog * { background: none !important; }
            div, aside, header, nav, section, article { background-color: transparent !important; }
        `,
        bodyCss: `
            .popup :where(div, aside, header, nav, section, article) { background: transparent !important; }
        `,
        safari: false,
    },
    {
        name: 'hostile-popup-geometry-and-late-style',
        variables: {
            BodyColor: '#e6e0d8',
            EmColor: '#aeb9cf',
            UnderlineColor: '#deae79',
            QuoteColor: '#b7aedf',
            BlurTintColor: '#25272c',
            ChatTintColor: 'rgba(0, 0, 0, 0.25)',
            BorderColor: '#646773',
        },
        headCss: `
            dialog.popup[open],
            dialog.popup:modal,
            dialog.popup:not(.transparent_dialogue_popup),
            body .popup.popup--animation-fast {
                width: 90vw !important;
                max-width: 85vw !important;
                min-width: 240px !important;
                height: 75dvh !important;
                max-height: 75dvh !important;
                margin: auto !important;
                top: 50% !important;
                transform: translateY(-50%) !important;
                border-radius: 20px !important;
            }
            .popup .popup-body,
            .popup .popup-content,
            .popup > div {
                width: 82% !important;
                height: 70dvh !important;
                max-height: 70dvh !important;
                margin: auto !important;
                padding: 12px !important;
                flex: none !important;
            }
        `,
        bodyCss: `
            .popup[open] {
                width: 88vw !important;
                max-width: 88vw !important;
                height: 78dvh !important;
                max-height: 78dvh !important;
                margin: auto !important;
            }
            .popup .popup-body { max-height: 72dvh !important; }
        `,
        safari: true,
    },
    {
        name: 'popup-body-and-container-shrink',
        variables: {
            BodyColor: '#3a3537',
            EmColor: '#7a7074',
            UnderlineColor: '#9e5c6f',
            QuoteColor: '#7b4e5c',
            BlurTintColor: 'rgba(252, 246, 248, 0.96)',
            ChatTintColor: 'rgba(255, 250, 251, 0.35)',
            BorderColor: 'rgba(140, 110, 118, 0.35)',
        },
        headCss: `
            .popup .popup-body {
                width: 86% !important;
                height: 76dvh !important;
                max-height: 76dvh !important;
                margin: auto !important;
            }
            .popup .popup-content {
                height: 85% !important;
                max-height: 85% !important;
                margin: 16px !important;
            }
            dialog > div, dialog div > div {
                max-height: 82dvh !important;
            }
        `,
        bodyCss: '',
        safari: true,
    },
    {
        name: 'universal-transparency-and-opacity',
        variables: {
            BodyColor: '#3a3537',
            EmColor: '#7a7074',
            UnderlineColor: '#9e5c6f',
            QuoteColor: '#7b4e5c',
            BlurTintColor: 'rgba(252, 246, 248, 0.96)',
            ChatTintColor: 'rgba(255, 250, 251, 0.35)',
            BorderColor: 'rgba(140, 110, 118, 0.35)',
        },
        headCss: `
            dialog.popup, .popup[open] {
                opacity: 0.7 !important;
                background: transparent !important;
            }
            dialog * {
                background-color: transparent !important;
                background-image: none !important;
                opacity: 0.85 !important;
            }
            .mes_text {
                background: transparent !important;
                opacity: 0.4 !important;
                width: 50vw !important;
                position: fixed !important;
            }
        `,
        bodyCss: '',
        safari: false,
    },
];

const surfaceSelectors = [
    '#teahouse-panel-host',
    '.tea-panel-surface[data-active=true]',
    '.tea-catalog',
    '.tea-workspace',
    '.tea-settings-layer',
    '[data-appearance=tavern] .tea-reading',
    '[data-appearance=tavern] .tea-feed-entry',
    '.play-reading-area',
    '.play-history-directory',
    '.play-chat-heading',
    '.play-compose',
    '.play-delete-controls',
    '.play-edit-sheet',
    '.play-favorite-stack > .play-favorite-reading[data-active=true]',
    '.play-sent-prompt-overlay',
    '.tea-sort[open] .tea-sort-menu',
    '.tea-page-jump[open] .tea-page-popover',
    '.play-result-menu',
    '.play-favorite-picker-overlay .play-character-browser',
];

const mobileSurfaceSelectors = [
    '.tea-brand',
    '.tea-mobile-tabs',
    '.tea-mobile-tools',
];

async function assertGeometryInvariant(page, viewport, label) {
    const mobile = viewport.width <= 760;
    const result = await page.evaluate(() => {
        const read = selector => {
            const node = document.querySelector(selector);
            if (!node) return null;
            const rect = node.getBoundingClientRect();
            const style = getComputedStyle(node);
            return {
                left: rect.left,
                top: rect.top,
                width: rect.width,
                height: rect.height,
                borderRadius: style.borderRadius,
                transform: style.transform,
            };
        };
        return {
            dlg: read('dialog.teahouse-dialog'),
            body: read('dialog.teahouse-dialog > .popup-body'),
            content: read('dialog.teahouse-dialog .popup-content'),
            host: read('#teahouse-panel-host'),
            surface: read('.tea-panel-surface[data-active=true]'),
        };
    });
    for (const [key, box] of Object.entries(result)) {
        assert.ok(box, `${label}: missing ${key}`);
    }
    if (mobile) {
        for (const [key, box] of Object.entries(result)) {
            assert.ok(Math.abs(box.left) < 1, `${label}: ${key}.left=${box.left} should be 0`);
            assert.ok(Math.abs(box.top) < 1, `${label}: ${key}.top=${box.top} should be 0`);
            assert.ok(Math.abs(box.width - viewport.width) < 1, `${label}: ${key}.width=${box.width} should be ${viewport.width}`);
            assert.ok(Math.abs(box.height - viewport.height) < 1, `${label}: ${key}.height=${box.height} should be ${viewport.height}`);
        }
        assert.equal(result.dlg.borderRadius, '0px', `${label}: mobile dialog borderRadius`);
        assert.equal(result.dlg.transform, 'none', `${label}: mobile dialog transform`);
    } else {
        const expectedW = Math.min(1200, viewport.width - 64);
        const expectedH = Math.min(832, viewport.height - 64);
        assert.ok(Math.abs(result.dlg.width - expectedW) < 1, `${label}: dlg.width=${result.dlg.width} should be ${expectedW}`);
        assert.ok(Math.abs(result.dlg.height - expectedH) < 1, `${label}: dlg.height=${result.dlg.height} should be ${expectedH}`);
        assert.ok(Math.abs(result.dlg.left - (viewport.width - expectedW) / 2) < 1.5, `${label}: dlg centered horizontally`);
        assert.ok(Math.abs(result.dlg.top - (viewport.height - expectedH) / 2) < 1.5, `${label}: dlg centered vertically`);
        for (const key of ['body', 'content', 'host', 'surface']) {
            const box = result[key];
            assert.ok(Math.abs(box.left - result.dlg.left) < 1, `${label}: ${key}.left=${box.left} matches dlg.left=${result.dlg.left}`);
            assert.ok(Math.abs(box.top - result.dlg.top) < 1, `${label}: ${key}.top=${box.top} matches dlg.top=${result.dlg.top}`);
            assert.ok(Math.abs(box.width - expectedW) < 1, `${label}: ${key}.width=${box.width} matches ${expectedW}`);
            assert.ok(Math.abs(box.height - expectedH) < 1, `${label}: ${key}.height=${box.height} matches ${expectedH}`);
        }
        assert.equal(result.dlg.borderRadius, '8px', `${label}: desktop dialog borderRadius`);
    }
}

async function assertSurfacesOpaque(page, viewport, label) {
    const selectors = viewport.width <= 760 ? [...surfaceSelectors, ...mobileSurfaceSelectors] : surfaceSelectors;
    const failures = await page.evaluate(selectors => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        const alphaOf = color => {
            context.clearRect(0, 0, 1, 1);
            context.fillStyle = 'rgba(0,0,0,0)';
            context.fillStyle = color;
            context.fillRect(0, 0, 1, 1);
            return context.getImageData(0, 0, 1, 1).data[3];
        };
        const issues = [];
        for (const selector of selectors) {
            for (const node of document.querySelectorAll(selector)) {
                const surface = node.closest('.tea-panel-surface');
                if (surface && surface.dataset.active !== 'true') continue;
                if (!node.checkVisibility()) continue;
                const rect = node.getBoundingClientRect();
                if (rect.width <= 0 || rect.height <= 0) continue;
                const style = getComputedStyle(node);
                if (style.opacity !== '1') {
                    issues.push(`${selector}: opacity=${style.opacity}`);
                }
                if (style.mixBlendMode !== 'normal') {
                    issues.push(`${selector}: mixBlendMode=${style.mixBlendMode}`);
                }
                const alpha = alphaOf(style.backgroundColor);
                if (alpha < 255) {
                    issues.push(`${selector}: backgroundColor=${style.backgroundColor} (alpha=${alpha})`);
                }
            }
        }
        return issues;
    }, selectors);
    assert.deepEqual(failures, [], `${label}: visible surfaces must be opaque`);
}

async function assertZeroHostBleedPixels(page, viewport, label) {
    await page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    const clip = viewport.width <= 760
        ? { x: 0, y: 0, width: viewport.width, height: viewport.height }
        : await page.locator('#teahouse-panel-host').evaluate(node => {
            const r = node.getBoundingClientRect();
            return { x: Math.ceil(r.left) + 10, y: Math.ceil(r.top) + 10, width: Math.floor(r.width) - 20, height: Math.floor(r.height) - 20 };
        });
    await page.evaluate(() => { document.getElementById('repro-host-marker').style.background = '#ff0000'; });
    const shotRed = await page.screenshot({ clip });
    await page.evaluate(() => { document.getElementById('repro-host-marker').style.background = '#0000ff'; });
    const shotBlue = await page.screenshot({ clip });
    if (Buffer.compare(shotRed, shotBlue) === 0) return;
    const diff = await page.evaluate(async ([redB64, blueB64]) => {
        const load = b64 => new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => resolve(img);
            img.onerror = reject;
            img.src = 'data:image/png;base64,' + b64;
        });
        const [imgA, imgB] = await Promise.all([load(redB64), load(blueB64)]);
        const canvas = document.createElement('canvas');
        canvas.width = imgA.width;
        canvas.height = imgA.height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(imgA, 0, 0);
        const a = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(imgB, 0, 0);
        const b = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let changed = 0, maxDelta = 0;
        for (let i = 0; i < a.length; i += 4) {
            const delta = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
            if (delta > 8) {
                changed++;
                if (delta > maxDelta) maxDelta = delta;
            }
        }
        return { changed, maxDelta, total: a.length / 4 };
    }, [shotRed.toString('base64'), shotBlue.toString('base64')]);
    assert.equal(diff.changed, 0, `${label}: host backdrop bled through (${diff.changed}/${diff.total} pixels changed, maxDelta=${diff.maxDelta})`);
}

async function verifyScenario(page, url, scenario, viewport) {
    await page.goto(url);
    await page.waitForFunction(() => window.ready);
    await page.evaluate(({ scenario }) => {
        const marker = document.createElement('div');
        marker.id = 'repro-host-marker';
        marker.style.cssText = 'position:fixed;inset:0;z-index:-1;pointer-events:none;background:#ff0000;color:#ffffff;font-size:24px;padding:12px;';
        marker.textContent = 'HOST CHAT MARKER TEXT';
        document.body.prepend(marker);

        for (const [k, v] of Object.entries(scenario.variables)) {
            document.documentElement.style.setProperty('--SmartTheme' + k, v);
        }
        const headStyle = document.createElement('style');
        headStyle.id = 'custom-style';
        headStyle.textContent = scenario.headCss;
        document.head.append(headStyle);
        document.body.classList.toggle('safari', scenario.safari);

        fixture.community.clear();
        for (let i = 1; i <= 6; i++) {
            fixture.community.set('inv:' + i, {
                id: 'inv:' + i,
                title: '不变量验证故事 ' + i,
                type: 'standalone',
                author: '测试',
                body: '正文段落。'.repeat(20),
                publishedAt: new Date(2026, 0, 20 - i).toISOString(),
            });
        }
    }, { scenario });

    const panel = page.locator(':is(#teahouse-panel,.tea-panel-surface[data-active=true])');
    const button = name => panel.getByRole('button', { name, exact: true }).filter({ visible: true });

    for (const mode of ['default', 'tavern']) {
        await page.evaluate(mode => { fixture.settings.appearance = mode; }, mode);
        await page.getByRole('button', { name: '打开小剧场面板', exact: true }).click();
        await panel.waitFor();
        if (await button('茶会选集').getAttribute('aria-pressed') !== 'true') await button('茶会选集').click();

        if (scenario.bodyCss) {
            await page.evaluate(css => {
                let late = document.getElementById('late-chat-custom-style');
                if (!late) {
                    late = document.createElement('style');
                    late.id = 'late-chat-custom-style';
                    document.body.append(late);
                }
                late.textContent = css;
            }, scenario.bodyCss);
        }

        const tag = `${scenario.name}/${viewport.width}/${mode}`;
        await assertGeometryInvariant(page, viewport, `${tag}/community`);
        await assertSurfacesOpaque(page, viewport, `${tag}/community`);
        await assertZeroHostBleedPixels(page, viewport, `${tag}/community`);

        await button('跳转到某页').click();
        await assertSurfacesOpaque(page, viewport, `${tag}/page-popover`);
        await page.keyboard.press('Escape');

        await button('设置').click();
        await assertGeometryInvariant(page, viewport, `${tag}/settings`);
        await assertSurfacesOpaque(page, viewport, `${tag}/settings`);
        await assertZeroHostBleedPixels(page, viewport, `${tag}/settings`);
        await button(viewport.width <= 760 ? '返回列表' : '设置').click();

        await button('剧场演出').click();
        if (await button('历史记录').getAttribute('aria-pressed') === 'true') await button('历史记录').click();
        await panel.locator('.play-record:visible').first().waitFor();
        await assertGeometryInvariant(page, viewport, `${tag}/play`);
        await assertSurfacesOpaque(page, viewport, `${tag}/play`);
        await assertZeroHostBleedPixels(page, viewport, `${tag}/play`);

        await button('设置').click();
        await assertGeometryInvariant(page, viewport, `${tag}/play-settings-layer`);
        await assertSurfacesOpaque(page, viewport, `${tag}/play-settings-layer`);
        await assertZeroHostBleedPixels(page, viewport, `${tag}/play-settings-layer`);
        await button(viewport.width <= 760 ? '返回剧场演出' : '设置').click();

        await button('历史记录').click();
        await panel.locator('.play-history-directory:visible').waitFor();
        await assertGeometryInvariant(page, viewport, `${tag}/history`);
        await assertSurfacesOpaque(page, viewport, `${tag}/history`);
        await assertZeroHostBleedPixels(page, viewport, `${tag}/history`);

        await button('关闭面板').click();
        await panel.waitFor({ state: 'detached' });
    }
}

(async () => {
    const server = http.createServer(async (request, response) => {
        try {
            const name = new URL(request.url, 'http://test').pathname.slice(1);
            if (!name) { response.setHeader('Content-Type', 'text/html; charset=utf-8'); return response.end(harness); }
            if (name === 'favicon.ico') { response.statusCode = 204; return response.end(); }
            if (!/^(?:[\w-]+\.(?:js|css)|vendor\/[\w-]+\.js|assets\/tea-party\.svg|assets\/fonts\/[\w-]+\.woff2)$/.test(name)) {
                response.statusCode = 404; return response.end();
            }
            response.setHeader('Content-Type', name.endsWith('.css') ? 'text/css' : name.endsWith('.svg') ? 'image/svg+xml'
                : name.endsWith('.woff2') ? 'font/woff2' : 'text/javascript');
            response.end(await fs.readFile(path.join(root, name)));
        } catch { response.statusCode = 404; response.end(); }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    try {
        const url = `http://127.0.0.1:${server.address().port}/`;
        const failures = [];
        for (const viewport of [{ width: 390, height: 844 }, { width: 1332, height: 896 }]) {
            for (const scenario of scenarios) {
                const context = await browser.newContext({ viewport, reducedMotion: 'reduce' });
                const page = await context.newPage(), errors = [];
                page.on('pageerror', error => errors.push(error.message));
                page.on('console', message => { if (['error', 'warning'].includes(message.type())) errors.push(message.text()); });
                try {
                    await verifyScenario(page, url, scenario, viewport);
                    assert.deepEqual(errors, []);
                    console.log(`PASS ${scenario.name} ${viewport.width}x${viewport.height}`);
                } catch (error) {
                    failures.push(`${scenario.name} ${viewport.width}x${viewport.height}: ${error.message}`);
                    console.error(`FAIL ${scenario.name} ${viewport.width}x${viewport.height}: ${error.message}`);
                } finally {
                    await context.close();
                }
            }
        }
        assert.deepEqual(failures, [], 'All invariant scenarios must pass');
    } finally {
        await browser.close();
        await new Promise(resolve => server.close(resolve));
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
