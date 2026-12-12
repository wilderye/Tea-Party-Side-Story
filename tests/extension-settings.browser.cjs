const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const prefix = '/scripts/extensions/third-party/Tea-Party-Side-Story/';
const harness = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>扩展设置抽屉验证</title><link rel="stylesheet" href="${prefix}style.css"><style>
:root{--SmartThemeBodyColor:#ededed;--SmartThemeBorderColor:#777;--SmartThemeQuoteColor:#8aafd1;--SmartThemeBlurTintColor:#292e35;--SmartThemeCheckboxTickColor:#ededed;color-scheme:dark}
:root[data-theme=tt24]{--SmartThemeBodyColor:rgb(220,220,210);--SmartThemeBorderColor:rgba(0,0,0,.5);--SmartThemeQuoteColor:rgb(225,138,36);--SmartThemeBlurTintColor:rgba(23,23,23,1);--SmartThemeCheckboxTickColor:rgb(0,0,0);color-scheme:dark}
:root[data-theme=light]{--SmartThemeBodyColor:#252932;--SmartThemeBorderColor:#9ca2ab;--SmartThemeQuoteColor:#3e709d;--SmartThemeBlurTintColor:#f6f7f9;--SmartThemeCheckboxTickColor:#3e709d;color-scheme:light}
*{box-sizing:border-box}body{margin:0;padding:24px;background:var(--SmartThemeBlurTintColor);color:var(--SmartThemeBodyColor);font:14px sans-serif}
#extensions_settings2{max-width:420px}.inline-drawer-header{display:flex;align-items:center;justify-content:space-between;padding:12px;background:color-mix(in srgb,var(--SmartThemeBodyColor) 5%,transparent);cursor:pointer}
.inline-drawer-content{display:none;padding:8px 12px}.menu_button{border:1px solid var(--SmartThemeBorderColor);border-radius:5px;padding:5px 10px;margin:5px;width:fit-content;color:inherit;background:color-mix(in srgb,var(--SmartThemeBodyColor) 8%,transparent);cursor:pointer;filter:brightness(.75)}
.menu_button:disabled{opacity:.5}.checkbox_label{display:flex;align-items:center;gap:6px;margin:5px 0}.text_pole{border:1px solid var(--SmartThemeBorderColor);border-radius:5px;color:inherit;background:transparent}
input[type=range]{width:100%;filter:brightness(.75)}input[type=range]::-webkit-slider-thumb{box-shadow:0 0 5px #000}
#host-quick-reply{display:none}
</style></head><body><div id="extensions_settings2"></div><label id="host-quick-reply"><input id="qr--isEnabled" type="checkbox" checked>启用快速回复</label>
<script type="module">
import {setTavernRenderer} from '${prefix}play-tavern-render.js';setTavernRenderer(null);
const params=new URLSearchParams(location.search);document.documentElement.dataset.theme=params.get('theme')||'dark';
const nativeFetch=fetch.bind(window);window.fetch=async(url,options={})=>{
    const value=String(url);
    if(value==='/api/extensions/discover')return Response.json([{name:'third-party/Tea-Party-Side-Story',type:'local'}]);
    if(value==='/api/extensions/version')return Response.json({currentBranchName:'codex/testing',currentCommitHash:'1234567',isUpToDate:false});
    if(value.startsWith('/user/files/'))return new Response('',{status:404});
    if(value.endsWith('/config.json'))return Response.json({});
    return nativeFetch(url,options);
};
const handlers=new Map();const context={extensionSettings:{teahouse:{enabled:true,qrEnabled:false,edgeEnabled:false,favorites:{},libraryUrl:''}},chat:[],
    getRequestHeaders:()=>({'Content-Type':'application/json'}),saveSettingsDebounced(){},registerMacro(){},
    eventTypes:{APP_READY:'app_ready'},eventSource:{on(name,handler){handlers.set(name,handler)}},
    SlashCommandParser:{addCommandObject(){}},SlashCommand:{fromProps:value=>value}};
window.SillyTavern={getContext:()=>context};window.teaSettings=context.extensionSettings.teahouse;
const set={qrList:[]};let qr;
window.quickReplyApi={settings:{isEnabled:true},getSetByName:()=>set,getQrByLabel:()=>qr,
    createQuickReply(name,label,props){qr={label,...props};set.qrList.push(qr);return qr},
    updateQuickReply(name,label,props){Object.assign(qr,props)},addGlobalSet(){},removeGlobalSet(){}};
window.setHostState=(mode,enabled)=>{
    delete quickReplyApi.settings;delete context.extensionSettings.quickReplyV2;delete context.extensionSettings.quickReply;delete context.extensionSettings.disabledExtensions;
    const toggle=document.querySelector('#qr--isEnabled');if(toggle)toggle.checked=enabled;
    if(mode==='api')quickReplyApi.settings={isEnabled:enabled};
    if(mode==='v2')context.extensionSettings.quickReplyV2={isEnabled:enabled};
    if(mode==='legacy')context.extensionSettings.quickReply={quickReplyEnabled:enabled};
    if(mode==='missing')toggle?.remove();
};
document.querySelector('#qr--isEnabled').addEventListener('change',event=>{
    if(quickReplyApi.settings)quickReplyApi.settings.isEnabled=event.target.checked;
    if(context.extensionSettings.quickReplyV2)context.extensionSettings.quickReplyV2.isEnabled=event.target.checked;
    if(context.extensionSettings.quickReply)context.extensionSettings.quickReply.quickReplyEnabled=event.target.checked;
});
setHostState(params.get('host')||'api',true);
window.fireAppReady=()=>handlers.get('app_ready')();
window.app=await import('${prefix}index.js');
if(params.get('appReady')!=='false')fireAppReady();
document.querySelector('.inline-drawer-header').addEventListener('click',()=>{
    const content=document.querySelector('.inline-drawer-content');content.style.display=content.style.display==='block'?'none':'block';
});
window.ready=true;
</script></body></html>`;
const server = http.createServer(async (request, response) => {
    try {
        const pathname = new URL(request.url, 'http://test').pathname;
        if (pathname === '/') { response.setHeader('Content-Type', 'text/html; charset=utf-8'); response.end(harness); return; }
        if (pathname === '/favicon.ico') { response.statusCode = 204; response.end(); return; }
        if (!pathname.startsWith(prefix)) { response.statusCode = 404; response.end(); return; }
        const file = path.resolve(root, decodeURIComponent(pathname.slice(prefix.length)));
        if (!file.startsWith(root + path.sep) || !/\.(js|css|svg|woff2|json)$/.test(file)) { response.statusCode = 404; response.end(); return; }
        response.setHeader('Content-Type', file.endsWith('.css') ? 'text/css' : file.endsWith('.json') ? 'application/json' : file.endsWith('.svg') ? 'image/svg+xml' : file.endsWith('.woff2') ? 'font/woff2' : 'text/javascript');
        response.end(await fs.readFile(file));
    } catch { response.statusCode = 404; response.end(); }
});
async function open(context, query) {
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (['error', 'warning'].includes(message.type())) errors.push(message.text()); });
    const url = `http://127.0.0.1:${server.address().port}/?${query}`;
    await page.goto(url); await page.waitForFunction(() => window.ready);
    assert.equal(page.url(), url);
    assert.equal(await page.title(), '扩展设置抽屉验证');
    assert.equal(await page.locator('.inline-drawer-header b').innerText(), '茶话会小剧场New');
    assert.equal(await page.locator('[data-nextjs-dialog],vite-error-overlay').count(), 0);
    await page.locator('.inline-drawer-header').click();
    await page.locator('.teahouse-plugin-update-actions button').waitFor();
    await page.waitForFunction(() => document.querySelector('.teahouse-plugin-update>span').textContent === '版本：0.5.4');
    return { page, errors };
}
async function assertWarning(page, visible) {
    const warning = page.locator('.teahouse-qr-warning');
    await warning.waitFor({ state: visible ? 'visible' : 'hidden' });
    assert.equal(await warning.evaluate(node => node.hidden), !visible);
    assert.equal(await warning.getAttribute('role'), 'status');
    assert.equal(await warning.textContent(), '未开启快速回复的“启用快速回复”，入口按钮暂不会显示');
    if (visible) assert.equal(await warning.evaluate(node => getComputedStyle(node).color), 'rgb(229, 57, 53)');
}
async function screenshot(page, name) {
    if (!process.env.TEA_QA_DIR) return;
    await fs.mkdir(process.env.TEA_QA_DIR, { recursive: true });
    await page.screenshot({ path: path.join(process.env.TEA_QA_DIR, name) });
}
async function verifyLayout(page) {
    const drawer = page.locator('.teahouse-settings');
    assert.equal(await drawer.locator('.inline-drawer-header svg,.inline-drawer-header .fa-mug-hot').count(), 0);
    assert.equal(await drawer.locator('.inline-drawer-header>.inline-drawer-icon.fa-circle-chevron-down').count(), 1);
    const row = page.locator('.teahouse-plugin-update');
    assert.equal(await row.locator('span').first().innerText(), '版本：0.5.4');
    const version = await row.locator('span').first().boundingBox();
    const actions = await row.locator('.teahouse-plugin-update-actions').boundingBox();
    const rowBox = await row.boundingBox();
    assert.ok(version.x + version.width <= actions.x);
    assert.ok(Math.abs(version.y + version.height / 2 - actions.y - actions.height / 2) <= 1);
    assert.ok(Math.abs(version.x - rowBox.x) <= 1);
    assert.ok(Math.abs(actions.x + actions.width - rowBox.x - rowBox.width) <= 1);
    for (const selector of ['html', '.teahouse-settings', '.teahouse-settings-controls', '.teahouse-plugin-update', '.teahouse-edge-sub']) {
        assert.ok(await page.locator(selector).evaluate(node => node.scrollWidth <= node.clientWidth + 1), `${selector} 无横向溢出`);
    }
    const buttons = page.locator('.teahouse-actions');
    const a = await buttons.getByRole('button', { name: '打开剧场', exact: true }).boundingBox();
    const b = await buttons.getByRole('button', { name: '更新茶会选集', exact: true }).boundingBox();
    assert.ok(Math.abs(a.width - b.width) <= 1);
    assert.ok(a.x + a.width <= b.x && Math.abs(a.y - b.y) <= 1);
    const field = page.locator('.teahouse-library-field');
    const input = field.locator('input');
    assert.equal(await input.getAttribute('type'), 'password');
    assert.equal(await input.getAttribute('autocomplete'), 'off');
    assert.equal(await input.getAttribute('placeholder'), '填写地址后请更新茶会选集');
    const fieldBox = await field.boundingBox(), inputBox = await input.boundingBox();
    assert.ok(Math.abs(fieldBox.width - inputBox.width) <= 1 && Math.abs(fieldBox.x - inputBox.x) <= 1);
    assert.equal(await field.locator('button').count(), 0);
    assert.equal(await page.locator('.teahouse-settings-status').isVisible(), false);
    assert.equal(await page.locator('.teahouse-settings-controls h1,.teahouse-settings-controls h2,.teahouse-settings-controls h3').count(), 0);
}
async function verify(page, viewport, theme) {
    const qr = page.getByRole('checkbox', { name: '快捷回复入口', exact: true });
    const edge = page.getByRole('checkbox', { name: '侧边入口', exact: true });
    const enabled = page.getByRole('checkbox', { name: '启用插件', exact: true });
    const sub = page.locator('.teahouse-edge-sub');
    assert.equal(await sub.evaluate(node => node.hidden), true);
    assert.equal(await sub.isVisible(), false);
    await verifyLayout(page); await assertWarning(page, false);
    await screenshot(page, `extension-settings-${viewport.width}-${theme}-edge-off.png`);
    await edge.check();
    await sub.waitFor();
    assert.equal(await sub.evaluate(node => node.hidden), false);
    assert.deepEqual(await sub.evaluate(node => {
        const style = getComputedStyle(node); return [style.borderLeftWidth, style.borderLeftStyle];
    }), ['2px', 'solid']);
    const slider = page.getByRole('slider', { name: '不透明度', exact: true });
    assert.deepEqual(await slider.evaluate(node => [node.value, node.nextElementSibling.textContent, getComputedStyle(node).filter]), ['100', '100%', 'none']);
    if (theme === 'tt24') {
        const dividerAlpha = await page.locator('.teahouse-settings-section').first().evaluate(node => getComputedStyle(node).borderTopColor);
        assert.doesNotMatch(dividerAlpha, /^rgba?\(0,\s*0,\s*0/, 'TT 2.4.0 深色主题分隔线不应退化成纯黑');
    }
    await slider.focus(); await page.keyboard.press('ArrowLeft');
    assert.deepEqual(await slider.evaluate(node => [node.value, node.nextElementSibling.textContent]), ['95', '95%']);
    await edge.uncheck(); assert.equal(await sub.isVisible(), false); await edge.check();
    await qr.check(); await assertWarning(page, false);
    await qr.uncheck();
    await page.locator('.inline-drawer-header').click();
    await page.evaluate(() => setHostState('api', false));
    await page.locator('.inline-drawer-header').click();
    await assertWarning(page, false);
    await qr.check(); await assertWarning(page, true);
    await verifyLayout(page);
    await screenshot(page, `extension-settings-${viewport.width}-${theme}-warning.png`);
    for (const checked of [true, false]) {
        await page.evaluate(value => {
            const toggle = document.querySelector('#qr--isEnabled'); toggle.checked = value;
            toggle.dispatchEvent(new Event('change', { bubbles: true }));
        }, checked);
        await assertWarning(page, !checked);
    }
    await qr.uncheck(); await assertWarning(page, false); await qr.check(); await assertWarning(page, true);
    await enabled.uncheck(); await assertWarning(page, false);
    assert.equal(await qr.isDisabled(), true); assert.equal(await slider.isDisabled(), true);
    await enabled.check(); await assertWarning(page, true);
    for (const mode of ['api', 'v2', 'legacy', 'toggle']) for (const hostEnabled of [true, false]) {
        await page.locator('.inline-drawer-header').click();
        await page.evaluate(({ mode, hostEnabled }) => setHostState(mode, hostEnabled), { mode, hostEnabled });
        await page.locator('.inline-drawer-header').click();
        await assertWarning(page, !hostEnabled);
    }
    for (const source of ['api', 'v2', 'legacy']) {
        await page.locator('.inline-drawer-header').click();
        await page.evaluate(source => {
            setHostState(source, false);
            const extensionSettings = SillyTavern.getContext().extensionSettings;
            if (source === 'api') extensionSettings.quickReplyV2 = { isEnabled: true };
            if (source !== 'legacy') extensionSettings.quickReply = { quickReplyEnabled: true };
            document.querySelector('#qr--isEnabled').checked = true;
        }, source);
        await page.locator('.inline-drawer-header').click(); await assertWarning(page, true);
    }
    await page.locator('.inline-drawer-header').click();
    await page.evaluate(() => {
        setHostState('v2', true);
        SillyTavern.getContext().extensionSettings.disabledExtensions = ['quick-reply'];
    });
    await page.locator('.inline-drawer-header').click();
    await assertWarning(page, true);
}
(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    let browser;
    try {
        browser = await chromium.launch({ channel: 'msedge', headless: true });
        for (const viewport of [{ width: 1332, height: 896 }, { width: 390, height: 844 }]) {
            const context = await browser.newContext({ viewport, isMobile: viewport.width === 390, hasTouch: viewport.width === 390 });
            try {
                for (const theme of ['dark', 'light', 'tt24']) {
                    const { page, errors } = await open(context, `theme=${theme}`);
                    await verify(page, viewport, theme);
                    assert.deepEqual(errors, []);
                    console.log(JSON.stringify({ viewport, theme, checks: '版本左右对齐、无溢出、无茶杯图标、双按钮等宽、全宽密码地址、侧边子设置竖线、滑块键盘操作、快捷回复警告动态更新与读取优先顺序', errors }));
                    await page.close();
                }
                const { page, errors } = await open(context, 'host=missing&appReady=false');
                await page.getByRole('checkbox', { name: '快捷回复入口', exact: true }).check();
                await assertWarning(page, false);
                await page.evaluate(() => fireAppReady()); await assertWarning(page, true);
                assert.deepEqual(errors, []);
                console.log(JSON.stringify({ viewport, checks: '宿主状态未知时初始化前隐藏警告，APP_READY 后刷新警告', errors }));
                await page.close();
            } finally { await context.close(); }
        }
    } finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error); process.exitCode = 1; });
