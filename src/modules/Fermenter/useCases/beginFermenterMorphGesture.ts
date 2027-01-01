import { trackStore } from '#/modules/Arrangement/stores';
import { captureProjectTransitionAuthority } from '#/modules/Project/useCases';

import { type FermenterPatch } from '../models/FermenterPatch';
import { cloneFermenterPatch, fermenterPatchesEqual, revertFermenterPatch } from '../models/FermenterPatchState';
import { getFermenterState } from '../stores/fermenterStore';

import { applyMorphedPatch } from './presetMorph/applyMorphedPatch';
import { readFermenterPatchOwner } from './readFermenterPatchOwner';
import { readFermenterRemountKey } from './readFermenterRemountKey';
import { reconcileFermenterPatchFromProject } from './reconcileFermenterPatchFromProject';

/**
 * One drag on the scene morph pad. Each sample is written as it comes; reverting puts back what was held at the
 * press, save what something else has changed since. Neither writes once the project or the device is no longer
 * the one pressed on. Reverting then only brings the panel and the engine to what the project holds, since a
 * sample still queued is refused and would leave the panel ahead of it.
 */
export function beginFermenterMorphGesture(deviceId: string) {
    const authority = captureProjectTransitionAuthority();
    const owner = readFermenterPatchOwner(deviceId);
    const held = cloneFermenterPatch(getFermenterState(deviceId).patch);
    /** The patch as the store held it after the last sample, once one has been written. */
    let written: FermenterPatch | null = null;
    const pressedOn = readFermenterRemountKey(deviceId);

    function isCurrent(): boolean {
        return authority.isCurrent() && readFermenterPatchOwner(deviceId) === owner;
    }

    /** For the device of that id in the project pressed in, unless its track is frozen. */
    function followProject(): void {
        if (!authority.isCurrent() || readFermenterRemountKey(deviceId) !== pressedOn) {
            return;
        }
        const track = trackStore.value?.tracks.find((each) => each.devices.some((device) => device.id === deviceId));
        if (track?.frozen) {
            return;
        }
        reconcileFermenterPatchFromProject(deviceId);
    }

    return {
        apply(patch: FermenterPatch): boolean {
            if (!isCurrent()) {
                return false;
            }
            if (!applyMorphedPatch(deviceId, patch)) {
                return false;
            }
            written = cloneFermenterPatch(getFermenterState(deviceId).patch);
            return true;
        },
        revert(): void {
            if (written === null) {
                return;
            }
            if (!isCurrent()) {
                followProject();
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
