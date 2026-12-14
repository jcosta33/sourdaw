import { setMidiStoreState } from '#/modules/MIDI/useCases';

import { createMidiClip } from '../demoUtils/createMidiClip';
import { note } from '../demoUtils/note';
import { syncArrangement } from '../demoUtils/syncArrangement';

import { ACTIVE_TOASTER_PADS, harmonyAtBeat, SECTION, TOTAL_BEATS } from './amberCrumbConstants';

import type { Track } from '#/modules/Arrangement/stores';
import type { MidiStoreState } from '#/modules/MIDI/stores';
import type { MidiNote } from '../../../models/DemoProjectTypes';
import type { AmberCrumbTracks } from './createAmberCrumbTracks';

type NotesByClipId = MidiStoreState['notesByClipId'];

type ClipSpan = {
    startBeat: number;
    endBeat: number;
};

type ScoredNote = {
    offset: number;
    duration: number;
    pitch: number;
    velocity: number;
};

type ChordVoicing = {
    bass: number;
    rhodes: readonly number[];
    upper: readonly number[];
};

type BarWriter = (barIndex: number, relativeStart: number, absoluteStart: number) => MidiNote[];

const BEATS_PER_BAR = 4;
const REPRISE_RIM_LEAD_IN = SECTION.fadeOutro - BEATS_PER_BAR;
const WARM_FADE_RIM_END = SECTION.end - BEATS_PER_BAR * 2;

const GROOVE = [
    { name: 'Dusty Pocket', startBeat: SECTION.pocketA, endBeat: SECTION.lanternHook },
    { name: 'Amber Hook', startBeat: SECTION.lanternHook, endBeat: SECTION.tapeBreak },
    { name: 'Late Night Reprise', startBeat: SECTION.finalPocket, endBeat: SECTION.fadeOutro },
] as const;

const CLOSED_HAT_BARS = [
    [0, 0.5, 0.75, 1, 1.5, 2, 2.5, 2.75, 3, 3.5],
    [0, 0.5, 1, 1.25, 1.5, 2, 2.5, 3, 3.5],
    [0, 0.5, 0.75, 1, 2, 2.5, 2.75, 3, 3.5],
    [0, 0.5, 1, 1.5, 2, 2.5, 3],
] as const;

const HOOK_MELODY: readonly (readonly ScoredNote[])[] = [
    [
        { offset: 0, duration: 1.5, pitch: 69, velocity: 78 },
        { offset: 2, duration: 1.25, pitch: 72, velocity: 74 },
    ],
    [
        { offset: 0.5, duration: 1, pitch: 76, velocity: 80 },
        { offset: 2, duration: 1.4, pitch: 74, velocity: 76 },
        { offset: 3.5, duration: 0.4, pitch: 72, velocity: 68 },
    ],
    [
        { offset: 0, duration: 1.5, pitch: 71, velocity: 78 },
        { offset: 2, duration: 1.5, pitch: 74, velocity: 74 },
    ],
    [
        { offset: 0.5, duration: 1, pitch: 67, velocity: 70 },
        { offset: 2.5, duration: 1.2, pitch: 71, velocity: 76 },
    ],
    [
        { offset: 0, duration: 2, pitch: 67, velocity: 76 },
        { offset: 2.5, duration: 1.2, pitch: 71, velocity: 72 },
    ],
    [
        { offset: 0, duration: 1.5, pitch: 74, velocity: 80 },
        { offset: 2, duration: 1.5, pitch: 71, velocity: 74 },
    ],
    [
        { offset: 0, duration: 1.5, pitch: 64, velocity: 74 },
        { offset: 2, duration: 1.5, pitch: 67, velocity: 78 },
    ],
    [
        { offset: 0.5, duration: 2, pitch: 72, velocity: 82 },
        { offset: 3, duration: 0.8, pitch: 67, velocity: 70 },
    ],
    [
        { offset: 0, duration: 1, pitch: 72, velocity: 84 },
        { offset: 1.5, duration: 1.4, pitch: 76, velocity: 86 },
        { offset: 3.25, duration: 0.55, pitch: 74, velocity: 72 },
    ],
    [
        { offset: 0.5, duration: 2, pitch: 69, velocity: 78 },
        { offset: 3, duration: 0.8, pitch: 72, velocity: 74 },
    ],
    [
        { offset: 0, duration: 2, pitch: 74, velocity: 82 },
        { offset: 2.5, duration: 1.2, pitch: 71, velocity: 76 },
    ],
    [
        { offset: 0, duration: 1.5, pitch: 67, velocity: 74 },
        { offset: 2, duration: 1, pitch: 71, velocity: 78 },
        { offset: 3.5, duration: 0.4, pitch: 74, velocity: 70 },
    ],
];

