import { describe, it, expect, vi, beforeEach } from 'vitest';

import { resizeSection } from '../resizeSection';

type MockSection = { id: string; startBeat: number; endBeat: number };
type MarkerHolder = { value: { sections: MockSection[] } | null };

const mocks = vi.hoisted(() => {
    const holder: MarkerHolder = { value: { sections: [] } };
    return {
        markerStoreValue: holder,
        markerStoreSet: vi.fn(),
    };
});

vi.mock('../../../../stores/markerStore', () => ({
    markerStore: {
        get value() {
            return mocks.markerStoreValue.value;
        },
        set: mocks.markerStoreSet,
    },
}));

describe('resizeSection', () => {
    beforeEach(() => vi.clearAllMocks());

    it('resizes section boundaries', () => {
        mocks.markerStoreValue.value = {
            sections: [{ id: 's1', startBeat: 0, endBeat: 16 }],
        };

        resizeSection('s1', 4, 20);

        expect(mocks.markerStoreSet).toHaveBeenCalledWith({
            sections: [{ id: 's1', startBeat: 4, endBeat: 20 }],
        });
    });

    it('stores fractional beats as given', () => {
        mocks.markerStoreValue.value = {
            sections: [{ id: 's1', startBeat: 0, endBeat: 16 }],
        };

        resizeSection('s1', 2.5, 10.25);

        expect(mocks.markerStoreSet).toHaveBeenCalledWith({
            sections: [{ id: 's1', startBeat: 2.5, endBeat: 10.25 }],
        });
    });

    it('enforces minimum duration of 4 beats', () => {
        mocks.markerStoreValue.value = {
            sections: [{ id: 's1', startBeat: 0, endBeat: 16 }],
        };

        resizeSection('s1', 0, 2);

        expect(mocks.markerStoreSet).toHaveBeenCalledWith({
            sections: [{ id: 's1', startBeat: 0, endBeat: 4 }],
        });
    });

    it('clamps the start beat to 0 and floors the end above the minimum', () => {
        mocks.markerStoreValue.value = {
            sections: [{ id: 's1', startBeat: 0, endBeat: 16 }],
        };

        resizeSection('s1', -3, 1);

        expect(mocks.markerStoreSet).toHaveBeenCalledWith({
            sections: [{ id: 's1', startBeat: 0, endBeat: 4 }],
        });
    });

    it('preserves a short [0, 2] section when clamping start below 0', () => {
        mocks.markerStoreValue.value = {
            sections: [{ id: 's1', startBeat: 0, endBeat: 2 }],
        };

        resizeSection('s1', -2, 2);

        expect(mocks.markerStoreSet).toHaveBeenCalledWith({
            sections: [{ id: 's1', startBeat: 0, endBeat: 2 }],
        });
    });

    it('allows growing a short [0, 2] section to [0, 3]', () => {
        mocks.markerStoreValue.value = {
            sections: [{ id: 's1', startBeat: 0, endBeat: 2 }],
        };

        resizeSection('s1', 0, 3);

        expect(mocks.markerStoreSet).toHaveBeenCalledWith({
            sections: [{ id: 's1', startBeat: 0, endBeat: 3 }],
        });
    });

    it('allows growing a short [10, 12] section leftward to [9, 12]', () => {
        mocks.markerStoreValue.value = {
            sections: [{ id: 's1', startBeat: 10, endBeat: 12 }],
        };

        resizeSection('s1', 9, 12);

        expect(mocks.markerStoreSet).toHaveBeenCalledWith({
            sections: [{ id: 's1', startBeat: 9, endBeat: 12 }],
        });
    });

    it('preserves the current duration of a short [10, 12] section when narrowing start to 11', () => {
        mocks.markerStoreValue.value = {
            sections: [{ id: 's1', startBeat: 10, endBeat: 12 }],
        };

        resizeSection('s1', 11, 12);

        expect(mocks.markerStoreSet).toHaveBeenCalledWith({
            sections: [{ id: 's1', startBeat: 11, endBeat: 13 }],
        });
    });

    it('leaves other sections untouched while resizing the targeted one', () => {
        mocks.markerStoreValue.value = {
            sections: [
                { id: 'other', startBeat: 0, endBeat: 8 },
                { id: 's1', startBeat: 0, endBeat: 16 },
            ],
        };

        resizeSection('s1', 4, 20);

        expect(mocks.markerStoreSet).toHaveBeenCalledWith({
            sections: [
                { id: 'other', startBeat: 0, endBeat: 8 },
                { id: 's1', startBeat: 4, endBeat: 20 },
            ],
        });
    });

    it('is a no-op when the marker store has not loaded', () => {
        mocks.markerStoreValue.value = null;

        resizeSection('s1', 4, 20);

        expect(mocks.markerStoreSet).not.toHaveBeenCalled();
    });
});
