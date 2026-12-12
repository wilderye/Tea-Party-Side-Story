import { registerTheatreGeneration } from './generation.js';
import { createLibraryRequest } from './download-access.js';
import { validateManifest, readPack, collectPacks, readManuscripts, pruneCommunityFavorites } from './library.js';
import { createTheatrePanel, element, textButton } from './panel.js';
import { syncQrEntry, removeQrEntry } from './qr-entry.js';
import { createPlayRuntime } from './play-runtime.js';
import { createPlayPromptFavorites } from './play-prompt-favorites.js';
import { createDiagnostics, observePluginErrors } from './diagnostics.js';
import { initializeTavernRenderer, setTavernRenderer } from './play-tavern-render.js';
import { initializeHelperResources } from './play-helper-resources.js';
import { initializePlayRendering } from './play-render.js';
import { detectHost, resolveHostAdapter } from './play-host-resolver.js';
import { createPluginUpdater } from './plugin-update.js';

const diagnostics = createDiagnostics();
observePluginErrors(diagnostics);
diagnostics.info('插件开始初始化');
const ctx = () => SillyTavern.getContext();
const settings = ctx().extensionSettings.teahouse ??= { favorites: {}, pageSize: 5, lastId: null, libraryUrl: '' };
settings.favorites ??= {};
settings.enabled ??= true;
settings.compact ??= true;
settings.showGore = settings.showGore === true;
settings.viewDiagnostics = settings.viewDiagnostics === true;
settings.qrEnabled ??= false;
settings.edgeEnabled ??= false;
if (!['left', 'right'].includes(settings.edgeSide)) settings.edgeSide = 'left';
if (!(typeof settings.edgeOpacity === 'number' && settings.edgeOpacity >= 0.1 && settings.edgeOpacity <= 1)) settings.edgeOpacity = null;
if (!settings.edgeOpacityMigrated) {
    if ([0.5, 0.8].includes(settings.edgeOpacity)) settings.edgeOpacity = null;
    settings.edgeOpacityMigrated = true;
}
const defaultEdgeOpacity = 1;
settings.lastFavoriteId ??= null;
if (!['time', 'random'].includes(settings.sortMode)) settings.sortMode = 'time';
const saveSettings = () => ctx().saveSettingsDebounced();
const host = detectHost();
const hostAdapter = host.kind === 'tauritavern'
    ? await resolveHostAdapter({ ctx, settings, diagnostics, host })
    : null;
