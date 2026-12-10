import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createTtContracts } from '../adapters/tauritavern/tt-contracts.js';
import { createTtStorage } from '../adapters/tauritavern/tt-storage.js';
import { setupTtLifecycle } from '../adapters/tauritavern/tt-lifecycle.js';
import { createTtTokenCounter, createTtMessageFactory } from '../adapters/tauritavern/tt-token-counter.js';
import { createTtMacroSession } from '../adapters/tauritavern/tt-macro.js';
import { createTtRequestRegexEngine, createTtDisplayRegexEngine, SUBSTITUTE_FIND_REGEX } from '../adapters/tauritavern/tt-regex.js';
import { computeTtAuthorsNote, applyTtDepthPrompt, applyTtPersonaAndAnWorldInfo } from '../adapters/tauritavern/tt-note.js';
import { buildTtMessageExamples } from '../adapters/tauritavern/tt-example.js';
import {
    parseWorldInfoDecorators,
    collectTargetWorldNames,
    createTtWorldBookLoader,
    scanTtWorldInfo,
    WI_POSITION,
    WI_LOGIC,
    WI_STRATEGY,
} from '../adapters/tauritavern/tt-world-info.js';
import {
    getTtCustomApiConnection,
    fetchTtCustomApiModels,
    createTtHeadlessPromptManager,
    buildTtPayload,
    createTauriTavernPreparer,
} from '../adapters/tauritavern/tt-preparer.js';
import { createTauriTavernAdapter } from '../adapters/tauritavern/index.js';
import { registerTheatreGeneration, TEAHOUSE_MACRO_SESSION_KEY } from '../generation.js';
import { preparePlayPreset } from '../play-preset.js';
import { PlaygroundError } from '../playground.js';
import { PLAY_HISTORY_INDEX } from '../play-history.js';

function simpleHash(value) {
    let hash = 0;
    for (let i = 0; i < value.length; i++) hash = ((hash << 5) - hash + value.charCodeAt(i)) | 0;
    return hash;
}

function createFakeSseStream() {
    return class FakeEventSourceStream extends TransformStream {
        constructor() {
            const decoder = new TextDecoder();
            let buffer = '';
            super({
                transform(chunk, controller) {
                    buffer += decoder.decode(chunk, { stream: true });
                    let sep;
                    while ((sep = buffer.indexOf('\n\n')) !== -1) {
                        const frame = buffer.slice(0, sep);
                        buffer = buffer.slice(sep + 2);
                        let type = 'message';
                        const dataLines = [];
                        for (const line of frame.split('\n')) {
                            if (line.startsWith('event:')) type = line.slice(6).trim();
                            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
                        }
                        controller.enqueue({ type, data: dataLines.join('\n') });
                    }
                },
            });
        }
    };
}