const TAPE_REFLECTION: readonly (readonly ScoredNote[])[] = [
    [
        { offset: 0, duration: 3, pitch: 65, velocity: 72 },
        { offset: 3.5, duration: 2, pitch: 69, velocity: 76 },
        { offset: 6, duration: 1.7, pitch: 74, velocity: 70 },
    ],
    [
        { offset: 0.5, duration: 3, pitch: 64, velocity: 74 },
        { offset: 4, duration: 2, pitch: 67, velocity: 70 },
        { offset: 6.5, duration: 1.3, pitch: 72, velocity: 68 },
    ],
    [
        { offset: 0, duration: 3.5, pitch: 62, velocity: 72 },
        { offset: 4, duration: 2, pitch: 65, velocity: 76 },
        { offset: 6.5, duration: 1.3, pitch: 70, velocity: 70 },
    ],
    [
        { offset: 0, duration: 2, pitch: 67, velocity: 74 },
        { offset: 2.5, duration: 2, pitch: 64, velocity: 70 },
        { offset: 5, duration: 2.6, pitch: 73, velocity: 78 },
    ],
];

const FADE_CADENCE: readonly ScoredNote[] = [
    { offset: 0, duration: 6, pitch: 67, velocity: 70 },
    { offset: 2, duration: 5, pitch: 71, velocity: 64 },
    { offset: 8, duration: 7, pitch: 69, velocity: 72 },
    { offset: 12, duration: 3.5, pitch: 67, velocity: 60 },
    { offset: 16, duration: 15.5, pitch: 62, velocity: 74 },
    { offset: 16.25, duration: 15.2, pitch: 65, velocity: 66 },
    { offset: 16.5, duration: 15, pitch: 69, velocity: 68 },
    { offset: 17, duration: 14.5, pitch: 72, velocity: 62 },
    { offset: 20, duration: 11.5, pitch: 76, velocity: 56 },
];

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

function entryAt<TValue>(values: readonly TValue[], index: number, label: string): TValue {
    const value = values[index];
    if (value === undefined) {
        throw new Error(`Amber Crumb is missing ${label} at index ${index}`);
    }
    return value;
}

function hit(pitch: number, beat: number, duration: number, velocity: number): MidiNote {
    return note(pitch, beat, duration, velocity);
}

function drumPitch(padIndex: number): number {
    return 36 + padIndex;
}

function padTrack(tracks: AmberCrumbTracks, padIndex: number): Track {
    const pad = tracks.toasterPads.find((entry) => entry.padIndex === padIndex);
    if (pad === undefined) {
        throw new Error(`Amber Crumb is missing Toaster pad ${padIndex}`);
    }
    return pad.track;
}

function voicingAt(beat: number): ChordVoicing {
    return harmonyAtBeat(beat);
}

function eventsToNotes(events: readonly ScoredNote[], origin: number): MidiNote[] {
    return events.map((event) => hit(event.pitch, origin + event.offset, event.duration, event.velocity));
}

function addClip(
    track: Track,
    name: string,
    startBeat: number,
    endBeat: number,
    notes: readonly MidiNote[],
    notesByClipId: NotesByClipId
): void {
    if (notes.length === 0) {
        throw new Error(`${name} has no Amber Crumb performance`);
    }
    if (startBeat < 0 || endBeat <= startBeat || endBeat > TOTAL_BEATS) {
        throw new Error(`${name} sits outside the Amber Crumb arrangement`);
    }
    const clipLength = endBeat - startBeat;
    for (const midiNote of notes) {
        if (midiNote.startBeat < 0 || midiNote.duration <= 0 || midiNote.startBeat + midiNote.duration > clipLength) {
            throw new Error(`${name} has a note that does not fit its clip`);
        }
    }
    const clip = createMidiClip(track.id, name, startBeat, endBeat, track.color);
    track.clips = [...track.clips, clip];
    notesByClipId[clip.id] = [...notes];
}

