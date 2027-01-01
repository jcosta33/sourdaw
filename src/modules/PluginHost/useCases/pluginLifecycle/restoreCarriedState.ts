import { logger } from '#/infra/logger/appLogger';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    carriedExternalPluginStateFence,
    carriedExternalPluginStates,
    type CarriedExternalPluginState,
} from './carriedExternalPluginStates';
import { clearExternalPluginRestoreFailure } from './clearExternalPluginRestoreFailure';
import { failureText } from './failureText';
import { loadedExternalInstancePluginNames } from './loadedExternalInstances';
import { restorePluginState } from './restorePluginState';

/**
 * Restore carried live state into a fresh instance. A rejected carry is
 * dropped here; a restored one stays until the activation task settles (see
 * `releaseConsumedCarry`); one a later teardown overtook keeps it for the next
 * activation, which consumes it if the plugin accepted it (`overtaken`).
 */
export async function restoreCarriedState(
    instanceId: string,
    pluginId: string,
    carried: CarriedExternalPluginState,
    { isCurrentActivation, holdsInstance }: { isCurrentActivation: () => boolean; holdsInstance: () => boolean }
): Promise<'restored' | 'overtaken' | 'rejected' | 'superseded'> {
    // Read before the await: a teardown that overtakes the restore forgets the name.
    const pluginName = loadedExternalInstancePluginNames.get(instanceId) ?? 'a plugin';
    let rejection: string | null = null;
    try {
        await restorePluginState(instanceId, carried.stateChunk);
    } catch (error) {
        rejection = failureText(error);
        logger.warn(`External plugin ${pluginId} instance ${instanceId} could not restore carried state.`, error);
    }
    if (rejection === null) {
        if (!isCurrentActivation()) {
            return 'overtaken';
        }
        clearExternalPluginRestoreFailure(instanceId);
        return 'restored';
    }
    // A task another activation replaced or a teardown forgot was refused by an instance that is gone,
    // not by these bytes, so the carry stays for the activation that holds the id now.
    if (!holdsInstance()) {
        return 'superseded';
    }
    // The plugin rejected these bytes even when a rebuild overtook the restore, so they are dropped and
    // reported here, once.
    carriedExternalPluginStates.delete(instanceId);
    carriedExternalPluginStateFence.advanceSlot(instanceId);
    logger.warn(`External plugin ${pluginId} instance ${instanceId} rejected its carried live state: ${rejection}`);
    notifyUser(`Unsaved edits in ${pluginName} could not be restored after the plugin was reloaded.`, 'warning');
    return 'rejected';
}
