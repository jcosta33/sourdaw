import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { type MidiFxSnapshot } from '../../events/arrangementDeviceAppActions';
import { getTrackEligibility } from '../../stores/trackEligibility';
import { removeMidiFx } from '../../useCases/device/removeMidiFx';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import {
    findTargetMidiFx,
    isSameMidiFxSnapshot,
    isStringArray,
    isValidMidiFxSnapshot,
    matchesExpectedMidiFxIds,
    readMidiFxTargetTrack,
} from './midiFxGuards';

type RemoveMidiFxAction = Extract<AppAction, { type: 'removeMidiFx' }>;

function hasRemoveGuards(action: RemoveMidiFxAction): boolean {
    return action.payload.expectedMidiFxIds !== undefined || action.payload.expectedFx !== undefined;
}

function removeGuardsMatch(action: RemoveMidiFxAction, context?: HandlerValidationContext): boolean {
    const track = readMidiFxTargetTrack(action.payload.trackId, context);
    const fx = findTargetMidiFx(track, action.payload.fxId);
    return (
        track !== null &&
        fx !== undefined &&
        matchesExpectedMidiFxIds(track, action.payload.expectedMidiFxIds) &&
        (action.payload.expectedFx === undefined || isSameMidiFxSnapshot(fx, action.payload.expectedFx))
    );
}

function isValidRemoveInverseRestore(
    action: RemoveMidiFxAction,
    inverseAction: Extract<AppAction, { type: 'addMidiFx' }>,
    expectedMidiFxIds: readonly string[]
): boolean {
    const { restore } = inverseAction.payload;
    if (restore === undefined) {
        return false;
    }
    return (
        isValidMidiFxSnapshot(restore.fx) &&
        restore.fx.id === action.payload.fxId &&
        inverseAction.payload.fxType === restore.fx.type &&
        Number.isSafeInteger(restore.atIndex) &&
        restore.atIndex >= 0 &&
        restore.atIndex <= expectedMidiFxIds.length
    );
}

function validateRemoveInverse(action: RemoveMidiFxAction, inverseAction: AppAction | null): boolean {
    if (
        !inverseAction ||
        inverseAction.type !== 'addMidiFx' ||
        inverseAction.payload.trackId !== action.payload.trackId ||
        inverseAction.payload.fxId !== action.payload.fxId
    ) {
        return false;
    }
    const expectedMidiFxIds = inverseAction.payload.expectedMidiFxIds;
    if (!isStringArray(expectedMidiFxIds)) {
        return false;
    }
    return isValidRemoveInverseRestore(action, inverseAction, expectedMidiFxIds);
}

function validateRemoveRedo(
    action: RemoveMidiFxAction,
    redoAction: AppAction | undefined,
    restoredFx: MidiFxSnapshot,
    afterIds: readonly string[],
    atIndex: number
): boolean {
    if (redoAction === undefined) {
        return true;
    }
    if (
        redoAction.type !== 'removeMidiFx' ||
        redoAction.payload.trackId !== action.payload.trackId ||
        redoAction.payload.fxId !== action.payload.fxId
    ) {
        return false;
    }
    const expectedFx = redoAction.payload.expectedFx;
    if (!isValidMidiFxSnapshot(expectedFx) || !isSameMidiFxSnapshot(expectedFx, restoredFx)) {
        return false;
    }
    const expectedMidiFxIds = redoAction.payload.expectedMidiFxIds;
    if (!isStringArray(expectedMidiFxIds)) {
        return false;
    }
    const restoredIds = [...afterIds.slice(0, atIndex), action.payload.fxId, ...afterIds.slice(atIndex)];
    return (
        expectedMidiFxIds.length === restoredIds.length &&
        expectedMidiFxIds.every((id, index) => id === restoredIds[index])
    );
}

export const handleRemoveMidiFx = createHandler<'removeMidiFx'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedMidiFxIds !== undefined && action.payload.expectedFx !== undefined,
    validate: (action, context) => {
        if (typeof action.payload.fxId !== 'string' || action.payload.fxId.length === 0) {
            return false;
        }
        if (hasRemoveGuards(action)) {
            return removeGuardsMatch(action, context);
        }
        const track = readMidiFxTargetTrack(action.payload.trackId, context);
        return track !== null && getTrackEligibility(track.kind).removesMidiFxProjectResidue;
    },
    validateSessionEntry: ({ action, inverseAction, redoAction }) => {
        if (
            action.type !== 'removeMidiFx' ||
            typeof action.payload.fxId !== 'string' ||
            action.payload.fxId.length === 0
        ) {
            return false;
        }
        if (!validateRemoveInverse(action, inverseAction)) {
            return false;
        }
        if (inverseAction?.type !== 'addMidiFx' || inverseAction.payload.restore === undefined) {
            return false;
        }
        const afterIds = inverseAction.payload.expectedMidiFxIds;
        if (!isStringArray(afterIds)) {
            return false;
        }
        return validateRemoveRedo(
            action,
            redoAction,
            inverseAction.payload.restore.fx,
            afterIds,
            inverseAction.payload.restore.atIndex
        );
    },
    isNoop: (action) => {
        if (hasRemoveGuards(action) && !removeGuardsMatch(action)) {
            return false;
        }
        const track = readMidiFxTargetTrack(action.payload.trackId);
        return !track || !track.midiFx.some((fx) => fx.id === action.payload.fxId);
    },
    describe: (action, context) => {
        const track = readMidiFxTargetTrack(action.payload.trackId, context);
        const fxList = track ? track.midiFx : [];
        const atIndex = fxList.findIndex((fx) => fx.id === action.payload.fxId);
        const fx = atIndex >= 0 ? fxList[atIndex] : undefined;

        const label = fx ? `Remove ${fx.name}` : 'Remove MIDI FX';
        if (!track || !fx || track.kind !== 'midi') {
            return { label, inverseAction: null };
        }
        const beforeIds = fxList.map((candidate) => candidate.id);
        const afterIds = fxList.filter((candidate) => candidate.id !== fx.id).map((candidate) => candidate.id);
        return {
            label,
            inverseAction: {
                type: 'addMidiFx',
                payload: {
                    trackId: action.payload.trackId,
                    fxType: fx.type,
                    name: fx.name,
                    fxId: fx.id,
                    expectedMidiFxIds: afterIds,
                    restore: {
                        fx: structuredClone(fx),
                        atIndex,
                    },
                },
            },
            redoAction: {
                type: 'removeMidiFx',
                payload: {
                    trackId: action.payload.trackId,
                    fxId: fx.id,
                    expectedMidiFxIds: beforeIds,
                    expectedFx: structuredClone(fx),
                },
            },
        };
    },
    execute: (action) => {
        if (hasRemoveGuards(action) && !removeGuardsMatch(action)) {
            return { status: 'conflict' };
        }
        const written = removeMidiFx(action.payload.trackId, action.payload.fxId);
        return toHandlerExecutionResult(written);
    },
    undoable: true,
});
