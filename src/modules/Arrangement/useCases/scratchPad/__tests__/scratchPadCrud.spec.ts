import { describe, it, expect, beforeEach, vi } from 'vitest';

import { clearScratchPad } from '../scratchPadCrud/clearScratchPad';

import type { ScratchPadStoreState } from '../../../stores/scratchPadStore';

const mockSet = vi.fn<(...args: unknown[]) => void>();
let mockValue: ScratchPadStoreState | null = null;

vi.mock('../../../stores/scratchPadStore', () => ({
    scratchPadStore: {
        get value() {
            return mockValue;
        },
        set: (value: unknown) => mockSet(value),
    },
}));

describe('scratchPadCrud', () => {
    beforeEach(() => {
        mockSet.mockReset();
    });

    it('clearScratchPad empties sections', () => {
        mockValue = { sections: [{ id: 'x' }] } as unknown as ScratchPadStoreState;
        clearScratchPad();
        expect(mockSet).toHaveBeenCalledWith({ sections: [] });
    });
});
