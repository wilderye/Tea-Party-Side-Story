const CHARA_NOTE_POSITION = {
    REPLACE: 0,
    BEFORE: 1,
    AFTER: 2,
};

export function resolveCharaFilename(avatar, getCharaFilename) {
    if (!avatar) return '';
    if (typeof getCharaFilename === 'function') {
        try {
            const value = getCharaFilename(null, { manualAvatarKey: avatar });
            if (value) return value;
        } catch {}
    }
    return String(avatar).replace(/\.[^/.]+$/, '');
}

export function computeTtAuthorsNote({
    metadata = {},
    extensionSettings = {},
    chat = [],
    characterAvatar = '',
    getCharaFilename,
    metadataKeys = {
        prompt: 'note_prompt',
        interval: 'note_interval',
        depth: 'note_depth',
        position: 'note_position',
        role: 'note_role',
    },
    promptTypes = { NONE: -1, IN_PROMPT: 0, IN_CHAT: 1, BEFORE_PROMPT: 2 },
    promptRoles = { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
    noteModuleName = '2_floating_prompt',
}) {
    const noteSettings = extensionSettings?.note ?? {};
    const defaultPrompt = String(noteSettings.default ?? '');
    const basePrompt = metadata[metadataKeys.prompt] !== undefined
        ? String(metadata[metadataKeys.prompt] ?? '')
        : defaultPrompt;
    const position = metadata[metadataKeys.position] ?? noteSettings.defaultPosition ?? promptTypes.IN_CHAT;
    const depth = Number(metadata[metadataKeys.depth] ?? noteSettings.defaultDepth ?? 4);
    const interval = Number(metadata[metadataKeys.interval] ?? noteSettings.defaultInterval ?? 1);
    const role = metadata[metadataKeys.role] ?? noteSettings.defaultRole ?? promptRoles.SYSTEM;
    const scan = Boolean(noteSettings.allowWIScan);

    const filename = resolveCharaFilename(characterAvatar, getCharaFilename);
    const charaEntry = Array.isArray(noteSettings.chara)
        ? noteSettings.chara.find(item => item?.name === filename)
        : null;
    const characterPrompt = String(charaEntry?.prompt ?? '');

    let combined = basePrompt;
    if (charaEntry?.useChara && characterPrompt) {
        if (charaEntry.position === CHARA_NOTE_POSITION.REPLACE) {
            combined = characterPrompt;
        } else if (charaEntry.position === CHARA_NOTE_POSITION.BEFORE) {
            combined = [characterPrompt, basePrompt].filter(Boolean).join('\n');
        } else if (charaEntry.position === CHARA_NOTE_POSITION.AFTER) {
            combined = [basePrompt, characterPrompt].filter(Boolean).join('\n');
        }
    }

    const userMessageCount = interval === 1 ? 1 : chat.filter(message => message.is_user).length;
    const shouldWIAddPrompt = interval > 0 && userMessageCount > 0 && userMessageCount % interval === 0;

    const promptEntry = shouldWIAddPrompt
        ? { value: combined, position, depth, scan, role }
        : { value: '', position: promptTypes.NONE, depth, scan: false, role };

    return {
        moduleName: noteModuleName,
        shouldWIAddPrompt,
        promptEntry,
        position,
        depth,
        role,
        scan,
        macroValues: {
            current: combined,
            character: characterPrompt,
            default: defaultPrompt,
        },
    };
}

export function applyTtDepthPrompt(extensionPrompts, {
    card,
    charDepthPrompt = '',
    allowWIScan = false,
    injectId = 'DEPTH_PROMPT',
    defaultDepth = 4,
    defaultRole = 'system',
    promptTypes = { IN_CHAT: 1 },
    getRoleByName,
}) {
    const config = card?.data?.extensions?.depth_prompt;
    const depth = Number(config?.depth ?? defaultDepth);
    const roleName = config?.role ?? defaultRole;
    const role = typeof getRoleByName === 'function'
        ? getRoleByName(roleName)
        : (roleName === 'user' ? 1 : roleName === 'assistant' ? 2 : 0);
    extensionPrompts[injectId] = {
        value: charDepthPrompt || '',
        position: promptTypes.IN_CHAT,
        depth,
        scan: Boolean(allowWIScan),
        role,
    };
}

export function applyTtPersonaAndAnWorldInfo(extensionPrompts, {
    power = {},
    note,
    anBefore = [],
    anAfter = [],
    personaPositions = { IN_PROMPT: 0, TOP_AN: 2, BOTTOM_AN: 3, AT_DEPTH: 4, NONE: 9 },
    promptTypes = { NONE: -1, IN_PROMPT: 0, IN_CHAT: 1 },
}) {
    const key = note.moduleName;
    if (note.shouldWIAddPrompt) {
        let value = extensionPrompts[key]?.value ?? note.promptEntry.value ?? '';
        const beforeText = Array.isArray(anBefore) ? anBefore.filter(Boolean).join('\n') : String(anBefore || '');
        const afterText = Array.isArray(anAfter) ? anAfter.filter(Boolean).join('\n') : String(anAfter || '');
        if (beforeText) value = `${beforeText}\n${value}`.replace(/^\n+|\n+$/g, '');
        if (afterText) value = `${value}\n${afterText}`.replace(/^\n+|\n+$/g, '');
        if (power.persona_description && [personaPositions.TOP_AN, personaPositions.BOTTOM_AN].includes(power.persona_description_position)) {
            value = power.persona_description_position === personaPositions.TOP_AN
                ? `${power.persona_description}\n${value}`
                : `${value}\n${power.persona_description}`;
        }
        extensionPrompts[key] = {
            value,
            position: note.position,
            depth: note.depth,
            scan: note.scan,
            role: note.role,
        };
    }

    extensionPrompts.PERSONA_DESCRIPTION = {
        value: '',
        position: promptTypes.IN_PROMPT,
        depth: 0,
        scan: false,
        role: 0,
    };
    if (power.persona_description && power.persona_description_position === personaPositions.AT_DEPTH) {
        extensionPrompts.PERSONA_DESCRIPTION = {
            value: power.persona_description,
            position: promptTypes.IN_CHAT,
            depth: Number(power.persona_description_depth ?? 2),
            scan: true,
            role: power.persona_description_role ?? 0,
        };
    }
}
