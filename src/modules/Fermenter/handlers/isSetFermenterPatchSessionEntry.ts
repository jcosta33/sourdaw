import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

type PatchAction = Extract<AppAction, { type: 'setFermenterPatch' }>;
type Payload = PatchAction['payload'];

function sharesPatchTarget(forward: Payload, leg: Payload): boolean {
    return (
        leg.deviceId === forward.deviceId &&
        leg.expectedTrackId === forward.expectedTrackId &&
        valuesEqual(leg.expectedDeviceIds, forward.expectedDeviceIds) &&
        leg.expectedTrackFrozen === forward.expectedTrackFrozen &&
        leg.label === forward.label
    );
}

function matchesPatchInverse(forward: Payload, inverse: Payload): boolean {
    return (
        valuesEqual(inverse.before, forward.after) &&
        valuesEqual(inverse.after, forward.before) &&
        valuesEqual(inverse.expectedCurrent, forward.after) &&
        valuesEqual(inverse.beforeProject, forward.afterProject) &&
        valuesEqual(inverse.afterProject, forward.beforeProject) &&
        valuesEqual(inverse.expectedProject, forward.afterProject)
    );
}

function matchesPatchRedo(forward: Payload, redo: Payload): boolean {
    return (
        valuesEqual(redo.before, forward.before) &&
        valuesEqual(redo.after, forward.after) &&
        valuesEqual(redo.expectedCurrent, forward.before) &&
        valuesEqual(redo.beforeProject, forward.beforeProject) &&
        valuesEqual(redo.afterProject, forward.afterProject) &&
        valuesEqual(redo.expectedProject, forward.beforeProject)
    );
}

/**
 * Patch legs carry structured snapshots that survive serialization as fresh objects, so every
 * cross-leg field is compared structurally: undo restores the pre-edit patch guarded on the
 * written patch, and redo re-applies it guarded on the pre-edit patch, on the same target.
 */
export function isSetFermenterPatchSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (
        action.type !== 'setFermenterPatch' ||
        inverseAction?.type !== 'setFermenterPatch' ||
        redoAction?.type !== 'setFermenterPatch'
    ) {
        return false;
    }
    return (
        sharesPatchTarget(action.payload, inverseAction.payload) &&
        sharesPatchTarget(action.payload, redoAction.payload) &&
        matchesPatchInverse(action.payload, inverseAction.payload) &&
        matchesPatchRedo(action.payload, redoAction.payload)
    );
}
