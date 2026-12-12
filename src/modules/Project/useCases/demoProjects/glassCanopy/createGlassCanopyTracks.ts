import { addSend } from '../../projectTemplates/templateHelpers/addSend';
import { buildDevice } from '../../projectTemplates/templateHelpers/buildDevice';
import { createBus } from '../../projectTemplates/templateHelpers/createBus';
import { createFolder } from '../../projectTemplates/templateHelpers/createFolder';
import { createInstrumentTrack } from '../../projectTemplates/templateHelpers/createInstrumentTrack';
import { initProject } from '../../projectTemplates/templateHelpers/initProject';
import { applyPreset } from '../demoUtils/applyPreset';

import { BPM, TOTAL_BEATS } from './glassCanopyConstants';

import type { Track } from '#/modules/Arrangement/stores';

type StringSectionInstrument = 'violin-1' | 'violin-2' | 'viola' | 'cello' | 'double-bass';

export type LevainPart = {
    track: Track;
    instrumentId: StringSectionInstrument;
};

export type GlassCanopyTracks = {
    masterTrack: Track;
    hallBus: Track;
    cathedralBus: Track;
    delayBus: Track;
    stringsBus: Track;
    windsBus: Track;
    brassBus: Track;
    colorsBus: Track;
    percussionBus: Track;
    levainParts: LevainPart[];
    winds: Track[];
    brass: Track[];
    colors: Track[];
    percussion: Track[];
    atmosphere: Track;
    orderedTracks: Track[];
};

type SynthInput = {
    name: string;
    parentId: string;
    outputId: string;
    pan: number;
    gain: number;
    color: string;
    deviceParams: Record<string, number>;
};

function createSynth(input: SynthInput): Track {
    const track = createInstrumentTrack({
        name: input.name,
        parentId: input.parentId,
        deviceType: 'builtin-synth',
        deviceName: input.name,
        deviceParams: input.deviceParams,
        color: input.color,
        gain: input.gain,
        pan: input.pan,
    });
    track.outputId = input.outputId;
    return track;
}

function createFermenter(input: Omit<SynthInput, 'deviceParams'>, presetId: string): Track {
    const track = createInstrumentTrack({
        name: input.name,
        parentId: input.parentId,
        deviceType: 'fermenter',
        deviceName: input.name,
        color: input.color,
        gain: input.gain,
        pan: input.pan,
    });
    track.outputId = input.outputId;
    applyPreset(track, presetId);
    return track;
}

