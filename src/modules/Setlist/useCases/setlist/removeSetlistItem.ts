import { inject } from '#/infra/di/inject';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { setlistStore } from '../../stores/setlistStore';

import { snapshotSetlistDocument } from './snapshotSetlistDocument';

export const removeSetlistItem = inject({ executeUserAppAction })(
    ({ executeUserAppAction }) =>
        function removeSetlistItem(id: string): void {
            const state = setlistStore.value;
            if (!state) {
                return;
            }

            const removed = state.items.find((i) => i.id === id);
            if (!removed) {
                return;
            }

            const expected = snapshotSetlistDocument(state);
            const replacement = {
                ...expected,
                items: expected.items.filter((i) => i.id !== id),
            };
            void executeUserAppAction({
                type: 'setSetlist',
                payload: { label: `Remove setlist item: ${removed.name}`, expected, replacement },
            });
        }
);
