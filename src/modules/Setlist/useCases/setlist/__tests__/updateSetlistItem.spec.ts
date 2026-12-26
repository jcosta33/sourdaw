import { describe, it, expect, vi, beforeEach } from 'vitest';

import { type SetlistItem, type SetlistState } from '../../../stores/setlistStore';
import { MAX_SETLIST_ITEM_DURATION_SECONDS } from '../isValidSetlistDuration';
import { updateSetlistItem } from '../updateSetlistItem';

const { pushUndoEntryMock } = vi.hoisted(() => ({
    pushUndoEntryMock: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', () => ({
    pushUndoEntry: pushUndoEntryMock,
}));

const mockSetlistStore = vi.hoisted(() => ({
    value: null as SetlistState | null,
    set: vi.fn<(state: SetlistState) => void>((next) => {
        mockSetlistStore.value = next;
    }),
}));

vi.mock('../../../stores/setlistStore', () => ({
    setlistStore: mockSetlistStore,
}));

function item(id: string): SetlistItem {
    return {
        id,
        name: 'Old',
        projectPath: null,
        bpm: null,
        timeSignature: null,
        estimatedDuration: 1,
        notes: '',
        programChange: null,
        color: '#000',
        autoStop: true,
        gapSeconds: 0,
        markers: [],
    };
}

describe('updateSetlistItem', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockSetlistStore.value = null;
    });

    it('merges updates into matching item', () => {
        const state: SetlistState = {
            name: 'S',
            items: [item('x')],
            currentIndex: 0,
            autoAdvance: false,
            countInBars: 1,
        };
        mockSetlistStore.value = state;

        updateSetlistItem('x', { name: 'New' });
        const next = mockSetlistStore.set.mock.calls[0]![0];
        expect(next.items[0]!.name).toBe('New');
    });

    it('applies an estimatedDuration edit to the item (F7)', () => {
        // Durations live only on the items now: the stored set total was
        // write-only and went stale on edits, so it was removed rather than
        // maintained. Anything needing a set total sums the items at read time.
        mockSetlistStore.value = {
            name: 'S',
            items: [item('x'), item('y')],
            currentIndex: 0,
            autoAdvance: false,
            countInBars: 1,
        };

        updateSetlistItem('x', { estimatedDuration: 241 });

        const next = mockSetlistStore.set.mock.calls[0]![0];
        expect(next.items[0]!.estimatedDuration).toBe(241);
        expect(next.items[1]!.estimatedDuration).toBe(1);
    });

    it.each([
        undefined,
        -1,
        1.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        MAX_SETLIST_ITEM_DURATION_SECONDS + 1,
    ])('rejects invalid estimatedDuration (%s) without writing or pushing undo', (invalidDuration) => {
        mockSetlistStore.value = {
            name: 'S',
            items: [item('x')],
            currentIndex: 0,
            autoAdvance: false,
            countInBars: 1,
        };

        updateSetlistItem('x', { estimatedDuration: invalidDuration });

        expect(mockSetlistStore.set).not.toHaveBeenCalled();
        expect(pushUndoEntryMock).not.toHaveBeenCalled();
    });

    it('applies mixed changed and unchanged fields and pushes undo', () => {
        mockSetlistStore.value = {
            name: 'S',
            items: [item('x')],
            currentIndex: 0,
            autoAdvance: false,
            countInBars: 1,
        };

        updateSetlistItem('x', { name: 'New', estimatedDuration: 1 });

        expect(mockSetlistStore.set).toHaveBeenCalledTimes(1);
        expect(mockSetlistStore.value.items[0]!.name).toBe('New');
        expect(mockSetlistStore.value.items[0]!.estimatedDuration).toBe(1);
        expect(pushUndoEntryMock).toHaveBeenCalledTimes(1);
    });

    it('skips no-op updates without writing or pushing undo', () => {
        mockSetlistStore.value = {
            name: 'S',
            items: [item('x')],
            currentIndex: 0,
            autoAdvance: false,
            countInBars: 1,
        };

        updateSetlistItem('x', { estimatedDuration: 1 });

        expect(mockSetlistStore.set).not.toHaveBeenCalled();
        expect(pushUndoEntryMock).not.toHaveBeenCalled();
    });

    it('undoes and redoes estimatedDuration against live state without clobbering currentIndex or other items', () => {
        mockSetlistStore.value = {
            name: 'S',
            items: [item('x'), item('y')],
            currentIndex: 0,
            autoAdvance: false,
            countInBars: 1,
        };

        updateSetlistItem('x', { estimatedDuration: 241 });
        const [, undoFn, redoFn] = pushUndoEntryMock.mock.calls[0]!;

        // Simulate concurrent navigation and edit on another item.
        mockSetlistStore.value = {
            ...mockSetlistStore.value,
            currentIndex: 1,
            items: mockSetlistStore.value.items.map((entry) =>
                entry.id === 'y' ? { ...entry, estimatedDuration: 99 } : entry
            ),
        };

        (undoFn as () => void)();
        expect(mockSetlistStore.value.currentIndex).toBe(1);
        expect(mockSetlistStore.value.items[0]!.estimatedDuration).toBe(1);
        expect(mockSetlistStore.value.items[1]!.estimatedDuration).toBe(99);

        (redoFn as () => void)();
        expect(mockSetlistStore.value.currentIndex).toBe(1);
        expect(mockSetlistStore.value.items[0]!.estimatedDuration).toBe(241);
        expect(mockSetlistStore.value.items[1]!.estimatedDuration).toBe(99);
    });
});
