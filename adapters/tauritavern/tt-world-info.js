import { resolveCharaFilename } from './tt-note.js';

const KNOWN_DECORATORS = ['@@activate', '@@dont_activate'];
const MATCHER = '\x01';
const JOINER = `\n${MATCHER}`;
const DEFAULT_DEPTH = 4;
const DEFAULT_WEIGHT = 100;

export const WI_STRATEGY = {
    EVENLY: 0,
    CHARACTER_FIRST: 1,
    GLOBAL_FIRST: 2,
};

export const WI_LOGIC = {
    AND_ANY: 0,
    NOT_ALL: 1,
    NOT_ANY: 2,
    AND_ALL: 3,
};

export const WI_POSITION = {
    BEFORE: 0,
    AFTER: 1,
    AN_TOP: 2,
    AN_BOTTOM: 3,
    AT_DEPTH: 4,
    EM_TOP: 5,
    EM_BOTTOM: 6,
    OUTLET: 7,
};

const SCAN_STATE = {
    NONE: 0,
    INITIAL: 1,
    RECURSION: 2,
    MIN_ACTIVATIONS: 3,
};

function isKnownDecorator(line) {
    const candidate = line.startsWith('@@@') ? line.slice(1) : line;
    return KNOWN_DECORATORS.some(prefix => candidate.startsWith(prefix));
}

export function parseWorldInfoDecorators(content) {
    const text = String(content ?? '');
    if (!text.startsWith('@@')) return [[], text];
    const lines = text.split('\n');
    const decorators = [];
    let newContent = text;
    let fallbacked = false;

    for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        if (line.startsWith('@@')) {
            if (line.startsWith('@@@') && !fallbacked) continue;
            if (isKnownDecorator(line)) {
                decorators.push(line.startsWith('@@@') ? line.slice(1) : line);
                fallbacked = false;
            } else {
                fallbacked = true;
            }
            continue;
        }
        newContent = lines.slice(index).join('\n');
        break;
    }

    return [decorators, newContent];
}

function parseRegexFromKey(key) {
    const match = String(key ?? '').match(/^\/([\w\W]+?)\/([gimsuy]*)$/);
    if (!match) return null;
    try {
        return new RegExp(match[1], match[2]);
    } catch {
        return null;
    }
}

function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchKeyInHaystack(haystack, needle, entry, settings) {
    if (!needle) return false;
    const regex = parseRegexFromKey(needle);
    if (regex) return regex.test(haystack);

    const caseSensitive = entry.caseSensitive ?? Boolean(settings.world_info_case_sensitive);
    const wholeWords = entry.matchWholeWords ?? Boolean(settings.world_info_match_whole_words);
    const source = caseSensitive ? haystack : haystack.toLowerCase();
    const target = caseSensitive ? needle : needle.toLowerCase();

    if (wholeWords) {
        const words = target.split(/\s+/);
        if (words.length > 1) return source.includes(target);
        const pattern = new RegExp(`(?:^|\\W)(${escapeRegExp(target)})(?:$|\\W)`, caseSensitive ? '' : 'i');
        return pattern.test(haystack);
    }
    return source.includes(target);
}

function scoreEntryInHaystack(haystack, entry, settings, wiLogic = WI_LOGIC) {
    let primaryScore = 0;
    let secondaryScore = 0;
    const keys = Array.isArray(entry.key) ? entry.key : [];
    const secondary = Array.isArray(entry.keysecondary) ? entry.keysecondary : [];

    for (const key of keys) {
        if (key && matchKeyInHaystack(haystack, key, entry, settings)) primaryScore++;
    }

    const logic = Number(entry.selectiveLogic ?? wiLogic.AND_ANY);
    let secondaryMatches = 0;
    for (const key of secondary) {
        if (key && matchKeyInHaystack(haystack, key, entry, settings)) secondaryMatches++;
    }

    if (entry.selective && secondary.length) {
        if (logic === wiLogic.AND_ANY) {
            secondaryScore = secondaryMatches;
        } else if (logic === wiLogic.AND_ALL && secondaryMatches === secondary.length) {
            secondaryScore = secondaryMatches;
        }
    }

    return primaryScore + secondaryScore;
}

