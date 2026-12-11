export function createPluginUpdater({ ctx, pluginUrl, fetchRequest = (...args) => fetch(...args), onError = () => {} }) {
    const listeners = new Set();
    let state = { phase: 'idle', branch: '', commit: '' }, installation = null, task = null;
    const getState = () => ({ ...state });
    function publish(next) {
        state = { ...state, ...next };
        for (const listener of listeners) listener(getState());
    }
    async function request(path, options = {}) {
        const response = await fetchRequest(path, {
            headers: ctx().getRequestHeaders(), cache: 'no-store', ...options,
        });
        if (!response.ok) {
            const error = new Error(`HTTP ${response.status}`); error.status = response.status; throw error;
        }
        return response.json();
    }
    async function readVersion(target, background) {
        const data = await request('/api/extensions/version', {
            method: 'POST', body: JSON.stringify(target), signal: AbortSignal.timeout(60_000),
            ...(background ? { priority: 'low' } : {}),
        });
        if (typeof data?.isUpToDate !== 'boolean'
            || !data.currentBranchName?.trim() || !data.currentCommitHash?.trim()) {
            throw new Error('Invalid extension version response');
        }
        return data;
    }
    async function resolveInstallation(background) {
        if (installation) return installation;
        const url = new URL(pluginUrl);
        const match = url.pathname.match(/\/extensions\/third-party\/([^/]+)\//);
        if (!match) throw new Error('Extension installation path unavailable');
        const extensionName = decodeURIComponent(match[1]);
        const extensions = await request('/api/extensions/discover', {
            signal: AbortSignal.timeout(60_000), ...(background ? { priority: 'low' } : {}),
        });
        if (!Array.isArray(extensions)) throw new Error('Invalid extension discovery response');
        const entry = extensions.find(item => item.name === `third-party/${extensionName}`);
        if (!entry || !['local', 'global'].includes(entry.type)) throw new Error('Extension installation not found');
        installation = { extensionName, global: entry.type === 'global' };
        return installation;
    }
    function run(phase, action) {
        if (task) return task;
        task = Promise.resolve().then(async () => {
            try { await action(); }
            catch (error) {
                publish({ phase: phase === 'updating' ? 'update-failed' : 'check-failed' });
                onError(error, phase);
            }
        }).finally(() => { task = null; });
        publish({ phase });
        return task;
    }
    return {
        getState,
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        check({ background = false } = {}) {
            if (state.phase === 'updated') return Promise.resolve();
            return run('checking', async () => {
                const target = await resolveInstallation(background);
                const data = await readVersion(target, background);
                publish({ phase: data.isUpToDate ? 'current' : 'available',
                    branch: data.currentBranchName, commit: data.currentCommitHash });
            });
        },
        update() {
            if (task) return task;
            if (!['available', 'update-failed'].includes(state.phase)) return Promise.resolve();
            const retry = state.phase === 'update-failed';
            return run('updating', async () => {
                const target = await resolveInstallation(false);
                if (retry && (await readVersion(target, false)).isUpToDate) {
                    publish({ phase: 'updated' }); return;
                }
                const data = await request('/api/extensions/update', { method: 'POST', body: JSON.stringify(target) });
                if (typeof data?.isUpToDate !== 'boolean') throw new Error('Invalid extension update response');
                publish({ phase: 'updated' });
            });
        },
    };
}
