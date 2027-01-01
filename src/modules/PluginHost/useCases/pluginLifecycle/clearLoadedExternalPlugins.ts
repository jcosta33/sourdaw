import {
    defaultExternalPluginActivationState,
    externalPluginActivationStore,
} from '../../stores/externalPluginActivationStore';
import {
    clearExternalPluginParameterReadState,
    defaultExternalPluginParameterState,
    externalPluginParameterStore,
} from '../../stores/externalPluginParameterStore';
import { resetExternalPluginTails } from '../../stores/externalPluginTailStore';

import {
    acceptedExternalPluginStates,
    failedExternalPluginRestoreChunks,
    locallyEditedExternalInstances,
} from './acceptedExternalPluginStates';
import { externalLatencyReporters } from './externalLatencyReporters';
import {
    externalPluginActivationEpoch,
    externalPluginActivationOutcomes,
    externalPluginActivationTasks,
} from './externalPluginActivationTasks';
import { externalPluginEditorTouchState } from './externalPluginEditorTouchState';
import { externalPluginRemoteStateMessages } from './externalPluginRemoteStateMessages';
import { externalPluginRestoreFailures, warnedExternalPluginRestoreFailures } from './externalPluginRestoreFailures';
import { externalPluginServiceMessages } from './externalPluginServiceMessages';
import { externalPluginStateCaptureAuthority } from './externalPluginStateCaptureAuthority';
import {
    loadedExternalInstancePluginIds,
    loadedExternalInstancePluginNames,
    loadedExternalInstancePortableIds,
    loadedExternalInstances,
} from './loadedExternalInstances';
import { setExternalPluginEditorTouchActivation } from './setExternalPluginEditorTouchActivation';
import { tailRevisionsDuringLoad } from './tailRevisionsDuringLoad';

/**
 * Drop every live-instance activation guard. Called when the audio graph is torn
 * down (project open/switch), so the next generation re-activates the incoming
 * project's persisted native plugins instead of treating them as already live.
 *
 * The latency and bridge-cost sinks go with them: they close over the outgoing
 * project's device ids, so keeping them would route the next generation's
 * pushes into a registry entry for a device that no longer exists.
 */
export function clearLoadedExternalPlugins(): void {
    for (const instanceId of externalPluginEditorTouchState.activations.keys()) {
        setExternalPluginEditorTouchActivation(instanceId, undefined);
    }
    externalPluginStateCaptureAuthority.invalidateAll();
    loadedExternalInstances.clear();
    loadedExternalInstancePluginIds.clear();
    loadedExternalInstancePluginNames.clear();
    loadedExternalInstancePortableIds.clear();
    externalLatencyReporters.clear();
    externalPluginActivationEpoch.current += 1;
    externalPluginActivationTasks.clear();
    externalPluginActivationOutcomes.clear();
    // The markers belong to the outgoing generation's instances.
    externalPluginRestoreFailures.clear();
    warnedExternalPluginRestoreFailures.clear();
    externalPluginActivationStore.set(defaultExternalPluginActivationState);
    // The parameter snapshots belong to the outgoing generation's instances.
    externalPluginParameterStore.set(defaultExternalPluginParameterState);
    clearExternalPluginParameterReadState();
    // So do the tails they reported.
    resetExternalPluginTails();
    tailRevisionsDuringLoad.clear();
    // And the out-of-service messages written to their slots.
    externalPluginServiceMessages.clear();
    acceptedExternalPluginStates.clear();
    locallyEditedExternalInstances.clear();
    externalPluginRemoteStateMessages.clear();
    failedExternalPluginRestoreChunks.clear();
}
