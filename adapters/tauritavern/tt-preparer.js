import { PlaygroundError } from '../../playground.js';
import { createPreparedPlayRequest } from '../../play-request.js';
import { preparePlayPreset } from '../../play-preset.js';
import { legacyPlayParameters } from '../../play-parameters.js';
import { buildPlayUserMessage, applyLeadingSystemPrompt } from '../../play-prompt.js';
import { DEFAULT_PLAY_PROMPT_POSITION, readPlayContinuationSettings, playContinuationError } from '../../play-settings.js';
import { resolvePlayCharacterContext } from '../../play-character-context.js';
import { getPlayPersonaSession } from '../../play-persona-session.js';
import { readPlayTemplateFeatures } from '../../play-template-context.js';
import { readPlayHelperVariables, readPlayInitialVariables } from '../../play-variable-context.js';
import { processPlayPromptText, readTavernRegex } from '../../play-processing.js';
import { playMessageDepths } from '../../play-message-context.js';
import { createTtTokenCounter, createTtMessageFactory } from './tt-token-counter.js';
import { createTtMacroSession } from './tt-macro.js';
import { createTtRequestRegexEngine } from './tt-regex.js';
import { computeTtAuthorsNote, applyTtDepthPrompt, applyTtPersonaAndAnWorldInfo, resolveCharaFilename } from './tt-note.js';
import { buildTtMessageExamples } from './tt-example.js';
import { collectTargetWorldNames, createTtWorldBookLoader, scanTtWorldInfo } from './tt-world-info.js';

const UPSTREAM_STATUS_PATTERN = /\bendpoint failed with status ([45]\d\d):/i;

function normalizeTtCustomApiUrl(rawUrl) {
    let url;
    try {
        url = new URL(rawUrl);
    } catch {
        throw new PlaygroundError('invalid_api_url', '请填写独立 API 的完整地址。');
    }
    if (!['http:', 'https:'].includes(url.protocol)) {
        throw new PlaygroundError('invalid_api_url', '独立 API 地址需要使用 HTTP 或 HTTPS。');
    }
    url.pathname = url.pathname.replace(/\/chat\/completions\/?$/, '').replace(/\/$/, '');
    return url.href.replace(/\/$/, '');
}

export function getTtCustomApiConnection(api) {
    const normalizedUrl = normalizeTtCustomApiUrl(api?.url);
    return {
        chat_completion_source: 'custom',
        custom_api_format: 'openai_compat',
        custom_url: '',
        reverse_proxy: normalizedUrl,
        proxy_password: api?.key ? String(api.key) : '',
        custom_include_headers: '',
        custom_include_body: '',
        custom_exclude_body: '',
        additional_parameters_by_source: {},
    };
}

export async function fetchTtCustomApiModels(context, api, signal, { fetchImpl = globalThis.fetch } = {}) {
    signal?.throwIfAborted();
    const payload = getTtCustomApiConnection(api);
    const response = await fetchImpl('/api/backends/chat-completions/status', {
        method: 'POST',
        headers: context.getRequestHeaders(),
        body: JSON.stringify(payload),
        signal,
        cache: 'no-cache',
    });
    const text = await response.text();
    let data;
    try {
        data = JSON.parse(text);
    } catch {
        if (!response.ok) throw new PlaygroundError('custom_api_status_error', text.trim() || `HTTP ${response.status} ${response.statusText}`.trim());
        throw new PlaygroundError('invalid_model_list', '接口返回的模型列表格式不正确。');
    }
    signal?.throwIfAborted();
    if (data?.cancelled === true) {
        throw new PlaygroundError('custom_api_cancelled', '已取消自定义端点授权。');
    }
    if (!response.ok || data?.error) {
        const message = typeof data?.message === 'string' && data.message.trim()
            ? data.message.trim()
            : typeof data?.error === 'string' && data.error.trim()
                ? data.error.trim()
                : typeof data?.error?.message === 'string' && data.error.message.trim()
                    ? data.error.message.trim()
                    : `HTTP ${response.status} ${response.statusText}`.trim();
        throw new PlaygroundError('custom_api_status_error', message || '获取模型列表失败。');
    }
    if (!Array.isArray(data?.data)) {
        throw new PlaygroundError('invalid_model_list', '接口返回的模型列表格式不正确。');
    }
    return [...new Set(
        data.data
            .map(model => model?.id)
            .filter(id => typeof id === 'string' && id.trim())
            .map(id => id.trim()),
    )].sort((a, b) => a.localeCompare(b));
}