const state = {
    settings, community: new Map(), manuscripts: new Map(), personalError: '', saving: false,
    updating: false, status: '', statusKind: '',
    get entries() { return new Map([...this.community, ...this.manuscripts]); },
};
let manifest = null, ui, updateController, settingsSection, qrTask = Promise.resolve();
let uninstalling = false;
let appReady = false;
const packName = pack => `teahouse-${pack.sha256}.json`;
const personalFile = 'teahouse-manuscripts.json';
let statusTimer;
const pluginUpdater = createPluginUpdater({ ctx, pluginUrl: import.meta.url, onError(error, phase) {
    diagnostics.error(phase === 'updating' ? '更新插件' : '检查插件更新', error);
    if (phase === 'updating') globalThis.toastr?.error(`茶话会小剧场更新失败：${error.status ? `HTTP ${error.status}` : error.code ?? error.name}`,
        undefined, { escapeHtml: true });
} });
pluginUpdater.subscribe(() => refreshSettings());
export async function updatePlugin() {
    if (uninstalling || !['available', 'update-failed'].includes(pluginUpdater.getState().phase)) return;
    await pluginUpdater.update();
    if (pluginUpdater.getState().phase === 'updated') onUpdate();
}
function notify(message, kind = '', duration = kind === 'update' ? 5000 : 0) {
    clearTimeout(statusTimer);
    state.status = message; state.statusKind = kind; refreshSettings(); ui?.refreshStatus();
    if (message && duration > 0) {
        statusTimer = setTimeout(() => notify(''), duration);
        statusTimer?.unref?.();
    }
}
export function setLibraryUrl(value) {
    const next = value.trim();
    if (next === settings.libraryUrl) return;
    settings.libraryUrl = next;
    updateController?.abort();
    saveSettings();
    if (state.statusKind === 'update') notify('');
}
function libraryBase(value) {
    if (!value?.trim()) throw new Error('请先在酒馆扩展设置中填写剧场库地址');
    let base;
    try { base = new URL(value.trim()); }
    catch { throw new Error('剧场库地址格式不正确，请填写完整的 HTTPS 地址'); }
    if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
        throw new Error('请填写不含账号、密码、查询参数或片段的 HTTPS 剧场库地址');
    }
    if (!base.pathname.endsWith('/')) base.pathname += '/';
    return base;
}
async function request(url, options = {}) {
    const controller = new AbortController();
    const abort = reason => controller.abort(reason);
    const timer = setTimeout(() => abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), 60_000);
    const onAbort = () => abort(options.signal.reason);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    try {
        const response = await fetch(url, { ...options, signal: controller.signal });
        if (!response.ok) throw new Error(`请求失败 HTTP ${response.status}`);
        // Consume the body under the same timeout and cancellation as its headers.
        const bytes = await response.arrayBuffer();
        return new Response(bytes, { status: response.status, headers: response.headers });
    } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
    }
}
async function upload(name, value) {
    if (hostAdapter?.files) {
        await hostAdapter.files.writeFile(name, value);
        return;
    }
    const bytes = new TextEncoder().encode(value);
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    await request('/api/files/upload', { method: 'POST', headers: ctx().getRequestHeaders(), body: JSON.stringify({ name, data: btoa(binary) }) });
}
async function uploadValidatedJson(name, value, validate) {
    if (hostAdapter?.files?.writeValidatedJson) {
        await hostAdapter.files.writeValidatedJson(name, value, validate);
        return;
    }
    await upload(name, JSON.stringify(value));
}
async function loadCommunity() {
    try {
        let current;
        if (hostAdapter?.files?.readJsonWithBackup) {
            current = await hostAdapter.files.readJsonWithBackup('teahouse-index.json', validateManifest);
            if (!current) return;
        } else {
            const response = await fetch('/user/files/teahouse-index.json', { cache: 'no-store', signal: AbortSignal.timeout(60_000) });
            if (response.status === 404) return;
            if (!response.ok) throw new Error(`读取茶会选集失败 HTTP ${response.status}`);
            current = validateManifest(await response.json());
        }
        const packs = [];
        for (const pack of current.packs) {
            const text = await (await request(`/user/files/${packName(pack)}`, { cache: 'no-store' })).text();
            packs.push(await readPack(text, pack));
        }
        state.community = collectPacks(packs); manifest = current;
        diagnostics.info('茶会选集读取完成', { count: state.community.size });
    } catch (error) { diagnostics.error('读取茶会选集', error); notify(error.message); }
}
async function loadManuscripts() {
    try {
        if (hostAdapter?.files?.readJsonWithBackup) {
            const loadedManuscripts = await hostAdapter.files.readJsonWithBackup(personalFile, readManuscripts);
            if (!loadedManuscripts) return;
            state.manuscripts = loadedManuscripts;
        } else {
            const response = await fetch(`/user/files/${personalFile}`, { cache: 'no-store', signal: AbortSignal.timeout(60_000) });
            if (response.status === 404) return;
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            state.manuscripts = readManuscripts(await response.json());
        }
        diagnostics.info('亲笔手稿读取完成', { count: state.manuscripts.size });
    } catch (error) {
        diagnostics.error('读取亲笔手稿', error);
        state.personalError = `亲笔手稿读取失败：${error.message}。为保护原文件，暂不能保存或删除手稿，请刷新后重试。`;
    }
}
const loaded = Promise.all([loadCommunity(), loadManuscripts()]);

// Lazy history reads keep a missing/corrupt play file from blocking the library.
// The conversation view reads this service when the user opens it.
export const playground = createPlayRuntime(ctx, settings, hostAdapter?.history, {
    ...(hostAdapter ? { prepareRequest: hostAdapter.prepareRequest, loadRegex: hostAdapter.loadRegex } : {}),
    diagnostics, onError: message => notify(message),
    onSaveError: message => globalThis.toastr.error(message, undefined, { escapeHtml: true }),
});

