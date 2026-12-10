import { createAutomationLane, restoreAutomationSnapshot } from '#/modules/Automation/useCases';
import { setMidiStoreState } from '#/modules/MIDI/useCases';

import { addMarkers } from '../../projectTemplates/templateHelpers/addMarkers';
import { addSections } from '../../projectTemplates/templateHelpers/addSections';
import { addSend } from '../../projectTemplates/templateHelpers/addSend';
import { attachSidechainCompressor } from '../../projectTemplates/templateHelpers/attachSidechainCompressor';
import { createBus } from '../../projectTemplates/templateHelpers/createBus';
import { createFolder } from '../../projectTemplates/templateHelpers/createFolder';
import { createInstrumentTrack } from '../../projectTemplates/templateHelpers/createInstrumentTrack';
import { createVca } from '../../projectTemplates/templateHelpers/createVca';
import { finalizeTemplate } from '../../projectTemplates/templateHelpers/finalizeTemplate';
import { initProject } from '../../projectTemplates/templateHelpers/initProject';
import { setChordProgression } from '../../projectTemplates/templateHelpers/setChordProgression';
import { setMasterChain } from '../../projectTemplates/templateHelpers/setMasterChain';
import { applyPreset } from '../demoUtils/applyPreset';
import { createMidiClip } from '../demoUtils/createMidiClip';
import { note } from '../demoUtils/note';

import type { Track } from '#/modules/Arrangement/stores';
import type { MidiNote } from '../../../models/DemoProjectTypes';

const BPM = 132;
const TOTAL_BEATS = 320;
const BEATS_PER_BAR = 4;

const SECTION = {
    intro: 0,
    groove: 32,
    lift: 96,
    breakdown: 128,
    ignition: 160,
    final: 176,
    outro: 272,
    end: TOTAL_BEATS,
} as const;

const PITCH = {
    F1: 29,
    Db2: 37,
    F2: 41,
    Ab2: 44,
    Bb2: 46,
    C3: 48,
    Db3: 49,
    Eb3: 51,
    F3: 53,
    G3: 55,
    Ab3: 56,
    Bb3: 58,
    C4: 60,
    Db4: 61,
    Eb4: 63,
    F4: 65,
    Ab4: 68,
    C5: 72,
    Db5: 73,
    Eb5: 75,
    F5: 77,
} as const;

const DRUM = {
    kick: 36,
    clap: 39,
    closedHat: 42,
    openHat: 46,
    ride: 51,
    shaker: 69,
    rim: 75,
} as const;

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

type SustainedClipInput = {
    track: Track;
    name: string;
    startBeat: number;
    endBeat: number;
    notesByClipId: NotesByClipId;
    writeNotes: (clipLength: number) => MidiNote[];
};

function addSustainedClip(input: SustainedClipInput): void {
    const clip = createMidiClip(input.track.id, input.name, input.startBeat, input.endBeat, input.track.color);
    input.track.clips = [...input.track.clips, clip];
    input.notesByClipId[clip.id] = input.writeNotes(input.endBeat - input.startBeat);
}

function addGrooveClips(
    track: Track,
    name: string,
    ranges: readonly (readonly [number, number])[],
    notesByClipId: NotesByClipId,
    writeBar: (context: BarContext) => MidiNote[]
): void {
    for (const [startBeat, endBeat] of ranges) {
        addBarClip({ track, name, startBeat, endBeat, notesByClipId, writeBar });
    }
}

type AutomationPoint = ReturnType<typeof createAutomationLane>['points'][number];

function automation(
    track: Track,
    parameterId: string,
    parameterName: string,
    minValue: number,
    maxValue: number,
    points: AutomationPoint[]
) {
    return Object.assign(createAutomationLane(track.id, parameterId, parameterName, minValue, maxValue), { points });
}

/**
 * Concrete Pulse — 132 BPM F minor, 80 bars of editable, club-focused techno.
 * Every part is MIDI: no rendered buffers or external samples are required.
 */
