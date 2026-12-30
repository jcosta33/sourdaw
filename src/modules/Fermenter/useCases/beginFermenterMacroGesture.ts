import { trackStore } from '#/modules/Arrangement/stores';
import { captureProjectTransitionAuthority } from '#/modules/Project/useCases';

import { type FermenterPatch } from '../models/FermenterPatch';
import { cloneFermenterPatch, fermenterPatchesEqual, revertFermenterPatch } from '../models/FermenterPatchState';
import { getFermenterState } from '../stores/fermenterStore';

import { applyFermenterMacroMapping } from './applyFermenterMacroMapping';
import { loadFermenterPatchWithAudio } from './fermenterParamBridge/loadFermenterPatchWithAudio';
import { readFermenterPatchOwner } from './readFermenterPatchOwner';
import { readFermenterRemountKey } from './readFermenterRemountKey';
import { reconcileFermenterPatchFromProject } from './reconcileFermenterPatchFromProject';

/**
 * One drag on the macro pad. Each pointer sample writes both macros and their mapped targets as it comes,
 * outside history; releasing leaves the last sample written. Cancelling puts back what was held at the press,
 * save what something else has changed since. Neither writes once the project or the device is no longer the
 * one pressed on.
 */
export function beginFermenterMacroGesture(deviceId: string) {
    const authority = captureProjectTransitionAuthority();
    const owner = readFermenterPatchOwner(deviceId);
    const held = cloneFermenterPatch(getFermenterState(deviceId).patch);
    /** The patch as the store held it after the last sample, once one has been written. */
    let written: FermenterPatch | null = null;
    const pressedOn = readFermenterRemountKey(deviceId);
    let closed = false;
    let accepted = true;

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
        preview(x: number, y: number): boolean {
            if (closed || !isCurrent()) {
                return false;
            }
            const current = getFermenterState(deviceId).patch;
            // A press on the dot or a move along an axis the pair already has changes nothing.
            if (x === current.macros[0] && y === current.macros[1]) {
                return true;
            }
            const withBrightness = applyFermenterMacroMapping({ patch: current, index: 0, value: x });
            const next = applyFermenterMacroMapping({ patch: withBrightness, index: 1, value: y });
            loadFermenterPatchWithAudio(deviceId, next);
            written = cloneFermenterPatch(getFermenterState(deviceId).patch);
            accepted = fermenterPatchesEqual(written, next);
            return accepted;
        },
        /** The last sample is already a project write, so release has nothing further to hand over. */
        commit(): boolean {
            if (closed) {
                return false;
            }
            closed = true;
            return accepted && isCurrent();
        },
        cancel(): void {
            if (closed) {
                return;
            }
            closed = true;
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
                loadFermenterPatchWithAudio(deviceId, reverted);
            }
        },
    };
}
