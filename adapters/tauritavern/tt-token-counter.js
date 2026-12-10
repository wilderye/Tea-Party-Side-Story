const OPENAI_NON_FULL_OFFSET = 2;

function toConversationCount(counts, full = false) {
    const total = counts.reduce((sum, count) => sum + Number(count || 0), 0);
    return full ? total : total - OPENAI_NON_FULL_OFFSET;
}

export function createTtTokenCounter({
    getHeaders,
    model,
    signal,
    TokenHandler,
    fetchImpl = (...args) => fetch(...args),
    timeoutMs = 60_000,
}) {
    const cache = new Map();

    async function countMessagesAsync(messages) {
        const list = Array.isArray(messages) ? messages : [messages];
        if (!list.length) return [];
        const keys = list.map(message => JSON.stringify(message));
        const missingKeys = [];
        const missingMessages = [];
        const seenMissing = new Set();

        for (let index = 0; index < list.length; index++) {
            const key = keys[index];
            if (!cache.has(key) && !seenMissing.has(key)) {
                seenMissing.add(key);
                missingKeys.push(key);
                missingMessages.push(list[index]);
            }
        }

        if (missingMessages.length) {
            const query = model ? `?model=${encodeURIComponent(model)}` : '';
            const requestSignal = signal ?? AbortSignal.timeout(timeoutMs);
            const pending = (async () => {
                const response = await fetchImpl(`/api/tokenizers/openai/count-batch${query}`, {
                    method: 'POST',
                    headers: getHeaders(),
                    body: JSON.stringify(missingMessages),
                    signal: requestSignal,
                });
                if (!response.ok) throw new Error('无法计算本次提示词长度');
                const data = await response.json();
                if (!Array.isArray(data?.token_counts) || data.token_counts.length !== missingMessages.length) {
                    throw new Error('分词批量计数返回格式不正确');
                }
                return data.token_counts.map(value => Number(value));
            })();

            for (let index = 0; index < missingKeys.length; index++) {
                const key = missingKeys[index];
                const slot = pending.then(
                    counts => counts[index],
                    error => {
                        if (cache.get(key) === slot) cache.delete(key);
                        throw error;
                    },
                );
                cache.set(key, slot);
            }
        }

        return Promise.all(keys.map(key => cache.get(key)));
    }

    const tokenHandler = typeof TokenHandler === 'function'
        ? new TokenHandler(countMessagesAsync)
        : {
            counts: {
                start_chat: 0, prompt: 0, bias: 0, nudge: 0,
                jailbreak: 0, impersonate: 0, examples: 0, conversation: 0,
            },
            getCounts() { return this.counts; },
            resetCounts() { for (const key of Object.keys(this.counts)) this.counts[key] = 0; },
            setCounts(next) { this.counts = next; },
            uncount(value, type) { if (type) this.counts[type] = (this.counts[type] ?? 0) - value; },
            async countAsync(messages, full = false, type) {
                const list = Array.isArray(messages) ? messages : [messages];
                const counts = await countMessagesAsync(list);
                const total = toConversationCount(counts, full);
                if (type) this.counts[type] = (this.counts[type] ?? 0) + total;
                return total;
            },
            async countEachAsync(messages) {
                const counts = await countMessagesAsync(messages);
                return counts.map(count => toConversationCount([count], false));
            },
            getTokensForIdentifier(identifier) { return this.counts[identifier] ?? 0; },
            getTotal() {
                return Object.values(this.counts).reduce((sum, value) => sum + (Number.isNaN(value) ? 0 : value), 0);
            },
            log() {},
        };

    return {
        tokenHandler,
        countMessagesAsync,
        async countSingle(message) {
            const [count] = await tokenHandler.countEachAsync([message]);
            return count;
        },
        async countText(text) {
            if (!text) return 0;
            const count = await tokenHandler.countAsync([{ content: String(text) }], true);
            return Math.max(0, count);
        },
    };
}

export function createTtMessageFactory({ openai, utils, tavern, tokenHandler }) {
    const { Message } = openai;
    const nonTextTokens = new WeakMap();

    function trackMediaDelta(message, fn) {
        return async value => {
            const before = Number(message.tokens || 0);
            await fn(value, tavern.settings);
            const delta = Math.max(0, Number(message.tokens || 0) - before);
            if (Array.isArray(message.content) && delta > 0) {
                nonTextTokens.set(message.content, (nonTextTokens.get(message.content) ?? 0) + delta);
            }
        };
    }

    async function wrapMessage(message) {
        const origSetName = message.setName?.bind(message);
        if (origSetName) {
            message.setName = name => origSetName(name, tokenHandler);
        }
        const origSetToolCalls = message.setToolCalls?.bind(message);
        if (origSetToolCalls) {
            message.setToolCalls = (invocations, includeSignature, includeReasoning = false) =>
                origSetToolCalls(invocations, includeSignature, includeReasoning, tokenHandler);
        }
        if (utils?.createThumbnail) {
            message.compressImage = async image => {
                const mime = image.split(';')[0].split(':')[1];
                if (['openrouter', 'makersuite', 'mistralai', 'vertexai'].includes(tavern.settings.chat_completion_source)
                    && image.length * 0.75 > 2 * 1024 * 1024) {
                    return utils.createThumbnail(image, 2048, 2048);
                }
                return ['image/jpeg', 'image/png', 'image/webp'].includes(mime)
                    ? image : utils.createThumbnail(image, null, null);
            };
        }
        const origAddImage = message.addImage?.bind(message);
        if (origAddImage) {
            message.addImage = trackMediaDelta(message, origAddImage);
        }
        const origAddVideo = message.addVideo?.bind(message);
        if (origAddVideo) {
            message.addVideo = trackMediaDelta(message, origAddVideo);
        }
        const origAddAudio = message.addAudio?.bind(message);
        if (origAddAudio) {
            message.addAudio = trackMediaDelta(message, origAddAudio);
        }
        return message;
    }

    async function create(role, content, id) {
        const message = await Message.createAsync(role, content, id, tokenHandler);
        return wrapMessage(message);
    }

    async function fromPrompt(prompt) {
        if (typeof Message.fromPromptAsync === 'function') {
            const message = await Message.fromPromptAsync(prompt, tokenHandler);
            return wrapMessage(message);
        }
        return create(prompt.role, prompt.content, prompt.identifier);
    }

    async function count(value) {
        const [result] = await tokenHandler.countEachAsync([value]);
        return result;
    }

    function getNonTextTokens(content) {
        return Array.isArray(content) ? (nonTextTokens.get(content) ?? 0) : 0;
    }

    return { create, fromPrompt, count, getNonTextTokens };
}
