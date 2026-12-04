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

export function createTtContracts({ loadModule = path => import(path) } = {}) {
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
            'createGenerationParameters',
            'getStreamingReply',
            'parseExampleIntoIndividual',
            'TokenHandler',
            'Message',
            'MessageCollection',
            'ChatCompletion',
            'getPromptPosition',
            'getPromptRole',
        ]),
        loadPromptManager: () => load('/scripts/PromptManager.js', ['PromptManager']),
        loadOmission: () => load('/scripts/tauri/generation-params/omission.js', [
            'applyParamOmissions',
            'getEffectiveGenerationSettings',
        ]),
        loadWorldInfo: async () => {
            const [world, persistence] = await Promise.all([
                load('/scripts/world-info.js', [
                    'getWorldInfoSettings',
                    'world_info_position',
                    'world_info_logic',
                    'world_info_insertion_strategy',
                    'wi_anchor_position',
                ]),
                load('/scripts/world-info-persistence.js', ['loadWorldInfo']),
            ]);
            return { ...world, loadWorldInfo: persistence.loadWorldInfo };
        },
        loadMacros: () => load('/scripts/macros/macro-system.js', ['captureContext', 'evaluateWithContext', 'macros']),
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
                load('/scripts/showdown-underscore.js', ['markdownUnderscoreExt']),
                loadOptional('/scripts/showdown-exclusion.js'),
                loadOptional('/scripts/util/showdown-patch.js'),
            ]);
            return {
                markdownUnderscoreExt: underscore.markdownUnderscoreExt,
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
        loadReasoning: () => load('/scripts/reasoning.js', [
            'extractReasoningFromData',
            'extractReasoningSignatureFromData',
        ]),
        loadSse: () => load('/scripts/sse-stream.js', ['default']),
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
