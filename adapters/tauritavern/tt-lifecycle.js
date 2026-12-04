export async function setupTtLifecycle({ contracts, diagnostics, flushPending, flushTimeoutMs = 1500 }) {
    let info = null;
    try {
        const identity = await contracts.loadHostIdentity();
        if (identity && typeof identity.hostPlatform === 'function') {
            info = {
                platform: identity.hostPlatform(),
                mobile: typeof identity.isMobileHost === 'function' ? identity.isMobileHost() : false,
                desktop: typeof identity.isDesktopHost === 'function' ? identity.isDesktopHost() : false,
            };
            diagnostics?.info('读取 TauriTavern 宿主信息', info);
        }
    } catch (error) {
        diagnostics?.warn('读取 TauriTavern 宿主信息', error);
    }

    let unregister = null;
    try {
        const lifecycle = await contracts.loadLifecycleFlush();
        if (lifecycle && typeof lifecycle.registerLifecycleFlushHandler === 'function') {
            const result = lifecycle.registerLifecycleFlushHandler('teahouse-storage', async () => {
                let timer;
                try {
                    await Promise.race([
                        Promise.resolve().then(() => flushPending?.()),
                        new Promise(resolve => {
                            timer = setTimeout(resolve, flushTimeoutMs);
                            timer?.unref?.();
                        }),
                    ]);
                } finally {
                    clearTimeout(timer);
                }
            }, { priority: 50 });
            if (typeof result === 'function') unregister = result;
        }
    } catch (error) {
        diagnostics?.warn('注册 TauriTavern 退出落盘回调', error);
    }

    return {
        info,
        async dispose() {
            try {
                unregister?.();
            } catch {}
            unregister = null;
        },
    };
}