function matchEntryKeys(haystack, entry, evaluate, settings, wiLogic = WI_LOGIC) {
    const primaryKeys = (Array.isArray(entry.key) ? entry.key : [])
        .map(key => evaluate(String(key ?? '')).trim())
        .filter(Boolean);
    if (!primaryKeys.length) return false;

    const primaryMatched = primaryKeys.some(key => matchKeyInHaystack(haystack, key, entry, settings));
    if (!primaryMatched) return false;

    const secondaryKeys = (Array.isArray(entry.keysecondary) ? entry.keysecondary : [])
        .map(key => evaluate(String(key ?? '')).trim())
        .filter(Boolean);
    if (!entry.selective || !secondaryKeys.length) return true;

    const logic = Number(entry.selectiveLogic ?? wiLogic.AND_ANY);
    const matchCount = secondaryKeys.filter(key => matchKeyInHaystack(haystack, key, entry, settings)).length;

    switch (logic) {
        case wiLogic.AND_ANY:
            return matchCount > 0;
        case wiLogic.NOT_ALL:
            return matchCount < secondaryKeys.length;
        case wiLogic.NOT_ANY:
            return matchCount === 0;
        case wiLogic.AND_ALL:
            return matchCount === secondaryKeys.length;
        default:
            return matchCount > 0;
    }
}

function buildHaystack({ chat, depth, entry, globalScanData, injectBuffer, recurseBuffer, scanState }) {
    if (depth <= 0) return '';
    const parts = [];
    const slice = chat.slice(0, depth);
    for (const item of slice) {
        const trimmed = String(item ?? '').trim();
        if (trimmed) parts.push(trimmed);
    }
    if (entry.matchPersonaDescription && globalScanData.personaDescription) parts.push(globalScanData.personaDescription);
    if (entry.matchCharacterDescription && globalScanData.characterDescription) parts.push(globalScanData.characterDescription);
    if (entry.matchCharacterPersonality && globalScanData.characterPersonality) parts.push(globalScanData.characterPersonality);
    if (entry.matchCharacterDepthPrompt && globalScanData.characterDepthPrompt) parts.push(globalScanData.characterDepthPrompt);
    if (entry.matchScenario && globalScanData.scenario) parts.push(globalScanData.scenario);
    if (entry.matchCreatorNotes && globalScanData.creatorNotes) parts.push(globalScanData.creatorNotes);
    for (const injected of injectBuffer) {
        if (injected) parts.push(injected);
    }
    if (scanState !== SCAN_STATE.MIN_ACTIVATIONS) {
        for (const rec of recurseBuffer) {
            if (rec) parts.push(rec);
        }
    }
    return parts.length ? `${MATCHER}${parts.join(JOINER)}` : '';
}

function createTimedSnapshot(rawTimedWorldInfo, entries, chatLength) {
    const snapshot = structuredClone(rawTimedWorldInfo && typeof rawTimedWorldInfo === 'object' ? rawTimedWorldInfo : {});
    const stickySet = new Set();
    const cooldownSet = new Set();

    const byKey = new Map(entries.map(entry => [`${entry.world}.${entry.uid}`, entry]));

    for (const [key, record] of Object.entries(snapshot.sticky ?? {})) {
        const entry = byKey.get(key);
        if (!entry || !record || String(entry.hash) !== String(record.hash)) continue;
        const start = Number(record.start);
        const end = Number(record.end);
        if (chatLength <= start && !record.protected) continue;
        if (chatLength < end) {
            stickySet.add(key);
        } else if (Number(entry.cooldown) > 0) {
            cooldownSet.add(key);
        }
    }

    for (const [key, record] of Object.entries(snapshot.cooldown ?? {})) {
        const entry = byKey.get(key);
        if (!entry || !record || String(entry.hash) !== String(record.hash)) continue;
        const start = Number(record.start);
        const end = Number(record.end);
        if (chatLength <= start && !record.protected) continue;
        if (chatLength < end) {
            cooldownSet.add(key);
        }
    }

    return {
        isSticky: entry => stickySet.has(`${entry.world}.${entry.uid}`),
        isCooldown: entry => cooldownSet.has(`${entry.world}.${entry.uid}`),
        isDelay: entry => Number(entry.delay) > 0 && chatLength < Number(entry.delay),
    };
}

