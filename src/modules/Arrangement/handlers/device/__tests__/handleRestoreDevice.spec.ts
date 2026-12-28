import { beforeEach, describe, expect, it, vi } from 'vitest';

import { handleRestoreDevice } from '../handleRestoreDevice';

const mocks = vi.hoisted(() => ({
    getTrackStoreState: vi.fn(),
    restoreDevice: vi.fn(),
}));

vi.mock('../../../useCases/device/restoreDevice', () => ({ restoreDevice: mocks.restoreDevice }));
vi.mock('../../../useCases/getTrackStoreState', () => ({ getTrackStoreState: mocks.getTrackStoreState }));

const restoreAction = {
    type: 'restoreDevice',
    payload: {
        trackId: 'track-vocal',
        deviceSnapshot: {
            id: 'reverb',
            name: 'Reverb',
            type: 'builtin-reverb',
            bypassed: false,
            parameterValues: {},
        },
        deviceIndex: 2,
        expectedDeviceIds: ['eq', 'delay'],
        batchRestoreDevices: [
            { trackId: 'track-vocal', deviceId: 'delay', deviceIndex: 1 },
            { trackId: 'track-vocal', deviceId: 'reverb', deviceIndex: 2 },
        ],
    },
} as const;

describe('handleRestoreDevice', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('restores a sibling device at its effective batch-local index after commit', () => {
        const afterCommit = vi.fn();
        const afterAmbiguousCommit = vi.fn();
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 'track-vocal', devices: [{ id: 'eq' }] }] });
        mocks.restoreDevice.mockReturnValue({ outcome: 'written', afterCommit, afterAmbiguousCommit });

        const result = handleRestoreDevice.execute(restoreAction);

        expect(mocks.restoreDevice).toHaveBeenCalledWith(
            {
                trackId: 'track-vocal',
                deviceSnapshot: restoreAction.payload.deviceSnapshot,
                deviceIndex: 1,
            },
            { deferRuntimeEffects: true }
        );
        expect(result).toEqual({ status: 'written', afterCommit, afterAmbiguousCommit });
    });

    it('passes the batch context through to the shared runtime composition boundary', async () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 'track-vocal', devices: [{ id: 'eq' }] }] });
        mocks.restoreDevice.mockReturnValue({
            outcome: 'written',
            afterCommit: vi.fn(),
            afterAmbiguousCommit: vi.fn(),
        });
        const context = { actions: [restoreAction], actionIndex: 0 };
        await handleRestoreDevice.execute(restoreAction, context);
        expect(mocks.restoreDevice.mock.calls[0]?.[1]).toEqual({ deferRuntimeEffects: true, batchContext: context });
    });

    it('rejects an unrelated collaborator chain change before project or runtime mutation', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'track-vocal', devices: [{ id: 'eq' }, { id: 'collaborator-compressor' }] }],
        });

        expect(handleRestoreDevice.execute(restoreAction)).toEqual({ status: 'conflict' });
        expect(mocks.restoreDevice).not.toHaveBeenCalled();
    });

    it('uses deferred runtime reconciliation as the sole abort-safe owner', () => {
        expect(handleRestoreDevice.requiresAbortCompensation).toBe(false);
        expect(handleRestoreDevice.undoable).toBe(false);
    });

    describe('expectedFrozen guard', () => {
        const frozenGuardedAction = {
            ...restoreAction,
            payload: {
                ...restoreAction.payload,
                expectedFrozen: false,
            },
        } as const;

        it('restores normally when expectedFrozen matches live track.frozen', () => {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 'track-vocal', frozen: false, devices: [{ id: 'eq' }] }],
            });
            mocks.restoreDevice.mockReturnValue({
                outcome: 'written',
                afterCommit: vi.fn(),
                afterAmbiguousCommit: vi.fn(),
            });

            expect(
                handleRestoreDevice.validate?.(frozenGuardedAction, { actions: [frozenGuardedAction], actionIndex: 0 })
            ).toBe(true);
            expect(handleRestoreDevice.execute(frozenGuardedAction)).toMatchObject({ status: 'written' });
            expect(mocks.restoreDevice).toHaveBeenCalledOnce();
        });

        it('conflicts without restoring when collaborator froze or unfroze the track or removed the track', () => {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 'track-vocal', frozen: true, devices: [{ id: 'eq' }] }],
            });
            expect(
                handleRestoreDevice.validate?.(frozenGuardedAction, { actions: [frozenGuardedAction], actionIndex: 0 })
            ).toBe(false);
            expect(handleRestoreDevice.execute(frozenGuardedAction)).toEqual({ status: 'conflict' });

            const expectsFrozenAction = {
                ...restoreAction,
                payload: { ...restoreAction.payload, expectedFrozen: true },
            } as const;
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 'track-vocal', frozen: false, devices: [{ id: 'eq' }] }],
            });
            expect(
                handleRestoreDevice.validate?.(expectsFrozenAction, { actions: [expectsFrozenAction], actionIndex: 0 })
            ).toBe(false);
            expect(handleRestoreDevice.execute(expectsFrozenAction)).toEqual({ status: 'conflict' });

            mocks.getTrackStoreState.mockReturnValue({ tracks: [] });
            expect(
                handleRestoreDevice.validate?.(frozenGuardedAction, { actions: [frozenGuardedAction], actionIndex: 0 })
            ).toBe(false);
            expect(handleRestoreDevice.execute(frozenGuardedAction)).toEqual({ status: 'conflict' });
            expect(mocks.restoreDevice).not.toHaveBeenCalled();
        });

        it('validates against planned batch track freeze state', () => {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 'track-vocal', frozen: false, devices: [{ id: 'eq' }] }],
            });
            const freezes = { type: 'freezeTrack', payload: { trackId: 'track-vocal' } } as const;

            expect(
                handleRestoreDevice.validate?.(frozenGuardedAction, {
                    actions: [freezes, frozenGuardedAction],
                    actionIndex: 1,
                })
            ).toBe(false);
        });
    });
});
