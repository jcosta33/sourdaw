import { beforeEach, describe, expect, it, vi } from 'vitest';

import { handleArmTrack } from '../armTrack';

const mocks = vi.hoisted(() => ({
    armTrack: vi.fn(),
    getMidiInputTrack: vi.fn<() => string | null>(),
    getMidiInputTrackOwnerId: vi.fn<() => string | null>(),
    getTrackStoreState: vi.fn<
        () => {
            tracks: { id: string; name?: string; armed: boolean; kind: 'audio' | 'midi' | 'vca'; devices?: never[] }[];
        } | null
    >(),
}));

vi.mock('../../../useCases/recording/armTrack', () => ({
    armTrack: mocks.armTrack,
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

vi.mock('#/modules/MIDI/useCases', () => ({
    getMidiInputTrack: mocks.getMidiInputTrack,
    getMidiInputTrackOwnerId: mocks.getMidiInputTrackOwnerId,
}));

describe('handleArmTrack', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getMidiInputTrack.mockReturnValue(null);
        mocks.getMidiInputTrackOwnerId.mockReturnValue(null);
        mocks.getTrackStoreState.mockReturnValue(null);
    });

    it('defers the MIDI runtime effect and returns both commit callbacks', () => {
        const afterCommit = vi.fn();
        const afterAmbiguousCommit = vi.fn();
        mocks.armTrack.mockReturnValue({ afterCommit, afterAmbiguousCommit });

        const result = handleArmTrack.execute({
            type: 'armTrack',
            payload: { trackId: 't1', armed: true, midiInputOwnerId: 'owner-forward' },
        });

        expect(mocks.armTrack).toHaveBeenCalledWith('t1', true, {
            deferRuntimeEffect: true,
            midiInputTrackId: undefined,
            expectedMidiInputTrackId: undefined,
            midiInputOwnerId: 'owner-forward',
            expectedMidiInputOwnerId: undefined,
        });
        expect(result).toEqual({ status: 'written', afterCommit, afterAmbiguousCommit });
    });

    it('passes the inverse-only MIDI route through deferred execution', () => {
        const afterCommit = vi.fn();
        const afterAmbiguousCommit = vi.fn();
        mocks.armTrack.mockReturnValue({ afterCommit, afterAmbiguousCommit });

        void handleArmTrack.execute({
            type: 'armTrack',
            payload: {
                trackId: 't1',
                armed: false,
                midiInputTrackId: 't0',
                expectedMidiInputTrackId: 't1',
                midiInputOwnerId: null,
                expectedMidiInputOwnerId: 'owner-forward',
            },
        });

        expect(mocks.armTrack).toHaveBeenCalledWith('t1', false, {
            deferRuntimeEffect: true,
            midiInputTrackId: 't0',
            expectedMidiInputTrackId: 't1',
            midiInputOwnerId: null,
            expectedMidiInputOwnerId: 'owner-forward',
        });
    });

    it('reports no-write when arming is rejected', () => {
        mocks.armTrack.mockReturnValue(null);

        const result = handleArmTrack.execute({
            type: 'armTrack',
            payload: { trackId: 'vca-1', armed: true },
        });

        expect(result).toEqual({ status: 'no-write' });
    });

    it('reports permitted disarm cleanup as a write', () => {
        const afterCommit = vi.fn();
        const afterAmbiguousCommit = vi.fn();
        mocks.armTrack.mockReturnValue({ afterCommit, afterAmbiguousCommit });

        const result = handleArmTrack.execute({
            type: 'armTrack',
            payload: { trackId: 'vca-1', armed: false },
        });

        expect(result).toEqual({ status: 'written', afterCommit, afterAmbiguousCommit });
    });

    it('identifies matching project truth as a no-op', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', armed: true, kind: 'midi' }] });

        expect(handleArmTrack.isNoop?.({ type: 'armTrack', payload: { trackId: 't1', armed: true } })).toBe(true);
        expect(handleArmTrack.isNoop?.({ type: 'armTrack', payload: { trackId: 't1', armed: false } })).toBe(false);
    });

    it('executes a route-only inverse only while its expected route owner still matches', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', armed: false, kind: 'midi' }] });
        const inverseAction = {
            type: 'armTrack' as const,
            payload: {
                trackId: 't1',
                armed: false,
                midiInputTrackId: 't0',
                expectedMidiInputTrackId: 't1',
                midiInputOwnerId: null,
                expectedMidiInputOwnerId: 'owner-forward',
            },
        };

        mocks.getMidiInputTrack.mockReturnValue('t1');
        mocks.getMidiInputTrackOwnerId.mockReturnValue('owner-forward');
        expect(handleArmTrack.isNoop?.(inverseAction)).toBe(false);

        mocks.getMidiInputTrack.mockReturnValue('t2');
        expect(handleArmTrack.isNoop?.(inverseAction)).toBe(true);

        mocks.getMidiInputTrack.mockReturnValue('t1');
        mocks.getMidiInputTrackOwnerId.mockReturnValue(null);
        expect(handleArmTrack.isNoop?.(inverseAction)).toBe(true);
    });

    it('does not classify a missing track as a no-op', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [] });

        expect(handleArmTrack.isNoop?.({ type: 'armTrack', payload: { trackId: 'missing', armed: true } })).toBe(false);
    });

    it('provides a description reflecting armed state', () => {
        const desc1 = handleArmTrack.describe({
            type: 'armTrack',
            payload: { trackId: 't1', armed: true },
        });
        expect(desc1.label).toBe('Arm track');

        const desc2 = handleArmTrack.describe({
            type: 'armTrack',
            payload: { trackId: 't1', armed: false },
        });
        expect(desc2.label).toBe('Disarm track');
    });

    it('describes an inverse restoring project state and the exact MIDI route owner', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', armed: false, kind: 'midi' }] });
        mocks.getMidiInputTrack.mockReturnValue('t0');
        mocks.getMidiInputTrackOwnerId.mockReturnValue('owner-before');

        const desc = handleArmTrack.describe({
            type: 'armTrack',
            payload: { trackId: 't1', armed: true, midiInputOwnerId: 'owner-forward' },
        });

        expect(desc.inverseAction).toEqual({
            type: 'armTrack',
            payload: {
                trackId: 't1',
                armed: false,
                expectedArmed: true,
                midiInputTrackId: 't0',
                expectedMidiInputTrackId: 't1',
                midiInputOwnerId: 'owner-before',
                expectedMidiInputOwnerId: 'owner-forward',
            },
        });
        expect(desc.redoAction).toEqual({
            type: 'armTrack',
            payload: {
                trackId: 't1',
                armed: true,
                expectedArmed: false,
                midiInputOwnerId: 'owner-forward',
            },
        });
    });

    it('describes a route-only inverse with the forward route owner as its expectation', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', armed: false, kind: 'midi' }] });
        mocks.getMidiInputTrack.mockReturnValue('t1');
        mocks.getMidiInputTrackOwnerId.mockReturnValue('owner-forward');

        const desc = handleArmTrack.describe({
            type: 'armTrack',
            payload: {
                trackId: 't1',
                armed: false,
                midiInputTrackId: 't0',
                expectedMidiInputTrackId: 't1',
                midiInputOwnerId: null,
                expectedMidiInputOwnerId: 'owner-forward',
            },
        });

        expect(desc.inverseAction).toEqual({
            type: 'armTrack',
            payload: {
                trackId: 't1',
                armed: false,
                expectedArmed: false,
                midiInputTrackId: 't1',
                expectedMidiInputTrackId: 't0',
                midiInputOwnerId: 'owner-forward',
                expectedMidiInputOwnerId: null,
            },
        });
        expect(desc.redoAction).toEqual({
            type: 'armTrack',
            payload: {
                trackId: 't1',
                armed: false,
                expectedArmed: false,
                midiInputTrackId: 't0',
                expectedMidiInputTrackId: 't1',
                midiInputOwnerId: null,
                expectedMidiInputOwnerId: 'owner-forward',
            },
        });
    });

    it('does not negate project state when describing a matching arm', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', armed: true, kind: 'midi' }] });

        const desc = handleArmTrack.describe({
            type: 'armTrack',
            payload: { trackId: 't1', armed: true, midiInputOwnerId: 'owner-forward' },
        });

        expect(desc.inverseAction).toEqual({
            type: 'armTrack',
            payload: {
                trackId: 't1',
                armed: true,
                expectedArmed: true,
                midiInputTrackId: null,
                expectedMidiInputTrackId: 't1',
                midiInputOwnerId: null,
                expectedMidiInputOwnerId: 'owner-forward',
            },
        });
        expect(desc.redoAction).toEqual({
            type: 'armTrack',
            payload: {
                trackId: 't1',
                armed: true,
                expectedArmed: true,
                midiInputOwnerId: 'owner-forward',
            },
        });
    });

    it('is undoable, conflict-capable, and without pre-commit abort compensation', () => {
        expect(handleArmTrack.undoable).toBe(true);
        expect(handleArmTrack.canReportConflict).toBe(true);
        expect(handleArmTrack.requiresAbortCompensation).toBe(false);
    });

    it('returns conflict without writing or changing MIDI routes when expectedArmed diverges', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', armed: false, kind: 'midi' }] });

        const result = handleArmTrack.execute({
            type: 'armTrack',
            payload: {
                trackId: 't1',
                armed: false,
                expectedArmed: true,
                midiInputTrackId: 't0',
                expectedMidiInputTrackId: 't1',
                midiInputOwnerId: 'owner-before',
                expectedMidiInputOwnerId: 'owner-forward',
            } as never,
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.armTrack).not.toHaveBeenCalled();
    });

    it('does not treat a diverged expectedArmed replay as a no-op', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', armed: false, kind: 'midi' }] });

        expect(
            handleArmTrack.isNoop?.({
                type: 'armTrack',
                payload: { trackId: 't1', armed: false, expectedArmed: true },
            } as never)
        ).toBe(false);
        expect(
            handleArmTrack.isNoop?.({
                type: 'armTrack',
                payload: { trackId: 't1', armed: false, expectedArmed: false },
            } as never)
        ).toBe(true);
    });

    it('validates missing tracks, ineligible kinds, and expectedArmed with domain refusal reasons', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                { id: 't1', name: 'Lead', armed: false, kind: 'midi', devices: [] },
                { id: 'vca-1', name: 'Drums VCA', armed: false, kind: 'vca', devices: [] },
            ],
        });

        const missing = { type: 'armTrack' as const, payload: { trackId: 'missing', armed: true } };
        expect(handleArmTrack.validate?.(missing, { actions: [missing], actionIndex: 0 })).toBe(false);
        expect(handleArmTrack.validationRefusalReason?.(missing, { actions: [missing], actionIndex: 0 })).toBe(
            'Track "missing" does not exist'
        );

        const vcaArm = { type: 'armTrack' as const, payload: { trackId: 'vca-1', armed: true } };
        expect(handleArmTrack.validate?.(vcaArm, { actions: [vcaArm], actionIndex: 0 })).toBe(false);
        expect(handleArmTrack.validationRefusalReason?.(vcaArm, { actions: [vcaArm], actionIndex: 0 })).toBe(
            'Track "Drums VCA" cannot be record-armed'
        );

        const diverged = {
            type: 'armTrack' as const,
            payload: { trackId: 't1', armed: false, expectedArmed: true },
        } as never;
        expect(handleArmTrack.validate?.(diverged, { actions: [diverged], actionIndex: 0 })).toBe(false);
        expect(handleArmTrack.validationRefusalReason?.(diverged, { actions: [diverged], actionIndex: 0 })).toBe(
            'Track "t1" arm state changed after the edit this restores'
        );

        const valid = { type: 'armTrack' as const, payload: { trackId: 't1', armed: true } };
        expect(handleArmTrack.validate?.(valid, { actions: [valid], actionIndex: 0 })).toBe(true);
        expect(handleArmTrack.validationRefusalReason?.(valid, { actions: [valid], actionIndex: 0 })).toBeNull();
    });

    it('permits reapplication after divergence only when expectedArmed is present', () => {
        expect(
            handleArmTrack.canReapplyAfterDivergence?.({
                type: 'armTrack',
                payload: { trackId: 't1', armed: false, expectedArmed: true },
            } as never)
        ).toBe(true);
        expect(
            handleArmTrack.canReapplyAfterDivergence?.({
                type: 'armTrack',
                payload: { trackId: 't1', armed: true },
            })
        ).toBe(false);
    });

    it('describes against the armed state left by earlier actions in a batch', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', name: 'Lead', armed: false, kind: 'midi', devices: [] }],
        });
        const first = { type: 'armTrack' as const, payload: { trackId: 't1', armed: true } };
        const second = {
            type: 'armTrack' as const,
            payload: { trackId: 't1', armed: false, midiInputOwnerId: 'owner-second' },
        };

        const desc = handleArmTrack.describe(second, { actions: [first, second], actionIndex: 1 });

        expect(desc.inverseAction).toMatchObject({
            type: 'armTrack',
            payload: { trackId: 't1', armed: true, expectedArmed: false },
        });
        expect(desc.redoAction).toMatchObject({
            type: 'armTrack',
            payload: { trackId: 't1', armed: false, expectedArmed: true, midiInputOwnerId: 'owner-second' },
        });
    });
});
