import { updateNotesForClip } from './updateNotesForClip';

/** `undefined` removes the stored value. */
export function setNoteProbability(clipId: string, noteId: string, probability: number | undefined): void {
    updateNotesForClip(clipId, (notes) =>
        notes.map((node) => {
            if (node.id !== noteId) {
                return node;
            }
            if (probability === undefined) {
                const { probability: _removed, ...rest } = node;
                return rest;
            }
            return { ...node, probability: Math.max(0, Math.min(100, probability)) };
        })
    );
}
