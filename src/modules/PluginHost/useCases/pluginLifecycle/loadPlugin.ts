import { loadPlugin as loadPluginRepo } from '../../repositories/pluginBridge/loadPlugin';

import { externalPluginStateCaptureAuthority } from './externalPluginStateCaptureAuthority';
import { serializePluginLifecycle } from './serializePluginLifecycle';

export const SUPERSEDED_HOSTED_ACTIVATION = new Error('The project device changed during hosted plugin activation');

/**
 * Load a plugin instance by plugin ID and instance ID. The native engine
 * activates it at its own negotiated rate; this call supplies none.
 */
export function loadPlugin(
    pluginId: string,
    instanceId: string,
    scope?: NonNullable<Parameters<typeof loadPluginRepo>[2]> & { isCurrent: () => boolean }
): ReturnType<typeof loadPluginRepo> {
    externalPluginStateCaptureAuthority.invalidate(instanceId);
    return serializePluginLifecycle(instanceId, () => {
        if (!scope) {
            return loadPluginRepo(pluginId, instanceId);
        }
        const { isCurrent, ...identity } = scope;
        if (!isCurrent()) {
            throw SUPERSEDED_HOSTED_ACTIVATION;
        }
        return loadPluginRepo(pluginId, instanceId, identity);
    });
}
