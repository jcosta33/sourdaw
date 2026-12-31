import { beforeEach, describe, expect, it, vi } from 'vitest';

import { setlistStore, type SetlistItem, type SetlistState } from '../../../stores/setlistStore';
import { addSetlistItem } from '../addSetlistItem';
import { removeSetlistItem } from '../removeSetlistItem';
import { reorderSetlistItems } from '../reorderSetlistItems';

const { pushUndoEntryMock } = vi.hoisted(() => ({
    pushUndoEntryMock: vi.fn<(label: string, undo: () => void, redo: () => void) => void>(),
}));

vi.mock('#/modules/Command/useCases', () => ({
    pushUndoEntry: pushUndoEntryMock,
}));

function item(id: string): SetlistItem {
    return {
        id,
        name: id,
        projectPath: null,
        bpm: null,
        timeSignature: null,
        estimatedDuration: 10,
        notes: '',
        programChange: null,
        color: '#000',
        autoStop: true,
        gapSeconds: 0,
        markers: [],
    };
}

function readState(): SetlistState {
    return setlistStore.value!;
}

function startSet(ids: string[], currentIndex: number): void {
    setlistStore.set({ name: 'Set', items: ids.map(item), currentIndex, autoAdvance: false, countInBars: 1 });
}

function stepTo(currentIndex: number): void {
    setlistStore.set({ ...readState(), currentIndex });
}

function songNames(): string[] {
    return readState().items.map((entry) => entry.name);
}

function currentSong(): string | undefined {
    return readState().items[readState().currentIndex]?.name;
}

function undoLast(): void {
    pushUndoEntryMock.mock.calls.at(-1)![1]();
}

function redoLast(): void {
    pushUndoEntryMock.mock.calls.at(-1)![2]();
}

describe('undo and redo of a setlist edit', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('keeps the song stepped to when an add is undone', () => {
        startSet(['a', 'b'], 0);
        addSetlistItem('c');
        stepTo(1);

        undoLast();

        expect(songNames()).toEqual(['a', 'b']);
        expect(currentSong()).toBe('b');
    });

    it('makes a removed current song current again when nobody has stepped since', () => {
        startSet(['a', 'b', 'c'], 1);
        removeSetlistItem('b');
        expect(currentSong()).toBe('c');

        undoLast();

        expect(songNames()).toEqual(['a', 'b', 'c']);
        expect(currentSong()).toBe('b');
    });

    it('keeps the song stepped to when a reorder is undone', () => {
        startSet(['a', 'b', 'c'], 0);
        reorderSetlistItems(2, 1);
        stepTo(1);

        undoLast();

        expect(songNames()).toEqual(['a', 'b', 'c']);
        expect(currentSong()).toBe('c');
    });

    it('keeps the song stepped to when an add is redone', () => {
        startSet(['a', 'b'], 0);
        addSetlistItem('c');
        undoLast();
        stepTo(1);

        redoLast();

        expect(songNames()).toEqual(['a', 'b', 'c']);
        expect(currentSong()).toBe('b');
    });
});