function bars(span: ClipSpan, writeBar: BarWriter): MidiNote[] {
    const notes: MidiNote[] = [];
    let barIndex = 0;
    for (let absoluteStart = span.startBeat; absoluteStart < span.endBeat; absoluteStart += BEATS_PER_BAR) {
        notes.push(...writeBar(barIndex, absoluteStart - span.startBeat, absoluteStart));
        barIndex += 1;
    }
    return notes;
}

function addBarSection(
    track: Track,
    name: string,
    span: ClipSpan,
    notesByClipId: NotesByClipId,
    writeBar: BarWriter
): void {
    addClip(track, name, span.startBeat, span.endBeat, bars(span, writeBar), notesByClipId);
}

function addGroove(
    track: Track,
    notesByClipId: NotesByClipId,
    writeBar: BarWriter,
    spans: readonly { name: string; startBeat: number; endBeat: number }[] = GROOVE
): void {
    for (const span of spans) {
        addBarSection(track, span.name, span, notesByClipId, writeBar);
    }
}

function addScoredClip(
    track: Track,
    name: string,
    span: ClipSpan,
    events: readonly ScoredNote[],
    notesByClipId: NotesByClipId
): void {
    addClip(track, name, span.startBeat, span.endBeat, eventsToNotes(events, 0), notesByClipId);
}

function hatVelocity(step: number, barIndex: number): number {
    if (step % 1 === 0) {
        return 66 + (barIndex % 3) * 4;
    }
    if (step % 1 === 0.5) {
        return 50 + (barIndex % 3) * 4;
    }
    return 42 + (barIndex % 2) * 4;
}

function shakerVelocity(step: number, barIndex: number): number {
    if (step % 1 === 0) {
        return 40 + (barIndex % 4) * 2;
    }
    if (step % 1 === 0.5) {
        return 34 + (barIndex % 3) * 2;
    }
    return 28 + (barIndex % 3) * 2;
}

function kickBar(relativeStart: number, barIndex: number): MidiNote[] {
    const pitch = drumPitch(ACTIVE_TOASTER_PADS.kick);
    if (barIndex % 4 === 3) {
        return [
            hit(pitch, relativeStart, 0.22, 112),
            hit(pitch, relativeStart + 0.75, 0.14, 72),
            hit(pitch, relativeStart + 2.5, 0.18, 96),
            hit(pitch, relativeStart + 3.5, 0.16, 102),
        ];
    }
    return [
        hit(pitch, relativeStart, 0.22, 108),
        hit(pitch, relativeStart + 1.75, 0.16, 86),
        hit(pitch, relativeStart + 2.5, 0.2, 98),
    ];
}

function snareBar(relativeStart: number, barIndex: number): MidiNote[] {
    const pitch = drumPitch(ACTIVE_TOASTER_PADS.snare);
    return [
        hit(pitch, relativeStart + 1, 0.2, 92 + (barIndex % 4) * 2),
        hit(pitch, relativeStart + 3, 0.2, 94 + (barIndex % 4) * 2),
        hit(pitch, relativeStart + 1.75, 0.08, 32 + (barIndex % 4) * 3),
        hit(pitch, relativeStart + 3.75, 0.08, 34 + (barIndex % 4) * 3),
    ];
}

function closedHatBar(relativeStart: number, barIndex: number): MidiNote[] {
    const pitch = drumPitch(ACTIVE_TOASTER_PADS.closedHat);
    const steps = entryAt(CLOSED_HAT_BARS, barIndex % CLOSED_HAT_BARS.length, 'closed hat bar');
    return steps.map((step) => hit(pitch, relativeStart + step, 0.08, hatVelocity(step, barIndex)));
}

function sparseHatBar(relativeStart: number, barIndex: number): MidiNote[] {
    if (barIndex < 4) {
        return [];
    }
    const pitch = drumPitch(ACTIVE_TOASTER_PADS.closedHat);
    return [0.5, 1.5, 2.5, 3.5].map((step) => hit(pitch, relativeStart + step, 0.1, 46 + (barIndex % 2) * 8));
}

function openHatBar(relativeStart: number, barIndex: number): MidiNote[] {
    if (barIndex % 2 !== 1) {
        return [];
    }
    return [hit(drumPitch(ACTIVE_TOASTER_PADS.openHat), relativeStart + 3.5, 0.28, 58 + (barIndex % 3) * 5)];
}

