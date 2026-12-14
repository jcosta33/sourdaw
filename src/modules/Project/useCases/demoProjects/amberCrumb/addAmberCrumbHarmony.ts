import { harmonyAtBeat, SECTION } from './amberCrumbConstants';
import {
    addClip,
    addGroove,
    addScoredClip,
    bars,
    BEATS_PER_BAR,
    entryAt,
    eventsToNotes,
    hit,
} from './amberCrumbMidiHelpers';

import type { MidiNote } from '../../../models/DemoProjectTypes';
import type { ClipSpan, NotesByClipId, ScoredNote } from './amberCrumbMidiHelpers';
import type { AmberCrumbTracks } from './createAmberCrumbTracks';

function readScore(token: string): ScoredNote {
    const [offset, duration, pitch, velocity, extra] = token.trim().split(/\s+/).map(Number);
    if (
        offset === undefined ||
        duration === undefined ||
        pitch === undefined ||
        velocity === undefined ||
        extra !== undefined ||
        [offset, duration, pitch, velocity].some(Number.isNaN)
    ) {
        throw new Error(`Amber Crumb score is malformed: ${token.trim()}`);
    }
    return { offset, duration, pitch, velocity };
}

/** `offset duration pitch velocity`, with `|` between notes in one bar or phrase. */
function notes(pattern: string): ScoredNote[] {
    return pattern.split('|').map(readScore);
}

const HOOK_MELODY = [
    notes('0 1.5 69 78 | 2 1.25 72 74'),
    notes('0.5 1 76 80 | 2 1.4 74 76 | 3.5 0.4 72 68'),
    notes('0 1.5 71 78 | 2 1.5 74 74'),
    notes('0.5 1 67 70 | 2.5 1.2 71 76'),
    notes('0 2 67 76 | 2.5 1.2 71 72'),
    notes('0 1.5 74 80 | 2 1.5 71 74'),
    notes('0 1.5 64 74 | 2 1.5 67 78'),
    notes('0.5 2 72 82 | 3 0.8 67 70'),
    notes('0 1 72 84 | 1.5 1.4 76 86 | 3.25 0.55 74 72'),
    notes('0.5 2 69 78 | 3 0.8 72 74'),
    notes('0 2 74 82 | 2.5 1.2 71 76'),
    notes('0 1.5 67 74 | 2 1 71 78 | 3.5 0.4 74 70'),
];

const TAPE_REFLECTION = [
    notes('0 3 65 72 | 3.5 2 69 76 | 6 1.7 74 70'),
    notes('0.5 3 64 74 | 4 2 67 70 | 6.5 1.3 72 68'),
    notes('0 3.5 62 72 | 4 2 65 76 | 6.5 1.3 70 70'),
    notes('0 2 67 74 | 2.5 2 64 70 | 5 2.6 73 78'),
];

const FADE_CADENCE = [
    ...notes('0 6 67 70 | 2 5 71 64 | 8 7 69 72 | 12 3.5 67 60 | 16 15.5 62 74'),
    ...notes('16.25 15.2 65 66 | 16.5 15 69 68 | 17 14.5 72 62 | 20 11.5 76 56'),
];

const CELLO_HOOK = notes('0 12 50 68 | 8 12 53 72 | 16 10 57 70 | 24 12 55 74 | 32 10 52 66 | 40 7.5 50 70');
const CELLO_TAPE = notes('0 10 53 70 | 6 8 50 64 | 12 8 52 72 | 16 8 57 68 | 20 8 55 74 | 24 6 53 66 | 26 5.5 52 70');
const CELLO_REPRISE = notes('0 12 57 72 | 8 12 55 68 | 16 12 53 74 | 24 12 52 70 | 32 15.5 50 66');
const BELL_CELL = [
    ...notes('0.5 0.35 74 64 | 1.75 0.28 77 58 | 2.5 0.4 81 70 | 3.25 0.22 79 52'),
    ...notes('4.75 0.32 76 60 | 6 0.45 74 66 | 7.5 0.3 72 54'),
];
const STUTTER = [
    ...notes('0 0.14 74 72 | 0.25 0.12 77 64 | 0.5 0.14 81 76 | 1 0.14 79 70'),
    ...notes('1.25 0.12 76 62 | 1.5 0.12 74 68 | 1.75 0.12 72 58'),
];

