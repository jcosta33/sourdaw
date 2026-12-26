import { beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultTransportState } from '../../../models/TransportState';
import { restoreLoopRegion } from '../../../useCases/transportControls/restoreLoopRegion';
import { getTransportState } from '../../../useCases/transportQueries/getTransportState';
import { handleRestoreLoopRegion } from '../handleRestoreLoopRegion';

vi.mock('../../../useCases/transportControls/restoreLoopRegion', () => ({
    restoreLoopRegion: vi.fn(),
}));

vi.mock('../../../useCases/transportQueries/getTransportState', () => ({
    getTransportState: vi.fn(),
}));

describe('handleRestoreLoopRegion', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            loopStart: 0,
            loopEnd: 0,
            isLooping: false,
        });
    });

    it('delegates the complete loop snapshot to the atomic restore use case', () => {
        const region = {
            expected: { loopStart: 0, loopEnd: 0, isLooping: false },
            replacement: { loopStart: 4, loopEnd: 12, isLooping: false },
        };

        void handleRestoreLoopRegion.execute({ type: 'restoreLoopRegion', payload: region });

        expect(restoreLoopRegion).toHaveBeenCalledWith(region);
    });

    it('is internal compensation rather than a user-visible undo entry', () => {
        expect(handleRestoreLoopRegion.undoable).toBe(false);
        expect(handleRestoreLoopRegion.canReportConflict).toBe(true);
        expect(handleRestoreLoopRegion.batchRestriction).not.toBe('missing-validation');
    });

    it('validates against projected loop state and allows guarded replay after divergence', () => {
        const restore = {
            type: 'restoreLoopRegion' as const,
            payload: {
                expected: { loopStart: 0, loopEnd: 4, isLooping: true },
                replacement: { loopStart: 0, loopEnd: 0, isLooping: false },
            },
        };

        expect(handleRestoreLoopRegion.canReapplyAfterDivergence?.(restore)).toBe(true);
        expect(handleRestoreLoopRegion.validate?.(restore, { actions: [restore], actionIndex: 0 })).toBe(false);

        const batchActions = [{ type: 'setLoopEnabled' as const, payload: { enabled: true } }, restore];
        expect(handleRestoreLoopRegion.validate?.(restore, { actions: batchActions, actionIndex: 1 })).toBe(true);

        const invalid = {
            type: 'restoreLoopRegion' as const,
            payload: {
                expected: { loopStart: 4, loopEnd: 4, isLooping: true },
                replacement: { loopStart: 0, loopEnd: 0, isLooping: false },
            },
        };
        expect(handleRestoreLoopRegion.validate?.(invalid, { actions: [invalid], actionIndex: 0 })).toBe(false);

        vi.mocked(getTransportState).mockReturnValue(null);
        expect(handleRestoreLoopRegion.validate?.(restore, { actions: [restore], actionIndex: 0 })).toBe(false);
    });
});
