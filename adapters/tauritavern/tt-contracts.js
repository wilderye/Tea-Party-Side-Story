function assertExports(modulePath, mod, names) {
    if (!mod || typeof mod !== 'object') {
        throw new Error(`TauriTavern 模块加载失败：${modulePath}`);
    }
    const missing = names.filter(name => mod[name] === undefined);
    if (missing.length) {
        throw new Error(`TauriTavern 模块 ${modulePath} 缺少必需导出：${missing.join(', ')}`);
    }
    return mod;
}

function hasMacroFunctions(mod) {
    return Boolean(
        mod
        && typeof mod === 'object'
        && typeof mod.captureContext === 'function'
        && typeof mod.evaluateWithContext === 'function',
    );
}

export function createTtContracts({ ctx, loadModule = path => import(path) } = {}) {
    const cache = new Map();

    function load(path, required = []) {
        if (!cache.has(path)) {
            cache.set(path, Promise.resolve().then(() => loadModule(path)).then(
                mod => assertExports(path, mod, required),
                error => {
                    cache.delete(path);
                    throw error;
                },
            ));
        }
        return cache.get(path);
    }

    async function loadOptional(path) {
        try {
            return await load(path, []);
        } catch {
            return null;
        }
    }

    return {
        loadCore: () => load('/script.js', [
            'extension_prompt_types',
            'extension_prompt_roles',
            'getExtensionPromptRoleByName',
        ]),
        loadLib: () => load('/lib.js', ['showdown', 'css', 'DOMPurify', 'getHljs']),
        loadOpenAI: () => load('/scripts/openai.js', [
            'oai_settings',
            'chat_completion_sources',
            'parseExampleIntoIndividual',
            'Message',
            'MessageCollection',
            'ChatCompletion',
            'getPromptPosition',
            'getPromptRole',
        ]),
        loadPromptManager: () => load('/scripts/PromptManager.js', ['PromptManager']),
        loadOmission: () => loadOptional('/scripts/tauri/generation-params/omission.js'),
        loadWorldInfo: async () => {
            const [world, persistence] = await Promise.all([
                load('/scripts/world-info.js', [
                    'world_info_position',
                    'world_info_logic',
                    'world_info_insertion_strategy',
                    'wi_anchor_position',
                ]),
                loadOptional('/scripts/world-info-persistence.js'),
            ]);
            const loadWorldInfo = typeof persistence?.loadWorldInfo === 'function'
                ? persistence.loadWorldInfo
                : world.loadWorldInfo;
            if (typeof loadWorldInfo !== 'function') {
                throw new Error('TauriTavern 缺少 world-info loadWorldInfo 接口');
            }
            return { ...world, loadWorldInfo };
        },
        loadMacros: async () => {
            const publicMacros = typeof ctx === 'function' ? ctx()?.macros : null;
            if (hasMacroFunctions(publicMacros)) {
                return assertExports('SillyTavern.getContext().macros', publicMacros, [
                    'captureContext',
                    'evaluateWithContext',
                ]);
            }
            try {
                const mod = await load('/scripts/macros/macro-system.js', [
                    'captureContext',
                    'evaluateWithContext',
                ]);
                if (!hasMacroFunctions(mod)) {
                    throw new Error('宏接口缺少可调用方法');
                }
                return mod;
            } catch (error) {
                throw new Error('当前 TT 版本宏接口过旧，暂不支持隔离生成', { cause: error });
            }
        },
        loadRegex: async () => {
            const [engine, gated] = await Promise.all([
                load('/scripts/extensions/regex/engine.js', [
                    'SCRIPT_TYPES',
                    'regex_placement',
                    'substitute_find_regex',
                    'getScriptsByType',
                    'getCurrentPresetAPI',
                    'getCurrentPresetName',
                ]),
                loadOptional('/scripts/tauri/regex/gated-replace.js'),
            ]);
            return { ...engine, gatedReplace: typeof gated?.gatedReplace === 'function' ? gated.gatedReplace : null };
        },
        loadChats: () => load('/scripts/chats.js', ['encodeStyleTags', 'appendFileContent']),
        loadPower: () => load('/scripts/power-user.js', ['power_user', 'fixMarkdown', 'persona_description_positions']),
        loadShowdownExtras: async () => {
            const [underscore, exclusion, patch] = await Promise.all([
                loadOptional('/scripts/showdown-underscore.js'),
                loadOptional('/scripts/showdown-exclusion.js'),
                loadOptional('/scripts/util/showdown-patch.js'),
            ]);
            return {
                markdownUnderscoreExt: typeof underscore?.markdownUnderscoreExt === 'function'
                    ? underscore.markdownUnderscoreExt
                    : null,
                markdownExclusionExt: exclusion?.markdownExclusionExt ?? null,
                addShowdownPatch: patch?.addShowdownPatch ?? null,
            };
        },
        loadUtils: () => load('/scripts/utils.js', [
            'escapeHtml',
            'escapeRegex',
            'canUseNegativeLookbehind',
            'getStringHash',
            'getCharaFilename',
        ]),
        loadReasoning: () => loadOptional('/scripts/reasoning.js'),
        loadSse: () => loadOptional('/scripts/sse-stream.js'),
        loadConstants: () => load('/scripts/constants.js', ['inject_ids', 'IGNORE_SYMBOL']),
        loadExtensions: () => load('/scripts/extensions.js', ['extension_settings']),
        loadPersonas: () => loadOptional('/scripts/personas.js'),
        loadPresetManager: () => loadOptional('/scripts/preset-manager.js'),
        loadTokenizers: () => loadOptional('/scripts/tokenizers.js'),
        loadAuthorsNote: () => load('/scripts/authors-note.js', ['NOTE_MODULE_NAME', 'metadata_keys']),
        loadHostIdentity: () => loadOptional('/scripts/util/host-identity.js'),
        loadLifecycleFlush: () => loadOptional('/tauri/main/services/lifecycle/lifecycle-flush-service.js'),
    };
}
