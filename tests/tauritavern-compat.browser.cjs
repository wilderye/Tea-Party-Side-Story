const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const ttSrcDir = process.env.TAURITAVERN_SRC_DIR || '';
const hasTtSrc = Boolean(ttSrcDir && fsSync.existsSync(path.join(ttSrcDir, 'src', 'scripts', 'world-info.js')));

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

        console.log('tauritavern-compat.browser.cjs renderer & zero-load passed');

        if (hasTtSrc) {
            const parityPage = await context.newPage();
            parityPage.on('pageerror', error => console.error('PARITY PAGEERROR:', error));
            parityPage.on('console', msg => { if (msg.type() === 'error') console.error('PARITY CONSOLE:', msg.text()); });

            const ttScriptRoot = path.join(ttSrcDir, 'src');
            const realTtRelativeFiles = new Set([
                '/tt-src/scripts/world-info.js',
                '/tt-src/scripts/world-info-entry-prepare.js',
                '/tt-src/scripts/world-info-token-prefetch.js',
                '/tt-src/scripts/tokenizers.js',
                '/tt-src/scripts/util/openai-token-count.js',
                '/tt-src/scripts/util/single-flight.js',
            ]);

            const ttStubs = {
                '/tt-src/lib.js': `
                    export const Fuse = class { search() { return []; } };
                    export const localforage = {
                        getItem: async () => null,
                        setItem: async () => {},
                        createInstance: () => ({ getItem: async () => null, setItem: async () => {} }),
                    };
                    export const lodash = { debounce: fn => fn };
                `,
                '/tt-src/script.js': `
                    export const characters = [{ avatar: 'alice.png', name: 'Alice' }];
                    export const this_chid = 0;
                    export const chat_metadata = window.__ttState.chatMetadata;
                    export const name1 = '旅人';
                    export const main_api = 'openai';
                    export const online_status = 'connected';
                    export const nai_settings = {};
                    export const menu_type = '';
                    export const eventSource = { on() {}, removeListener() {}, emit: async () => {} };
                    export const event_types = { WORLDINFO_UPDATED: 'wi_upd', WORLD_INFO_ACTIVATED: 'wi_act', SETTINGS_LOADED: 'sl' };
                    export const saveSettings = () => {};
                    export const saveCharacterDebounced = () => {};
                    export const saveMetadata = () => {};
                    export const getRequestHeaders = () => ({ 'Content-Type': 'application/json' });
                    export const getCurrentChatId = () => 'chat-1';
                    export const create_save = async () => {};
                    export const createOrEditCharacter = async () => {};
                    export const getOneCharacter = async () => null;
                    export const select_selected_character = () => {};
                    export const substituteParams = text => String(text ?? '').replace(/\\{\\{char\\}\\}/g, 'Alice').replace(/\\{\\{user\\}\\}/g, '旅人');
                    export const getExtensionPromptByName = async () => '';
                `,
                '/tt-src/scripts/world-info-persistence.js': `
                    export const worldInfoCache = new Map();
                    worldInfoCache.getPart = (name, selector) => {
                        const item = worldInfoCache.get(name);
                        return item ? structuredClone(selector(item)) : undefined;
                    };
                    export const flushWorldInfoSaves = async () => {};
                    export const deleteWorldInfoDocument = async () => {};
                    export const discardWorldInfoDocument = () => {};
                    export const loadWorldInfo = async name => structuredClone(window.__ttState.books[name] ?? null);
                    export const prefetchWorldInfos = async names => {
                        for (const name of names) {
                            const doc = await loadWorldInfo(name);
                            if (doc) worldInfoCache.set(name, doc);
                        }
                    };
                    export const saveWorldInfo = async () => {};
                `,
                '/tt-src/scripts/utils.js': `
                    export const getStringHash = value => {
                        let hash = 0;
                        const str = String(value ?? '');
                        for (let i = 0; i < str.length; i++) hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0;
                        return hash;
                    };
                    export const escapeRegex = str => String(str).replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&');
                    export const debounce = fn => Object.assign((...args) => fn(...args), { cancel() {} });
                    export const cancelDebounce = () => {};
                    export const getCharaFilename = () => 'alice';
                    export const isTrueBoolean = v => v === true || v === 'true';
                    export const isFalseBoolean = v => v === false || v === 'false';
                    export const equalsIgnoreCaseAndAccents = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
                    export const onlyUnique = (v, i, a) => a.indexOf(v) === i;
                    export const download = () => {};
                    export const initScrollHeight = () => {};
                    export const resetScrollHeight = () => {};
                    export const parseJsonFile = async () => ({});
                    export const extractDataFromPng = async () => ({});
                    export const getFileBuffer = async () => new ArrayBuffer(0);
                    export const getSortableDelay = () => 0;
                    export const navigation_option = {};
                    export const waitUntilCondition = async () => true;
                    export const setValueByPath = () => {};
                    export const flashHighlight = () => {};
                    export const select2ModifyOptions = () => {};
                    export const getSelect2OptionId = () => '';
                    export const dynamicSelect2DataViaAjax = () => ({});
                    export const highlightRegex = () => {};
                    export const select2ChoiceClickSubscribe = () => {};
                    export const checkOverwriteExistingData = async () => true;
                    export const parseStringArray = v => Array.isArray(v) ? v : [];
                    export const findChar = () => null;
                    export const uuidv4 = () => 'u-tt';
                    export const normalizeArray = v => Array.isArray(v) ? v : [];
                    export const getUniqueName = n => n;
                    export const logSlashCommandWarn = () => {};
                    export const addLongPressEvent = () => {};
                    export const escapeHtml = s => String(s ?? '');
                    export const setInfoBlock = () => {};
                    export const clearInfoBlock = () => {};
                `,
                '/tt-src/scripts/extensions.js': `
                    export const extension_settings = { note: {} };
                    export const getContext = () => window.__ttState.context;
                `,
                '/tt-src/scripts/power-user.js': `
                    export const power_user = { token_padding: 0 };
                    export const registerDebugFunction = () => {};
                `,
                '/tt-src/scripts/openai.js': `
                    export const oai_settings = { openai_model: 'gpt-4o' };
                    export const getChatCompletionModel = () => 'gpt-4o';
                `,
                '/tt-src/scripts/constants.js': `
                    export const debounce_timeout = { relaxed: 100 };
                    export const GENERATION_TYPE_TRIGGERS = ['normal', 'continue'];
                `,
                '/tt-src/scripts/filters.js': `
                    export const FILTER_TYPES = {};
                    export class FilterHelper { constructor(fn) { this.fn = fn; } }
                `,
                '/tt-src/scripts/extension-prompts.js': `
                    export const extension_prompt_roles = { SYSTEM: 0, USER: 1, ASSISTANT: 2 };
                `,
                '/tt-src/scripts/extensions/regex/engine.js': `
                    export const regex_placement = { WORLD_INFO: 5 };
                    export const getRegexedString = text => text;
                `,
                '/tt-src/scripts/tauritavern/agent/world-info-activation.js': `
                    export const normalizeWorldInfoActivationBatch = x => x;
                `,
                '/tt-src/scripts/pagination.js': 'export const getPageForItem = () => 0; export const initPagination = () => {};',
                '/tt-src/scripts/drawers.js': 'export const isInlineDrawerOpen = () => false;',
                '/tt-src/scripts/RossAscends-mods.js': 'export const isMobile = () => false;',
                '/tt-src/scripts/tags.js': 'export const getTagKeyForEntity = () => "";',
                '/tt-src/scripts/slash-commands/SlashCommandParser.js': 'export const SlashCommandParser = { addCommandObject() {} };',
                '/tt-src/scripts/slash-commands/SlashCommand.js': 'export const SlashCommand = { fromProps: x => x };',
                '/tt-src/scripts/slash-commands/SlashCommandArgument.js': `
                    export const ARGUMENT_TYPE = {};
                    export class SlashCommandArgument { static fromProps(p) { return p; } }
                    export class SlashCommandNamedArgument { static fromProps(p) { return p; } }
                `,
                '/tt-src/scripts/slash-commands/SlashCommandEnumValue.js': `
                    export const enumTypes = {};
                    export class SlashCommandEnumValue { static fromProps(p) { return p; } }
                `,
                '/tt-src/scripts/slash-commands/SlashCommandCommonEnumsProvider.js': `
                    export const commonEnumProviders = new Proxy({}, {
                        get: () => () => () => [],
                    });
                    export const enumIcons = new Proxy({}, {
                        get: (_t, prop) => String(prop).startsWith('get') ? () => '' : '',
                    });
                `,
                '/tt-src/scripts/slash-commands/SlashCommandClosure.js': 'export class SlashCommandClosure {};',
                '/tt-src/scripts/popup.js': 'export const callGenericPopup = async () => {}; export class Popup {}; export const POPUP_RESULT = {}; export const POPUP_TYPE = {};',
                '/tt-src/scripts/templates.js': 'export const renderTemplateAsync = async () => "";',
                '/tt-src/scripts/i18n.js': 'export const t = s => s;',
                '/tt-src/scripts/util/AccountStorage.js': 'export const accountStorage = { getItem: () => null, setItem: () => {} };',
                '/tt-src/scripts/personas.js': 'export const getOrCreatePersonaDescriptor = () => ({}); export const setPersonaDescription = () => {}; export const user_avatar = "";',
                '/tt-src/tauri/main/api/character-cards.js': 'export class LorebookAdoptionConflictError extends Error {};',
                '/tt-src/scripts/tauri/codemirror-editor.js': 'export const getMountedCodeMirrorEditor = () => null; export const mountCodeMirrorEditor = () => {};',
                '/tt-src/scripts/group-chats.js': 'export const groups = []; export const selected_group = null;',
                '/tt-src/scripts/kai-settings.js': 'export const kai_flags = {}; export const kai_settings = {};',
                '/tt-src/scripts/textgen-settings.js': 'export const textgen_types = {}; export const textgenerationwebui_settings = {}; export const getTextGenServer = () => ""; export const getTextGenModel = () => "";',
                '/tt-src/scripts/textgen-models.js': 'export const getCurrentDreamGenModelTokenizer = () => 0; export const getCurrentOpenRouterModelTokenizer = () => 0;',
                '/tt-src/scripts/chat-payload-transport.js': 'export const normalizeChatFileName = n => n;',
                '/tt-src/tauri/main/services/lifecycle/lifecycle-flush-service.js': 'export const registerLifecycleFlushHandler = () => () => {};',
            };

            const parityHtml = `<!doctype html><meta charset="utf-8"><title>TT 真实源码对照验证</title>
            <script>
            const jqChain = {
                0: { addEventListener() {} },
                length: 1,
                on() { return jqChain; },
                find() { return jqChain; },
                val() { return jqChain; },
                prop() { return jqChain; },
                empty() { return jqChain; },
                append() { return jqChain; },
                trigger() { return jqChain; },
                text() { return ''; },
                html() { return ''; },
                attr() { return ''; },
                data() { return undefined; },
                css() { return jqChain; },
                show() { return jqChain; },
                hide() { return jqChain; },
                addClass() { return jqChain; },
                removeClass() { return jqChain; },
                toggleClass() { return jqChain; },
                each() { return jqChain; },
                map() { return jqChain; },
                toArray() { return []; },
            };
            window.$ = window.jQuery = Object.assign(() => jqChain, {
                async ajax(opts) {
                    const res = await fetch(opts.url, {
                        method: opts.type || 'GET',
                        headers: opts.contentType ? { 'Content-Type': opts.contentType } : {},
                        body: opts.data,
                    });
                    if (!res.ok) throw new Error('HTTP ' + res.status);
                    return res.json();
                },
            });
            window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
            window.toastr = { warning() {}, info() {}, error() {}, success() {} };
            window.__ttState = {
                books: {},
                chatMetadata: {},
                context: {
                    extensionPrompts: {},
                    tagMap: {},
                    characterId: 0,
                    characters: [{ avatar: 'alice.png', name: 'Alice' }],
                },
            };
            </script>
            <script type="module">
            import * as ttWorldInfo from '/tt-src/scripts/world-info.js';
            import * as ttTokenizers from '/tt-src/scripts/tokenizers.js';
            import { prepareWorldInfoEntries } from '/tt-src/scripts/world-info-entry-prepare.js';
            import { createTtTokenCounter } from '/adapters/tauritavern/tt-token-counter.js';
            import { scanTtWorldInfo, parseWorldInfoDecorators } from '/adapters/tauritavern/tt-world-info.js';
            import { getStringHash } from '/tt-src/scripts/utils.js';

            const tokenCounter = createTtTokenCounter({
                getHeaders: () => ({ 'Content-Type': 'application/json' }),
                model: 'gpt-4o',
            });

            const sampleText = '世界书条目文本：长剑出鞘';
            const ttCount = await ttTokenizers.getTokenCountAsync(sampleText);
            const adapterCount = await tokenCounter.countText(sampleText);

            const bookData = {
                entries: {
                    1: { uid: 1, key: ['/^龙与剑$/'], content: '@@activate\\n激活的龙之契约', order: 30, position: 0 },
                    2: { uid: 2, key: ['龙'], content: '@@unknown\\n@@@dont_activate\\n不应激活', order: 40, position: 0 },
                    3: { uid: 3, key: ['契约'], delayUntilRecursion: 1, content: '递归唤醒条目', order: 20, position: 1 },
                    4: { uid: 4, key: ['龙'], content: '负权重甲', group: 'neg', groupWeight: -10, order: 15, position: 0 },
                    5: { uid: 5, key: ['龙'], content: '负权重乙', group: 'neg', groupWeight: -20, order: 14, position: 0 },
                    6: { uid: 6, key: ['龙'], content: '零权重甲', group: 'zero', groupWeight: 0, order: 13, position: 1 },
                    7: { uid: 7, key: ['龙'], content: '零权重乙', group: 'zero', groupWeight: 0, order: 12, position: 1 },
                    8: { uid: 8, key: ['龙'], content: '超长条目内容'.repeat(20), order: 5, position: 0 },
                    9: { uid: 9, key: ['龙'], ignoreBudget: true, content: '忽略预算常驻条目', order: 1, position: 0 },
                    10: { uid: 10, key: ['无关词'], sticky: 3, content: '粘性持续条目', order: 25, position: 2 },
                    11: { uid: 11, key: ['龙'], cooldown: 3, content: '冷却禁止条目', order: 26, position: 3 },
                },
            };

            const hashEntry = raw => {
                const { uid, ...rest } = structuredClone(raw);
                const [prepared] = prepareWorldInfoEntries([{ uid, world: 'ParityBook', ...rest }], parseWorldInfoDecorators, getStringHash);
                return prepared.hash;
            };

            const timedWorldInfo = {
                sticky: { 'ParityBook.10': { hash: hashEntry(bookData.entries[10]), start: 0, end: 5, protected: true } },
                cooldown: { 'ParityBook.11': { hash: hashEntry(bookData.entries[11]), start: 0, end: 5, protected: true } },
            };

            window.__ttState.books = { ParityBook: structuredClone(bookData) };
            window.__ttState.chatMetadata.timedWorldInfo = structuredClone(timedWorldInfo);

            const settingsPayload = {
                world_info: { globalSelect: ['ParityBook'] },
                world_info_depth: 2,
                world_info_budget: 25,
                world_info_budget_cap: 50,
                world_info_include_names: false,
                world_info_recursive: true,
                world_info_case_sensitive: false,
                world_info_match_whole_words: false,
                world_info_use_group_scoring: false,
                world_info_character_strategy: 1,
                world_info_max_recursion_steps: 0,
            };
            ttWorldInfo.setWorldInfoSettings(settingsPayload, { world_names: ['ParityBook'] });

            const origRandom = Math.random;
            Math.random = () => 0.05;
            let ttResult;
            try {
                ttResult = await ttWorldInfo.checkWorldInfo(['  龙与剑  '], 400, false, { trigger: 'normal' });
            } finally {
                Math.random = origRandom;
            }

            const adapterResult = await scanTtWorldInfo({
                chat: ['  龙与剑  '],
                maxContext: 400,
                globalScanData: { trigger: 'normal' },
                settings: settingsPayload,
                booksByScope: { global: ['ParityBook'], chat: [], persona: [], character: [] },
                loadBook: async name => structuredClone(window.__ttState.books[name] ?? null),
                timedWorldInfo: structuredClone(timedWorldInfo),
                countTextTokens: text => tokenCounter.countText(text),
                getStringHash,
                charaFilename: 'alice',
                wiPosition: ttWorldInfo.world_info_position,
                wiLogic: ttWorldInfo.world_info_logic,
                wiStrategy: ttWorldInfo.world_info_insertion_strategy,
                wiAnchorPosition: ttWorldInfo.wi_anchor_position,
                random: () => 0.05,
            });

            const ttUids = [...ttResult.allActivatedEntries].map(e => Number(e.uid)).sort((a, b) => a - b);
            const adapterUids = adapterResult.activatedEntries.map(e => Number(e.uid)).sort((a, b) => a - b);

            window.__parityResult = {
                ttCount,
                adapterCount,
                ttBefore: ttResult.worldInfoBefore,
                adapterBefore: adapterResult.worldInfoBefore,
                ttAfter: ttResult.worldInfoAfter,
                adapterAfter: adapterResult.worldInfoAfter,
                ttAnBefore: ttResult.ANBeforeEntries,
                adapterAnBefore: adapterResult.anBefore,
                ttAnAfter: ttResult.ANAfterEntries,
                adapterAnAfter: adapterResult.anAfter,
                ttUids,
                adapterUids,
            };
            </script>`;

            await parityPage.route('**/*', async route => {
                const url = new URL(route.request().url());
                if (url.pathname === '/tt-parity.html') {
                    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: parityHtml });
                }
                if (url.pathname.startsWith('/api/tokenizers/openai/count-batch')) {
                    const list = JSON.parse(route.request().postData() || '[]');
                    const counts = list.map(m => Math.ceil(String(m?.content || '').length / 2) + (m?.role ? 2 : 0));
                    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ token_counts: counts }) });
                }
                if (realTtRelativeFiles.has(url.pathname)) {
                    const rel = url.pathname.slice('/tt-src/'.length);
                    const body = await fs.readFile(path.join(ttScriptRoot, rel), 'utf8');
                    return route.fulfill({ contentType: 'application/javascript; charset=utf-8', body });
                }
                if (Object.hasOwn(ttStubs, url.pathname)) {
                    return route.fulfill({ contentType: 'application/javascript; charset=utf-8', body: ttStubs[url.pathname] });
                }
                const filePath = path.join(root, url.pathname.replace(/^\//, ''));
                if (filePath.startsWith(root) && filePath.endsWith('.js')) {
                    const body = await fs.readFile(filePath, 'utf8');
                    return route.fulfill({ contentType: 'application/javascript; charset=utf-8', body });
                }
                return route.abort();
            });

            await parityPage.goto('http://127.0.0.1/tt-parity.html');
            const parity = await parityPage.waitForFunction(() => window.__parityResult, null, { timeout: 8000 }).then(h => h.jsonValue());
            assert.equal(parity.adapterCount, parity.ttCount, 'countText 必须与 TT tokenizers.js 一致');
            assert.equal(parity.adapterBefore, parity.ttBefore, 'worldInfoBefore 必须与 TT world-info.js 一致');
            assert.equal(parity.adapterAfter, parity.ttAfter, 'worldInfoAfter 必须与 TT world-info.js 一致');
            assert.deepEqual(parity.adapterAnBefore, parity.ttAnBefore, 'anBefore 必须与 TT world-info.js 一致');
            assert.deepEqual(parity.adapterAnAfter, parity.ttAnAfter, 'anAfter 必须与 TT world-info.js 一致');
            assert.deepEqual(parity.adapterUids, parity.ttUids, '激活条目 UID 集合必须与 TT world-info.js 一致');
            console.log('tauritavern-compat.browser.cjs TT parity passed');
        }
    } finally {
        await browser.close();
    }
})().catch(error => {
    console.error(error);
    process.exit(1);
});
