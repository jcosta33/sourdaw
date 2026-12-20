import { carriedExternalPluginStates, type CarriedExternalPluginState } from './carriedExternalPluginStates';
import { loadedExternalInstances } from './loadedExternalInstances';

/**
 * Drop the carry a settled activation restored. While the activation task is
 * registered, a teardown read carries this entry forward instead of reading
 * the plugin (`readLiveStatesForTeardown`), so the entry outlives the restore
 * until the task settles. A teardown that landed meanwhile owns whatever the
 * store now holds, so only the very entry this activation consumed, on an
 * instance still loaded, is dropped.
 */
export function releaseConsumedCarry(instanceId: string, consumed: CarriedExternalPluginState): void {
    if (loadedExternalInstances.has(instanceId) && carriedExternalPluginStates.get(instanceId) === consumed) {
        carriedExternalPluginStates.delete(instanceId);
    }
}
