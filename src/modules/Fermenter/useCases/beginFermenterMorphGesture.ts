import { captureProjectTransitionAuthority } from '#/modules/Project/useCases';

import { type FermenterPatch } from '../models/FermenterPatch';
import { cloneFermenterPatch, fermenterPatchesEqual, revertFermenterPatch } from '../models/FermenterPatchState';
import { getFermenterState } from '../stores/fermenterStore';

import { applyMorphedPatch } from './presetMorph/applyMorphedPatch';
import { readFermenterPatchOwner } from './readFermenterPatchOwner';

/**
 * One drag on the scene morph pad. Each sample is written as it comes; reverting puts back what was held at the
 * press, save what something else has changed since. Neither writes once the project or the device is no longer
 * the one pressed on.
 */
export function beginFermenterMorphGesture(deviceId: string) {
    const authority = captureProjectTransitionAuthority();
    const owner = readFermenterPatchOwner(deviceId);
    const held = cloneFermenterPatch(getFermenterState(deviceId).patch);
    /** The patch as the store held it after the last sample, once one has been written. */
    let written: FermenterPatch | null = null;
    const isCurrent = (): boolean => authority.isCurrent() && readFermenterPatchOwner(deviceId) === owner;

    return {
        apply(patch: FermenterPatch): boolean {
            if (!isCurrent()) {
                return false;
            }
            applyMorphedPatch(deviceId, patch);
            written = cloneFermenterPatch(getFermenterState(deviceId).patch);
            return true;
        },
        revert(): void {
            if (written === null || !isCurrent()) {
                return;
            }
            const current = getFermenterState(deviceId).patch;
            const reverted = revertFermenterPatch({ held, written, current });
            if (!fermenterPatchesEqual(reverted, current)) {
                applyMorphedPatch(deviceId, reverted);
            }
        },
    };
}
