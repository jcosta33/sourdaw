import { beforeEach, describe, expect, it } from 'vitest';

import { type AppAction, type HandlerExecutionResult } from '#/utils/handlerContract';

import { type SetlistDocumentActionSnapshot } from '../../../events/setlistAppActions';
import { setlistProjectRevisionStore } from '../../../stores/setlistProjectRevisionStore';
import { defaultSetlistState, setlistStore, type SetlistItem, type SetlistState } from '../../../stores/setlistStore';
import { handleSetSetlist } from '../handleSetSetlist';

function makeItem(id: string, name: string = id): SetlistItem {
    return {
        id,
        name,
        projectPath: null,
        bpm: null,
        timeSignature: null,
        estimatedDuration: 180,
        notes: '',
        programChange: null,
        color: '#3b82f6',
        autoStop: true,
        gapSeconds: 2,
        markers: [],
    };
}

function durableOf(state: SetlistState): SetlistDocumentActionSnapshot {
    return {
        name: state.name,
        items: state.items,
        autoAdvance: state.autoAdvance,
        countInBars: state.countInBars,
    };
}

function readSetlistState(): SetlistState {
    const state = setlistStore.value;
    if (!state) {
        throw new Error('expected setlistStore to be initialized');
    }
    return state;
}

async function executeSetSetlist(action: AppAction | null | undefined): Promise<HandlerExecutionResult> {
    if (action?.type !== 'setSetlist') {
        throw new Error('expected setSetlist action');
    }
    const result = await handleSetSetlist.execute(action);
    if (!result) {
        throw new Error('expected HandlerExecutionResult');
    }
    return result;
}

