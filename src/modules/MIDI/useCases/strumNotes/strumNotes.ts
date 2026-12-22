import { trackStore } from '#/modules/Arrangement/stores';

import { midiStore } from '../../stores/midiStore';
import { resolveClipSoundingEndBeat } from '../../transformers/resolveClipSoundingEndBeat';
import { strumMidiNotes } from '../../transformers/strumMidiNotes';

export type StrumDirection = 'up' | 'down';

/**
 * Strum each chord among the given notes, keeping every chord inside the material that sounds it.
 *
 * @param coveredWindows - Arrangement spans recorded takes sound instead of the clip's own notes.
 * @returns Map of noteId → original startBeat (for undo), or null when nothing would move.
 */
export function strumNotes(
    clipId: string,
    noteIds: string[],
    strumAmount = 0.04,
    direction: StrumDirection = 'up',
    coveredWindows: readonly { readonly startBeat: number; readonly endBeat: number }[] = []
): Map<string, number> | null {
    const state = midiStore.value;
    const existing = state?.notesByClipId[clipId];
    const clip = trackStore.value?.tracks.flatMap((track) => track.clips).find((candidate) => candidate.id === clipId);
    if (!state || !existing || !clip) {
        return null;
    }

    const idSet = new Set(noteIds);
    const targetNotes = existing.filter((node) => idSet.has(node.id));

    const clipEndBeat = resolveClipSoundingEndBeat(clip);
    const windowStartBeats = coveredWindows.map(
        (window) => window.startBeat - clip.startBeat + (clip.midiOffsetBeats ?? 0)
    );
    const delays = strumMidiNotes({
        notes: targetNotes,
        direction,
        amount: strumAmount,
        endBeatAt: (onsetBeat) => Math.min(clipEndBeat, ...windowStartBeats.filter((beat) => beat > onsetBeat)),
    });
    if (delays.every((delay) => delay === 0)) {
        return null;
    }

    const originals = new Map<string, number>();
    const startBeats = new Map<string, number>();
    for (const [index, note] of targetNotes.entries()) {
        originals.set(note.id, note.startBeat);
        startBeats.set(note.id, note.startBeat + (delays[index] ?? 0));
    }

    midiStore.set({
        ...state,
        notesByClipId: {
            ...state.notesByClipId,
            [clipId]: existing.map((node) => {
                const startBeat = startBeats.get(node.id);
                return startBeat === undefined ? node : { ...node, startBeat };
            }),
        },
    });

    return originals;
}
