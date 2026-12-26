import { addSend } from '../../projectTemplates/templateHelpers/addSend';
import { attachSidechainCompressor } from '../../projectTemplates/templateHelpers/attachSidechainCompressor';
import { buildDevice } from '../../projectTemplates/templateHelpers/buildDevice';
import { createFolder } from '../../projectTemplates/templateHelpers/createFolder';
import { createInstrumentTrack } from '../../projectTemplates/templateHelpers/createInstrumentTrack';
import { initProject } from '../../projectTemplates/templateHelpers/initProject';
import { templateDeviceContent } from '../../projectTemplates/templateHelpers/templateDeviceContent';
import { applyPreset } from '../demoUtils/applyPreset';

import { BPM, TOTAL_BEATS } from './amberCrumbConstants';
import { createAmberCrumbBuses } from './createAmberCrumbBuses';

import type { Track } from '#/modules/Arrangement/stores';
import type { AmberCrumbBuses } from './createAmberCrumbBuses';

export type ToasterPadTrack = {
    track: Track;
    padIndex: number;
};

export type AmberCrumbTracks = {
    masterTrack: Track;
    springBus: Track;
    tapeDelayBus: Track;
    dustBus: Track;
    drumsBus: Track;
    keysBus: Track;
    textureBus: Track;
    dustBacteriaDeviceId: string;
    tapeDelayDeviceId: string;
    rhodesGrinderDeviceId: string;
    feltPianoDeviceId: string;
    subSidechainId: string;
    toasterFolder: Track;
    toasterPads: ToasterPadTrack[];
    subBass: Track;
    ampedRhodes: Track;
    feltPiano: Track;
    fmBells: Track;
    karplusPluck: Track;
    celloWarmth: Track;
    grainCloud: Track;
    grainStutter: Track;
    orderedTracks: Track[];
};

const TOASTER_PANS = [0, -6, 14, 18, -10, -12, -16, 8, 16, -20, 20, 10, -14, 22, -8, 12] as const;

function panAt(padIndex: number): number {
    const pan = TOASTER_PANS[padIndex];
    if (pan === undefined) {
        throw new Error(`Amber Crumb is missing a pan for Toaster pad ${padIndex}`);
    }
    return pan;
}

function deviceId(track: Track, type: string, role: string): string {
    const device = track.devices.find((candidate) => candidate.type === type);
    if (device === undefined) {
        throw new Error(`Amber Crumb requires its ${role}`);
    }
    return device.id;
}

function createToasterFolder(buses: AmberCrumbBuses): Pick<AmberCrumbTracks, 'toasterFolder' | 'toasterPads'> {
    const toasterFolder = createFolder({ name: 'Drums — Toaster Kit', color: 'oklch(0.48 0.07 35)', collapsed: false });
    toasterFolder.outputId = buses.drumsBus.id;
    toasterFolder.devices = [
        buildDevice({
            type: 'toaster',
            name: 'Toaster',
            params: { masterGain: 1.1, reverbMix: 0.14, delayMix: 0.06, swing: 0 },
        }),
    ];
    addSend({ from: toasterFolder, to: buses.springBus, level: 0.14 });
    addSend({ from: toasterFolder, to: buses.dustBus, level: 0.22 });
    const padNames = templateDeviceContent.read('createAmberCrumbDemo').toasterPadNames();
    const toasterPads = padNames.slice(0, 16).map((padName, padIndex) => {
        const pad = createInstrumentTrack({
            name: `Toaster ${padName}`,
            parentId: toasterFolder.id,
            deviceType: 'toaster',
            color: `oklch(0.47 0.055 ${25 + padIndex * 24})`,
            gain: 0.62,
            pan: panAt(padIndex),
        });
        pad.devices = [];
        pad.outputId = toasterFolder.id;
        return { track: pad, padIndex };
    });
    if (toasterPads.length !== 16) {
        throw new Error('Amber Crumb requires all 16 Toaster pads');
    }
    return { toasterFolder, toasterPads };
}

function createSubBass(parentId: string, masterId: string): Pick<AmberCrumbTracks, 'subBass' | 'subSidechainId'> {
    const subBass = createInstrumentTrack({
        name: 'Warm Sub Bass',
        parentId,
        deviceType: 'builtin-synth',
        deviceName: 'Warm Sub Bass',
        deviceParams: {
            waveform: 0,
            attack: 0.015,
            decay: 0.18,
            sustain: 0.85,
            release: 0.28,
            filterCutoff: 240,
            filterResonance: 0.2,
            filterType: 0,
            detune: 0,
            gain: 0.42,
            subOscLevel: 0.55,
        },
        color: 'oklch(0.54 0.13 350)',
        gain: 0.72,
        pan: 0,
    });
    subBass.devices = [
        ...subBass.devices,
        buildDevice({
            type: 'builtin-eq',
            name: 'Sub Focus',
            params: {
                'eq-low-gain': 2.5,
                'eq-low-freq': 65,
                'eq-low-q': 0.85,
                'eq-mid-gain': -1.5,
                'eq-mid-freq': 320,
                'eq-mid-q': 1.1,
                'eq-high-gain': -5,
                'eq-high-freq': 3_200,
                'eq-high-q': 0.7,
            },
        }),
    ];
    const subSidechainId = attachSidechainCompressor({
        track: subBass,
        name: 'Kick Duck',
        threshold: -24,
        ratio: 3.5,
        attack: 6,
        release: 130,
    });
    subBass.outputId = masterId;
    return { subBass, subSidechainId };
}

