import { inject } from '#/infra/di/inject';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { isSupportedBacteriaDeviceState } from '../../models/isSupportedBacteriaDeviceState';
import {
    bacteriaStore,
    getBacteriaState,
    loadBacteriaPatch,
    markBacteriaPatchHydrated,
    setBacteriaSnapshotValues,
} from '../../stores/bacteriaStore';
import { ownsPendingBacteriaField } from '../bacteriaPendingFieldBaselines';
import { captureBacteriaDeviceIncarnation } from '../captureBacteriaDeviceIncarnation';
import { findProjectDeviceState } from '../findProjectDeviceState';
import { hydrateBacteriaPatchFromProject } from '../hydrateBacteriaPatchFromProject';
import { isBacteriaPatchHydratedFromCurrentProject } from '../isBacteriaPatchHydratedFromCurrentProject';
import { isBacteriaSnapshotsDocumented } from '../isBacteriaSnapshotsDocumented';
import { isReliableBacteriaFieldBaseline } from '../isReliableBacteriaFieldBaseline';

import { bacteriaParamBridgeDependencies } from './bacteriaParamBridgeDependencies';
import { flattenPatchParams } from './flattenPatchParams';

/** The four morph corners, in the order the pad and the patch store them. */
export const MORPH_CORNER_COUNT = 4;

function ensureSnapshotSession(deviceId: string): void {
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
}

function canCaptureSnapshot(deviceId: string): boolean {
    const snapshots = getBacteriaState(deviceId).patch.snapshots;
    return (
        isBacteriaPatchHydratedFromCurrentProject(deviceId) &&
        isReliableBacteriaFieldBaseline(deviceId) &&
        (isBacteriaSnapshotsDocumented(deviceId, snapshots) ||
            ownsPendingBacteriaField(deviceId, 'snapshots', snapshots)) &&
        !!captureBacteriaDeviceIncarnation(deviceId)
    );
}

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
            if (!isSupportedBacteriaDeviceState(findProjectDeviceState(deviceId))) {
                notifyUser('This Bacteria device state version is unsupported. The snapshot was not saved.', 'warning');
                return;
            }
            if (cornerIndex < 0 || cornerIndex >= MORPH_CORNER_COUNT) {
                return;
            }
            ensureSnapshotSession(deviceId);
            if (!canCaptureSnapshot(deviceId)) {
                notifyUser('The Bacteria snapshot cannot be saved until the device state is loaded.', 'warning');
                return;
            }
            setBacteriaSnapshotValues(deviceId, cornerIndex, flattenPatchParams(getBacteriaState(deviceId).patch));
        }
);