function createSyntheticTtModules(overrides = {}) {
    class SyntheticTokenHandler {
        constructor(countMessagesAsync) {
            this.countMessagesAsync = countMessagesAsync;
            this.counts = {};
        }
        async countAsync(messages, full = false) {
            const list = Array.isArray(messages) ? messages : [messages];
            const counts = await this.countMessagesAsync(list);
            const sum = counts.reduce((acc, item) => acc + item, 0);
            return full ? sum : Math.max(0, sum - 2);
        }
        async countEachAsync(messages) {
            const counts = await this.countMessagesAsync(messages);
            return counts.map(item => Math.max(0, item - 2));
        }
    }

    class SyntheticMessage {
        constructor(role, content, identifier) {
            this.role = role;
            this.content = content;
            this.identifier = identifier;
            this.tokens = 0;
            this.name = undefined;
            this.tool_calls = undefined;
        }
        static async createAsync(role, content, identifier, tokenHandler) {
            const message = new SyntheticMessage(role, content, identifier);
            if (content) message.tokens = await tokenHandler.countAsync([{ role, content }], false);
            return message;
        }
        static async fromPromptAsync(prompt, tokenHandler) {
            return SyntheticMessage.createAsync(prompt.role, prompt.content, prompt.identifier, tokenHandler);
        }
        async setName(name, tokenHandler) {
            this.name = name;
            this.tokens = await tokenHandler.countAsync([{ role: this.role, content: this.content, name }], false);
        }
        async setToolCalls(invocations, _sig, _reasoning, tokenHandler) {
            this.tool_calls = invocations;
            this.tokens = await tokenHandler.countAsync([{ role: this.role, tool_calls: invocations }], false);
        }
        getMessage() {
            const out = { role: this.role, content: this.content };
            if (this.name) out.name = this.name;
            return out;
        }
    }

    class SyntheticMessageCollection {
        constructor(identifier) {
            this.identifier = identifier;
            this.collection = [];
        }
        add(item) { this.collection.push(item); }
        getTokens() { return this.collection.reduce((sum, item) => sum + Number(item.tokens ?? item.getTokens?.() ?? 0), 0); }
        getChat() {
            return this.collection.flatMap(item => item.getChat ? item.getChat() : [item.getMessage()]);
        }
    }

    class SyntheticChatCompletion {
        constructor() {
            this.messages = [];
            this.maxBudget = 4096;
            this.used = 0;
        }
        setTokenBudget(maxContext, maxTokens) {
            this.maxBudget = Math.max(0, Number(maxContext) - Number(maxTokens));
        }
        reserveBudget(value) {
            const tokens = typeof value === 'number' ? value : (value?.getTokens?.() ?? value?.tokens ?? 0);
            if (this.used + tokens > this.maxBudget) {
                const err = new Error('Token budged exceeded.');
                err.name = 'TokenBudgetExceeded';
                throw err;
            }
            this.used += tokens;
        }
        freeBudget(value) {
            const tokens = typeof value === 'number' ? value : (value?.getTokens?.() ?? value?.tokens ?? 0);
            this.used = Math.max(0, this.used - tokens);
        }
        setOverriddenPrompts() {}
        has(id) { return this.messages.some(item => item.identifier === id); }
        add(collection, index = -1) {
            this.reserveBudget(collection);
            if (index >= 0 && index < this.messages.length) this.messages.splice(index, 0, collection);
            else this.messages.push(collection);
        }
        insert(message, id, position = 'end') {
            const target = this.messages.find(item => item.identifier === id);
            if (!target) return;
            this.reserveBudget(message);
            if (position === 'start') target.collection.unshift(message);
            else target.collection.push(message);
        }
        insertAtStart(message, id) { this.insert(message, id, 'start'); }
        canAfford(message) { return this.used + (message?.tokens ?? 0) <= this.maxBudget; }
        canAffordAll(list) { return this.used + list.reduce((sum, item) => sum + (item?.tokens ?? 0), 0) <= this.maxBudget; }
        async squashSystemMessages(tokenHandler) {
            this.squashedWith = tokenHandler;
        }
        getChat() {
            return this.messages.flatMap(item => item.getChat()).filter(msg => typeof msg.content === 'string' ? msg.content.length > 0 : true);
        }
    }

    const calls = {
        promptManagerInit: 0,
        promptManagerSanitize: 0,
        promptManagerCharacterSelected: [],
        createGenerationParameters: [],
        applyParamOmissions: [],
        getStreamingReply: [],
        extractReasoningFromData: [],
        extractReasoningSignatureFromData: [],
    };

    class SyntheticPromptManager {
        constructor() {
            this.configuration = { promptOrder: { strategy: 'character', dummyId: 100001 } };
            this.serviceSettings = null;
            this.activeCharacter = null;
            this.tokenHandler = null;
            this.substituteParams = null;
        }
        init() { calls.promptManagerInit++; throw new Error('禁止在无头路径调用 PromptManager.init()'); }
        sanitizeServiceSettings() {
            calls.promptManagerSanitize++;
            calls.promptManagerSanitizeActiveCharacter = this.activeCharacter;
            this.serviceSettings.prompts ??= [];
            this.serviceSettings.prompt_order ??= [];
            if (this.activeCharacter) {
                const orderEntry = this.serviceSettings.prompt_order.find(list => String(list.character_id) === String(this.activeCharacter.id));
                if (orderEntry && Array.isArray(orderEntry.order)) {
                    orderEntry.order = orderEntry.order.filter(ref =>
                        this.serviceSettings.prompts.some(prompt => prompt.identifier === ref.identifier),
                    );
                }
            }
        }
        handleCharacterSelected(event) {
            calls.promptManagerCharacterSelected.push({ strategy: this.configuration.promptOrder.strategy, detail: event.detail });
            if (this.configuration.promptOrder.strategy === 'global') {
                this.activeCharacter = { id: this.configuration.promptOrder.dummyId };
            } else {
                this.activeCharacter = { id: event.detail.id, ...event.detail.character };
            }
        }
        getPromptCollection() {
            const list = [
                this.preparePrompt({ identifier: 'main', role: 'system', content: 'Main {{char}}', system_prompt: true }),
                { identifier: 'worldInfoBefore', role: 'system', content: '', marker: true },
                { identifier: 'charDescription', role: 'system', content: '', marker: true },
                { identifier: 'chatHistory', role: 'system', content: '', marker: true },
                { identifier: 'dialogueExamples', role: 'system', content: '', marker: true },
                this.preparePrompt({ identifier: 'jailbreak', role: 'system', content: 'JB Base', system_prompt: true }),
            ];
            return {
                collection: list,
                overriddenPrompts: [],
                has: id => list.some(item => item.identifier === id),
                get: id => list.find(item => item.identifier === id) ?? null,
                index: id => list.findIndex(item => item.identifier === id),
                add: item => list.push(item),
                override: (item, idx) => { list[idx] = item; },
            };
        }
        isPromptDisabledForActiveCharacter() { return false; }
        sanitizeName(name) { return name; }
        preparePrompt(prompt, original = null) {
            const sub = this.substituteParams ?? (value => value);
            return { ...prompt, content: sub(prompt.content ?? '', typeof original === 'string' ? { original } : undefined) };
        }
    }

    const baseModules = {
        '/script.js': {
            extension_prompt_types: { NONE: -1, IN_PROMPT: 0, IN_CHAT: 1, BEFORE_PROMPT: 2 },
            extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
            getExtensionPromptRoleByName: role => role === 'user' ? 1 : role === 'assistant' ? 2 : 0,
        },
        '/lib.js': {
            showdown: { Converter: class { makeHtml(t) { return `<p>${t}</p>`; } } },
            css: { parse: () => ({ stylesheet: { rules: [] } }), stringify: () => '' },
            DOMPurify: () => ({ addHook() {}, sanitize: html => html }),
            getHljs: async () => null,
            yaml: { parse: text => JSON.parse(text) },
        },
        '/scripts/openai.js': {
            oai_settings: {},
            chat_completion_sources: { OPENAI: 'openai', CLAUDE: 'claude', CUSTOM: 'custom' },
            promptManager: { configuration: { promptOrder: { strategy: 'character', dummyId: 100001 } } },
            TokenHandler: SyntheticTokenHandler,
            Message: SyntheticMessage,
            MessageCollection: SyntheticMessageCollection,
            ChatCompletion: SyntheticChatCompletion,
            getPromptPosition: pos => pos === 0 ? 'end' : pos === 2 ? 'start' : null,
            getPromptRole: role => role === 1 ? 'user' : role === 2 ? 'assistant' : 'system',
            getChatCompletionModel: settings => settings.openai_model || settings.custom_model || 'gpt-4o',
            parseExampleIntoIndividual: (block, _isGroup, ctx) => {
                const body = block.replace(/^<START>\s*/i, '').trim();
                return body ? [{ name: ctx.name2, content: body }] : [];
            },
            createGenerationParameters: async (settings, model, type, messages, options) => {
                calls.createGenerationParameters.push({
                    settings: structuredClone(settings),
                    model,
                    type,
                    messages: structuredClone(messages),
                    options: { allowToolCalls: options?.allowToolCalls, toolData: options?.toolData, hasMacroContext: Boolean(options?.macroContext) },
                });
                const generate_data = {
                    type,
                    messages: structuredClone(messages),
                    model,
                    chat_completion_source: settings.chat_completion_source,
                    stream: Boolean(settings.stream_openai),
                    temperature: settings.temp_openai ?? 1,
                    top_p: settings.top_p_openai ?? 1,
                    max_tokens: settings.openai_max_tokens ?? 256,
                    custom_api_format: settings.custom_api_format,
                    opencode_api_format: settings.opencode_api_format,
                    assistant_prefill: settings.assistant_prefill || 'Prefill:',
                    secret_id: settings.secret_id,
                    additional_parameters_by_source: settings.additional_parameters_by_source,
                };
                return { generate_data, stream: generate_data.stream, canMultiSwipe: false };
            },
            getStreamingReply: (data, state, opts) => {
                calls.getStreamingReply.push(opts);
                if (data?.choices?.[0]?.delta?.reasoning) state.reasoning += data.choices[0].delta.reasoning;
                return data?.choices?.[0]?.delta?.content ?? '';
            },
        },
        '/scripts/PromptManager.js': { PromptManager: SyntheticPromptManager },
        '/scripts/tauri/generation-params/omission.js': {
            getEffectiveGenerationSettings: settings => settings,
            applyParamOmissions: (payload, settings) => {
                calls.applyParamOmissions.push({ omitted: structuredClone(settings?.omitted_params ?? []) });
                for (const key of settings?.omitted_params ?? []) delete payload[key];
            },
        },
        '/scripts/world-info.js': {
            getWorldInfoSettings: () => ({ world_info_depth: 2, world_info_budget: 25 }),
            world_info_position: {
                before: WI_POSITION.BEFORE,
                after: WI_POSITION.AFTER,
                ANTop: WI_POSITION.AN_TOP,
                ANBottom: WI_POSITION.AN_BOTTOM,
                atDepth: WI_POSITION.AT_DEPTH,
                EMTop: WI_POSITION.EM_TOP,
                EMBottom: WI_POSITION.EM_BOTTOM,
                outlet: WI_POSITION.OUTLET,
            },
            world_info_logic: WI_LOGIC,
            world_info_insertion_strategy: {
                evenly: WI_STRATEGY.EVENLY,
                character_first: WI_STRATEGY.CHARACTER_FIRST,
                global_first: WI_STRATEGY.GLOBAL_FIRST,
            },
            wi_anchor_position: { before: 0, after: 1 },
            selected_world_info: [],
            world_info: { charLore: [] },
        },
        '/scripts/world-info-persistence.js': {
            loadWorldInfo: async () => null,
        },
        '/scripts/macros/macro-system.js': {
            macros: {},
            captureContext: () => ({ engine: 'new', now: 1700000000000 }),
            evaluateWithContext: (content, macroContext, options = {}) => {
                const post = typeof options.postProcessFn === 'function' ? options.postProcessFn : (v => v);
                return String(content ?? '').replace(/\{\{(char|user|original|getvar::([^}]+))\}\}/gi, (_m, key, varName) => {
                    const lower = key.toLowerCase();
                    if (lower === 'char') return post(macroContext.names.char);
                    if (lower === 'user') return post(macroContext.names.user);
                    if (lower === 'original') return post(options.original ?? '');
                    if (varName) return post(String(macroContext.variables.local[varName] ?? ''));
                    return _m;
                });
            },
        },
        '/scripts/extensions/regex/engine.js': {
            SCRIPT_TYPES: { GLOBAL: 0, SCOPED: 1, PRESET: 2 },
            regex_placement: { MD_DISPLAY: 0, USER_INPUT: 1, AI_OUTPUT: 2, SLASH_COMMAND: 3, WORLD_INFO: 5, REASONING: 6 },
            substitute_find_regex: SUBSTITUTE_FIND_REGEX,
            getScriptsByType: () => [],
            getCurrentPresetAPI: () => 'openai',
            getCurrentPresetName: () => 'Default',
        },
        '/scripts/tauri/regex/gated-replace.js': {
            gatedReplace: (text, regex, replacer) => text.replace(regex, replacer),
        },
        '/scripts/chats.js': {
            encodeStyleTags: html => html,
            appendFileContent: async (_msg, text) => text,
        },
        '/scripts/power-user.js': {
            power_user: { forbid_external_media: true },
            fixMarkdown: text => text,
            persona_description_positions: { IN_PROMPT: 0, TOP_AN: 2, BOTTOM_AN: 3, AT_DEPTH: 4, NONE: 9 },
        },
        '/scripts/showdown-underscore.js': { markdownUnderscoreExt: () => [] },
        '/scripts/showdown-exclusion.js': { markdownExclusionExt: () => [] },
        '/scripts/util/showdown-patch.js': { addShowdownPatch: () => {} },
        '/scripts/utils.js': {
            escapeHtml: text => String(text),
            escapeRegex: text => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
            canUseNegativeLookbehind: () => true,
            getStringHash: simpleHash,
            getCharaFilename: (_chid, opts) => String(opts?.manualAvatarKey ?? '').replace(/\.[^/.]+$/, ''),
            timestampToMoment: value => ({ valueOf: () => Date.parse(value) || 0 }),
        },
        '/scripts/reasoning.js': {
            extractReasoningFromData: (data, opts) => {
                calls.extractReasoningFromData.push(opts);
                return data?.choices?.[0]?.message?.reasoning ?? '';
            },
            extractReasoningSignatureFromData: (data, opts) => {
                calls.extractReasoningSignatureFromData.push(opts);
                return data?.choices?.[0]?.message?.signature ?? null;
            },
        },
        '/scripts/sse-stream.js': { default: createFakeSseStream() },
        '/scripts/constants.js': {
            inject_ids: {
                DEPTH_PROMPT: 'DEPTH_PROMPT',
                CUSTOM_WI_DEPTH_ROLE: (depth, role) => `customDepthWI_${depth}_${role}`,
                CUSTOM_WI_OUTLET: key => `customWIOutlet_${key}`,
            },
            IGNORE_SYMBOL: Symbol('ignore'),
            MEDIA_DISPLAY: { LIST: 1 },
        },
        '/scripts/extensions.js': { extension_settings: { regex: [], variables: { global: { g: '1' } }, note: {} } },
        '/scripts/personas.js': { user_avatar: 'user.png' },
        '/scripts/preset-manager.js': { getPresetManager: () => ({ apiId: 'openai', readPresetExtensionField: () => [] }) },
        '/scripts/tokenizers.js': { getTokenizerModel: () => 'gpt-4o' },
        '/scripts/authors-note.js': {
            NOTE_MODULE_NAME: '2_floating_prompt',
            metadata_keys: { prompt: 'note_prompt', interval: 'note_interval', depth: 'note_depth', position: 'note_position', role: 'note_role' },
        },
        '/scripts/util/host-identity.js': {
            hostPlatform: () => 'windows',
            isMobileHost: () => false,
            isDesktopHost: () => true,
        },
        '/tauri/main/services/lifecycle/lifecycle-flush-service.js': {
            registerLifecycleFlushHandler: (_id, handler) => {
                calls.registeredFlushHandler = handler;
                return () => { calls.unregisteredFlushHandler = true; };
            },
        },
    };

    const merged = { ...baseModules, ...overrides };
    const contracts = createTtContracts({
        loadModule: async modulePath => {
            if (!Object.hasOwn(merged, modulePath)) throw new Error(`Missing mock module ${modulePath}`);
            return merged[modulePath];
        },
    });
    return { contracts, modules: merged, calls };
}

