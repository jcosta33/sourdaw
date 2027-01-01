import { clampMidiData7 } from '#/utils/midiData';

import { midiStore } from '../../stores/midiStore';

/** `undefined` removes the stored value. */
export function setNotePressure(clipId: string, noteId: string, pressure: number | undefined): void {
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
                if (pressure === undefined) {
                    const { pressure: _removed, ...rest } = node;
                    return rest;
                }
                return { ...node, pressure: clampMidiData7(pressure) };
            }),
        },
    });
}
