/**
 * Drop everything this process recorded about one external plugin instance.
 *
 * Shared by `unloadPlugin.ts`, which forgets an instance the native host
 * retired on request, and `forgetRetiredPluginInstances.ts`, which forgets the
 * ones an engine retire destroyed without being asked.
 */

import {
    defaultExternalPluginActivationState,
    externalPluginActivationStore,
} from '../../stores/externalPluginActivationStore';
import { dropExternalPluginParameterSnapshot } from '../../stores/externalPluginParameterStore';
import { dropExternalPluginTail } from '../../stores/externalPluginTailStore';
import { defaultPluginGuiState, pluginGuiStore } from '../../stores/pluginGuiStore';

import { clearExternalPluginSyncTracking } from './clearExternalPluginSyncTracking';
import { externalLatencyReporters } from './externalLatencyReporters';
import { externalPluginActivationOutcomes, externalPluginActivationTasks } from './externalPluginActivationTasks';
import { externalPluginRestoreFailures, warnedExternalPluginRestoreFailures } from './externalPluginRestoreFailures';
import { externalPluginServiceMessages } from './externalPluginServiceMessages';
import { externalPluginStateCaptureAuthority } from './externalPluginStateCaptureAuthority';
import {
    loadedExternalInstancePluginIds,
    loadedExternalInstancePluginNames,
    loadedExternalInstancePortableIds,
    loadedExternalInstances,
} from './loadedExternalInstances';
import { pluginGuiShownWindowLabels } from './pluginGuiState';
import { setExternalPluginEditorTouchActivation } from './setExternalPluginEditorTouchActivation';
import { tailRevisionsDuringLoad } from './tailRevisionsDuringLoad';

export function forgetPluginInstance(instanceId: string): void {
    setExternalPluginEditorTouchActivation(instanceId, undefined);
    externalPluginStateCaptureAuthority.invalidate(instanceId);
    loadedExternalInstances.delete(instanceId);
    loadedExternalInstancePluginIds.delete(instanceId);
    loadedExternalInstancePluginNames.delete(instanceId);
    loadedExternalInstancePortableIds.delete(instanceId);
    externalLatencyReporters.delete(instanceId);
    externalPluginActivationTasks.delete(instanceId);
    externalPluginActivationOutcomes.delete(instanceId);
    // The instance is gone; a stale marker would preserve a chunk for a plugin
    // that no longer exists instead of letting a fresh instance capture.
    externalPluginRestoreFailures.delete(instanceId);
    warnedExternalPluginRestoreFailures.delete(instanceId);
    // The parameters described an instance that no longer exists; leaving them
    // would keep offering automation targets for a destroyed plugin.
    dropExternalPluginParameterSnapshot(instanceId);
    // A destroyed instance rings for nothing; an export must not reserve its tail.
    dropExternalPluginTail(instanceId);
    tailRevisionsDuringLoad.delete(instanceId);
    externalPluginServiceMessages.delete(instanceId);
    clearExternalPluginSyncTracking(instanceId);
    externalPluginActivationStore.update((state) => {
        const byInstanceId = { ...(state ?? defaultExternalPluginActivationState).byInstanceId };
        delete byInstanceId[instanceId];
        return { ...(state ?? defaultExternalPluginActivationState), byInstanceId };
    });
    // Unloading destroys the editor window without the OS reporting a close, so
    // nothing else will ever retract an `isOpen` left standing here.
    pluginGuiShownWindowLabels.delete(instanceId);
    pluginGuiStore.update((state) => {
        const byInstanceId = { ...(state ?? defaultPluginGuiState).byInstanceId };
        delete byInstanceId[instanceId];
        return { ...(state ?? defaultPluginGuiState), byInstanceId };
    });
}
