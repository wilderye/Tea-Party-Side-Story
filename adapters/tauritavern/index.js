import { createTtContracts } from './tt-contracts.js';
import { createTtStorage } from './tt-storage.js';
import { setupTtLifecycle } from './tt-lifecycle.js';
import { createTtRenderer } from './tt-renderer.js';
import { createTtDisplayRegexEngine } from './tt-regex.js';
import { createTauriTavernPreparer, fetchTtCustomApiModels } from './tt-preparer.js';

export async function createTauriTavernAdapter({
    ctx,
    diagnostics,
    loadModule,
    win = globalThis.window,
    fetchImpl = globalThis.fetch,
    templateHost = globalThis.EjsTemplate,
} = {}) {
    const contracts = createTtContracts({ ctx, loadModule });
    const storage = createTtStorage({
        getHeaders: () => ctx().getRequestHeaders(),
        uuid: () => ctx().uuidv4(),
        diagnostics,
        fetchImpl,
    });
    const lifecycle = await setupTtLifecycle({
        contracts,
        diagnostics,
        flushPending: storage.flushPending,
    });

    let renderer = null;
    try {
        const [libs, chats, power, utils, showdownExtras] = await Promise.all([
            contracts.loadLib(),
            contracts.loadChats(),
            contracts.loadPower(),
            contracts.loadUtils(),
            contracts.loadShowdownExtras(),
        ]);
        renderer = createTtRenderer({ libs, chats, power, utils, showdownExtras, diagnostics, win });
    } catch (error) {
        diagnostics?.warn('初始化 TauriTavern 正文渲染器失败，将回退至内置渲染', error);
    }

    const prepareRequest = createTauriTavernPreparer(ctx, {
        contracts,
        fetchImpl,
        templateHost,
    });

    async function loadRegex(character, { manual = false } = {}) {
        const baseEngine = await contracts.loadRegex();
        const context = ctx();
        const characterName = character?.name ?? context.characters?.[context.characterId]?.name ?? '';
        const userName = context.name1 ?? '';
        return {
            ...createTtDisplayRegexEngine(baseEngine, { characterName, userName }),
            taskBound: Boolean(character?.avatar),
            manual,
        };
    }

    const fetchModels = (context, api, signal) => fetchTtCustomApiModels(context, api, signal, { fetchImpl });

    return {
        degraded: false,
        contracts,
        lifecycle,
        prepareRequest,
        loadRegex,
        renderer,
        files: storage.files,
        history: storage.history,
        fetchModels,
        async dispose() {
            await lifecycle.dispose();
        },
    };
}
