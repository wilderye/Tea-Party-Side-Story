// Run with PLAYWRIGHT_MODULE pointing to an installed Playwright package.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const harness = `<!doctype html><meta charset="utf-8"><title>茶话会操作回归</title>
<!-- Relevant SillyTavern popup rules, including the cached Safari compatibility flag. -->
<style>
.popup{display:flex;flex-direction:column;min-height:fit-content;max-height:calc(100dvh - 2em)}
.popup .popup-body{display:flex;flex-direction:column;overflow:hidden;width:min(100%,100vw);height:100%;padding:1px}
.popup:not(:has(.img_enlarged_container)) .popup-body{max-height:95dvh}
.popup .popup-content{margin-top:10px;padding:0 8px;overflow:hidden;flex-grow:1}
body.safari .popup .popup-body{height:fit-content;max-height:90dvh}
</style>
<link rel="stylesheet" href="/style.css"><style>body{margin:0}dialog{border:0;padding:0}button,input,textarea,select{font:inherit}button{cursor:pointer}*{box-sizing:border-box}</style>
<textarea id="send_textarea" aria-label="模拟酒馆输入框"></textarea>
<script type="module">
import {createTheatrePanel} from '/panel.js';
const manuscripts = new Map(Array.from({length:20},(_,i)=>{
 const id='local:'+String(i).padStart(32,'0');
 return [id,{id,title:'查找手稿 '+i,type:'standalone',body:'保留关键词。'+('正文内容。'.repeat(200)),publishedAt:new Date(2026,0,20-i).toISOString()}];
}));
const state=window.fixture={settings:{enabled:true,pageSize:5,favorites:Object.fromEntries([...manuscripts.keys()].map((id,i)=>[id,100-i]))},manuscripts,community:new Map(),status:'',personalError:'',get entries(){return new Map([...this.community,...this.manuscripts])}};
let finish;
const context={POPUP_TYPE:{TEXT:1,CONFIRM:2},POPUP_RESULT:{AFFIRMATIVE:1,CANCELLED:0},callGenericPopup:async()=>window.approveLeave??false,
Popup:class{constructor(panel,type,text,options){this.dlg=document.createElement('dialog');this.dlg.className='popup';this.dlg.innerHTML='<div class="popup-body"><div class="popup-content"></div><div class="popup-crop-wrap" style="display:none"></div><textarea class="popup-input" style="display:none"></textarea><div class="popup-inputs" style="display:none"></div><div class="popup-controls"></div></div><div class="popup-button-close" style="display:none"></div>';this.dlg.querySelector('.popup-content').append(panel);this.options=options}show(){document.body.append(this.dlg);this.dlg.showModal();this.options.onOpen();return new Promise(r=>finish=r)}async complete(){if(await this.options.onClosing()){this.dlg.remove();finish()}}}};
const ui=createTheatrePanel(()=>context,state,{loaded:Promise.resolve(),saveSettings(){window.settingsSaves=(window.settingsSaves||0)+1},toggleFavorite(id){delete state.settings.favorites[id]},updateLibrary(){window.updateCalls=(window.updateCalls||0)+1;state.updating=true;state.statusKind='update';state.status='正在检查更新…';ui.refresh();},
async saveManuscript(draft){if(window.failSave)throw Error('模拟保存失败');const item={...state.manuscripts.get(draft.id),...draft,id:draft.id||'local:new',publishedAt:'2026-01-01T00:00:00Z'};state.manuscripts.set(item.id,item);return item},async deleteManuscript(id){state.manuscripts.delete(id);delete state.settings.favorites[id]}});
window.ui=ui;ui.open();
</script>`;
async function settle(page) {
 await page.evaluate(()=>new Promise(resolve=>{
  let frames=0;const tick=()=>++frames===8?resolve():requestAnimationFrame(tick);requestAnimationFrame(tick);
 }));
}
async function verifyCommunityFolding(page, mobile) {
 const panel = page.locator(':is(#teahouse-panel,.tea-panel-surface[data-active=true])');
 const button = name => panel.getByRole('button', { name, exact: true }).filter({ visible: true });
 const longBody = '开头。\n\n' + '合成长文。'.repeat(600) + '\n\n全文末尾标记。';
 const tallBody = Array.from({ length: 40 }, (_, index) => '合成段落 ' + index + '。').join('\n\n');
 await page.evaluate(({ longBody, tallBody }) => {
  const state = window.fixture;
  state.community.clear(); state.manuscripts.clear();
  for (const [index, [id, title, body]] of [['test:long', '合成长文', longBody], ['test:tall', '合成多段正文', tallBody], ['test:short', '合成短文', '短文。']].entries()) {
   state.community.set(id, { id, title, body, type: 'standalone', author: '测试作者', publishedAt: new Date(2026, 0, 3 - index).toISOString() });
  }
  state.manuscripts.set('local:long', { id: 'local:long', title: '合成长手稿', body: longBody, type: 'standalone' });
  state.settings.favorites = { 'test:long': 1 }; window.ui.refresh();
 }, { longBody, tallBody });
 await settle(page);
 const long = panel.locator('.tea-feed-entry[data-id="test:long"]');
 const tall = panel.locator('.tea-feed-entry[data-id="test:tall"]');
 const short = panel.locator('.tea-feed-entry[data-id="test:short"]');
 const checkFull = async () => {
  await settle(page);
  if (mobile) {
   assert.ok((await long.locator('.tea-body').innerText()).includes('全文末尾标记。'), '关闭时直接显示完整正文');
   assert.equal(await panel.locator('.tea-fold').count(), 0, '关闭时既没有展开全文按钮，也没有收起按钮');
   assert.equal(await long.locator('.tea-excerpt').evaluate(node => getComputedStyle(node).maxHeight), 'none', '关闭时正文没有高度裁切');
   assert.equal(await tall.locator('.tea-body p').count(), 40, '关闭时保留全部段落');
  } else {
   assert.equal(await panel.locator('.tea-fold').count(), 0, '电脑端没有折叠按钮');
   await panel.getByRole('button', { name: '合成长文', exact: true }).click();
   assert.ok((await panel.locator('.tea-reading .tea-body').innerText()).includes('全文末尾标记。'), '电脑端保持全文阅读');
  }
 };
 await checkFull();
 await button('设置').click();
 const toggle = panel.getByRole('switch', { name: '折叠茶会选集长文', exact: true });
 assert.equal(await toggle.isChecked(), false, '设置缺失时默认关闭');
 assert.equal(await toggle.evaluate(node => node.closest('.tea-settings-group').querySelector('h3').textContent), '阅读外观');
 if (mobile) assert.equal(await toggle.evaluate(node => node.closest('.tea-content-preference').previousElementSibling.querySelector('select')?.getAttribute('aria-label')), '每页篇数', '折叠开关紧接每页篇数');
 assert.equal(await toggle.evaluate(node => document.getElementById(node.getAttribute('aria-describedby')).textContent), '仅手机端茶会选集生效');
 assert.deepEqual(await toggle.evaluate(node => ({ width: node.getBoundingClientRect().width, height: node.getBoundingClientRect().height })), { width: 48, height: 24 }, '沿用现有开关尺寸');
 const alignment = await toggle.evaluate(node => {
  const row = node.closest('label'), heading = row.querySelector('strong').getBoundingClientRect(), control = node.getBoundingClientRect();
  const description = document.getElementById(node.getAttribute('aria-describedby')).getBoundingClientRect();
  return { centers: Math.abs(heading.top + heading.height / 2 - control.top - control.height / 2), descriptionTop: description.top, rowBottom: row.getBoundingClientRect().bottom };
 });
 assert.ok(alignment.centers < 1, '主选项文字和开关垂直居中对齐');
 assert.ok(alignment.descriptionTop >= alignment.rowBottom, '说明单独显示在标题和开关下面');
 if (process.env.TEA_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.TEA_SCREENSHOT_DIR, mobile ? 'fold-settings-default-mobile.png' : 'fold-settings-default-desktop.png') });
 const saves = await page.evaluate(() => window.settingsSaves || 0);
 await toggle.focus(); await page.keyboard.press('Space');
 assert.equal(await toggle.isChecked(), true, '键盘空格可以开启');
 assert.equal(await page.evaluate(() => window.fixture.settings.collapseCommunityLongText), true);
 assert.equal(await page.evaluate(() => window.settingsSaves), saves + 1, '切换后保存设置');
 if (mobile) {
  await page.setViewportSize({ width: 320, height: 844 }); await settle(page);
  assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1), '窄屏设置没有横向溢出');
  await page.setViewportSize({ width: 390, height: 844 }); await settle(page);
 }
 if (process.env.TEA_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.TEA_SCREENSHOT_DIR, mobile ? 'fold-settings-mobile.png' : 'fold-settings-desktop.png') });
 await button(mobile ? '返回列表' : '设置').click(); await settle(page);
 if (mobile) {
  assert.equal(await long.locator('.tea-excerpt').evaluate(node => getComputedStyle(node).maxHeight), '320px', '开启时长文折叠');
  assert.equal(await short.locator('.tea-fold').isVisible(), false, '短文不出现折叠按钮');
  assert.equal(await tall.getByRole('button', { name: '展开全文：合成多段正文' }).isVisible(), true, '字符不多但高度超过限制的正文也折叠');
  await long.getByRole('button', { name: '展开全文：合成长文' }).click(); await settle(page);
  assert.ok((await long.locator('.tea-body').innerText()).includes('全文末尾标记。'), '手动展开后显示完整正文');
  assert.equal(await long.getByRole('button', { name: '收起：合成长文' }).isVisible(), true, '手动展开后才出现收起按钮');
  if (process.env.TEA_SCREENSHOT_DIR) {
   await long.getByRole('button', { name: '收起：合成长文' }).scrollIntoViewIfNeeded();
   await page.screenshot({ path: path.join(process.env.TEA_SCREENSHOT_DIR, 'fold-expanded-mobile.png') });
  }
 } else await checkFull();
 await button('设置').click(); assert.equal(await toggle.isChecked(), true, '重新打开设置保留开启状态');
 await toggle.setChecked(false);
 await button(mobile ? '返回列表' : '设置').click(); await checkFull();
 if (mobile && process.env.TEA_SCREENSHOT_DIR) {
  await long.getByText('全文末尾标记。', { exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(process.env.TEA_SCREENSHOT_DIR, 'fold-disabled-mobile.png') });
 }
 for (const name of ['我的收藏', '亲笔手稿']) {
  await button(name).click(); await settle(page);
  if (mobile) assert.equal(await panel.locator('.tea-feed-entry').first().locator('.tea-fold').isVisible(), true, name + '保持原有折叠方式');
  else assert.equal(await panel.locator('.tea-fold').count(), 0, name + '电脑端保持原有方式');
 }
 await button('茶会选集').click(); await checkFull();
 await button('设置').click(); assert.equal(await toggle.isChecked(), false, '重新打开设置保留关闭状态');
 await toggle.setChecked(true); await button(mobile ? '返回列表' : '设置').click(); await settle(page);
 if (mobile) {
  await long.getByRole('button', { name: '收起：合成长文' }).click(); await settle(page);
  assert.equal(await long.getByRole('button', { name: '展开全文：合成长文' }).isVisible(), true, '重新启用后仍可收起');
 }
 await page.reload(); await panel.waitFor();
}
async function verifyLibraryTags(page, mobile) {
 const panel = page.locator(':is(#teahouse-panel,.tea-panel-surface[data-active=true])');
 const button = name => panel.getByRole('button', { name, exact: true }).filter({ visible: true });
 const tagsSource = '开头 <char><user>{{char}}{{user}} <story>标签</story>\n\n' + '中间正文。'.repeat(260) + '\n\n结尾 <char><user>{{char}}{{user}} 完毕。';
 await page.evaluate(body => {
  const state = window.fixture;
  state.community.clear();
  state.manuscripts.clear();
  state.community.set('test:story-standalone', { id: 'test:story-standalone', title: '选集独立故事', type: 'standalone', body, publishedAt: '2026-01-10T00:00:00Z' });
  state.community.set('test:story-preset', { id: 'test:story-preset', title: '选集随文故事', type: 'preset', body, publishedAt: '2026-01-11T00:00:00Z' });
  state.manuscripts.set('local:story-local', { id: 'local:story-local', title: '手稿故事', type: 'standalone', body, publishedAt: '2026-01-12T00:00:00Z' });
  state.settings.favorites = { 'test:story-standalone': 1, 'test:story-preset': 2 };
  window.ui.refresh();
 }, tagsSource);
 await settle(page);

 if (mobile) {
  await button('设置').click();
  await panel.getByRole('switch', { name: '折叠茶会选集长文', exact: true }).setChecked(true);
  await button('返回列表').click(); await settle(page);
  const entry = panel.locator('.tea-feed-entry[data-id="test:story-standalone"]');
  assert.ok((await entry.locator('.tea-body').innerText()).includes('<char><user>{{char}}{{user}} <story>标签</story>'), '手机选集预览保留四种占位符');
  await entry.getByRole('button', { name: '展开全文：选集独立故事' }).click();
  await settle(page);
  assert.ok((await entry.locator('.tea-body').innerText()).includes('结尾 <char><user>{{char}}{{user}} 完毕。'), '手机展开全文保留占位符');
 } else {
  await panel.locator('.tea-story', { hasText: '选集独立故事' }).click();
  const reading = panel.locator('.tea-reading .tea-body');
  assert.ok((await reading.innerText()).includes('<char><user>{{char}}{{user}} <story>标签</story>'), '电脑选集独立剧场保留四种占位符');
  assert.ok((await reading.innerText()).includes('结尾 <char><user>{{char}}{{user}} 完毕。'));
  await panel.locator('.tea-story', { hasText: '选集随文故事' }).click();
  assert.ok((await reading.innerText()).includes('<char><user>{{char}}{{user}} <story>标签</story>'), '电脑选集随文剧场保留四种占位符');
 }

 await button('我的收藏').click();
 await settle(page);
 if (!mobile) await panel.locator('.tea-story').first().click();
 const favBody = mobile
  ? panel.locator('.tea-feed-entry[data-id="test:story-standalone"] .tea-body')
  : panel.locator('.tea-reading .tea-body');
 assert.ok((await favBody.innerText()).includes('<char><user>{{char}}{{user}} <story>标签</story>'), '我的收藏保留四种占位符');

 await button('亲笔手稿').click();
 await settle(page);
 if (!mobile) await panel.locator('.tea-story').first().click();
 const localBody = mobile
  ? panel.locator('.tea-feed-entry[data-id="local:story-local"] .tea-body')
  : panel.locator('.tea-reading .tea-body');
 assert.ok((await localBody.innerText()).includes('<char><user>{{char}}{{user}} <story>标签</story>'), '亲笔手稿保留四种占位符');

 if (mobile) {
  await panel.locator('.tea-feed-entry[data-id="local:story-local"]').getByRole('button', { name: '编辑手稿' }).click();
 } else {
  await button('编辑手稿').click();
 }
 await settle(page);
 assert.equal(await panel.locator('textarea').inputValue(), tagsSource, '编辑手稿读取原始占位符与标签');
 await button('保存手稿').click();
 await settle(page);

 if (mobile) {
  await panel.locator('.tea-feed-entry[data-id="local:story-local"]').getByRole('button', { name: '在酒馆中游玩' }).click();
 } else {
  await button('在酒馆中游玩').click();
 }
 assert.equal(await page.locator('#send_textarea').inputValue(), tagsSource, '游玩填入原文完整保留占位符');

 await page.reload();
 await panel.waitFor();
}

async function verifyLayout(page,mobile) {
 const panel=page.locator(':is(#teahouse-panel,.tea-panel-surface[data-active=true])');
 const button=name=>panel.getByRole('button',{name,exact:true}).filter({visible:true});
 async function assertHeight(label) {
  await settle(page);
  const boxes=await page.evaluate(()=>['.teahouse-dialog','.popup-body','.popup-content',':is(#teahouse-panel,.tea-panel-surface[data-active=true])'].map(selector=>{
   const r=document.querySelector(selector).getBoundingClientRect();return {top:r.top,height:r.height};
  }));
  const expected=mobile?page.viewportSize().height:Math.min(832,page.viewportSize().height-64);
  for(const box of boxes){assert.ok(Math.abs(box.height-expected)<1,label+': 填满固定高度');assert.ok(Math.abs(box.top-boxes[0].top)<1,label+': 上边缘固定');}
 }
 for(const safari of [false,true]) {
  await page.evaluate(flag=>document.body.classList.toggle('safari',flag),safari);
  for(const count of [0,1,3,20]) {
   await page.evaluate(n=>{
    const state=window.fixture;state.community.clear();
    for(let i=0;i<n;i++){const id='test:'+i;state.community.set(id,{id,title:'合成测试 '+i,type:'standalone',body:'合成短正文。',publishedAt:new Date(2026,0,30-i).toISOString()});}
    window.ui.refresh();
   },count);
   await assertHeight('Safari='+safari+', '+count+'条');
  }
  if(mobile)await button('搜索剧场').click();
  for(const query of ['合成测试 0','没有匹配的标题','']){await panel.getByRole('searchbox').fill(query);await assertHeight('搜索：'+query);}
  if(mobile)await button('取消搜索').click();
  await button('设置').click();await assertHeight('设置');
  await button(mobile?'返回列表':'设置').click();
  for(const scope of ['我的收藏','亲笔手稿','茶会选集']){await button(scope).click();await assertHeight(scope);}
 }
 const code='  缩进与空行保留\n\n'+('合成测试文字。'.repeat(100))+'\n'+('unbroken'.repeat(100))+'\n**原样符号** <b>原样标签</b> {{user}}\n';
 const fence=String.fromCharCode(96).repeat(3);
 const source=fence+'text\n'+code+fence+'\n\n代码块之后的测试标记。';
 await page.evaluate(body=>{
  const state=window.fixture;state.community.clear();state.community.set('test:code',{id:'test:code',title:'合成代码块',type:'standalone',body});window.ui.refresh();
 },source);
 await settle(page);
 if(mobile)assert.equal(await panel.locator('.tea-fold').count(),0,'默认关闭时长代码块直接完整显示，不出现折叠按钮');
 assert.equal(await panel.locator('.tea-body pre code').filter({visible:true}).textContent(),code,'只改变视觉换行，代码内容原样显示');
 assert.equal(await panel.locator('pre strong, pre b').count(),0,'代码块内不再次解析 Markdown 或 HTML');
 const sizes=await panel.locator('pre').filter({visible:true}).evaluate(n=>({width:n.clientWidth,scrollWidth:n.scrollWidth,height:n.clientHeight,scrollHeight:n.scrollHeight}));
 assert.ok(sizes.scrollWidth<=sizes.width+1,'长行和连续英文不得横向溢出');
 assert.ok(sizes.scrollHeight<=sizes.height+1,'代码块不单独裁切高度');
 const footerTop=await panel.locator(mobile?'.tea-pagination':'.tea-reader-footer').evaluate(n=>n.getBoundingClientRect().top);
 const end=panel.getByText('代码块之后的测试标记。',{exact:true}).filter({visible:true});await end.scrollIntoViewIfNeeded();
 const scroll=panel.locator(mobile?'.tea-list':'.tea-reading');
 const scrollBox=await scroll.boundingBox(),endBox=await end.boundingBox();
 assert.ok(endBox.y>=scrollBox.y&&endBox.y+endBox.height<=scrollBox.y+scrollBox.height+1,'滚动后能够读到代码块后面的正文');
 assert.equal(await panel.locator(mobile?'.tea-pagination':'.tea-reader-footer').evaluate(n=>n.getBoundingClientRect().top),footerTop,'滚动正文时底部操作位置固定');
 await assertHeight('长代码块');
 if(process.env.TEA_SCREENSHOT_DIR)await page.screenshot({path:path.join(process.env.TEA_SCREENSHOT_DIR,mobile?'code-mobile.png':'code-desktop.png')});
 await button('在酒馆中游玩').click();
 assert.equal(await page.locator('#send_textarea').inputValue(),source,'填入酒馆的是原文，视觉换行不能改写原文');
 await page.reload();await panel.waitFor();
}
(async () => {
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try {
  for(const mobile of [false,true]) {
   const page=await browser.newPage({viewport:mobile?{width:390,height:844}:{width:1332,height:896}}),errors=[];
   page.on('pageerror',e=>errors.push(e.message));
   page.on('console',m=>{if(['error','warning'].includes(m.type()))errors.push(m.type()+': '+m.text())});
   await page.route('http://tea.test/**',async route=>{
    const pathname=new URL(route.request().url()).pathname;
    if(pathname==='/')return route.fulfill({contentType:'text/html',body:harness});
    const relative=pathname.slice(1);
    if(!['play-favorite-operations.js','play-session.js','play-message-context.js','play-sent-prompt.js','play-sent-prompt-view.js','play-reading-position.js','play-message-editing.js','play-edit-sheet.js','play-message-ui.js','play-chat-view.js','play-chat-favorites.js','panel.js','appearance.js','theme-styles.js','ui.js','ui-disclosure.js','diagnostics.js','diagnostics-view.js','view-diagnostics.js','play-task-module.js','play-template-context.js','play-variable-context.js','play-preparation.js','play-view.js','play-character-picker.js','play-favorite-composer.js','play-reading-storage.js','play-editor.js','play-favorites-view.js','play-render.js','play-tavern-render.js','play-prose-style.js','play-helper-resources.js','play-runtime.js','play-history.js','play-storage.js','play-storage-worker.js','play-storage-lock.js','play-prompt.js','play-persona-session.js','play-character-context.js','play-preset.js','play-parameters.js','play-request.js','playground.js','play-settings.js','play-processing.js','play-settings-view.js','library.js','sha256.js','yield-to-main.js','markdown.js','vendor/markdown-it.js','style.css','assets/tea-party.svg','assets/fonts/tea-conversation-serif.woff2'].includes(relative))return route.abort();
    await route.fulfill({contentType:relative.endsWith('.css')?'text/css':relative.endsWith('.svg')?'image/svg+xml':relative.endsWith('.woff2')?'font/woff2':'text/javascript',body:await fs.readFile(path.join(root,relative))});
   });
   await page.goto('http://tea.test/');
   const panel=page.locator(':is(#teahouse-panel,.tea-panel-surface[data-active=true])');
   await panel.waitFor(); assert.equal(await page.title(),'茶话会操作回归');
   assert.equal(page.url(),'http://tea.test/');
   await verifyCommunityFolding(page,mobile);
   await verifyLayout(page,mobile);
   const visibleButton=name=>panel.getByRole('button',{name,exact:true}).filter({visible:true});
   if(!mobile){
    await visibleButton('我的收藏').click();await settle(page);
    await visibleButton('亲笔手稿').click();await settle(page);
    await page.setViewportSize({width:1332,height:700});await settle(page);
    await visibleButton('我的收藏').click();await settle(page);
    const list=await panel.locator('.tea-list').evaluate(n=>({height:n.clientHeight,scrollHeight:n.scrollHeight}));
    assert.ok(list.scrollHeight<=list.height+1,'在其他页面缩小窗口后，回到我的收藏重新分页，目录不出现滚动条');
    await page.setViewportSize({width:1332,height:896});await settle(page);
    await visibleButton('茶会选集').click();await settle(page);
   }
   await page.evaluate(isMobile=>{window.fixture.settings[isMobile?'mobileFontSize':'fontSize']=isMobile?15:21;window.ui.refresh();},mobile);
   await visibleButton('设置').click();
   assert.equal(await panel.getByRole('combobox',{name:'正文字号'}).inputValue(),mobile?'16':'22','原先保存的奇数字号显示为相邻偶数');
   await panel.getByRole('combobox',{name:'正文字号'}).selectOption('16');
   const fontTop=()=>panel.getByRole('combobox',{name:'正文字号'}).evaluate(n=>n.getBoundingClientRect().top);
   const beforeUpdateTop=await fontTop();
   assert.equal(await panel.locator('.tea-update-status').innerText(),'');
   await visibleButton('手动更新').click();
   assert.equal(await visibleButton('手动更新').isDisabled(),true);
   assert.equal(await visibleButton('手动更新').getAttribute('aria-busy'),'true');
   assert.equal(await panel.locator('.tea-manual-update svg').evaluate(n=>getComputedStyle(n).animationName),'tea-update-spin');
   assert.equal(await panel.locator('.tea-update-status').innerText(),'正在检查更新…');
   assert.equal(await fontTop(),beforeUpdateTop);
   assert.equal(await page.evaluate(()=>window.updateCalls),1);
   for(const status of ['茶会选集已是最新','更新未完成：'+('模拟很长的错误说明。'.repeat(30)),'']){
    await page.evaluate(text=>{window.fixture.updating=false;window.fixture.status=text;window.ui.refresh()},status);
    assert.equal(await panel.locator('.tea-update-status').innerText(),status);
    assert.equal(await visibleButton('手动更新').isDisabled(),false);
    assert.equal(await fontTop(),beforeUpdateTop,'更新结果出现和消失不能推动下方设置');
    assert.equal(await panel.locator('.tea-status').isVisible(),false,'设置内不重复显示更新浮动提示');
   }
   if(process.env.TEA_SCREENSHOT_DIR)await page.screenshot({path:path.join(process.env.TEA_SCREENSHOT_DIR,mobile?'update-settings-mobile.png':'update-settings-desktop.png')});
   await visibleButton(mobile?'返回列表':'设置').click();
   assert.equal(await visibleButton('更新茶会选集').count(),0,'更新入口只保留在设置中');
   assert.equal(await visibleButton('重新打乱').count(),0,'按时间排序时隐藏重新打乱');
   await visibleButton('我的收藏').click();
   if(mobile) {
    const jump=()=>visibleButton('跳转到某页');
    await jump().click();
    await panel.getByRole('textbox',{name:'跳转页码'}).fill('0');
    await panel.getByRole('button',{name:'确认跳转',exact:true}).click();
    assert.equal(await panel.locator('.tea-page-error').innerText(),'请输入 1～4');
    assert.equal(await panel.locator('.tea-page-current').innerText(),'01');
    await panel.getByRole('textbox',{name:'跳转页码'}).fill('3');
    await panel.getByRole('button',{name:'确认跳转',exact:true}).click();
    assert.equal(await panel.locator('.tea-page-current').innerText(),'03');
    assert.equal(await panel.locator('.tea-feed-entry').first().getAttribute('data-id'),'local:00000000000000000000000000000010');
    assert.equal(await panel.locator('.tea-list').evaluate(n=>n.scrollTop),0);
    assert.equal(await panel.locator('.tea-page-popover').isVisible(),false);
    await jump().click();
    await page.keyboard.press('Escape');
    assert.equal(await panel.isVisible(),true,'关闭跳页框不会关闭整个面板');
    assert.equal(await panel.locator('.tea-page-popover').isVisible(),false);
    assert.equal(await panel.getByRole('searchbox').count(),0,'手机搜索默认收起');
    const listTop=await panel.locator('.tea-list').evaluate(n=>n.getBoundingClientRect().top);
    await visibleButton('搜索剧场').click();
    assert.equal(await panel.locator('.tea-list').evaluate(n=>n.getBoundingClientRect().top),listTop,'展开搜索不推移正文');
    await panel.getByRole('searchbox').fill('查找手稿 19');
    await panel.getByRole('searchbox').press('Enter');
    assert.equal(await panel.getByRole('searchbox').isVisible(),true,'收起键盘仍保留搜索条件');
    await visibleButton('清空搜索').click();
    assert.equal(await panel.getByRole('searchbox').inputValue(),'');
    await visibleButton('取消搜索').click();
    assert.equal(await panel.getByRole('searchbox').count(),0);
    assert.equal(await panel.locator('.tea-page-total').innerText(),'04','取消恢复全部结果');
    await visibleButton('搜索剧场').click();
    await panel.getByRole('searchbox').fill('查找手稿 19');
    assert.equal(await panel.locator('.tea-page-current').innerText(),'01');
    assert.equal(await panel.locator('.tea-page-total').innerText(),'01');
    assert.equal(await jump().isVisible(),true,'只有一页也保留页码');
    assert.equal(await visibleButton('下一页').isDisabled(),true);
    await panel.getByRole('searchbox').fill('');
    await visibleButton('设置').click();
    assert.equal(await panel.getByRole('combobox',{name:'正文字号'}).inputValue(),'16');
    await panel.getByRole('combobox',{name:'正文字号'}).selectOption('18');
    assert.equal(await page.evaluate(()=>window.fixture.settings.mobileFontSize),18);
    assert.equal(await page.evaluate(()=>window.fixture.settings.fontSize),undefined,'手机字号不修改电脑字号');
    await panel.getByRole('combobox',{name:'正文字号'}).selectOption('16');
    await visibleButton(mobile?'返回列表':'设置').click();
   } else {
    const jump=panel.getByRole('button',{name:'跳转到某页',exact:true});
    assert.equal(await jump.locator('svg').isVisible(),true,'电脑目录页码显示下箭头');
    await jump.click();
    await panel.getByRole('textbox',{name:'跳转页码',exact:true}).fill('2');
    await panel.getByRole('button',{name:'确认跳转',exact:true}).click();
    assert.equal(await panel.locator('.tea-page-current').innerText(),'02');
    await jump.click();
    await panel.getByRole('textbox',{name:'跳转页码',exact:true}).fill('1');
    await panel.getByRole('button',{name:'确认跳转',exact:true}).click();
    assert.equal(await panel.locator('.tea-page-current').innerText(),'01');
    await jump.click();await page.keyboard.press('Escape');
    assert.equal(await panel.isVisible(),true,'关闭跳页框不会关闭面板');
   }
   // Keep the original input connected while the IME owns its composition session.
   await panel.getByRole('searchbox').focus();
   await page.evaluate(()=>{
    const input=document.querySelector(':is(#teahouse-panel,.tea-panel-surface[data-active=true]) input[type=search]');window.composingInput=input;
    input.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
    input.value='chazhao';input.dispatchEvent(new InputEvent('input',{bubbles:true,isComposing:true,data:'chazhao'}));
    window.ui.refresh();
   });
   assert.equal(await page.evaluate(()=>window.composingInput===document.querySelector(':is(#teahouse-panel,.tea-panel-surface[data-active=true]) input[type=search]')&&window.composingInput.isConnected),true);
   assert.equal(await panel.getByRole('searchbox').inputValue(),'chazhao');
   assert.equal(await panel.locator('.tea-empty').count(),0,'拼音阶段不执行搜索');
   await page.evaluate(()=>{
    const input=window.composingInput;input.value='查找手稿 1';input.setSelectionRange(6,6);
    input.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'查找手稿 1'}));
    document.querySelector(':is(#teahouse-panel,.tea-panel-surface[data-active=true]) input[type=search]').dispatchEvent(new InputEvent('input',{bubbles:true,isComposing:false}));
   });
   assert.equal(await panel.getByRole('searchbox').inputValue(),'查找手稿 1');
   assert.ok((await panel.locator('.tea-list').innerText()).includes('查找手稿 1'));
   // Cancel a second composition, then edit in the middle without moving the caret.
   await page.evaluate(()=>{
    const input=document.querySelector(':is(#teahouse-panel,.tea-panel-surface[data-active=true]) input[type=search]');input.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
    input.value='查找手稿 1p';input.dispatchEvent(new InputEvent('input',{bubbles:true,isComposing:true}));
    input.value='查找手稿 1';input.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:''}));
    const next=document.querySelector(':is(#teahouse-panel,.tea-panel-surface[data-active=true]) input[type=search]');next.value='查找X手稿 1';next.setSelectionRange(3,3);next.dispatchEvent(new InputEvent('input',{bubbles:true}));
   });
   assert.equal(await panel.getByRole('searchbox').evaluate(n=>n.selectionStart),3);
   assert.equal(await panel.getByRole('searchbox').inputValue(),'查找X手稿 1');
   await panel.getByRole('searchbox').fill('查找');
   await visibleButton('下一页').click();
   const pageBefore=await panel.locator('.tea-page-display').innerText();
   if(mobile) await panel.locator('.tea-list').evaluate(node=>node.scrollTop=200);
   else await panel.locator('.tea-story').nth(1).click();
   const selected=mobile?panel.locator('.tea-feed-entry').first():panel.locator('.tea-reading');
   const title=await selected.locator('.tea-article-title').innerText();
   const edit=mobile?selected.getByRole('button',{name:'编辑手稿'}):visibleButton('编辑手稿');
   await page.evaluate(()=>document.addEventListener('click',event=>{
    if(event.target.closest('[aria-label="编辑手稿"]'))window.beforeEditScroll=document.querySelector('.tea-list').scrollTop;
   },true));
   await edit.click();
   await panel.locator('textarea').fill('保存后的正文');
   await visibleButton('保存手稿').click();
   await panel.locator('.tea-article-title').filter({hasText:title}).first().waitFor();
   assert.equal(await panel.getByRole('searchbox').inputValue(),'查找');
   assert.equal(await visibleButton('我的收藏').getAttribute('aria-pressed'),'true');
   assert.equal(await panel.locator('.tea-page-display').innerText(),pageBefore);
   if(!mobile)assert.equal(await panel.locator('.tea-reading .tea-article-title').innerText(),title);
   else assert.ok(await page.evaluate(()=>Math.abs(document.querySelector('.tea-list').scrollTop-window.beforeEditScroll)<2),'手机返回原滚动位置');
   await page.evaluate(()=>window.ui.refresh());
   assert.equal(await panel.locator('.tea-status').innerText(),'手稿已保存','后台刷新不能抹掉手稿保存反馈');
   await panel.locator('.tea-status').waitFor({state:'visible'});
   await panel.locator('.tea-status').waitFor({state:'hidden',timeout:7000});
   // A failed save must leave the draft available for retry.
   await (mobile?panel.locator('.tea-feed-entry').first().getByRole('button',{name:'编辑手稿'}):visibleButton('编辑手稿')).click();
   await panel.locator('textarea').fill('失败时保留的草稿');
   await page.evaluate(()=>window.failSave=true);
   await visibleButton('保存手稿').click();
   assert.equal(await panel.locator('textarea').inputValue(),'失败时保留的草稿');
   await visibleButton('关闭编辑，返回列表').click();
   assert.equal(await panel.locator('textarea').inputValue(),'失败时保留的草稿','取消放弃不能丢失修改');
   await page.evaluate(()=>window.failSave=false);
   await visibleButton('保存手稿').click();
   // Changing a title so it no longer matches must preserve the user's search.
   await (mobile?panel.locator('.tea-feed-entry').first().getByRole('button',{name:'编辑手稿'}):visibleButton('编辑手稿')).click();
   await panel.locator('input[name=title]').fill('改名后不匹配');
   await visibleButton('保存手稿').click();
   assert.equal(await panel.getByRole('searchbox').inputValue(),'查找');
   assert.equal(await visibleButton('我的收藏').getAttribute('aria-pressed'),'true');
   assert.equal(await panel.locator('.tea-article-title').filter({hasText:'改名后不匹配'}).count(),0);
   assert.equal(await visibleButton('新建手稿').count(),0,'我的收藏不提供新建手稿入口');
   await visibleButton('亲笔手稿').click();
   if(mobile)await visibleButton('搜索剧场').click();
   await panel.getByRole('searchbox').fill('查找');
   const beforeNewPage=await panel.locator('.tea-page-display').innerText();
   await visibleButton('新建手稿').click();
   await panel.locator('input[name=title]').fill('新建的手稿');
   await panel.locator('textarea').fill('新建正文');
   await visibleButton('保存手稿').click();
   assert.equal(await panel.getByRole('searchbox').inputValue(),'查找');
   assert.equal(await visibleButton('亲笔手稿').getAttribute('aria-pressed'),'true');
   assert.equal(await panel.locator('.tea-page-display').innerText(),beforeNewPage);
   assert.equal(await panel.locator('.tea-status').innerText(),'手稿已保存到亲笔手稿');
   assert.deepEqual(errors,[]);
   if(process.env.TEA_SCREENSHOT_DIR)await page.screenshot({path:path.join(process.env.TEA_SCREENSHOT_DIR,mobile?'flow-mobile.png':'flow-desktop.png')});
   console.log(JSON.stringify({viewport:mobile?'390x844':'1332x896',checks:'面板固定高度及Safari兼容；代码块换行、完整阅读和原文填入；保存保留收藏/搜索/分页；保存失败保留草稿；取消放弃；筛选外移除；提示自动消失',errors}));
   await page.close();
  }
 } finally {await browser.close()}
})().catch(error=>{console.error(error);process.exitCode=1});
