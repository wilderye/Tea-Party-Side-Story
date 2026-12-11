import { favoriteCacheKey } from './play-history.js';
import { playMessageDepths, playChatMessageIdentity } from './play-message-context.js';
import { yieldToMain } from './yield-to-main.js';

/** Resolve only missing processed bodies, outside the storage write lock. */
export function createPlayChatFavorites(history, display) {
    async function prepare(chat, favorite) {
        const cached = new Map((favorite?.cache ?? []).map(entry => [favoriteCacheKey(entry), entry]));
        const entries = [];
        const character = (await history.listCharacters()).find(character => character.id === chat.characterId);
        await display?.ensure(character);
        const isDegraded = display?.degraded === true;
        let processed = 0;
        const depths = playMessageDepths(chat.messages);
        for (const message of chat.messages) {
            const result = message.role === 'user' ? message : message.results.find(result => result.id === message.selectedResultId);
            if (result.status === 'unfinished') continue;
            const identity = { messageId: message.id, resultId: message.role === 'user' ? null : result.id, bodyRevision: result.bodyRevision };
            const existing = cached.get(favoriteCacheKey(identity));
            if (!existing || (existing.degraded === true && !isDegraded)) {
                const text = result.text ?? await history.getMessageBody(result.id, result.bodyRevision);
                entries.push({ ...identity, text: display?.process(text, character, result.context, message.role, depths.get(message)) ?? text,
                    ...(isDegraded ? { degraded: true } : {}) });
                if (++processed % 12 === 0) await yieldToMain();
            }
            // Long transcripts yield between small batches; no work is done
            // here on streamed text or frequent version switches during play.
        }
        return entries;
    }
    return {
        async add(chatId) {
            const chat = await history.getChat(chatId);
            const entries = await prepare(chat);
            return history.addChatFavorite({ chatId, expectedRevision: chat.revision, entries });
        },
        read: (id, options) => options ? history.getFavoriteWindow(id, options) : history.getFavorite(id),
        async sync(id, options) {
            for (let attempt = 0; attempt < 3; attempt++) {
                const favorite = await history.getFavoriteWindow(id, { metadata: true });
                if (favorite.format !== 2 || favorite.frozen) return options ? history.getFavoriteWindow(id, options) : history.getFavorite(id);
                let chat;
                try { chat = await history.getChatMetadata(favorite.source.chatId); }
                catch (error) {
                    if (error.code !== 'chat_missing') throw error;
                    const current = options ? await history.getFavoriteWindow(id, options) : await history.getFavorite(id);
                    if (current.frozen) return current;
                    throw error;
                }
                const sourceMessages = new Map(chat.messages.map(message => [message.id, message]));
                const identitiesMatch = favorite.messages.every(message => {
                    if (message.role !== 'user') return true;
                    const source = sourceMessages.get(message.messageId);
                    if (!source) return false;
                    const identity = playChatMessageIdentity(chat.messages, source);
                    return message.speakerName === identity.name && (message.speakerAvatar || null) === identity.avatar;
                });
                const hasDegraded = (favorite.cache ?? []).some(entry => entry.degraded === true);
                if (hasDegraded && display?.ensure) {
                    const character = (await history.listCharacters()).find(item => item.id === chat.characterId);
                    await display.ensure(character);
                }
                const needsDegradedRefresh = hasDegraded && display?.degraded !== true;
                if (favorite.sourceRevision === chat.revision && identitiesMatch && !needsDegradedRefresh) return options ? history.getFavoriteWindow(id, options) : history.getFavorite(id);
                const entries = await prepare(chat, favorite);
                try {
                    await history.syncChatFavorite(id, { chatRevision: chat.revision, entries });
                    return options ? history.getFavoriteWindow(id, options) : history.getFavorite(id);
                } catch (error) { if (error.code !== 'chat_conflict' || attempt === 2) throw error; }
            }
        },
        async removeChat(chatId, expectedRevision) {
            const chat = await history.getChat(chatId);
            if (expectedRevision && chat.revision !== expectedRevision) throw new Error('聊天内容已改变，请重新读取后再删除。');
            const row = (await history.listFavorites()).find(row => row.source.type === 'chat' && row.source.chatId === chatId);
            const favorite = row && await history.getFavorite(row.id);
            const favoriteEntries = favorite ? await prepare(chat, favorite) : [];
            return history.deleteChat(chatId, chat.revision, { favoriteEntries });
        },
    };
}
