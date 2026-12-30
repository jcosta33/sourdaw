import { trackStore } from '#/modules/Arrangement/stores';
import { captureProjectTransitionAuthority } from '#/modules/Project/useCases';

import { DEFAULT_MACRO_MAPPINGS, type FermenterMacroMapping, type FermenterPatch } from '../models/FermenterPatch';
import { cloneFermenterPatch, fermenterPatchesEqual, revertFermenterPatch } from '../models/FermenterPatchState';
import { getFermenterState } from '../stores/fermenterStore';

import { applyFermenterMacroMapping } from './applyFermenterMacroMapping';
import { loadFermenterPatchWithAudio } from './fermenterParamBridge/loadFermenterPatchWithAudio';
import { readFermenterPatchOwner } from './readFermenterPatchOwner';
import { readFermenterRemountKey } from './readFermenterRemountKey';
import { reconcileFermenterPatchFromProject } from './reconcileFermenterPatchFromProject';

type MacroAxis = 0 | 1;

const MACRO_AXES: readonly MacroAxis[] = [0, 1];

function macroMapping(patch: FermenterPatch, index: MacroAxis): FermenterMacroMapping {
    return patch.macroMappings?.[index] ?? DEFAULT_MACRO_MAPPINGS[index] ?? { targets: [] };
}

/** Whether every field the axis controls still holds what this gesture last wrote there. */
function axisStillOwns(current: FermenterPatch, reference: FermenterPatch, index: MacroAxis): boolean {
    if (current.macros[index] !== reference.macros[index]) {
        return false;
    }
    const mapping = macroMapping(current, index);
    if (JSON.stringify(mapping) !== JSON.stringify(macroMapping(reference, index))) {
        return false;
    }
    return mapping.targets.every((target) => Object.is(current[target.target], reference[target.target]));
}

function applyOwnedAxes({
    patch,
    x,
    y,
    owned,
}: {
    patch: FermenterPatch;
    x: number;
    y: number;
    owned: readonly [boolean, boolean];
}): FermenterPatch {
    let next = patch;
    if (owned[0]) {
        next = applyFermenterMacroMapping({ patch: next, index: 0, value: x });
    }
    if (owned[1]) {
        next = applyFermenterMacroMapping({ patch: next, index: 1, value: y });
    }
    return next;
}

/**
 * One drag on the macro pad. Each pointer sample writes the axes it still owns and their mapped targets as it
 * comes, outside history; releasing leaves the last sample written. An axis or target another writer changes
 * leaves the gesture. Cancelling puts back what was held at the press, save what something else has changed since.
 * Neither writes once the project or the device is no longer the one pressed on.
 */
export function beginFermenterMacroGesture(deviceId: string) {
    const authority = captureProjectTransitionAuthority();
    const owner = readFermenterPatchOwner(deviceId);
    const held = cloneFermenterPatch(getFermenterState(deviceId).patch);
    /** The patch holding only this gesture's writes after the last sample, once one has been written. */
    let written: FermenterPatch | null = null;
    const owned: [boolean, boolean] = [true, true];
    const pressedOn = readFermenterRemountKey(deviceId);
    let closed = false;
    let accepted = true;
    let moved = false;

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
            // Grabbing the resting dot must not write its mapped targets until the pointer actually moves.
            if (!moved && x === held.macros[0] && y === held.macros[1]) {
                return accepted;
            }
            moved = true;
            const current = getFermenterState(deviceId).patch;
            const reference = written ?? held;
            for (const index of MACRO_AXES) {
                if (owned[index] && !axisStillOwns(current, reference, index)) {
                    owned[index] = false;
                }
            }
            const next = applyOwnedAxes({ patch: current, x, y, owned });
            if (fermenterPatchesEqual(next, current)) {
                return accepted;
            }
            loadFermenterPatchWithAudio(deviceId, next);
            accepted = fermenterPatchesEqual(getFermenterState(deviceId).patch, next);
            if (accepted) {
                // The gesture's own record leaves out any field another writer changed in the live patch.
                written = cloneFermenterPatch(applyOwnedAxes({ patch: reference, x, y, owned }));
            }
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
