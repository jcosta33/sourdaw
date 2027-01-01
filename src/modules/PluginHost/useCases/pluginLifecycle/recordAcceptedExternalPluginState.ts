import { acceptedExternalPluginStates, locallyEditedExternalInstances } from './acceptedExternalPluginStates';
import { clearExternalPluginRemoteStateNotice } from './clearExternalPluginRemoteStateNotice';
import { externalPluginStateCaptureAuthority } from './externalPluginStateCaptureAuthority';
import { loadedExternalInstances } from './loadedExternalInstances';

/**
 * Record that `stateChunk` is now the accepted baseline for this instance's
 * native generation, clearing any pending local-edit marker or remote-update
 * notice that referred to the superseded state.
 */
export function recordAcceptedExternalPluginState(
    instanceId: string,
    stateChunk: string,
    authorityToken?: object
): void {
    if (stateChunk.length === 0) {
        return;
    }

    if (authorityToken !== undefined) {
        if (!externalPluginStateCaptureAuthority.isCurrent(instanceId, authorityToken)) {
            return;
        }
        acceptedExternalPluginStates.set(instanceId, { stateChunk, authorityToken });
    } else {
        if (!loadedExternalInstances.has(instanceId)) {
            return;
        }
        acceptedExternalPluginStates.set(instanceId, {
            stateChunk,
            authorityToken: externalPluginStateCaptureAuthority.current(instanceId),
        });
    }

    locallyEditedExternalInstances.delete(instanceId);
    clearExternalPluginRemoteStateNotice(instanceId);
}
