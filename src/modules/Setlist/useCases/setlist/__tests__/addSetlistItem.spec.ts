import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Container } from '#/infra/di/Container';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { type executeUserAppAction as ExecuteUserAppAction } from '#/modules/Command/useCases';

import { SETLIST_ITEM_COLORS } from '../../../repositories/setlistItemIdCounter';
import { setlistStore, type SetlistItem, type SetlistState } from '../../../stores/setlistStore';
import { addSetlistItem } from '../addSetlistItem';

vi.mock('../../../repositories/setlistItemIdCounter', async (importOriginal) => {
    const mod = await importOriginal<typeof import('../../../repositories/setlistItemIdCounter')>();
    return {
        ...mod,
        getNextSetlistItemId: () => 'new-id',
    };
});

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

describe('addSetlistItem', () => {
    let executeUserAppAction: ReturnType<typeof vi.fn<typeof ExecuteUserAppAction>>;

    beforeEach(() => {
        Container.clear();
        executeUserAppAction = vi.fn<typeof ExecuteUserAppAction>(async () => undefined);
        injectDependencies(addSetlistItem, { executeUserAppAction });
        setlistStore.set({
            name: 'S',
            items: [],
            currentIndex: 0,
            autoAdvance: false,
            countInBars: 1,
        });
    });

    afterEach(() => {
        Container.clear();
    });

    it('dispatches setSetlist appending the item to the set', () => {
        addSetlistItem('Song', 60);

        const expectedItem: SetlistItem = {
            id: 'new-id',
            name: 'Song',
            projectPath: null,
            bpm: null,
            timeSignature: null,
            estimatedDuration: 60,
            notes: '',
            programChange: null,
            color: SETLIST_ITEM_COLORS[0]!,
            autoStop: true,
            gapSeconds: 2,
            markers: [],
        };
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setSetlist',
            payload: {
                label: 'Add setlist item: Song',
                expected: { name: 'S', items: [], autoAdvance: false, countInBars: 1 },
                replacement: { name: 'S', items: [expectedItem], autoAdvance: false, countInBars: 1 },
            },
        });
    });

    it('does nothing when the store has no value', () => {
        setlistStore.set(null as unknown as SetlistState);

        addSetlistItem('Song', 60);

        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('defaults estimatedDuration to 180 seconds when omitted', () => {
        addSetlistItem('Encore');

        const action = executeUserAppAction.mock.calls[0]?.[0];
        expect(action).toMatchObject({
            type: 'setSetlist',
            payload: {
                replacement: {
                    items: [expect.objectContaining({ estimatedDuration: 180 })],
                },
            },
        });
    });

    it('cycles item color through the palette by item count, wrapping after 6', () => {
        const sixItems: SetlistItem[] = Array.from({ length: 6 }, (_, index) => item(`item-${index}`));
        setlistStore.set({
            name: 'S',
            items: sixItems,
            currentIndex: 0,
            autoAdvance: false,
            countInBars: 1,
        });

        addSetlistItem('Wraps around', 1);

        const action = executeUserAppAction.mock.calls[0]?.[0];
        if (action?.type !== 'setSetlist') {
            throw new TypeError('expected setSetlist action');
        }
        expect(action.payload.replacement.items[6]?.color).toBe(SETLIST_ITEM_COLORS[0]);
    });
});
