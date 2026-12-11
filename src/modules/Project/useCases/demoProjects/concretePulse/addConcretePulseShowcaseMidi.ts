import { createMidiClip } from '../demoUtils/createMidiClip';
import { note } from '../demoUtils/note';

import { BEATS_PER_BAR, FINAL_TWO_BARS_START, PITCH, SECTION, TOTAL_BEATS } from './concretePulseConstants';

import type { Track } from '#/modules/Arrangement/stores';
import type { MidiStoreState } from '#/modules/MIDI/stores';
import type { MidiNote } from '../../../models/DemoProjectTypes';
import type { ConcretePulseShowcaseTracks } from './createConcretePulseShowcase';

type NotesByClipId = MidiStoreState['notesByClipId'];
type CcByClipId = MidiStoreState['ccByClipId'];
type PitchBendByClipId = MidiStoreState['pitchBendByClipId'];
type MidiCC = CcByClipId[string][number];
type MidiPitchBend = PitchBendByClipId[string][number];

type ShowcaseMidi = {
    notesByClipId: NotesByClipId;
    ccByClipId: CcByClipId;
    pitchBendByClipId: PitchBendByClipId;
};

type PadHit = {
    offset: number;
    duration: number;
    velocity: number;
};

const CRASH_BEATS: ReadonlySet<number> = new Set([
    SECTION.groove,
    SECTION.lift,
    SECTION.ignition,
    SECTION.final,
    SECTION.redline,
    SECTION.outro,
]);

function checkedIndex<TValue>(values: readonly TValue[], index: number): TValue {
    const value = values[index];
    if (value === undefined) {
        throw new Error(`Missing Concrete Pulse showcase entry at index ${index}`);
    }
    return value;
}

type PadContext = {
    padIndex: number;
    barIndex: number;
    barStart: number;
    mainGroove: boolean;
    fullGroove: boolean;
    lateGroove: boolean;
};

function hitsAt(offsets: readonly number[], duration: number, velocity: number): PadHit[] {
    return offsets.map((offset) => ({ offset, duration, velocity }));
}

function repeatingHits(count: number, step: number, duration: number, velocityAt: (index: number) => number): PadHit[] {
    return Array.from({ length: count }, (_, index) => ({
        offset: index * step,
        duration,
        velocity: velocityAt(index),
    }));
}

function backbeatHits(duration: number, firstVelocity: number, secondVelocity: number): PadHit[] {
    return [
        { offset: 1, duration, velocity: firstVelocity },
        { offset: 3, duration, velocity: secondVelocity },
    ];
}

function transitionTomHits({ padIndex, barIndex, barStart }: PadContext): PadHit[] {
    if (barStart < 64 || barIndex % 8 !== 7) {
        return [];
    }
    const firstOffset = 3 + (padIndex - 6) * 0.25;
    return [
        { offset: firstOffset, duration: 0.16, velocity: 70 + padIndex * 2 },
        { offset: Math.min(3.75, firstOffset + 0.5), duration: 0.14, velocity: 62 + padIndex * 2 },
    ];
}

function closedHatHits({ mainGroove, barStart }: PadContext): PadHit[] {
    if (!mainGroove && barStart < SECTION.ignition) {
        return [];
    }
    return repeatingHits(8, 0.5, 0.06, (index) => (index % 2 === 0 ? 52 : 70));
}

function rimHits({ lateGroove }: PadContext): PadHit[] {
    if (!lateGroove) {
        return [];
    }
    return [
        { offset: 0.75, duration: 0.07, velocity: 56 },
        { offset: 2.75, duration: 0.07, velocity: 64 },
    ];
}

function claveHits({ lateGroove, barIndex }: PadContext): PadHit[] {
    if (!lateGroove || barIndex % 2 !== 0) {
        return [];
    }
    return [
        { offset: 0.75, duration: 0.1, velocity: 58 },
        { offset: 2.5, duration: 0.1, velocity: 64 },
    ];
}

function firstPercussionHits({ barStart, barIndex }: PadContext): PadHit[] {
    if (barStart < SECTION.lift || barIndex % 2 !== 0) {
        return [];
    }
    return [
        { offset: 0.5, duration: 0.08, velocity: 48 },
        { offset: 2.75, duration: 0.08, velocity: 58 },
    ];
}

function secondPercussionHits({ barStart, barIndex }: PadContext): PadHit[] {
    if (barStart < SECTION.breakdown || barIndex % 2 !== 1) {
        return [];
    }
    return [
        { offset: 1.75, duration: 0.12, velocity: 46 },
        { offset: 3.75, duration: 0.12, velocity: 54 },
    ];
}

