import { setMidiStoreState } from '#/modules/MIDI/useCases';

import { createMidiClip } from '../demoUtils/createMidiClip';
import { note } from '../demoUtils/note';

import { BEATS_PER_BAR, PITCH, SECTION, TOTAL_BEATS } from './concretePulseConstants';

import type { Track } from '#/modules/Arrangement/stores';
import type { MidiNote } from '../../../models/DemoProjectTypes';
import type { ConcretePulseShowcaseTracks } from './createConcretePulseShowcase';

type MidiState = Parameters<typeof setMidiStoreState>[0];
type NotesByClipId = MidiState['notesByClipId'];
type CcByClipId = MidiState['ccByClipId'];
type PitchBendByClipId = MidiState['pitchBendByClipId'];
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

const CRASH_BEATS = new Set([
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

function padHits(padIndex: number, barIndex: number): PadHit[] {
    const barStart = barIndex * BEATS_PER_BAR;
    const mainGroove =
        (barStart >= 32 && barStart < SECTION.breakdown) || (barStart >= SECTION.final && barStart < 440);
    const fullGroove = barStart >= SECTION.final && barStart < 440;
    const lateGroove = barStart >= 64 && barStart < TOTAL_BEATS;
    switch (padIndex) {
        case 0:
            return fullGroove ? [0, 1, 2, 3].map((offset) => ({ offset, duration: 0.18, velocity: 94 })) : [];
        case 1:
            return mainGroove
                ? [
                      { offset: 1, duration: 0.14, velocity: 88 },
                      { offset: 3, duration: 0.14, velocity: 94 },
                  ]
                : [];
        case 2:
            return mainGroove || barStart >= SECTION.ignition
                ? Array.from({ length: 8 }, (_, index) => ({
                      offset: index * 0.5,
                      duration: 0.06,
                      velocity: index % 2 === 0 ? 52 : 70,
                  }))
                : [];
        case 3:
            return mainGroove ? [0.5, 1.5, 2.5, 3.5].map((offset) => ({ offset, duration: 0.2, velocity: 72 })) : [];
        case 4:
            return barStart >= SECTION.lift && barStart < 440
                ? [
                      { offset: 1, duration: 0.16, velocity: 72 },
                      { offset: 3, duration: 0.16, velocity: 80 },
                  ]
                : [];
        case 5:
            return lateGroove
                ? [
                      { offset: 0.75, duration: 0.07, velocity: 56 },
                      { offset: 2.75, duration: 0.07, velocity: 64 },
                  ]
                : [];
        case 6:
        case 7:
        case 8: {
            if (barStart < 64 || barIndex % 8 !== 7) {
                return [];
            }
            const firstOffset = 3 + (padIndex - 6) * 0.25;
            return [
                { offset: firstOffset, duration: 0.16, velocity: 70 + padIndex * 2 },
                { offset: Math.min(3.75, firstOffset + 0.5), duration: 0.14, velocity: 62 + padIndex * 2 },
            ];
        }
        case 9:
            return CRASH_BEATS.has(barStart) ? [{ offset: 0, duration: 1.5, velocity: 86 }] : [];
        case 10:
            return fullGroove
                ? Array.from({ length: 8 }, (_, index) => ({
                      offset: index * 0.5,
                      duration: 0.12,
                      velocity: index % 2 === 0 ? 44 : 58,
                  }))
                : [];
        case 11:
            return barStart >= SECTION.lift && barStart < SECTION.outro
                ? [0.25, 1.25, 2.25, 3.25].map((offset) => ({ offset, duration: 0.12, velocity: 54 }))
                : [];
        case 12:
            return lateGroove && barIndex % 2 === 0
                ? [
                      { offset: 0.75, duration: 0.1, velocity: 58 },
                      { offset: 2.5, duration: 0.1, velocity: 64 },
                  ]
                : [];
        case 13:
            return lateGroove
                ? Array.from({ length: 16 }, (_, index) => ({
                      offset: index * 0.25,
                      duration: 0.05,
                      velocity: 36 + (index % 4) * 5,
                  }))
                : [];
        case 14:
            return barStart >= SECTION.lift && barIndex % 2 === 0
                ? [
                      { offset: 0.5, duration: 0.08, velocity: 48 },
                      { offset: 2.75, duration: 0.08, velocity: 58 },
                  ]
                : [];
        case 15:
            return barStart >= SECTION.breakdown && barIndex % 2 === 1
                ? [
                      { offset: 1.75, duration: 0.12, velocity: 46 },
                      { offset: 3.75, duration: 0.12, velocity: 54 },
                  ]
                : [];
        default:
            return [];
    }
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
    for (let beat = 64; beat < 440; beat += 4) {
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
        phrase.map((pitch, noteIndex) => ({
            ...note(pitch, phraseStart + noteIndex * 0.5, 0.42, 58 + ((noteIndex + phraseIndex) % 5) * 6),
            pressure: 0.2 + noteIndex * 0.07,
        }))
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
    for (let beat = 32, index = 0; beat < 432; beat += 16, index += 1) {
        for (const [pitchIndex, pitch] of checkedIndex(chords, index % chords.length).entries()) {
            notes.push({
                ...note(pitch, beat + pitchIndex * 0.12, 11.5, 48 + pitchIndex * 4),
                pressure: 0.32 + pitchIndex * 0.12,
            });
        }
    }
    return notes;
}

function crumbsNotes(): MidiNote[] {
    const pitches = [PITCH.F4, PITCH.C5, PITCH.Eb4, PITCH.Ab4, PITCH.Db5, PITCH.C4] as const;
    const notes: MidiNote[] = [];
    for (let beat = 96, index = 0; beat < 440; beat += 2, index += 1) {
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
    const bellsClipId = addPerformanceClip(
        tracks.glassBells,
        'Glass Bell Constellation',
        glassBellsNotes(),
        notesByClipId
    );
    const sitarClipId = addPerformanceClip(tracks.naanSitar, 'Sitar Calls', sitarNotes(), notesByClipId);
    const organClipId = addPerformanceClip(tracks.pullmanOrgan, 'Pullman Chord Journey', organNotes(), notesByClipId);
    addPerformanceClip(tracks.levainStrings, 'Levain String Arc', stringsNotes(), notesByClipId);
    addPerformanceClip(tracks.crumbsGranular, 'Granular Micro-stabs', crumbsNotes(), notesByClipId);

    return {
        notesByClipId,
        ccByClipId: {
            [bellsClipId]: [
                cc(74, 28, 0),
                cc(74, 64, 96),
                cc(74, 96, 128),
                cc(74, 52, 176),
                cc(74, 88, 272),
                cc(74, 24, 440),
            ],
            [organClipId]: [cc(1, 18, 64), cc(1, 62, 128), cc(1, 34, 176), cc(1, 76, 272), cc(1, 12, 440)],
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
                pitchBend(0, 440),
            ],
        },
    };
}
