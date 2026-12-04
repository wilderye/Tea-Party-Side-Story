const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const root = path.resolve(__dirname, '..');

const zeroLoadHtml = `<!doctype html><meta charset="utf-8"><title>原版酒馆零加载验证</title>
<div id="extensions_settings2"></div>
<script>
window.SillyTavern = {
    getContext() {
        return {
            extensionSettings: { teahouse: { enabled: true, libraryUrl: '' } },
            saveSettingsDebounced() {},
            eventTypes: {},
            eventSource: { on() {}, removeListener() {}, emit: async () => {} },
            SlashCommandParser: { addCommandObject() {} },
            SlashCommand: { fromProps: x => x },
            registerMacro() {},
            getRequestHeaders: () => ({}),
            uuidv4: () => 'u-zero',
            characters: [],
            characterId: undefined,
            chat: [],
            name1: 'User',
        };
    },
};
</script>
<script type="module">
import '/index.js';
import { detectHost } from '/play-host-resolver.js';
import { parseHelperResources } from '/play-helper-resources.js';
const host = detectHost();
const tauriSameOrigin = parseHelperResources(
    '<link rel="stylesheet" href="/assets/same.css"><link rel="stylesheet" href="tauri://localhost/assets/explicit.css"><scr' + 'ipt src="https://cdn.example/ok.js"></scr' + 'ipt>',
    'tauri://localhost/index.html',
);
let crossOriginRejected = false;
try {
    parseHelperResources('<link rel="stylesheet" href="tauri://other-host/assets/cross.css">', 'tauri://localhost/index.html');
} catch {
    crossOriginRejected = true;
}
let httpTauriRejected = false;
try {
    parseHelperResources('<link rel="stylesheet" href="tauri://localhost/assets/block.css">', 'http://127.0.0.1:8000/index.html');
} catch {
    httpTauriRejected = true;
}
window.__zeroLoadResult = {
    kind: host.kind,
    tauriSameOriginUrls: tauriSameOrigin.map(item => item.url),
    crossOriginRejected,
    httpTauriRejected,
};
</script>`;