const RHODES_TIMELINE = [
    { name: 'Rain on Glass', startBeat: SECTION.rainIntro, endBeat: SECTION.pocketA },
    { name: 'Dusty Pocket', startBeat: SECTION.pocketA, endBeat: SECTION.lanternHook },
    { name: 'Amber Hook', startBeat: SECTION.lanternHook, endBeat: SECTION.tapeBreak },
    { name: 'Tape Drop', startBeat: SECTION.tapeBreak, endBeat: SECTION.finalPocket },
    { name: 'Late Night Reprise', startBeat: SECTION.finalPocket, endBeat: SECTION.fadeOutro },
    { name: 'Warm Fade', startBeat: SECTION.fadeOutro, endBeat: SECTION.end },
] as const;

function voicingAt(beat: number) {
    return harmonyAtBeat(beat);
}

function rhodesVelocity(beat: number, index: number): number {
    if (beat < SECTION.pocketA || beat >= SECTION.fadeOutro) {
        return 74 - index * 4;
    }
    const hook = beat >= SECTION.lanternHook && beat < SECTION.tapeBreak;
    const reprise = beat >= SECTION.finalPocket && beat < SECTION.fadeOutro;
    if (hook || reprise) {
        return 90 - index * 4;
    }
    return 82 - index * 4;
}

function rolledChord(pitches: readonly number[], start: number, duration: number, sectionBeat: number): MidiNote[] {
    return pitches.map((pitch, index) =>
        hit({ pitch, beat: start + index * 0.02, duration, velocity: rhodesVelocity(sectionBeat, index) })
    );
}

function rhodesBar(relativeStart: number, absoluteStart: number): MidiNote[] {
    const pitches = voicingAt(absoluteStart).rhodes;
    return [
        ...rolledChord(pitches, relativeStart, 1.5, absoluteStart),
        ...rolledChord(pitches, relativeStart + 2.5, 1.15, absoluteStart),
    ];
}

function bassBar(relativeStart: number, absoluteStart: number, barIndex: number): MidiNote[] {
    const root = voicingAt(absoluteStart).bass;
    if (barIndex % 4 === 3) {
        return [
            hit({ pitch: root, beat: relativeStart, duration: 0.4, velocity: 106 }),
            hit({ pitch: root + 7, beat: relativeStart + 0.75, duration: 0.18, velocity: 78 }),
            hit({ pitch: root + 12, beat: relativeStart + 2.5, duration: 0.35, velocity: 96 }),
            hit({ pitch: voicingAt(absoluteStart + 4).bass, beat: relativeStart + 3.5, duration: 0.32, velocity: 100 }),
        ];
    }
    const fifth = root + 7;
    const octave = root + 12;
    const pickup = barIndex % 2 === 0 ? fifth : octave;
    const answer = barIndex % 2 === 0 ? octave : fifth;
    return [
        hit({ pitch: root, beat: relativeStart, duration: 0.45, velocity: 104 }),
        hit({ pitch: pickup, beat: relativeStart + 1.75, duration: 0.2, velocity: 80 }),
        hit({ pitch: answer, beat: relativeStart + 2.5, duration: 0.4, velocity: 96 }),
    ];
}

function sustainedRoots(span: ClipSpan): MidiNote[] {
    const notes: MidiNote[] = [];
    for (let beat = span.startBeat; beat < span.endBeat; beat += 8) {
        notes.push(hit({ pitch: voicingAt(beat).bass, beat: beat - span.startBeat, duration: 7.5, velocity: 94 }));
    }
    return notes;
}

function upperAnswer(relativeStart: number, absoluteStart: number, barIndex: number): MidiNote[] {
    const upper = voicingAt(absoluteStart).upper;
    const pitch = entryAt({ values: upper, index: barIndex % upper.length, label: 'upper voice' });
    const velocity = 66 + (barIndex % 3) * 4;
    if (barIndex % 2 === 1) {
        return [hit({ pitch, beat: relativeStart + 3.5, duration: 0.42, velocity })];
    }
    return [hit({ pitch, beat: relativeStart + 3, duration: 0.9, velocity })];
}

