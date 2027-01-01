import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    applyDevicePatchState,
    captureDevicePatchCommitValidation,
    getPlannedDevicePatchState,
} from '#/modules/Arrangement/useCases';
import { projectTransitionEpoch } from '#/modules/Project/stores';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';
import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';

import * as toasterStore from '../../stores/toasterStore';
import { getToasterPresetDeviceState } from '../../useCases/getToasterPresetDeviceState';
import { activeNoteRepeatSessions } from '../../useCases/noteRepeatState';
import { handleSetToasterFactoryKit } from '../handleSetToasterFactoryKit';

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    applyDevicePatchState: vi.fn(),
    captureDevicePatchCommitValidation: vi.fn(),
    getPlannedDevicePatchState: vi.fn(),
}));

const after = getToasterPresetDeviceState('909-punchy');
if (!after) {
    throw new Error('Missing factory kit');
}
const action = {
    type: 'setToasterFactoryKit',
    payload: { trackId: 'track', deviceId: 'device', deviceIds: ['device'], before: null, after, label: 'Load kit' },
} satisfies AppAction;

function context(sibling?: AppAction, preview = false): HandlerValidationContext {
    const batch = {
        actions: sibling ? [action, sibling] : [action],
        actionIndex: 0,
    };
    return preview ? { ...batch, executionMode: 'isolated-preview' } : batch;
}

const release = vi.fn();
const captureWrittenState = vi.fn();
const beforeMutation = vi.fn((): string | null => null);
const validation = {
    documentId: 'root',
    beforeMutation,
    beforeCommit: () => null,
    validateDocument: () => null,
    release,
};
const start = vi.fn(() => ({ validation, captureWrittenState }));

beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getPlannedDevicePatchState).mockReturnValue({
        kind: 'device',
        trackId: 'track',
        deviceId: 'device',
        deviceIds: ['device'],
        frozen: false,
        deviceType: DEVICE_TYPE_IDS.toaster,
        state: { deviceState: null, parameterValues: {} },
    });
    vi.mocked(captureDevicePatchCommitValidation).mockReturnValue({
        isCurrent: () => true,
        isSameIncarnation: () => true,
        matchesCommittedParameters: () => false,
        start,
    });
    vi.mocked(applyDevicePatchState).mockReturnValue(true);
    captureWrittenState.mockReturnValue(true);
});

