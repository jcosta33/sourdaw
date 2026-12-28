import { BEATS_PER_BAR, harmonyAtBeat, SECTION } from './amberCrumbConstants';
import { amberCrumbMidi } from './amberCrumbMidiHelpers';
import { FADE_CADENCE, HOOK_MELODY, TAPE_REFLECTION } from './amberCrumbScores';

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
        amberCrumbMidi.hit({
            pitch,
            beat: start + index * 0.02,
            duration,
            velocity: rhodesVelocity(sectionBeat, index),
        })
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
            amberCrumbMidi.hit({ pitch: root, beat: relativeStart, duration: 0.4, velocity: 106 }),
            amberCrumbMidi.hit({ pitch: root + 7, beat: relativeStart + 0.75, duration: 0.18, velocity: 78 }),
            amberCrumbMidi.hit({ pitch: root + 12, beat: relativeStart + 2.5, duration: 0.35, velocity: 96 }),
            amberCrumbMidi.hit({
                pitch: voicingAt(absoluteStart + 4).bass,
                beat: relativeStart + 3.5,
                duration: 0.32,
                velocity: 100,
            }),
        ];
    }
    const fifth = root + 7;
    const octave = root + 12;
    const pickup = barIndex % 2 === 0 ? fifth : octave;
    const answer = barIndex % 2 === 0 ? octave : fifth;
    return [
        amberCrumbMidi.hit({ pitch: root, beat: relativeStart, duration: 0.45, velocity: 104 }),
        amberCrumbMidi.hit({ pitch: pickup, beat: relativeStart + 1.75, duration: 0.2, velocity: 80 }),
        amberCrumbMidi.hit({ pitch: answer, beat: relativeStart + 2.5, duration: 0.4, velocity: 96 }),
    ];
}

function sustainedRoots(span: ClipSpan): MidiNote[] {
    const notes: MidiNote[] = [];
    for (let beat = span.startBeat; beat < span.endBeat; beat += 8) {
        notes.push(
            amberCrumbMidi.hit({
                pitch: voicingAt(beat).bass,
                beat: beat - span.startBeat,
                duration: 7.5,
                velocity: 94,
            })
        );
    }
    return notes;
}

function upperAnswer(relativeStart: number, absoluteStart: number, barIndex: number): MidiNote[] {
    const upper = voicingAt(absoluteStart).upper;
    const pitch = amberCrumbMidi.entryAt({ values: upper, index: barIndex % upper.length, label: 'upper voice' });
    const velocity = 66 + (barIndex % 3) * 4;
    if (barIndex % 2 === 1) {
        return [amberCrumbMidi.hit({ pitch, beat: relativeStart + 3.5, duration: 0.42, velocity })];
    }
    return [amberCrumbMidi.hit({ pitch, beat: relativeStart + 3, duration: 0.9, velocity })];
}