export async function updateLibrary() {
    if (!settings.enabled || state.updating) return;
    state.updating = true;
    refreshSettings(); ui?.refreshStatus();
    const controller = updateController = new AbortController();
    diagnostics.info('开始更新茶会选集');
    try {
        await loaded;
        if (controller.signal.aborted) return;
        const base = libraryBase(settings.libraryUrl);
        notify('正在检查更新…', 'update', 0);
        const download = await createLibraryRequest(base, (url, options) => request(url, { ...options, signal: controller.signal }));
        const next = validateManifest(await (await download('manifest.json')).json());
        if (manifest && JSON.stringify(next) === JSON.stringify(manifest)) {
            diagnostics.info('茶会选集已是最新'); notify('茶会选集已是最新', 'update'); return;
        }
        const oldPaths = new Set(manifest?.packs.map(x => x.path) ?? []);
        const packs = [], downloaded = [];
        for (const [index, pack] of next.packs.entries()) {
            if (controller.signal.aborted) return;
            notify(`正在更新 ${index + 1} / ${next.packs.length}`, 'update', 0);
            let text, items, downloadedPack = false;
            if (oldPaths.has(pack.path)) {
                try {
                    text = await (await request(`/user/files/${packName(pack)}`, { signal: controller.signal })).text();
                    items = await readPack(text, pack);
                } catch (error) {
                    if (controller.signal.aborted) throw error;
                    diagnostics.warn('读取已下载的茶会选集，改为重新下载', error);
                }
            }
            if (!items) {
                text = await (await download(new URL(pack.path, base))).text();
                items = await readPack(text, pack); downloadedPack = true;
            }
            packs.push(items);
            if (downloadedPack) downloaded.push({ pack, text });
        }
        const nextEntries = collectPacks(packs);
        for (const { pack, text } of downloaded) {
            if (controller.signal.aborted) return;
            await upload(packName(pack), text);
        }
        if (controller.signal.aborted) return;
        // Commit the index last. A failed write leaves the entire old library usable.
        await uploadValidatedJson('teahouse-index.json', next, validateManifest);
        state.community = nextEntries; manifest = next;
        pruneCommunityFavorites(settings.favorites, state.community);
        saveSettings();
        ui?.refresh();
        diagnostics.info('茶会选集更新完成', { count: state.community.size });
        notify(`茶会选集更新完成，共 ${state.community.size} 条`, 'update');
    } catch (error) {
        if (!controller.signal.aborted) {
            diagnostics.error('更新茶会选集', error);
            notify(`更新未完成：${error.message}。${manifest ? '原有剧场保持可用。' : '请检查地址和网络后重试。'}`, 'update');
        }
    } finally {
        if (controller.signal.aborted) diagnostics.info('茶会选集更新已取消');
        state.updating = false; updateController = null; refreshSettings(); ui?.refreshStatus();
    }
}

async function writeManuscripts(next) {
    await uploadValidatedJson(personalFile, { format: 1, entries: [...next.values()] }, readManuscripts);
    state.manuscripts = next;
}
export async function saveManuscript(draft) {
    await loaded;
    if (!settings.enabled) throw new Error('插件已停用');
    if (state.personalError) throw new Error(state.personalError);
    if (state.saving) throw new Error('手稿正在保存，请稍后再试');
    const previous = draft.id ? state.manuscripts.get(draft.id) : null;
    if (draft.id && !previous) throw new Error('这份手稿已不存在，请返回列表');
    const item = { id: previous?.id ?? `local:${ctx().uuidv4()}`, title: draft.title.trim(), type: draft.type,
        body: draft.body, publishedAt: previous?.publishedAt ?? new Date().toISOString() };
    const next = readManuscripts({ format: 1, entries: [...state.manuscripts.values()].filter(x => x.id !== item.id).concat(item) });
    state.saving = true;
    try { await writeManuscripts(next); return item; }
    finally { state.saving = false; }
}
export async function deleteManuscript(id) {
    await loaded;
    if (!settings.enabled) throw new Error('插件已停用');
    if (state.personalError) throw new Error(state.personalError);
    if (state.saving) throw new Error('手稿正在保存，请稍后再试');
    if (!state.manuscripts.has(id)) return;
    const next = new Map(state.manuscripts); next.delete(id);
    state.saving = true;
    try {
        await writeManuscripts(next);
        delete settings.favorites[id]; saveSettings();
    } finally { state.saving = false; }
}
function toggleFavorite(id) {
    if (!settings.enabled) return;
    if (Object.hasOwn(settings.favorites, id)) delete settings.favorites[id];
    else settings.favorites[id] = Date.now();
    saveSettings();
}
export const promptFavorites = createPlayPromptFavorites(state, { loaded, saveManuscript, toggleFavorite });

const events = ctx().eventTypes;
const generation = await registerTheatreGeneration(ctx, state, loaded, saveSettings);