function passesCharacterFilter(entry, { charaFilename, characterTags }) {
    const filter = entry.characterFilter;
    if (!filter || typeof filter !== 'object') return true;
    const isExclude = Boolean(filter.isExclude);

    if (Array.isArray(filter.names) && filter.names.length) {
        const matched = filter.names.includes(charaFilename);
        if (isExclude ? matched : !matched) return false;
    }

    if (Array.isArray(filter.tags) && filter.tags.length && Array.isArray(characterTags)) {
        const matched = filter.tags.some(tag => characterTags.includes(tag));
        if (isExclude ? matched : !matched) return false;
    }

    return true;
}

function filterInclusionGroups(newEntries, {
    allActivated,
    timed,
    settings,
    getHaystack,
    random,
    wiLogic = WI_LOGIC,
}) {
    const groupMap = new Map();
    for (const entry of newEntries) {
        if (!entry.group || typeof entry.group !== 'string') continue;
        const names = entry.group.split(/,\s*/).map(name => name.trim()).filter(Boolean);
        for (const name of names) {
            if (!groupMap.has(name)) groupMap.set(name, []);
            groupMap.get(name).push(entry);
        }
    }

    const removed = new Set();
    const sortDesc = (a, b) => Number(b.order ?? 0) - Number(a.order ?? 0);

    for (const [groupName, members] of groupMap.entries()) {
        const activeMembers = members.filter(entry => !removed.has(entry));
        if (!activeMembers.length) continue;

        const alreadyHasGroup = [...allActivated].some(entry => {
            if (!entry.group || typeof entry.group !== 'string') return false;
            return entry.group.split(/,\s*/).map(item => item.trim()).includes(groupName);
        });
        if (alreadyHasGroup) {
            for (const entry of activeMembers) removed.add(entry);
            continue;
        }

        const stickyMembers = activeMembers.filter(entry => timed.isSticky(entry));
        let candidates = stickyMembers.length
            ? stickyMembers
            : activeMembers.filter(entry => !timed.isCooldown(entry) && !timed.isDelay(entry));

        for (const entry of activeMembers) {
            if (!candidates.includes(entry)) removed.add(entry);
        }
        if (candidates.length <= 1) continue;

        const useScoring = !stickyMembers.length
            && (Boolean(settings.world_info_use_group_scoring) || candidates.some(entry => entry.useGroupScoring));
        if (useScoring) {
            const scored = candidates.map(entry => ({
                entry,
                score: scoreEntryInHaystack(getHaystack(entry), entry, settings, wiLogic),
            }));
            const maxScore = Math.max(...scored.map(item => item.score));
            const nextCandidates = [];
            for (const { entry, score } of scored) {
                const entryUsesScoring = entry.useGroupScoring ?? Boolean(settings.world_info_use_group_scoring);
                if (entryUsesScoring && score < maxScore) removed.add(entry);
                else nextCandidates.push(entry);
            }
            candidates = nextCandidates;
        }

        if (candidates.length <= 1) continue;

        const overrides = candidates.filter(entry => entry.groupOverride).sort(sortDesc);
        let winner = null;
        if (overrides.length) {
            winner = overrides[0];
        } else {
            const totalWeight = candidates.reduce((sum, entry) => sum + Number(entry.groupWeight ?? DEFAULT_WEIGHT), 0);
            const roll = random() * totalWeight;
            let currentWeight = 0;
            for (const entry of candidates) {
                currentWeight += Number(entry.groupWeight ?? DEFAULT_WEIGHT);
                if (roll <= currentWeight) {
                    winner = entry;
                    break;
                }
            }
            if (!winner) continue;
        }

        for (const entry of candidates) {
            if (entry !== winner) removed.add(entry);
        }
    }

    return newEntries.filter(entry => !removed.has(entry));
}

