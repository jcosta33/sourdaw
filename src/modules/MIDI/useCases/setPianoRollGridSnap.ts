import { pianoRollGridStore } from '../stores/pianoRollGridStore';

export function setPianoRollGridSnap(gridSnap: number): void {
    pianoRollGridStore.set({ gridSnap });
}