export function setEnabled(value) {
    settings.enabled = value;
    diagnostics.info(value ? '插件已启用' : '插件已停用');
    if (!value) { updateController?.abort(); generation.reset(); playground.stopAll(); notify('插件已停用'); }
    else notify('');
    saveSettings(); syncEntrances(); refreshSettings(); ui?.refresh();
}
function setEntrance(key, value) {
    settings[key] = value; saveSettings(); syncEntrances(); refreshSettings();
}
function syncEntrances() {
    if (uninstalling) return;
    document.querySelector('#teahouse-edge')?.remove();
    if (settings.enabled && settings.edgeEnabled) {
        const edge = textButton('', () => ui.open()); edge.id = 'teahouse-edge'; edge.title = '茶话会小剧场';
        edge.setAttribute('aria-label', '打开茶话会小剧场');
        edge.dataset.side = settings.edgeSide; edge.style.setProperty('--tea-edge-opacity', String(settings.edgeOpacity ?? defaultEdgeOpacity));
        edge.innerHTML = `<svg viewBox="0 0 10 16" aria-hidden="true"><path d="${settings.edgeSide === 'right' ? 'M7 2 1 8l6 6' : 'M3 2l6 6-6 6'}"/></svg>`;
        document.body.append(edge);
    }
    qrTask = qrTask.catch(() => {}).then(() => {
        if (!uninstalling) return syncQrEntry(globalThis.quickReplyApi, settings.enabled && settings.qrEnabled);
    })
        .catch(error => { diagnostics.error('更新快捷入口', error); notify(error.message); });
}
// Tavern calls this after successfully updating the plugin files.
export function onUpdate() {
    location.reload();
}

export async function onUninstall() {
    uninstalling = true;
    document.querySelector('#teahouse-edge')?.remove();
    try { await hostAdapter?.dispose?.(); } catch (error) { diagnostics.warn('卸载时释放宿主适配层', error); }
    try {
        await qrTask;
        await removeQrEntry(globalThis.quickReplyApi);
    } catch (error) {
        diagnostics.error('卸载时清理快捷入口', error);
        globalThis.toastr?.warning('快捷回复入口未能清理，请在快速回复设置中手动删除“茶话会小剧场 · 插件入口”中的插件按钮。',
            '卸载清理未完成', { escapeHtml: true, timeOut: 0, extendedTimeOut: 0, closeButton: true });
        throw error;
    }
}
if (hostAdapter) setTavernRenderer(hostAdapter.renderer ?? null);
else await initializeTavernRenderer(diagnostics);
initializeHelperResources(diagnostics);
initializePlayRendering(diagnostics);
ui = createTheatrePanel(ctx, state, {
    loaded, updateLibrary, saveManuscript, deleteManuscript, toggleFavorite, saveSettings, playground, promptFavorites, diagnostics,
    ...(hostAdapter?.fetchModels ? { fetchModels: hostAdapter.fetchModels } : {}),
});
ctx().SlashCommandParser.addCommandObject(ctx().SlashCommand.fromProps({
    name: 'teahouse', helpString: '打开茶话会小剧场', callback: () => {
        // open() resolves when the panel closes; do not keep the command running that long.
        if (settings.enabled) void ui.open().catch(error => {
            diagnostics.error('打开剧场面板', error);
            globalThis.toastr?.error(error?.message ?? String(error), '打开剧场失败', { escapeHtml: true });
        });
        return '';
    },
}));
if (events.APP_READY) ctx().eventSource.on(events.APP_READY, () => {
    appReady = true;
    syncEntrances();
    refreshSettings();
});
document.addEventListener?.('change', event => {
    if (event.target?.id === 'qr--isEnabled') queueMicrotask(refreshSettings);
});

function isHostQuickReplyEnabled() {
    if (ctx().extensionSettings?.disabledExtensions?.includes('quick-reply')) return false;
    if (globalThis.quickReplyApi && typeof globalThis.quickReplyApi.settings?.isEnabled === 'boolean') return globalThis.quickReplyApi.settings.isEnabled;
    const qrV2 = ctx().extensionSettings?.quickReplyV2;
    if (qrV2 && typeof qrV2.isEnabled === 'boolean') return qrV2.isEnabled;
    const qrLegacy = ctx().extensionSettings?.quickReply;
    if (qrLegacy && typeof qrLegacy.quickReplyEnabled === 'boolean') return qrLegacy.quickReplyEnabled;
    const toggle = document.querySelector('#qr--isEnabled');
    if (toggle && 'checked' in toggle) return Boolean(toggle.checked);
    return !appReady;
}