function createBuses() {
    const hallBus = createBus({
        name: 'Canopy Hall',
        color: 'oklch(0.5 0.08 210)',
        gain: 0.64,
        devices: [
            {
                type: 'builtin-reverb',
                name: 'Canopy Hall',
                params: { 'rev-size': 0.96, 'rev-decay': 5.8, 'rev-damping': 0.24, 'rev-mix': 1 },
            },
        ],
    });
    const cathedralBus = createBus({
        name: 'Cathedral Air',
        color: 'oklch(0.52 0.08 275)',
        gain: 0.45,
        devices: [
            {
                type: 'dutch-oven',
                name: 'Cathedral Air',
                params: {
                    fdn_damping_version: 2,
                    mix: 1,
                    decay: 0.86,
                    damping: 0.28,
                    predelay: 34,
                    size: 0.94,
                    mod_rate: 0.22,
                    mod_depth: 0.32,
                    diffusion: 0.88,
                    high_cut: 10_500,
                    low_cut: 110,
                    width: 1.7,
                    shimmer: 1,
                    shimmer_amount: 0.12,
                },
            },
        ],
    });
    const delayBus = createBus({
        name: 'Dotted Echo',
        color: 'oklch(0.58 0.1 180)',
        gain: 0.5,
        devices: [
            {
                type: 'faust-tape-delay',
                name: 'Dotted Echo',
                params: { delay: (60 / BPM) * 0.75, feedback: 0.3, dry_wet: 1 },
            },
        ],
    });
    const stringsBus = createBus({
        name: 'Strings Bus',
        color: 'oklch(0.58 0.1 325)',
        gain: 0.45,
        devices: [
            {
                type: 'builtin-eq',
                name: 'String Focus',
                params: {
                    'eq-low-gain': -1,
                    'eq-low-freq': 90,
                    'eq-low-q': 0.8,
                    'eq-mid-gain': 0.8,
                    'eq-mid-freq': 2400,
                    'eq-mid-q': 0.8,
                    'eq-high-gain': 1,
                    'eq-high-freq': 10_000,
                    'eq-high-q': 0.6,
                },
            },
        ],
    });
    const windsBus = createBus({
        name: 'Winds Bus',
        color: 'oklch(0.66 0.1 155)',
        gain: 0.58,
        devices: [],
    });
    const brassBus = createBus({
        name: 'Brass Bus',
        color: 'oklch(0.64 0.13 65)',
        gain: 0.5,
        devices: [],
    });
    const colorsBus = createBus({
        name: 'Colors Bus',
        color: 'oklch(0.64 0.1 210)',
        gain: 0.58,
        devices: [],
    });
    const percussionBus = createBus({
        name: 'Percussion Bus',
        color: 'oklch(0.56 0.12 35)',
        gain: 0.54,
        devices: [
            {
                type: 'gluten',
                name: 'Percussion Glue',
                params: {
                    topology: 1,
                    amount: 18,
                    threshold: -20,
                    ratio: 1.5,
                    attack: 40,
                    release: 240,
                    knee: 10,
                    makeup: 0,
                    mix: 1,
                    autoMakeup: 1,
                    autoRelease: 1,
                },
            },
        ],
    });
    return { hallBus, cathedralBus, delayBus, stringsBus, windsBus, brassBus, colorsBus, percussionBus };
}

function createLevainParts(parentId: string, outputId: string): LevainPart[] {
    const specifications = [
        ['Violins I — Theme', 'violin-1', -28, 0.58, 0.34, 0.2],
        ['Violins II — Ribbon Harmony', 'violin-2', -14, 0.52, 0.4, 0.16],
        ['Violins I — High Canopy', 'violin-1', -34, 0.42, 0.46, 0.24],
        ['Violins II — Inner Motion', 'violin-2', -8, 0.45, 0.3, 0.12],
        ['Violas — Warm Sustains', 'viola', 7, 0.54, 0.38, 0.18],
        ['Violas — Forest Pulse', 'viola', 15, 0.44, 0.28, 0.1],
        ['Celli — Lyric Line', 'cello', 23, 0.56, 0.36, 0.2],
        ['Celli — Pulsing Roots', 'cello', 29, 0.46, 0.3, 0.1],
        ['Basses — Deep Foundation', 'double-bass', 34, 0.58, 0.24, 0.08],
        ['Basses — Soft Steps', 'double-bass', 39, 0.42, 0.22, 0.06],
    ] as const;
    return specifications.map(([name, instrumentId, pan, masterGain, humanize, vibratoDepth], index) => {
        const track = createInstrumentTrack({
            name,
            parentId,
            deviceType: 'levain',
            deviceName: name,
            deviceParams: { masterGain, humanize, vibratoDepth, legatoEnabled: 1, autoDivisi: 0, ensembleTiming: 1 },
            color: `oklch(${0.58 + (index % 3) * 0.03} 0.09 ${310 + index * 5})`,
            gain: 0.62,
            pan,
        });
        track.outputId = outputId;
        return { track, instrumentId };
    });
}