test('S1 世界书：去重顺序、structuredClone 隔离、装饰器、timedWorldInfo 只读快照、角色过滤、选择性逻辑、包容组、预算递归与 outlet 倒序', async () => {
    const names = collectTargetWorldNames({
        globalWorlds: ['Shared', 'GlobalOnly'],
        chatWorld: 'Shared',
        personaWorld: 'PersonaBook',
        characterCard: { data: { extensions: { world: 'CharBook' } } },
        charLore: [{ name: 'alice', extraBooks: ['PersonaBook', 'ExtraChar'] }],
        charaFilename: 'alice',
    });
    assert.deepEqual(names.global, ['Shared', 'GlobalOnly']);
    assert.deepEqual(names.chat, []);
    assert.deepEqual(names.persona, ['PersonaBook']);
    assert.deepEqual(names.character, ['CharBook', 'ExtraChar']);

    assert.deepEqual(parseWorldInfoDecorators('@@activate\n正文'), [['@@activate'], '正文']);
    assert.deepEqual(parseWorldInfoDecorators('@@unknown\n@@@activate\n回退正文'), [['@@activate'], '回退正文']);
    assert.deepEqual(parseWorldInfoDecorators('@@dont_activate\n不会激活'), [['@@dont_activate'], '不会激活']);

    const sharedRawBook = {
        entries: {
            0: { uid: 0, key: ['龙'], content: '@@activate\n龙之契约', order: 20, position: WI_POSITION.BEFORE },
            1: { uid: 1, key: ['禁止'], content: '@@dont_activate\n禁止条目', order: 99, position: WI_POSITION.BEFORE },
            2: { uid: 2, key: ['剑'], keysecondary: ['冰', '火'], selective: true, selectiveLogic: WI_LOGIC.AND_ALL, content: '冰火剑', order: 10, position: WI_POSITION.BEFORE },
            3: { uid: 3, key: ['剑'], content: '低优先级同组', order: 5, group: 'weapon', groupWeight: 10, position: WI_POSITION.AFTER },
            4: { uid: 4, key: ['剑'], content: '覆盖同组胜出', order: 50, group: 'weapon', groupOverride: true, position: WI_POSITION.AFTER },
            5: { uid: 5, key: ['龙'], content: '需要角色过滤排除', order: 30, characterFilter: { isExclude: true, names: ['alice'] }, position: WI_POSITION.BEFORE },
            6: { uid: 6, key: ['深度为零'], scanDepth: 0, content: '不应被扫描', order: 30, position: WI_POSITION.BEFORE },
            7: { uid: 7, key: ['龙'], content: '延时未到', delay: 5, order: 30, position: WI_POSITION.BEFORE },
            8: { uid: 8, key: ['契约'], delayUntilRecursion: 1, content: '递归唤醒词条', order: 15, position: WI_POSITION.AT_DEPTH, depth: 2, role: 0 },
            9: { uid: 9, key: ['龙'], content: '出口高序', order: 100, position: WI_POSITION.OUTLET, outletName: 'lore' },
            10: { uid: 10, key: ['龙'], content: '出口低序', order: 10, position: WI_POSITION.OUTLET, outletName: 'lore' },
            11: { uid: 11, key: ['超预算'], content: '超预算被跳过', order: 1, position: WI_POSITION.BEFORE },
            12: { uid: 12, key: ['超预算'], ignoreBudget: true, content: '忽略预算仍保留', order: 0, position: WI_POSITION.BEFORE },
            13: { uid: 13, key: ['粘性词'], content: '粘性常驻', sticky: 3, order: 25, position: WI_POSITION.AN_TOP },
            14: { uid: 14, key: ['龙'], content: '冷却中被抑制', cooldown: 3, order: 25, position: WI_POSITION.AN_BOTTOM },
        },
    };
    let loadCount = 0;
    const loadBook = createTtWorldBookLoader(async () => { loadCount++; return sharedRawBook; });
    const cloneA = await loadBook('Shared');
    cloneA.entries[0].content = 'MUTATED';
    const cloneB = await loadBook('Shared');
    assert.equal(loadCount, 1);
    assert.equal(cloneB.entries[0].content, '@@activate\n龙之契约');
    assert.equal(sharedRawBook.entries[0].content, '@@activate\n龙之契约');

    const { uid: stickyUid, ...stickyRest } = sharedRawBook.entries[13];
    const stickyEntry = { uid: stickyUid, world: 'Shared', ...stickyRest, decorators: [], content: '粘性常驻' };
    const stickyHash = simpleHash(JSON.stringify(stickyEntry));
    const { uid: cooldownUid, ...cooldownRest } = sharedRawBook.entries[14];
    const cooldownEntry = { uid: cooldownUid, world: 'Shared', ...cooldownRest, decorators: [], content: '冷却中被抑制' };
    const cooldownHash = simpleHash(JSON.stringify(cooldownEntry));
    const timedWorldInfo = {
        sticky: { 'Shared.13': { hash: stickyHash, start: 0, end: 5, protected: true } },
        cooldown: { 'Shared.14': { hash: cooldownHash, start: 0, end: 5, protected: true } },
    };
    const originalTimedSnapshot = structuredClone(timedWorldInfo);

    const result = await scanTtWorldInfo({
        chat: ['这里有龙、剑、冰、火、深度为零'],
        maxContext: 400,
        globalScanData: { trigger: 'normal' },
        settings: {
            world_info_depth: 2,
            world_info_budget: 25,
            world_info_budget_cap: 80,
            world_info_recursive: true,
            world_info_character_strategy: WI_STRATEGY.CHARACTER_FIRST,
        },
        booksByScope: { global: ['Shared'], chat: [], persona: [], character: [] },
        loadBook,
        timedWorldInfo,
        countTextTokens: async text => text.includes('超预算被跳过') ? 500 : 5,
        getStringHash: simpleHash,
        charaFilename: 'alice',
        characterTags: ['fantasy'],
        random: () => 0.1,
    });

    assert.deepEqual(timedWorldInfo, originalTimedSnapshot);
    assert.match(result.worldInfoBefore, /龙之契约/);
    assert.match(result.worldInfoBefore, /冰火剑/);
    assert.doesNotMatch(result.worldInfoBefore, /禁止条目|角色过滤|不应被扫描|延时未到/);
    assert.equal(result.worldInfoAfter, '覆盖同组胜出');
    assert.deepEqual(result.anBefore, ['粘性常驻']);
    assert.deepEqual(result.anAfter, []);
    assert.deepEqual(result.worldInfoDepth, [{ depth: 2, role: 0, entries: ['递归唤醒词条'] }]);
    assert.deepEqual(result.outletEntries.lore, ['出口高序', '出口低序']);

    const overflowResult = await scanTtWorldInfo({
        chat: ['超预算'],
        maxContext: 400,
        globalScanData: { trigger: 'normal' },
        settings: { world_info_depth: 2, world_info_budget: 25, world_info_budget_cap: 80 },
        booksByScope: { global: ['Shared'], chat: [], persona: [], character: [] },
        loadBook,
        countTextTokens: async text => text.includes('超预算被跳过') ? 500 : 5,
        getStringHash: simpleHash,
        charaFilename: 'alice',
    });
    assert.doesNotMatch(overflowResult.worldInfoBefore, /超预算被跳过/);
    assert.match(overflowResult.worldInfoBefore, /忽略预算仍保留/);
});

test('S4 宏单工作区、隔离正则 NONE/RAW/ESCAPED/gatedReplace、作者注释与示例对话', async () => {
    const macroSystem = {
        captureContext: () => ({ engine: 'new', now: 123456 }),
        evaluateWithContext: (text, context, options = {}) => {
            const post = typeof options.postProcessFn === 'function' ? options.postProcessFn : (v => v);
            return String(text).replace(/\{\{(char|user|localvar)\}\}/g, (_m, k) => {
                if (k === 'char') return post(context.names.char);
                if (k === 'user') return post(context.names.user);
                return post(String(context.variables.local.mood ?? ''));
            });
        },
    };
    const session = createTtMacroSession({
        macros: macroSystem,
        environment: {
            noChat: false,
            character: { name: 'A.B(C)' },
            characterCard: { name: 'A.B(C)', description: '描述 {{char}} {{localvar}}', data: { extensions: { depth_prompt: { prompt: '深度 {{user}}', depth: 3, role: 'system' } } } },
            tavern: { name1: '旅人', settings: { openai_max_context: 4096, openai_max_tokens: 512 }, power: { persona_description: '人格描述', persona_description_position: 4, persona_description_depth: 2 }, extensionSettings: { variables: { global: { g: 'ok' } } } },
        },
        resolved: {
            chatId: 'c1',
            messages: [{ is_user: true, mes: 'hi' }],
            metadata: { variables: { mood: 'happy' } },
            variables: { stat: 1 },
            persona: { name: '旅人', power: {} },
        },
        templateHost: {
            prepareContext: async env => env,
            evalTemplate: async (src, ctx) => src.replace('<%= v %>', String(ctx.getvar?.('stat') ?? 'ok')),
        },
    });

    assert.ok(session.context.extra[TEAHOUSE_MACRO_SESSION_KEY]);
    const fields = session.readCardFields();
    assert.equal(fields.description, '描述 A.B(C) happy');
    session.variables.local.mood = 'calm';
    assert.equal(session.evaluate('{{localvar}}'), 'calm');

    let gatedUsed = 0;
    const reqRegex = createTtRequestRegexEngine({
        SCRIPT_TYPES: { GLOBAL: 0 },
        regex_placement: { AI_OUTPUT: 2 },
        substitute_find_regex: SUBSTITUTE_FIND_REGEX,
        getCurrentPresetAPI: () => 'openai',
        getCurrentPresetName: () => 'p',
        getScriptsByType: () => [],
        gatedReplace: (text, regex, replacer) => { gatedUsed++; return text.replace(regex, replacer); },
    }, session.evaluate);

    const escapedResult = reqRegex.runRegexScript({
        findRegex: '/{{char}}:(?<word>\\w+)/g',
        replaceString: '[$<word>|{{user}}]',
        substituteRegex: SUBSTITUTE_FIND_REGEX.ESCAPED,
        trimStrings: ['bad'],
    }, 'A.B(C):badgood AXBC:nope');
    assert.equal(escapedResult, '[good|旅人] AXBC:nope');
    assert.equal(gatedUsed, 1);

    const rawResult = reqRegex.runRegexScript({
        findRegex: '/{{user}}/g',
        replaceString: '{{match}}!',
        substituteRegex: SUBSTITUTE_FIND_REGEX.RAW,
    }, '旅人');
    assert.equal(rawResult, '旅人!');

    const dispRegex = createTtDisplayRegexEngine({
        SCRIPT_TYPES: {},
        regex_placement: {},
        getCurrentPresetAPI: () => '',
        getCurrentPresetName: () => '',
        getScriptsByType: () => [],
    }, { characterName: '默认角色', userName: '旅人' });
    assert.equal(
        dispRegex.runRegexScript({ findRegex: '/x/', replaceString: '{{char}}-{{user}}' }, 'x', { characterOverride: '指定角色' }),
        '指定角色-旅人',
    );

    const note = computeTtAuthorsNote({
        metadata: { note_prompt: '聊天注释', note_interval: 1, note_depth: 3, note_position: 1, note_role: 0 },
        extensionSettings: { note: { chara: [{ name: 'alice', useChara: true, position: 1, prompt: '角色前置注释' }] } },
        chat: [{ is_user: true, mes: 'hi' }],
        characterAvatar: 'alice.png',
    });
    assert.equal(note.shouldWIAddPrompt, true);
    assert.equal(note.promptEntry.value, '角色前置注释\n聊天注释');

    const extPrompts = { [note.moduleName]: note.promptEntry };
    applyTtDepthPrompt(extPrompts, { card: { data: { extensions: { depth_prompt: { depth: 3, role: 'user' } } } }, charDepthPrompt: '深度指令' });
    assert.equal(extPrompts.DEPTH_PROMPT.depth, 3);
    assert.equal(extPrompts.DEPTH_PROMPT.role, 1);

    applyTtPersonaAndAnWorldInfo(extPrompts, {
        power: { persona_description: '深度人格', persona_description_position: 4, persona_description_depth: 2, persona_description_role: 0 },
        note,
        anBefore: ['前置WI'],
        anAfter: ['后置WI'],
    });
    assert.equal(extPrompts['2_floating_prompt'].value, '前置WI\n角色前置注释\n聊天注释\n后置WI');
    assert.equal(extPrompts.PERSONA_DESCRIPTION.value, '深度人格');

    const examples = buildTtMessageExamples({
        mesExamples: '<START>\n原示例',
        worldInfoExamples: [
            { position: 0, content: '前插 {{char}}' },
            { position: 1, content: '后插 {{user}}' },
        ],
        anchorBefore: 0,
        evaluate: session.evaluate,
        parseExampleIntoIndividual: (block, _g, ctx) => [{ name: ctx.name2, content: block.trim() }],
        name1: '旅人',
        name2: 'A.B(C)',
    });
    assert.equal(examples.length, 3);
    assert.match(examples[0][0].content, /前插 A\.B\(C\)/);
    assert.match(examples[1][0].content, /原示例/);
    assert.match(examples[2][0].content, /后插 旅人/);
});