function refreshSettings() {
    if (!settingsSection) return;
    const pluginPhase = pluginUpdater.getState().phase;
    const hasPluginUpdate = ['available', 'updating', 'update-failed', 'updated'].includes(pluginPhase);
    settingsSection.headerNew.hidden = !hasPluginUpdate;
    settingsSection.pluginUpdate.hidden = !hasPluginUpdate;
    settingsSection.pluginUpdate.disabled = ['updating', 'updated'].includes(pluginPhase);
    settingsSection.pluginUpdate.textContent = pluginPhase === 'updated' ? '成功' : '更新';
    for (const [name, input] of Object.entries(settingsSection.controls)) {
        input.checked = settings[name]; input.disabled = name !== 'enabled' && !settings.enabled;
    }
    settingsSection.qrWarning.hidden = !(settings.enabled && settings.qrEnabled && !isHostQuickReplyEnabled());
    settingsSection.edgeSub.hidden = !settings.edgeEnabled;
    settingsSection.edgeOpacityInput.value = String(Math.round((settings.edgeOpacity ?? defaultEdgeOpacity) * 100));
    settingsSection.edgeOpacityValue.textContent = `${settingsSection.edgeOpacityInput.value}%`;
    settingsSection.edgeOpacityInput.disabled = !settings.enabled || !settings.edgeEnabled;
    for (const input of settingsSection.edgeSideInputs) {
        input.checked = settings.edgeSide === input.value;
        input.disabled = !settings.enabled || !settings.edgeEnabled;
    }
    settingsSection.open.disabled = !settings.enabled;
    settingsSection.update.disabled = !settings.enabled || state.updating;
    settingsSection.status.textContent = state.statusKind === 'update' ? state.status : '';
    settingsSection.status.hidden = !settingsSection.status.textContent;
}
const settingsHost = document.querySelector('#extensions_settings2') ?? document.querySelector('#extensions_settings');
if (settingsHost) {
    const section = element('div', undefined, 'teahouse-settings');
    const drawer = element('div', undefined, 'inline-drawer');
    const header = element('div', undefined, 'inline-drawer-toggle inline-drawer-header');
    const title = element('b', '茶话会小剧场');
    const headerNew = element('span', 'New', 'teahouse-update-new'); headerNew.hidden = true; title.append(headerNew);
    header.append(title, element('div', undefined, 'inline-drawer-icon fa-solid fa-circle-chevron-down down'));
    header.addEventListener('click', () => refreshSettings());
    const content = element('div', undefined, 'inline-drawer-content');
    const controls = element('div', undefined, 'teahouse-settings-controls');
    content.append(controls); drawer.append(header, content); section.append(drawer);
    settingsSection = { controls: {}, headerNew };
    const head = element('div', undefined, 'teahouse-settings-head');
    const pluginRow = element('div', undefined, 'teahouse-plugin-update');
    const pluginActions = element('div', undefined, 'teahouse-plugin-update-actions');
    settingsSection.pluginVersion = element('span');
    settingsSection.pluginUpdate = textButton('更新', updatePlugin); settingsSection.pluginUpdate.classList.add('menu_button');
    settingsSection.pluginUpdate.hidden = true;
    pluginActions.append(settingsSection.pluginUpdate);
    pluginRow.append(settingsSection.pluginVersion, pluginActions); head.append(pluginRow);
    void request(new URL('manifest.json', import.meta.url), { cache: 'no-store' }).then(response => response.json()).then(value => {
        settingsSection.pluginVersion.textContent = `版本：${value.version}`;
    }).catch(error => diagnostics.error('读取插件版本', error));
    const enableRow = element('div', undefined, 'teahouse-enable-row');
    const entrances = element('div', undefined, 'teahouse-settings-section teahouse-entrances-section');
    const qrRow = element('div', undefined, 'teahouse-qr-row');
    const edgeSection = element('div', undefined, 'teahouse-edge-section');
    for (const [name, label] of [['enabled','启用插件'], ['qrEnabled','快捷回复入口'], ['edgeEnabled','侧边入口']]) {
        const row = element('label', undefined, 'checkbox_label'); const input = element('input'); input.type = 'checkbox';
        input.addEventListener('change', () => name === 'enabled' ? setEnabled(input.checked) : setEntrance(name, input.checked));
        row.append(input, element('span', label));
        (name === 'enabled' ? enableRow : name === 'qrEnabled' ? qrRow : edgeSection).append(row); settingsSection.controls[name] = input;
    }
    head.append(enableRow);
    const actions = element('div', undefined, 'teahouse-actions');
    settingsSection.open = textButton('打开剧场', () => ui.open()); settingsSection.open.id = 'teahouse-open';
    settingsSection.open.classList.add('menu_button', 'teahouse-primary-action');
    settingsSection.update = textButton('更新茶会选集', updateLibrary);
    settingsSection.update.classList.add('menu_button', 'teahouse-secondary-action');
    actions.append(settingsSection.open, settingsSection.update); head.append(actions);
    settingsSection.status = element('small', undefined, 'teahouse-settings-status');
    settingsSection.status.setAttribute('role', 'status'); settingsSection.status.hidden = true; head.append(settingsSection.status);
    controls.append(head);
    settingsSection.qrWarning = element('small', '未开启快速回复的“启用快速回复”，入口按钮暂不会显示', 'teahouse-qr-warning');
    settingsSection.qrWarning.setAttribute('role', 'status'); settingsSection.qrWarning.hidden = true; qrRow.append(settingsSection.qrWarning);
    settingsSection.edgeSub = element('div', undefined, 'teahouse-edge-sub');
    const edgeRow = element('div', undefined, 'teahouse-edge-row');
    settingsSection.edgeSides = element('div', undefined, 'teahouse-edge-sides');
    settingsSection.edgeSides.setAttribute('role', 'group');
    settingsSection.edgeSides.setAttribute('aria-label', '侧边入口位置');
    settingsSection.edgeSideInputs = [];
    for (const [value, label] of [['left', '左侧'], ['right', '右侧']]) {
        const row = element('label', undefined, 'teahouse-edge-side'), input = element('input');
        input.type = 'radio'; input.name = 'teahouse-edge-side'; input.value = value;
        input.addEventListener('change', () => { if (input.checked) setEntrance('edgeSide', value); });
        row.append(input, element('span', label)); settingsSection.edgeSides.append(row);
        settingsSection.edgeSideInputs.push(input);
    }
    edgeRow.append(element('span', '入口位置'), settingsSection.edgeSides); settingsSection.edgeSub.append(edgeRow);
    const opacityRow = element('div', undefined, 'teahouse-edge-opacity-row');
    const opacityInput = element('input');
    opacityInput.type = 'range'; opacityInput.min = '10'; opacityInput.max = '100'; opacityInput.step = '5';
    opacityInput.value = String(Math.round((settings.edgeOpacity ?? defaultEdgeOpacity) * 100));
    const opacityValue = element('span', `${opacityInput.value}%`);
    opacityInput.addEventListener('input', () => {
        opacityValue.textContent = `${opacityInput.value}%`;
        const val = Number(opacityInput.value) / 100;
        settings.edgeOpacity = val; saveSettings();
        const edge = document.querySelector('#teahouse-edge');
        if (edge) edge.style.setProperty('--tea-edge-opacity', String(val));
    });
    const opacityLabel = element('span', '不透明度'); opacityLabel.id = 'teahouse-edge-opacity-label';
    opacityInput.setAttribute('aria-labelledby', opacityLabel.id);
    opacityRow.append(opacityLabel, opacityInput, opacityValue);
    settingsSection.edgeSub.append(opacityRow);
    settingsSection.edgeOpacityInput = opacityInput;
    settingsSection.edgeOpacityValue = opacityValue;
    edgeSection.append(settingsSection.edgeSub); entrances.append(qrRow, edgeSection); controls.append(entrances);
    const librarySection = element('div', undefined, 'teahouse-settings-section teahouse-library-section');
    const label = element('label', undefined, 'teahouse-library-field'); const address = element('input');
    address.type = 'password'; address.autocomplete = 'off'; address.className = 'text_pole'; address.placeholder = '填写地址后请更新茶会选集'; address.value = settings.libraryUrl;
    address.addEventListener('input', () => setLibraryUrl(address.value));
    address.addEventListener('change', () => { address.value = settings.libraryUrl; });
    label.append(element('span', '剧场库地址'), address); librarySection.append(label); controls.append(librarySection); settingsHost.append(section); refreshSettings();
    if (!settings.libraryUrl) {
        try {
            const config = await (await request(new URL('config.json', import.meta.url))).json();
            if (config.libraryUrl) { settings.libraryUrl = config.libraryUrl; address.value = config.libraryUrl; saveSettings(); }
        } catch (error) { diagnostics.error('读取插件配置', error); notify('读取插件配置失败，请在扩展设置中填写剧场库地址。'); }
    }
}
await loaded;
syncEntrances();
diagnostics.info('插件初始化完成');
void pluginUpdater.check({ background: true });
if (settings.enabled && settings.libraryUrl) void updateLibrary();