const rendererHtml = `<!doctype html><meta charset="utf-8"><title>TauriTavern 正文渲染隔离验证</title>
<div id="mount"></div>
<script type="module">
import { createTtRenderer, rewriteScopedSelector, decodeTtStyleContent } from '/adapters/tauritavern/tt-renderer.js';

function createRealDomPurify(win) {
    const hooks = { afterSanitizeAttributes: [], uponSanitizeAttribute: [], uponSanitizeElement: [] };
    return {
        addHook(name, fn) { if (hooks[name]) hooks[name].push(fn); },
        sanitize(html, config = {}) {
            const doc = win.document;
            const tpl = doc.createElement('template');
            tpl.innerHTML = html;
            const walk = node => {
                for (const child of [...node.childNodes]) {
                    if (child.nodeType !== 1) continue;
                    if (child.tagName === 'SCRIPT') { child.remove(); continue; }
                    for (const fn of hooks.uponSanitizeElement) fn(child, { tagName: child.tagName.toLowerCase() }, config);
                    if (!child.parentNode) continue;
                    for (const attr of [...child.attributes]) {
                        const data = { attrName: attr.name, attrValue: attr.value, keepAttr: true };
                        for (const fn of hooks.uponSanitizeAttribute) fn(child, data, config);
                        if (!data.keepAttr) child.removeAttribute(attr.name);
                        else if (data.attrValue !== attr.value) child.setAttribute(attr.name, data.attrValue);
                    }
                    for (const fn of hooks.afterSanitizeAttributes) fn(child, {}, config);
                    walk(child);
                }
            };
            walk(tpl.content);
            return tpl.innerHTML;
        },
    };
}

function createFakeCssLib() {
    return {
        parse(text) {
            const rules = [];
            for (const match of text.matchAll(/(@import[^;]+;)|([^{}]+)\{([^{}]*)\}/g)) {
                if (match[1]) {
                    rules.push({ type: 'import', import: match[1] });
                } else {
                    const selectors = [];
                    let depth = 0;
                    let start = 0;
                    for (let i = 0; i < match[2].length; i++) {
                        if (match[2][i] === '(') depth++;
                        else if (match[2][i] === ')') depth = Math.max(0, depth - 1);
                        else if (match[2][i] === ',' && depth === 0) {
                            const s = match[2].slice(start, i).trim();
                            if (s) selectors.push(s);
                            start = i + 1;
                        }
                    }
                    const tail = match[2].slice(start).trim();
                    if (tail) selectors.push(tail);
                    const declarations = match[3].split(';').map(s => s.trim()).filter(Boolean).map(line => {
                        const idx = line.indexOf(':');
                        return { type: 'declaration', property: line.slice(0, idx).trim(), value: line.slice(idx + 1).trim() };
                    });
                    rules.push({ type: 'rule', selectors, declarations });
                }
            }
            return { stylesheet: { rules } };
        },
        stringify(ast) {
            return ast.stylesheet.rules.map(rule => {
                if (rule.type === 'import') return rule.import;
                if (rule.type === 'rule') {
                    const body = rule.declarations.map(d => d.property + ': ' + d.value + ';').join(' ');
                    return rule.selectors.join(', ') + ' { ' + body + ' }';
                }
                return '';
            }).join(String.fromCharCode(10));
        },
    };
}

let hljsResolvers = [];
let highlightCalls = [];
const libs = {
    DOMPurify: win => createRealDomPurify(win),
    css: createFakeCssLib(),
    showdown: {
        Converter: class {
            makeHtml(text) { return text; }
        },
    },
    getHljs: () => new Promise(resolve => {
        hljsResolvers.push(resolve);
    }),
};

const power = { power_user: { forbid_external_media: true, render_formulas: false } };
const chats = {
    encodeStyleTags: html => html.replace(/<style>([\\s\\S]*?)<\\/style>/gi, (_m, css) => '<custom-style>' + encodeURIComponent(css) + '</custom-style>'),
};
const utils = {
    escapeHtml: s => s,
    escapeRegex: s => s.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&'),
    canUseNegativeLookbehind: () => true,
};

const renderer = createTtRenderer({ libs, chats, power, utils, showdownExtras: {}, win: window });

const rawHtml = [
    '<style>@import url("https://evil.example/a.css"); .card, :is(.box, .fa-solid):not(.note-tip) { color: red; background: url("https://evil.example/bg.png"); } a[href^="https://example.com"] .link, :is([title="a)b.c"], .ok)[data-x="a.b"] { background: url("/local/bg.png"); }</style>',
    '<div id="forbidden-id" class="card fa-solid note-tip monospace custom-kept" style="color: green; background-image: image-set(\\'https://evil.example/imgset.png\\' 1x); list-style-image: -webkit-image-set(\\'https://evil.example/wk.png\\' 1x); background: url(\\'data:image/gif;base64,R0lGODlhAQABAAAAACw=\\')">内容</div>',
    '<img id="ext-img" src="https://evil.example/pic.png">',
    '<img id="ext-srcset" srcset="https://evil.example/2x.png 2x">',
    '<img id="local-img" src="/local/safe.png">',
    '<img id="data-img" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">',
    '<video id="ext-vid" poster="https://evil.example/poster.png" src="https://evil.example/v.mp4"></video>',
    '<audio id="ext-aud" src="https://evil.example/a.mp3"></audio>',
    '<video id="local-vid" poster="https://evil.example/bad-poster.png"><source src="https://evil.example/s.mp4"><track src="https://evil.example/t.vtt"></video>',
    '<embed src="https://evil.example/e.swf"><object data="https://evil.example/o.svg"></object>',
    '<pre><code id="code-1">const a = 1;</code></pre>',
].join('');

const mount = document.getElementById('mount');
const frag = renderer.render(rawHtml, { name: 'Alice', role: 'assistant', selector: '.tea-msg', scope: 's1' });
mount.append(frag);

const div = mount.querySelector('div');
const styleEl = mount.querySelector('style');
const imgs = [...mount.querySelectorAll('img')];
const videos = [...mount.querySelectorAll('video')];

renderer.decorate(mount);
const staleResolver = hljsResolvers.shift();
renderer.decorate(mount);
const freshResolver = hljsResolvers.shift();

const fakeHljs = {
    highlightElement(el) {
        highlightCalls.push(el.textContent);
        el.dataset.highlighted = 'yes';
    },
};
staleResolver(fakeHljs);
await Promise.resolve();
const afterStale = highlightCalls.length;
freshResolver(fakeHljs);
await Promise.resolve();
const afterFresh = highlightCalls.length;

window.__renderResult = {
    selectorRewrite: rewriteScopedSelector(':is(.card, .fa-solid):not(.note-tip)'),
    attrColonRewrite: rewriteScopedSelector('a[href^="https://example.com"] .card, :is([title="a)b.c"], .box)'),
    divId: div.getAttribute('id'),
    divClasses: [...div.classList],
    divStyle: div.getAttribute('style') || '',
    styleText: styleEl?.textContent || '',
    imgSrcs: imgs.map(i => i.getAttribute('src')),
    hasAudio: mount.querySelectorAll('audio').length,
    hasEmbed: mount.querySelectorAll('embed, object, source, track').length,
    videoPosters: videos.map(v => v.getAttribute('poster')),
    afterStale,
    afterFresh,
};
</script>`;

