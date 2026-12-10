import { setMidiStoreState } from '#/modules/MIDI/useCases';

import { createMidiClip } from '../demoUtils/createMidiClip';
import { note } from '../demoUtils/note';

import { BEATS_PER_BAR, DRUM, PITCH, SECTION, TOTAL_BEATS } from './concretePulseConstants';

import type { Track } from '#/modules/Arrangement/stores';
import type { MidiNote } from '../../../models/DemoProjectTypes';
import type { ConcretePulseTracks } from './createConcretePulseTracks';

type NotesByClipId = Record<string, MidiNote[]>;

type BarContext = {
    barIndex: number;
    relativeStart: number;
    absoluteStart: number;
};

type BarClipInput = {
    track: Track;
    name: string;
    startBeat: number;
    endBeat: number;
    notesByClipId: NotesByClipId;
    writeBar: (context: BarContext) => MidiNote[];
};

type GrooveClipsInput = Omit<BarClipInput, 'startBeat' | 'endBeat'> & {
    ranges: readonly (readonly [number, number])[];
};

type SustainedClipInput = {
    track: Track;
    name: string;
    startBeat: number;
    endBeat: number;
    notesByClipId: NotesByClipId;
    writeNotes: (clipLength: number) => MidiNote[];
};

type TrackMidiInput = {
    track: Track;
    notesByClipId: NotesByClipId;
};

type DrumMidiInput = {
    tracks: ConcretePulseTracks;
    notesByClipId: NotesByClipId;
};

function checkedIndex<TValue>(values: readonly TValue[], index: number): TValue {
    const value = values[index];
    if (value === undefined) {
        throw new Error(`Missing Concrete Pulse entry at index ${index}`);
    }
    return value;
}

function addBarClip(input: BarClipInput): void {
    const notes: MidiNote[] = [];
    let barIndex = 0;
    for (let absoluteStart = input.startBeat; absoluteStart < input.endBeat; absoluteStart += BEATS_PER_BAR) {
        notes.push(
            ...input.writeBar({
                barIndex,
                relativeStart: absoluteStart - input.startBeat,
                absoluteStart,
            })
        );
        barIndex += 1;
    }

    const clip = createMidiClip(input.track.id, input.name, input.startBeat, input.endBeat, input.track.color);
    input.track.clips = [...input.track.clips, clip];
    input.notesByClipId[clip.id] = notes;
}

function addSustainedClip(input: SustainedClipInput): void {
    const clip = createMidiClip(input.track.id, input.name, input.startBeat, input.endBeat, input.track.color);
    input.track.clips = [...input.track.clips, clip];
    input.notesByClipId[clip.id] = input.writeNotes(input.endBeat - input.startBeat);
}

function addGrooveClips(input: GrooveClipsInput): void {
    for (const [startBeat, endBeat] of input.ranges) {
        addBarClip({ ...input, startBeat, endBeat });
    }
}

function addKickMidi(input: TrackMidiInput): void {
    addGrooveClips({
        ...input,
        name: 'Four on the Floor',
        ranges: [
            [SECTION.intro, SECTION.breakdown],
            [SECTION.ignition, 312],
        ],
        writeBar: ({ relativeStart }) =>
            Array.from({ length: BEATS_PER_BAR }, (_, beat) =>
                note(DRUM.kick, relativeStart + beat, 0.22, beat === 0 ? 124 : 116)
            ),
    });
}

function addClapMidi(input: TrackMidiInput): void {
    addGrooveClips({
        ...input,
        name: 'Backbeat',
        ranges: [
            [SECTION.groove, SECTION.breakdown],
            [SECTION.final, 312],
        ],
        writeBar: ({ relativeStart }) => [
            note(DRUM.clap, relativeStart + 1, 0.18, 102),
            note(DRUM.clap, relativeStart + 3, 0.18, 108),
        ],
    });
}

function addClosedHatMidi(input: TrackMidiInput): void {
    addGrooveClips({
        ...input,
        name: 'Closed Motion',
        ranges: [
            [SECTION.intro, SECTION.breakdown],
            [SECTION.ignition, SECTION.end],
        ],
        writeBar: ({ relativeStart, barIndex }) => {
            const notes: MidiNote[] = [];
            for (let step = 0; step < 4; step += 0.5) {
                const offbeat = step % 1 !== 0;
                notes.push(note(DRUM.closedHat, relativeStart + step, 0.07, offbeat ? 72 : 48 + (barIndex % 3) * 4));
            }
            return notes;
        },
    });
}

function addOpenHatMidi(input: TrackMidiInput): void {
    addGrooveClips({
        ...input,
        name: 'Offbeat Air',
        ranges: [
            [SECTION.groove, SECTION.breakdown],
            [SECTION.final, 312],
        ],
        writeBar: ({ relativeStart }) => [
            note(DRUM.openHat, relativeStart + 0.5, 0.24, 82),
            note(DRUM.openHat, relativeStart + 1.5, 0.24, 76),
            note(DRUM.openHat, relativeStart + 2.5, 0.24, 84),
            note(DRUM.openHat, relativeStart + 3.5, 0.24, 78),
        ],
    });
}