export function collectTargetWorldNames({
    globalWorlds = [],
    chatWorld = '',
    personaWorld = '',
    characterCard = {},
    charLore = [],
    charaFilename = '',
}) {
    const seen = new Set();
    const take = names => {
        const list = [];
        for (const name of names) {
            const clean = typeof name === 'string' ? name.trim() : '';
            if (!clean || seen.has(clean)) continue;
            seen.add(clean);
            list.push(clean);
        }
        return list;
    };

    const global = take(Array.isArray(globalWorlds) ? globalWorlds : []);
    const chat = take([chatWorld]);
    const persona = take([personaWorld]);
    const charExtras = Array.isArray(charLore)
        ? charLore.filter(item => item?.name === charaFilename).flatMap(item => item.extraBooks ?? [])
        : [];
    const character = take([characterCard?.data?.extensions?.world, ...charExtras]);

    return {
        global,
        chat,
        persona,
        character,
        all: [...global, ...chat, ...persona, ...character],
    };
}

export function createTtWorldBookLoader(loadWorldInfo) {
    const cache = new Map();
    return async name => {
        const key = String(name ?? '').trim();
        if (!key) return null;
        if (!cache.has(key)) {
            cache.set(key, Promise.resolve().then(() => loadWorldInfo(key)).then(
                data => (data && typeof data === 'object' ? structuredClone(data) : null),
                error => {
                    cache.delete(key);
                    throw error;
                },
            ));
        }
        const loaded = await cache.get(key);
        return loaded ? structuredClone(loaded) : null;
    };
}