describe('handleSetSetlist', () => {
    beforeEach(() => {
        setlistProjectRevisionStore.set(0);
        setlistStore.set({ ...defaultSetlistState, items: [] });
    });

    it('writes the replacement, preserves cursor by song id, and bumps the revision only via commit callbacks', async () => {
        const initial: SetlistState = {
            name: 'Set A',
            items: [makeItem('a', 'Song A'), makeItem('b', 'Song B'), makeItem('c', 'Song C')],
            currentIndex: 1,
            autoAdvance: false,
            countInBars: 1,
        };
        setlistStore.set(initial);

        const expected = durableOf(initial);
        const replacement: SetlistDocumentActionSnapshot = {
            name: 'Tour Set',
            items: [makeItem('c', 'Song C'), makeItem('a', 'Song A'), makeItem('b', 'Song B')],
            autoAdvance: true,
            countInBars: 2,
        };
        const result = await executeSetSetlist({
            type: 'setSetlist',
            payload: { label: 'Reorder setlist', expected, replacement },
        });

        expect(result.status).toBe('written');
        expect(setlistStore.value).toEqual({
            ...replacement,
            currentIndex: 2,
        });
        expect(setlistProjectRevisionStore.value).toBe(0);

        if (result.status !== 'written') {
            throw new Error('expected written result');
        }
        await result.afterCommit?.();
        expect(setlistProjectRevisionStore.value).toBe(1);

        await result.afterAmbiguousCommit?.();
        expect(setlistProjectRevisionStore.value).toBe(2);
    });

    it('returns conflict without writing when live durable state diverged from expected', async () => {
        const live: SetlistState = {
            name: 'Peer Set',
            items: [makeItem('peer-1')],
            currentIndex: 0,
            autoAdvance: true,
            countInBars: 2,
        };
        setlistStore.set(live);

        const result = await executeSetSetlist({
            type: 'setSetlist',
            payload: {
                label: 'Rename setlist: Stale',
                expected: durableOf(defaultSetlistState),
                replacement: { ...durableOf(defaultSetlistState), name: 'Stale' },
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(setlistStore.value).toEqual(live);
        expect(setlistProjectRevisionStore.value).toBe(0);
    });

    it('returns no-write when replacement matches current durable state, and reports isNoop accurately', async () => {
        const state: SetlistState = {
            name: 'Set A',
            items: [makeItem('a')],
            currentIndex: 0,
            autoAdvance: false,
            countInBars: 1,
        };
        setlistStore.set(state);

        const same = durableOf(state);
        const noopAction = {
            type: 'setSetlist' as const,
            payload: { label: 'Noop', expected: same, replacement: same },
        };
        expect(handleSetSetlist.isNoop?.(noopAction)).toBe(true);
        expect(await executeSetSetlist(noopAction)).toEqual({ status: 'no-write' });

        const divergedNoopPayload = {
            type: 'setSetlist' as const,
            payload: {
                label: 'Conflict',
                expected: durableOf(defaultSetlistState),
                replacement: durableOf(defaultSetlistState),
            },
        };
        expect(handleSetSetlist.isNoop?.(divergedNoopPayload)).toBe(false);
    });

    it('keeps the cursor on the active song or clamps cleanly across add, remove, undo, and redo', async () => {
        const base: SetlistState = {
            name: 'Set',
            items: [makeItem('a'), makeItem('b'), makeItem('c')],
            currentIndex: 2,
            autoAdvance: false,
            countInBars: 1,
        };
        setlistStore.set(base);

        // Removing an earlier song shifts the active song's cursor down while keeping it on 'c'.
        const removeEarly = {
            type: 'setSetlist' as const,
            payload: {
                label: 'Remove setlist item: a',
                expected: durableOf(base),
                replacement: { ...durableOf(base), items: [makeItem('b'), makeItem('c')] },
            },
        };
        const removeEarlyDesc = handleSetSetlist.describe(removeEarly);
        expect((await executeSetSetlist(removeEarly)).status).toBe('written');
        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(setlistStore.value?.items[1]?.id).toBe('c');

        // Undoing keeps 'c' selected at index 2.
        expect((await executeSetSetlist(removeEarlyDesc.inverseAction)).status).toBe('written');
        expect(setlistStore.value?.currentIndex).toBe(2);
        expect(setlistStore.value?.items[2]?.id).toBe('c');

        // Redoing moves cursor back to index 1 ('c').
        expect((await executeSetSetlist(removeEarlyDesc.redoAction)).status).toBe('written');
        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(setlistStore.value?.items[1]?.id).toBe('c');

        // Removing the current last song clamps cursor to the previous item ('b').
        const beforeRemoveCurrent = readSetlistState();
        const removeCurrentLast = {
            type: 'setSetlist' as const,
            payload: {
                label: 'Remove setlist item: c',
                expected: durableOf(beforeRemoveCurrent),
                replacement: { ...durableOf(beforeRemoveCurrent), items: [makeItem('b')] },
            },
        };
        expect((await executeSetSetlist(removeCurrentLast)).status).toBe('written');
        expect(setlistStore.value?.currentIndex).toBe(0);
        expect(setlistStore.value?.items[0]?.id).toBe('b');

        // Removing the last remaining song resets cursor to 0.
        const beforeRemoveFinal = readSetlistState();
        const removeFinal = {
            type: 'setSetlist' as const,
            payload: {
                label: 'Remove setlist item: b',
                expected: durableOf(beforeRemoveFinal),
                replacement: { ...durableOf(beforeRemoveFinal), items: [] },
            },
        };
        expect((await executeSetSetlist(removeFinal)).status).toBe('written');
        expect(setlistStore.value?.currentIndex).toBe(0);
        expect(setlistStore.value?.items).toEqual([]);
    });

    it('keeps the cursor on a song the performer stepped to during undo and redo of an add', async () => {
        const initial: SetlistState = {
            name: 'Set',
            items: [makeItem('a'), makeItem('b')],
            currentIndex: 0,
            autoAdvance: false,
            countInBars: 1,
        };
        setlistStore.set(initial);

        const addAction = {
            type: 'setSetlist' as const,
            payload: {
                label: 'Add setlist item: c',
                expected: durableOf(initial),
                replacement: { ...durableOf(initial), items: [makeItem('a'), makeItem('b'), makeItem('c')] },
            },
        };
        const desc = handleSetSetlist.describe(addAction);
        expect((await executeSetSetlist(addAction)).status).toBe('written');

        // Performer steps to 'b' (index 1).
        setlistStore.set({ ...readSetlistState(), currentIndex: 1 });

        expect((await executeSetSetlist(desc.inverseAction)).status).toBe('written');
        expect(setlistStore.value?.items.map((item) => item.id)).toEqual(['a', 'b']);
        expect(setlistStore.value?.currentIndex).toBe(1);

        expect((await executeSetSetlist(desc.redoAction)).status).toBe('written');
        expect(setlistStore.value?.items.map((item) => item.id)).toEqual(['a', 'b', 'c']);
        expect(setlistStore.value?.currentIndex).toBe(1);
    });

    it('describes exact symmetric inverse and redo setSetlist actions', () => {
        const expected: SetlistDocumentActionSnapshot = {
            name: 'Before',
            items: [makeItem('a')],
            autoAdvance: false,
            countInBars: 1,
        };
        const replacement: SetlistDocumentActionSnapshot = {
            name: 'After',
            items: [makeItem('a'), makeItem('b')],
            autoAdvance: true,
            countInBars: 2,
        };

        const described = handleSetSetlist.describe({
            type: 'setSetlist',
            payload: { label: 'Update set', expected, replacement },
        });

        expect(described).toEqual({
            label: 'Update set',
            inverseAction: {
                type: 'setSetlist',
                payload: { label: 'Update set', expected: replacement, replacement: expected },
            },
            redoAction: {
                type: 'setSetlist',
                payload: { label: 'Update set', expected, replacement },
            },
        });
    });
});
