import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Container } from '#/infra/di/Container';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { type executeUserAppAction as ExecuteUserAppAction } from '#/modules/Command/useCases';

import { defaultSetlistState, setlistStore, type SetlistItem, type SetlistState } from '../../../stores/setlistStore';
import { removeSetlistItem } from '../removeSetlistItem';

function item(id: string, dur: number): SetlistItem {
    return {
        id,
        name: `Song ${id}`,
        projectPath: null,
        bpm: null,
        timeSignature: null,
        estimatedDuration: dur,
        notes: '',
        programChange: null,
        color: '#000',
        autoStop: true,
        gapSeconds: 0,
        markers: [],
    };
}

describe('removeSetlistItem', () => {
    let executeUserAppAction: ReturnType<typeof vi.fn<typeof ExecuteUserAppAction>>;

    beforeEach(() => {
        Container.clear();
        executeUserAppAction = vi.fn<typeof ExecuteUserAppAction>(async () => undefined);
        injectDependencies(removeSetlistItem, { executeUserAppAction });
        setlistStore.set({ ...defaultSetlistState, items: [] });
    });

    afterEach(() => {
        Container.clear();
    });

    it('dispatches setSetlist without the matching item', () => {
        const only = item('x', 30);
        setlistStore.set({
            name: 'S',
            items: [only],
            currentIndex: 0,
            autoAdvance: false,
            countInBars: 1,
        });

        removeSetlistItem('x');

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setSetlist',
            payload: {
                label: 'Remove setlist item: Song x',
                expected: { name: 'S', items: [only], autoAdvance: false, countInBars: 1 },
                replacement: { name: 'S', items: [], autoAdvance: false, countInBars: 1 },
            },
        });
    });

    it('does nothing when the store has no value', () => {
        setlistStore.set(null as unknown as SetlistState);

        removeSetlistItem('x');

        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('does nothing when the id does not match any item', () => {
        setlistStore.set({
            name: 'S',
            items: [item('x', 30)],
            currentIndex: 0,
            autoAdvance: false,
            countInBars: 1,
        });

        removeSetlistItem('missing');

        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('removes only the matching item, keeping the rest and their order', () => {
        const a = item('a', 10);
        const b = item('b', 20);
        const c = item('c', 5);
        setlistStore.set({
            name: 'S',
            items: [a, b, c],
            currentIndex: 1,
            autoAdvance: false,
            countInBars: 1,
        });

        removeSetlistItem('b');

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setSetlist',
            payload: {
                label: 'Remove setlist item: Song b',
                expected: { name: 'S', items: [a, b, c], autoAdvance: false, countInBars: 1 },
                replacement: { name: 'S', items: [a, c], autoAdvance: false, countInBars: 1 },
            },
        });
    });
});