describe('factory kit held Repeat commit effects', () => {
    let currentProject: boolean;
    let lifetime: object | null;

    beforeEach(() => {
        vi.useFakeTimers();
        currentProject = true;
        lifetime = {};
        vi.spyOn(projectTransitionEpoch, 'captureEditAuthority').mockReturnValue({ isCurrent: () => currentProject });
        vi.spyOn(toasterStore, 'captureToasterDeviceLifetime').mockImplementation(() => lifetime);
        activeNoteRepeatSessions.set('device', {
            deviceId: 'device',
            padIndex: 0,
            velocity: 127,
            lock: { name: 'decay', value: 0.25 },
            timeoutId: setTimeout(() => {}, 1000),
            nextTriggerTime: 1,
            intervalSec: 0.125,
        });
    });
    afterEach(() => {
        activeNoteRepeatSessions.clear();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });
    it.each(['afterCommit', 'afterAmbiguousCommit'] as const)('clears only the held lock on %s', async (callback) => {
        expect(handleSetToasterFactoryKit.validate?.(action, context())).toBe(true);
        const result = await handleSetToasterFactoryKit.execute(action);
        if (!result || result.status !== 'written') {
            throw new Error('Expected written result');
        }
        const held = activeNoteRepeatSessions.get('device');
        expect(result.commitValidation?.beforeMutation?.({})).toBeNull();
        expect(result[callback]).toBeTypeOf('function');
        await result[callback]?.();
        expect(activeNoteRepeatSessions.get('device')).toBe(held);
        expect(held?.lock).toBeUndefined();
        expect(held).toMatchObject({ padIndex: 0, velocity: 127, intervalSec: 0.125, nextTriggerTime: 1 });
    });
    it.each(['afterCommit', 'afterAmbiguousCommit'] as const)(
        'preserves the lock for isolated preview %s',
        async (callback) => {
            const preview = context(undefined, true);
            expect(handleSetToasterFactoryKit.validate?.(action, preview)).toBe(true);
            const result = await handleSetToasterFactoryKit.execute(action, preview);
            if (!result || result.status !== 'written') {
                throw new Error('Expected preview write');
            }
            expect(result[callback]).toBeTypeOf('function');
            await result[callback]?.();
            expect(activeNoteRepeatSessions.get('device')?.lock).toEqual({ name: 'decay', value: 0.25 });
        }
    );
    it('clears the held lock for direct undo and redo replay admission', async () => {
        const inverse = { ...action, payload: { ...action.payload, before: after, after: null } } satisfies AppAction;
        vi.mocked(getPlannedDevicePatchState).mockReturnValue({
            kind: 'device',
            trackId: 'track',
            deviceId: 'device',
            deviceIds: ['device'],
            frozen: false,
            deviceType: DEVICE_TYPE_IDS.toaster,
            state: { deviceState: after, parameterValues: {} },
        });
        handleSetToasterFactoryKit.describe(inverse);
        const undo = await handleSetToasterFactoryKit.execute(inverse);
        if (!undo || undo.status !== 'written' || !undo.afterCommit) {
            throw new Error('Expected undo write and callback');
        }
        expect(undo.commitValidation?.beforeMutation?.({})).toBeNull();
        await undo.afterCommit();
        const held = activeNoteRepeatSessions.get('device');
        expect(held?.lock).toBeUndefined();
        if (!held) {
            throw new Error('Expected held session');
        }
        held.lock = { name: 'decay', value: 0.25 };
        vi.mocked(getPlannedDevicePatchState).mockReturnValue({
            kind: 'device',
            trackId: 'track',
            deviceId: 'device',
            deviceIds: ['device'],
            frozen: false,
            deviceType: DEVICE_TYPE_IDS.toaster,
            state: { deviceState: null, parameterValues: {} },
        });
        handleSetToasterFactoryKit.describe(action);
        const redo = await handleSetToasterFactoryKit.execute(action);
        if (!redo || redo.status !== 'written' || !redo.afterCommit) {
            throw new Error('Expected redo write and callback');
        }
        expect(redo.commitValidation?.beforeMutation?.({})).toBeNull();
        await redo.afterCommit();
        expect(held.lock).toBeUndefined();
    });
    it('captures a new hold at mutation and clears it after commit', async () => {
        expect(handleSetToasterFactoryKit.validate?.(action, context())).toBe(true);
        const result = await handleSetToasterFactoryKit.execute(action);
        if (!result || result.status !== 'written' || !result.commitValidation?.beforeMutation) {
            throw new Error('Expected commit validation');
        }
        const original = activeNoteRepeatSessions.get('device');
        if (!original) {
            throw new Error('Expected held session');
        }
        const later = { ...original, lock: { name: 'decay' as const, value: 0.5 } };
        activeNoteRepeatSessions.set('device', later);
        expect(result.commitValidation.beforeMutation({})).toBeNull();
        expect(later.lock).toEqual({ name: 'decay', value: 0.5 });
        expect(result.afterCommit).toBeTypeOf('function');
        await result.afterCommit?.();
        expect(later.lock).toBeUndefined();
    });

    it('preserves the captured hold when released without publication', async () => {
        expect(handleSetToasterFactoryKit.validate?.(action, context())).toBe(true);
        const result = await handleSetToasterFactoryKit.execute(action);
        if (!result || result.status !== 'written' || !result.commitValidation?.beforeMutation) {
            throw new Error('Expected commit validation');
        }
        expect(result.commitValidation.beforeMutation({})).toBeNull();
        result.commitValidation.release();
        expect(activeNoteRepeatSessions.get('device')?.lock).toEqual({ name: 'decay', value: 0.25 });
    });

    it('drops old captures on repeated guard calls and refusal', async () => {
        expect(handleSetToasterFactoryKit.validate?.(action, context())).toBe(true);
        const result = await handleSetToasterFactoryKit.execute(action);
        if (!result || result.status !== 'written' || !result.commitValidation?.beforeMutation) {
            throw new Error('Expected commit validation');
        }
        expect(result.commitValidation.beforeMutation({})).toBeNull();
        beforeMutation.mockReturnValueOnce('refused');
        expect(result.commitValidation.beforeMutation({})).toBe('refused');
        await result.afterCommit?.();
        expect(activeNoteRepeatSessions.get('device')?.lock).toEqual({ name: 'decay', value: 0.25 });
    });

    it('preserves the lock for rejected writes', () => {
        vi.mocked(applyDevicePatchState).mockReturnValue(false);
        expect(handleSetToasterFactoryKit.validate?.(action, context())).toBe(true);
        expect(handleSetToasterFactoryKit.execute(action)).toEqual({ status: 'conflict' });
        expect(activeNoteRepeatSessions.get('device')?.lock).toEqual({ name: 'decay', value: 0.25 });
    });
    it.each([
        ['lifetime', 'afterCommit'],
        ['project', 'afterCommit'],
        ['session', 'afterCommit'],
        ['absent-lifetime', 'afterCommit'],
        ['lifetime', 'afterAmbiguousCommit'],
        ['project', 'afterAmbiguousCommit'],
        ['session', 'afterAmbiguousCommit'],
        ['absent-lifetime', 'afterAmbiguousCommit'],
    ] as const)('preserves a later hold when %s changes at %s', async (change, callback) => {
        if (change === 'absent-lifetime') {
            lifetime = null;
        }
        expect(handleSetToasterFactoryKit.validate?.(action, context())).toBe(true);
        const result = await handleSetToasterFactoryKit.execute(action);
        if (!result || result.status !== 'written') {
            throw new Error('Expected written result');
        }
        expect(result.commitValidation?.beforeMutation?.({})).toBeNull();
        if (change === 'project') {
            currentProject = false;
        } else if (change === 'session') {
            const previous = activeNoteRepeatSessions.get('device');
            if (!previous) {
                throw new Error('Expected held session');
            }
            activeNoteRepeatSessions.set('device', { ...previous, nextTriggerTime: previous.nextTriggerTime + 1 });
        } else {
            lifetime = {};
        }
        expect(result[callback]).toBeTypeOf('function');
        await result[callback]?.();
        expect(activeNoteRepeatSessions.get('device')?.lock).toEqual({ name: 'decay', value: 0.25 });
    });
});

