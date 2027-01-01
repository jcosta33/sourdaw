import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Container } from '#/infra/di/Container';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { type executeUserAppAction as ExecuteUserAppAction } from '#/modules/Command/useCases';

import { defaultSetlistState, setlistStore, type SetlistItem, type SetlistState } from '../../../stores/setlistStore';
import { reorderSetlistItems } from '../reorderSetlistItems';

function item(id: string): SetlistItem {
    return {
        id,
        name: id,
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

describe('reorderSetlistItems', () => {
    let executeUserAppAction: ReturnType<typeof vi.fn<typeof ExecuteUserAppAction>>;

    beforeEach(() => {
        Container.clear();
        executeUserAppAction = vi.fn<typeof ExecuteUserAppAction>(async () => undefined);
        injectDependencies(reorderSetlistItems, { executeUserAppAction });
        setlistStore.set({ ...defaultSetlistState, items: [] });
    });

    afterEach(() => {
        Container.clear();
    });

    it('dispatches setSetlist moving item from index 0 to 1', () => {
        const a = item('a');
        const b = item('b');
        setlistStore.set({
            name: 'S',
            items: [a, b],
            currentIndex: 0,
            autoAdvance: false,
            countInBars: 1,
        });

        reorderSetlistItems(0, 1);

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setSetlist',
            payload: {
                label: 'Reorder setlist',
                expected: { name: 'S', items: [a, b], autoAdvance: false, countInBars: 1 },
                replacement: { name: 'S', items: [b, a], autoAdvance: false, countInBars: 1 },
            },
        });
    });

    it('moves the last item back to the front', () => {
        const a = item('a');
        const b = item('b');
        const c = item('c');
        setlistStore.set({
            name: 'S',
            items: [a, b, c],
            currentIndex: 0,
            autoAdvance: false,
            countInBars: 1,
        });

        reorderSetlistItems(2, 0);

        const action = executeUserAppAction.mock.calls[0]?.[0];
        if (action?.type !== 'setSetlist') {
            throw new TypeError('expected setSetlist action');
        }
        expect(action.payload.replacement.items.map((entry) => entry.id)).toEqual(['c', 'a', 'b']);
    });

    it('does nothing when the store has no value', () => {
        setlistStore.set(null as unknown as SetlistState);

        reorderSetlistItems(0, 1);

        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('does nothing when fromIndex equals toIndex', () => {
        setlistStore.set({
            name: 'S',
            items: [item('a'), item('b')],
            currentIndex: 0,
            autoAdvance: false,
            countInBars: 1,
        });

        reorderSetlistItems(1, 1);

        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('does nothing when fromIndex or toIndex is out of range', () => {
        setlistStore.set({
            name: 'S',
            items: [item('a'), item('b')],
            currentIndex: 0,
            autoAdvance: false,
            countInBars: 1,
        });

        reorderSetlistItems(5, 0);
        reorderSetlistItems(-1, 0);
        reorderSetlistItems(0, 5);

        expect(executeUserAppAction).not.toHaveBeenCalled();
    });
});
