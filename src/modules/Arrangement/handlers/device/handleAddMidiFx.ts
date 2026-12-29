import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerDescribeResult } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { type MidiFxSnapshot } from '../../events/arrangementDeviceAppActions';
import { type Track } from '../../models/Track';
import { trackUsesEntityId } from '../../models/TrackUsesEntityId';
import { addMidiFx } from '../../useCases/device/addMidiFx';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import {
    hasMidiFxIdCollision,
    isSameMidiFxSnapshot,
    isStringArray,
    isValidMidiFxSnapshot,
    matchesExpectedMidiFxIds,
    readMidiFxTargetTrack,
} from './midiFxGuards';

type AddMidiFxAction = Extract<AppAction, { type: 'addMidiFx' }>;
type MidiFxRestore = NonNullable<AddMidiFxAction['payload']['restore']>;
type RestoreAddEntry = {
    readonly restore: MidiFxRestore;
    readonly expectedBefore: readonly string[];
};

const pendingBareChains = new WeakMap<object, { beforeIds: string[]; afterIds: string[] }>();

function resolveFxId(action: AddMidiFxAction): string | undefined {
    const restore = action.payload.restore;
    if (restore !== undefined) {
        return isRecord(restore) && isRecord(restore.fx) && typeof restore.fx.id === 'string'
            ? restore.fx.id
            : undefined;
    }
    return action.payload.fxId;
}

function finalizeBareChain(action: AddMidiFxAction, beforeIds: readonly string[]): void {
    const pending = pendingBareChains.get(action);
    if (!pending) {
        return;
    }
    pendingBareChains.delete(action);
    const afterIds = readMidiFxTargetTrack(action.payload.trackId)?.midiFx.map((fx) => fx.id) ?? [];
    pending.beforeIds.splice(0, pending.beforeIds.length, ...beforeIds);
    pending.afterIds.splice(0, pending.afterIds.length, ...afterIds);
}

function isValidRestoreForTrack(action: AddMidiFxAction, track: Track): boolean {
    const restore = action.payload.restore;
    if (!restore) {
        return true;
    }
    if (!isValidMidiFxSnapshot(restore.fx)) {
        return false;
    }
    const existingLength = track.midiFx.length;
    return (
        restore.fx.type === action.payload.fxType &&
        Number.isSafeInteger(restore.atIndex) &&
        restore.atIndex >= 0 &&
        restore.atIndex <= existingLength &&
        (action.payload.fxId === undefined || action.payload.fxId === restore.fx.id)
    );
}

function isValidAddInverseExpectedFx(action: AddMidiFxAction, fxId: string, expectedFx: unknown): boolean {
    if (!isValidMidiFxSnapshot(expectedFx)) {
        return false;
    }
    return isSameMidiFxSnapshot(expectedFx, buildCreatedFxSnapshot(action, fxId));
}

function validateAddInverse(action: AddMidiFxAction, fxId: string, inverseAction: AppAction | null): boolean {
    if (
        !inverseAction ||
        inverseAction.type !== 'removeMidiFx' ||
        inverseAction.payload.trackId !== action.payload.trackId ||
        inverseAction.payload.fxId !== fxId
    ) {
        return false;
    }
    if (!isValidAddInverseExpectedFx(action, fxId, inverseAction.payload.expectedFx)) {
        return false;
    }
    return (
        isStringArray(inverseAction.payload.expectedMidiFxIds) &&
        inverseAction.payload.expectedMidiFxIds.at(-1) === fxId
    );
}

function matchesAddRedoPayload(action: AddMidiFxAction, redoAction: AppAction): boolean {
    return (
        redoAction.type === 'addMidiFx' &&
        redoAction.payload.restore === undefined &&
        redoAction.payload.trackId === action.payload.trackId &&
        redoAction.payload.fxId === action.payload.fxId &&
        redoAction.payload.fxType === action.payload.fxType &&
        redoAction.payload.name === action.payload.name
    );
}

function validateAddRedo(
    action: AddMidiFxAction,
    redoAction: AppAction | undefined,
    expectedAfter: readonly string[]
): boolean {
    if (redoAction === undefined) {
        return true;
    }
    if (!matchesAddRedoPayload(action, redoAction) || redoAction.type !== 'addMidiFx') {
        return false;
    }
    const expectedBefore = redoAction.payload.expectedMidiFxIds;
    if (!isStringArray(expectedBefore)) {
        return false;
    }
    return (
        expectedBefore.length + 1 === expectedAfter.length &&
        expectedBefore.every((id, index) => expectedAfter[index] === id)
    );
}