function repriseAnswer(relativeStart: number, absoluteStart: number): MidiNote[] {
    const upper = voicingAt(absoluteStart).upper;
    return [
        hit({
            pitch: entryAt({ values: upper, index: 0, label: 'reprise answer' }),
            beat: relativeStart + 1,
            duration: 0.8,
            velocity: 72,
        }),
        hit({
            pitch: entryAt({ values: upper, index: upper.length - 1, label: 'reprise answer' }),
            beat: relativeStart + 3.5,
            duration: 0.42,
            velocity: 78,
        }),
    ];
}

function melodyBars(table: readonly (readonly ScoredNote[])[], span: ClipSpan): MidiNote[] {
    const notes: MidiNote[] = [];
    let barIndex = 0;
    for (let absoluteStart = span.startBeat; absoluteStart < span.endBeat; absoluteStart += BEATS_PER_BAR) {
        const phrase = entryAt({ values: table, index: barIndex, label: 'melody bar' });
        notes.push(...eventsToNotes(phrase, absoluteStart - span.startBeat));
        barIndex += 1;
    }
    if (barIndex !== table.length) {
        throw new Error('Amber Crumb melody does not fill its section');
    }
    return notes;
}

function chordPhrases(table: readonly (readonly ScoredNote[])[], span: ClipSpan): MidiNote[] {
    const notes: MidiNote[] = [];
    let chordIndex = 0;
    for (let absolute = span.startBeat; absolute < span.endBeat; absolute += 8) {
        const phrase = entryAt({ values: table, index: chordIndex, label: 'phrase' });
        notes.push(...eventsToNotes(phrase, absolute - span.startBeat));
        chordIndex += 1;
    }
    return notes;
}

function bellPhrase(cell: number, variant: 'hook' | 'reprise'): readonly ScoredNote[] {
    return BELL_CELL.map((event, index) => {
        const last = index === BELL_CELL.length - 1;
        if (cell % 2 === 1 && last) {
            return { ...event, pitch: 69 };
        }
        if (variant === 'reprise' && index === 2) {
            return { ...event, pitch: 83 };
        }
        return event;
    });
}

function bellNotes(span: ClipSpan, variant: 'hook' | 'reprise'): MidiNote[] {
    const notes: MidiNote[] = [];
    let cell = 0;
    for (let absolute = span.startBeat; absolute < span.endBeat; absolute += 8) {
        notes.push(...eventsToNotes(bellPhrase(cell, variant), absolute - span.startBeat));
        cell += 1;
    }
    return notes;
}

function pluckBar(relativeStart: number, absoluteStart: number, barIndex: number): MidiNote[] {
    const pitches = voicingAt(absoluteStart).rhodes;
    const notes = [
        hit({
            pitch: entryAt({ values: pitches, index: (barIndex + 1) % pitches.length, label: 'pluck' }),
            beat: relativeStart + 0.75,
            duration: 0.28,
            velocity: 70 + (barIndex % 3) * 4,
        }),
        hit({
            pitch: entryAt({ values: pitches, index: barIndex % pitches.length, label: 'pluck' }),
            beat: relativeStart + 2.25,
            duration: 0.36,
            velocity: 74 + (barIndex % 2) * 6,
        }),
    ];
    if (barIndex % 2 === 0) {
        notes.push(
            hit({
                pitch: entryAt({ values: pitches, index: 0, label: 'pluck' }),
                beat: relativeStart + 3.5,
                duration: 0.4,
                velocity: 66,
            })
        );
    }
    return notes;
}