describe('factory kit handler admission and write proof', () => {
    it.each([
        { type: 'removeAllTracks' },
        { type: 'removeTrack', payload: { trackId: 'track' } },
        { type: 'discardImportedStemSet', payload: { folderId: 'track', stemTrackIds: [], guards: [] } },
        { type: 'discardImportedStemSet', payload: { folderId: 'folder', stemTrackIds: ['track'], guards: [] } },
        {
            type: 'restoreDevice',
            payload: {
                trackId: 'track',
                deviceSnapshot: {
                    id: 'device',
                    type: 'toaster',
                    name: 'Toaster',
                    bypassed: false,
                    parameterValues: {},
                },
                deviceIndex: 0,
            },
        },
    ] satisfies AppAction[])('refuses an unsafe sibling: $type', (sibling) => {
        expect(handleSetToasterFactoryKit.validate?.(action, context(sibling))).toBe(false);
        expect(handleSetToasterFactoryKit.canReapplyAfterDivergence?.(action, context(sibling))).toBe(false);
        expect(captureDevicePatchCommitValidation).not.toHaveBeenCalled();
    });

    it('admits unrelated stem removal and rechecks divergence without capturing a proof', () => {
        const sibling = {
            type: 'discardImportedStemSet',
            payload: { folderId: 'folder', stemTrackIds: ['other'], guards: [] },
        } satisfies AppAction;
        expect(handleSetToasterFactoryKit.canReapplyAfterDivergence?.(action, context(sibling))).toBe(true);
        expect(captureDevicePatchCommitValidation).not.toHaveBeenCalled();
        expect(handleSetToasterFactoryKit.validate?.(action, context(sibling))).toBe(true);
        vi.mocked(getPlannedDevicePatchState).mockReturnValue(null);
        expect(handleSetToasterFactoryKit.canReapplyAfterDivergence?.(action, context(sibling))).toBe(false);
    });

    it('writes an isolated preview without acquiring a live proof', () => {
        const preview = context(undefined, true);
        expect(handleSetToasterFactoryKit.validate?.(action, preview)).toBe(true);
        expect(handleSetToasterFactoryKit.execute(action, preview)).toMatchObject({ status: 'written' });
        expect(captureDevicePatchCommitValidation).not.toHaveBeenCalled();
        expect(applyDevicePatchState).toHaveBeenCalledWith({
            deviceId: 'device',
            expected: { deviceState: null, parameterValues: {} },
            next: { deviceState: after, parameterValues: {} },
        });
    });

    it('refuses a live execution without admission', () => {
        expect(handleSetToasterFactoryKit.execute(action)).toEqual({ status: 'conflict' });
        expect(applyDevicePatchState).not.toHaveBeenCalled();
    });

    it.each(['write', 'proof'] as const)('releases the proof when %s fails', (failure) => {
        if (failure === 'write') {
            vi.mocked(applyDevicePatchState).mockReturnValue(false);
        } else {
            captureWrittenState.mockReturnValue(false);
        }
        expect(handleSetToasterFactoryKit.validate?.(action, context())).toBe(true);
        expect(handleSetToasterFactoryKit.execute(action)).toEqual({ status: 'conflict' });
        expect(release).toHaveBeenCalledOnce();
        expect(captureWrittenState).toHaveBeenCalledTimes(failure === 'proof' ? 1 : 0);
    });

    it('transfers a successful proof to the commit owner', () => {
        expect(handleSetToasterFactoryKit.validate?.(action, context())).toBe(true);
        expect(handleSetToasterFactoryKit.execute(action)).toMatchObject({
            status: 'written',
            commitValidation: expect.objectContaining({
                documentId: validation.documentId,
                beforeCommit: validation.beforeCommit,
                validateDocument: validation.validateDocument,
                release,
                beforeMutation: expect.any(Function),
            }),
        });
        expect(captureWrittenState).toHaveBeenCalledWith({ deviceState: after, parameterValues: {} });
        expect(release).not.toHaveBeenCalled();
    });
});
