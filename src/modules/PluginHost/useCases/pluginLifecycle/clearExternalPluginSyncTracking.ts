import {
    acceptedExternalPluginStates,
    failedExternalPluginRestoreChunks,
    locallyEditedExternalInstances,
} from './acceptedExternalPluginStates';
import { externalPluginRemoteStateMessages } from './externalPluginRemoteStateMessages';

/** Drop every baseline, edit, failure-chunk, and remote-notice entry for one instance. */
export function clearExternalPluginSyncTracking(instanceId: string): void {
    acceptedExternalPluginStates.delete(instanceId);
    locallyEditedExternalInstances.delete(instanceId);
    externalPluginRemoteStateMessages.delete(instanceId);
    failedExternalPluginRestoreChunks.delete(instanceId);
}
