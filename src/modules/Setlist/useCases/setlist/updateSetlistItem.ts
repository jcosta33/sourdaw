import { inject } from '#/infra/di/inject';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { setlistStore, type SetlistItem } from '../../stores/setlistStore';

import { isValidSetlistDuration } from './isValidSetlistDuration';
import { snapshotSetlistDocument } from './snapshotSetlistDocument';

export const updateSetlistItem = inject({ executeUserAppAction })(
    ({ executeUserAppAction }) =>
        function updateSetlistItem(id: string, updates: Partial<Omit<SetlistItem, 'id'>>): void {
            const state = setlistStore.value;
            if (!state) {
                return;
            }

            const existing = state.items.find((entry) => entry.id === id);
            if (!existing) {
                return;
            }

            if (
                'estimatedDuration' in updates &&
                (updates.estimatedDuration === undefined || !isValidSetlistDuration(updates.estimatedDuration))
            ) {
                return;
            }

            const updateKeys = Object.keys(updates) as Array<keyof typeof updates>;
            if (updateKeys.every((key) => Object.is(existing[key], updates[key]))) {
                return;
            }

            const expected = snapshotSetlistDocument(state);
            const updated: SetlistItem = { ...existing, ...updates };
            const replacement = snapshotSetlistDocument({
                ...expected,
                items: expected.items.map((entry) => (entry.id === id ? updated : entry)),
            });
            void executeUserAppAction({
                type: 'setSetlist',
                payload: { label: `Update setlist item: ${existing.name}`, expected, replacement },
            });
        }
);