function repriseAnswer(relativeStart: number, absoluteStart: number): MidiNote[] {
    const upper = voicingAt(absoluteStart).upper;
    return [
        amberCrumbMidi.hit({
            pitch: amberCrumbMidi.entryAt({ values: upper, index: 0, label: 'reprise answer' }),
            beat: relativeStart + 1,
            duration: 0.8,
            velocity: 72,
        }),
        amberCrumbMidi.hit({
            pitch: amberCrumbMidi.entryAt({ values: upper, index: upper.length - 1, label: 'reprise answer' }),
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
        const phrase = amberCrumbMidi.entryAt({ values: table, index: barIndex, label: 'melody bar' });
        notes.push(...amberCrumbMidi.eventsToNotes(phrase, absoluteStart - span.startBeat));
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
        const phrase = amberCrumbMidi.entryAt({ values: table, index: chordIndex, label: 'phrase' });
        notes.push(...amberCrumbMidi.eventsToNotes(phrase, absolute - span.startBeat));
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
        notes.push(...amberCrumbMidi.eventsToNotes(bellPhrase(cell, variant), absolute - span.startBeat));
        cell += 1;
    }
    return notes;
}

function pluckBar(relativeStart: number, absoluteStart: number, barIndex: number): MidiNote[] {
    const pitches = voicingAt(absoluteStart).rhodes;
    const notes = [
        amberCrumbMidi.hit({
            pitch: amberCrumbMidi.entryAt({ values: pitches, index: (barIndex + 1) % pitches.length, label: 'pluck' }),
            beat: relativeStart + 0.75,
            duration: 0.28,
            velocity: 70 + (barIndex % 3) * 4,
        }),
        amberCrumbMidi.hit({
            pitch: amberCrumbMidi.entryAt({ values: pitches, index: barIndex % pitches.length, label: 'pluck' }),
            beat: relativeStart + 2.25,
            duration: 0.36,
            velocity: 74 + (barIndex % 2) * 6,
        }),
    ];
    if (barIndex % 2 === 0) {
        notes.push(
            amberCrumbMidi.hit({
                pitch: amberCrumbMidi.entryAt({ values: pitches, index: 0, label: 'pluck' }),
                beat: relativeStart + 3.5,
                duration: 0.4,
                velocity: 66,
            })
        );
    }
    return notes;
}

function addBassAndRhodes(tracks: AmberCrumbTracks, notesByClipId: NotesByClipId): void {
    amberCrumbMidi.addGroove(
        tracks.ampedRhodes,
        notesByClipId,
        (_barIndex, relativeStart, absoluteStart) => rhodesBar(relativeStart, absoluteStart),
        RHODES_TIMELINE
    );
    const tapeSpan = { startBeat: SECTION.tapeBreak, endBeat: SECTION.finalPocket };
    amberCrumbMidi.addGroove(
        tracks.subBass,
        notesByClipId,
        (barIndex, relativeStart, absoluteStart) => bassBar(relativeStart, absoluteStart, barIndex),
        [
            { name: 'Dusty Pocket', startBeat: SECTION.pocketA, endBeat: SECTION.lanternHook },
            { name: 'Amber Hook', startBeat: SECTION.lanternHook, endBeat: SECTION.tapeBreak },
        ]
    );
    amberCrumbMidi.addClip({
        track: tracks.subBass,
        name: 'Tape Drop',
        startBeat: tapeSpan.startBeat,
        endBeat: tapeSpan.endBeat,
        notes: sustainedRoots(tapeSpan),
        notesByClipId,
    });
    amberCrumbMidi.addGroove(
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
    amberCrumbMidi.addGroove(
        tracks.feltPiano,
        notesByClipId,
        (barIndex, relativeStart, absoluteStart) => upperAnswer(relativeStart, absoluteStart, barIndex),
        [{ name: 'Dusty Pocket', startBeat: SECTION.pocketA, endBeat: SECTION.lanternHook }]
    );
    amberCrumbMidi.addClip({
        track: tracks.feltPiano,
        name: 'Amber Hook',
        startBeat: hookSpan.startBeat,
        endBeat: hookSpan.endBeat,
        notes: melodyBars(HOOK_MELODY, hookSpan),
        notesByClipId,
    });
    amberCrumbMidi.addClip({
        track: tracks.feltPiano,
        name: 'Tape Drop',
        startBeat: tapeSpan.startBeat,
        endBeat: tapeSpan.endBeat,
        notes: chordPhrases(TAPE_REFLECTION, tapeSpan),
        notesByClipId,
    });
    amberCrumbMidi.addGroove(
        tracks.feltPiano,
        notesByClipId,
        (_barIndex, relativeStart, absoluteStart) => repriseAnswer(relativeStart, absoluteStart),
        [{ name: 'Late Night Reprise', startBeat: SECTION.finalPocket, endBeat: SECTION.fadeOutro }]
    );
    amberCrumbMidi.addScoredClip({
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
    amberCrumbMidi.addClip({
        track: tracks.fmBells,
        name: 'Amber Hook',
        startBeat: hookSpan.startBeat,
        endBeat: hookSpan.endBeat,
        notes: bellNotes(hookSpan, 'hook'),
        notesByClipId,
    });
    amberCrumbMidi.addClip({
        track: tracks.fmBells,
        name: 'Late Night Reprise',
        startBeat: repriseSpan.startBeat,
        endBeat: repriseSpan.endBeat,
        notes: bellNotes(repriseSpan, 'reprise'),
        notesByClipId,
    });
    amberCrumbMidi.addGroove(tracks.karplusPluck, notesByClipId, (barIndex, relativeStart, absoluteStart) =>
        pluckBar(relativeStart, absoluteStart, barIndex)
    );
}

function addPianoBellsAndPluck(tracks: AmberCrumbTracks, notesByClipId: NotesByClipId): void {
    addFeltPiano(tracks, notesByClipId);
    addBellsAndPluck(tracks, notesByClipId);
}

function addKeysMidi(tracks: AmberCrumbTracks, notesByClipId: NotesByClipId): void {
    addBassAndRhodes(tracks, notesByClipId);
    addPianoBellsAndPluck(tracks, notesByClipId);
}

function grainPedal(length: number, velocities: readonly [number, number, number]): MidiNote[] {
    const pitches = [50, 57, 64] as const;
    const starts = [0, 0.5, 1] as const;
    const end = length - 0.25;
    return pitches.map((pitch, index) => {
        const start = amberCrumbMidi.entryAt({ values: starts, index, label: 'grain entrance' });
        const velocity = amberCrumbMidi.entryAt({ values: velocities, index, label: 'grain velocity' });
        return amberCrumbMidi.hit({ pitch, beat: start, duration: end - start, velocity });
    });
}

function stutterBars(span: ClipSpan): MidiNote[] {
    return amberCrumbMidi.bars(span, (barIndex, relativeStart) => {
        if (barIndex % 8 !== 7) {
            return [];
        }
        return amberCrumbMidi.eventsToNotes(STUTTER, relativeStart + 2);
    });
}

function addCelloMidi(tracks: AmberCrumbTracks, notesByClipId: NotesByClipId): void {
    const hookSpan = { startBeat: SECTION.lanternHook, endBeat: SECTION.tapeBreak };
    const tapeSpan = { startBeat: SECTION.tapeBreak, endBeat: SECTION.finalPocket };
    const repriseSpan = { startBeat: SECTION.finalPocket, endBeat: SECTION.fadeOutro };
    amberCrumbMidi.addScoredClip({
        track: tracks.celloWarmth,
        name: 'Amber Hook',
        span: hookSpan,
        events: CELLO_HOOK,
        notesByClipId,
    });
    amberCrumbMidi.addScoredClip({
        track: tracks.celloWarmth,
        name: 'Tape Drop',
        span: tapeSpan,
        events: CELLO_TAPE,
        notesByClipId,
    });
    amberCrumbMidi.addScoredClip({
        track: tracks.celloWarmth,
        name: 'Late Night Reprise',
        span: repriseSpan,
        events: CELLO_REPRISE,
        notesByClipId,
    });
}

function addGrainCloudMidi(tracks: AmberCrumbTracks, notesByClipId: NotesByClipId): void {
    const tapeSpan = { startBeat: SECTION.tapeBreak, endBeat: SECTION.finalPocket };
    amberCrumbMidi.addClip({
        track: tracks.grainCloud,
        name: 'Rain on Glass',
        startBeat: SECTION.rainIntro,
        endBeat: SECTION.pocketA,
        notes: grainPedal(SECTION.pocketA - SECTION.rainIntro, [52, 48, 44]),
        notesByClipId,
    });
    amberCrumbMidi.addClip({
        track: tracks.grainCloud,
        name: 'Tape Drop',
        startBeat: tapeSpan.startBeat,
        endBeat: tapeSpan.endBeat,
        notes: grainPedal(tapeSpan.endBeat - tapeSpan.startBeat, [54, 50, 46]),
        notesByClipId,
    });
    amberCrumbMidi.addClip({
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
    amberCrumbMidi.addClip({
        track: tracks.grainStutter,
        name: 'Amber Hook',
        startBeat: hookSpan.startBeat,
        endBeat: hookSpan.endBeat,
        notes: stutterBars(hookSpan),
        notesByClipId,
    });
    amberCrumbMidi.addClip({
        track: tracks.grainStutter,
        name: 'Late Night Reprise',
        startBeat: repriseSpan.startBeat,
        endBeat: repriseSpan.endBeat,
        notes: stutterBars(repriseSpan),
        notesByClipId,
    });
}

function addTextureMidi(tracks: AmberCrumbTracks, notesByClipId: NotesByClipId): void {
    addCelloMidi(tracks, notesByClipId);
    addGrainCloudMidi(tracks, notesByClipId);
    addGrainStutterMidi(tracks, notesByClipId);
}

export function addAmberCrumbHarmony(tracks: AmberCrumbTracks, notesByClipId: NotesByClipId): void {
    addKeysMidi(tracks, notesByClipId);
    addTextureMidi(tracks, notesByClipId);
}