export function createTtHeadlessPromptManager(PromptManagerClass, {
    settings,
    activeCharacter,
    configuration,
    substitute,
    tokenHandler,
}) {
    const manager = new PromptManagerClass();
    if (configuration && typeof configuration === 'object') {
        manager.configuration = Object.assign({}, manager.configuration, structuredClone(configuration));
    }
    manager.serviceSettings = structuredClone(settings ?? {});
    manager.serviceSettings.prompts ??= [];
    manager.serviceSettings.prompt_order = Array.isArray(manager.serviceSettings.prompt_order)
        ? manager.serviceSettings.prompt_order.filter(Boolean)
        : [];
    if (tokenHandler) manager.tokenHandler = tokenHandler;
    manager.substituteParams = (text, options) => substitute(text ?? '', options);
    manager.getActiveGroupCharacters = () => [];
    manager.handleCharacterSelected({
        detail: {
            id: activeCharacter?.id,
            character: activeCharacter ?? {},
        },
    });
    manager.sanitizeServiceSettings();
    return manager;
}

export async function buildTtPayload({
    context,
    modules,
    messages,
    environment,
    macroSession,
    signal,
    type = 'normal',
    fetchImpl = globalThis.fetch,
}) {
    const { openai, omission } = modules;
    const { api, tavern } = environment;
    const rawSettings = structuredClone(tavern.settings);
    const originalBiasPreset = rawSettings.bias_preset_selected;
    const bias = rawSettings.bias_presets?.[originalBiasPreset];

    let customConnection = null;
    if (api.mode === 'custom') {
        customConnection = getTtCustomApiConnection(api);
        if (typeof api.model !== 'string' || !api.model.trim()) {
            throw new PlaygroundError('missing_model', '请先在独立 API 设置中拉取并选择模型。');
        }
        Object.assign(rawSettings, customConnection, { custom_model: api.model.trim() });
        delete rawSettings.secret_id;
    }

    const canStream = typeof modules.sse?.default === 'function' && typeof openai.getStreamingReply === 'function';
    rawSettings.stream_openai = canStream;
    rawSettings.function_calling = false;
    rawSettings.bias_preset_selected = '';

    const model = api.mode === 'custom'
        ? rawSettings.custom_model
        : (tavern.model || openai.getChatCompletionModel?.(rawSettings) || '');
    const effectiveSettings = typeof omission?.getEffectiveGenerationSettings === 'function'
        ? omission.getEffectiveGenerationSettings(rawSettings)
        : rawSettings;

    let payload;
    if (typeof openai.createGenerationParameters === 'function') {
        const { generate_data } = await openai.createGenerationParameters(
            rawSettings,
            model,
            type,
            messages,
            {
                allowToolCalls: false,
                toolData: null,
                macroContext: macroSession.context,
            },
        );
        payload = structuredClone(generate_data);
    } else {
        payload = legacyPlayParameters(rawSettings, model, messages, {
            power: tavern.power ?? {},
            name1: tavern.name1 ?? '',
            name2: tavern.name2 ?? '',
            modern: false,
            type,
        }, text => macroSession.evaluate(text));
    }

    if (api.mode === 'custom') {
        Object.assign(payload, customConnection, { model: rawSettings.custom_model });
        delete payload.secret_id;
    }

    if (type === 'continue') {
        delete payload.assistant_prefill;
    }

    if (Array.isArray(bias) && bias.length
        && ['openai', 'azure_openai', 'openrouter', 'electronhub', 'custom', 'chutes'].includes(payload.chat_completion_source)) {
        const response = await fetchImpl(`/api/backends/chat-completions/bias?model=${encodeURIComponent(tavern.tokenizerModel || model)}`, {
            method: 'POST',
            headers: context.getRequestHeaders(),
            body: JSON.stringify(bias),
            signal,
        });
        if (!response.ok) {
            throw new PlaygroundError('bias_preparation_failed', '本次词语偏好设置处理失败，没有发送到模型。');
        }
        payload.logit_bias = await response.json();
    }

    const power = tavern.power ?? {};
    const supportsLogprobs = ['openai', 'azure_openai', 'custom', 'deepseek', 'xai', 'aimlapi', 'openrouter', 'chutes']
        .includes(payload.chat_completion_source);
    const restrictedLogprobsModel = ['openai', 'azure_openai', 'openrouter'].includes(payload.chat_completion_source)
        && (/^(openai\/)?(o1|o3|o4)/.test(model) || /gpt-5|gpt-4\.5/i.test(model) || (model.includes('gpt') && model.includes('vision')));
    if (power.request_token_probabilities && supportsLogprobs && !restrictedLogprobsModel) {
        payload.logprobs = 5;
    }

    if (typeof omission?.applyParamOmissions === 'function') {
        omission.applyParamOmissions(payload, effectiveSettings);
    }
    return payload;
}