test('S4 存储层：单队列串行化、超时后同目标迟到写入阻塞、写前校验、备份失败仅告警、损坏自动恢复与 Web Host 只读降级', async () => {
    const store = new Map();
    const warnings = [];
    let uploadCalls = [];
    let releaseSlowUpload = null;
    let failBackup = false;
    let webHostMode = false;

    const fetchImpl = async (url, options = {}) => {
        if (url.startsWith('/user/files/')) {
            const name = url.slice('/user/files/'.length);
            if (!store.has(name)) return new Response('', { status: 404 });
            return new Response(store.get(name), { status: 200 });
        }
        const body = JSON.parse(options.body);
        if (url === '/api/files/upload') {
            uploadCalls.push(body.name);
            if (webHostMode) {
                return new Response('Web Host does not support upload_user_file', { status: 500 });
            }
            if (body.name === 'slow.json' && releaseSlowUpload) {
                const gate = releaseSlowUpload;
                releaseSlowUpload = null;
                await gate.promise;
            }
            if (failBackup && body.name.endsWith('.backup.json')) {
                return new Response('disk busy', { status: 500 });
            }
            store.set(body.name, Buffer.from(body.data, 'base64').toString('utf8'));
            return new Response(JSON.stringify({ path: body.name }), { status: 200 });
        }
        if (url === '/api/files/delete') {
            const name = body.path.replace(/^user\/files\//, '');
            store.delete(name);
            return new Response('{}', { status: 200 });
        }
        return new Response('not found', { status: 404 });
    };

    const storage = createTtStorage({
        getHeaders: () => ({ 'Content-Type': 'application/json' }),
        uuid: () => 'u-1',
        diagnostics: { warn: (op, err) => warnings.push({ op, err }) },
        fetchImpl,
        timeoutMs: 40,
    });

    await assert.rejects(() => storage.files.writeFile(PLAY_HISTORY_INDEX, JSON.stringify({ broken: true })));

    failBackup = true;
    await storage.files.writeValidatedJson('teahouse-manuscripts.json', { version: 1, entries: [] });
    assert.ok(store.has('teahouse-manuscripts.json'));
    assert.ok(warnings.some(item => item.op.includes('更新备份文件')));
    failBackup = false;

    await storage.files.writeValidatedJson('teahouse-manuscripts.json', { version: 1, entries: [{ id: 'm1' }] });
    store.set('teahouse-manuscripts.json', '{corrupted json');
    const recovered = await storage.files.readJsonWithBackup('teahouse-manuscripts.json', v => v);
    assert.deepEqual(recovered, { version: 1, entries: [{ id: 'm1' }] });

    let resolveGate;
    releaseSlowUpload = { promise: new Promise(r => { resolveGate = r; }) };
    await assert.rejects(() => storage.files.writeFile('slow.json', 'v1'), err => err.name === 'TimeoutError');

    let secondResolved = false;
    const secondWrite = storage.files.writeFile('slow.json', 'v2').then(() => { secondResolved = true; });
    await new Promise(r => setTimeout(r, 15));
    assert.equal(secondResolved, false);
    resolveGate();
    await secondWrite;
    assert.equal(secondResolved, true);
    assert.equal(store.get('slow.json'), 'v2');

    webHostMode = true;
    await assert.rejects(() => storage.files.writeFile('any.json', 'x'), err => err.code === 'host_read_only');
    assert.equal(storage.isReadOnly(), true);
    const beforeCalls = uploadCalls.length;
    await assert.rejects(() => storage.files.writeFile('any2.json', 'y'), err => err.code === 'host_read_only');
    assert.equal(uploadCalls.length, beforeCalls);

    const { contracts, calls } = createSyntheticTtModules();
    const lifecycle = await setupTtLifecycle({ contracts, flushPending: storage.flushPending });
    assert.equal(lifecycle.info.platform, 'windows');
    assert.equal(typeof calls.registeredFlushHandler, 'function');
    await calls.registeredFlushHandler();
    await lifecycle.dispose();
    assert.equal(calls.unregisteredFlushHandler, true);
});

test('S3 分词器、无头 PromptManager、工具禁用、TokenBudgetExceeded、独立 API reverse_proxy 隔离、/status、429 重试映射与流式/思考闭包', async () => {
    const tokenRequests = [];
    const tokenCounter = createTtTokenCounter({
        getHeaders: () => ({ 'Content-Type': 'application/json' }),
        model: 'gpt-4o',
        fetchImpl: async (url, init) => {
            const payload = JSON.parse(init.body);
            tokenRequests.push({ url, payload });
            return new Response(JSON.stringify({ token_counts: payload.map(m => String(m.content || '').length + 4), fallback: false }), { status: 200 });
        },
    });
    const firstBatch = await tokenCounter.tokenHandler.countEachAsync([{ role: 'user', content: 'abc' }, { role: 'user', content: 'abc' }]);
    assert.deepEqual(firstBatch, [5, 5]);
    assert.equal(tokenRequests.length, 1);
    assert.equal(tokenRequests[0].payload.length, 1);
    assert.match(tokenRequests[0].url, /\/api\/tokenizers\/openai\/count-batch\?model=gpt-4o$/);

    const connWithKey = getTtCustomApiConnection({ url: 'https://api.example/v1/chat/completions/', key: 'sk-123' });
    assert.deepEqual(connWithKey, {
        chat_completion_source: 'custom',
        custom_api_format: 'openai_compat',
        custom_url: '',
        reverse_proxy: 'https://api.example/v1',
        proxy_password: 'sk-123',
        custom_include_headers: '',
        custom_include_body: '',
        custom_exclude_body: '',
        additional_parameters_by_source: {},
    });
    const connNoKey = getTtCustomApiConnection({ url: 'https://api.example/v1', key: '' });
    assert.equal(connNoKey.proxy_password, '');

    const ctx = () => ({
        name1: '旅人',
        characterId: 0,
        characters: [{ avatar: 'alice.png', name: 'Alice', description: 'Desc', data: {} }],
        eventSource: { on() {}, removeListener() {}, emit: async () => {} },
        eventTypes: {},
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        extractMessageFromData: data => data?.choices?.[0]?.message?.content ?? '',
        uuidv4: () => 'uuid-1',
    });

    await assert.rejects(
        () => fetchTtCustomApiModels(ctx(), { url: 'https://api.example/v1', key: '' }, undefined, {
            fetchImpl: async () => new Response(JSON.stringify({ cancelled: true, data: [] }), { status: 200 }),
        }),
        err => err instanceof PlaygroundError && err.code === 'custom_api_cancelled',
    );
    await assert.rejects(
        () => fetchTtCustomApiModels(ctx(), { url: 'https://api.example/v1', key: '' }, undefined, {
            fetchImpl: async () => new Response(JSON.stringify({ error: true, message: '密钥无效' }), { status: 200 }),
        }),
        err => err instanceof PlaygroundError && err.code === 'custom_api_status_error' && /密钥无效/.test(err.message),
    );
    const models = await fetchTtCustomApiModels(ctx(), { url: 'https://api.example/v1', key: 'k' }, undefined, {
        fetchImpl: async () => new Response(JSON.stringify({ data: [{ id: 'm-b' }, { id: 'm-a' }, { id: 'm-b' }] }), { status: 200 }),
    });
    assert.deepEqual(models, ['m-a', 'm-b']);

    const { contracts, modules, calls } = createSyntheticTtModules();
    const globalMgr = createTtHeadlessPromptManager(modules['/scripts/PromptManager.js'].PromptManager, {
        settings: {},
        activeCharacter: { id: 0, name: 'Alice' },
        configuration: { promptOrder: { strategy: 'global', dummyId: 100001 } },
        substitute: text => text,
    });
    assert.equal(globalMgr.activeCharacter.id, 100001);
    assert.equal(calls.promptManagerInit, 0);

    let capturedSentBody = null;
    let mockResponseMode = 'nonstream-429';
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
        if (String(url).startsWith('/api/tokenizers/openai/count-batch')) {
            const list = JSON.parse(init.body);
            return new Response(JSON.stringify({ token_counts: list.map(() => 6), fallback: false }), { status: 200 });
        }
        if (String(url).startsWith('/api/backends/chat-completions/bias')) {
            return new Response(JSON.stringify({ 101: -5 }), { status: 200 });
        }
        if (url === '/api/backends/chat-completions/generate') {
            capturedSentBody = JSON.parse(init.body);
            if (mockResponseMode === 'nonstream-429') {
                return new Response(JSON.stringify({ error: { message: 'OpenAI endpoint failed with status 429: rate limit' } }), {
                    status: 502,
                    headers: { 'content-type': 'application/json' },
                });
            }
            if (mockResponseMode === 'stream-429-early') {
                const body = new ReadableStream({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode('event: error\ndata: {"error":{"message":"Claude endpoint failed with status 429: overloaded"}}\n\n'));
                        controller.close();
                    },
                });
                return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
            }
            if (mockResponseMode === 'stream-429-after-partial') {
                const body = new ReadableStream({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"半段正文","reasoning":"思路"}}]}\n\n'));
                        controller.enqueue(new TextEncoder().encode('event: error\ndata: {"error":{"message":"Claude endpoint failed with status 429: mid-stream"}}\n\n'));
                        controller.close();
                    },
                });
                return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
            }
            if (mockResponseMode === 'stream-ok') {
                const body = new ReadableStream({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"你好世界","reasoning":"思考中"},"finish_reason":"stop"}]}\n\n'));
                        controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
                        controller.close();
                    },
                });
                return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
            }
        }
        return new Response('{}', { status: 200 });
    };

    try {
        const preparer = createTauriTavernPreparer(ctx, { contracts, fetchImpl: globalThis.fetch });
        await preparer.ready();

        const baseEnv = () => ({
            independent: true,
            noChat: true,
            character: { avatar: 'alice.png', name: 'Alice' },
            characterCard: { avatar: 'alice.png', name: 'Alice', description: '角色描述', data: {} },
            context: { chatId: '', characterName: 'Alice' },
            api: { mode: 'custom', url: 'https://custom.example/v1/chat/completions', key: '', model: 'my-model' },
            playPrompt: '顶部规则',
            playPromptPosition: 'start',
            continuation: { mode: 'prompt', prompt: '续写：{{lastChatMessage}}', sendReasoning: false },
            tavern: {
                settings: {
                    chat_completion_source: 'claude',
                    custom_api_format: 'claude_messages',
                    opencode_api_format: 'gemini',
                    secret_id: 'main-secret-123',
                    additional_parameters_by_source: { custom: { extra: 1 } },
                    openai_max_context: 4096,
                    openai_max_tokens: 512,
                    temp_openai: 0.7,
                    top_p_openai: 0.9,
                    omitted_params: ['top_p'],
                    bias_preset_selected: 'b1',
                    bias_presets: { b1: [{ text: 'bad', value: -5 }] },
                    assistant_prefill: 'ShouldBeStrippedOnContinue',
                    squash_system_messages: false,
                },
                power: { request_token_probabilities: true },
                name1: '旅人',
                name2: 'Alice',
                model: 'claude-3-7',
            },
            chat: [],
            ignoredMessages: [],
            unfinishedMessageId: -1,
            characterId: 0,
            sourceCharacterId: 0,
        });

        const reqContinue = await preparer({
            prompt: '主问题',
            continueMessage: '已有上文',
            environment: baseEnv(),
            signal: new AbortController().signal,
        });

        assert.equal(calls.promptManagerInit, 0);
        const lastGenCall = calls.createGenerationParameters.at(-1);
        assert.equal(lastGenCall.type, 'continue');
        assert.equal(lastGenCall.options.allowToolCalls, false);
        assert.equal(lastGenCall.options.toolData, null);
        assert.equal(lastGenCall.options.hasMacroContext, true);

        mockResponseMode = 'stream-ok';
        const reply = await reqContinue.send({ signal: new AbortController().signal, resultId: 'r-ok' });
        assert.equal(reply, '已有上文你好世界');
        assert.equal(capturedSentBody.type, 'quiet');
        assert.equal(capturedSentBody.chat_completion_source, 'custom');
        assert.equal(capturedSentBody.custom_api_format, 'openai_compat');
        assert.equal(capturedSentBody.custom_url, '');
        assert.equal(capturedSentBody.reverse_proxy, 'https://custom.example/v1');
        assert.equal(capturedSentBody.proxy_password, '');
        assert.equal(capturedSentBody.custom_include_headers, '');
        assert.deepEqual(capturedSentBody.additional_parameters_by_source, {});
        assert.equal('secret_id' in capturedSentBody, false);
        assert.equal('assistant_prefill' in capturedSentBody, false);
        assert.equal('top_p' in capturedSentBody, false);
        assert.deepEqual(capturedSentBody.logit_bias, { 101: -5 });
        assert.equal(capturedSentBody.logprobs, 5);
        assert.equal(capturedSentBody.messages[0].content, '顶部规则');
        assert.equal(calls.getStreamingReply.at(-1).model, 'my-model');
        assert.equal(calls.getStreamingReply.at(-1).customApiFormat, 'openai_compat');

        mockResponseMode = 'nonstream-429';
        await assert.rejects(
            () => reqContinue.send({ signal: new AbortController().signal, resultId: 'r-429-1' }),
            err => err.upstreamStatus === 429,
        );

        mockResponseMode = 'stream-429-early';
        await assert.rejects(
            () => reqContinue.send({ signal: new AbortController().signal, resultId: 'r-429-2' }),
            err => err.upstreamStatus === 429,
        );

        mockResponseMode = 'stream-429-after-partial';
        await assert.rejects(
            () => reqContinue.send({ signal: new AbortController().signal, resultId: 'r-429-3' }),
            err => err.upstreamStatus === undefined,
        );

        const tinyBudgetEnv = baseEnv();
        tinyBudgetEnv.tavern.settings.openai_max_context = 5;
        tinyBudgetEnv.tavern.settings.openai_max_tokens = 4;
        await assert.rejects(
            () => preparer({ prompt: '超出预算', environment: tinyBudgetEnv, signal: new AbortController().signal }),
            err => err instanceof PlaygroundError && err.code === 'token_budget_exceeded',
        );

        const fullAdapter = await createTauriTavernAdapter({
            ctx,
            loadModule: async p => modules[p],
            fetchImpl: globalThis.fetch,
        });
        assert.equal(fullAdapter.degraded, false);
        assert.equal(typeof fullAdapter.prepareRequest, 'function');
        assert.equal(typeof fullAdapter.loadRegex, 'function');
        assert.equal(typeof fullAdapter.fetchModels, 'function');
        await fullAdapter.dispose();
    } finally {
        globalThis.fetch = origFetch;
    }
});

