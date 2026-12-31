import { useEffect } from 'react';

import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { trackStore, type TrackStoreState } from '#/modules/Arrangement/stores';

import { ensurePadInstance } from '../../stores/padStore';
import { ensureSliceInstance } from '../../stores/sliceStore';
import { ensureCrumbsInstanceFromProject } from '../../useCases/crumbsLifecycle/ensureCrumbsInstanceFromProject';
import { hydrateCrumbsParametersFromProject } from '../../useCases/hydrateCrumbsParametersFromProject';
import { syncCrumbsRecordingState } from '../../useCases/recording/syncCrumbsRecordingState';

function selectProjectParameterValues(state: TrackStoreState | null, deviceId: string): Record<string, number> | null {
    for (const track of state?.tracks ?? []) {
        const device = track.devices.find((candidate) => candidate.id === deviceId);
        if (device) {
            return device.parameterValues;
        }
    }
    return null;
}

/**
 * Prepares what the panel reads and keeps its knobs in step with the project.
 *
 * The native instance is not the panel's to own: it follows the device's presence on the project, created
 * and destroyed by `syncCrumbsNativeInstances`, so the sampler sounds whether or not anyone has this window
 * open. The stores are only ensured here for the browser build and for the frame before the sync's own
 * ensure lands.
 */
export function useCrumbsPanelSetup(deviceId: string): void {
    const projectParameterValues = useStoreSelector(trackStore, (project) =>
        selectProjectParameterValues(project, deviceId)
    );

    useEffect(() => {
        // Seeded from project truth, not from the module default: on a reload the
        // panel can mount before the engine chain is built, and a default entry
        // written first would shadow the saved sample for the rest of the session.
        ensureCrumbsInstanceFromProject(deviceId);
        ensurePadInstance(deviceId);
        ensureSliceInstance(deviceId);
        void syncCrumbsRecordingState(deviceId, 'reconcile');
    }, [deviceId]);

    useEffect(() => {
        if (projectParameterValues) {
            hydrateCrumbsParametersFromProject(deviceId);
        }
    }, [deviceId, projectParameterValues]);
}
