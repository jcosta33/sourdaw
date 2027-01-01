import { setlistStore, type SetlistState } from '../../stores/setlistStore';

/**
 * Stepping through the set is not in undo history. Undo and redo of an add, remove or reorder therefore move the
 * current song only while it is still the one `from` left current.
 */
export function restoreSetlistItems(from: SetlistState, to: SetlistState): void {
    const current = setlistStore.value;
    if (!current) {
        return;
    }
    const currentId = current.items[current.currentIndex]?.id;
    let currentIndex = to.currentIndex;
    if (currentId !== from.items[from.currentIndex]?.id) {
        const keptIndex = to.items.findIndex((item) => item.id === currentId);
        if (keptIndex !== -1) {
            currentIndex = keptIndex;
        }
    }
    setlistStore.set({ ...current, items: to.items, currentIndex });
}
