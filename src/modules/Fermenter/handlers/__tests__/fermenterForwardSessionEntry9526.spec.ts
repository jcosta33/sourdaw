import { describe, expect, it } from 'vitest';

import { type DeviceStateChunkSnapshot } from '#/modules/Arrangement/events';
import { type AppAction, type HandlerSessionActionEntry, type HandlerValidationContext } from '#/utils/handlerContract';

import { type DevicePatchStateSnapshot } from '../../events/fermenterAppActions';
import { DEFAULT_PATCH } from '../../models/FermenterPatch';
import { toFermenterDeviceState } from '../../models/FermenterPatchState';
import { handleSetFermenterPatch } from '../handleSetFermenterPatch';

type PatchAction = Extract<AppAction, { type: 'setFermenterPatch' }>;
type PatchPayload = PatchAction['payload'];

type GenuineParts = {
    action: PatchAction;
    inverse: PatchAction;
    redo: PatchAction;
};

function makeProjectState(chunk: DeviceStateChunkSnapshot, cutoff: number): DevicePatchStateSnapshot {
    return { deviceState: chunk, parameterValues: { cutoff } };
}

function makeAction(): PatchAction {
    const beforeChunk = toFermenterDeviceState(DEFAULT_PATCH);
    const afterChunk = toFermenterDeviceState({ ...DEFAULT_PATCH, name: 'Bright Lead' });
    return {
        type: 'setFermenterPatch',
        payload: {
            deviceId: 'fermenter-1',
            before: beforeChunk,
            after: afterChunk,
            expectedCurrent: beforeChunk,
            beforeProject: makeProjectState(beforeChunk, 1000),
            afterProject: makeProjectState(afterChunk, 2400),
            expectedProject: makeProjectState(beforeChunk, 1000),
            expectedTrackId: 'track-1',
            expectedDeviceIds: ['fermenter-1', 'delay-1'],
            expectedTrackFrozen: false,
            label: 'Bright Lead patch',
        },
    };
}

function genuineParts(action: PatchAction = makeAction()): GenuineParts {
    const context: HandlerValidationContext = { actions: [action], actionIndex: 0, executionMode: 'isolated-preview' };
    const described = handleSetFermenterPatch.describe(action, context);
    if (described.inverseAction?.type !== 'setFermenterPatch' || described.redoAction?.type !== 'setFermenterPatch') {
        throw new Error('Expected non-null Fermenter inverse and redo legs');
    }
    return { action, inverse: described.inverseAction, redo: described.redoAction };
}

function toEntry(
    action: PatchAction,
    inverseAction: AppAction | null,
    redoAction?: AppAction
): HandlerSessionActionEntry {
    if (redoAction !== undefined) {
        return { action, inverseAction, redoAction };
    }
    return { action, inverseAction };
}

function patchLeg(overrides: Partial<PatchPayload>, from: PatchAction): PatchAction {
    return { type: 'setFermenterPatch', payload: { ...from.payload, ...overrides } };
}

function validate(entry: HandlerSessionActionEntry): boolean {
    return handleSetFermenterPatch.validateSessionEntry?.(entry) === true;
}

describe('setFermenterPatch validateSessionEntry (#9526)', () => {
    it('accepts a real describe round trip and its hydrated structuredClone', () => {
        const parts = genuineParts();
        const entry: HandlerSessionActionEntry = {
            action: parts.action,
            inverseAction: parts.inverse,
            redoAction: parts.redo,
        };
        expect(validate(entry)).toBe(true);
        expect(validate(structuredClone(entry))).toBe(true);
    });

    it('accepts genuine describe when forward expectedCurrent differs from before', () => {
        const action = makeAction();
        const staleChunk = toFermenterDeviceState({ ...DEFAULT_PATCH, name: 'Stale Capture' });
        action.payload = {
            ...action.payload,
            expectedCurrent: staleChunk,
            expectedProject: makeProjectState(staleChunk, 1200),
        };
        const parts = genuineParts(action);
        expect(validate(toEntry(parts.action, parts.inverse, parts.redo))).toBe(true);
    });

    it('rejects inverse guards and swapped before/after fields that do not match describe', () => {
        const { action, inverse, redo } = genuineParts();
        const p = action.payload;
        const wrongExpectedCurrent = patchLeg({ expectedCurrent: p.before }, inverse);
        const wrongAfter = patchLeg({ after: p.after }, inverse);
        const wrongBefore = patchLeg({ before: p.before }, inverse);
        const wrongExpectedProject = patchLeg({ expectedProject: p.beforeProject }, inverse);
        const wrongAfterProject = patchLeg({ afterProject: p.afterProject }, inverse);
        const entries = [
            toEntry(action, wrongExpectedCurrent, redo),
            toEntry(action, wrongAfter, redo),
            toEntry(action, wrongBefore, redo),
            toEntry(action, wrongExpectedProject, redo),
            toEntry(action, wrongAfterProject, redo),
        ];
        expect(entries.map(validate)).toEqual([false, false, false, false, false]);
    });

    it('rejects redo guard or target-field tampering and wrong/null leg types', () => {
        const { action, inverse, redo } = genuineParts();
        const p = action.payload;
        const wrongRedoExpectedCurrent = patchLeg({ expectedCurrent: p.after }, redo);
        const wrongRedoExpectedProject = patchLeg({ expectedProject: p.afterProject }, redo);
        const crossDeviceInverse = patchLeg({ deviceId: 'other-device' }, inverse);
        const crossTrackRedo = patchLeg({ expectedTrackId: 'other-track' }, redo);
        const wrongDeviceIds = patchLeg({ expectedDeviceIds: ['delay-1', 'fermenter-1'] }, redo);
        const wrongFrozen = patchLeg({ expectedTrackFrozen: true }, inverse);
        const wrongLabel = patchLeg({ label: 'Different label' }, redo);
        const entries = [
            toEntry(action, inverse, wrongRedoExpectedCurrent),
            toEntry(action, inverse, wrongRedoExpectedProject),
            toEntry(action, crossDeviceInverse, redo),
            toEntry(action, inverse, crossTrackRedo),
            toEntry(action, inverse, wrongDeviceIds),
            toEntry(action, wrongFrozen, redo),
            toEntry(action, inverse, wrongLabel),
            toEntry(action, { type: 'removeCvOutput', payload: { outputId: 'x' } }, redo),
            toEntry(action, null, redo),
            toEntry(action, inverse),
        ];
        expect(entries.map(validate)).toEqual([false, false, false, false, false, false, false, false, false, false]);
    });
});