function addRideMidi(input: TrackMidiInput): void {
    addGrooveClips({
        ...input,
        name: 'Ride Lift',
        ranges: [
            [SECTION.lift, SECTION.breakdown],
            [SECTION.final, SECTION.outro],
        ],
        writeBar: ({ relativeStart, barIndex }) => {
            const notes: MidiNote[] = [];
            for (let step = 0; step < 4; step += 0.5) {
                notes.push(note(DRUM.ride, relativeStart + step, 0.16, 46 + ((barIndex + step * 2) % 4) * 5));
            }
            return notes;
        },
    });
}

function addPercussionMidi(input: TrackMidiInput): void {
    addGrooveClips({
        ...input,
        name: 'Syncopated Machinery',
        ranges: [
            [64, SECTION.breakdown],
            [SECTION.final, 312],
        ],
        writeBar: ({ relativeStart, barIndex }) => {
            const notes = [
                note(DRUM.rim, relativeStart + 0.75, 0.08, 64),
                note(DRUM.shaker, relativeStart + 1.25, 0.06, 48),
                note(DRUM.rim, relativeStart + 2.75, 0.08, 70),
                note(DRUM.shaker, relativeStart + 3.25, 0.06, 52),
            ];
            if (barIndex % 4 === 3) {
                notes.push(note(DRUM.rim, relativeStart + 3.75, 0.08, 76));
            }
            return notes;
        },
    });
}

function addDrumMidi(input: DrumMidiInput): void {
    const { tracks, notesByClipId } = input;
    addKickMidi({ track: tracks.kick, notesByClipId });
    addClapMidi({ track: tracks.clap, notesByClipId });
    addClosedHatMidi({ track: tracks.closedHat, notesByClipId });
    addOpenHatMidi({ track: tracks.openHat, notesByClipId });
    addRideMidi({ track: tracks.ride, notesByClipId });
    addPercussionMidi({ track: tracks.percussion, notesByClipId });
}

function addBassMidi(input: TrackMidiInput): void {
    addGrooveClips({
        ...input,
        name: 'Rolling Offbeats',
        ranges: [
            [SECTION.groove, SECTION.breakdown],
            [SECTION.final, 312],
        ],
        writeBar: ({ relativeStart, barIndex }) => {
            const turnaround = barIndex % 4 === 3;
            return [
                note(PITCH.F2, relativeStart + 0.5, 0.3, 104),
                note(PITCH.F2, relativeStart + 0.75, 0.16, 72),
                note(PITCH.F2, relativeStart + 1.5, 0.3, 100),
                note(PITCH.Ab2, relativeStart + 1.75, 0.16, 74),
                note(PITCH.C3, relativeStart + 2.5, 0.3, 102),
                note(PITCH.F2, relativeStart + 2.75, 0.16, 70),
                note(turnaround ? PITCH.Db3 : PITCH.Eb3, relativeStart + 3.5, 0.3, 106),
                note(turnaround ? PITCH.Eb3 : PITCH.C3, relativeStart + 3.75, 0.16, 76),
            ];
        },
    });
}

function addSequenceMidi(input: TrackMidiInput): void {
    const sequencePattern = [
        PITCH.F4,
        PITCH.C4,
        PITCH.Eb4,
        PITCH.F4,
        PITCH.Ab4,
        PITCH.C5,
        PITCH.F4,
        PITCH.Eb4,
        PITCH.C4,
        PITCH.Ab4,
        PITCH.F4,
        PITCH.Db4,
        PITCH.Eb4,
        PITCH.C4,
        PITCH.Eb4,
        PITCH.Ab4,
    ] as const;
    addGrooveClips({
        ...input,
        name: 'Hypnotic Cells',
        ranges: [
            [SECTION.intro, SECTION.breakdown],
            [SECTION.final, SECTION.end],
        ],
        writeBar: ({ relativeStart, barIndex }) => {
            const notes: MidiNote[] = [];
            for (let step = 0; step < 16; step += 1) {
                if ((barIndex % 4 === 0 && step === 13) || (barIndex % 4 === 2 && step === 6)) {
                    continue;
                }
                const octaveLift = barIndex % 8 === 7 && step >= 12 ? 12 : 0;
                notes.push(
                    note(
                        checkedIndex(sequencePattern, step) + octaveLift,
                        relativeStart + step * 0.25,
                        step % 4 === 0 ? 0.22 : 0.16,
                        step % 4 === 0 ? 96 : 68 + ((barIndex + step) % 5) * 4
                    )
                );
            }
            return notes;
        },
    });
    addBarClip({
        ...input,
        name: 'Weightless Sequence',
        startBeat: SECTION.breakdown,
        endBeat: SECTION.final,
        writeBar: ({ relativeStart, barIndex }) => [
            note(checkedIndex(sequencePattern, (barIndex * 3) % sequencePattern.length), relativeStart + 0.5, 0.6, 56),
            note(
                checkedIndex(sequencePattern, (barIndex * 3 + 5) % sequencePattern.length),
                relativeStart + 2.75,
                0.45,
                62
            ),
        ],
    });
}

