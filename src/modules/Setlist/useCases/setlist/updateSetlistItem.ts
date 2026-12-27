import { pushUndoEntry } from '#/modules/Command/useCases';

import { setlistStore, type SetlistItem, type SetlistState } from '../../stores/setlistStore';

import { isValidSetlistDuration } from './isValidSetlistDuration';

export function updateSetlistItem(id: string, updates: Partial<Omit<SetlistItem, 'id'>>): void {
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

    const updated: SetlistItem = { ...existing, ...updates };
    const next: SetlistState = {
        ...state,
        items: state.items.map((entry) => (entry.id === id ? updated : entry)),
    };
    setlistStore.set(next);

    pushUndoEntry(
        `Update setlist item: ${existing.name}`,
        () => {
            const current = setlistStore.value;
            if (!current) {
                return;
            }
            setlistStore.set({
                ...current,
                items: current.items.map((entry) => (entry.id === id ? existing : entry)),
            });
        },
        () => {
            const current = setlistStore.value;
            if (!current) {
                return;
            }
            setlistStore.set({
                ...current,
                items: current.items.map((entry) => (entry.id === id ? updated : entry)),
            });
        }
    );
}
