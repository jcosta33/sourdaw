import { getTrackStoreState } from '#/modules/Arrangement/useCases';
import { getNotesForClip } from '#/modules/MIDI/useCases';
import { valuesEqual } from '#/utils/structuralEquality';

type MidiNote = ReturnType<typeof getNotesForClip>[number];

type MidiSourceMatchOptions = { matchMidiOffset: boolean };

type MidiGenerationSourceGuard = {
    clip: {
        id: string;
        name: string;
        startBeat: number;
        endBeat: number;
        type: string;
        /** Material-coordinate origin of the visible window; placement math needs it. */
        midiOffsetBeats?: number;
    };
    trackId: string;
    notes: MidiNote[];
    isCurrent: (options?: MidiSourceMatchOptions) => boolean;
};

function matchesMidiOffset(
    currentClip: MidiGenerationSourceGuard['clip'],
    clipSnapshot: MidiGenerationSourceGuard['clip'],
    options?: MidiSourceMatchOptions
): boolean {
    if (!options?.matchMidiOffset) {
        return true;
    }

    return (currentClip.midiOffsetBeats ?? 0) === (clipSnapshot.midiOffsetBeats ?? 0);
}

function areMidiNotesEqual(alpha: MidiNote, beta: MidiNote): boolean {
    return (
        alpha.id === beta.id &&
        alpha.pitch === beta.pitch &&
        alpha.startBeat === beta.startBeat &&
        alpha.duration === beta.duration &&
        alpha.velocity === beta.velocity &&
        alpha.probability === beta.probability &&
        alpha.pressure === beta.pressure &&
        alpha.slide === beta.slide &&
        alpha.pitchBend === beta.pitchBend &&
        alpha.pitchBendRangeSemitones === beta.pitchBendRangeSemitones &&
        alpha.channel === beta.channel &&
        alpha.articulation === beta.articulation &&
        valuesEqual(alpha.expression, beta.expression)
    );
}

export function createMidiGenerationSourceGuard(clipId: string): MidiGenerationSourceGuard | null {
    const state = getTrackStoreState();
    const track = state?.tracks.find((candidate) => candidate.clips.some((clip) => clip.id === clipId));
    const clip = track?.clips.find((candidate) => candidate.id === clipId);
    if (!track || !clip || clip.type !== 'midi') {
        return null;
    }

    const clipSnapshot = {
        id: clip.id,
        name: clip.name,
        startBeat: clip.startBeat,
        endBeat: clip.endBeat,
        type: clip.type,
        midiOffsetBeats: clip.midiOffsetBeats,
    };
    const noteSnapshot = getNotesForClip(clipId).map((note) => ({ ...note }));

    return {
        clip: clipSnapshot,
        trackId: track.id,
        notes: noteSnapshot,
        isCurrent: (options) => {
            const currentState = getTrackStoreState();
            const currentTrack = currentState?.tracks.find((candidate) => candidate.id === track.id);
            const currentClip = currentTrack?.clips.find((candidate) => candidate.id === clipId);
            if (
                !currentClip ||
                currentClip.name !== clipSnapshot.name ||
                currentClip.startBeat !== clipSnapshot.startBeat ||
                currentClip.endBeat !== clipSnapshot.endBeat ||
                currentClip.type !== clipSnapshot.type
            ) {
                return false;
            }

            if (!matchesMidiOffset(currentClip, clipSnapshot, options)) {
                return false;
            }

            const currentNotes = getNotesForClip(clipId);
            if (currentNotes.length !== noteSnapshot.length) {
                return false;
            }

            return currentNotes.every((note, index) => areMidiNotesEqual(note, noteSnapshot[index]!));
        },
    };
}
