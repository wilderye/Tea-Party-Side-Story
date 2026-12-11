export function yieldToMain() {
    return typeof globalThis.scheduler?.yield === 'function'
        ? globalThis.scheduler.yield()
        : new Promise(resolve => setTimeout(resolve, 0));
}
