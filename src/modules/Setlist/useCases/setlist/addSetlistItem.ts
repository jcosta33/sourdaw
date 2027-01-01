import { inject } from '#/infra/di/inject';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { getNextSetlistItemId, SETLIST_ITEM_COLORS } from '../../repositories/setlistItemIdCounter';
import { setlistStore, type SetlistItem } from '../../stores/setlistStore';

import { snapshotSetlistDocument } from './snapshotSetlistDocument';

export const addSetlistItem = inject({ executeUserAppAction })(
    ({ executeUserAppAction }) =>
        function addSetlistItem(name: string, estimatedDuration: number = 180): void {
            const state = setlistStore.value;
            if (!state) {
                return;
            }

            const item: SetlistItem = {
                id: getNextSetlistItemId(),
                name,
                projectPath: null,
                bpm: null,
                timeSignature: null,
                estimatedDuration,
                notes: '',
                programChange: null,
                color: SETLIST_ITEM_COLORS[state.items.length % SETLIST_ITEM_COLORS.length] ?? 'oklch(0.42 0.08 200)',
                autoStop: true,
                gapSeconds: 2,
                markers: [],
            };

            const expected = snapshotSetlistDocument(state);
            const replacement = { ...expected, items: [...expected.items, item] };
            void executeUserAppAction({
                type: 'setSetlist',
                payload: { label: `Add setlist item: ${name}`, expected, replacement },
            });
        }
);
