import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { type MidiFxSnapshot } from '../../events/arrangementDeviceAppActions';
import { type Track } from '../../models/Track';
import { addMidiFx } from '../../useCases/device/addMidiFx';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { isStringArray, isValidMidiFxSnapshot, matchesExpectedMidiFxIds, readMidiFxTargetTrack } from './midiFxGuards';

type AddMidiFxAction = Extract<AppAction, { type: 'addMidiFx' }>;

function resolveFxId(action: AddMidiFxAction): string | undefined {
    return action.payload.restore?.fx.id ?? action.payload.fxId;
}

function isValidRestoreForTrack(action: AddMidiFxAction, track: Track): boolean {
    const restore = action.payload.restore;
    if (!restore) {
        return true;
    }
    const existingLength = (track.midiFx ?? []).length;
    return (
        restore.fx.type === action.payload.fxType &&
        restore.fx.id.length > 0 &&
        Number.isSafeInteger(restore.atIndex) &&
        restore.atIndex >= 0 &&
        restore.atIndex <= existingLength &&
        (action.payload.fxId === undefined || action.payload.fxId === restore.fx.id)
    );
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
        return !(track.midiFx ?? []).some((fx) => fx.id === fxId);
    },
    validateSessionEntry: ({ action, inverseAction, redoAction }) => {
        if (
            action.type !== 'addMidiFx' ||
            action.payload.restore !== undefined ||
            typeof action.payload.fxId !== 'string' ||
            action.payload.fxId.length === 0 ||
            inverseAction?.type !== 'removeMidiFx' ||
            inverseAction.payload.trackId !== action.payload.trackId ||
            inverseAction.payload.fxId !== action.payload.fxId
        ) {
            return false;
        }
        if (
            inverseAction.payload.expectedFx !== undefined &&
            (!isValidMidiFxSnapshot(inverseAction.payload.expectedFx) ||
                inverseAction.payload.expectedFx.id !== action.payload.fxId ||
                inverseAction.payload.expectedFx.type !== action.payload.fxType)
        ) {
            return false;
        }
        if (
            inverseAction.payload.expectedMidiFxIds !== undefined &&
            (!isStringArray(inverseAction.payload.expectedMidiFxIds) ||
                inverseAction.payload.expectedMidiFxIds.at(-1) !== action.payload.fxId)
        ) {
            return false;
        }
        if (redoAction !== undefined) {
            if (
                redoAction.type !== 'addMidiFx' ||
                redoAction.payload.restore !== undefined ||
                redoAction.payload.trackId !== action.payload.trackId ||
                redoAction.payload.fxId !== action.payload.fxId ||
                redoAction.payload.fxType !== action.payload.fxType ||
                redoAction.payload.name !== action.payload.name
            ) {
                return false;
            }
            if (redoAction.payload.expectedMidiFxIds !== undefined) {
                if (!isStringArray(redoAction.payload.expectedMidiFxIds)) {
                    return false;
                }
                const expectedAfter = inverseAction.payload.expectedMidiFxIds;
                if (
                    expectedAfter !== undefined &&
                    (redoAction.payload.expectedMidiFxIds.length + 1 !== expectedAfter.length ||
                        !redoAction.payload.expectedMidiFxIds.every((id, index) => expectedAfter[index] === id))
                ) {
                    return false;
                }
            }
        }
        return true;
    },
    describe: (action, context) => {
        const fxId = resolveFxId(action);
        const label = action.payload.restore
            ? `Restore ${action.payload.restore.fx.name}`
            : `Add ${action.payload.name ?? action.payload.fxType}`;
        const track = readMidiFxTargetTrack(action.payload.trackId, context);
        if (!track || track.kind !== 'midi' || !fxId) {
            return { label, inverseAction: null };
        }
        const beforeIds = (track.midiFx ?? []).map((fx) => fx.id);
        const createdFx: MidiFxSnapshot = action.payload.restore
            ? structuredClone(action.payload.restore.fx)
            : {
                  id: fxId,
                  name: action.payload.name ?? action.payload.fxType.toUpperCase(),
                  type: action.payload.fxType,
                  bypassed: false,
                  parameterValues: {},
              };
        const afterIds = [...beforeIds];
        const insertIndex = action.payload.restore
            ? Math.max(0, Math.min(afterIds.length, action.payload.restore.atIndex))
            : afterIds.length;
        afterIds.splice(insertIndex, 0, fxId);
        return {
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
            ...(!action.payload.restore
                ? {
                      redoAction: {
                          type: 'addMidiFx',
                          payload: {
                              ...structuredClone(action.payload),
                              expectedMidiFxIds: beforeIds,
                          },
                      },
                  }
                : {}),
        };
    },
    execute: (action) => {
        const fxId = resolveFxId(action);
        const track = readMidiFxTargetTrack(action.payload.trackId);
        const hasGuards = action.payload.expectedMidiFxIds !== undefined || action.payload.restore !== undefined;
        if (hasGuards) {
            if (
                !track ||
                track.kind !== 'midi' ||
                !matchesExpectedMidiFxIds(track, action.payload.expectedMidiFxIds) ||
                !isValidRestoreForTrack(action, track)
            ) {
                return { status: 'conflict' };
            }
        }
        if (fxId && track && (track.midiFx ?? []).some((fx) => fx.id === fxId)) {
            return { status: 'conflict' };
        }
        if (fxId === '') {
            return { status: 'no-write' };
        }
        let written = false;
        if (action.payload.restore) {
            const { fx, atIndex } = action.payload.restore;
            written = addMidiFx(action.payload.trackId, fx.type, fx.name, {
                fxId: fx.id,
                atIndex,
                bypassed: fx.bypassed,
                parameterValues: fx.parameterValues,
            });
        } else {
            written = addMidiFx(action.payload.trackId, action.payload.fxType, action.payload.name, { fxId });
        }
        return toHandlerExecutionResult(written);
    },
    undoable: true,
});
