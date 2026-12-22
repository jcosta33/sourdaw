import { clampMidiData7 } from '#/utils/midiData';

import { midiStore } from '../../stores/midiStore';

/** `undefined` removes the stored value, so the note's slide is neutral again. */
export function setNoteSlide(clipId: string, noteId: string, slide: number | undefined): void {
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
                if (slide === undefined) {
                    const { slide: _removed, ...rest } = node;
                    return rest;
                }
                return { ...node, slide: clampMidiData7(slide) };
            }),
        },
    });
}