test('回归：{{original}} 覆盖、500/503 重试与空白首包、能力判定传参、无头 PromptManager 清理顺序与非独立空指针保护', async () => {
    const capabilitySettingsCalls = [];
    const { contracts, modules, calls } = createSyntheticTtModules();
    modules['/scripts/openai.js'].isReasoningSignatureSupported = settings => {
        capabilitySettingsCalls.push({ fn: 'reasoning', source: settings?.chat_completion_source, format: settings?.custom_api_format });
        return settings?.chat_completion_source === 'makersuite';
    };
    modules['/scripts/openai.js'].isImageInliningSupported = settings => {
        capabilitySettingsCalls.push({ fn: 'image', source: settings?.chat_completion_source });
        return Boolean(settings?.media_inlining);
    };
    modules['/scripts/openai.js'].isVideoInliningSupported = settings => {
        capabilitySettingsCalls.push({ fn: 'video', source: settings?.chat_completion_source });
        return false;
    };
    modules['/scripts/openai.js'].isAudioInliningSupported = settings => {
        capabilitySettingsCalls.push({ fn: 'audio', source: settings?.chat_completion_source });
        return false;
    };

    const mgr = createTtHeadlessPromptManager(modules['/scripts/PromptManager.js'].PromptManager, {
        settings: {
            prompts: [{ identifier: 'main', role: 'system', content: 'Main' }],
            prompt_order: [{ character_id: 7, order: [{ identifier: 'main', enabled: true }, { identifier: 'orphan', enabled: true }] }],
        },
        activeCharacter: { id: 7, name: 'Alice' },
        configuration: { promptOrder: { strategy: 'character', dummyId: 100001 } },
        substitute: text => text,
    });
    assert.equal(calls.promptManagerSanitizeActiveCharacter?.id, 7);
    assert.deepEqual(mgr.serviceSettings.prompt_order[0].order, [{ identifier: 'main', enabled: true }]);

    const ctx = () => ({
        name1: '旅人',
        characterId: 0,
        characters: [{ avatar: 'alice.png', name: 'Alice', description: 'Desc', data: {} }],
        eventSource: { on() {}, removeListener() {}, emit: async () => {} },
        eventTypes: {},
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        extractMessageFromData: data => data?.choices?.[0]?.message?.content ?? '',
        uuidv4: () => 'uuid-reg',
    });

    let capturedBody = null;
    let mode = 'ok';
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
        if (String(url).startsWith('/api/tokenizers/openai/count-batch')) {
            const list = JSON.parse(init.body);
            return new Response(JSON.stringify({ token_counts: list.map(() => 6), fallback: false }), { status: 200 });
        }
        if (url === '/api/backends/chat-completions/generate') {
            capturedBody = JSON.parse(init.body);
            if (mode === 'nonstream-500') {
                return new Response(JSON.stringify({ error: { message: 'OpenAI endpoint failed with status 500: internal error' } }), {
                    status: 502,
                    headers: { 'content-type': 'application/json' },
                });
            }
            if (mode === 'stream-whitespace-503') {
                const body = new ReadableStream({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"\\n  "}}]}\n\n'));
                        controller.enqueue(new TextEncoder().encode('event: error\ndata: {"error":{"message":"Claude endpoint failed with status 503: unavailable"}}\n\n'));
                        controller.close();
                    },
                });
                return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
            }
            if (mode === 'stream-body-503') {
                const body = new ReadableStream({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"正文"}}]}\n\n'));
                        controller.enqueue(new TextEncoder().encode('event: error\ndata: {"error":{"message":"Claude endpoint failed with status 503: mid-stream"}}\n\n'));
                        controller.close();
                    },
                });
                return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
            }
            const body = new ReadableStream({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
                    controller.close();
                },
            });
            return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        return new Response('{}', { status: 200 });
    };

    try {
        const preparer = createTauriTavernPreparer(ctx, { contracts, fetchImpl: globalThis.fetch });
        await preparer.ready();
        const env = {
            independent: true,
            noChat: true,
            character: { avatar: 'alice.png', name: 'Alice' },
            characterCard: {
                avatar: 'alice.png',
                name: 'Alice',
                data: {
                    system_prompt: '{{original}}\n[角色专属系统段]',
                    post_history_instructions: '{{original}}\n[角色专属破限段]',
                },
            },
            context: { chatId: '', characterName: 'Alice' },
            api: { mode: 'custom', url: 'https://custom.example/v1', key: 'k', model: 'custom-m' },
            tavern: {
                settings: {
                    chat_completion_source: 'makersuite',
                    media_inlining: false,
                    openai_max_context: 4096,
                    openai_max_tokens: 512,
                },
                power: { prefer_character_prompt: true, prefer_character_jailbreak: true },
                name1: '旅人',
                name2: 'Alice',
                model: 'gemini-2.5-pro',
            },
            chat: [],
            ignoredMessages: [],
            unfinishedMessageId: -1,
            characterId: 0,
            sourceCharacterId: 0,
        };
        const req = await preparer({ prompt: '测试', environment: env, signal: new AbortController().signal });
        assert.equal(env.tavern.reasoningSignatureSupported, false);
        assert.ok(capabilitySettingsCalls.some(item => item.fn === 'reasoning' && item.source === 'custom' && item.format === 'openai_compat'));

        mode = 'ok';
        await req.send({ signal: new AbortController().signal, resultId: 'r-orig' });
        const sysContents = capturedBody.messages.map(m => m.content).join('\n---\n');
        assert.match(sysContents, /Main Alice\n\[角色专属系统段\]/);
        assert.match(sysContents, /JB Base\n\[角色专属破限段\]/);

        mode = 'nonstream-500';
        await assert.rejects(
            () => req.send({ signal: new AbortController().signal, resultId: 'r-500' }),
            err => err.upstreamStatus === 500,
        );
        mode = 'stream-whitespace-503';
        await assert.rejects(
            () => req.send({ signal: new AbortController().signal, resultId: 'r-503-ws' }),
            err => err.upstreamStatus === 503,
        );
        mode = 'stream-body-503';
        await assert.rejects(
            () => req.send({ signal: new AbortController().signal, resultId: 'r-503-body' }),
            err => err.upstreamStatus === undefined,
        );

        const [presetMessages] = await preparePlayPreset(ctx(), {
            openai: { ...modules['/scripts/openai.js'], promptManager: null },
            core: modules['/script.js'],
            persona: modules['/scripts/power-user.js'],
            constants: modules['/scripts/constants.js'],
        }, {
            independent: false,
            characterCard: { name: 'Alice' },
            sourceCharacterId: 0,
            tavern: {
                settings: { openai_max_context: 4096, openai_max_tokens: 512 },
                power: {},
                name1: '旅人',
                name2: 'Alice',
                model: 'gpt-4o',
                promptManagerConfiguration: { promptOrder: { strategy: 'character', dummyId: 100001 } },
            },
        }, {
            name2: 'Alice',
            charDescription: '',
            charPersonality: '',
            scenario: '',
            personaDescription: '',
            worldInfoBefore: '',
            worldInfoAfter: '',
            extensionPrompts: {},
            bias: '',
            type: 'normal',
            history: [],
            messageExamples: [],
            toolsData: {},
            createMessages: () => ({
                create: async (role, content, id) => ({ role, content, identifier: id, tokens: 1, getMessage: () => ({ role, content }) }),
                count: async () => 1,
                fromPrompt: async p => ({ role: p.role, content: p.content, identifier: p.identifier, tokens: 1, getMessage: () => ({ role: p.role, content: p.content }) }),
            }),
            createManager: ({ settings, activeCharacter, configuration, substitute }) =>
                createTtHeadlessPromptManager(modules['/scripts/PromptManager.js'].PromptManager, { settings, activeCharacter, configuration, substitute }),
            substitute: text => text || '',
            emitPromptReady: async () => {},
        });
        assert.ok(Array.isArray(presetMessages));
    } finally {
        globalThis.fetch = origFetch;
    }
});

