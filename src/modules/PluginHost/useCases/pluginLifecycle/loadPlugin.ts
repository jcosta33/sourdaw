import { loadPlugin as loadPluginRepo } from '../../repositories/pluginBridge/loadPlugin';

import { externalPluginStateCaptureAuthority } from './externalPluginStateCaptureAuthority';
import { serializePluginLifecycle } from './serializePluginLifecycle';

export const SUPERSEDED_HOSTED_ACTIVATION = new Error('The project device changed during hosted plugin activation');

type LoadScope = NonNullable<Parameters<typeof loadPluginRepo>[2]> & { isCurrent: () => boolean };

type LoadPluginOptions = {
    readRetryId?: (error: unknown) => string | undefined;
    beforeLoad?: () => Promise<void> | void;
};

/** Refuses a scope that is no longer current, and answers how to ask the host for one id under it. */
function admitLoad(
    instanceId: string,
    scope: LoadScope | undefined
): (loadId: string) => ReturnType<typeof loadPluginRepo> {
    if (!scope) {
        return function loadUnscoped(loadId) {
            return loadPluginRepo(loadId, instanceId);
        };
    }
    const { isCurrent, ...identity } = scope;
    if (!isCurrent()) {
        throw SUPERSEDED_HOSTED_ACTIVATION;
    }
    return function loadScoped(loadId) {
        return loadPluginRepo(loadId, instanceId, identity);
    };
}

/**
 * Load a plugin instance by plugin ID and instance ID. The native engine
 * activates it at its own negotiated rate; this call supplies none.
 *
 * A refused load asks `options.readRetryId` for one more id and loads it on the
 * same lifecycle turn, so a teardown queued meanwhile waits for both attempts.
 */
export function loadPlugin(
    pluginId: string,
    instanceId: string,
    scope?: LoadScope,
    options?: LoadPluginOptions
): ReturnType<typeof loadPluginRepo> {
    const { readRetryId, beforeLoad } = options ?? {};
    externalPluginStateCaptureAuthority.invalidate(instanceId);
    return serializePluginLifecycle(instanceId, () => {
        const load = admitLoad(instanceId, scope);
        const invokeLoad = (): ReturnType<typeof loadPluginRepo> => {
            if (!readRetryId) {
                return load(pluginId);
            }
            return load(pluginId).catch((error: unknown) => {
                const retryId = readRetryId(error);
                if (retryId === undefined) {
                    throw error;
                }
                return load(retryId);
            });
        };
        const pendingBeforeLoad = beforeLoad?.();
        if (pendingBeforeLoad !== undefined) {
            return pendingBeforeLoad.then(invokeLoad);
        }
        return invokeLoad();
    });
}