async function formatTtHistory({
    chat,
    environment,
    isContinue,
    regexEngine,
    chats,
    evaluate,
}) {
    const rules = environment.tavern.regexRules ?? [];
    const settings = {
        hiddenTags: environment.branchMode ? environment.playHiddenTags ?? '' : '',
        regexEnabled: environment.playRegex?.enabled !== false,
        regexOverrides: environment.playRegex?.overrides ?? {},
    };
    const regexText = (text, placement, depth, branch = false) =>
        processPlayPromptText(text, settings, rules, regexEngine, placement, depth, branch);

    const history = chat.filter(message => !message.is_system);
    const depths = playMessageDepths(history, { isContinue, include: () => true });
    const prepared = await Promise.all(history.map(async (message, index) => {
        const placement = message.is_user
            ? regexEngine.regex_placement.USER_INPUT
            : regexEngine.regex_placement.AI_OUTPUT;
        let text = regexText(message.mes, placement, depths.get(message), message.playBranch);
        if (typeof chats?.appendFileContent === 'function') {
            text = await chats.appendFileContent(message, text);
        }
        const titles = [];
        if (message.extra?.append_title && message.extra.title) titles.push(message.extra.title);
        for (const media of message.extra?.media ?? []) {
            if (media.append_title && media.title) titles.push(media.title);
        }
        if (titles.length) text += `\n\n${titles.join('\n\n')}`;
        return { ...message, mes: text, index };
    }));

    let continuationReasoning = '';
    let reasoningPrefix = '';
    if (isContinue && prepared.length) {
        const target = prepared.at(-1);
        if (!target.mes.trim()) {
            throw new PlaygroundError('empty_continue_prompt', '待续写正文经过正则处理后为空，请调整正则后重试。');
        }
        const text = regexText(String(target.extra?.reasoning ?? ''), regexEngine.regex_placement.REASONING, -1, target.playBranch);
        continuationReasoning = text === String.fromCharCode(0x200B) ? '' : text;
        if (continuationReasoning && environment.continuation?.sendReasoning !== false) {
            const template = environment.tavern.power?.reasoning ?? {};
            const sub = value => evaluate(value || '');
            const opening = `${sub(template.prefix)}${text}`;
            const ending = `${sub(template.suffix)}${sub(template.separator)}`;
            reasoningPrefix = opening + ending;
            target.mes = opening + (target.mes ? ending + target.mes : '');
        }
    }

    return { history: prepared, continuationReasoning, reasoningPrefix };
}

