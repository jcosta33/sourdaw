import { createSeededRandom } from '../SeededRandom/SeededRandom';

import { hashSeed } from './hashSeed';
import {
    CHORD_START_TOLERANCE_BEATS,
    readTrackMidiFxParameter,
    TRACK_MIDI_FX_PARAMETERS,
    type TrackMidiFxDevice,
    type TrackMidiFxNote,
    type TrackMidiFxPass,
} from './trackMidiFxDevice';

const ARP_MODE_DOWN = 1;
const ARP_MODE_UP_DOWN = 2;
const ARP_MODE_RANDOM = 3;

/** Notes that start on one beat are one chord; the chord is held until its longest note ends. */
function groupChords<TNote extends TrackMidiFxNote>(notes: readonly TNote[]): TNote[][] {
    const ordered = [...notes].sort((left, right) => left.startBeat - right.startBeat || left.pitch - right.pitch);
    const chords: TNote[][] = [];
    let chordStartBeat = Number.NEGATIVE_INFINITY;
    for (const note of ordered) {
        const chord = chords.at(-1);
        if (chord && note.startBeat - chordStartBeat <= CHORD_START_TOLERANCE_BEATS) {
            chord.push(note);
            continue;
        }
        chordStartBeat = note.startBeat;
        chords.push([note]);
    }
    return chords;
}

/** The index into the ascending pitches that step `stepIndex` plays, for the ordered modes. */
function orderedPitchIndex(mode: number, pitchCount: number, stepIndex: number): number {
    if (mode === ARP_MODE_DOWN) {
        return pitchCount - 1 - (stepIndex % pitchCount);
    }
    if (mode === ARP_MODE_UP_DOWN && pitchCount > 1) {
        const cycle = 2 * pitchCount - 2;
        const position = stepIndex % cycle;
        return position < pitchCount ? position : cycle - position;
    }
    return stepIndex % pitchCount;
}

function pickPitchIndex(mode: number, pitchCount: number, stepIndex: number, draw: () => number): number {
    if (mode === ARP_MODE_RANDOM) {
        return Math.floor(draw() * pitchCount);
    }
    return orderedPitchIndex(mode, pitchCount, stepIndex);
}

function arpeggiateChord<TNote extends TrackMidiFxNote>(
    chord: readonly TNote[],
    stepBeats: number,
    mode: number,
    pass: TrackMidiFxPass
): TNote[] {
    const [first] = chord;
    if (!first) {
        return [];
    }
    const startBeat = first.startBeat;
    const endBeat = Math.max(...chord.map((note) => note.startBeat + note.duration));
    if (endBeat - startBeat <= CHORD_START_TOLERANCE_BEATS) {
        return [...chord];
    }
    const byPitch = new Map<number, TNote>();
    for (const note of chord) {
        if (!byPitch.has(note.pitch)) {
            byPitch.set(note.pitch, note);
        }
    }
    const pitched = [...byPitch.values()];
    const stepCount = Math.ceil((endBeat - startBeat) / stepBeats - CHORD_START_TOLERANCE_BEATS);
    const draw = createSeededRandom(
        hashSeed(`${pass.projectProbabilitySeed}:${pass.clipId}:${pass.absoluteOccurrenceIndex}:${first.id}`)
    );
    const steps: TNote[] = [];
    for (let stepIndex = 0; stepIndex < stepCount; stepIndex++) {
        const pitchIndex = pickPitchIndex(mode, pitched.length, stepIndex, draw);
        const picked = pitched.at(pitchIndex);
        if (!picked) {
            continue;
        }
        const stepStartBeat = startBeat + stepIndex * stepBeats;
        steps.push({
            ...picked,
            // The recorded curves belong to the struck note, not to a step that repeats its pitch.
            expression: undefined,
            id: `${first.id}:arp:${stepIndex}`,
            startBeat: stepStartBeat,
            duration: Math.min(stepBeats, endBeat - stepStartBeat),
        });
    }
    return steps;
}

/**
 * The Arpeggiator MIDI effect: each chord (notes starting on one beat) is replaced by one note every `rate`
 * beats from the chord's start until the chord's longest note ends, the last step cut at that end. `mode`
 * orders the chord's distinct pitches: 0 up, 1 down, 2 up-down (the turning pitches are not repeated), 3
 * random, drawn from a generator seeded by the project probability seed, clip, pass and chord so every route
 * picks the same pitches. Steps carry the velocity of the pitch they play and each is a note of its own.
 *
 * Convention: a free-running arpeggiator as in Ableton Live and Logic (rate as a note length, steps held to
 * the rate, chord notes played in pitch order). The pattern restarts on each chord. Times stay in beats, so
 * a tempo change moves the steps with the music.
 */
export function arpeggiateTrackNotes<TNote extends TrackMidiFxNote>(
    device: TrackMidiFxDevice,
    notes: readonly TNote[],
    pass: TrackMidiFxPass
): TNote[] {
    const stepBeats = readTrackMidiFxParameter(device, 'rate', TRACK_MIDI_FX_PARAMETERS.arp.rate);
    const mode = Math.round(readTrackMidiFxParameter(device, 'mode', TRACK_MIDI_FX_PARAMETERS.arp.mode));
    return groupChords(notes).flatMap((chord) => arpeggiateChord(chord, stepBeats, mode, pass));
}