function rimBar(relativeStart: number, velocity: number): MidiNote[] {
    const pitch = drumPitch(ACTIVE_TOASTER_PADS.rim);
    return [hit(pitch, relativeStart + 1, 0.16, velocity), hit(pitch, relativeStart + 3, 0.16, velocity)];
}

function lateRimVelocity(absoluteStart: number): number {
    const cycle = Math.floor(absoluteStart / BEATS_PER_BAR) % 4;
    return cycle === 3 ? 56 : 42 + cycle * 4;
}

function shakerBar(relativeStart: number, barIndex: number): MidiNote[] {
    const pitch = drumPitch(ACTIVE_TOASTER_PADS.shaker);
    const notes: MidiNote[] = [];
    for (let stepIndex = 0; stepIndex < 16; stepIndex += 1) {
        const step = stepIndex / 4;
        notes.push(hit(pitch, relativeStart + step, 0.07, shakerVelocity(step, barIndex)));
    }
    return notes;
}

function tomFill(relativeStart: number, barIndex: number): MidiNote[] {
    if (barIndex % 8 !== 7) {
        return [];
    }
    const pitch = drumPitch(ACTIVE_TOASTER_PADS.lowTom);
    return [
        hit(pitch, relativeStart + 2.5, 0.2, 58),
        hit(pitch, relativeStart + 3.25, 0.16, 66),
        hit(pitch, relativeStart + 3.75, 0.12, 74),
    ];
}

function clapBar(relativeStart: number, barIndex: number): MidiNote[] {
    const pitch = drumPitch(ACTIVE_TOASTER_PADS.clap);
    const accent = 62 + (barIndex % 4) * 4;
    if (barIndex % 2 === 0) {
        return [hit(pitch, relativeStart + 2.75, 0.12, accent - 10), hit(pitch, relativeStart + 3, 0.16, accent)];
    }
    return [hit(pitch, relativeStart + 1, 0.16, accent), hit(pitch, relativeStart + 3, 0.16, accent + 4)];
}

