import { beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultTransportState } from '../../../models/TransportState';
import { setMetronomeVolume } from '../../../useCases/transportControls/setMetronomeVolume';
import { getTransportState } from '../../../useCases/transportQueries/getTransportState';
import { handleSetMetronomeVolume } from '../handleSetMetronomeVolume';

vi.mock('../../../useCases/transportControls/setMetronomeVolume', () => ({
    setMetronomeVolume: vi.fn(),
}));

vi.mock('../../../useCases/transportQueries/getTransportState', () => ({
    getTransportState: vi.fn(),
}));

describe('handleSetMetronomeVolume', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(getTransportState).mockReturnValue({ ...defaultTransportState, metronomeVolume: 0.4 });
    });

    it('delegates the requested volume to the transport use case', () => {
        void handleSetMetronomeVolume.execute({ type: 'setMetronomeVolume', payload: { volume: 0.75 } });

        expect(setMetronomeVolume).toHaveBeenCalledWith(0.75);
    });

    it('declares conflict reporting and reapplies only when expectedVolume is finite', () => {
        expect(handleSetMetronomeVolume.canReportConflict).toBe(true);
        expect(
            handleSetMetronomeVolume.canReapplyAfterDivergence?.({
                type: 'setMetronomeVolume',
                payload: { volume: 0.75 },
            })
        ).toBe(false);
        expect(
            handleSetMetronomeVolume.canReapplyAfterDivergence?.({
                type: 'setMetronomeVolume',
                payload: { volume: 0.75, expectedVolume: Number.NaN },
            })
        ).toBe(false);
        expect(
            handleSetMetronomeVolume.canReapplyAfterDivergence?.({
                type: 'setMetronomeVolume',
                payload: { volume: 0.75, expectedVolume: 0.4 },
            })
        ).toBe(true);
    });

    it('conflicts without writing when live metronomeVolume diverges from expectedVolume', () => {
        vi.mocked(getTransportState).mockReturnValue({ ...defaultTransportState, metronomeVolume: 0.75 });
        const action = {
            type: 'setMetronomeVolume' as const,
            payload: { volume: 0.75, expectedVolume: 0.4 },
        };

        expect(handleSetMetronomeVolume.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(false);
        expect(handleSetMetronomeVolume.isNoop?.(action)).toBe(false);
        expect(handleSetMetronomeVolume.execute(action)).toEqual({ status: 'conflict' });
        expect(setMetronomeVolume).not.toHaveBeenCalled();
    });

    it('conflicts on non-finite expectedVolume and normalizes -0 to 0', () => {
        vi.mocked(getTransportState).mockReturnValue({ ...defaultTransportState, metronomeVolume: 0 });
        const nonFinite = {
            type: 'setMetronomeVolume' as const,
            payload: { volume: 0.5, expectedVolume: Number.NaN },
        };
        expect(handleSetMetronomeVolume.validate?.(nonFinite, { actions: [nonFinite], actionIndex: 0 })).toBe(false);
        expect(handleSetMetronomeVolume.isNoop?.(nonFinite)).toBe(false);
        expect(handleSetMetronomeVolume.execute(nonFinite)).toEqual({ status: 'conflict' });

        const negZero = {
            type: 'setMetronomeVolume' as const,
            payload: { volume: 0.5, expectedVolume: -0 },
        };
        expect(handleSetMetronomeVolume.validate?.(negZero, { actions: [negZero], actionIndex: 0 })).toBe(true);
        expect(handleSetMetronomeVolume.execute(negZero)).toEqual({ status: 'written' });
        expect(setMetronomeVolume).toHaveBeenCalledWith(0.5);
    });

    it('captures the previous metronome volume as its inverse and redo with expectedVolume guards', () => {
        expect(
            handleSetMetronomeVolume.describe({ type: 'setMetronomeVolume', payload: { volume: 0.75 } })
        ).toMatchObject({
            inverseAction: { type: 'setMetronomeVolume', payload: { volume: 0.4, expectedVolume: 0.75 } },
            redoAction: { type: 'setMetronomeVolume', payload: { volume: 0.75, expectedVolume: 0.4 } },
        });
    });

    it('describes the clamped effective metronome volume', () => {
        expect(handleSetMetronomeVolume.describe({ type: 'setMetronomeVolume', payload: { volume: 2 } }).label).toBe(
            'Set metronome volume to 100%'
        );
    });

    it('compares the clamped effective volume for no-op detection', () => {
        expect(handleSetMetronomeVolume.isNoop?.({ type: 'setMetronomeVolume', payload: { volume: 0.4 } })).toBe(true);

        vi.mocked(getTransportState).mockReturnValue({ ...defaultTransportState, metronomeVolume: 1 });
        expect(handleSetMetronomeVolume.isNoop?.({ type: 'setMetronomeVolume', payload: { volume: 2 } })).toBe(true);
        expect(handleSetMetronomeVolume.isNoop?.({ type: 'setMetronomeVolume', payload: { volume: 0.5 } })).toBe(false);
    });
});