function createWinds(parentId: string, outputId: string): Track[] {
    return [
        createSynth({
            name: 'Flute — Morning Calls',
            parentId,
            outputId,
            pan: -22,
            gain: 0.52,
            color: 'oklch(0.7 0.08 170)',
            deviceParams: {
                waveform: 0,
                attack: 0.08,
                release: 0.45,
                filterCutoff: 5200,
                vibratoRate: 4.8,
                vibratoDepth: 8,
                gain: 0.3,
            },
        }),
        createSynth({
            name: 'Oboe — Pastoral Answer',
            parentId,
            outputId,
            pan: -7,
            gain: 0.48,
            color: 'oklch(0.67 0.1 145)',
            deviceParams: { waveform: 1, attack: 0.06, release: 0.4, filterCutoff: 3200, gain: 0.26 },
        }),
        createSynth({
            name: 'Clarinet — Woven Line',
            parentId,
            outputId,
            pan: 12,
            gain: 0.46,
            color: 'oklch(0.63 0.09 125)',
            deviceParams: { waveform: 1, attack: 0.05, release: 0.35, filterCutoff: 2700, gain: 0.24 },
        }),
        createSynth({
            name: 'Bassoon — Woodland Bass',
            parentId,
            outputId,
            pan: 25,
            gain: 0.5,
            color: 'oklch(0.58 0.1 100)',
            deviceParams: { waveform: 2, attack: 0.09, release: 0.5, filterCutoff: 1500, gain: 0.25 },
        }),
    ];
}

function createBrass(parentId: string, outputId: string): Track[] {
    return [
        createSynth({
            name: 'Horns — Open Sky',
            parentId,
            outputId,
            pan: -18,
            gain: 0.46,
            color: 'oklch(0.67 0.12 75)',
            deviceParams: { waveform: 2, attack: 0.12, release: 0.65, filterCutoff: 2800, gain: 0.26 },
        }),
        createSynth({
            name: 'Trumpets — Sunlit Theme',
            parentId,
            outputId,
            pan: 4,
            gain: 0.4,
            color: 'oklch(0.7 0.14 85)',
            deviceParams: { waveform: 2, attack: 0.04, release: 0.4, filterCutoff: 3600, gain: 0.22 },
        }),
        createSynth({
            name: 'Trombones — Warm Swell',
            parentId,
            outputId,
            pan: 19,
            gain: 0.43,
            color: 'oklch(0.63 0.12 55)',
            deviceParams: { waveform: 2, attack: 0.1, release: 0.6, filterCutoff: 2300, gain: 0.24 },
        }),
        createSynth({
            name: 'Tuba — Deep Root',
            parentId,
            outputId,
            pan: 30,
            gain: 0.48,
            color: 'oklch(0.57 0.11 40)',
            deviceParams: { waveform: 1, attack: 0.08, release: 0.6, filterCutoff: 950, gain: 0.28 },
        }),
    ];
}

function createColors(parentId: string, outputId: string): Track[] {
    const piano = createInstrumentTrack({
        name: 'Grand Boule — Piano',
        parentId,
        deviceType: 'grand-boule',
        deviceName: 'Grand Boule',
        deviceParams: {
            masterGain: 0.5,
            soundboardSend: 0.46,
            sympatheticSend: 0.38,
            lidPosition: 0.72,
            micPosition: 1,
        },
        color: 'oklch(0.68 0.1 80)',
        gain: 0.58,
        pan: 10,
    });
    piano.outputId = outputId;
    const harp = createSynth({
        name: 'Concert Harp',
        parentId,
        outputId,
        pan: -25,
        gain: 0.46,
        color: 'oklch(0.7 0.08 105)',
        deviceParams: {
            waveform: 0,
            attack: 0.004,
            decay: 0.8,
            sustain: 0.12,
            release: 1.2,
            filterCutoff: 6500,
            gain: 0.22,
        },
    });
    const celesta = createFermenter(
        {
            name: 'Celesta — Dew',
            parentId,
            outputId,
            pan: 24,
            gain: 0.38,
            color: 'oklch(0.74 0.07 205)',
        },
        'fermenter-fm-bell'
    );
    const choir = createSynth({
        name: 'Choir — Distant Canopy',
        parentId,
        outputId,
        pan: 0,
        gain: 0.35,
        color: 'oklch(0.61 0.07 285)',
        deviceParams: {
            waveform: 1,
            attack: 0.4,
            release: 1.4,
            filterCutoff: 2200,
            detune: 8,
            osc2Waveform: 0,
            osc2Mix: 0.28,
            osc2Detune: -8,
            gain: 0.24,
        },
    });
    const glass = createFermenter(
        { name: 'Glass Bells', parentId, outputId, pan: 32, gain: 0.3, color: 'oklch(0.75 0.07 190)' },
        'fermenter-fm-bell'
    );
    glass.devices = [
        ...glass.devices,
        buildDevice({
            type: 'builtin-chorus',
            name: 'Glass Width',
            params: { 'chorus-rate': 0.16, 'chorus-depth': 7, 'chorus-feedback': 0.18, 'chorus-mix': 0.28 },
        }),
    ];
    const organ = createFermenter(
        { name: 'Pullman Organ — Halo', parentId, outputId, pan: -8, gain: 0.32, color: 'oklch(0.59 0.09 135)' },
        'fermenter-fm-organ'
    );
    return [piano, harp, celesta, choir, glass, organ];
}