export async function scanTtWorldInfo({
    chat = [],
    maxContext = 4096,
    globalScanData = {},
    settings = {},
    booksByScope = {},
    loadBook,
    timedWorldInfo = {},
    extensionPrompts = {},
    evaluate = text => text,
    runWorldInfoRegex = text => text,
    countTextTokens,
    getStringHash = value => {
        let hash = 0;
        for (let i = 0; i < value.length; i++) hash = ((hash << 5) - hash + value.charCodeAt(i)) | 0;
        return hash;
    },
    charaFilename = '',
    characterTags = null,
    wiPosition = WI_POSITION,
    wiLogic = WI_LOGIC,
    wiStrategy = WI_STRATEGY,
    wiAnchorPosition = { before: 0, after: 1 },
    random = Math.random,
    signal,
}) {
    const pos = {
        BEFORE: wiPosition?.before ?? wiPosition?.BEFORE ?? WI_POSITION.BEFORE,
        AFTER: wiPosition?.after ?? wiPosition?.AFTER ?? WI_POSITION.AFTER,
        AN_TOP: wiPosition?.ANTop ?? wiPosition?.AN_TOP ?? WI_POSITION.AN_TOP,
        AN_BOTTOM: wiPosition?.ANBottom ?? wiPosition?.AN_BOTTOM ?? WI_POSITION.AN_BOTTOM,
        AT_DEPTH: wiPosition?.atDepth ?? wiPosition?.AT_DEPTH ?? WI_POSITION.AT_DEPTH,
        EM_TOP: wiPosition?.EMTop ?? wiPosition?.EM_TOP ?? WI_POSITION.EM_TOP,
        EM_BOTTOM: wiPosition?.EMBottom ?? wiPosition?.EM_BOTTOM ?? WI_POSITION.EM_BOTTOM,
        OUTLET: wiPosition?.outlet ?? wiPosition?.OUTLET ?? WI_POSITION.OUTLET,
    };
    const strat = {
        EVENLY: wiStrategy?.evenly ?? wiStrategy?.EVENLY ?? WI_STRATEGY.EVENLY,
        CHARACTER_FIRST: wiStrategy?.character_first ?? wiStrategy?.CHARACTER_FIRST ?? WI_STRATEGY.CHARACTER_FIRST,
        GLOBAL_FIRST: wiStrategy?.global_first ?? wiStrategy?.GLOBAL_FIRST ?? WI_STRATEGY.GLOBAL_FIRST,
    };
    const sortDesc = (a, b) => Number(b.order ?? 0) - Number(a.order ?? 0);

    async function loadScope(names) {
        const collected = [];
        for (const worldName of names ?? []) {
            signal?.throwIfAborted();
            const data = await loadBook(worldName);
            if (!data?.entries || typeof data.entries !== 'object') continue;
            for (const rawEntry of Object.values(data.entries)) {
                if (!rawEntry || typeof rawEntry !== 'object') continue;
                const { uid, ...rest } = structuredClone(rawEntry);
                const entry = { uid, world: worldName, ...rest };
                const [decorators, content] = parseWorldInfoDecorators(entry.content || '');
                const prepared = { ...entry, decorators, content };
                prepared.hash = getStringHash(JSON.stringify(prepared));
                collected.push(prepared);
            }
        }
        return collected;
    }

    const [globalLore, chatLore, personaLore, characterLore] = await Promise.all([
        loadScope(booksByScope.global),
        loadScope(booksByScope.chat),
        loadScope(booksByScope.persona),
        loadScope(booksByScope.character),
    ]);

    const strategy = Number(settings.world_info_character_strategy ?? strat.CHARACTER_FIRST);
    let combined;
    if (strategy === strat.EVENLY) {
        combined = [...globalLore, ...characterLore].sort(sortDesc);
    } else if (strategy === strat.GLOBAL_FIRST) {
        combined = [...globalLore.sort(sortDesc), ...characterLore.sort(sortDesc)];
    } else {
        combined = [...characterLore.sort(sortDesc), ...globalLore.sort(sortDesc)];
    }

    const sortedEntries = [...chatLore.sort(sortDesc), ...personaLore.sort(sortDesc), ...combined];
    const timed = createTimedSnapshot(timedWorldInfo, sortedEntries, chat.length);

    const injectBuffer = [];
    for (const prompt of Object.values(extensionPrompts ?? {})) {
        if (!prompt?.scan || !prompt.value) continue;
        if (typeof prompt.filter === 'function' && !await prompt.filter()) continue;
        const resolved = evaluate(String(prompt.value));
        if (resolved) injectBuffer.push(resolved);
    }

    let budget = Math.round(Number(settings.world_info_budget ?? 25) * Number(maxContext || 0) / 100) || 1;
    const budgetCap = Number(settings.world_info_budget_cap ?? 0);
    if (budgetCap > 0 && budget > budgetCap) budget = budgetCap;

    const recursiveEnabled = Boolean(settings.world_info_recursive);
    const maxRecursionSteps = Number(settings.world_info_max_recursion_steps ?? 0);
    const minActivations = Number(settings.world_info_min_activations ?? 0);
    const minActivationsDepthMax = Number(settings.world_info_min_activations_depth_max ?? 0);

    let currentDepth = Number(settings.world_info_depth ?? 2);
    const recurseBuffer = [];
    const allActivated = new Set();
    const activatedList = [];
    const failedProbability = new Set();
    let allActivatedText = '';
    let overflowed = false;

    const delayLevels = [...new Set(
        sortedEntries
            .map(entry => entry.delayUntilRecursion === true ? 1 : Number(entry.delayUntilRecursion || 0))
            .filter(level => Number.isFinite(level) && level > 0),
    )].sort((a, b) => a - b);
    let currentRecursionDelayLevel = delayLevels.length ? delayLevels.shift() : 0;

    let scanState = SCAN_STATE.INITIAL;
    let loopCount = 0;
    const trigger = globalScanData.trigger || 'normal';

    while (scanState !== SCAN_STATE.NONE) {
        signal?.throwIfAborted();
        loopCount++;
        if (maxRecursionSteps > 0 && loopCount > maxRecursionSteps) break;

        let newEntries = [];
        const haystackFor = entry => buildHaystack({
            chat,
            depth: entry.scanDepth != null ? Number(entry.scanDepth) : currentDepth,
            entry,
            globalScanData,
            injectBuffer,
            recurseBuffer,
            scanState,
        });

        for (const entry of sortedEntries) {
            if (allActivated.has(entry) || failedProbability.has(entry)) continue;
            if (entry.disable) continue;
            if (Array.isArray(entry.triggers) && entry.triggers.length && !entry.triggers.includes(trigger)) continue;
            if (!passesCharacterFilter(entry, { charaFilename, characterTags })) continue;

            const isSticky = timed.isSticky(entry);
            const isCooldown = timed.isCooldown(entry);
            const isDelay = timed.isDelay(entry);

            if (isDelay) continue;
            if (isCooldown && !isSticky) continue;

            const entryDelayLevel = entry.delayUntilRecursion === true ? 1 : Number(entry.delayUntilRecursion || 0);
            if (entryDelayLevel > 0 && !isSticky) {
                if (scanState !== SCAN_STATE.RECURSION) continue;
                if (entryDelayLevel > currentRecursionDelayLevel) continue;
            }
            if (entry.excludeRecursion && scanState === SCAN_STATE.RECURSION && !isSticky) continue;

            let activated = false;
            if (entry.decorators?.includes('@@activate')) {
                activated = true;
            } else if (entry.decorators?.includes('@@dont_activate')) {
                continue;
            } else if (entry.constant || isSticky) {
                activated = true;
            } else {
                const haystack = haystackFor(entry);
                if (haystack && matchEntryKeys(haystack, entry, evaluate, settings, wiLogic)) {
                    activated = true;
                }
            }

            if (activated) newEntries.push(entry);
        }

        const textToScanTokens = allActivatedText ? await countTextTokens(allActivatedText) : 0;

        if (newEntries.length) {
            newEntries = filterInclusionGroups(newEntries, {
                allActivated,
                timed,
                settings,
                getHaystack: haystackFor,
                random,
                wiLogic,
            });
        }

        const stickyFirst = [
            ...newEntries.filter(entry => timed.isSticky(entry)),
            ...newEntries.filter(entry => !timed.isSticky(entry)),
        ];

        let newContent = '';
        let ignoresBudget = stickyFirst.filter(entry => entry.ignoreBudget).length;
        const successfulNewEntries = [];

        for (const entry of stickyFirst) {
            ignoresBudget -= entry.ignoreBudget ? 1 : 0;
            if (overflowed && !entry.ignoreBudget) {
                if (ignoresBudget > 0) continue;
                break;
            }

            const isSticky = timed.isSticky(entry);
            if (!isSticky && entry.useProbability && Number(entry.probability ?? 100) < 100) {
                if (random() * 100 > Number(entry.probability)) {
                    failedProbability.add(entry);
                    continue;
                }
            }

            const evaluatedContent = evaluate(String(entry.content ?? ''));
            entry.evaluatedContent = evaluatedContent;
            successfulNewEntries.push(entry);
            newContent += `${evaluatedContent}\n`;

            if (!entry.ignoreBudget) {
                const newContentTokens = await countTextTokens(newContent);
                if ((textToScanTokens + newContentTokens) >= budget) {
                    overflowed = true;
                    continue;
                }
            }

            allActivated.add(entry);
            activatedList.push(entry);
        }

        const successfulNewEntriesForRecursion = successfulNewEntries.filter(entry => !entry.preventRecursion);

        let nextScanState = SCAN_STATE.NONE;
        if (recursiveEnabled && !overflowed && successfulNewEntriesForRecursion.length) {
            nextScanState = SCAN_STATE.RECURSION;
        } else if (scanState === SCAN_STATE.MIN_ACTIVATIONS && recursiveEnabled && !overflowed && recurseBuffer.length) {
            nextScanState = SCAN_STATE.RECURSION;
        }

        if (nextScanState === SCAN_STATE.NONE && !overflowed && minActivations > 0 && allActivated.size < minActivations) {
            const nextDepth = currentDepth + 1;
            const withinDepthLimit = (minActivationsDepthMax <= 0 || nextDepth <= minActivationsDepthMax) && nextDepth <= chat.length;
            if (withinDepthLimit) {
                currentDepth = nextDepth;
                nextScanState = SCAN_STATE.MIN_ACTIVATIONS;
            }
        }

        if (nextScanState === SCAN_STATE.NONE && delayLevels.length) {
            currentRecursionDelayLevel = delayLevels.shift();
            nextScanState = SCAN_STATE.RECURSION;
        }

        if (nextScanState !== SCAN_STATE.NONE) {
            const text = successfulNewEntriesForRecursion
                .map(entry => entry.evaluatedContent ?? '')
                .join('\n');
            if (text) {
                recurseBuffer.push(text);
                allActivatedText = `${text}\n${allActivatedText}`;
            }
        }

        scanState = nextScanState;
    }

    const orderedActivated = [...activatedList].sort(sortDesc);
    const beforeList = [];
    const afterList = [];
    const anBefore = [];
    const anAfter = [];
    const worldInfoExamples = [];
    const depthGroups = new Map();
    const outletEntries = {};

    for (const entry of orderedActivated) {
        const position = Number(entry.position ?? pos.BEFORE);
        const regexDepth = position === pos.AT_DEPTH ? Number(entry.depth ?? DEFAULT_DEPTH) : null;
        const processed = runWorldInfoRegex(entry.evaluatedContent ?? '', regexDepth);
        if (!processed) continue;

        switch (position) {
            case pos.BEFORE:
                beforeList.unshift(processed);
                break;
            case pos.AFTER:
                afterList.unshift(processed);
                break;
            case pos.AN_TOP:
                anBefore.unshift(processed);
                break;
            case pos.AN_BOTTOM:
                anAfter.unshift(processed);
                break;
            case pos.EM_TOP:
                worldInfoExamples.unshift({ position: wiAnchorPosition.before, content: processed });
                break;
            case pos.EM_BOTTOM:
                worldInfoExamples.unshift({ position: wiAnchorPosition.after, content: processed });
                break;
            case pos.AT_DEPTH: {
                const depth = Number(entry.depth ?? DEFAULT_DEPTH);
                const role = Number(entry.role ?? 0);
                const key = `${depth}:${role}`;
                if (!depthGroups.has(key)) depthGroups.set(key, { depth, role, entries: [] });
                depthGroups.get(key).entries.unshift(processed);
                break;
            }
            case pos.OUTLET: {
                const outletName = String(entry.outletName ?? '').trim();
                if (!outletName) break;
                if (!outletEntries[outletName]) outletEntries[outletName] = [];
                outletEntries[outletName].push(processed);
                break;
            }
            default:
                beforeList.unshift(processed);
                break;
        }
    }

    return {
        worldInfoBefore: beforeList.join('\n'),
        worldInfoAfter: afterList.join('\n'),
        worldInfoDepth: [...depthGroups.values()],
        worldInfoExamples,
        anBefore,
        anAfter,
        outletEntries,
        activatedEntries: orderedActivated,
    };
}
