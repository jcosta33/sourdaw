import { addSend } from '../../projectTemplates/templateHelpers/addSend';
import { attachSidechainCompressor } from '../../projectTemplates/templateHelpers/attachSidechainCompressor';
import { createBus } from '../../projectTemplates/templateHelpers/createBus';
import { createFolder } from '../../projectTemplates/templateHelpers/createFolder';
import { createInstrumentTrack } from '../../projectTemplates/templateHelpers/createInstrumentTrack';
import { initProject } from '../../projectTemplates/templateHelpers/initProject';
import { applyPreset } from '../demoUtils/applyPreset';

import { BPM, TOTAL_BEATS } from './concretePulseConstants';
import { createConcretePulseShowcase } from './createConcretePulseShowcase';

import type { Track } from '#/modules/Arrangement/stores';
import type { ConcretePulseShowcaseTracks } from './createConcretePulseShowcase';

type ConcretePulseCoreTracks = {
    masterTrack: Track;
    reverbBus: Track;
    delayBus: Track;
    parallelDrumBus: Track;
    drumFolder: Track;
    kick: Track;
    clap: Track;
    closedHat: Track;
    openHat: Track;
    cowbell: Track;
    percussion: Track;
    bass: Track;
    bassSidechainId: string;
    melodicFolder: Track;
    sequence: Track;
    dubChords: Track;
    chordSidechainId: string;
    textureFolder: Track;
    atmosphere: Track;
    metal: Track;
};

export type ConcretePulseTracks = ConcretePulseCoreTracks & ConcretePulseShowcaseTracks;

type BusTracks = Pick<ConcretePulseTracks, 'reverbBus' | 'delayBus' | 'parallelDrumBus'>;
type DrumTracks = Pick<
    ConcretePulseTracks,
    'drumFolder' | 'kick' | 'clap' | 'closedHat' | 'openHat' | 'cowbell' | 'percussion'
>;
type BassTrack = Pick<ConcretePulseTracks, 'bass' | 'bassSidechainId'>;
type MelodicTracks = Pick<ConcretePulseTracks, 'melodicFolder' | 'sequence' | 'dubChords' | 'chordSidechainId'>;
type TextureTracks = Pick<ConcretePulseTracks, 'textureFolder' | 'atmosphere' | 'metal'>;

function createBuses(): BusTracks {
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
    return { reverbBus, delayBus, parallelDrumBus };
}

function createDrumTracks(): DrumTracks {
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
    const cowbell = createInstrumentTrack({
        name: 'Cowbell',
        parentId: drumFolder.id,
        deviceType: 'builtin-drum-kit',
        deviceName: '808 Cowbell',
        deviceParams: { kit: 0, level: -6 },
        color: 'oklch(0.67 0.11 110)',
        gain: 0.5,
        pan: 20,
    });
    const percussion = createInstrumentTrack({
        name: 'Rim & Shaker',
        parentId: drumFolder.id,
        deviceType: 'builtin-drum-kit',
        deviceName: '808 Rim & Shaker',
        deviceParams: { kit: 0, level: -5 },
        color: 'oklch(0.61 0.12 65)',
        gain: 0.58,
        pan: -22,
    });
    return { drumFolder, kick, clap, closedHat, openHat, cowbell, percussion };
}

function createBassTrack(): BassTrack {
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
    return { bass, bassSidechainId };
}

function createSequenceTrack(parentId: string): Track {
    return createInstrumentTrack({
        name: 'Hypnotic Sequence',
        parentId,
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
}

function createDubChordsTrack(parentId: string): Pick<ConcretePulseTracks, 'dubChords' | 'chordSidechainId'> {
    const dubChords = createInstrumentTrack({
        name: 'Dub Chords',
        parentId,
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
    return { dubChords, chordSidechainId };
}

function createMelodicTracks(): MelodicTracks {
    const melodicFolder = createFolder({ name: 'Sequences & Chords', color: 'oklch(0.54 0.13 195)', collapsed: false });
    const sequence = createSequenceTrack(melodicFolder.id);
    const chords = createDubChordsTrack(melodicFolder.id);
    return { melodicFolder, sequence, ...chords };
}

function createTextureTracks(): TextureTracks {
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
    return { textureFolder, atmosphere, metal };
}

function addTrackSends(tracks: ConcretePulseTracks): void {
    const drums = [tracks.kick, tracks.clap, tracks.closedHat, tracks.openHat, tracks.cowbell, tracks.percussion];
    for (const drum of drums) {
        addSend({ from: drum, to: tracks.parallelDrumBus, level: 0.2 });
    }
    addSend({ from: tracks.clap, to: tracks.reverbBus, level: 0.22 });
    addSend({ from: tracks.openHat, to: tracks.reverbBus, level: 0.12 });
    addSend({ from: tracks.sequence, to: tracks.delayBus, level: 0.34 });
    addSend({ from: tracks.sequence, to: tracks.reverbBus, level: 0.14 });
    addSend({ from: tracks.dubChords, to: tracks.delayBus, level: 0.28 });
    addSend({ from: tracks.dubChords, to: tracks.reverbBus, level: 0.38 });
    addSend({ from: tracks.atmosphere, to: tracks.reverbBus, level: 0.45 });
    addSend({ from: tracks.metal, to: tracks.delayBus, level: 0.3 });
    addSend({ from: tracks.metal, to: tracks.reverbBus, level: 0.24 });
    addSend({ from: tracks.sequence, to: tracks.proofBus, level: 0.12 });
    addSend({ from: tracks.atmosphere, to: tracks.proofBus, level: 0.2 });
    addSend({ from: tracks.glassBells, to: tracks.delayBus, level: 0.24 });
    addSend({ from: tracks.naanSitar, to: tracks.delayBus, level: 0.2 });
    addSend({ from: tracks.grandBoulePiano, to: tracks.delayBus, level: 0.18 });
}

export function createConcretePulseTracks(): ConcretePulseTracks {
    const masterTrack = initProject({
        name: 'Concrete Pulse (Demo)',
        bpm: BPM,
        timeSig: [4, 4],
        keyRoot: 5,
        scaleName: 'minor',
        loopEnd: TOTAL_BEATS,
    });
    const tracks: ConcretePulseTracks = {
        masterTrack,
        ...createBuses(),
        ...createDrumTracks(),
        ...createBassTrack(),
        ...createMelodicTracks(),
        ...createTextureTracks(),
        ...createConcretePulseShowcase(),
    };
    addTrackSends(tracks);
    return tracks;
}
