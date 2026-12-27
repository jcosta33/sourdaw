import { clampPitchBend } from '#/utils/midiData';

import { midiStore } from '../../stores/midiStore';

/** `undefined` removes the stored value, so the note follows the clip's pitch bend again. */
export function setNotePitchBend(clipId: string, noteId: string, pitchBend: number | undefined): void {
    const state = midiStore.value;
    if (!state) {
        return;
    }

    const existing = state.notesByClipId[clipId];
    if (!existing) {
        return;
    }

    midiStore.set({
        ...state,
        notesByClipId: {
            ...state.notesByClipId,
            [clipId]: existing.map((node) => {
                if (node.id !== noteId) {
                    return node;
                }
                if (pitchBend === undefined) {
                    const { pitchBend: _removed, ...rest } = node;
                    return rest;
                }
                return { ...node, pitchBend: clampPitchBend(pitchBend) };
            }),
        },
    });
}