function createPercussion(parentId: string, outputId: string): Track[] {
    const timpani = createSynth({
        name: 'Timpani',
        parentId,
        outputId,
        pan: 17,
        gain: 0.54,
        color: 'oklch(0.58 0.13 42)',
        deviceParams: { waveform: 1, attack: 0.005, release: 1.2, filterCutoff: 1500, gain: 0.38 },
    });
    const drums = [
        { name: 'Concert Bass Drum', pan: 0, pitchColor: 30 },
        { name: 'Concert Snare', pan: -12, pitchColor: 45 },
    ].map(({ name, pan, pitchColor }) => {
        const track = createInstrumentTrack({
            name,
            parentId,
            deviceType: 'builtin-drum-kit',
            deviceName: 'Acoustic',
            deviceParams: { kit: 3, level: -3 },
            color: `oklch(0.61 0.11 ${pitchColor})`,
            gain: 0.48,
            pan,
        });
        track.outputId = outputId;
        return track;
    });
    const cymbals = createSynth({
        name: 'Suspended Cymbals',
        parentId,
        outputId,
        pan: 22,
        gain: 0.38,
        color: 'oklch(0.66 0.08 60)',
        deviceParams: {
            waveform: 2,
            attack: 0.01,
            decay: 1.4,
            sustain: 0.08,
            release: 1.8,
            filterCutoff: 8000,
            filterResonance: 2,
            noiseLevel: 0.7,
            gain: 0.2,
        },
    });
    const glockenspiel = createSynth({
        name: 'Glockenspiel & Triangle',
        parentId,
        outputId,
        pan: 28,
        gain: 0.34,
        color: 'oklch(0.74 0.08 90)',
        deviceParams: { waveform: 0, attack: 0.002, release: 1.5, filterCutoff: 8000, gain: 0.2 },
    });
    return [timpani, ...drums, cymbals, glockenspiel];
}