function addChordMidi(input: TrackMidiInput): void {
    const chordVoicings = [
        [PITCH.F3, PITCH.Ab3, PITCH.C4, PITCH.Eb4],
        [PITCH.Db3, PITCH.F3, PITCH.Ab3, PITCH.C4],
        [PITCH.Ab3, PITCH.C4, PITCH.Eb4, PITCH.Ab4],
        [PITCH.Eb3, PITCH.G3, PITCH.Bb3, PITCH.Eb4],
    ] as const;
    addGrooveClips({
        ...input,
        name: 'Dub Stabs',
        ranges: [
            [SECTION.groove, SECTION.breakdown],
            [SECTION.final, SECTION.end],
        ],
        writeBar: ({ relativeStart, absoluteStart }) => {
            const chord = checkedIndex(chordVoicings, Math.floor(absoluteStart / 16) % chordVoicings.length);
            return [1.5, 3.75].flatMap((step, hitIndex) =>
                chord.map((pitch, pitchIndex) =>
                    note(pitch, relativeStart + step, hitIndex === 0 ? 0.34 : 0.2, 72 - pitchIndex * 3)
                )
            );
        },
    });
    addBarClip({
        ...input,
        name: 'Breakdown Chords',
        startBeat: SECTION.breakdown,
        endBeat: SECTION.final,
        writeBar: ({ relativeStart, absoluteStart, barIndex }) => {
            if (barIndex % 2 !== 0) {
                return [];
            }
            return checkedIndex(chordVoicings, Math.floor(absoluteStart / 16) % chordVoicings.length).map(
                (pitch, pitchIndex) => note(pitch, relativeStart, 6.5, 54 - pitchIndex * 3)
            );
        },
    });
}

function addAtmosphereMidi(input: TrackMidiInput): void {
    addSustainedClip({
        ...input,
        name: 'Warehouse Tone',
        startBeat: SECTION.intro,
        endBeat: TOTAL_BEATS,
        writeNotes: () => {
            const roots = [PITCH.F2, PITCH.Db2, PITCH.F1, PITCH.F2] as const;
            const notes: MidiNote[] = [];
            for (let index = 0; index < 10; index += 1) {
                const root = checkedIndex(roots, index % roots.length);
                notes.push(note(root, index * 32, 32, 48));
                notes.push(note(root + 19, index * 32 + 4, 28, 34));
            }
            return notes;
        },
    });
}

function addMetalMidi(input: TrackMidiInput): void {
    addGrooveClips({
        ...input,
        name: 'Metal Answers',
        ranges: [
            [64, SECTION.breakdown],
            [SECTION.final, SECTION.end],
        ],
        writeBar: ({ relativeStart, barIndex }) => {
            const pitches = [PITCH.F5, PITCH.Eb5, PITCH.C5, PITCH.Db5] as const;
            return [
                note(checkedIndex(pitches, barIndex % pitches.length), relativeStart + 0.75, 0.18, 48),
                note(checkedIndex(pitches, (barIndex + 2) % pitches.length), relativeStart + 2.25, 0.14, 56),
                note(checkedIndex(pitches, (barIndex + 1) % pitches.length), relativeStart + 3.5, 0.2, 44),
            ];
        },
    });
    addBarClip({
        ...input,
        name: 'Breakdown Signals',
        startBeat: SECTION.breakdown,
        endBeat: SECTION.final,
        writeBar: ({ relativeStart, barIndex }) =>
            barIndex % 2 === 0 ? [note(barIndex % 4 === 0 ? PITCH.F5 : PITCH.Eb5, relativeStart + 2.5, 1.2, 48)] : [],
    });
}

export function addConcretePulseMidi(tracks: ConcretePulseTracks): void {
    const notesByClipId: NotesByClipId = {};
    addDrumMidi({ tracks, notesByClipId });
    addBassMidi({ track: tracks.bass, notesByClipId });
    addSequenceMidi({ track: tracks.sequence, notesByClipId });
    addChordMidi({ track: tracks.dubChords, notesByClipId });
    addAtmosphereMidi({ track: tracks.atmosphere, notesByClipId });
    addMetalMidi({ track: tracks.metal, notesByClipId });
    setMidiStoreState({ notesByClipId, ccByClipId: {}, pitchBendByClipId: {} });
}