function addDrumMidi(tracks: AmberCrumbTracks, notesByClipId: NotesByClipId): void {
    const kick = padTrack(tracks, ACTIVE_TOASTER_PADS.kick);
    addGroove(kick, notesByClipId, (barIndex, relativeStart) => kickBar(relativeStart, barIndex));
    addBarSection(
        kick,
        'Tape Drop',
        { startBeat: SECTION.tapeBreak, endBeat: SECTION.finalPocket },
        notesByClipId,
        (_barIndex, relativeStart) => [hit(drumPitch(ACTIVE_TOASTER_PADS.kick), relativeStart, 0.24, 104)]
    );

    addGroove(padTrack(tracks, ACTIVE_TOASTER_PADS.snare), notesByClipId, (barIndex, relativeStart) =>
        snareBar(relativeStart, barIndex)
    );
    addGroove(padTrack(tracks, ACTIVE_TOASTER_PADS.closedHat), notesByClipId, (barIndex, relativeStart) =>
        closedHatBar(relativeStart, barIndex)
    );
    addBarSection(
        padTrack(tracks, ACTIVE_TOASTER_PADS.closedHat),
        'Tape Drop',
        { startBeat: SECTION.tapeBreak, endBeat: SECTION.finalPocket },
        notesByClipId,
        (barIndex, relativeStart) => sparseHatBar(relativeStart, barIndex)
    );
    addGroove(padTrack(tracks, ACTIVE_TOASTER_PADS.openHat), notesByClipId, (barIndex, relativeStart) =>
        openHatBar(relativeStart, barIndex)
    );

    const rim = padTrack(tracks, ACTIVE_TOASTER_PADS.rim);
    addBarSection(
        rim,
        'Rain on Glass',
        { startBeat: SECTION.rainIntro, endBeat: SECTION.pocketA },
        notesByClipId,
        (_barIndex, relativeStart, absoluteStart) => {
            if (absoluteStart < 12) {
                return [];
            }
            return rimBar(relativeStart, 52 + (Math.floor(absoluteStart / 4) % 3) * 5);
        }
    );
    addBarSection(
        rim,
        'Tape Drop',
        { startBeat: SECTION.tapeBreak, endBeat: SECTION.finalPocket },
        notesByClipId,
        (barIndex, relativeStart) => rimBar(relativeStart, 60 + (barIndex % 3) * 4)
    );
    addBarSection(
        rim,
        'Late Night Reprise',
        { startBeat: SECTION.finalPocket, endBeat: SECTION.fadeOutro },
        notesByClipId,
        (_barIndex, relativeStart, absoluteStart) => {
            if (absoluteStart < REPRISE_RIM_LEAD_IN) {
                return [];
            }
            return rimBar(relativeStart, lateRimVelocity(absoluteStart));
        }
    );
    addBarSection(
        rim,
        'Warm Fade',
        { startBeat: SECTION.fadeOutro, endBeat: SECTION.end },
        notesByClipId,
        (_barIndex, relativeStart, absoluteStart) => {
            if (absoluteStart >= WARM_FADE_RIM_END) {
                return [];
            }
            return rimBar(relativeStart, lateRimVelocity(absoluteStart));
        }
    );

    const shaker = padTrack(tracks, ACTIVE_TOASTER_PADS.shaker);
    addBarSection(
        shaker,
        'Rain on Glass',
        { startBeat: SECTION.rainIntro, endBeat: SECTION.pocketA },
        notesByClipId,
        (barIndex, relativeStart, absoluteStart) => (absoluteStart < 12 ? [] : shakerBar(relativeStart, barIndex))
    );
    addGroove(shaker, notesByClipId, (barIndex, relativeStart) => shakerBar(relativeStart, barIndex), [
        { name: 'Amber Hook', startBeat: SECTION.lanternHook, endBeat: SECTION.tapeBreak },
        { name: 'Tape Drop', startBeat: SECTION.tapeBreak, endBeat: SECTION.finalPocket },
        { name: 'Late Night Reprise', startBeat: SECTION.finalPocket, endBeat: SECTION.fadeOutro },
    ]);
    addGroove(padTrack(tracks, ACTIVE_TOASTER_PADS.lowTom), notesByClipId, (barIndex, relativeStart) =>
        tomFill(relativeStart, barIndex)
    );
    addGroove(
        padTrack(tracks, ACTIVE_TOASTER_PADS.clap),
        notesByClipId,
        (barIndex, relativeStart) => clapBar(relativeStart, barIndex),
        [
            { name: 'Amber Hook', startBeat: SECTION.lanternHook, endBeat: SECTION.tapeBreak },
            { name: 'Late Night Reprise', startBeat: SECTION.finalPocket, endBeat: SECTION.fadeOutro },
        ]
    );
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
        hit(pitch, start + index * 0.02, duration, rhodesVelocity(sectionBeat, index))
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
            hit(root, relativeStart, 0.4, 106),
            hit(root + 7, relativeStart + 0.75, 0.18, 78),
            hit(root + 12, relativeStart + 2.5, 0.35, 96),
            hit(voicingAt(absoluteStart + 4).bass, relativeStart + 3.5, 0.32, 100),
        ];
    }
    const fifth = root + 7;
    const octave = root + 12;
    const pickup = barIndex % 2 === 0 ? fifth : octave;
    const answer = barIndex % 2 === 0 ? octave : fifth;
    return [
        hit(root, relativeStart, 0.45, 104),
        hit(pickup, relativeStart + 1.75, 0.2, 80),
        hit(answer, relativeStart + 2.5, 0.4, 96),
    ];
}

function sustainedRoots(span: ClipSpan): MidiNote[] {
    const notes: MidiNote[] = [];
    for (let beat = span.startBeat; beat < span.endBeat; beat += 8) {
        notes.push(hit(voicingAt(beat).bass, beat - span.startBeat, 7.5, 94));
    }
    return notes;
}

function upperAnswer(relativeStart: number, absoluteStart: number, barIndex: number): MidiNote[] {
    const upper = voicingAt(absoluteStart).upper;
    const pitch = entryAt(upper, barIndex % upper.length, 'upper voice');
    if (barIndex % 2 === 1) {
        return [hit(pitch, relativeStart + 3.5, 0.42, 66 + (barIndex % 3) * 4)];
    }
    return [hit(pitch, relativeStart + 3, 0.9, 66 + (barIndex % 3) * 4)];
}

function repriseAnswer(relativeStart: number, absoluteStart: number): MidiNote[] {
    const upper = voicingAt(absoluteStart).upper;
    return [
        hit(entryAt(upper, 0, 'reprise answer'), relativeStart + 1, 0.8, 72),
        hit(entryAt(upper, upper.length - 1, 'reprise answer'), relativeStart + 3.5, 0.42, 78),
    ];
}