test('回归：存储瞬时错误不回退旧备份、写超时读写等待、桌面 500 不误锁只读', async () => {
    const store = new Map([
        ['teahouse-manuscripts.json', JSON.stringify({ rev: 5 })],
        ['teahouse-manuscripts.backup.json', JSON.stringify({ rev: 2 })],
    ]);
    let failPrimaryWith500 = true;
    let releaseSlowWrite = null;
    let desktopUnsupported500 = false;
    const events = [];

    const fetchImpl = async (url, options = {}) => {
        if (url === '/user/files/teahouse-manuscripts.json') {
            if (failPrimaryWith500) return new Response('temporary 500', { status: 500 });
            return new Response(store.get('teahouse-manuscripts.json'), { status: 200 });
        }
        if (url.startsWith('/user/files/')) {
            const name = url.slice('/user/files/'.length);
            events.push(`read:${name}`);
            if (!store.has(name)) return new Response('', { status: 404 });
            return new Response(store.get(name), { status: 200 });
        }
        if (url === '/api/files/upload') {
            const body = JSON.parse(options.body);
            if (desktopUnsupported500) {
                return new Response('filesystem unsupported feature on mount', { status: 500 });
            }
            if (body.name === 'race.json' && releaseSlowWrite) {
                const gate = releaseSlowWrite;
                releaseSlowWrite = null;
                await gate.promise;
                events.push('write-settled:race.json');
            }
            store.set(body.name, Buffer.from(body.data, 'base64').toString('utf8'));
            return new Response('{}', { status: 200 });
        }
        return new Response('', { status: 404 });
    };

    const storage = createTtStorage({
        getHeaders: () => ({ 'Content-Type': 'application/json' }),
        uuid: () => 'u-reg',
        fetchImpl,
        timeoutMs: 60,
    });

    await assert.rejects(() => storage.files.readJsonWithBackup('teahouse-manuscripts.json', v => v), /HTTP 500/);

    failPrimaryWith500 = false;
    store.set('teahouse-manuscripts.json', '{"rev":');
    const recovered = await storage.files.readJsonWithBackup('teahouse-manuscripts.json', v => v);
    assert.deepEqual(recovered, { rev: 2 });

    let resolveGate;
    releaseSlowWrite = { promise: new Promise(r => { resolveGate = r; }) };
    await assert.rejects(() => storage.files.writeFile('race.json', '{"v":9}'), err => err.name === 'TimeoutError');
    const readPromise = storage.files.readFile('race.json');
    setTimeout(() => resolveGate(), 15);
    assert.equal(await readPromise, '{"v":9}');
    assert.deepEqual(events.slice(-2), ['write-settled:race.json', 'read:race.json']);

    desktopUnsupported500 = true;
    await assert.rejects(() => storage.files.writeFile('desk.json', '{}'), /HTTP 500/);
    assert.equal(storage.isReadOnly(), false);
});

test('回归：嵌套宏替换酒馆助手变量、@@activate 优先于 @@dont_activate 与正则越界捕获组防护', async () => {
    const lodashGet = {
        get: (obj, keyPath) => String(keyPath).split('.').reduce((acc, part) => acc?.[part], obj),
        unescape: value => String(value),
    };
    const entries = new Map([
        ['t1', { id: 't1', title: '剧场1', type: 'preset', body: '体力={{get_message_variable::hp}}, 角色={{char}}', tags: [] }],
    ]);
    const legacyMacros = new Map();
    const fakeCtx = {
        powerUserSettings: { experimental_macro_engine: false },
        eventSource: { on() {} },
        eventTypes: { GENERATION_STARTED: 's', GENERATION_AFTER_COMMANDS: 'a', GENERATION_ENDED: 'e', GENERATION_STOPPED: 'st' },
        registerMacro: (name, fn) => legacyMacros.set(name, fn),
        substituteParams: text => text,
    };
    await registerTheatreGeneration(() => fakeCtx, { settings: { enabled: true, showGore: false, favorites: {} }, entries }, Promise.resolve(), () => {});

    const macroSystem = {
        captureContext: () => ({ engine: 'new', now: 1 }),
        evaluateWithContext(text, context) {
            const rawSubstitute = value => macroSystem.evaluateWithContext(value, context);
            const env = { extra: context.extra, functions: { substitute: rawSubstitute } };
            return String(text ?? '').replace(/\{\{(char|description|茶话会小剧场)\}\}/g, (_m, key) => {
                if (key === 'char') return context.names.char;
                if (key === 'description') return rawSubstitute(context.character.description);
                if (key === '茶话会小剧场') return legacyMacros.get('茶话会小剧场')(env);
                return _m;
            });
        },
    };

    const session = createTtMacroSession({
        macros: macroSystem,
        environment: {
            noChat: false,
            character: { name: 'Alice' },
            characterCard: { name: 'Alice', description: '简介HP={{get_message_variable::hp}}' },
            tavern: { name1: '旅人', settings: {}, power: {}, extensionSettings: {} },
        },
        resolved: {
            chatId: 'c1',
            messages: [],
            metadata: { variables: {} },
            variables: { hp: 88 },
            persona: { name: '旅人', power: {} },
        },
        libraries: { _: lodashGet },
    });
    assert.equal(session.evaluate('{{description}}'), '简介HP=88');
    assert.equal(session.evaluate('{{茶话会小剧场}}'), '体力=88, 角色=Alice');

    const wiBook = {
        entries: {
            0: { uid: 0, key: ['none'], content: '@@activate\n@@dont_activate\n双装饰器应激活', order: 10, position: WI_POSITION.BEFORE },
        },
    };
    const wiRes = await scanTtWorldInfo({
        chat: ['无匹配词'],
        maxContext: 400,
        settings: { world_info_depth: 2, world_info_budget: 25 },
        booksByScope: { global: ['B'], chat: [], persona: [], character: [] },
        loadBook: async () => wiBook,
        countTextTokens: async () => 5,
    });
    assert.match(wiRes.worldInfoBefore, /双装饰器应激活/);

    const reqRegex = createTtRequestRegexEngine({
        SCRIPT_TYPES: {},
        regex_placement: {},
        getCurrentPresetAPI: () => '',
        getCurrentPresetName: () => '',
        getScriptsByType: () => [],
    }, text => text);
    assert.equal(
        reqRegex.runRegexScript({ findRegex: '/foo/g', replaceString: '[$0|$1|$2|$9]' }, 'prefix foo suffix'),
        'prefix [foo|||] suffix',
    );
});

