import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import {
    cloneMappingSnapshot,
    cloneMappingTarget,
    cloneModulatorData,
    sameMappingTarget,
} from './modulationConflictGuards';

type AddMappingPayload = Extract<AppAction, { type: 'addMapping' }>['payload'];
type RemoveMappingPayload = Extract<AppAction, { type: 'removeMapping' }>['payload'];
type AddModulatorPayload = Extract<AppAction, { type: 'addModulator' }>['payload'];
type RemoveModulatorPayload = Extract<AppAction, { type: 'removeModulator' }>['payload'];
type UpdateModulatorPayload = Extract<AppAction, { type: 'updateModulator' }>['payload'];
type ModulatorPatch = UpdateModulatorPayload['patch'];

function areAddMappingLegsValid(
    forward: AddMappingPayload,
    inverse: RemoveMappingPayload,
    redo: AddMappingPayload
): boolean {
    if (inverse.modulatorId !== forward.modulatorId || redo.modulatorId !== forward.modulatorId) {
        return false;
    }
    if (!valuesEqual(inverse.target, cloneMappingTarget(forward.mapping))) {
        return false;
    }
    if (!valuesEqual(inverse.expectedMapping, cloneMappingSnapshot(forward.mapping))) {
        return false;
    }
    return valuesEqual(inverse.expectedMapping, redo.mapping) && redo.expectedAbsent === true;
}

function areRemoveMappingLegsValid(
    forward: RemoveMappingPayload,
    inverse: AddMappingPayload,
    redo: RemoveMappingPayload
): boolean {
    if (inverse.modulatorId !== forward.modulatorId || redo.modulatorId !== forward.modulatorId) {
        return false;
    }
    if (!valuesEqual(redo.target, cloneMappingTarget(forward.target))) {
        return false;
    }
    if (!valuesEqual(inverse.mapping, redo.expectedMapping) || !sameMappingTarget(inverse.mapping, redo.target)) {
        return false;
    }
    return inverse.expectedAbsent === true;
}

function areRemoveModulatorLegsValid(
    forward: RemoveModulatorPayload,
    inverse: AddModulatorPayload,
    redo: RemoveModulatorPayload
): boolean {
    if (inverse.modulatorId !== forward.modulatorId || redo.modulatorId !== forward.modulatorId) {
        return false;
    }
    const expected = redo.expectedModulator;
    if (expected === undefined || expected.id !== forward.modulatorId) {
        return false;
    }
    return valuesEqual(inverse.modulator, cloneModulatorData(expected));
}

function buildAppliedPatch(patch: ModulatorPatch): ModulatorPatch {
    const applied: ModulatorPatch = {};
    if (patch.name !== undefined) {
        applied.name = patch.name;
    }
    if (patch.enabled !== undefined) {
        applied.enabled = patch.enabled;
    }
    if (patch.trackId !== undefined) {
        applied.trackId = patch.trackId;
    }
    return applied;
}

function hasSamePatchKeys(left: ModulatorPatch, right: ModulatorPatch): boolean {
    return (
        Object.keys(left).length === Object.keys(right).length &&
        Object.hasOwn(left, 'name') === Object.hasOwn(right, 'name') &&
        Object.hasOwn(left, 'enabled') === Object.hasOwn(right, 'enabled') &&
        Object.hasOwn(left, 'trackId') === Object.hasOwn(right, 'trackId')
    );
}

function areUpdateModulatorLegsValid(
    forward: UpdateModulatorPayload,
    inverse: UpdateModulatorPayload,
    redo: UpdateModulatorPayload
): boolean {
    if (inverse.modulatorId !== forward.modulatorId || redo.modulatorId !== forward.modulatorId) {
        return false;
    }
    const applied = buildAppliedPatch(forward.patch);
    if (!valuesEqual(inverse.expectedPatch, applied) || !valuesEqual(redo.patch, applied)) {
        return false;
    }
    return valuesEqual(inverse.patch, redo.expectedPatch) && hasSamePatchKeys(inverse.patch, applied);
}

export function isAddMappingSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'addMapping') {
        return false;
    }
    if (inverseAction === null) {
        return redoAction === undefined;
    }
    if (inverseAction.type !== 'removeMapping' || redoAction?.type !== 'addMapping') {
        return false;
    }
    return areAddMappingLegsValid(action.payload, inverseAction.payload, redoAction.payload);
}

export function isRemoveMappingSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'removeMapping') {
        return false;
    }
    if (inverseAction === null) {
        return redoAction === undefined;
    }
    if (inverseAction.type !== 'addMapping' || redoAction?.type !== 'removeMapping') {
        return false;
    }
    return areRemoveMappingLegsValid(action.payload, inverseAction.payload, redoAction.payload);
}

export function isRemoveModulatorSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'removeModulator') {
        return false;
    }
    if (inverseAction === null) {
        return redoAction === undefined;
    }
    if (inverseAction.type !== 'addModulator' || redoAction?.type !== 'removeModulator') {
        return false;
    }
    return areRemoveModulatorLegsValid(action.payload, inverseAction.payload, redoAction.payload);
}

export function isUpdateModulatorSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'updateModulator') {
        return false;
    }
    if (inverseAction === null) {
        return redoAction === undefined;
    }
    if (inverseAction.type !== 'updateModulator' || redoAction?.type !== 'updateModulator') {
        return false;
    }
    return areUpdateModulatorLegsValid(action.payload, inverseAction.payload, redoAction.payload);
}