function buildCreatedFxSnapshot(action: AddMidiFxAction, fxId: string): MidiFxSnapshot {
    if (action.payload.restore) {
        return structuredClone(action.payload.restore.fx);
    }
    return {
        id: fxId,
        name: action.payload.name ?? action.payload.fxType.toUpperCase(),
        type: action.payload.fxType,
        bypassed: false,
        parameterValues: {},
    };
}

function readRestoreAddEntry(action: AddMidiFxAction): RestoreAddEntry | null {
    const restore = action.payload.restore;
    if (!isRecord(restore) || !isRecord(restore.fx)) {
        return null;
    }
    if (
        !isValidMidiFxSnapshot(restore.fx) ||
        !Number.isSafeInteger(restore.atIndex) ||
        restore.atIndex < 0 ||
        action.payload.fxId !== restore.fx.id ||
        action.payload.fxType !== restore.fx.type ||
        !isStringArray(action.payload.expectedMidiFxIds) ||
        action.payload.expectedMidiFxIds.includes(restore.fx.id)
    ) {
        return null;
    }
    return {
        restore: { fx: restore.fx, atIndex: restore.atIndex },
        expectedBefore: action.payload.expectedMidiFxIds,
    };
}

function idsWithRestoredFx(entry: RestoreAddEntry): string[] {
    const insertIndex = Math.min(entry.expectedBefore.length, entry.restore.atIndex);
    return [
        ...entry.expectedBefore.slice(0, insertIndex),
        entry.restore.fx.id,
        ...entry.expectedBefore.slice(insertIndex),
    ];
}

function sameIds(actual: readonly string[], expected: readonly string[]): boolean {
    return actual.length === expected.length && actual.every((id, index) => id === expected[index]);
}

function validateRestoreAddInverse(
    action: AddMidiFxAction,
    entry: RestoreAddEntry,
    inverseAction: AppAction | null
): boolean {
    if (inverseAction === null || inverseAction.type !== 'removeMidiFx') {
        return false;
    }
    if (
        inverseAction.payload.trackId !== action.payload.trackId ||
        inverseAction.payload.fxId !== entry.restore.fx.id
    ) {
        return false;
    }
    const { expectedFx, expectedMidiFxIds } = inverseAction.payload;
    if (!isValidMidiFxSnapshot(expectedFx) || !isSameMidiFxSnapshot(expectedFx, entry.restore.fx)) {
        return false;
    }
    if (!isStringArray(expectedMidiFxIds)) {
        return false;
    }
    return sameIds(expectedMidiFxIds, idsWithRestoredFx(entry));
}

function isMatchingRestoreAddRedoFx(entry: RestoreAddEntry, redoFx: unknown): boolean {
    return isValidMidiFxSnapshot(redoFx) && isSameMidiFxSnapshot(redoFx, entry.restore.fx);
}

function validateRestoreAddRedo(
    action: AddMidiFxAction,
    entry: RestoreAddEntry,
    redoAction: AppAction | undefined
): boolean {
    if (redoAction === undefined) {
        return true;
    }
    if (redoAction.type !== 'addMidiFx') {
        return false;
    }
    const redoRestore = redoAction.payload.restore;
    if (!isRecord(redoRestore) || !isRecord(redoRestore.fx)) {
        return false;
    }
    if (
        redoAction.payload.trackId !== action.payload.trackId ||
        redoAction.payload.fxId !== entry.restore.fx.id ||
        redoAction.payload.fxType !== entry.restore.fx.type ||
        !Number.isSafeInteger(redoRestore.atIndex) ||
        redoRestore.atIndex !== entry.restore.atIndex
    ) {
        return false;
    }
    if (!isMatchingRestoreAddRedoFx(entry, redoRestore.fx)) {
        return false;
    }
    const redoExpectedBefore = redoAction.payload.expectedMidiFxIds;
    if (!isStringArray(redoExpectedBefore)) {
        return false;
    }
    return sameIds(redoExpectedBefore, entry.expectedBefore);
}

function hasAddGuardConflict(action: AddMidiFxAction, track: Track | null, fxId: string | undefined): boolean {
    const hasGuards = action.payload.expectedMidiFxIds !== undefined || action.payload.restore !== undefined;
    if (hasGuards) {
        if (
            !track ||
            track.kind !== 'midi' ||
            !matchesExpectedMidiFxIds(track, action.payload.expectedMidiFxIds) ||
            !isValidRestoreForTrack(action, track)
        ) {
            return true;
        }
    }
    return Boolean(fxId && ((track && trackUsesEntityId(track, fxId)) || hasMidiFxIdCollision(fxId)));
}

