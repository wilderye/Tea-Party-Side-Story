export const SUBSTITUTE_FIND_REGEX = {
    NONE: 0,
    RAW: 1,
    ESCAPED: 2,
};

export function sanitizeRegexMacro(value) {
    if (!value || typeof value !== 'string') return value;
    return value.replace(/[\n\r\t\v\f\0.^$*+?{}[\]\\/|()]/gs, char => {
        switch (char) {
            case '\n': return '\\n';
            case '\r': return '\\r';
            case '\t': return '\\t';
            case '\v': return '\\v';
            case '\f': return '\\f';
            case '\0': return '\\0';
            default: return `\\${char}`;
        }
    });
}

export function compileRegexFromString(input) {
    if (typeof input !== 'string' || !input) return null;
    try {
        const match = input.match(/(\/?)(.+)\1([a-z]*)/i);
        if (!match) return null;
        if (match[3] && !/^(?!.*?(.).*?\1)[gmisuy]+$/.test(match[3])) {
            return new RegExp(input);
        }
        return new RegExp(match[2], match[3]);
    } catch {
        return null;
    }
}

function resolveFindRegex(script, evaluate) {
    const mode = Number(script.substituteRegex ?? SUBSTITUTE_FIND_REGEX.NONE);
    if (mode === SUBSTITUTE_FIND_REGEX.NONE) return script.findRegex;
    if (mode === SUBSTITUTE_FIND_REGEX.RAW) return evaluate(String(script.findRegex ?? ''));
    if (mode === SUBSTITUTE_FIND_REGEX.ESCAPED) {
        return evaluate(String(script.findRegex ?? ''), { postProcessFn: sanitizeRegexMacro });
    }
    return script.findRegex;
}

function trimCapture(value, trimStrings, evaluate) {
    let result = String(value ?? '');
    for (const item of trimStrings ?? []) {
        const sub = evaluate(String(item ?? ''));
        if (sub) result = result.replaceAll(sub, '');
    }
    return result;
}

export function runIsolatedRegexScript(script, rawString, { evaluate, gatedReplace } = {}) {
    if (!script || script.disabled || !script.findRegex || !rawString) return rawString;
    const findPattern = resolveFindRegex(script, evaluate);
    const regex = compileRegexFromString(findPattern);
    if (!regex) return rawString;
    const replaceTemplate = String(script.replaceString ?? '').replace(/\{\{match\}\}/gi, '$0');
    const replacer = (...args) => {
        const last = args.at(-1);
        const hasGroups = last !== null && typeof last === 'object';
        const groups = hasGroups ? last : null;
        const captureCount = args.length - (hasGroups ? 4 : 3);
        const replaceWithGroups = replaceTemplate.replace(/\$(\d+)|\$<([^>]+)>/g, (_token, num, groupName) => {
            let captured;
            if (num !== undefined) {
                const idx = Number(num);
                if (idx >= 0 && idx <= captureCount) captured = args[idx];
            } else if (groupName !== undefined && groups) {
                captured = groups[groupName];
            }
            if (!captured) return '';
            return trimCapture(captured, script.trimStrings, evaluate);
        });
        return evaluate(replaceWithGroups);
    };
    if (typeof gatedReplace === 'function') {
        return gatedReplace(rawString, regex, replacer);
    }
    return rawString.replace(regex, replacer);
}

export function createTtRequestRegexEngine(baseEngine, evaluate) {
    return {
        SCRIPT_TYPES: baseEngine.SCRIPT_TYPES,
        regex_placement: baseEngine.regex_placement,
        substitute_find_regex: baseEngine.substitute_find_regex ?? SUBSTITUTE_FIND_REGEX,
        getCurrentPresetAPI: () => baseEngine.getCurrentPresetAPI(),
        getCurrentPresetName: () => baseEngine.getCurrentPresetName(),
        getScriptsByType: (type, options) => baseEngine.getScriptsByType(type, options),
        runRegexScript: (script, text) => runIsolatedRegexScript(script, text, {
            evaluate,
            gatedReplace: baseEngine.gatedReplace,
        }),
    };
}

export function createTtDisplayRegexEngine(baseEngine, { characterName = '', userName = '' } = {}) {
    const evaluateDisplayNames = (text, { postProcessFn } = {}) => {
        const transform = value => typeof postProcessFn === 'function' ? postProcessFn(value) : value;
        return String(text ?? '').replace(/\{\{(char|user)\}\}|<(char|user)>/gi, (match, macro, tag) => {
            const key = (macro ?? tag).toLowerCase();
            if (key === 'char') return transform(characterName);
            if (key === 'user') return userName ? transform(userName) : match;
            return match;
        });
    };
    return {
        SCRIPT_TYPES: baseEngine.SCRIPT_TYPES,
        regex_placement: baseEngine.regex_placement,
        substitute_find_regex: baseEngine.substitute_find_regex ?? SUBSTITUTE_FIND_REGEX,
        getCurrentPresetAPI: () => baseEngine.getCurrentPresetAPI(),
        getCurrentPresetName: () => baseEngine.getCurrentPresetName(),
        getScriptsByType: (type, options) => baseEngine.getScriptsByType(type, options),
        runRegexScript: (script, text, { characterOverride } = {}) => {
            const targetChar = characterOverride ?? characterName;
            const evalForTarget = (value, opts) => {
                const transform = item => typeof opts?.postProcessFn === 'function' ? opts.postProcessFn(item) : item;
                return String(value ?? '').replace(/\{\{(char|user)\}\}|<(char|user)>/gi, (match, macro, tag) => {
                    const key = (macro ?? tag).toLowerCase();
                    if (key === 'char') return transform(targetChar);
                    if (key === 'user') return userName ? transform(userName) : match;
                    return match;
                });
            };
            return runIsolatedRegexScript(script, text, {
                evaluate: characterOverride !== undefined ? evalForTarget : evaluateDisplayNames,
                gatedReplace: baseEngine.gatedReplace,
            });
        },
    };
}
