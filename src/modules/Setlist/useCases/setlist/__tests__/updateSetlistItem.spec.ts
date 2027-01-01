import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Container } from '#/infra/di/Container';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { type executeUserAppAction as ExecuteUserAppAction } from '#/modules/Command/useCases';

import { defaultSetlistState, setlistStore, type SetlistItem, type SetlistState } from '../../../stores/setlistStore';
import { MAX_SETLIST_ITEM_DURATION_SECONDS } from '../isValidSetlistDuration';
import { updateSetlistItem } from '../updateSetlistItem';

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
    let executeUserAppAction: ReturnType<typeof vi.fn<typeof ExecuteUserAppAction>>;

    beforeEach(() => {
        Container.clear();
        executeUserAppAction = vi.fn<typeof ExecuteUserAppAction>(async () => undefined);
        injectDependencies(updateSetlistItem, { executeUserAppAction });
        setlistStore.set({ ...defaultSetlistState, items: [] });
    });

    afterEach(() => {
        Container.clear();
    });

    it('dispatches setSetlist merging updates into matching item', () => {
        const before = item('x');
        setlistStore.set({
            name: 'S',
            items: [before],
            currentIndex: 0,
            autoAdvance: false,
            countInBars: 1,
        });

        updateSetlistItem('x', { name: 'New' });

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setSetlist',
            payload: {
                label: 'Update setlist item: Old',
                expected: { name: 'S', items: [before], autoAdvance: false, countInBars: 1 },
                replacement: { name: 'S', items: [{ ...before, name: 'New' }], autoAdvance: false, countInBars: 1 },
            },
        });
    });

    it('applies an estimatedDuration edit only to the target item', () => {
        const x = item('x');
        const y = item('y');
        setlistStore.set({
            name: 'S',
            items: [x, y],
            currentIndex: 0,
            autoAdvance: false,
            countInBars: 1,
        });

        updateSetlistItem('x', { estimatedDuration: 241 });

        const action = executeUserAppAction.mock.calls[0]?.[0];
        if (action?.type !== 'setSetlist') {
            throw new TypeError('expected setSetlist action');
        }
        expect(action.payload.replacement.items[0]?.estimatedDuration).toBe(241);
        expect(action.payload.replacement.items[1]?.estimatedDuration).toBe(1);
    });

    it.each([
        undefined,
        -1,
        1.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        MAX_SETLIST_ITEM_DURATION_SECONDS + 1,
    ])('rejects invalid estimatedDuration (%s) without dispatching', (invalidDuration) => {
        setlistStore.set({
            name: 'S',
            items: [item('x')],
            currentIndex: 0,
            autoAdvance: false,
            countInBars: 1,
        });

        updateSetlistItem('x', { estimatedDuration: invalidDuration });

        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('applies mixed changed and unchanged fields', () => {
        const x = item('x');
        setlistStore.set({
            name: 'S',
            items: [x],
            currentIndex: 0,
            autoAdvance: false,
            countInBars: 1,
        });

        updateSetlistItem('x', { name: 'New', estimatedDuration: 1 });

        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
        const action = executeUserAppAction.mock.calls[0]?.[0];
        if (action?.type !== 'setSetlist') {
            throw new TypeError('expected setSetlist action');
        }
        expect(action.payload.replacement.items[0]?.name).toBe('New');
        expect(action.payload.replacement.items[0]?.estimatedDuration).toBe(1);
    });

    it('skips no-op updates without dispatching', () => {
        setlistStore.set({
            name: 'S',
            items: [item('x')],
            currentIndex: 0,
            autoAdvance: false,
            countInBars: 1,
        });

        updateSetlistItem('x', { estimatedDuration: 1 });

        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('does nothing when store is null or item id is missing', () => {
        updateSetlistItem('missing', { name: 'New' });
        expect(executeUserAppAction).not.toHaveBeenCalled();

        setlistStore.set(null as unknown as SetlistState);
        updateSetlistItem('x', { name: 'New' });
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });
});
