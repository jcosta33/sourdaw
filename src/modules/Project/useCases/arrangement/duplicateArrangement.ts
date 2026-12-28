import { clearUndoHistory } from '#/modules/Command/useCases';

import { arrangementStore } from '../../stores/arrangementStore';
import { type ArrangementSnapshot } from '../../stores/arrangementStore';
import { markDirty } from '../projectPersistence/saveProject/markDirty';

import { loadSnapshot } from './loadSnapshot';
import { syncCurrentArrangementToStore } from './syncCurrentArrangementToStore';

export function duplicateArrangement(id: string, newName?: string): void {
    const state = arrangementStore.value;
    if (!state) {
        return;
    }

    syncCurrentArrangementToStore(); // Ensure latest state is snapshotted
    const currentState = arrangementStore.value!;

    const sourceArrangement = currentState.arrangements.find((alpha) => alpha.id === id);
    if (!sourceArrangement) {
        return;
    }

    // Deep clone to avoid mutating shared object references
    const clone = JSON.parse(JSON.stringify(sourceArrangement)) as ArrangementSnapshot;
    clone.id = `arr-${crypto.randomUUID()}`;
    clone.name = newName || `${sourceArrangement.name} (Copy)`;

    arrangementStore.set({
        ...currentState,
        arrangements: [...currentState.arrangements, clone],
        activeArrangementId: clone.id,
    });

    loadSnapshot(clone);
    clearUndoHistory();
    markDirty();
}