function createAmpedRhodes(
    parentId: string,
    buses: AmberCrumbBuses
): Pick<AmberCrumbTracks, 'ampedRhodes' | 'rhodesGrinderDeviceId'> {
    const ampedRhodes = createInstrumentTrack({
        name: 'Amped Rhodes',
        parentId,
        deviceType: 'faust-rhodes',
        deviceName: 'Amped Rhodes',
        deviceParams: { brightness: 0.32, body_decay: 3.2, bell_decay: 0.08, gain: 0.42 },
        extraDevices: [
            {
                type: 'grinder',
                name: 'Rhodes Amp',
                params: {
                    inputGain: 1.5,
                    channel: 0,
                    gain: 3.4,
                    fat: 1,
                    bright: 0,
                    bass: 5.8,
                    mid: 6.2,
                    treble: 4.4,
                    presence: 3.8,
                    master: 5.5,
                    sagAmount: 0.55,
                    transformerDrive: 0.42,
                    cabDamping: 0.62,
                    coneBreakup: 0.24,
                    roomAmount: 0.22,
                    outputGain: -1.5,
                    outputMix: 0.85,
                    cleanBlend: 0.15,
                },
            },
            {
                type: 'builtin-tremolo',
                name: 'Suitcase Trem',
                params: { 'trem-rate': 3.2, 'trem-depth': 0.26, 'trem-shape': 0 },
            },
        ],
        color: 'oklch(0.68 0.12 75)',
        gain: 0.68,
        pan: -14,
    });
    ampedRhodes.outputId = buses.keysBus.id;
    addSend({ from: ampedRhodes, to: buses.springBus, level: 0.26 });
    addSend({ from: ampedRhodes, to: buses.tapeDelayBus, level: 0.22 });
    addSend({ from: ampedRhodes, to: buses.dustBus, level: 0.24 });
    return { ampedRhodes, rhodesGrinderDeviceId: deviceId(ampedRhodes, 'grinder', 'Rhodes amp') };
}

function createFeltPiano(
    parentId: string,
    buses: AmberCrumbBuses
): Pick<AmberCrumbTracks, 'feltPiano' | 'feltPianoDeviceId'> {
    const feltPiano = createInstrumentTrack({
        name: 'Felt Grand Boule',
        parentId,
        deviceType: 'grand-boule',
        deviceName: 'Felt Grand Boule',
        deviceParams: {
            masterGain: 0.46,
            soundboardSend: 0.68,
            sympatheticSend: 0.32,
            lidPosition: 0.28,
            micPosition: 0,
        },
        color: 'oklch(0.66 0.09 95)',
        gain: 0.62,
        pan: 16,
    });
    feltPiano.outputId = buses.keysBus.id;
    addSend({ from: feltPiano, to: buses.springBus, level: 0.28 });
    addSend({ from: feltPiano, to: buses.tapeDelayBus, level: 0.18 });
    return { feltPiano, feltPianoDeviceId: deviceId(feltPiano, 'grand-boule', 'Felt Grand Boule') };
}

function createFmBells(parentId: string, buses: AmberCrumbBuses): Track {
    const fmBells = createInstrumentTrack({
        name: 'Dusty FM Bells',
        parentId,
        deviceType: 'fermenter',
        deviceName: 'Dusty FM Bells',
        color: 'oklch(0.72 0.1 195)',
        gain: 0.48,
        pan: 22,
    });
    applyPreset(fmBells, 'fermenter-fm-bell');
    fmBells.outputId = buses.keysBus.id;
    addSend({ from: fmBells, to: buses.tapeDelayBus, level: 0.34 });
    addSend({ from: fmBells, to: buses.dustBus, level: 0.2 });
    return fmBells;
}