function addBassAndRhodes(tracks: AmberCrumbTracks, notesByClipId: NotesByClipId): void {
    addGroove(
        tracks.ampedRhodes,
        notesByClipId,
        (_barIndex, relativeStart, absoluteStart) => rhodesBar(relativeStart, absoluteStart),
        RHODES_TIMELINE
    );
    const tapeSpan = { startBeat: SECTION.tapeBreak, endBeat: SECTION.finalPocket };
    addGroove(
        tracks.subBass,
        notesByClipId,
        (barIndex, relativeStart, absoluteStart) => bassBar(relativeStart, absoluteStart, barIndex),
        [
            { name: 'Dusty Pocket', startBeat: SECTION.pocketA, endBeat: SECTION.lanternHook },
            { name: 'Amber Hook', startBeat: SECTION.lanternHook, endBeat: SECTION.tapeBreak },
        ]
    );
    addClip({
        track: tracks.subBass,
        name: 'Tape Drop',
        startBeat: tapeSpan.startBeat,
        endBeat: tapeSpan.endBeat,
        notes: sustainedRoots(tapeSpan),
        notesByClipId,
    });
    addGroove(
        tracks.subBass,
        notesByClipId,
        (barIndex, relativeStart, absoluteStart) => bassBar(relativeStart, absoluteStart, barIndex),
        [
            { name: 'Late Night Reprise', startBeat: SECTION.finalPocket, endBeat: SECTION.fadeOutro },
            { name: 'Warm Fade', startBeat: SECTION.fadeOutro, endBeat: SECTION.fadeOutro + 16 },
        ]
    );
}

function addFeltPiano(tracks: AmberCrumbTracks, notesByClipId: NotesByClipId): void {
    const hookSpan = { startBeat: SECTION.lanternHook, endBeat: SECTION.tapeBreak };
    const tapeSpan = { startBeat: SECTION.tapeBreak, endBeat: SECTION.finalPocket };
    addGroove(
        tracks.feltPiano,
        notesByClipId,
        (barIndex, relativeStart, absoluteStart) => upperAnswer(relativeStart, absoluteStart, barIndex),
        [{ name: 'Dusty Pocket', startBeat: SECTION.pocketA, endBeat: SECTION.lanternHook }]
    );
    addClip({
        track: tracks.feltPiano,
        name: 'Amber Hook',
        startBeat: hookSpan.startBeat,
        endBeat: hookSpan.endBeat,
        notes: melodyBars(HOOK_MELODY, hookSpan),
        notesByClipId,
    });
    addClip({
        track: tracks.feltPiano,
        name: 'Tape Drop',
        startBeat: tapeSpan.startBeat,
        endBeat: tapeSpan.endBeat,
        notes: chordPhrases(TAPE_REFLECTION, tapeSpan),
        notesByClipId,
    });
    addGroove(
        tracks.feltPiano,
        notesByClipId,
        (_barIndex, relativeStart, absoluteStart) => repriseAnswer(relativeStart, absoluteStart),
        [{ name: 'Late Night Reprise', startBeat: SECTION.finalPocket, endBeat: SECTION.fadeOutro }]
    );
    addScoredClip({
        track: tracks.feltPiano,
        name: 'Warm Fade',
        span: { startBeat: SECTION.fadeOutro, endBeat: SECTION.end },
        events: FADE_CADENCE,
        notesByClipId,
    });
}

function addBellsAndPluck(tracks: AmberCrumbTracks, notesByClipId: NotesByClipId): void {
    const hookSpan = { startBeat: SECTION.lanternHook, endBeat: SECTION.tapeBreak };
    const repriseSpan = { startBeat: SECTION.finalPocket, endBeat: SECTION.fadeOutro };
    addClip({
        track: tracks.fmBells,
        name: 'Amber Hook',
        startBeat: hookSpan.startBeat,
        endBeat: hookSpan.endBeat,
        notes: bellNotes(hookSpan, 'hook'),
        notesByClipId,
    });
    addClip({
        track: tracks.fmBells,
        name: 'Late Night Reprise',
        startBeat: repriseSpan.startBeat,
        endBeat: repriseSpan.endBeat,
        notes: bellNotes(repriseSpan, 'reprise'),
        notesByClipId,
    });
    addGroove(tracks.karplusPluck, notesByClipId, (barIndex, relativeStart, absoluteStart) =>
        pluckBar(relativeStart, absoluteStart, barIndex)
    );
}

function addPianoBellsAndPluck(tracks: AmberCrumbTracks, notesByClipId: NotesByClipId): void {
    addFeltPiano(tracks, notesByClipId);
    addBellsAndPluck(tracks, notesByClipId);
}