export function createTauriTavernPreparer(ctx, {
    contracts,
    prepareMessages = preparePlayPreset,
    loadInitialVariables = readPlayInitialVariables,
    fetchImpl = globalThis.fetch,
    random = Math.random,
    templateHost = globalThis.EjsTemplate,
} = {}) {
    let loading = null;
    let modules = null;
    const personaSession = getPlayPersonaSession(ctx, () => modules?.personas);

    async function loadAllModules() {
        const [
            core,
            lib,
            openai,
            promptManagerMod,
            omission,
            world,
            macros,
            regex,
            chats,
            power,
            utils,
            reasoning,
            sse,
            constants,
            extensions,
            personas,
            presetManager,
            tokenizers,
            notes,
        ] = await Promise.all([
            contracts.loadCore(),
            contracts.loadLib(),
            contracts.loadOpenAI(),
            contracts.loadPromptManager(),
            contracts.loadOmission(),
            contracts.loadWorldInfo(),
            contracts.loadMacros(),
            contracts.loadRegex(),
            contracts.loadChats(),
            contracts.loadPower(),
            contracts.loadUtils(),
            contracts.loadReasoning(),
            contracts.loadSse(),
            contracts.loadConstants(),
            contracts.loadExtensions(),
            contracts.loadPersonas(),
            contracts.loadPresetManager(),
            contracts.loadTokenizers(),
            contracts.loadAuthorsNote(),
        ]);
        return {
            core,
            lib,
            openai,
            PromptManager: promptManagerMod.PromptManager,
            omission,
            world,
            macros,
            regex,
            chats,
            power,
            persona: power,
            utils,
            reasoning,
            sse,
            constants,
            extensions,
            personas,
            presetManager,
            tokenizers,
            notes,
        };
    }

    const ready = () => loading ??= loadAllModules().then(loaded => {
        modules = loaded;
        personaSession.refresh();
        return loaded;
    }).catch(error => {
        loading = null;
        throw error;
    });

    function capture(character) {
        if (!modules) return {};
        const context = ctx();
        const extensionSettings = Object.fromEntries(
            ['regex', 'character_allowed_regex', 'preset_allowed_regex', 'variables', 'note', 'disabledExtensions']
                .filter(key => modules.extensions.extension_settings?.[key] !== undefined)
                .map(key => [key, structuredClone(modules.extensions.extension_settings[key])]),
        );
        const presetMgr = modules.presetManager?.getPresetManager?.();
        let presetHelper = {};
        try {
            const saved = presetMgr?.readPresetExtensionField?.({ path: 'tavern_helper' });
            presetHelper = { variables: readPlayHelperVariables(saved) };
        } catch {}
        const regexRules = readTavernRegex(modules.regex, { ...context, extensionSettings }, character);
        const worldSettings = structuredClone(
            typeof modules.world.getWorldInfoSettings === 'function'
                ? (modules.world.getWorldInfoSettings() ?? {})
                : {},
        );
        const globalWorlds = structuredClone(modules.world.selected_world_info ?? []);
        let wrapUserMessages = false;
        try {
            const sample = modules.openai.setOpenAIMessages?.([{ name: context.name1, is_user: true, mes: '', extra: {} }])?.[0]?.content ?? '';
            wrapUserMessages = sample.startsWith('"') && sample.endsWith('"');
        } catch {}
        return {
            extensionSettings,
            presetHelper,
            presetApi: presetMgr?.apiId,
            tagMap: character?.avatar ? { [character.avatar]: structuredClone(context.tagMap?.[character.avatar] ?? []) } : {},
            presetFields: { regex_scripts: presetMgr?.readPresetExtensionField?.({ path: 'regex_scripts' }) ?? [] },
            promptManagerConfiguration: structuredClone(modules.openai.promptManager?.configuration ?? null),
            worldSettings,
            globalWorlds,
            templateFeatures: readPlayTemplateFeatures(),
            userAvatar: modules.personas?.user_avatar,
            tokenizerModel: modules.tokenizers?.getTokenizerModel?.() ?? '',
            wrapUserMessages,
            canUseTools: false,
            reasoningSignatureSupported: modules.openai.isReasoningSignatureSupported?.() ?? false,
            imageInlining: modules.openai.isImageInliningSupported?.(),
            videoInlining: modules.openai.isVideoInliningSupported?.(),
            audioInlining: modules.openai.isAudioInliningSupported?.(),
            regexRules,
        };
    }

    async function resolveContext(options) {
        options.signal.throwIfAborted();
        await ready();
        options.signal.throwIfAborted();
        const context = ctx();
        const resolved = await resolvePlayCharacterContext(context, options.environment, options.signal, {
            timestamp: value => typeof modules.utils.timestampToMoment === 'function'
                ? modules.utils.timestampToMoment(value).valueOf()
                : Date.parse(value),
            selectPersona: (power, character, metadata, current) =>
                personaSession.select(power, character, metadata, current, options.signal),
            initializeVariables: async () => ({}),
        });
        return {
            ...resolved,
            context: {
                ...options.environment.context,
                chatId: resolved.chatId,
                userName: resolved.persona.name,
                userAvatar: resolved.persona.id ?? '',
            },
        };
    }

    async function prepare(options) {
        const { prompt, environment, signal, continueMessage, continueExtra } = options;
        signal.throwIfAborted();
        await ready();
        signal.throwIfAborted();

        const continuation = environment.continuation ?? readPlayContinuationSettings({});
        const continuationError = continueMessage && playContinuationError(continuation);
        if (continuationError) throw new PlaygroundError('invalid_continue_prompt', continuationError);

        if (!environment.tavern.extensionSettings) {
            Object.assign(environment.tavern, structuredClone(capture(environment.characterCard)));
        }

        const resolved = options.resolvedContext ?? await resolveContext(options);
        signal.throwIfAborted();

        environment.chatId = resolved.chatId;
        environment.chat = structuredClone(resolved.messages);
        environment.tavern.name1 = resolved.persona.name;
        environment.tavern.name2 = environment.character.name;
        environment.tavern.power = resolved.persona.power;
        environment.context = resolved.context;
        await options.onPersonaResolved?.(environment.context);
        signal.throwIfAborted();

        if (resolved.chatId !== environment.nativeChat?.chatId) {
            environment.ignoredMessages = [];
            environment.unfinishedMessageId = -1;
        }

        const context = ctx();
        const requestType = continueMessage ? 'continue' : 'normal';
        const extensionPrompts = {};

        const note = computeTtAuthorsNote({
            metadata: resolved.metadata,
            extensionSettings: environment.tavern.extensionSettings,
            chat: resolved.messages,
            characterAvatar: environment.character.avatar,
            getCharaFilename: modules.utils.getCharaFilename,
            metadataKeys: modules.notes.metadata_keys,
            promptTypes: modules.core.extension_prompt_types,
            promptRoles: modules.core.extension_prompt_roles,
            noteModuleName: modules.notes.NOTE_MODULE_NAME,
        });
        extensionPrompts[note.moduleName] = note.promptEntry;

        const targetModel = environment.api.mode === 'custom'
            ? String(environment.api.model ?? '').trim()
            : (environment.tavern.model || modules.openai.getChatCompletionModel?.(environment.tavern.settings) || '');

        const macroSession = createTtMacroSession({
            macros: modules.macros,
            environment,
            resolved,
            prompt: typeof prompt === 'string' ? prompt : '',
            model: targetModel,
            extensionPrompts,
            authorsNote: note.macroValues,
            libraries: { _: globalThis._, YAML: modules.lib?.yaml ?? globalThis.YAML },
            getStringHash: modules.utils.getStringHash,
            signal,
            templateHost,
        });

        const charaFilename = resolveCharaFilename(environment.character.avatar, modules.utils.getCharaFilename);
        const booksByScope = collectTargetWorldNames({
            globalWorlds: environment.tavern.globalWorlds,
            chatWorld: resolved.metadata?.world_info,
            personaWorld: resolved.persona?.power?.persona_description_lorebook,
            characterCard: environment.characterCard,
            charLore: environment.tavern.worldSettings?.world_info?.charLore ?? modules.world.world_info?.charLore ?? [],
            charaFilename,
        });
        const loadBook = createTtWorldBookLoader(modules.world.loadWorldInfo);

        if (resolved.variableSource === 'initial') {
            const initial = await loadInitialVariables(
                environment,
                { worldNames: booksByScope.all, loadWorldInfo: loadBook },
                macroSession.evaluate,
                { _: globalThis._, YAML: modules.lib?.yaml ?? globalThis.YAML },
                signal,
                macroSession.processTemplate,
            );
            signal.throwIfAborted();
            macroSession.mergeInitialVariables(initial);
        }

        const fields = macroSession.readCardFields();
        applyTtDepthPrompt(extensionPrompts, {
            card: environment.characterCard,
            charDepthPrompt: fields.charDepthPrompt,
            allowWIScan: Boolean(environment.tavern.extensionSettings?.note?.allowWIScan),
            injectId: modules.constants.inject_ids.DEPTH_PROMPT,
            promptTypes: modules.core.extension_prompt_types,
            getRoleByName: modules.core.getExtensionPromptRoleByName,
        });

        const requestRegexEngine = createTtRequestRegexEngine(modules.regex, macroSession.evaluate);
        const customPrompt = macroSession.evaluate(environment.playPrompt ?? '').trim();
        const promptPosition = environment.playPromptPosition ?? DEFAULT_PLAY_PROMPT_POSITION;
        const leadingSystemPrompt = promptPosition === 'start' ? customPrompt : '';

        const chat = structuredClone(environment.chat);
        for (const index of environment.ignoredMessages ?? []) {
            if (chat[index]) (chat[index].extra ??= {})[modules.constants.IGNORE_SYMBOL] = true;
        }
        if (Number.isInteger(environment.unfinishedMessageId) && environment.unfinishedMessageId >= 0) {
            chat.splice(environment.unfinishedMessageId, 1);
        }
        if (chat[0]) chat[0].mes = macroSession.evaluate(chat[0].mes);
        for (const message of environment.branchHistory ?? []) {
            if (message.hidden) continue;
            chat.push({
                name: message.role === 'user' ? environment.tavern.name1 : environment.tavern.name2,
                is_user: message.role === 'user',
                is_system: false,
                mes: macroSession.evaluate(message.text),
                extra: {},
                playBranch: true,
            });
        }
        const userPrompt = typeof prompt === 'string' ? macroSession.evaluate(prompt) : '';
        const userMessage = buildPlayUserMessage(userPrompt, customPrompt, promptPosition);
        if (!environment.requestUser?.hidden && (!environment.branchMode || userMessage)) {
            chat.push({
                name: environment.tavern.name1,
                is_user: true,
                is_system: false,
                mes: userMessage,
                extra: {},
                playBranch: true,
            });
        }
        if (continueMessage) {
            chat.push({
                name: environment.tavern.name2,
                is_user: false,
                is_system: false,
                mes: continueMessage,
                extra: structuredClone(continueExtra ?? {}),
                playBranch: true,
            });
        }

        const { history, continuationReasoning, reasoningPrefix } = await formatTtHistory({
            chat,
            environment,
            isContinue: !!continueMessage,
            regexEngine: requestRegexEngine,
            chats: modules.chats,
            evaluate: macroSession.evaluate,
        });
        const cyclePrompt = continueMessage ? history.at(-1).mes.slice(reasoningPrefix.length) : '';
        macroSession.setChat(history);
        signal.throwIfAborted();

        const maxContext = Math.max(
            0,
            Number(environment.tavern.settings.openai_max_context ?? 0) - Number(environment.tavern.settings.openai_max_tokens ?? 0),
        );

        const tokenCounter = createTtTokenCounter({
            getHeaders: () => context.getRequestHeaders(),
            model: environment.tavern.tokenizerModel || targetModel,
            signal,
            TokenHandler: modules.openai.TokenHandler,
            fetchImpl,
        });
        const messageFactory = createTtMessageFactory({
            openai: modules.openai,
            utils: modules.utils,
            tavern: environment.tavern,
            tokenHandler: tokenCounter.tokenHandler,
        });

        const wiRules = environment.tavern.regexRules ?? [];
        const wiRegexSettings = {
            hiddenTags: environment.branchMode ? environment.playHiddenTags ?? '' : '',
            regexEnabled: environment.playRegex?.enabled !== false,
            regexOverrides: environment.playRegex?.overrides ?? {},
        };
        const worldSettings = environment.tavern.worldSettings ?? {};
        const worldChat = history
            .map(message => worldSettings.world_info_include_names ? `${message.name}: ${message.mes}` : message.mes)
            .reverse();
        const characterTags = environment.tavern.tagMap?.[environment.character.avatar] ?? null;

        const info = await scanTtWorldInfo({
            chat: worldChat,
            maxContext,
            globalScanData: {
                personaDescription: fields.persona,
                characterDescription: fields.description,
                characterPersonality: fields.personality,
                characterDepthPrompt: fields.charDepthPrompt,
                scenario: fields.scenario,
                creatorNotes: fields.creatorNotes,
                trigger: requestType,
            },
            settings: worldSettings,
            booksByScope,
            loadBook,
            timedWorldInfo: resolved.metadata?.timedWorldInfo,
            extensionPrompts,
            evaluate: macroSession.evaluate,
            runWorldInfoRegex: (text, depth) => processPlayPromptText(
                text,
                wiRegexSettings,
                wiRules,
                requestRegexEngine,
                requestRegexEngine.regex_placement.WORLD_INFO,
                depth,
                false,
            ),
            countTextTokens: text => tokenCounter.countText(text),
            getStringHash: modules.utils.getStringHash,
            charaFilename,
            characterTags,
            wiPosition: modules.world.world_info_position,
            wiLogic: modules.world.world_info_logic,
            wiStrategy: modules.world.world_info_insertion_strategy,
            wiAnchorPosition: modules.world.wi_anchor_position,
            random,
            signal,
        });
        signal.throwIfAborted();

        for (const entry of info.worldInfoDepth ?? []) {
            extensionPrompts[modules.constants.inject_ids.CUSTOM_WI_DEPTH_ROLE(entry.depth, entry.role)] = {
                value: entry.entries.join('\n'),
                position: modules.core.extension_prompt_types.IN_CHAT,
                depth: entry.depth,
                scan: false,
                role: entry.role,
            };
        }
        for (const [key, entries] of Object.entries(info.outletEntries ?? {})) {
            extensionPrompts[modules.constants.inject_ids.CUSTOM_WI_OUTLET(key)] = {
                value: entries.join('\n'),
                position: modules.core.extension_prompt_types.NONE,
                depth: 0,
                scan: false,
                role: 0,
            };
        }

        applyTtPersonaAndAnWorldInfo(extensionPrompts, {
            power: environment.tavern.power,
            note,
            anBefore: info.anBefore,
            anAfter: info.anAfter,
            personaPositions: modules.power.persona_description_positions,
            promptTypes: modules.core.extension_prompt_types,
        });

        const messageExamples = buildTtMessageExamples({
            mesExamples: fields.mesExamples,
            worldInfoExamples: info.worldInfoExamples,
            anchorBefore: modules.world.wi_anchor_position.before,
            evaluate: macroSession.evaluate,
            parseExampleIntoIndividual: modules.openai.parseExampleIntoIndividual,
            name1: environment.tavern.name1,
            name2: environment.tavern.name2,
        });

        const biasSource = promptPosition === 'start' ? (typeof prompt === 'string' ? prompt : '') : userMessage;
        const extractedBias = typeof modules.core.extractMessageBias === 'function'
            ? modules.core.extractMessageBias(biasSource)
            : '';
        const promptBias = requestType === 'continue'
            ? ''
            : macroSession.evaluate(extractedBias || environment.tavern.power?.user_prompt_bias || '');

        const capabilitySettings = environment.api.mode === 'custom'
            ? { ...environment.tavern.settings, ...getTtCustomApiConnection(environment.api), custom_model: targetModel }
            : environment.tavern.settings;
        if (typeof modules.openai.isReasoningSignatureSupported === 'function') {
            environment.tavern.reasoningSignatureSupported = modules.openai.isReasoningSignatureSupported(capabilitySettings);
        }
        if (typeof modules.openai.isImageInliningSupported === 'function') {
            environment.tavern.imageInlining = modules.openai.isImageInliningSupported(capabilitySettings);
        }
        if (typeof modules.openai.isVideoInliningSupported === 'function') {
            environment.tavern.videoInlining = modules.openai.isVideoInliningSupported(capabilitySettings);
        }
        if (typeof modules.openai.isAudioInliningSupported === 'function') {
            environment.tavern.audioInlining = modules.openai.isAudioInliningSupported(capabilitySettings);
        }

        let assembledMessages;
        try {
            const [messages] = await prepareMessages(context, modules, environment, {
                name2: environment.tavern.name2,
                charDescription: fields.description,
                charPersonality: fields.personality,
                scenario: fields.scenario,
                personaDescription: fields.persona,
                worldInfoBefore: info.worldInfoBefore,
                worldInfoAfter: info.worldInfoAfter,
                extensionPrompts,
                bias: promptBias,
                type: requestType,
                quietPrompt: '',
                quietImage: null,
                cyclePrompt: cyclePrompt || '',
                cycleReasoning: reasoningPrefix,
                systemPromptOverride: fields.system,
                jailbreakPromptOverride: fields.jailbreak,
                history,
                messageExamples,
                toolsData: {},
                signal,
                leadingSystemPrompt,
                createMessages: () => messageFactory,
                createManager: ({ settings, activeCharacter, configuration, substitute }) =>
                    createTtHeadlessPromptManager(modules.PromptManager, {
                        settings,
                        activeCharacter,
                        configuration,
                        substitute,
                        tokenHandler: tokenCounter.tokenHandler,
                    }),
                substitute: (text, original) => macroSession.evaluate(
                    text || '',
                    typeof original === 'string'
                        ? { original }
                        : (original && typeof original === 'object' ? original : {}),
                ),
                tokenHandler: tokenCounter.tokenHandler,
                emitPromptReady: async () => {},
            });
            assembledMessages = messages;
        } catch (error) {
            if (error?.name === 'TokenBudgetExceeded') {
                throw new PlaygroundError(
                    'token_budget_exceeded',
                    error.message || '本次提示词长度超出当前上下文上限，没有发送到模型。',
                    { cause: error },
                );
            }
            throw error;
        }
        signal.throwIfAborted();

        let templateChanged = false;
        for (const message of assembledMessages) {
            if (typeof message.content === 'string') {
                const before = message.content;
                const after = await macroSession.processTemplate(before);
                if (after !== before) {
                    message.content = after;
                    templateChanged = true;
                }
            } else if (Array.isArray(message.content)) {
                for (const part of message.content) {
                    if (part?.type === 'text' && typeof part.text === 'string') {
                        const before = part.text;
                        const after = await macroSession.processTemplate(before);
                        if (after !== before) {
                            part.text = after;
                            templateChanged = true;
                        }
                    }
                }
            }
        }
        signal.throwIfAborted();

        if (templateChanged) {
            const countable = [];
            let nonTextTokens = 0;
            if (leadingSystemPrompt) {
                countable.push({ role: 'system', content: leadingSystemPrompt });
            }
            for (const message of assembledMessages) {
                if (typeof message.content === 'string') {
                    if (message.content.length > 0 || message.name || message.tool_calls) {
                        countable.push({
                            role: message.role,
                            content: message.content,
                            ...(message.name ? { name: message.name } : {}),
                        });
                    }
                } else if (Array.isArray(message.content)) {
                    const textContent = message.content
                        .filter(part => part?.type === 'text' && typeof part.text === 'string')
                        .map(part => part.text)
                        .join('\n');
                    if (textContent.length > 0 || message.name) {
                        countable.push({
                            role: message.role,
                            content: textContent,
                            ...(message.name ? { name: message.name } : {}),
                        });
                    }
                    const recorded = messageFactory.getNonTextTokens?.(message.content) ?? 0;
                    if (recorded > 0) {
                        nonTextTokens += recorded;
                    } else {
                        const mediaCount = message.content.filter(part => part && part.type !== 'text').length;
                        nonTextTokens += mediaCount * (modules.openai.Message?.tokensPerImage ?? 85);
                    }
                }
            }
            const counts = countable.length
                ? await tokenCounter.tokenHandler.countEachAsync(countable)
                : [];
            const totalTokens = 3 + nonTextTokens + counts.reduce((sum, count) => sum + Number(count || 0), 0);
            if (totalTokens > maxContext) {
                throw new PlaygroundError(
                    'token_budget_exceeded',
                    '模板展开后的提示词长度超出当前上下文上限，请缩减历史消息或模板输出后重试。',
                );
            }
        }
        signal.throwIfAborted();

        const payload = await buildTtPayload({
            context,
            modules,
            messages: assembledMessages,
            environment,
            macroSession,
            signal,
            type: requestType,
            fetchImpl,
        });
        signal.throwIfAborted();

        applyLeadingSystemPrompt(payload, leadingSystemPrompt, environment.tavern.settings.squash_system_messages);
        const sendPayload = { ...payload, type: 'quiet' };

        const ttStreaming = {
            EventSourceStream: typeof modules.sse?.default === 'function' ? modules.sse.default : undefined,
            getStreamingReply: typeof modules.openai.getStreamingReply === 'function'
                ? (chunkData, state, opts = {}) => modules.openai.getStreamingReply(chunkData, state, {
                    ...opts,
                    chatCompletionSource: sendPayload.chat_completion_source,
                    model: sendPayload.model,
                    customApiFormat: sendPayload.custom_api_format ?? null,
                    opencodeApiFormat: sendPayload.opencode_api_format ?? null,
                    overrideShowThoughts: true,
                })
                : undefined,
        };

        const ttReasoning = {
            extractReasoningFromData: typeof modules.reasoning?.extractReasoningFromData === 'function'
                ? (resData, opts = {}) => modules.reasoning.extractReasoningFromData(resData, {
                    ...opts,
                    mainApi: 'openai',
                    chatCompletionSource: sendPayload.chat_completion_source,
                    model: sendPayload.model,
                    customApiFormat: sendPayload.custom_api_format ?? null,
                    opencodeApiFormat: sendPayload.opencode_api_format ?? null,
                    ignoreShowThoughts: true,
                })
                : () => '',
            extractReasoningSignatureFromData: typeof modules.reasoning?.extractReasoningSignatureFromData === 'function'
                ? (resData, opts = {}) => modules.reasoning.extractReasoningSignatureFromData(resData, {
                    ...opts,
                    mainApi: 'openai',
                    chatCompletionSource: sendPayload.chat_completion_source,
                    model: sendPayload.model,
                    customApiFormat: sendPayload.custom_api_format ?? null,
                    opencodeApiFormat: sendPayload.opencode_api_format ?? null,
                })
                : () => null,
        };

        const processReasoning = text => {
            const processed = processPlayPromptText(
                text,
                wiRegexSettings,
                wiRules,
                requestRegexEngine,
                requestRegexEngine.regex_placement.REASONING,
                null,
                false,
            );
            return environment.tavern.power?.trim_spaces ? processed.trim() : processed;
        };

        const baseRequest = createPreparedPlayRequest(context, sendPayload, {
            prefix: continueMessage || '',
            continueExtra,
            continuationReasoning,
            reasoning: ttReasoning,
            streaming: ttStreaming,
            showThoughts: environment.tavern.settings.show_thoughts !== false,
            processReasoning,
        });

        const prefixLength = continueMessage ? continueMessage.length : 0;
        return {
            ...baseRequest,
            context: {
                ...environment.context,
                ...baseRequest.context,
                ...(environment.api.mode === 'custom' && sendPayload.reverse_proxy ? { endpoint: sendPayload.reverse_proxy } : {}),
            },
            async send(sendOptions = {}) {
                let receivedContent = false;
                const wrappedOnText = text => {
                    if (typeof text === 'string' && text.slice(prefixLength).trim().length > 0) {
                        receivedContent = true;
                    }
                    sendOptions.onText?.(text);
                };
                try {
                    return await baseRequest.send({ ...sendOptions, onText: wrappedOnText });
                } catch (error) {
                    if (!receivedContent && error && typeof error === 'object' && error.upstreamStatus == null) {
                        const message = typeof error.message === 'string' ? error.message : '';
                        const match = UPSTREAM_STATUS_PATTERN.exec(message);
                        if (match) {
                            error.upstreamStatus = Number(match[1]);
                        }
                    }
                    throw error;
                }
            },
        };
    }

    prepare.resolveContext = resolveContext;
    prepare.ready = ready;
    prepare.isReady = () => !!modules;
    prepare.capture = capture;
    return prepare;
}
