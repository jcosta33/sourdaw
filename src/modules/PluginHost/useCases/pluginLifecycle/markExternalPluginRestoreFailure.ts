import { notifyExternalPluginRestoreFailuresChanged } from '../../stores/externalPluginRestoreFailureStore';

import { acceptedExternalPluginStates, failedExternalPluginRestoreChunks } from './acceptedExternalPluginStates';
import { externalPluginRemoteStateMessages } from './externalPluginRemoteStateMessages';
import { externalPluginRestoreFailures } from './externalPluginRestoreFailures';
import { externalPluginStateCaptureAuthority } from './externalPluginStateCaptureAuthority';

/** Publish a restore failure and retire every receipt from the preceding host state. */
export function markExternalPluginRestoreFailure(instanceId: string, failedStateChunk?: string): void {
    externalPluginStateCaptureAuthority.invalidate(instanceId);
    externalPluginRestoreFailures.add(instanceId);
    acceptedExternalPluginStates.delete(instanceId);
    externalPluginRemoteStateMessages.delete(instanceId);
    if (failedStateChunk) {
        failedExternalPluginRestoreChunks.set(instanceId, {
            stateChunk: failedStateChunk,
            authorityToken: externalPluginStateCaptureAuthority.current(instanceId),
        });
    } else {
        failedExternalPluginRestoreChunks.delete(instanceId);
    }
    notifyExternalPluginRestoreFailuresChanged();
}
