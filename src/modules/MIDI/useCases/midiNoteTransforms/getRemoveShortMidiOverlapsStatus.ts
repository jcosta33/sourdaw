import { trackStore } from '#/modules/Arrangement/stores';
import { transportStore } from '#/modules/Transport/stores';
import { type AppAction } from '#/utils/handlerContract';

import { type MidiNote } from '../../models/MidiNote';
import { midiStore } from '../../stores/midiStore';
import { midiNotesEqual } from '../../transformers/midiNotesEqual';

import { projectShortMidiOverlapRemoval } from './projectShortMidiOverlapRemoval';

type RemoveShortMidiOverlapsInput = Extract<AppAction, { type: 'removeShortMidiOverlaps' }>['payload'];

function overlapTargetMatches(input: RemoveShortMidiOverlapsInput): boolean {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === input.expectedTrackId);
    const clip = track?.clips.find((candidate) => candidate.id === input.clipId);
    if (!track || !clip || clip.type !== 'midi') {
        return false;
    }
    return (
        transportStore.value?.tempo === input.expectedTempo &&
        (track.frozen === true) === input.expectedTrackFrozen &&
        (clip.locked === true) === input.expectedClipLocked
    );
}

export function getRemoveShortMidiOverlapsStatus(
    input: RemoveShortMidiOverlapsInput,
    projectedNotesByClipId?: Readonly<Record<string, readonly MidiNote[]>>
): 'written' | 'no-write' | 'conflict' {
    const state = midiStore.value;
    if (!state || !overlapTargetMatches(input)) {
        return 'conflict';
    }
    const notesSource = projectedNotesByClipId ?? state.notesByClipId;
    const currentNotes = notesSource[input.clipId];
    if (!currentNotes || !midiNotesEqual(currentNotes, input.expectedNotes)) {
        return 'conflict';
    }
    const projected = projectShortMidiOverlapRemoval({
        notes: currentNotes,
        tempo: input.expectedTempo,
        maximumOverlapMs: input.maximumOverlapMs,
    });
    if (!projected) {
        return 'conflict';
    }
    return midiNotesEqual(currentNotes, projected.notes) ? 'no-write' : 'written';
}
