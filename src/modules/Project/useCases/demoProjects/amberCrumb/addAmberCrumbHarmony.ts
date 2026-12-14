import { BEATS_PER_BAR, harmonyAtBeat, SECTION } from './amberCrumbConstants';
import { FADE_CADENCE, HOOK_MELODY, TAPE_REFLECTION } from './amberCrumbScores';
import { addClip, addGroove, addScoredClip, bars, entryAt, eventsToNotes, hit } from './amberCrumbMidiHelpers';

import type { MidiNote } from '../../../models/DemoProjectTypes';
import type { ClipSpan, NotesByClipId, ScoredNote } from './amberCrumbMidiHelpers';
import type { AmberCrumbTracks } from './createAmberCrumbTracks';

const CELLO_HOOK: readonly ScoredNote[] = [
    { offset: 0, duration: 12, pitch: 50, velocity: 68 },
    { offset: 8, duration: 12, pitch: 53, velocity: 72 },
    { offset: 16, duration: 10, pitch: 57, velocity: 70 },
    { offset: 24, duration: 12, pitch: 55, velocity: 74 },
    { offset: 32, duration: 10, pitch: 52, velocity: 66 },
    { offset: 40, duration: 7.5, pitch: 50, velocity: 70 },
];
const CELLO_TAPE: readonly ScoredNote[] = [
    { offset: 0, duration: 10, pitch: 53, velocity: 70 },
    { offset: 6, duration: 8, pitch: 50, velocity: 64 },
    { offset: 12, duration: 8, pitch: 52, velocity: 72 },
    { offset: 16, duration: 8, pitch: 57, velocity: 68 },
    { offset: 20, duration: 8, pitch: 55, velocity: 74 },
    { offset: 24, duration: 6, pitch: 53, velocity: 66 },
    { offset: 26, duration: 5.5, pitch: 52, velocity: 70 },
];
const CELLO_REPRISE: readonly ScoredNote[] = [
    { offset: 0, duration: 12, pitch: 57, velocity: 72 },
    { offset: 8, duration: 12, pitch: 55, velocity: 68 },
    { offset: 16, duration: 12, pitch: 53, velocity: 74 },
    { offset: 24, duration: 12, pitch: 52, velocity: 70 },
    { offset: 32, duration: 15.5, pitch: 50, velocity: 66 },
];
const BELL_CELL: readonly ScoredNote[] = [
    { offset: 0.5, duration: 0.35, pitch: 74, velocity: 64 },
    { offset: 1.75, duration: 0.28, pitch: 77, velocity: 58 },
    { offset: 2.5, duration: 0.4, pitch: 81, velocity: 70 },
    { offset: 3.25, duration: 0.22, pitch: 79, velocity: 52 },
    { offset: 4.75, duration: 0.32, pitch: 76, velocity: 60 },
    { offset: 6, duration: 0.45, pitch: 74, velocity: 66 },
    { offset: 7.5, duration: 0.3, pitch: 72, velocity: 54 },
];
const STUTTER: readonly ScoredNote[] = [
    { offset: 0, duration: 0.14, pitch: 74, velocity: 72 },
    { offset: 0.25, duration: 0.12, pitch: 77, velocity: 64 },
    { offset: 0.5, duration: 0.14, pitch: 81, velocity: 76 },
    { offset: 1, duration: 0.14, pitch: 79, velocity: 70 },
    { offset: 1.25, duration: 0.12, pitch: 76, velocity: 62 },
    { offset: 1.5, duration: 0.12, pitch: 74, velocity: 68 },
    { offset: 1.75, duration: 0.12, pitch: 72, velocity: 58 },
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