function melodyBars(table: readonly (readonly ScoredNote[])[], span: ClipSpan): MidiNote[] {
    const notes: MidiNote[] = [];
    let barIndex = 0;
    for (let absoluteStart = span.startBeat; absoluteStart < span.endBeat; absoluteStart += BEATS_PER_BAR) {
        notes.push(...eventsToNotes(entryAt(table, barIndex, 'melody bar'), absoluteStart - span.startBeat));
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
        notes.push(...eventsToNotes(entryAt(table, chordIndex, 'phrase'), absolute - span.startBeat));
        chordIndex += 1;
    }
    return notes;
}

function bellNotes(span: ClipSpan, reprise: boolean): MidiNote[] {
    const notes: MidiNote[] = [];
    let cell = 0;
    for (let absolute = span.startBeat; absolute < span.endBeat; absolute += 8) {
        const phrase = BELL_CELL.map((event, index) => {
            const last = index === BELL_CELL.length - 1;
            if (cell % 2 === 1 && last) {
                return { ...event, pitch: 69 };
            }
            if (reprise && index === 2) {
                return { ...event, pitch: 83 };
            }
            return event;
        });
        notes.push(...eventsToNotes(phrase, absolute - span.startBeat));
        cell += 1;
    }
    return notes;
}

function pluckBar(relativeStart: number, absoluteStart: number, barIndex: number): MidiNote[] {
    const pitches = voicingAt(absoluteStart).rhodes;
    const notes = [
        hit(
            entryAt(pitches, (barIndex + 1) % pitches.length, 'pluck'),
            relativeStart + 0.75,
            0.28,
            70 + (barIndex % 3) * 4
        ),
        hit(entryAt(pitches, barIndex % pitches.length, 'pluck'), relativeStart + 2.25, 0.36, 74 + (barIndex % 2) * 6),
    ];
    if (barIndex % 2 === 0) {
        notes.push(hit(entryAt(pitches, 0, 'pluck'), relativeStart + 3.5, 0.4, 66));
    }
    return notes;
}

