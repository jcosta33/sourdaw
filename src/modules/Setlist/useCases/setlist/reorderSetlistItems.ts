import { inject } from '#/infra/di/inject';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { setlistStore } from '../../stores/setlistStore';

import { snapshotSetlistDocument } from './snapshotSetlistDocument';

export const reorderSetlistItems = inject({ executeUserAppAction })(
    ({ executeUserAppAction }) =>
        function reorderSetlistItems(fromIndex: number, toIndex: number): void {
            const state = setlistStore.value;
            if (
                !state ||
                fromIndex === toIndex ||
                fromIndex < 0 ||
                fromIndex >= state.items.length ||
                toIndex < 0 ||
                toIndex >= state.items.length
            ) {
                return;
            }

            const expected = snapshotSetlistDocument(state);
            const items = [...expected.items];
            const [moved] = items.splice(fromIndex, 1);
            if (!moved) {
                return;
            }
            items.splice(toIndex, 0, moved);

            const replacement = { ...expected, items };
            void executeUserAppAction({
                type: 'setSetlist',
                payload: { label: 'Reorder setlist', expected, replacement },
            });
        }
);
