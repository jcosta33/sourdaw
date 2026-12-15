import { setMidiStoreState } from '#/modules/MIDI/useCases';

import { createMidiClip } from '../demoUtils/createMidiClip';
import { note } from '../demoUtils/note';

import { HARMONY, SECTION, THEME, THEME_STARTS, TOTAL_BEATS } from './glassCanopyConstants';

import type { Track } from '#/modules/Arrangement/stores';
import type { MidiStoreState } from '#/modules/MIDI/stores';
import type { MidiNote } from '../../../models/DemoProjectTypes';
import type { GlassCanopyTracks } from './createGlassCanopyTracks';

type NotesByClipId = MidiStoreState['notesByClipId'];
type CcByClipId = MidiStoreState['ccByClipId'];
type PitchBendByClipId = MidiStoreState['pitchBendByClipId'];
type MidiCC = CcByClipId[string][number];
type MidiPitchBend = PitchBendByClipId[string][number];
type Span = { start: number; end: number };
type ChordVoice = 'low' | 'middle' | 'high' | 'air';
type ExpressionOptions = { velocity: number; pressure: number };
type PadOptions = { velocity: number; transpose?: number; duration?: number };
type ArpeggioOptions = { step: number; duration: number; velocity: number };
type RootOptions = { step: number; duration: number; velocity: number; transpose?: number };

const SPANS = {
    all: [{ start: SECTION.firstLight, end: SECTION.end }],
    fromWoven: [
        { start: SECTION.wovenBranches, end: SECTION.openSky },
        { start: SECTION.openSky, end: SECTION.sunlitCanopy },
        { start: SECTION.sunlitCanopy, end: SECTION.afterglow },
    ],
    orchestral: [
        { start: SECTION.openSky, end: SECTION.sunlitCanopy },
        { start: SECTION.sunlitCanopy, end: SECTION.afterglow },
    ],
    climax: [{ start: SECTION.sunlitCanopy, end: SECTION.afterglow }],
    coda: [{ start: SECTION.afterglow, end: SECTION.end }],
    wovenAndCoda: [
        { start: SECTION.wovenBranches, end: SECTION.openSky },
        { start: SECTION.afterglow, end: SECTION.end },
    ],
} as const satisfies Record<string, readonly Span[]>;

const COUNTERMELODY = [
    { offset: 0, duration: 2, pitch: 62 },
    { offset: 2, duration: 1, pitch: 66 },
    { offset: 3, duration: 1, pitch: 69 },
    { offset: 4, duration: 1.5, pitch: 67 },
    { offset: 5.5, duration: 0.5, pitch: 66 },
    { offset: 6, duration: 2, pitch: 62 },
    { offset: 8, duration: 1, pitch: 59 },
    { offset: 9, duration: 1, pitch: 62 },
    { offset: 10, duration: 2, pitch: 67 },
    { offset: 12, duration: 1, pitch: 69 },
    { offset: 13, duration: 1, pitch: 66 },
    { offset: 14, duration: 2, pitch: 64 },
] as const;

function checked<TValue>(values: readonly TValue[], index: number): TValue {
    const value = values[index];
    if (value === undefined) {
        throw new Error(`Missing Glass Canopy score entry at index ${index}`);
    }
    return value;
}

function partAt(tracks: readonly Track[], index: number): Track {
    return checked(tracks, index);
}

function harmonyAt(beat: number) {
    return checked(HARMONY, Math.floor((beat % 16) / 4));
}

function expressiveNote(
    pitch: number,
    start: number,
    duration: number,
    { velocity, pressure }: ExpressionOptions
): MidiNote {
    return { ...note(pitch, start, duration, velocity), pressure };
}

function padNotes(
    spans: readonly Span[],
    voice: ChordVoice,
    { velocity, transpose = 0, duration = 3.94 }: PadOptions
): MidiNote[] {
    const notes: MidiNote[] = [];
    for (const span of spans) {
        for (let beat = span.start; beat < span.end; beat += 4) {
            const chord = harmonyAt(beat);
            for (const [index, pitch] of chord[voice].entries()) {
                notes.push(
                    expressiveNote(
                        pitch + transpose,
                        beat + index * 0.025,
                        Math.min(duration, span.end - beat - index * 0.025),
                        { velocity: velocity + index * 3, pressure: 30 + index * 12 }
                    )
                );
            }
        }
    }
    return notes;
}

