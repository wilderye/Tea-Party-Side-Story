import { replacePlayVariableMacros } from '../../play-macro-context.js';
import { readPlayHelperVariables } from '../../play-variable-context.js';
import { createPlayTemplateContext } from '../../play-template-context.js';
import { TEAHOUSE_MACRO_SESSION_KEY } from '../../generation.js';

const CHARACTER_STRING_KEYS = [
    'charPrompt',
    'charInstruction',
    'description',
    'personality',
    'scenario',
    'persona',
    'mesExamplesRaw',
    'charDepthPrompt',
    'creatorNotes',
    'firstMessage',
];
const HELPER_VAR_HINT = /\{\{(?:get|format)_(?:message|chat|character|preset|global)_variable/i;

function summarizeChat(messages, metadata, chatId, getStringHash) {
    const list = Array.isArray(messages) ? messages : [];
    const last = list.at(-1);
    const lastUser = [...list].reverse().find(message => message.is_user);
    const lastChar = [...list].reverse().find(message => !message.is_user && !message.is_system);
    const firstIncludedIndex = list.findIndex(message => !message.is_system);
    return {
        lastMessage: last?.mes ?? '',
        lastUserMessage: lastUser?.mes ?? '',
        lastCharMessage: lastChar?.mes ?? '',
        lastMessageId: list.length ? String(list.length - 1) : '',
        lastSwipeId: last ? String((last.swipes?.length ?? 1) - 1) : '',
        currentSwipeId: last ? String(last.swipe_id ?? 0) : '',
        firstIncludedMessageId: firstIncludedIndex >= 0 ? String(firstIncludedIndex) : '',
        firstDisplayedMessageId: '',
        allChatRange: list.length ? `0-${list.length - 1}` : '',
        idHash: metadata?.chat_id_hash ?? (chatId && getStringHash ? getStringHash(String(chatId)) : 0),
        pickRerollSeed: metadata?.pick_reroll_seed ?? null,
        idleDuration: '',
    };
}

function buildCharacterData(environment, resolved) {
    const card = environment.characterCard ?? {};
    const meta = resolved.metadata ?? {};
    const power = environment.tavern.power ?? {};
    const useMeta = !environment.noChat;
    return {
        charPrompt: power.prefer_character_prompt
            ? String((useMeta && meta.system_prompt) || card.data?.system_prompt || '')
            : '',
        charInstruction: power.prefer_character_jailbreak
            ? String(card.data?.post_history_instructions || '')
            : '',
        description: String(card.description ?? card.data?.description ?? ''),
        personality: String(card.personality ?? card.data?.personality ?? ''),
        scenario: String((useMeta && meta.scenario) || card.scenario || card.data?.scenario || ''),
        persona: String(power.persona_description ?? ''),
        mesExamplesRaw: String((useMeta && meta.mes_example) || card.mes_example || card.data?.mes_example || ''),
        version: String(card.data?.character_version ?? ''),
        charDepthPrompt: String(card.data?.extensions?.depth_prompt?.prompt ?? ''),
        creatorNotes: String(card.data?.creator_notes ?? ''),
        firstMessage: String(card.first_mes ?? card.data?.first_mes ?? ''),
        alternateGreetings: structuredClone(card.data?.alternate_greetings ?? []),
        groupCards: [],
        personaPosition: Number(power.persona_description_position ?? 0),
    };
}

export function createTtMacroSession({
    macros,
    environment,
    resolved,
    prompt = '',
    model = '',
    extensionPrompts = {},
    authorsNote = { current: '', character: '', default: '' },
    libraries = {},
    getStringHash,
    signal,
    templateHost = globalThis.EjsTemplate,
    continueOriginal = {},
}) {
    const captured = structuredClone(macros.captureContext());
    const engine = captured?.engine === 'new' || captured?.engine === 'legacy'
        ? captured.engine
        : (environment.tavern.power?.experimental_macro_engine ? 'new' : 'legacy');

    const card = environment.characterCard ?? {};
    const name1 = String(environment.tavern.name1 ?? '');
    const name2 = String(environment.character?.name ?? card.name ?? '');
    const maxContext = Number(environment.tavern.settings?.openai_max_context ?? 0);
    const maxResponse = Number(environment.tavern.settings?.openai_max_tokens ?? 0);

    const sessionVariables = {
        local: structuredClone(resolved.metadata?.variables ?? {}),
        global: structuredClone(environment.tavern.extensionSettings?.variables?.global ?? {}),
        message: structuredClone(resolved.variables ?? {}),
        character: readPlayHelperVariables(card.data?.extensions?.tavern_helper),
        preset: structuredClone(environment.tavern.presetHelper?.variables ?? {}),
    };

    const isolationSession = {
        choices: {},
        texts: {},
        used: new Set(),
        missing: new Set(),
        original: structuredClone(continueOriginal ?? {}),
        resolving: false,
        substitute: text => evaluate(text),
    };

    const rawCharacter = buildCharacterData(environment, resolved);
    const macroContext = {
        ...captured,
        engine,
        now: typeof captured?.now === 'number' ? captured.now : Date.now(),
        bannedWords: [],
        names: {
            user: name1,
            char: name2,
            group: name2,
            groupNotMuted: name2,
            notChar: name1,
        },
        character: structuredClone(rawCharacter),
        system: {
            ...(captured?.system ?? {}),
            api: 'openai',
            model: model || environment.tavern.model || '',
            maxContext,
            maxResponse,
            maxPrompt: Math.max(0, maxContext - maxResponse),
        },
        chat: summarizeChat(resolved.messages, resolved.metadata, resolved.chatId, getStringHash),
        settings: {
            ...(captured?.settings ?? {}),
            instruct: environment.tavern.power?.instruct ?? captured?.settings?.instruct,
            sysprompt: environment.tavern.power?.sysprompt ?? captured?.settings?.sysprompt,
            context: environment.tavern.power?.context ?? captured?.settings?.context,
            reasoning: environment.tavern.power?.reasoning ?? captured?.settings?.reasoning,
            prefer_character_prompt: Boolean(environment.tavern.power?.prefer_character_prompt),
            collapse_newlines: Boolean(environment.tavern.power?.collapse_newlines),
            pin_examples: Boolean(environment.tavern.power?.pin_examples),
            isGroup: false,
            groupNames: [],
            groupNamesNotMuted: [],
        },
        state: {
            ...(captured?.state ?? {}),
            input: String(prompt ?? ''),
        },
        variables: {
            local: sessionVariables.local,
            global: sessionVariables.global,
        },
        extensionPrompts: {},
        extra: {
            ...(captured?.extra ?? {}),
            authorsNote: structuredClone(authorsNote),
            [TEAHOUSE_MACRO_SESSION_KEY]: isolationSession,
        },
    };

    const helperLibraries = {
        _: libraries._ ?? globalThis._,
        YAML: libraries.YAML ?? libraries.yaml,
    };

    function syncExtensionPrompts() {
        const next = {};
        for (const [key, entry] of Object.entries(extensionPrompts)) {
            next[key] = { value: entry?.value ?? '' };
        }
        macroContext.extensionPrompts = next;
    }

    function readHelperScopes() {
        return {
            message: sessionVariables.message,
            chat: sessionVariables.local,
            character: sessionVariables.character,
            preset: sessionVariables.preset,
            global: sessionVariables.global,
        };
    }

    function syncCharacterHelperVars() {
        if (!helperLibraries._) return;
        const scopes = readHelperScopes();
        for (const key of CHARACTER_STRING_KEYS) {
            const raw = rawCharacter[key];
            macroContext.character[key] = raw && HELPER_VAR_HINT.test(raw)
                ? replacePlayVariableMacros(raw, scopes, helperLibraries)
                : raw;
        }
        if (Array.isArray(rawCharacter.alternateGreetings)) {
            macroContext.character.alternateGreetings = rawCharacter.alternateGreetings.map(item =>
                typeof item === 'string' && HELPER_VAR_HINT.test(item)
                    ? replacePlayVariableMacros(item, scopes, helperLibraries)
                    : item,
            );
        }
    }

    function evaluate(text, options = {}) {
        if (typeof text !== 'string' || !text) return text == null ? '' : String(text);
        syncExtensionPrompts();
        syncCharacterHelperVars();
        const withHelperVars = helperLibraries._
            ? replacePlayVariableMacros(text, readHelperScopes(), helperLibraries)
            : text;
        return macros.evaluateWithContext(withHelperVars, macroContext, options);
    }

    function setChat(messages) {
        macroContext.chat = summarizeChat(messages, resolved.metadata, resolved.chatId, getStringHash);
    }

    function setAuthorsNote(nextNote) {
        macroContext.extra.authorsNote = structuredClone(nextNote);
    }

    function mergeInitialVariables(initial) {
        if (initial && typeof initial === 'object') {
            Object.assign(sessionVariables.message, structuredClone(initial));
        }
    }

    const templateResolvedView = {
        get chatId() { return resolved.chatId; },
        get persona() { return resolved.persona; },
        get messages() { return resolved.messages; },
        get metadata() {
            return { ...resolved.metadata, variables: sessionVariables.local };
        },
        get variables() { return sessionVariables.message; },
    };

    const templateEnvView = {
        ...environment,
        tavern: {
            ...environment.tavern,
            get extensionSettings() {
                return {
                    ...(environment.tavern.extensionSettings ?? {}),
                    variables: {
                        ...(environment.tavern.extensionSettings?.variables ?? {}),
                        global: sessionVariables.global,
                    },
                };
            },
        },
    };

    const template = createPlayTemplateContext(
        templateEnvView,
        templateResolvedView,
        { _: helperLibraries._ },
        signal ?? new AbortController().signal,
        templateHost,
    );

    function readCardFields() {
        const raw = rawCharacter;
        const clean = value => evaluate(String(value ?? '').trim()).replace(/\r/g, '');
        const rawTrim = value => String(value ?? '').trim().replace(/\r/g, '');
        return {
            persona: clean(raw.persona),
            description: clean(raw.description),
            personality: clean(raw.personality),
            scenario: clean(raw.scenario),
            mesExamples: clean(raw.mesExamplesRaw),
            system: rawTrim(raw.charPrompt),
            jailbreak: rawTrim(raw.charInstruction),
            charDepthPrompt: clean(raw.charDepthPrompt),
            creatorNotes: clean(raw.creatorNotes),
        };
    }

    return {
        context: macroContext,
        variables: sessionVariables,
        isolationSession,
        evaluate,
        setChat,
        setAuthorsNote,
        mergeInitialVariables,
        readCardFields,
        processTemplate: source => template.process(source),
    };
}
