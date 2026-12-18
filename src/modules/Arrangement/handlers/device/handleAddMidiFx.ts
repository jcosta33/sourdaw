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
    isStringArray,
    isValidMidiFxSnapshot,
    matchesExpectedMidiFxIds,
    readMidiFxTargetTrack,
} from './midiFxGuards';

type AddMidiFxAction = Extract<AppAction, { type: 'addMidiFx' }>;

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

function isValidAddInverseExpectedFx(action: AddMidiFxAction, expectedFx: unknown): boolean {
    if (expectedFx === undefined) {
        return true;
    }
    return (
        isValidMidiFxSnapshot(expectedFx) &&
        expectedFx.id === action.payload.fxId &&
        expectedFx.type === action.payload.fxType
    );
}

function validateAddInverse(action: AddMidiFxAction, inverseAction: AppAction | null): boolean {
    if (
        !inverseAction ||
        inverseAction.type !== 'removeMidiFx' ||
        inverseAction.payload.trackId !== action.payload.trackId ||
        inverseAction.payload.fxId !== action.payload.fxId
    ) {
        return false;
    }
    if (!isValidAddInverseExpectedFx(action, inverseAction.payload.expectedFx)) {
        return false;
    }
    if (inverseAction.payload.expectedMidiFxIds === undefined) {
        return true;
    }
    return (
        isStringArray(inverseAction.payload.expectedMidiFxIds) &&
        inverseAction.payload.expectedMidiFxIds.at(-1) === action.payload.fxId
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
    expectedAfter: readonly string[] | undefined
): boolean {
    if (redoAction === undefined) {
        return true;
    }
    if (!matchesAddRedoPayload(action, redoAction) || redoAction.type !== 'addMidiFx') {
        return false;
    }
    const expectedBefore = redoAction.payload.expectedMidiFxIds;
    if (expectedBefore === undefined) {
        return true;
    }
    if (!isStringArray(expectedBefore)) {
        return false;
    }
    if (expectedAfter === undefined) {
        return true;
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
        if (
            action.type !== 'addMidiFx' ||
            action.payload.restore !== undefined ||
            typeof action.payload.fxId !== 'string' ||
            action.payload.fxId.length === 0
        ) {
            return false;
        }
        if (!validateAddInverse(action, inverseAction)) {
            return false;
        }
        const expectedAfter =
            inverseAction?.type === 'removeMidiFx' ? inverseAction.payload.expectedMidiFxIds : undefined;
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