function createKarplusPluck(parentId: string, buses: AmberCrumbBuses): Track {
    const karplusPluck = createInstrumentTrack({
        name: 'Muted Pluck',
        parentId,
        deviceType: 'fermenter',
        deviceName: 'Muted Pluck',
        color: 'oklch(0.62 0.11 50)',
        gain: 0.5,
        pan: -22,
    });
    applyPreset(karplusPluck, 'fermenter-pluck-lead');
    karplusPluck.devices = [
        ...karplusPluck.devices,
        buildDevice({
            type: 'grinder',
            name: 'Pluck Cab',
            params: {
                inputGain: 0,
                channel: 0,
                gain: 2.2,
                fat: 0,
                bright: 0,
                bass: 4.8,
                mid: 5.5,
                treble: 4.0,
                master: 5.0,
                cabDamping: 0.68,
                roomAmount: 0.18,
                outputGain: -2,
                outputMix: 0.75,
                cleanBlend: 0.25,
            },
        }),
    ];
    karplusPluck.outputId = buses.keysBus.id;
    addSend({ from: karplusPluck, to: buses.springBus, level: 0.22 });
    addSend({ from: karplusPluck, to: buses.tapeDelayBus, level: 0.24 });
    return karplusPluck;
}

function createCelloWarmth(parentId: string, buses: AmberCrumbBuses): Track {
    const celloWarmth = createInstrumentTrack({
        name: 'Cello Warmth',
        parentId,
        deviceType: 'levain',
        deviceName: 'Cello Warmth',
        deviceParams: {
            masterGain: 0.52,
            humanize: 0.44,
            vibratoDepth: 0.18,
            legatoEnabled: 1,
            autoDivisi: 0,
            ensembleTiming: 1,
        },
        color: 'oklch(0.58 0.09 320)',
        gain: 0.58,
        pan: 10,
    });
    celloWarmth.outputId = buses.textureBus.id;
    addSend({ from: celloWarmth, to: buses.springBus, level: 0.28 });
    return celloWarmth;
}

function createGrainCloud(parentId: string, buses: AmberCrumbBuses): Track {
    const grainCloud = createInstrumentTrack({
        name: 'Grain Cloud',
        parentId,
        deviceType: 'fermenter',
        deviceName: 'Grain Cloud',
        color: 'oklch(0.6 0.08 245)',
        gain: 0.44,
        pan: -18,
    });
    applyPreset(grainCloud, 'fermenter-grain-cloud');
    grainCloud.outputId = buses.textureBus.id;
    addSend({ from: grainCloud, to: buses.dustBus, level: 0.32 });
    addSend({ from: grainCloud, to: buses.springBus, level: 0.24 });
    return grainCloud;
}

function createGrainStutter(parentId: string, buses: AmberCrumbBuses): Track {
    const grainStutter = createInstrumentTrack({
        name: 'Grain Stutter',
        parentId,
        deviceType: 'fermenter',
        deviceName: 'Grain Stutter',
        color: 'oklch(0.58 0.09 285)',
        gain: 0.42,
        pan: 20,
    });
    applyPreset(grainStutter, 'fermenter-grain-stutter');
    grainStutter.outputId = buses.textureBus.id;
    addSend({ from: grainStutter, to: buses.tapeDelayBus, level: 0.36 });
    addSend({ from: grainStutter, to: buses.dustBus, level: 0.26 });
    return grainStutter;
}

export function createAmberCrumbTracks(): AmberCrumbTracks {
    const masterTrack = initProject({
        name: 'Amber Crumb',
        bpm: BPM,
        timeSig: [4, 4],
        keyRoot: 2,
        scaleName: 'dorian',
        loopEnd: TOTAL_BEATS,
    });
    const buses = createAmberCrumbBuses();
    const drums = createToasterFolder(buses);
    const keysFolder = createFolder({ name: 'Bass & Keys', color: 'oklch(0.62 0.1 85)', collapsed: false });
    const bass = createSubBass(keysFolder.id, masterTrack.id);
    const rhodes = createAmpedRhodes(keysFolder.id, buses);
    const { feltPiano, feltPianoDeviceId } = createFeltPiano(keysFolder.id, buses);
    const fmBells = createFmBells(keysFolder.id, buses);
    const karplusPluck = createKarplusPluck(keysFolder.id, buses);
    const textureFolder = createFolder({
        name: 'Textures & Strings',
        color: 'oklch(0.56 0.08 270)',
        collapsed: false,
    });
    const celloWarmth = createCelloWarmth(textureFolder.id, buses);
    const grainCloud = createGrainCloud(textureFolder.id, buses);
    const grainStutter = createGrainStutter(textureFolder.id, buses);
    return {
        masterTrack,
        ...buses,
        ...drums,
        ...bass,
        ...rhodes,
        feltPiano,
        feltPianoDeviceId,
        fmBells,
        karplusPluck,
        celloWarmth,
        grainCloud,
        grainStutter,
        orderedTracks: [
            masterTrack,
            buses.springBus,
            buses.tapeDelayBus,
            buses.dustBus,
            buses.drumsBus,
            buses.keysBus,
            buses.textureBus,
            drums.toasterFolder,
            ...drums.toasterPads.map(({ track }) => track),
            keysFolder,
            bass.subBass,
            rhodes.ampedRhodes,
            feltPiano,
            fmBells,
            karplusPluck,
            textureFolder,
            celloWarmth,
            grainCloud,
            grainStutter,
        ],
    };
}
