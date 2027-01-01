import { describe, it, expect, vi, beforeEach } from 'vitest';

import { handleSetTrackInput } from '../handleSetTrackInput';

const mocks = vi.hoisted(() => ({
    getTrackStoreState: vi.fn<() => { tracks: { id: string; inputId: string | null }[] } | null>(),
    setTrackInput: vi.fn(),
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

vi.mock('../../../useCases/setTrackInput', () => ({
    setTrackInput: mocks.setTrackInput,
}));

describe('handleSetTrackInput', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getTrackStoreState.mockReturnValue(null);
    });

    it('executes setTrackInput with payload', () => {
        mocks.setTrackInput.mockReturnValue(true);
        const result = handleSetTrackInput.execute({
            type: 'setTrackInput',
            payload: { trackId: 't1', inputId: 'in1' },
        });

        expect(mocks.setTrackInput).toHaveBeenCalledWith('t1', 'in1');
        expect(result).toEqual({ status: 'written' });
    });

    it('reports no-write when input assignment is rejected', () => {
        mocks.setTrackInput.mockReturnValue(false);

        const result = handleSetTrackInput.execute({
            type: 'setTrackInput',
            payload: { trackId: 'vca-1', inputId: 'in1' },
        });

        expect(result).toEqual({ status: 'no-write' });
    });

    it('reports permitted input cleanup as a write', () => {
        mocks.setTrackInput.mockReturnValue(true);

        const result = handleSetTrackInput.execute({
            type: 'setTrackInput',
            payload: { trackId: 'vca-1', inputId: null },
        });

        expect(result).toEqual({ status: 'written' });
    });

    it('provides a description', () => {
        const desc = handleSetTrackInput.describe({
            type: 'setTrackInput',
            payload: { trackId: 't1', inputId: 'in1' },
        });
        expect(desc.label).toBe('Set track input');
    });

    it('conflicts without writing when expectedInputId diverges from live inputId', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', inputId: 'in-peer' }] });
        const action = {
            type: 'setTrackInput' as const,
            payload: { trackId: 't1', inputId: 'in-new', expectedInputId: 'in-old' },
        };

        expect(handleSetTrackInput.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(false);
        expect(handleSetTrackInput.isNoop?.(action)).toBe(false);
        expect(handleSetTrackInput.canReapplyAfterDivergence?.(action)).toBe(true);
        expect(handleSetTrackInput.execute(action)).toEqual({ status: 'conflict' });
        expect(mocks.setTrackInput).not.toHaveBeenCalled();
    });

    it('is undoable', () => {
        expect(handleSetTrackInput.undoable).toBe(true);
    });
});