test('真实 TT 源码模块契约校验（当提供 TAURITAVERN_SRC_DIR 时执行）', async t => {
    const ttSrcDir = process.env.TAURITAVERN_SRC_DIR;
    if (!ttSrcDir) {
        t.skip('未设置 TAURITAVERN_SRC_DIR');
        return;
    }
    const { prepareWorldInfoEntries } = await import(pathToFileURL(path.join(ttSrcDir, 'src/scripts/world-info-entry-prepare.js')).href);
    const { applyParamOmissions, getEffectiveGenerationSettings } = await import(pathToFileURL(path.join(ttSrcDir, 'src/scripts/tauri/generation-params/omission.js')).href);

    const rawEntry = { uid: 42, key: ['剑'], content: '@@activate\n长剑出鞘', order: 20, sticky: 3, position: WI_POSITION.BEFORE };
    const { uid, ...rest } = structuredClone(rawEntry);
    const [ttPrepared] = prepareWorldInfoEntries([{ uid, world: 'RealBook', ...rest }], parseWorldInfoDecorators, simpleHash);

    const timedWorldInfo = {
        sticky: { 'RealBook.42': { hash: ttPrepared.hash, start: 0, end: 5, protected: true } },
    };
    const result = await scanTtWorldInfo({
        chat: ['完全无关的对话'],
        maxContext: 400,
        settings: { world_info_depth: 2, world_info_budget: 25 },
        booksByScope: { global: ['RealBook'], chat: [], persona: [], character: [] },
        loadBook: async () => ({ entries: { 42: structuredClone(rawEntry) } }),
        timedWorldInfo,
        countTextTokens: async () => 5,
        getStringHash: simpleHash,
    });
    assert.equal(result.activatedEntries.length, 1);
    assert.equal(result.activatedEntries[0].hash, ttPrepared.hash);

    const effective = getEffectiveGenerationSettings({
        temp_openai: 0.7,
        top_p_openai: 0.9,
        extensions: { tauritavern: { omit_params: ['top_p'] } },
    });
    const payload = { temperature: 0.7, top_p: 0.9 };
    applyParamOmissions(payload, effective);
    assert.equal('top_p' in payload, false);
});

test('存储超时与挂起传输：AbortSignal 立即清理且不堵死其他文件写入队列', async () => {
    const store = new Map();
    let hangForever = false;
    let hangWithAbort = false;
    let readWaitMs = 0;

    const storage = createTtStorage({
        getHeaders: () => ({ 'Content-Type': 'application/json' }),
        uuid: () => 'u-timeout',
        timeoutMs: 35,
        fetchImpl: async (url, init = {}) => {
            if (url.startsWith('/user/files/')) {
                const name = url.slice('/user/files/'.length);
                const started = Date.now();
                readWaitMs = Date.now() - started;
                if (!store.has(name)) return new Response('', { status: 404 });
                return new Response(store.get(name), { status: 200 });
            }
            if (url === '/api/files/upload') {
                const body = JSON.parse(init.body);
                if (body.name === 'abortable.json' && hangWithAbort) {
                    return await new Promise((_resolve, reject) => {
                        init.signal?.addEventListener('abort', () => reject(init.signal.reason ?? new DOMException('Aborted', 'AbortError')), { once: true });
                    });
                }
                if (body.name === 'hung.json' && hangForever) {
                    return await new Promise(() => {});
                }
                store.set(body.name, Buffer.from(body.data, 'base64').toString('utf8'));
                return new Response('{}', { status: 200 });
            }
            return new Response('', { status: 404 });
        },
    });

    hangWithAbort = true;
    await assert.rejects(() => storage.files.writeFile('abortable.json', 'a'), err => err.name === 'TimeoutError' || err.name === 'AbortError');
    hangWithAbort = false;
    const readStarted = Date.now();
    assert.equal(await storage.files.readFile('abortable.json'), null);
    assert.ok(Date.now() - readStarted < 30, 'abort 后读盘核实不应再等待一个完整超时周期');
    assert.ok(readWaitMs < 30);

    hangForever = true;
    await assert.rejects(() => storage.files.writeFile('hung.json', 'v1'), err => err.name === 'TimeoutError');
    await assert.rejects(() => storage.files.writeFile('hung.json', 'v2'), err => err.name === 'TimeoutError');
    await storage.files.writeFile('other.json', 'ok');
    assert.equal(store.get('other.json'), 'ok');
});

