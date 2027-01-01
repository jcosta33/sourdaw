import { trackStore } from '#/modules/Arrangement/stores';

import { type MidiClipNoteSnapshot } from '../../events/midiClipDataSnapshots';
import { type MidiNote } from '../../models/MidiNote';
import { midiStore } from '../../stores/midiStore';
import { copyMidiArticulationsToNotes } from '../../transformers/copyMidiArticulationsToNotes';
import { midiNotesEqual } from '../../transformers/midiNotesEqual';

type GetCopyMidiArticulationsStatusInput = {
    trackId: string;
    sourceClipId: string;
    targetClipId: string;
    notePairs: readonly { sourceNoteId: string; targetNoteId: string }[];
    expectedSourceNotes: readonly MidiClipNoteSnapshot[];
    expectedTargetNotes: readonly MidiClipNoteSnapshot[];
    expectedTrackFrozen: boolean;
    expectedSourceClipLocked: boolean;
    expectedTargetClipLocked: boolean;
};

function readClipNotes(
    clipId: string,
    notesByClipId: Readonly<Record<string, readonly MidiNote[]>> | undefined,
    projectedNotesByClipId?: Readonly<Record<string, readonly MidiNote[]>>
): readonly MidiNote[] | undefined {
    const source = projectedNotesByClipId ?? notesByClipId;
    return source?.[clipId];
}

function articulationTargetsMatch(input: GetCopyMidiArticulationsStatusInput): boolean {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === input.trackId);
    const sourceClip = track?.clips.find((clip) => clip.id === input.sourceClipId);
    const targetClip = track?.clips.find((clip) => clip.id === input.targetClipId);
    if (!track || !sourceClip || !targetClip || sourceClip.type !== 'midi' || targetClip.type !== 'midi') {
        return false;
    }
    return (
        (track.frozen === true) === input.expectedTrackFrozen &&
        (sourceClip.locked === true) === input.expectedSourceClipLocked &&
        (targetClip.locked === true) === input.expectedTargetClipLocked
    );
}

export function getCopyMidiArticulationsStatus(
    input: GetCopyMidiArticulationsStatusInput,
    projectedNotesByClipId?: Readonly<Record<string, readonly MidiNote[]>>
): 'written' | 'no-write' | 'conflict' {
    const state = midiStore.value;
    if (!state || !articulationTargetsMatch(input)) {
        return 'conflict';
    }
    const sourceNotes = readClipNotes(input.sourceClipId, state.notesByClipId, projectedNotesByClipId);
    const targetNotes = readClipNotes(input.targetClipId, state.notesByClipId, projectedNotesByClipId);
    if (
        !sourceNotes ||
        !targetNotes ||
        !midiNotesEqual(sourceNotes, input.expectedSourceNotes) ||
        !midiNotesEqual(targetNotes, input.expectedTargetNotes)
    ) {
        return 'conflict';
    }
    const nextTargetNotes = copyMidiArticulationsToNotes({
        sourceNotes,
        targetNotes,
        notePairs: input.notePairs,
    });
    if (!nextTargetNotes) {
        return 'conflict';
    }
    return midiNotesEqual(targetNotes, nextTargetNotes) ? 'no-write' : 'written';
}
