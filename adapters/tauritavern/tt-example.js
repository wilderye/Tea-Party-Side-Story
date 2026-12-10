export function parseTtMesExamples(text) {
    if (!text || text === '<START>') return [];
    const normalized = String(text).startsWith('<START>') ? String(text) : `<START>\n${String(text).trim()}`;
    return normalized
        .split(/<START>/gi)
        .slice(1)
        .map(block => `<START>\n${block.trim()}\n`);
}

export function buildTtMessageExamples({
    mesExamples = '',
    worldInfoExamples = [],
    anchorBefore = 0,
    evaluate,
    parseExampleIntoIndividual,
    name1,
    name2,
}) {
    const blocks = parseTtMesExamples(mesExamples);
    for (const example of worldInfoExamples ?? []) {
        if (!example?.content) continue;
        const substituted = evaluate(String(example.content), {
            name1Override: name1,
            name2Override: name2,
        }).replace(/\r/g, '');
        const parsed = parseTtMesExamples(substituted);
        if (example.position === anchorBefore) blocks.unshift(...parsed);
        else blocks.push(...parsed);
    }
    const context = {
        name1: String(name1 ?? ''),
        name2: String(name2 ?? ''),
        isGroup: false,
        groupNames: [],
    };
    return blocks
        .map(block => parseExampleIntoIndividual(block, false, context))
        .filter(dialogue => Array.isArray(dialogue) && dialogue.length > 0);
}