const PAD_PATTERNS: readonly ((context: PadContext) => PadHit[])[] = [
    ({ fullGroove }) => (fullGroove ? hitsAt([0, 1, 2, 3], 0.18, 94) : []),
    ({ mainGroove }) => (mainGroove ? backbeatHits(0.14, 88, 94) : []),
    closedHatHits,
    ({ mainGroove }) => (mainGroove ? hitsAt([0.5, 1.5, 2.5, 3.5], 0.2, 72) : []),
    ({ barStart }) => (barStart >= SECTION.lift && barStart < FINAL_TWO_BARS_START ? backbeatHits(0.16, 72, 80) : []),
    rimHits,
    transitionTomHits,
    transitionTomHits,
    transitionTomHits,
    ({ barStart }) => (CRASH_BEATS.has(barStart) ? [{ offset: 0, duration: 1.5, velocity: 86 }] : []),
    ({ fullGroove }) => (fullGroove ? repeatingHits(8, 0.5, 0.12, (index) => (index % 2 === 0 ? 44 : 58)) : []),
    ({ barStart }) =>
        barStart >= SECTION.lift && barStart < SECTION.outro ? hitsAt([0.25, 1.25, 2.25, 3.25], 0.12, 54) : [],
    claveHits,
    ({ lateGroove }) => (lateGroove ? repeatingHits(16, 0.25, 0.05, (index) => 36 + (index % 4) * 5) : []),
    firstPercussionHits,
    secondPercussionHits,
];

function padHits(padIndex: number, barIndex: number): PadHit[] {
    const barStart = barIndex * BEATS_PER_BAR;
    const context: PadContext = {
        padIndex,
        barIndex,
        barStart,
        mainGroove:
            (barStart >= SECTION.groove && barStart < SECTION.breakdown) ||
            (barStart >= SECTION.final && barStart < FINAL_TWO_BARS_START),
        fullGroove: barStart >= SECTION.final && barStart < FINAL_TWO_BARS_START,
        lateGroove: barStart >= 64 && barStart < TOTAL_BEATS,
    };
    return PAD_PATTERNS[padIndex]?.(context) ?? [];
}

function addToasterMidi(tracks: ConcretePulseShowcaseTracks, notesByClipId: NotesByClipId): void {
    for (const [padIndex, pad] of tracks.toasterPads.entries()) {
        const notes: MidiNote[] = [];
        for (let barIndex = 0; barIndex < TOTAL_BEATS / BEATS_PER_BAR; barIndex += 1) {
            for (const hit of padHits(padIndex, barIndex)) {
                notes.push(note(36 + padIndex, barIndex * BEATS_PER_BAR + hit.offset, hit.duration, hit.velocity));
            }
        }
        const clip = createMidiClip(pad.id, `${pad.name} Performance`, 0, TOTAL_BEATS, pad.color);
        pad.clips = [clip];
        notesByClipId[clip.id] = notes;
    }
}

function addPerformanceClip(track: Track, name: string, notes: MidiNote[], notesByClipId: NotesByClipId): string {
    const clip = createMidiClip(track.id, name, 0, TOTAL_BEATS, track.color);
    track.clips = [clip];
    notesByClipId[clip.id] = notes;
    return clip.id;
}

function subHarmonicsNotes(): MidiNote[] {
    const roots = [PITCH.F1, PITCH.F1, PITCH.Db2 - 12, PITCH.F1] as const;
    const notes: MidiNote[] = [];
    for (let beat = 64; beat < FINAL_TWO_BARS_START; beat += 4) {
        if (beat >= SECTION.breakdown && beat < SECTION.ignition) {
            continue;
        }
        notes.push(note(checkedIndex(roots, Math.floor(beat / 16) % roots.length), beat, 3.4, 82));
    }
    return notes;
}

function glassBellsNotes(): MidiNote[] {
    const pitches = [PITCH.F5, PITCH.C5, PITCH.Eb5, PITCH.Ab4, PITCH.Db5, PITCH.C5] as const;
    const notes: MidiNote[] = [];
    for (let beat = 0, index = 0; beat < TOTAL_BEATS; beat += 16, index += 1) {
        const pitch = checkedIndex(pitches, index % pitches.length);
        notes.push(note(pitch, beat + 3, 3.5, 46 + (index % 4) * 5));
        if (index % 4 === 3) {
            notes.push(note(pitch - 12, beat + 11, 2.5, 38));
        }
    }
    return notes;
}

function sitarNotes(): MidiNote[] {
    const phrase = [PITCH.F4, PITCH.Ab4, PITCH.C5, PITCH.Db5, PITCH.C5, PITCH.Ab4, PITCH.Eb4, PITCH.C4] as const;
    const phraseStarts = [128, 144, 240, 256, 320, 336, 384, 400] as const;
    return phraseStarts.flatMap((phraseStart, phraseIndex) =>
        phrase.map((pitch, noteIndex) => {
            // Omit the centered scalar so the channel lane owns the onset bend.
            const { pitchBend: _centeredBend, ...noteWithoutBend } = note(
                pitch,
                phraseStart + noteIndex * 0.5,
                0.42,
                58 + ((noteIndex + phraseIndex) % 5) * 6
            );
            return { ...noteWithoutBend, pressure: 26 + noteIndex * 9 };
        })
    );
}