function arpeggioNotes(
    spans: readonly Span[],
    voice: ChordVoice,
    { step, duration, velocity }: ArpeggioOptions
): MidiNote[] {
    const pattern = [0, 1, 2, 3, 2, 1, 3, 1] as const;
    const notes: MidiNote[] = [];
    for (const span of spans) {
        let index = 0;
        for (let beat = span.start; beat < span.end; beat += step) {
            const pitches = harmonyAt(beat)[voice];
            const patternIndex = checked(pattern, index % pattern.length) % pitches.length;
            const pitch = checked(pitches, patternIndex);
            notes.push(
                expressiveNote(pitch, beat, Math.min(duration, span.end - beat), {
                    velocity: velocity + (index % 5) * 3,
                    pressure: 24 + (index % 6) * 8,
                })
            );
            index += 1;
        }
    }
    return notes;
}

function melodyNotes(starts: readonly number[], velocity: number, transpose = 0): MidiNote[] {
    return starts.flatMap((phraseStart, phraseIndex) =>
        THEME.map((entry, noteIndex) => {
            const start = phraseStart + entry.offset;
            return expressiveNote(
                entry.pitch + transpose,
                start,
                Math.min(entry.duration + 0.08, TOTAL_BEATS - start),
                { velocity: velocity + ((noteIndex + phraseIndex) % 4) * 4, pressure: 38 + noteIndex * 5 }
            );
        })
    );
}

function countermelodyNotes(starts: readonly number[]): MidiNote[] {
    return starts.flatMap((phraseStart, phraseIndex) =>
        COUNTERMELODY.map((entry, noteIndex) => {
            const start = phraseStart + entry.offset;
            return expressiveNote(entry.pitch, start, Math.min(entry.duration + 0.06, TOTAL_BEATS - start), {
                velocity: 48 + ((noteIndex + phraseIndex) % 5) * 4,
                pressure: 34 + noteIndex * 4,
            });
        })
    );
}

function windAnswerNotes(starts: readonly number[], transpose = 0): MidiNote[] {
    const pitches = [79, 81, 78, 76, 74, 71, 73, 76] as const;
    return starts.flatMap((phraseStart) =>
        pitches.map((pitch, index) =>
            expressiveNote(pitch + transpose, phraseStart + 8 + index, index === 7 ? 1.9 : 1.08, {
                velocity: 50 + index * 4,
                pressure: 32 + index * 7,
            })
        )
    );
}

function rootNotes(spans: readonly Span[], { step, duration, velocity, transpose = 0 }: RootOptions): MidiNote[] {
    const notes: MidiNote[] = [];
    for (const span of spans) {
        for (let beat = span.start; beat < span.end; beat += step) {
            notes.push(
                expressiveNote(harmonyAt(beat).bass + transpose, beat, duration, {
                    velocity: velocity + (beat % 4),
                    pressure: 24,
                })
            );
        }
    }
    return notes;
}

function bassStepNotes(spans: readonly Span[]): MidiNote[] {
    const intervals = [0, 12, 7, 12] as const;
    const notes: MidiNote[] = [];
    for (const span of spans) {
        let index = 0;
        for (let beat = span.start; beat < span.end; beat += 1) {
            const pitch = harmonyAt(beat).bass + checked(intervals, index % intervals.length);
            notes.push(expressiveNote(pitch, beat, 0.72, { velocity: 42 + (index % 4) * 4, pressure: 18 }));
            index += 1;
        }
    }
    return notes;
}

function timpaniNotes(): MidiNote[] {
    const notes: MidiNote[] = [];
    for (let beat: number = SECTION.openSky; beat < SECTION.afterglow; beat += 8) {
        const root = harmonyAt(beat).bass + 12;
        notes.push(note(root, beat, 1.4, 66));
        notes.push(note(root, beat + 2.5, 0.8, 52));
    }
    notes.push(note(38, SECTION.finalTheme, 2, 42));
    return notes;
}

function bassDrumNotes(): MidiNote[] {
    return [96, 160, 176, 192, 208, 224, 240, 256].flatMap((beat, index) => [
        note(36, beat, 1.2, 58 + index * 3),
        note(36, beat + 3, 0.8, 44 + index * 2),
    ]);
}

function snareNotes(): MidiNote[] {
    const notes: MidiNote[] = [];
    for (const start of [144, 256]) {
        for (let offset = 0; offset < 16; offset += 0.25) {
            notes.push(note(38, start + offset, 0.08, 36 + Math.round(offset * 3)));
        }
    }
    return notes;
}

function cymbalNotes(): MidiNote[] {
    return [32, 96, 160, 224, 272].map((beat, index) => note(49, beat, 3.5, 42 + index * 8));
}

function glockenspielNotes(): MidiNote[] {
    return [0, 32, 96, 160, 224, 272, 320].flatMap((beat, index) => [
        note(index % 2 === 0 ? 84 : 86, beat + 2, 2.4, 38 + index * 3),
        note(96, beat + 3.25, 1.2, 30 + index * 2),
    ]);
}