function addTrackSends(tracks: Omit<GlassCanopyTracks, 'orderedTracks'>): void {
    const theme = tracks.levainParts[0]?.track;
    const flute = tracks.winds[0];
    const oboe = tracks.winds[1];
    if (theme === undefined || flute === undefined || oboe === undefined) {
        throw new Error('Glass Canopy requires its theme, flute and oboe sends');
    }
    for (const { track } of tracks.levainParts) {
        addSend({ from: track, to: tracks.hallBus, level: 0.38 });
        addSend({ from: track, to: tracks.cathedralBus, level: 0.18 });
    }
    addSend({ from: theme, to: tracks.delayBus, level: 0.18 });
    for (const track of tracks.winds) {
        addSend({ from: track, to: tracks.hallBus, level: 0.32 });
        addSend({ from: track, to: tracks.cathedralBus, level: 0.16 });
    }
    addSend({ from: flute, to: tracks.delayBus, level: 0.2 });
    addSend({ from: oboe, to: tracks.delayBus, level: 0.16 });
    for (const track of tracks.brass) {
        addSend({ from: track, to: tracks.hallBus, level: 0.3 });
        addSend({ from: track, to: tracks.cathedralBus, level: 0.2 });
    }
    for (const track of tracks.colors) {
        addSend({ from: track, to: tracks.hallBus, level: 0.28 });
    }
    for (const track of [tracks.colors[0], tracks.colors[1], tracks.colors[2], tracks.colors[4]]) {
        if (track !== undefined) {
            addSend({ from: track, to: tracks.delayBus, level: 0.16 });
        }
    }
    for (const track of [tracks.colors[2], tracks.colors[4], tracks.colors[5]]) {
        if (track !== undefined) {
            addSend({ from: track, to: tracks.cathedralBus, level: 0.35 });
        }
    }
    for (const track of tracks.percussion) {
        addSend({ from: track, to: tracks.hallBus, level: 0.18 });
    }
    addSend({ from: tracks.atmosphere, to: tracks.hallBus, level: 0.5 });
    addSend({ from: tracks.atmosphere, to: tracks.cathedralBus, level: 0.35 });
    addSend({ from: tracks.atmosphere, to: tracks.delayBus, level: 0.15 });
}

export function createGlassCanopyTracks(): GlassCanopyTracks {
    const masterTrack = initProject({
        name: 'Glass Canopy (Demo)',
        bpm: BPM,
        timeSig: [4, 4],
        keyRoot: 2,
        scaleName: 'major',
        loopEnd: TOTAL_BEATS,
    });
    const buses = createBuses();
    const stringsFolder = createFolder({ name: 'Levain Strings', color: 'oklch(0.58 0.1 325)', collapsed: false });
    const windsFolder = createFolder({ name: 'Woodwinds', color: 'oklch(0.66 0.1 155)', collapsed: false });
    const brassFolder = createFolder({ name: 'Brass', color: 'oklch(0.64 0.13 65)', collapsed: false });
    const colorsFolder = createFolder({ name: 'Keys & Colors', color: 'oklch(0.64 0.1 210)', collapsed: false });
    const percussionFolder = createFolder({
        name: 'Orchestral Percussion',
        color: 'oklch(0.56 0.12 35)',
        collapsed: false,
    });
    const atmosphereFolder = createFolder({ name: 'Atmosphere', color: 'oklch(0.5 0.08 260)', collapsed: false });
    const levainParts = createLevainParts(stringsFolder.id, buses.stringsBus.id);
    const winds = createWinds(windsFolder.id, buses.windsBus.id);
    const brass = createBrass(brassFolder.id, buses.brassBus.id);
    const colors = createColors(colorsFolder.id, buses.colorsBus.id);
    const percussion = createPercussion(percussionFolder.id, buses.percussionBus.id);
    const atmosphere = createFermenter(
        {
            name: 'Forest Air',
            parentId: atmosphereFolder.id,
            outputId: masterTrack.id,
            pan: -5,
            gain: 0.28,
            color: 'oklch(0.5 0.08 260)',
        },
        'fermenter-ethereal-pad'
    );
    const tracks = {
        masterTrack,
        ...buses,
        levainParts,
        winds,
        brass,
        colors,
        percussion,
        atmosphere,
    };
    addTrackSends(tracks);
    return {
        ...tracks,
        orderedTracks: [
            masterTrack,
            buses.hallBus,
            buses.cathedralBus,
            buses.delayBus,
            buses.stringsBus,
            buses.windsBus,
            buses.brassBus,
            buses.colorsBus,
            buses.percussionBus,
            stringsFolder,
            ...levainParts.map(({ track }) => track),
            windsFolder,
            ...winds,
            brassFolder,
            ...brass,
            colorsFolder,
            ...colors,
            percussionFolder,
            ...percussion,
            atmosphereFolder,
            atmosphere,
        ],
    };
}