test('老版本 TT 兼容矩阵：公开 macros 入口、缺省模块降级与旧宏接口明确报错', async () => {
    const publicMacroCtx = {
        macros: {
            captureContext: () => ({ engine: 'new', now: 42 }),
            evaluateWithContext: (text, context) => String(text ?? '').replace(/\{\{char\}\}/g, context.names.char),
        },
    };
    const requestedPaths = [];
    const { modules: baseMods } = createSyntheticTtModules();
    delete baseMods['/scripts/macros/macro-system.js'];
    delete baseMods['/scripts/tauri/generation-params/omission.js'];
    delete baseMods['/scripts/world-info-persistence.js'];
    delete baseMods['/scripts/sse-stream.js'];
    delete baseMods['/scripts/reasoning.js'];
    delete baseMods['/scripts/showdown-underscore.js'];
    delete baseMods['/scripts/tauri/regex/gated-replace.js'];
    baseMods['/scripts/world-info.js'] = {
        ...baseMods['/scripts/world-info.js'],
        loadWorldInfo: async () => ({
            entries: {
                1: { uid: 1, key: ['剑'], content: '旧版世界书词条', order: 10, position: WI_POSITION.BEFORE },
            },
        }),
    };

    const legacyContracts = createTtContracts({
        ctx: () => publicMacroCtx,
        loadModule: async modulePath => {
            requestedPaths.push(modulePath);
            if (!Object.hasOwn(baseMods, modulePath)) throw new Error(`Missing ${modulePath}`);
            return baseMods[modulePath];
        },
    });
    const loadedMacros = await legacyContracts.loadMacros();
    assert.equal(loadedMacros, publicMacroCtx.macros);
    assert.equal(requestedPaths.includes('/scripts/macros/macro-system.js'), false);

    const legacyReasoningOnly = {
        ...baseMods,
        '/scripts/reasoning.js': {
            extractReasoningFromData: data => data?.choices?.[0]?.message?.reasoning ?? '',
        },
    };
    const partialContracts = createTtContracts({
        ctx: () => publicMacroCtx,
        loadModule: async modulePath => {
            if (!Object.hasOwn(legacyReasoningOnly, modulePath)) throw new Error(`Missing ${modulePath}`);
            return legacyReasoningOnly[modulePath];
        },
    });

    let sentPayload = null;
    const fetchImpl = async (url, init) => {
        if (String(url).startsWith('/api/tokenizers/openai/count-batch')) {
            const list = JSON.parse(init.body);
            return new Response(JSON.stringify({ token_counts: list.map(() => 6) }), { status: 200 });
        }
        if (url === '/api/backends/chat-completions/generate') {
            sentPayload = JSON.parse(init.body);
            return new Response(JSON.stringify({
                choices: [{ message: { content: '非流式兼容回复', reasoning: '保留思考' } }],
            }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('{}', { status: 200 });
    };

    const ctx = () => ({
        ...publicMacroCtx,
        name1: '旅人',
        characterId: 0,
        characters: [{ avatar: 'alice.png', name: 'Alice', description: 'Desc', data: {} }],
        eventSource: { on() {}, removeListener() {}, emit: async () => {} },
        eventTypes: {},
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        extractMessageFromData: data => data?.choices?.[0]?.message?.content ?? '',
        uuidv4: () => 'uuid-legacy',
    });

    let adapter;
    const origFetch = globalThis.fetch;
    globalThis.fetch = fetchImpl;
    try {
        adapter = await createTauriTavernAdapter({
            ctx,
            loadModule: async p => {
                if (!Object.hasOwn(baseMods, p)) throw new Error(`Missing ${p}`);
                return baseMods[p];
            },
            fetchImpl,
        });
        assert.equal(adapter.degraded, false);
        assert.ok(adapter.renderer);
        const regexEngine = await adapter.loadRegex({ avatar: 'alice.png', name: 'Alice' });
        assert.equal(regexEngine.runRegexScript({ findRegex: '/a/', replaceString: 'b' }, 'a'), 'b');

        const preparer = createTauriTavernPreparer(ctx, { contracts: partialContracts, fetchImpl });
        const req = await preparer({
            prompt: '拔剑',
            environment: {
                independent: true,
                noChat: true,
                character: { avatar: 'alice.png', name: 'Alice' },
                characterCard: { avatar: 'alice.png', name: 'Alice', data: { extensions: { world: 'LegacyBook' } } },
                context: { chatId: '', characterName: 'Alice' },
                api: { mode: 'custom', url: 'https://custom.example/v1', key: '', model: 'm1' },
                tavern: {
                    settings: { openai_max_context: 4096, openai_max_tokens: 512, omitted_params: ['top_p'] },
                    power: {},
                    name1: '旅人',
                    name2: 'Alice',
                    model: 'm1',
                },
                chat: [],
                ignoredMessages: [],
                unfinishedMessageId: -1,
                characterId: 0,
                sourceCharacterId: 0,
            },
            signal: new AbortController().signal,
        });
        const out = await req.send({ signal: new AbortController().signal, resultId: 'r-legacy' });
        assert.equal(out, '非流式兼容回复');
        assert.equal(sentPayload.stream, false);
        assert.match(sentPayload.messages.map(m => m.content).join('\n'), /旧版世界书词条/);
    } finally {
        globalThis.fetch = origFetch;
        await adapter?.dispose?.();
    }

    const tooOldContracts = createTtContracts({
        ctx: () => ({}),
        loadModule: async () => ({}),
    });
    await assert.rejects(() => tooOldContracts.loadMacros(), /当前 TT 版本宏接口过旧，暂不支持隔离生成/);
});

test('模板展开长度守卫：超限拦截、leadingSystemPrompt 边界、多模态不发送图片 base64 与无模板零额外分词', async () => {
    const tokenizerCalls = [];
    const { contracts } = createSyntheticTtModules();
    const fetchImpl = async (url, init) => {
        if (String(url).startsWith('/api/tokenizers/openai/count-batch')) {
            const list = JSON.parse(init.body);
            tokenizerCalls.push(list);
            return new Response(JSON.stringify({
                token_counts: list.map(m => {
                    const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
                    return Math.ceil(text.length / 2) + 2;
                }),
            }), { status: 200 });
        }
        return new Response('{}', { status: 200 });
    };
    const ctx = () => ({
        name1: '旅人',
        characterId: 0,
        characters: [{ avatar: 'alice.png', name: 'Alice', description: '', data: {} }],
        eventSource: { on() {}, removeListener() {}, emit: async () => {} },
        eventTypes: {},
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        extractMessageFromData: data => data?.choices?.[0]?.message?.content ?? '',
        uuidv4: () => 'uuid-guard',
    });

    let expandedText = 'X'.repeat(40);
    const templateHost = {
        prepareContext: async env => env,
        compileTemplate: src => async () => src.replace('<%= expand %>', expandedText),
    };
    const origLodash = globalThis._;
    globalThis._ = {
        get: (obj, keyPath, def) => String(keyPath).split('.').reduce((acc, k) => acc?.[k], obj) ?? def,
        set: (obj, keyPath, val) => { obj[keyPath] = val; },
        cloneDeep: v => structuredClone(v),
        cloneDeepWith: v => structuredClone(v),
        isPlainObject: v => Boolean(v && typeof v === 'object' && !Array.isArray(v)),
        mergeWith: (a, b) => Object.assign(a, b),
    };
    try {
        const preparer = createTauriTavernPreparer(ctx, { contracts, fetchImpl, templateHost });
        await preparer.ready();

        const makeEnv = ({ maxContext = 80, playPrompt = '', templateEnabled = true } = {}) => ({
            independent: true,
            noChat: true,
            character: { avatar: 'alice.png', name: 'Alice' },
            characterCard: { avatar: 'alice.png', name: 'Alice', data: {} },
            context: { chatId: '', characterName: 'Alice' },
            api: { mode: 'custom', url: 'https://custom.example/v1', key: '', model: 'm1' },
            playPrompt,
            playPromptPosition: 'start',
            tavern: {
                settings: { openai_max_context: maxContext, openai_max_tokens: 10 },
                power: {},
                name1: '旅人',
                name2: 'Alice',
                model: 'm1',
                templateFeatures: { enabled: templateEnabled, generate_enabled: templateEnabled },
            },
            chat: [],
            ignoredMessages: [],
            unfinishedMessageId: -1,
            characterId: 0,
            sourceCharacterId: 0,
        });

        await assert.rejects(
            () => preparer({ prompt: '<%= expand %>', environment: makeEnv({ maxContext: 50, playPrompt: '12345678901234567890' }), signal: new AbortController().signal }),
            err => err instanceof PlaygroundError && err.code === 'token_budget_exceeded',
        );

        const callsBeforePlain = tokenizerCalls.length;
        await preparer({ prompt: '普通无模板输入', environment: makeEnv({ maxContext: 500 }), signal: new AbortController().signal });
        const plainTokenBatches = tokenizerCalls.slice(callsBeforePlain);
        assert.ok(plainTokenBatches.every(batch => !batch.some(m => String(m.content).includes('X'.repeat(20)))));

        const { contracts: mediaContracts } = createSyntheticTtModules();
        const openaiMod = await mediaContracts.loadOpenAI();
        const origCreate = openaiMod.Message.createAsync;
        openaiMod.Message.createAsync = async (role, content, id, th) => {
            const msg = await origCreate(role, content, id, th);
            if (id && id.startsWith('chatHistory-')) {
                msg.content = [
                    { type: 'text', text: content },
                    { type: 'image_url', image_url: { url: 'data:image/png;base64,SECRET_BASE64_IMAGE_DATA' } },
                ];
                msg.tokens += 85;
            }
            return msg;
        };

        const mediaTokenizerCalls = [];
        const mediaFetch = async (url, init) => {
            if (String(url).startsWith('/api/tokenizers/openai/count-batch')) {
                const list = JSON.parse(init.body);
                mediaTokenizerCalls.push(list);
                return new Response(JSON.stringify({
                    token_counts: list.map(m => Math.ceil(String(m.content || '').length / 2) + 2),
                }), { status: 200 });
            }
            return new Response('{}', { status: 200 });
        };
        const mediaPreparer = createTauriTavernPreparer(ctx, { contracts: mediaContracts, fetchImpl: mediaFetch, templateHost });
        expandedText = 'SHORT';
        await mediaPreparer({ prompt: '<%= expand %>', environment: makeEnv({ maxContext: 300 }), signal: new AbortController().signal });
        assert.equal(
            mediaTokenizerCalls.flat().some(m => JSON.stringify(m).includes('SECRET_BASE64_IMAGE_DATA')),
            false,
            '多模态消息不得将图片 base64 发往文本分词接口',
        );

        expandedText = 'X'.repeat(80);
        await assert.rejects(
            () => mediaPreparer({ prompt: '<%= expand %>', environment: makeEnv({ maxContext: 140 }), signal: new AbortController().signal }),
            err => err instanceof PlaygroundError && err.code === 'token_budget_exceeded',
        );
    } finally {
        globalThis._ = origLodash;
    }
});

test('世界书对齐：未 trim 装饰器、零/负权重包容组、消息首尾空白裁剪、countText 无 role/full=true 与超限早停不耗随机数', async () => {
    assert.deepEqual(parseWorldInfoDecorators('  @@activate\n正文'), [[], '  @@activate\n正文']);
    assert.deepEqual(parseWorldInfoDecorators('@@unknown\n@@@activate\n正文'), [['@@activate'], '正文']);

    const tokenPayloads = [];
    const tc = createTtTokenCounter({
        getHeaders: () => ({}),
        model: 'gpt-4o',
        fetchImpl: async (_url, init) => {
            const body = JSON.parse(init.body);
            tokenPayloads.push(body);
            return new Response(JSON.stringify({ token_counts: body.map(() => 10) }), { status: 200 });
        },
    });
    assert.equal(await tc.countText('hello'), 10);
    assert.deepEqual(tokenPayloads[0], [{ content: 'hello' }]);

    let randomCalls = 0;
    let countCalls = 0;
    const negGroupBook = {
        entries: {
            1: { uid: 1, key: ['触发'], content: '负权重A', group: 'neg', groupWeight: -10, order: 30, position: WI_POSITION.BEFORE },
            2: { uid: 2, key: ['触发'], content: '负权重B', group: 'neg', groupWeight: -20, order: 20, position: WI_POSITION.BEFORE },
            3: { uid: 3, key: ['/^\x01触发$/'], content: '首尾空白正则命中', order: 25, position: WI_POSITION.BEFORE },
            4: { uid: 4, key: ['触发'], content: '超预算且带概率的超长内容', useProbability: true, probability: 50, order: 5, position: WI_POSITION.BEFORE },
            5: { uid: 5, key: ['触发'], content: '忽略预算免计数', ignoreBudget: true, order: 1, position: WI_POSITION.BEFORE },
            6: { uid: 6, key: ['触发'], content: '已超预算后应跳过随机骰子', useProbability: true, probability: 50, order: 3, position: WI_POSITION.BEFORE },
        },
    };
    const res = await scanTtWorldInfo({
        chat: ['  触发  '],
        maxContext: 100,
        settings: { world_info_depth: 2, world_info_budget: 25, world_info_budget_cap: 25 },
        booksByScope: { global: ['Neg'], chat: [], persona: [], character: [] },
        loadBook: async () => negGroupBook,
        countTextTokens: async text => {
            countCalls++;
            return text.length;
        },
        random: () => {
            randomCalls++;
            return 0.1;
        },
    });
    assert.match(res.worldInfoBefore, /负权重A/);
    assert.match(res.worldInfoBefore, /负权重B/);
    assert.match(res.worldInfoBefore, /首尾空白正则命中/);
    assert.match(res.worldInfoBefore, /忽略预算免计数/);
    assert.doesNotMatch(res.worldInfoBefore, /超预算且带概率|已超预算后应跳过随机骰子/);
    assert.equal(randomCalls, 2, '包容组 1 次 + 触发超限条 1 次，已超限后条目不消耗 random()');
    assert.equal(countCalls, 4, 'ignoreBudget 与已超限后条目不调用 countTextTokens');
});
