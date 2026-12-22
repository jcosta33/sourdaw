import { loadPlugin as loadPluginRepo } from '../../repositories/pluginBridge/loadPlugin';

import { externalPluginStateCaptureAuthority } from './externalPluginStateCaptureAuthority';
import { serializePluginLifecycle } from './serializePluginLifecycle';

export const SUPERSEDED_HOSTED_ACTIVATION = new Error('The project device changed during hosted plugin activation');

/**
 * Load a plugin instance by plugin ID and instance ID. The native engine
 * activates it at its own negotiated rate; this call supplies none.
 *
 * A refused load asks `readRetryId` for one more id and loads it on the same
 * lifecycle turn, so a teardown queued meanwhile waits for both attempts.
 */
export function loadPlugin(
    pluginId: string,
    instanceId: string,
    scope?: NonNullable<Parameters<typeof loadPluginRepo>[2]> & { isCurrent: () => boolean },
    readRetryId?: (error: unknown) => string | undefined
): ReturnType<typeof loadPluginRepo> {
    externalPluginStateCaptureAuthority.invalidate(instanceId);
    return serializePluginLifecycle(instanceId, () => {
        let load: (loadId: string) => ReturnType<typeof loadPluginRepo> = (loadId) =>
            loadPluginRepo(loadId, instanceId);
        if (scope) {
            const { isCurrent, ...identity } = scope;
            if (!isCurrent()) {
                throw SUPERSEDED_HOSTED_ACTIVATION;
            }
            load = (loadId) => loadPluginRepo(loadId, instanceId, identity);
        }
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
    });
}
