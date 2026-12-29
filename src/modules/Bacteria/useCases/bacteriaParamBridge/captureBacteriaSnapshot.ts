import { inject } from '#/infra/di/inject';

import {
    bacteriaStore,
    getBacteriaState,
    loadBacteriaPatch,
    markBacteriaPatchHydrated,
    setBacteriaSnapshotValues,
} from '../../stores/bacteriaStore';
import { findProjectDeviceState } from '../findProjectDeviceState';
import { hydrateBacteriaPatchFromProject } from '../hydrateBacteriaPatchFromProject';
import { isBacteriaPatchHydratedFromCurrentProject } from '../isBacteriaPatchHydratedFromCurrentProject';

import { bacteriaParamBridgeDependencies } from './bacteriaParamBridgeDependencies';
import { flattenPatchParams } from './flattenPatchParams';

/** The four morph corners, in the order the pad and the patch store them. */
export const MORPH_CORNER_COUNT = 4;

/**
 * Capture the device's current flattened patch values into one morph corner.
 *
 * The write is the owning module's store mutation — the same route every other
 * panel control takes — so the component never touches `bacteriaStore`
 * directly. Captured corners persist to project truth via `deviceState`
 * (`initBacteriaModAssignmentsPersistence`); nothing here reaches the audio
 * engine until the XY pad interpolates them into scalar param writes.
 */
export const captureBacteriaSnapshot = inject(bacteriaParamBridgeDependencies)(
    ({ resolveEligibleDeviceWriteTarget: resolveEligibleDeviceWriteTargetFn }) =>
        function captureBacteriaSnapshot(deviceId: string, cornerIndex: number): void {
            const target = resolveEligibleDeviceWriteTargetFn(deviceId);
            if (target.status !== 'eligible') {
                return;
            }
            if (cornerIndex < 0 || cornerIndex >= MORPH_CORNER_COUNT) {
                return;
            }
            if (!isBacteriaPatchHydratedFromCurrentProject(deviceId)) {
                hydrateBacteriaPatchFromProject(deviceId);
            }
            if (!(deviceId in (bacteriaStore.value ?? {}))) {
                const baseline = getBacteriaState(deviceId).patch;
                loadBacteriaPatch(deviceId, {
                    ...baseline,
                    bands: structuredClone(baseline.bands),
                    snapshots: structuredClone(baseline.snapshots),
                });
                markBacteriaPatchHydrated(deviceId, findProjectDeviceState(deviceId));
            }

            setBacteriaSnapshotValues(deviceId, cornerIndex, flattenPatchParams(getBacteriaState(deviceId).patch));
        }
);