function addKeysMidi(tracks: AmberCrumbTracks, notesByClipId: NotesByClipId): void {
    const timeline = [
        { name: 'Rain on Glass', startBeat: SECTION.rainIntro, endBeat: SECTION.pocketA },
        { name: 'Dusty Pocket', startBeat: SECTION.pocketA, endBeat: SECTION.lanternHook },
        { name: 'Amber Hook', startBeat: SECTION.lanternHook, endBeat: SECTION.tapeBreak },
        { name: 'Tape Drop', startBeat: SECTION.tapeBreak, endBeat: SECTION.finalPocket },
        { name: 'Late Night Reprise', startBeat: SECTION.finalPocket, endBeat: SECTION.fadeOutro },
        { name: 'Warm Fade', startBeat: SECTION.fadeOutro, endBeat: SECTION.end },
    ] as const;
    addGroove(
        tracks.ampedRhodes,
        notesByClipId,
        (_barIndex, relativeStart, absoluteStart) => rhodesBar(relativeStart, absoluteStart),
        timeline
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
    addClip(tracks.subBass, 'Tape Drop', tapeSpan.startBeat, tapeSpan.endBeat, sustainedRoots(tapeSpan), notesByClipId);
    addGroove(
        tracks.subBass,
        notesByClipId,
        (barIndex, relativeStart, absoluteStart) => bassBar(relativeStart, absoluteStart, barIndex),
        [
            { name: 'Late Night Reprise', startBeat: SECTION.finalPocket, endBeat: SECTION.fadeOutro },
            { name: 'Warm Fade', startBeat: SECTION.fadeOutro, endBeat: SECTION.fadeOutro + 16 },
        ]
    );

    addGroove(
        tracks.feltPiano,
        notesByClipId,
        (barIndex, relativeStart, absoluteStart) => upperAnswer(relativeStart, absoluteStart, barIndex),
        [{ name: 'Dusty Pocket', startBeat: SECTION.pocketA, endBeat: SECTION.lanternHook }]
    );
    const hookSpan = { startBeat: SECTION.lanternHook, endBeat: SECTION.tapeBreak };
    addClip(
        tracks.feltPiano,
        'Amber Hook',
        hookSpan.startBeat,
        hookSpan.endBeat,
        melodyBars(HOOK_MELODY, hookSpan),
        notesByClipId
    );
    addClip(
        tracks.feltPiano,
        'Tape Drop',
        tapeSpan.startBeat,
        tapeSpan.endBeat,
        chordPhrases(TAPE_REFLECTION, tapeSpan),
        notesByClipId
    );
    addGroove(
        tracks.feltPiano,
        notesByClipId,
        (_barIndex, relativeStart, absoluteStart) => repriseAnswer(relativeStart, absoluteStart),
        [{ name: 'Late Night Reprise', startBeat: SECTION.finalPocket, endBeat: SECTION.fadeOutro }]
    );
    addScoredClip(
        tracks.feltPiano,
        'Warm Fade',
        { startBeat: SECTION.fadeOutro, endBeat: SECTION.end },
        FADE_CADENCE,
        notesByClipId
    );

    addClip(
        tracks.fmBells,
        'Amber Hook',
        hookSpan.startBeat,
        hookSpan.endBeat,
        bellNotes(hookSpan, false),
        notesByClipId
    );
    const repriseSpan = { startBeat: SECTION.finalPocket, endBeat: SECTION.fadeOutro };
    addClip(
        tracks.fmBells,
        'Late Night Reprise',
        repriseSpan.startBeat,
        repriseSpan.endBeat,
        bellNotes(repriseSpan, true),
        notesByClipId
    );
    addGroove(tracks.karplusPluck, notesByClipId, (barIndex, relativeStart, absoluteStart) =>
        pluckBar(relativeStart, absoluteStart, barIndex)
    );
}

function grainPedal(length: number, velocities: readonly [number, number, number]): MidiNote[] {
    const pitches = [50, 57, 64] as const;
    const starts = [0, 0.5, 1] as const;
    const end = length - 0.25;
    return pitches.map((pitch, index) => {
        const start = entryAt(starts, index, 'grain entrance');
        return hit(pitch, start, end - start, entryAt(velocities, index, 'grain velocity'));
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

function addTextureMidi(tracks: AmberCrumbTracks, notesByClipId: NotesByClipId): void {
    const hookSpan = { startBeat: SECTION.lanternHook, endBeat: SECTION.tapeBreak };
    const tapeSpan = { startBeat: SECTION.tapeBreak, endBeat: SECTION.finalPocket };
    const repriseSpan = { startBeat: SECTION.finalPocket, endBeat: SECTION.fadeOutro };
    addScoredClip(tracks.celloWarmth, 'Amber Hook', hookSpan, CELLO_HOOK, notesByClipId);
    addScoredClip(tracks.celloWarmth, 'Tape Drop', tapeSpan, CELLO_TAPE, notesByClipId);
    addScoredClip(tracks.celloWarmth, 'Late Night Reprise', repriseSpan, CELLO_REPRISE, notesByClipId);

    addClip(
        tracks.grainCloud,
        'Rain on Glass',
        SECTION.rainIntro,
        SECTION.pocketA,
        grainPedal(SECTION.pocketA - SECTION.rainIntro, [52, 48, 44]),
        notesByClipId
    );
    addClip(
        tracks.grainCloud,
        'Tape Drop',
        tapeSpan.startBeat,
        tapeSpan.endBeat,
        grainPedal(tapeSpan.endBeat - tapeSpan.startBeat, [54, 50, 46]),
        notesByClipId
    );
    addClip(
        tracks.grainCloud,
        'Warm Fade',
        SECTION.fadeOutro,
        SECTION.end,
        grainPedal(SECTION.end - SECTION.fadeOutro, [46, 44, 42]),
        notesByClipId
    );

    addClip(
        tracks.grainStutter,
        'Amber Hook',
        hookSpan.startBeat,
        hookSpan.endBeat,
        stutterBars(hookSpan),
        notesByClipId
    );
    addClip(
        tracks.grainStutter,
        'Late Night Reprise',
        repriseSpan.startBeat,
        repriseSpan.endBeat,
        stutterBars(repriseSpan),
        notesByClipId
    );
}

export function addAmberCrumbMidi(tracks: AmberCrumbTracks): void {
    const notesByClipId: NotesByClipId = {};
    addDrumMidi(tracks, notesByClipId);
    addKeysMidi(tracks, notesByClipId);
    addTextureMidi(tracks, notesByClipId);
    setMidiStoreState({ notesByClipId, ccByClipId: {}, pitchBendByClipId: {} });
    syncArrangement(tracks.orderedTracks);
}