export const handleAddMidiFx = createHandler<'addMidiFx'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedMidiFxIds !== undefined &&
        (action.payload.restore?.fx.id ?? action.payload.fxId ?? '').length > 0,
    validate: (action, context) => {
        const fxId = resolveFxId(action);
        if (typeof fxId !== 'string' || fxId.length === 0) {
            return false;
        }
        const track = readMidiFxTargetTrack(action.payload.trackId, context);
        if (!track || track.kind !== 'midi') {
            return false;
        }
        if (!isValidRestoreForTrack(action, track)) {
            return false;
        }
        if (!matchesExpectedMidiFxIds(track, action.payload.expectedMidiFxIds)) {
            return false;
        }
        return !hasMidiFxIdCollision(fxId, context);
    },
    validateSessionEntry: ({ action, inverseAction, redoAction }) => {
        if (action.type !== 'addMidiFx') {
            return false;
        }
        // Action History reverts a removal by replaying this restore as a new forward action.
        if (action.payload.restore !== undefined) {
            const entry = readRestoreAddEntry(action);
            if (entry === null) {
                return false;
            }
            return (
                validateRestoreAddInverse(action, entry, inverseAction) &&
                validateRestoreAddRedo(action, entry, redoAction)
            );
        }
        if (typeof action.payload.fxId !== 'string' || action.payload.fxId.length === 0) {
            return false;
        }
        const fxId = action.payload.fxId;
        if (!validateAddInverse(action, fxId, inverseAction)) {
            return false;
        }
        const expectedAfter =
            inverseAction?.type === 'removeMidiFx' ? inverseAction.payload.expectedMidiFxIds : undefined;
        if (!isStringArray(expectedAfter)) {
            return false;
        }
        return validateAddRedo(action, redoAction, expectedAfter);
    },
    describe: (action, context) => {
        const fxId = resolveFxId(action);
        const label =
            action.payload.restore &&
            isRecord(action.payload.restore.fx) &&
            typeof action.payload.restore.fx.name === 'string'
                ? `Restore ${action.payload.restore.fx.name}`
                : `Add ${action.payload.name ?? action.payload.fxType}`;
        const track = readMidiFxTargetTrack(action.payload.trackId, context);
        if (!track || track.kind !== 'midi' || !fxId) {
            return { label, inverseAction: null };
        }
        const beforeIds = track.midiFx.map((fx) => fx.id);
        const createdFx = buildCreatedFxSnapshot(action, fxId);
        const afterIds = [...beforeIds];
        let insertIndex = afterIds.length;
        if (action.payload.restore) {
            insertIndex = Math.max(0, Math.min(afterIds.length, action.payload.restore.atIndex));
        }
        afterIds.splice(insertIndex, 0, fxId);
        const result: HandlerDescribeResult = {
            label,
            inverseAction: {
                type: 'removeMidiFx',
                payload: {
                    trackId: action.payload.trackId,
                    fxId,
                    expectedMidiFxIds: afterIds,
                    expectedFx: createdFx,
                },
            },
        };
        if (!action.payload.restore) {
            result.redoAction = {
                type: 'addMidiFx',
                payload: {
                    ...structuredClone(action.payload),
                    expectedMidiFxIds: beforeIds,
                },
            };
            if (action.payload.expectedMidiFxIds === undefined) {
                pendingBareChains.set(action, { beforeIds, afterIds });
            }
        }
        return result;
    },
    execute: (action) => {
        const fxId = resolveFxId(action);
        const track = readMidiFxTargetTrack(action.payload.trackId);
        if (hasAddGuardConflict(action, track, fxId)) {
            pendingBareChains.delete(action);
            return { status: 'conflict' };
        }
        if (fxId === '') {
            pendingBareChains.delete(action);
            return { status: 'no-write' };
        }
        if (action.payload.restore) {
            pendingBareChains.delete(action);
            const { fx, atIndex } = action.payload.restore;
            const written = addMidiFx(action.payload.trackId, fx.type, fx.name, {
                fxId: fx.id,
                atIndex,
                bypassed: fx.bypassed,
                parameterValues: fx.parameterValues,
            });
            return toHandlerExecutionResult(written);
        }
        const beforeIds = track ? track.midiFx.map((fx) => fx.id) : [];
        const written = addMidiFx(action.payload.trackId, action.payload.fxType, action.payload.name, { fxId });
        if (written) {
            finalizeBareChain(action, beforeIds);
        } else {
            pendingBareChains.delete(action);
        }
        return toHandlerExecutionResult(written);
    },
    undoable: true,
});