export function addKeysMidi(tracks: AmberCrumbTracks, notesByClipId: NotesByClipId): void {
    addBassAndRhodes(tracks, notesByClipId);
    addPianoBellsAndPluck(tracks, notesByClipId);
}

function grainPedal(length: number, velocities: readonly [number, number, number]): MidiNote[] {
    const pitches = [50, 57, 64] as const;
    const starts = [0, 0.5, 1] as const;
    const end = length - 0.25;
    return pitches.map((pitch, index) => {
        const start = entryAt({ values: starts, index, label: 'grain entrance' });
        const velocity = entryAt({ values: velocities, index, label: 'grain velocity' });
        return hit({ pitch, beat: start, duration: end - start, velocity });
    });
}

function stutterBars(span: ClipSpan): MidiNote[] {
    return bars(span, (barIndex, relativeStart) => {
        if (barIndex % 8 !== 7) {
            return [];
        }
        return eventsToNotes(STUTTER, relativeStart + 2);
    });
}

function addCelloMidi(tracks: AmberCrumbTracks, notesByClipId: NotesByClipId): void {
    const hookSpan = { startBeat: SECTION.lanternHook, endBeat: SECTION.tapeBreak };
    const tapeSpan = { startBeat: SECTION.tapeBreak, endBeat: SECTION.finalPocket };
    const repriseSpan = { startBeat: SECTION.finalPocket, endBeat: SECTION.fadeOutro };
    addScoredClip({ track: tracks.celloWarmth, name: 'Amber Hook', span: hookSpan, events: CELLO_HOOK, notesByClipId });
    addScoredClip({ track: tracks.celloWarmth, name: 'Tape Drop', span: tapeSpan, events: CELLO_TAPE, notesByClipId });
    addScoredClip({
        track: tracks.celloWarmth,
        name: 'Late Night Reprise',
        span: repriseSpan,
        events: CELLO_REPRISE,
        notesByClipId,
    });
}

function addGrainCloudMidi(tracks: AmberCrumbTracks, notesByClipId: NotesByClipId): void {
    const tapeSpan = { startBeat: SECTION.tapeBreak, endBeat: SECTION.finalPocket };
    addClip({
        track: tracks.grainCloud,
        name: 'Rain on Glass',
        startBeat: SECTION.rainIntro,
        endBeat: SECTION.pocketA,
        notes: grainPedal(SECTION.pocketA - SECTION.rainIntro, [52, 48, 44]),
        notesByClipId,
    });
    addClip({
        track: tracks.grainCloud,
        name: 'Tape Drop',
        startBeat: tapeSpan.startBeat,
        endBeat: tapeSpan.endBeat,
        notes: grainPedal(tapeSpan.endBeat - tapeSpan.startBeat, [54, 50, 46]),
        notesByClipId,
    });
    addClip({
        track: tracks.grainCloud,
        name: 'Warm Fade',
        startBeat: SECTION.fadeOutro,
        endBeat: SECTION.end,
        notes: grainPedal(SECTION.end - SECTION.fadeOutro, [46, 44, 42]),
        notesByClipId,
    });
}

function addGrainStutterMidi(tracks: AmberCrumbTracks, notesByClipId: NotesByClipId): void {
    const hookSpan = { startBeat: SECTION.lanternHook, endBeat: SECTION.tapeBreak };
    const repriseSpan = { startBeat: SECTION.finalPocket, endBeat: SECTION.fadeOutro };
    addClip({
        track: tracks.grainStutter,
        name: 'Amber Hook',
        startBeat: hookSpan.startBeat,
        endBeat: hookSpan.endBeat,
        notes: stutterBars(hookSpan),
        notesByClipId,
    });
    addClip({
        track: tracks.grainStutter,
        name: 'Late Night Reprise',
        startBeat: repriseSpan.startBeat,
        endBeat: repriseSpan.endBeat,
        notes: stutterBars(repriseSpan),
        notesByClipId,
    });
}

export function addTextureMidi(tracks: AmberCrumbTracks, notesByClipId: NotesByClipId): void {
    addCelloMidi(tracks, notesByClipId);
    addGrainCloudMidi(tracks, notesByClipId);
    addGrainStutterMidi(tracks, notesByClipId);
}