function organNotes(): MidiNote[] {
    const chords = [
        [PITCH.F3, PITCH.Ab3, PITCH.C4, PITCH.Eb4],
        [PITCH.Db3, PITCH.F3, PITCH.Ab3, PITCH.C4],
        [PITCH.Ab2, PITCH.C3, PITCH.Eb3, PITCH.Ab3],
        [PITCH.Eb3, PITCH.G3, PITCH.Bb3, PITCH.Eb4],
    ] as const;
    const notes: MidiNote[] = [];
    for (let beat = 64, index = 0; beat < 432; beat += 16, index += 1) {
        for (const [pitchIndex, pitch] of checkedIndex(chords, index % chords.length).entries()) {
            notes.push(note(pitch, beat + pitchIndex * 0.04, 11.5, 48 - pitchIndex * 3));
        }
    }
    return notes;
}

function stringsNotes(): MidiNote[] {
    const chords = [
        [PITCH.F3, PITCH.C4, PITCH.Eb4],
        [PITCH.Db3, PITCH.Ab3, PITCH.C4],
        [PITCH.Ab2, PITCH.Eb3, PITCH.C4],
        [PITCH.Eb3, PITCH.Bb3, PITCH.G3],
    ] as const;
    const notes: MidiNote[] = [];
    for (let beat: number = SECTION.groove, index = 0; beat < 432; beat += 16, index += 1) {
        for (const [pitchIndex, pitch] of checkedIndex(chords, index % chords.length).entries()) {
            notes.push({
                ...note(pitch, beat + pitchIndex * 0.12, 11.5, 48 + pitchIndex * 4),
                pressure: 41 + pitchIndex * 15,
            });
        }
    }
    return notes;
}

function grandBouleNotes(): MidiNote[] {
    const pitches = [PITCH.F4, PITCH.C5, PITCH.Eb4, PITCH.Ab4, PITCH.Db5, PITCH.C4] as const;
    const notes: MidiNote[] = [];
    for (let beat = 96, index = 0; beat < FINAL_TWO_BARS_START; beat += 2, index += 1) {
        if (beat >= SECTION.breakdown && beat < SECTION.ignition && index % 4 !== 0) {
            continue;
        }
        notes.push(note(checkedIndex(pitches, index % pitches.length), beat + 0.75, 0.18, 42 + (index % 5) * 4));
    }
    return notes;
}

function cc(controller: number, value: number, beat: number): MidiCC {
    return { id: `cc-${crypto.randomUUID()}`, controller, value, beat, channel: 0 };
}

function pitchBend(value: number, beat: number): MidiPitchBend {
    return { id: `bend-${crypto.randomUUID()}`, value, beat, channel: 0 };
}

export function addConcretePulseShowcaseMidi(tracks: ConcretePulseShowcaseTracks): ShowcaseMidi {
    const notesByClipId: NotesByClipId = {};
    addToasterMidi(tracks, notesByClipId);
    addPerformanceClip(tracks.subHarmonics, 'Reese Harmonic Cycle', subHarmonicsNotes(), notesByClipId);
    addPerformanceClip(tracks.glassBells, 'Glass Bell Constellation', glassBellsNotes(), notesByClipId);
    const sitarClipId = addPerformanceClip(tracks.naanSitar, 'Sitar Calls', sitarNotes(), notesByClipId);
    addPerformanceClip(tracks.pullmanOrgan, 'Pullman Chord Journey', organNotes(), notesByClipId);
    const stringsClipId = addPerformanceClip(tracks.levainStrings, 'Levain String Arc', stringsNotes(), notesByClipId);
    addPerformanceClip(tracks.grandBoulePiano, 'Grand Boule Echoes', grandBouleNotes(), notesByClipId);

    return {
        notesByClipId,
        ccByClipId: {
            [stringsClipId]: [
                cc(11, 28, 0),
                cc(1, 18, 64),
                cc(11, 64, 96),
                cc(1, 62, 128),
                cc(11, 96, 144),
                cc(1, 34, 176),
                cc(11, 52, 192),
                cc(1, 76, 272),
                cc(11, 88, 288),
                cc(1, 12, FINAL_TWO_BARS_START),
                cc(11, 24, 444),
            ],
        },
        pitchBendByClipId: {
            [sitarClipId]: [
                pitchBend(0, 0),
                pitchBend(1200, 128.5),
                pitchBend(0, 129.5),
                pitchBend(-900, 240.5),
                pitchBend(0, 241.5),
                pitchBend(1500, 384.5),
                pitchBend(0, 385.5),
                pitchBend(0, FINAL_TWO_BARS_START),
            ],
        },
    };
}
