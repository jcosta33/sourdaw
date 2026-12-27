import { type FermenterPatch } from '../../models/FermenterPatch';
import { fermenterStore, getFermenterState } from '../../stores/fermenterStore';
import { getFermenterDependencies } from '../getFermenterDependencies';
import { hydrateFermenterFromProject } from '../hydrateFermenterFromProject';

import { loadFermenterPatchWithAudio } from './loadFermenterPatchWithAudio';

/** Resolve the descriptor's scalar law before joining the device's frame write. */
export function setFermenterParamWithAudio(deviceId: string, key: keyof FermenterPatch, value: number): void {
    if (!Number.isFinite(value)) {
        return;
    }
    const { clampDeviceParameterValue } = getFermenterDependencies();
    const boundedValue = clampDeviceParameterValue({ deviceType: 'fermenter', paramId: key, value });
    const patch =
        fermenterStore.value?.[deviceId]?.patch ??
        hydrateFermenterFromProject(deviceId) ??
        getFermenterState(deviceId).patch;
    const nextPatch: FermenterPatch = { ...patch, [key]: boundedValue };
    if (key === 'numLayers') {
        // Match Rust (`value as usize`) and Array.from truncation when clamping activeLayer.
        const maxActiveLayer = Math.max(0, Math.floor(boundedValue) - 1);
        if (nextPatch.activeLayer > maxActiveLayer) {
            nextPatch.activeLayer = clampDeviceParameterValue({
                deviceType: 'fermenter',
                paramId: 'activeLayer',
                value: maxActiveLayer,
            });
        }
    }
    loadFermenterPatchWithAudio(deviceId, nextPatch);
}