function celestaNotes(): MidiNote[] {
    const pitches = [86, 83, 81, 78, 81, 83] as const;
    const notes: MidiNote[] = [];
    for (let beat = 0, index = 0; beat < TOTAL_BEATS; beat += 8, index += 1) {
        const pitch = checked(pitches, index % pitches.length);
        notes.push(note(pitch, beat + 2, 2.6, 34 + (index % 4) * 5));
        notes.push(note(pitch - 7, beat + 5.5, 1.8, 28 + (index % 3) * 4));
    }
    return notes;
}

function glassBellNotes(): MidiNote[] {
    const pitches = [86, 83, 81, 79, 78, 81] as const;
    const notes: MidiNote[] = [];
    for (let beat = 0, index = 0; beat < TOTAL_BEATS; beat += 16, index += 1) {
        notes.push(note(checked(pitches, index % pitches.length), beat + 3, 4.2, 32 + (index % 5) * 4));
    }
    return notes;
}

function forestAirNotes(): MidiNote[] {
    const notes: MidiNote[] = [];
    for (let beat = 0; beat < TOTAL_BEATS; beat += 32) {
        notes.push(expressiveNote(38, beat, Math.min(31.5, TOTAL_BEATS - beat), { velocity: 34, pressure: 22 }));
        notes.push(
            expressiveNote(45, beat + 0.08, Math.min(31.3, TOTAL_BEATS - beat - 0.08), {
                velocity: 28,
                pressure: 18,
            })
        );
    }
    return notes;
}

function cc(controller: number, value: number, beat: number): MidiCC {
    return { id: `cc-${crypto.randomUUID()}`, controller, value, beat, channel: 0 };
}

function pitchBend(value: number, beat: number): MidiPitchBend {
    return { id: `bend-${crypto.randomUUID()}`, value, beat, channel: 0 };
}

function addPerformance(track: Track, notes: MidiNote[], notesByClipId: NotesByClipId): string {
    if (notes.length === 0) {
        throw new Error(`${track.name} has no Glass Canopy performance`);
    }
    const clip = createMidiClip(track.id, `${track.name} — Score`, 0, TOTAL_BEATS, track.color);
    track.clips = [clip];
    notesByClipId[clip.id] = notes;
    return clip.id;
}

function addLevainPerformances(tracks: GlassCanopyTracks, notesByClipId: NotesByClipId): string[] {
    const parts = tracks.levainParts.map(({ track }) => track);
    const performances = [
        melodyNotes(THEME_STARTS, 58),
        padNotes(SPANS.all, 'high', { velocity: 42 }),
        padNotes([...SPANS.fromWoven, ...SPANS.coda], 'air', { velocity: 36 }),
        arpeggioNotes(SPANS.fromWoven, 'high', { step: 0.5, duration: 0.54, velocity: 38 }),
        padNotes(SPANS.all, 'middle', { velocity: 40 }),
        arpeggioNotes(SPANS.fromWoven, 'middle', { step: 0.5, duration: 0.42, velocity: 40 }),
        countermelodyNotes([32, 48, 64, 80, 96, 112, 128, 144, 288, 304, 320]),
        rootNotes(SPANS.fromWoven, { step: 2, duration: 1.85, velocity: 48, transpose: 12 }),
        rootNotes(SPANS.all, { step: 4, duration: 3.92, velocity: 46 }),
        bassStepNotes(SPANS.fromWoven),
    ];
    return performances.map((notes, index) => addPerformance(partAt(parts, index), notes, notesByClipId));
}

function addWindPerformances(tracks: GlassCanopyTracks, notesByClipId: NotesByClipId): void {
    const [flute, oboe, clarinet, bassoon] = tracks.winds;
    if (flute === undefined || oboe === undefined || clarinet === undefined || bassoon === undefined) {
        throw new Error('Glass Canopy requires four woodwind tracks');
    }
    addPerformance(
        flute,
        windAnswerNotes([32, 48, 64, 80, 96, 112, 128, 144, 160, 176, 192, 208, 288, 304]),
        notesByClipId
    );
    addPerformance(oboe, windAnswerNotes([48, 80, 112, 144, 176, 208, 288, 304], -5), notesByClipId);
    addPerformance(
        clarinet,
        arpeggioNotes(SPANS.fromWoven, 'middle', { step: 0.5, duration: 0.48, velocity: 36 }),
        notesByClipId
    );
    addPerformance(
        bassoon,
        rootNotes([...SPANS.fromWoven, ...SPANS.coda], { step: 2, duration: 1.7, velocity: 42, transpose: 12 }),
        notesByClipId
    );
}