export async function createConcretePulseDemo(): Promise<void> {
    const masterTrack = initProject({
        name: 'Concrete Pulse (Demo)',
        bpm: BPM,
        timeSig: [4, 4],
        keyRoot: 5,
        scaleName: 'minor',
        loopEnd: TOTAL_BEATS,
    });

    const reverbBus = createBus({
        name: 'Concrete Hall',
        color: 'oklch(0.48 0.09 280)',
        gain: 0.72,
        devices: [
            {
                type: 'builtin-reverb',
                name: 'Hall',
                params: { 'rev-size': 0.88, 'rev-decay': 4.2, 'rev-damping': 0.3, 'rev-mix': 1 },
            },
        ],
    });
    const delayBeats = 0.75;
    const delayBus = createBus({
        name: 'Dotted Delay',
        color: 'oklch(0.55 0.12 195)',
        gain: 0.68,
        devices: [
            {
                type: 'faust-tape-delay',
                name: 'Dotted Eighth',
                params: { delay: (60 / BPM) * delayBeats, feedback: 0.42, dry_wet: 1 },
            },
        ],
    });
    const parallelDrumBus = createBus({
        name: 'Drum Pressure',
        color: 'oklch(0.55 0.14 35)',
        gain: 0.5,
        devices: [
            {
                type: 'builtin-compressor',
                name: 'Parallel Pressure',
                params: {
                    'comp-auto-makeup': 1,
                    'comp-threshold': -28,
                    'comp-ratio': 8,
                    'comp-attack': 2,
                    'comp-release': 90,
                    'comp-knee': 2,
                    'comp-makeup': 4,
                },
            },
        ],
    });

    const drumFolder = createFolder({ name: 'Drums', color: 'oklch(0.58 0.16 32)', collapsed: false });
    const kick = createInstrumentTrack({
        name: 'Kick',
        parentId: drumFolder.id,
        deviceType: 'builtin-drum-kit',
        deviceName: 'Electronic',
        deviceParams: { kit: 2, level: -0.2 },
        color: 'oklch(0.62 0.19 28)',
        gain: 1,
        pan: 0,
    });
    const clap = createInstrumentTrack({
        name: 'Clap',
        parentId: drumFolder.id,
        deviceType: 'builtin-drum-kit',
        deviceName: 'Electronic',
        deviceParams: { kit: 2, level: -2 },
        color: 'oklch(0.61 0.15 45)',
        gain: 0.86,
        pan: 3,
    });
    const closedHat = createInstrumentTrack({
        name: 'Closed Hat',
        parentId: drumFolder.id,
        deviceType: 'builtin-drum-kit',
        deviceName: 'Electronic',
        deviceParams: { kit: 2, level: -4 },
        color: 'oklch(0.66 0.13 85)',
        gain: 0.72,
        pan: -12,
    });
    const openHat = createInstrumentTrack({
        name: 'Open Hat',
        parentId: drumFolder.id,
        deviceType: 'builtin-drum-kit',
        deviceName: 'Electronic',
        deviceParams: { kit: 2, level: -4.5 },
        color: 'oklch(0.68 0.13 95)',
        gain: 0.62,
        pan: 14,
    });
    const ride = createInstrumentTrack({
        name: 'Ride',
        parentId: drumFolder.id,
        deviceType: 'builtin-drum-kit',
        deviceName: 'Electronic',
        deviceParams: { kit: 2, level: -6 },
        color: 'oklch(0.67 0.11 110)',
        gain: 0.5,
        pan: 20,
    });
    const percussion = createInstrumentTrack({
        name: 'Rim & Shaker',
        parentId: drumFolder.id,
        deviceType: 'builtin-drum-kit',
        deviceName: 'Electronic',
        deviceParams: { kit: 2, level: -5 },
        color: 'oklch(0.61 0.12 65)',
        gain: 0.58,
        pan: -22,
    });

    const bass = createInstrumentTrack({
        name: 'Rolling Bass',
        deviceType: 'builtin-synth',
        deviceName: 'Rolling Mono',
        deviceParams: {
            waveform: 2,
            attack: 0.003,
            decay: 0.18,
            sustain: 0.25,
            release: 0.08,
            filterCutoff: 700,
            filterResonance: 5,
            filterType: 0,
            filterEnvAmount: 1300,
            gain: 0.42,
            subOscLevel: 0.35,
        },
        extraDevices: [
            {
                type: 'builtin-distortion',
                name: 'Bass Grit',
                params: { 'dist-drive': 2.2, 'dist-tone': 1800, 'dist-mix': 0.1 },
            },
            {
                type: 'builtin-eq',
                name: 'Low End Focus',
                params: {
                    'eq-low-gain': 1.5,
                    'eq-low-freq': 65,
                    'eq-low-q': 0.8,
                    'eq-mid-gain': -2,
                    'eq-mid-freq': 260,
                    'eq-mid-q': 1.1,
                    'eq-high-gain': -4,
                    'eq-high-freq': 4800,
                    'eq-high-q': 0.7,
                },
            },
        ],
        color: 'oklch(0.56 0.17 350)',
        gain: 0,
        pan: 0,
    });
    const bassSidechainId = attachSidechainCompressor({
        track: bass,
        name: 'Kick Pocket',
        threshold: -24,
        ratio: 6,
        attack: 2,
        release: 105,
        makeup: 2,
    });

    const melodicFolder = createFolder({ name: 'Sequences & Chords', color: 'oklch(0.54 0.13 195)', collapsed: false });
    const sequence = createInstrumentTrack({
        name: 'Hypnotic Sequence',
        parentId: melodicFolder.id,
        deviceType: 'builtin-synth',
        deviceName: 'Mono Sequence',
        deviceParams: {
            waveform: 1,
            attack: 0.003,
            decay: 0.16,
            sustain: 0.18,
            release: 0.12,
            filterCutoff: 650,
            filterResonance: 7,
            filterType: 0,
            filterEnvAmount: 2400,
            gain: 0.26,
        },
        extraDevices: [
            {
                type: 'builtin-delay',
                name: 'Sequence Echo',
                params: { 'delay-time': (60 / BPM) * 750, 'delay-feedback': 0.38, 'delay-mix': 0.3 },
            },
            {
                type: 'builtin-phaser',
                name: 'Slow Phase',
                params: { 'phaser-rate': 0.16, 'phaser-depth': 0.45, 'phaser-feedback': 0.32, 'phaser-stages': 6 },
            },
        ],
        color: 'oklch(0.62 0.16 185)',
        gain: 0.36,
        pan: -5,
    });
    const dubChords = createInstrumentTrack({
        name: 'Dub Chords',
        parentId: melodicFolder.id,
        deviceType: 'builtin-synth',
        deviceName: 'Dub Stab',
        deviceParams: {
            waveform: 2,
            attack: 0.008,
            decay: 0.4,
            sustain: 0.15,
            release: 0.3,
            filterCutoff: 1800,
            filterResonance: 2.5,
            detune: 7,
            gain: 0.22,
            osc2Waveform: 2,
            osc2Mix: 0.35,
            osc2Detune: -7,
        },
        extraDevices: [
            {
                type: 'builtin-chorus',
                name: 'Chord Width',
                params: { 'chorus-rate': 0.22, 'chorus-depth': 6, 'chorus-feedback': 0.18, 'chorus-mix': 0.3 },
            },
        ],
        color: 'oklch(0.59 0.14 250)',
        gain: 0,
        pan: 8,
    });
    const chordSidechainId = attachSidechainCompressor({
        track: dubChords,
        name: 'Chord Pocket',
        threshold: -22,
        ratio: 3,
        attack: 4,
        release: 150,
        makeup: 1,
    });

    const textureFolder = createFolder({ name: 'Atmosphere & Metal', color: 'oklch(0.5 0.1 285)', collapsed: false });
    const atmosphere = createInstrumentTrack({
        name: 'Warehouse Atmosphere',
        parentId: textureFolder.id,
        deviceType: 'fermenter',
        deviceName: 'Rye Darkness',
        color: 'oklch(0.48 0.1 290)',
        gain: 0.32,
        pan: -10,
    });
    applyPreset(atmosphere, 'fermenter-dark-drone');
    const metal = createInstrumentTrack({
        name: 'Metal Dialogue',
        parentId: textureFolder.id,
        deviceType: 'fermenter',
        deviceName: 'Cookie Sheet',
        color: 'oklch(0.63 0.1 160)',
        gain: 0,
        pan: 24,
    });
    applyPreset(metal, 'fermenter-metallic-perc');

    for (const drum of [kick, clap, closedHat, openHat, ride, percussion]) {
        addSend({ from: drum, to: parallelDrumBus, level: 0.2 });
    }
    addSend({ from: clap, to: reverbBus, level: 0.22 });
    addSend({ from: openHat, to: reverbBus, level: 0.12 });
    addSend({ from: sequence, to: delayBus, level: 0.34 });
    addSend({ from: sequence, to: reverbBus, level: 0.14 });
    addSend({ from: dubChords, to: delayBus, level: 0.28 });
    addSend({ from: dubChords, to: reverbBus, level: 0.38 });
    addSend({ from: atmosphere, to: reverbBus, level: 0.45 });
    addSend({ from: metal, to: delayBus, level: 0.3 });
    addSend({ from: metal, to: reverbBus, level: 0.24 });

    const notesByClipId: NotesByClipId = {};

    addGrooveClips(
        kick,
        'Four on the Floor',
        [
            [0, 128],
            [160, 312],
        ],
        notesByClipId,
        ({ relativeStart }) =>
            Array.from({ length: 4 }, (_, beat) => note(DRUM.kick, relativeStart + beat, 0.22, beat === 0 ? 124 : 116))
    );

    addGrooveClips(
        clap,
        'Backbeat',
        [
            [32, 128],
            [176, 312],
        ],
        notesByClipId,
        ({ relativeStart }) => [
            note(DRUM.clap, relativeStart + 1, 0.18, 102),
            note(DRUM.clap, relativeStart + 3, 0.18, 108),
        ]
    );

    addGrooveClips(
        closedHat,
        'Closed Motion',
        [
            [0, 128],
            [160, 320],
        ],
        notesByClipId,
        ({ relativeStart, barIndex }) => {
            const notes: MidiNote[] = [];
            for (let step = 0; step < 4; step += 0.5) {
                const offbeat = step % 1 !== 0;
                notes.push(note(DRUM.closedHat, relativeStart + step, 0.07, offbeat ? 72 : 48 + (barIndex % 3) * 4));
            }
            return notes;
        }
    );

    addGrooveClips(
        openHat,
        'Offbeat Air',
        [
            [32, 128],
            [176, 312],
        ],
        notesByClipId,
        ({ relativeStart }) => [
            note(DRUM.openHat, relativeStart + 0.5, 0.24, 82),
            note(DRUM.openHat, relativeStart + 1.5, 0.24, 76),
            note(DRUM.openHat, relativeStart + 2.5, 0.24, 84),
            note(DRUM.openHat, relativeStart + 3.5, 0.24, 78),
        ]
    );

    addGrooveClips(
        ride,
        'Ride Lift',
        [
            [96, 128],
            [176, 272],
        ],
        notesByClipId,
        ({ relativeStart, barIndex }) => {
            const notes: MidiNote[] = [];
            for (let step = 0; step < 4; step += 0.5) {
                notes.push(note(DRUM.ride, relativeStart + step, 0.16, 46 + ((barIndex + step * 2) % 4) * 5));
            }
            return notes;
        }
    );

    addGrooveClips(
        percussion,
        'Syncopated Machinery',
        [
            [64, 128],
            [176, 312],
        ],
        notesByClipId,
        ({ relativeStart, barIndex }) => {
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
        }
    );

    addGrooveClips(
        bass,
        'Rolling Offbeats',
        [
            [32, 128],
            [176, 312],
        ],
        notesByClipId,
        ({ relativeStart, barIndex }) => {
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
        }
    );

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
    addGrooveClips(
        sequence,
        'Hypnotic Cells',
        [
            [0, 128],
            [176, 320],
        ],
        notesByClipId,
        ({ relativeStart, barIndex }) => {
            const notes: MidiNote[] = [];
            for (let step = 0; step < 16; step += 1) {
                if ((barIndex % 4 === 0 && step === 13) || (barIndex % 4 === 2 && step === 6)) {
                    continue;
                }
                const octaveLift = barIndex % 8 === 7 && step >= 12 ? 12 : 0;
                notes.push(
                    note(
                        sequencePattern[step]! + octaveLift,
                        relativeStart + step * 0.25,
                        step % 4 === 0 ? 0.22 : 0.16,
                        step % 4 === 0 ? 96 : 68 + ((barIndex + step) % 5) * 4
                    )
                );
            }
            return notes;
        }
    );
    addBarClip({
        track: sequence,
        name: 'Weightless Sequence',
        startBeat: 128,
        endBeat: 176,
        notesByClipId,
        writeBar: ({ relativeStart, barIndex }) => [
            note(sequencePattern[(barIndex * 3) % sequencePattern.length]!, relativeStart + 0.5, 0.6, 56),
            note(sequencePattern[(barIndex * 3 + 5) % sequencePattern.length]!, relativeStart + 2.75, 0.45, 62),
        ],
    });

    const chordVoicings = [
        [PITCH.F3, PITCH.Ab3, PITCH.C4, PITCH.Eb4],
        [PITCH.Db3, PITCH.F3, PITCH.Ab3, PITCH.C4],
        [PITCH.Ab3, PITCH.C4, PITCH.Eb4, PITCH.Ab4],
        [PITCH.Eb3, PITCH.G3, PITCH.Bb3, PITCH.Eb4],
    ] as const;
    addGrooveClips(
        dubChords,
        'Dub Stabs',
        [
            [32, 128],
            [176, 320],
        ],
        notesByClipId,
        ({ relativeStart, absoluteStart }) => {
            const chord = chordVoicings[Math.floor(absoluteStart / 16) % chordVoicings.length]!;
            return [1.5, 3.75].flatMap((step, hitIndex) =>
                chord.map((pitch, pitchIndex) =>
                    note(pitch, relativeStart + step, hitIndex === 0 ? 0.34 : 0.2, 72 - pitchIndex * 3)
                )
            );
        }
    );
    addBarClip({
        track: dubChords,
        name: 'Breakdown Chords',
        startBeat: 128,
        endBeat: 176,
        notesByClipId,
        writeBar: ({ relativeStart, absoluteStart, barIndex }) => {
            if (barIndex % 2 !== 0) {
                return [];
            }
            return chordVoicings[Math.floor(absoluteStart / 16) % chordVoicings.length]!.map((pitch, pitchIndex) =>
                note(pitch, relativeStart, 6.5, 54 - pitchIndex * 3)
            );
        },
    });

    addSustainedClip({
        track: atmosphere,
        name: 'Warehouse Tone',
        startBeat: 0,
        endBeat: TOTAL_BEATS,
        notesByClipId,
        writeNotes: () => {
            const roots = [PITCH.F2, PITCH.Db2, PITCH.F1, PITCH.F2] as const;
            const notes: MidiNote[] = [];
            for (let index = 0; index < 10; index += 1) {
                const root = roots[index % roots.length]!;
                notes.push(note(root, index * 32, 32, 48));
                notes.push(note(root + 19, index * 32 + 4, 28, 34));
            }
            return notes;
        },
    });

    addGrooveClips(
        metal,
        'Metal Answers',
        [
            [64, 128],
            [176, 320],
        ],
        notesByClipId,
        ({ relativeStart, barIndex }) => {
            const pitches = [PITCH.F5, PITCH.Eb5, PITCH.C5, PITCH.Db5] as const;
            return [
                note(pitches[barIndex % pitches.length]!, relativeStart + 0.75, 0.18, 48),
                note(pitches[(barIndex + 2) % pitches.length]!, relativeStart + 2.25, 0.14, 56),
                note(pitches[(barIndex + 1) % pitches.length]!, relativeStart + 3.5, 0.2, 44),
            ];
        }
    );
    addBarClip({
        track: metal,
        name: 'Breakdown Signals',
        startBeat: 128,
        endBeat: 176,
        notesByClipId,
        writeBar: ({ relativeStart, barIndex }) =>
            barIndex % 2 === 0 ? [note(barIndex % 4 === 0 ? PITCH.F5 : PITCH.Eb5, relativeStart + 2.5, 1.2, 48)] : [],
    });

    setMidiStoreState({ notesByClipId, ccByClipId: {}, pitchBendByClipId: {} });

    restoreAutomationSnapshot({
        lanes: [
            automation(sequence, 'filterCutoff', 'Sequence Filter', 120, 12000, [
                { beat: 0, value: 520, curve: 'linear', tension: 0 },
                { beat: 32, value: 900, curve: 'exponential', tension: 0.3 },
                { beat: 96, value: 2800, curve: 'exponential', tension: 0.32 },
                { beat: 124, value: 7200, curve: 'exponential', tension: 0.35 },
                { beat: 128, value: 620, curve: 'step', tension: 0 },
                { beat: 160, value: 760, curve: 'linear', tension: 0 },
                { beat: 172, value: 7800, curve: 'exponential', tension: 0.4 },
                { beat: 176, value: 3600, curve: 'step', tension: 0 },
                { beat: 240, value: 6200, curve: 'smooth', tension: 0.3 },
                { beat: 272, value: 2400, curve: 'linear', tension: 0 },
                { beat: 312, value: 680, curve: 'exponential', tension: 0.3 },
                { beat: 320, value: 480, curve: 'linear', tension: 0 },
            ]),
            automation(sequence, 'gain', 'Sequence Level', 0, 1, [
                { beat: 0, value: 0.36, curve: 'linear', tension: 0 },
                { beat: 96, value: 0.46, curve: 'smooth', tension: 0.25 },
                { beat: 128, value: 0.28, curve: 'linear', tension: 0 },
                { beat: 176, value: 0.5, curve: 'linear', tension: 0 },
                { beat: 304, value: 0.4, curve: 'smooth', tension: 0.25 },
                { beat: 320, value: 0.24, curve: 'linear', tension: 0 },
            ]),
            automation(bass, 'gain', 'Bass Level', 0, 1, [
                { beat: 0, value: 0, curve: 'linear', tension: 0 },
                { beat: 28, value: 0, curve: 'linear', tension: 0 },
                { beat: 32, value: 0.72, curve: 'linear', tension: 0 },
                { beat: 124, value: 0.78, curve: 'smooth', tension: 0.2 },
                { beat: 128, value: 0, curve: 'step', tension: 0 },
                { beat: 172, value: 0, curve: 'linear', tension: 0 },
                { beat: 176, value: 0.82, curve: 'linear', tension: 0 },
                { beat: 304, value: 0.72, curve: 'linear', tension: 0 },
                { beat: 312, value: 0, curve: 'linear', tension: 0 },
                { beat: 320, value: 0, curve: 'linear', tension: 0 },
            ]),
            automation(dubChords, 'gain', 'Chord Level', 0, 1, [
                { beat: 0, value: 0, curve: 'linear', tension: 0 },
                { beat: 32, value: 0.42, curve: 'linear', tension: 0 },
                { beat: 96, value: 0.5, curve: 'smooth', tension: 0.25 },
                { beat: 128, value: 0.46, curve: 'linear', tension: 0 },
                { beat: 176, value: 0.56, curve: 'linear', tension: 0 },
                { beat: 304, value: 0.4, curve: 'smooth', tension: 0.25 },
                { beat: 320, value: 0.2, curve: 'linear', tension: 0 },
            ]),
            automation(atmosphere, 'filterCutoff', 'Warehouse Filter', 200, 10000, [
                { beat: 0, value: 700, curve: 'linear', tension: 0 },
                { beat: 96, value: 1500, curve: 'smooth', tension: 0.25 },
                { beat: 128, value: 2400, curve: 'exponential', tension: 0.3 },
                { beat: 160, value: 4200, curve: 'exponential', tension: 0.35 },
                { beat: 176, value: 1100, curve: 'step', tension: 0 },
                { beat: 272, value: 1600, curve: 'smooth', tension: 0.25 },
                { beat: 320, value: 600, curve: 'linear', tension: 0 },
            ]),
            automation(metal, 'gain', 'Metal Level', 0, 1, [
                { beat: 0, value: 0, curve: 'linear', tension: 0 },
                { beat: 64, value: 0.34, curve: 'linear', tension: 0 },
                { beat: 128, value: 0.26, curve: 'linear', tension: 0 },
                { beat: 176, value: 0.42, curve: 'linear', tension: 0 },
                { beat: 304, value: 0.3, curve: 'smooth', tension: 0.25 },
                { beat: 320, value: 0.12, curve: 'linear', tension: 0 },
            ]),
            automation(delayBus, 'feedback', 'Delay Feedback', 0, 0.85, [
                { beat: 0, value: 0.36, curve: 'linear', tension: 0 },
                { beat: 124, value: 0.58, curve: 'smooth', tension: 0.3 },
                { beat: 128, value: 0.64, curve: 'step', tension: 0 },
                { beat: 172, value: 0.72, curve: 'exponential', tension: 0.3 },
                { beat: 176, value: 0.4, curve: 'step', tension: 0 },
                { beat: 320, value: 0.32, curve: 'linear', tension: 0 },
            ]),
        ],
    });

    addSections([
        { startBeat: SECTION.intro, endBeat: SECTION.groove, name: 'Signal', color: 'oklch(0.5 0.12 185)' },
        { startBeat: SECTION.groove, endBeat: SECTION.lift, name: 'Contact', color: 'oklch(0.56 0.16 32)' },
        { startBeat: SECTION.lift, endBeat: SECTION.breakdown, name: 'Overdrive', color: 'oklch(0.62 0.17 65)' },
        { startBeat: SECTION.breakdown, endBeat: SECTION.ignition, name: 'Weightless', color: 'oklch(0.5 0.1 290)' },
        { startBeat: SECTION.ignition, endBeat: SECTION.final, name: 'Ignition', color: 'oklch(0.62 0.18 25)' },
        { startBeat: SECTION.final, endBeat: SECTION.outro, name: 'Full Circuit', color: 'oklch(0.58 0.17 350)' },
        { startBeat: SECTION.outro, endBeat: SECTION.end, name: 'Decay', color: 'oklch(0.48 0.1 250)' },
    ]);
    addMarkers([
        { beat: SECTION.intro, name: 'Signal' },
        { beat: SECTION.groove, name: 'Bass In' },
        { beat: SECTION.lift, name: 'Ride Lift' },
        { beat: SECTION.breakdown, name: 'Beatless' },
        { beat: SECTION.ignition, name: 'Ignition' },
        { beat: SECTION.final, name: 'Full Circuit' },
        { beat: SECTION.outro, name: 'Decay' },
        { beat: 312, name: 'Last Bar' },
    ]);

    setChordProgression({
        chords: [
            { root: 5, quality: 'min7', duration: 16 },
            { root: 1, quality: 'maj7', duration: 16 },
            { root: 8, quality: 'major', duration: 16 },
            { root: 3, quality: 'major', duration: 16 },
        ],
        repeatUntilBeat: TOTAL_BEATS,
    });
    setMasterChain(masterTrack, 'edm');

    const tracks = [
        masterTrack,
        reverbBus,
        delayBus,
        parallelDrumBus,
        drumFolder,
        kick,
        clap,
        closedHat,
        openHat,
        ride,
        percussion,
        bass,
        melodicFolder,
        sequence,
        dubChords,
        textureFolder,
        atmosphere,
        metal,
    ];

    await finalizeTemplate({
        tracks,
        selectTrackId: sequence.id,
        vcaGroups: [
            createVca({ name: 'Drums VCA', members: [kick, clap, closedHat, openHat, ride, percussion] }),
            createVca({ name: 'Bass VCA', members: [bass] }),
            createVca({ name: 'Music VCA', members: [sequence, dubChords, atmosphere, metal] }),
        ],
        sidechainRoutes: [
            { trigger: kick, target: bass, deviceId: bassSidechainId },
            { trigger: kick, target: dubChords, deviceId: chordSidechainId },
        ],
    });
}
