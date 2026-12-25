import { captureProjectTransitionAuthority } from '#/modules/Project/useCases';

import { type FermenterPatch } from '../models/FermenterPatch';
import { cloneFermenterPatch } from '../models/FermenterPatchState';
import { getFermenterState } from '../stores/fermenterStore';

import { applyMorphedPatch } from './presetMorph/applyMorphedPatch';
import { readFermenterPatchOwner } from './readFermenterPatchOwner';

/**
 * One drag on the scene morph pad. Each sample is written as it comes; reverting writes back the patch held at
 * the press. Neither writes once the project or the device is no longer the one pressed on.
 */
export function beginFermenterMorphGesture(deviceId: string) {
    const authority = captureProjectTransitionAuthority();
    const owner = readFermenterPatchOwner(deviceId);
    const held = cloneFermenterPatch(getFermenterState(deviceId).patch);
    let applied = false;
    const isCurrent = (): boolean => authority.isCurrent() && readFermenterPatchOwner(deviceId) === owner;

    return {
        apply(patch: FermenterPatch): boolean {
            if (!isCurrent()) {
                return false;
            }
            applyMorphedPatch(deviceId, patch);
            applied = true;
            return true;
        },
        revert(): void {
            if (applied && isCurrent()) {
                applyMorphedPatch(deviceId, held);
            }
        },
    };
}