function addBrassPerformances(tracks: GlassCanopyTracks, notesByClipId: NotesByClipId): void {
    const [horns, trumpets, trombones, tuba] = tracks.brass;
    if (horns === undefined || trumpets === undefined || trombones === undefined || tuba === undefined) {
        throw new Error('Glass Canopy requires four brass tracks');
    }
    addPerformance(
        horns,
        padNotes(SPANS.orchestral, 'middle', { velocity: 42, transpose: 0, duration: 3.9 }),
        notesByClipId
    );
    addPerformance(trumpets, melodyNotes([160, 176, 192, 208, 224, 240], 54, -12), notesByClipId);
    addPerformance(
        trombones,
        padNotes(SPANS.orchestral, 'low', { velocity: 44, transpose: 0, duration: 3.88 }),
        notesByClipId
    );
    addPerformance(tuba, rootNotes(SPANS.orchestral, { step: 4, duration: 3.8, velocity: 50 }), notesByClipId);
}

function addColorPerformances(tracks: GlassCanopyTracks, notesByClipId: NotesByClipId): void {
    const [piano, harp, celesta, choir, glass, organ] = tracks.colors;
    if (
        piano === undefined ||
        harp === undefined ||
        celesta === undefined ||
        choir === undefined ||
        glass === undefined ||
        organ === undefined
    ) {
        throw new Error('Glass Canopy requires six keyboard and color tracks');
    }
    addPerformance(piano, arpeggioNotes(SPANS.all, 'middle', { step: 1, duration: 1.08, velocity: 38 }), notesByClipId);
    addPerformance(
        harp,
        arpeggioNotes([...SPANS.fromWoven, ...SPANS.coda], 'high', { step: 0.5, duration: 0.72, velocity: 34 }),
        notesByClipId
    );
    addPerformance(celesta, celestaNotes(), notesByClipId);
    addPerformance(
        choir,
        padNotes([...SPANS.orchestral, ...SPANS.coda], 'middle', { velocity: 32, transpose: 12 }),
        notesByClipId
    );
    addPerformance(glass, glassBellNotes(), notesByClipId);
    addPerformance(
        organ,
        padNotes([{ start: 64, end: SECTION.afterglow }], 'middle', { velocity: 32, transpose: -12 }),
        notesByClipId
    );
}

function addPercussionPerformances(tracks: GlassCanopyTracks, notesByClipId: NotesByClipId): void {
    const performances = [timpaniNotes(), bassDrumNotes(), snareNotes(), cymbalNotes(), glockenspielNotes()];
    for (const [index, notes] of performances.entries()) {
        addPerformance(partAt(tracks.percussion, index), notes, notesByClipId);
    }
}

export function addGlassCanopyMidi(tracks: GlassCanopyTracks): {
    notesByClipId: NotesByClipId;
    ccByClipId: CcByClipId;
    pitchBendByClipId: PitchBendByClipId;
} {
    const notesByClipId: NotesByClipId = {};
    const levainClipIds = addLevainPerformances(tracks, notesByClipId);
    addWindPerformances(tracks, notesByClipId);
    addBrassPerformances(tracks, notesByClipId);
    addColorPerformances(tracks, notesByClipId);
    addPercussionPerformances(tracks, notesByClipId);
    addPerformance(tracks.atmosphere, forestAirNotes(), notesByClipId);

    const ccByClipId: CcByClipId = {};
    for (const clipId of levainClipIds) {
        ccByClipId[clipId] = [
            cc(11, 36, 0),
            cc(1, 28, 0),
            cc(11, 58, 32),
            cc(1, 52, 32),
            cc(11, 84, 96),
            cc(1, 72, 96),
            cc(11, 108, 160),
            cc(1, 94, 160),
            cc(11, 96, 224),
            cc(1, 82, 224),
            cc(11, 48, 272),
            cc(1, 38, 272),
            cc(11, 28, 332),
            cc(1, 20, 332),
        ];
    }
    const themeClipId = checked(levainClipIds, 0);
    const pitchBendByClipId: PitchBendByClipId = {
        [themeClipId]: [
            pitchBend(0, 0),
            pitchBend(350, 98.5),
            pitchBend(0, 99.5),
            pitchBend(-250, 225.5),
            pitchBend(0, 226.5),
            pitchBend(0, 332),
        ],
    };
    setMidiStoreState({ notesByClipId, ccByClipId, pitchBendByClipId });
    return { notesByClipId, ccByClipId, pitchBendByClipId };
}