(async () => {
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    try {
        const requestedUrls = [];
        const externalMediaRequests = [];

        const context = await browser.newContext();
        const page = await context.newPage();
        page.on('pageerror', error => console.error('PAGEERROR:', error));
        page.on('console', msg => { if (msg.type() === 'error') console.error('CONSOLE:', msg.text()); });
        await page.route('**/*', async route => {
            const url = new URL(route.request().url());
            requestedUrls.push(url.href);
            if (url.hostname === 'evil.example') {
                externalMediaRequests.push(url.href);
                return route.abort();
            }
            if (url.pathname === '/zero-load.html') {
                return route.fulfill({ contentType: 'text/html; charset=utf-8', body: zeroLoadHtml });
            }
            if (url.pathname === '/renderer.html') {
                return route.fulfill({ contentType: 'text/html; charset=utf-8', body: rendererHtml });
            }
            if (url.pathname === '/local/safe.png' || url.pathname === '/local/bg.png') {
                return route.fulfill({ contentType: 'image/gif', body: Buffer.from('R0lGODlhAQABAAAAACw=', 'base64') });
            }
            if (url.pathname.startsWith('/user/files/')) {
                return route.fulfill({ status: 404, body: '' });
            }
            if (url.pathname === '/config.json') {
                return route.fulfill({ contentType: 'application/json', body: '{}' });
            }
            if (url.pathname === '/script.js' || url.pathname.startsWith('/scripts/') || url.pathname === '/lib.js') {
                return route.fulfill({ contentType: 'application/javascript; charset=utf-8', body: 'export const power_user = {}; export default {};' });
            }
            const filePath = path.join(root, url.pathname.replace(/^\//, ''));
            if (filePath.startsWith(root) && filePath.endsWith('.js')) {
                const body = await fs.readFile(filePath, 'utf8');
                return route.fulfill({ contentType: 'application/javascript; charset=utf-8', body });
            }
            return route.abort();
        });

        await page.goto('http://127.0.0.1/zero-load.html');
        const zeroResult = await page.waitForFunction(() => window.__zeroLoadResult).then(h => h.jsonValue());
        assert.equal(zeroResult.kind, 'sillytavern');
        assert.deepEqual(zeroResult.tauriSameOriginUrls, [
            'tauri://localhost/assets/same.css',
            'tauri://localhost/assets/explicit.css',
            'https://cdn.example/ok.js',
        ]);
        assert.equal(zeroResult.crossOriginRejected, true);
        assert.equal(zeroResult.httpTauriRejected, true);
        assert.equal(
            requestedUrls.some(url => url.includes('/adapters/tauritavern/')),
            false,
            '原版 SillyTavern 宿主不得请求任何 adapters/tauritavern/ 文件',
        );

        await page.goto('http://127.0.0.1/renderer.html');
        const renderResult = await page.waitForFunction(() => window.__renderResult).then(h => h.jsonValue());

        assert.equal(renderResult.divId, null);
        assert.deepEqual(renderResult.divClasses, ['custom-card', 'fa-solid', 'note-tip', 'monospace', 'custom-kept']);
        assert.match(renderResult.divStyle, /color:\s*green/i);
        assert.match(renderResult.divStyle, /data:image\/gif;base64,R0lGODlhAQABAAAAACw=/);
        assert.doesNotMatch(renderResult.divStyle, /evil\.example/i);
        assert.doesNotMatch(renderResult.styleText, /@import/i);
        assert.doesNotMatch(renderResult.styleText, /evil\.example/i);
        assert.match(renderResult.styleText, /\.tea-msg\s+\.custom-card/);
        assert.match(renderResult.styleText, /\.tea-msg\s+:is\(\.custom-box,\s*\.fa-solid\):not\(\.note-tip\)/);
        assert.equal(renderResult.selectorRewrite, ':is(.custom-card, .fa-solid):not(.note-tip)');
        assert.equal(renderResult.attrColonRewrite, 'a[href^="https://example.com"] .custom-card, :is([title="a)b.c"], .custom-box)');
        assert.match(renderResult.styleText, /a\[href\^="https:\/\/example\.com"\]\s+\.custom-link/);
        assert.match(renderResult.styleText, /\/local\/bg\.png/);
        assert.deepEqual(renderResult.imgSrcs, ['/local/safe.png', 'data:image/gif;base64,R0lGODlhAQABAAAAACw=']);
        assert.equal(renderResult.hasAudio, 0);
        assert.equal(renderResult.hasEmbed, 0);
        assert.deepEqual(renderResult.videoPosters, [null]);
        assert.equal(renderResult.afterStale, 0);
        assert.equal(renderResult.afterFresh, 1);
        assert.deepEqual(externalMediaRequests, [], '外链媒体在禁用时必须实现零网络请求');

        console.log('tauritavern-compat.browser.cjs passed');
    } finally {
        await browser.close();
    }
})().catch(error => {
    console.error(error);
    process.exit(1);
});
