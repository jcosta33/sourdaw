import { beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultTransportState } from '../../../models/TransportState';
import { setLoopEnabled } from '../../../useCases/transportControls/setLoopEnabled';
import { getTransportState } from '../../../useCases/transportQueries/getTransportState';
import { handleSetLoopEnabled } from '../handleSetLoopEnabled';

vi.mock('../../../useCases/transportControls/setLoopEnabled', () => ({
    setLoopEnabled: vi.fn(),
}));

vi.mock('../../../useCases/transportQueries/getTransportState', () => ({
    getTransportState: vi.fn(),
}));

describe('handleSetLoopEnabled', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(getTransportState).mockReturnValue({ ...defaultTransportState, isLooping: false });
        vi.mocked(setLoopEnabled).mockReturnValue(true);
    });

    it('delegates the explicit enabled state to the transport use case', () => {
        void handleSetLoopEnabled.execute({ type: 'setLoopEnabled', payload: { enabled: true } });

        expect(setLoopEnabled).toHaveBeenCalledWith(true);
    });

    it('restores the whole previous region as its inverse when enabling replaces an empty region', () => {
        vi.mocked(getTransportState).mockReturnValue({ ...defaultTransportState, loopStart: 0, loopEnd: 0 });
        const before = { loopStart: 0, loopEnd: 0, isLooping: false };
        const after = { loopStart: 0, loopEnd: 4, isLooping: true };

        expect(handleSetLoopEnabled.describe({ type: 'setLoopEnabled', payload: { enabled: true } })).toMatchObject({
            inverseAction: { type: 'restoreLoopRegion', payload: { expected: after, replacement: before } },
            redoAction: { type: 'restoreLoopRegion', payload: { expected: before, replacement: after } },
        });
    });

    it('declares conflict reporting and reapplies only when guarded', () => {
        expect(handleSetLoopEnabled.canReportConflict).toBe(true);
        expect(
            handleSetLoopEnabled.canReapplyAfterDivergence?.({ type: 'setLoopEnabled', payload: { enabled: true } })
        ).toBe(false);
        expect(
            handleSetLoopEnabled.canReapplyAfterDivergence?.({
                type: 'setLoopEnabled',
                payload: { enabled: true, expectedEnabled: false },
            })
        ).toBe(true);
    });

    it('conflicts without writing when live isLooping diverges from expectedEnabled', () => {
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            loopStart: 4,
            loopEnd: 12,
            isLooping: true,
        });
        const action = {
            type: 'setLoopEnabled' as const,
            payload: { enabled: true, expectedEnabled: false },
        };

        expect(handleSetLoopEnabled.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(false);
        expect(handleSetLoopEnabled.isNoop?.(action)).toBe(false);
        expect(handleSetLoopEnabled.execute(action)).toEqual({ status: 'conflict' });
        expect(setLoopEnabled).not.toHaveBeenCalled();
    });

    it('captures the previous enabled state as its inverse and redo with expectedEnabled guards', () => {
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            loopStart: 4,
            loopEnd: 12,
            isLooping: false,
        });
        expect(handleSetLoopEnabled.describe({ type: 'setLoopEnabled', payload: { enabled: true } })).toMatchObject({
            inverseAction: { type: 'setLoopEnabled', payload: { enabled: false, expectedEnabled: true } },
            redoAction: { type: 'setLoopEnabled', payload: { enabled: true, expectedEnabled: false } },
        });
    });

    it('emits guarded inverse and redo even when projected state already matches requested enabled value', () => {
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            loopStart: 4,
            loopEnd: 12,
            isLooping: false,
        });

        expect(handleSetLoopEnabled.describe({ type: 'setLoopEnabled', payload: { enabled: false } })).toEqual({
            label: 'Disable loop',
            inverseAction: { type: 'setLoopEnabled', payload: { enabled: false, expectedEnabled: false } },
            redoAction: { type: 'setLoopEnabled', payload: { enabled: false, expectedEnabled: false } },
        });
    });

    it('is a no-op only when the requested enabled state already matches project truth', () => {
        expect(handleSetLoopEnabled.isNoop?.({ type: 'setLoopEnabled', payload: { enabled: false } })).toBe(true);
        expect(handleSetLoopEnabled.isNoop?.({ type: 'setLoopEnabled', payload: { enabled: true } })).toBe(false);
    });

    it('reports no write when the transport use case rejects invalid loop bounds', () => {
        vi.mocked(setLoopEnabled).mockReturnValue(false);

        expect(handleSetLoopEnabled.execute({ type: 'setLoopEnabled', payload: { enabled: true } })).toEqual({
            status: 'no-write',
        });
    });
});
