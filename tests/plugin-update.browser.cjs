const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const prefix = '/scripts/extensions/third-party/Tea-Party-Side-Story/';
const harness = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>茶话会插件更新验证</title>
<link rel="stylesheet" href="${prefix}style.css"><style>
body{margin:0;padding:24px;background:#20242a;color:#ededed;font:14px sans-serif;--SmartThemeBodyColor:#ededed;--SmartThemeBorderColor:#666}
#extensions_settings2{max-width:420px}.inline-drawer-header{display:flex;justify-content:space-between;padding:12px;background:#343a43;cursor:pointer}
.inline-drawer-content{display:none;padding:8px 12px;background:#292e35}.menu_button{border:1px solid #666;border-radius:5px;padding:5px 10px;color:inherit;background:#3d444e;cursor:pointer}
.menu_button:disabled{opacity:.5}input{max-width:100%}.checkbox_label{display:flex;align-items:center;gap:6px}.text_pole{display:block}
</style><div id="extensions_settings2"></div><script type="module">
import {setTavernRenderer} from '${prefix}play-tavern-render.js';setTavernRenderer(null);
const nativeFetch=fetch.bind(window);window.calls=[];window.toasts=[];
const type=new URL(location.href).searchParams.get('type')||'local';
window.fetch=async(url,options={})=>{
 const value=String(url);calls.push({url:value,body:options.body,method:options.method});
 if(value==='/api/extensions/discover')return Response.json([{name:'third-party/Tea-Party-Side-Story',type}]);
 if(value==='/api/extensions/version'){
  if(sessionStorage.getItem('updated'))return Response.json({currentBranchName:'codex/testing',currentCommitHash:'abcdefg',isUpToDate:true});
  return new Promise(resolve=>window.finishCheck=latest=>resolve(Response.json({currentBranchName:'codex/testing',currentCommitHash:'1234567',isUpToDate:latest})));
 }
 if(value==='/api/extensions/update')return new Promise(resolve=>window.finishUpdate=failed=>{
  if(failed)return resolve(new Response('',{status:503}));
  sessionStorage.setItem('updated','true');resolve(Response.json({isUpToDate:false,shortCommitHash:'abcdefg'}));
 });
 if(value.startsWith('/user/files/'))return new Response('',{status:404});
 if(value.endsWith('/config.json'))return Response.json({});
 return nativeFetch(url,options);
};
const context={extensionSettings:{teahouse:{enabled:true,favorites:{},libraryUrl:''}},chat:[],
 getRequestHeaders:()=>({'Content-Type':'application/json','X-CSRF-Token':'synthetic'}),saveSettingsDebounced(){},registerMacro(){},
 eventTypes:{},eventSource:{on(){}},SlashCommandParser:{addCommandObject(){}},SlashCommand:{fromProps:value=>value}};
window.SillyTavern={getContext:()=>context};window.toastr={error:message=>toasts.push(message)};
window.app=await import('${prefix}index.js');window.ready=true;
document.querySelector('.inline-drawer-header').addEventListener('click',()=>{const content=document.querySelector('.inline-drawer-content');content.style.display=content.style.display==='block'?'none':'block'});
new MutationObserver(()=>{if(document.querySelector('.teahouse-plugin-update button')?.textContent==='成功')sessionStorage.setItem('successShown','true')})
 .observe(document.querySelector('.teahouse-plugin-update'),{subtree:true,childList:true});
</script>`;
const server = http.createServer(async (request, response) => {
    try {
        const pathname = new URL(request.url, 'http://test').pathname;
        if (pathname === '/') { response.setHeader('Content-Type', 'text/html; charset=utf-8'); response.end(harness); return; }
        if (pathname === '/favicon.ico') { response.statusCode = 204; response.end(); return; }
        if (!pathname.startsWith(prefix)) { response.statusCode = 404; response.end(); return; }
        const file = path.resolve(root, decodeURIComponent(pathname.slice(prefix.length)));
        if (!file.startsWith(root + path.sep) || !/\.(js|css|svg|woff2|json)$/.test(file)) { response.statusCode = 404; response.end(); return; }
        response.setHeader('Content-Type', file.endsWith('.css') ? 'text/css' : file.endsWith('.json') ? 'application/json' : file.endsWith('.svg') ? 'image/svg+xml' : 'text/javascript');
        response.end(await fs.readFile(file));
    } catch { response.statusCode = 404; response.end(); }
});
async function screenshot(page, name) {
    if (!process.env.TEA_QA_DIR) return;
    await fs.mkdir(process.env.TEA_QA_DIR, { recursive: true });
    await page.screenshot({ path: path.join(process.env.TEA_QA_DIR, name) });
}
(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    try {
        for (const viewport of [{ width: 390, height: 844 }, { width: 1332, height: 896 }]) for (const type of ['local', 'global']) {
            const context = await browser.newContext({ viewport });
            const page = await context.newPage(), errors = [];
            page.on('pageerror', error => errors.push(error.message));
            page.on('console', message => { if (['error', 'warning'].includes(message.type())) errors.push(message.text()); });
            const url = `http://127.0.0.1:${server.address().port}/?type=${type}`;
            await page.goto(url); await page.waitForFunction(() => window.ready && window.finishCheck);
            assert.equal(await page.title(), '茶话会插件更新验证');
            assert.equal(page.url(), url);
            assert.equal(await page.locator('body').innerText(), '茶话会小剧场');
            assert.equal(await page.locator('[data-nextjs-dialog],vite-error-overlay').count(), 0);
            const header = page.locator('.inline-drawer-header'), row = page.locator('.teahouse-plugin-update');
            assert.equal(await header.locator('.teahouse-update-new').isVisible(), false);
            await page.evaluate(() => finishCheck(false));
            await header.locator('.teahouse-update-new').waitFor();
            assert.equal(await header.locator('.teahouse-update-new').innerText(), 'New');
            assert.equal(await header.locator('.teahouse-update-new').evaluate(node => getComputedStyle(node).color), 'rgb(229, 57, 53)');
            await screenshot(page, `plugin-update-collapsed-${viewport.width}-${type}.png`);
            await header.click();
            assert.equal(await row.locator('span').first().innerText(), '版本：0.5.3');
            assert.equal(await row.locator('.teahouse-update-new').innerText(), 'New');
            assert.equal(await row.locator('.teahouse-update-new').evaluate(node => getComputedStyle(node).color), 'rgb(229, 57, 53)');
            assert.ok(await row.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
            await screenshot(page, `plugin-update-expanded-${viewport.width}-${type}.png`);
            await row.getByRole('button', { name: '更新', exact: true }).click();
            await page.waitForFunction(() => window.finishUpdate);
            assert.equal(await row.getByRole('button').isDisabled(), true);
            await page.evaluate(() => app.updatePlugin());
            assert.equal(await page.evaluate(() => calls.filter(call => call.url === '/api/extensions/update').length), 1);
            await page.evaluate(() => finishUpdate(true));
            await row.getByRole('button', { name: '更新', exact: true }).waitFor();
            assert.equal(await row.getByRole('button').isDisabled(), false);
            assert.deepEqual(await page.evaluate(() => toasts), ['茶话会小剧场更新失败：HTTP 503']);
            await screenshot(page, `plugin-update-failed-${viewport.width}-${type}.png`);
            await row.getByRole('button', { name: '更新', exact: true }).click();
            await page.waitForFunction(() => calls.filter(call => call.url === '/api/extensions/version').length === 2);
            await page.evaluate(() => finishCheck(false));
            await page.waitForFunction(() => calls.filter(call => call.url === '/api/extensions/update').length === 2);
            assert.deepEqual(await page.evaluate(() => JSON.parse(calls.find(call => call.url === '/api/extensions/update').body)),
                { extensionName: 'Tea-Party-Side-Story', global: type === 'global' });
            const navigation = page.waitForEvent('load');
            await page.evaluate(() => finishUpdate(false)); await navigation;
            await page.waitForFunction(() => window.ready);
            assert.equal(await page.evaluate(() => sessionStorage.getItem('successShown')), 'true');
            assert.equal(await header.locator('.teahouse-update-new').isVisible(), false);
            await header.click();
            assert.equal(await row.getByRole('button').isVisible(), false);
            assert.equal(await row.locator('.teahouse-update-new').isVisible(), false);
            assert.equal(await row.locator('span').first().innerText(), '版本：0.5.3');
            await screenshot(page, `plugin-update-current-${viewport.width}-${type}.png`);
            assert.deepEqual(errors, []);
            console.log(JSON.stringify({ viewport, type, title: await page.title(), checks: 'collapsed badge, version row, red badges, disabled updating, failure toast, retry, success and reload, latest hides controls', errors }));
            await context.close();
        }
    } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error); process.exitCode = 1; });
