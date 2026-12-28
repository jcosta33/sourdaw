import { describe, it, expect, vi, beforeEach } from 'vitest';

import { handleBypassDevice } from '../handleBypassDevice';

const mocks = vi.hoisted(() => ({
    bypassDevice: vi.fn(),
    getTrackStoreState:
        vi.fn<() => { tracks: { id: string; devices: { id: string; bypassed: boolean }[] }[] } | null>(),
}));

vi.mock('../../../useCases/device/bypassDevice', () => ({
    bypassDevice: mocks.bypassDevice,
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

describe('handleBypassDevice', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getTrackStoreState.mockReturnValue(null);
    });

    it('executes bypassDevice with the provided payload', () => {
        mocks.bypassDevice.mockReturnValue(true);
        const result = handleBypassDevice.execute({
            type: 'bypassDevice',
            payload: { deviceId: 'd1', bypassed: true },
        });

        expect(mocks.bypassDevice).toHaveBeenCalledWith('d1', true);
        expect(result).toEqual({ status: 'written' });
    });

    it('returns no-write when bypassDevice rejects the device owner', () => {
        mocks.bypassDevice.mockReturnValue(false);
        const result = handleBypassDevice.execute({
            type: 'bypassDevice',
            payload: { deviceId: 'vca-device', bypassed: true },
        });

        expect(result).toEqual({ status: 'no-write' });
    });

    it('provides a description reflecting the bypassed state', () => {
        const desc1 = handleBypassDevice.describe({
            type: 'bypassDevice',
            payload: { deviceId: 'd1', bypassed: true },
        });
        expect(desc1.label).toBe('Bypass device');

        const desc2 = handleBypassDevice.describe({
            type: 'bypassDevice',
            payload: { deviceId: 'd1', bypassed: false },
        });
        expect(desc2.label).toBe('Enable device');
    });

    it('describes an inverse restoring the previous bypassed state', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', devices: [{ id: 'd1', bypassed: false }] }],
        });

        const desc = handleBypassDevice.describe({
            type: 'bypassDevice',
            payload: { deviceId: 'd1', bypassed: true },
        });

        expect(desc.inverseAction).toEqual({
            type: 'bypassDevice',
            payload: { deviceId: 'd1', bypassed: false, expectedBypassed: true },
        });
        expect(desc.redoAction).toEqual({
            type: 'bypassDevice',
            payload: { deviceId: 'd1', bypassed: true, expectedBypassed: false },
        });
    });

    it('does not negate the payload when the forward bypass is a no-op', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', devices: [{ id: 'd1', bypassed: true }] }],
        });

        const desc = handleBypassDevice.describe({
            type: 'bypassDevice',
            payload: { deviceId: 'd1', bypassed: true },
        });

        // Bypassing an already-bypassed device changes nothing; a negating
        // inverse would wrongly enable it. The inverse restores the pre-state.
        expect(desc.inverseAction).toEqual({
            type: 'bypassDevice',
            payload: { deviceId: 'd1', bypassed: true, expectedBypassed: true },
        });
    });

    it('describes a null inverse when the device is not found', () => {
        const desc = handleBypassDevice.describe({
            type: 'bypassDevice',
            payload: { deviceId: 'missing', bypassed: true },
        });

        expect(desc.inverseAction).toBeNull();
        expect(desc.redoAction).toBeUndefined();
    });

    it('declares canReportConflict and singleton batchExecution without dead canReapplyAfterDivergence', () => {
        expect(handleBypassDevice.canReportConflict).toBe(true);
        expect(handleBypassDevice.batchExecution).toBe('singleton');
        expect(handleBypassDevice.canReapplyAfterDivergence).toBeUndefined();
    });

    it('detects an unchanged bypass state as a semantic no-op', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', devices: [{ id: 'd1', bypassed: true }] }],
        });

        const isNoop = handleBypassDevice.isNoop?.({
            type: 'bypassDevice',
            payload: { deviceId: 'd1', bypassed: true },
        });

        expect(isNoop).toBe(true);
    });

    it('is undoable', () => {
        expect(handleBypassDevice.undoable).toBe(true);
    });

    it('refuses undo instead of overwriting when a collaborator changed bypassed state after the forward write', () => {
        // Forward action sets bypassed: true from bypassed: false.
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', devices: [{ id: 'd1', bypassed: false }] }],
        });
        const desc = handleBypassDevice.describe({
            type: 'bypassDevice',
            payload: { deviceId: 'd1', bypassed: true },
        });
        if (desc.inverseAction?.type !== 'bypassDevice') {
            throw new Error('Expected bypassDevice inverseAction');
        }

        // Collaborator flips d1 back to bypassed: false (or changes it) before undo runs.
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', devices: [{ id: 'd1', bypassed: false }] }],
        });

        expect(handleBypassDevice.isNoop?.(desc.inverseAction)).toBe(false);
        const result = handleBypassDevice.execute(desc.inverseAction);
        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.bypassDevice).not.toHaveBeenCalled();
    });

    it('refuses undo instead of writing when the device was removed by a collaborator', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', devices: [{ id: 'd1', bypassed: false }] }],
        });
        const desc = handleBypassDevice.describe({
            type: 'bypassDevice',
            payload: { deviceId: 'd1', bypassed: true },
        });
        if (desc.inverseAction?.type !== 'bypassDevice') {
            throw new Error('Expected bypassDevice inverseAction');
        }
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', devices: [] }],
        });

        expect(handleBypassDevice.isNoop?.(desc.inverseAction)).toBe(false);
        expect(handleBypassDevice.execute(desc.inverseAction)).toEqual({ status: 'conflict' });
        expect(mocks.bypassDevice).not.toHaveBeenCalled();
    });

    it('returns conflict when expectedBypassed matches but bypassDevice refuses to write', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', devices: [{ id: 'd1', bypassed: true }] }],
        });
        mocks.bypassDevice.mockReturnValue(false);

        const result = handleBypassDevice.execute({
            type: 'bypassDevice',
            payload: { deviceId: 'd1', bypassed: false, expectedBypassed: true },
        });

        expect(result).toEqual({ status: 'conflict' });
    });

    it('rejects unguarded pre-PR session entries and accepts guarded bypassDevice session entries', () => {
        expect(handleBypassDevice.validateSessionEntry).toBeDefined();

        // Pre-PR unguarded persisted entry: inverse lacks expectedBypassed, redoAction undefined
        expect(
            handleBypassDevice.validateSessionEntry?.({
                action: { type: 'bypassDevice', payload: { deviceId: 'd1', bypassed: true } },
                inverseAction: { type: 'bypassDevice', payload: { deviceId: 'd1', bypassed: false } },
            })
        ).toBe(false);

        // Guarded entry produced by describe()
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', devices: [{ id: 'd1', bypassed: false }] }],
        });
        const action = { type: 'bypassDevice' as const, payload: { deviceId: 'd1', bypassed: true } };
        const desc = handleBypassDevice.describe(action);
        expect(
            handleBypassDevice.validateSessionEntry?.({
                action,
                inverseAction: desc.inverseAction ?? null,
                redoAction: desc.redoAction,
            })
        ).toBe(true);

        // Mismatched redo expectedBypassed
        expect(
            handleBypassDevice.validateSessionEntry?.({
                action,
                inverseAction: desc.inverseAction ?? null,
                redoAction: {
                    type: 'bypassDevice',
                    payload: { deviceId: 'd1', bypassed: true, expectedBypassed: true },
                },
            })
        ).toBe(false);
    });
});
