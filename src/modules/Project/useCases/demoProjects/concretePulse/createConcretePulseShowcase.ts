import { addSend } from '../../projectTemplates/templateHelpers/addSend';
import { attachSidechainCompressor } from '../../projectTemplates/templateHelpers/attachSidechainCompressor';
import { buildDevice } from '../../projectTemplates/templateHelpers/buildDevice';
import { createBus } from '../../projectTemplates/templateHelpers/createBus';
import { createFolder } from '../../projectTemplates/templateHelpers/createFolder';
import { createInstrumentTrack } from '../../projectTemplates/templateHelpers/createInstrumentTrack';
import { templateDeviceContent } from '../../projectTemplates/templateHelpers/templateDeviceContent';
import { applyPreset } from '../demoUtils/applyPreset';

import type { Track } from '#/modules/Arrangement/stores';

export type ConcretePulseShowcaseTracks = {
    proofBus: Track;
    toasterFolder: Track;
    toasterPads: Track[];
    showcaseFolder: Track;
    subHarmonics: Track;
    subSidechainId: string;
    glassBells: Track;
    naanSitar: Track;
    pullmanOrgan: Track;
    levainStrings: Track;
    stringsSidechainId: string;
    grandBoulePiano: Track;
};

function createProofBus(): Track {
    return createBus({
        name: 'Proof Chamber',
        color: 'oklch(0.5 0.08 305)',
        gain: 0.58,
        devices: [
            {
                type: 'dutch-oven',
                name: 'Proof Chamber',
                params: {
                    fdn_damping_version: 2,
                    mix: 1,
                    decay: 0.78,
                    damping: 0.32,
                    predelay: 28,
                    size: 0.88,
                    mod_rate: 0.35,
                    mod_depth: 0.45,
                    diffusion: 0.82,
                    high_cut: 9500,
                    low_cut: 120,
                    width: 1.6,
                    shimmer: 1,
                    shimmer_amount: 0.18,
                },
            },
        ],
    });
}

function createToasterTracks(): Pick<ConcretePulseShowcaseTracks, 'toasterFolder' | 'toasterPads'> {
    const toasterFolder = createFolder({ name: 'Toaster Kit', color: 'oklch(0.46 0.07 255)', collapsed: false });
    toasterFolder.devices = [
        buildDevice({
            type: 'toaster',
            name: 'Toaster',
            params: { masterGain: 1.15, reverbMix: 0.16, delayMix: 0.08, swing: 0.04 },
        }),
    ];
    const padNames = templateDeviceContent.read('createConcretePulseDemo').defaultPadNames();
    const toasterPads = padNames.slice(0, 16).map((padName, index) => {
        const pad = createInstrumentTrack({
            name: `Toaster ${padName}`,
            parentId: toasterFolder.id,
            deviceType: 'toaster',
            color: `oklch(0.46 0.055 ${20 + index * 20})`,
            gain: 0.55,
            pan: ((index % 5) - 2) * 8,
        });
        pad.devices = [];
        pad.outputId = toasterFolder.id;
        return pad;
    });
    if (toasterPads.length !== 16) {
        throw new Error('Concrete Pulse requires all 16 Toaster pads');
    }
    return { toasterFolder, toasterPads };
}

type FermenterInput = {
    name: string;
    parentId: string;
    presetId: string;
    color: string;
    gain: number;
    pan: number;
};

function createFermenter(input: FermenterInput): Track {
    const track = createInstrumentTrack({
        name: input.name,
        parentId: input.parentId,
        deviceType: 'fermenter',
        deviceName: input.name,
        color: input.color,
        gain: input.gain,
        pan: input.pan,
    });
    applyPreset(track, input.presetId);
    return track;
}

function createSubHarmonics(parentId: string): Pick<ConcretePulseShowcaseTracks, 'subHarmonics' | 'subSidechainId'> {
    const subHarmonics = createFermenter({
        name: 'Sub Harmonics',
        parentId,
        presetId: 'fermenter-reese-bass',
        color: 'oklch(0.52 0.16 345)',
        gain: 0,
        pan: 0,
    });
    subHarmonics.devices = [
        ...subHarmonics.devices,
        buildDevice({
            type: 'builtin-eq',
            name: 'Reese Pocket',
            params: {
                'eq-low-gain': 1.8,
                'eq-low-freq': 85,
                'eq-low-q': 0.9,
                'eq-mid-gain': -2,
                'eq-mid-freq': 280,
                'eq-mid-q': 1.2,
                'eq-high-gain': -2,
                'eq-high-freq': 4200,
                'eq-high-q': 0.8,
            },
        }),
    ];
    const subSidechainId = attachSidechainCompressor({
        track: subHarmonics,
        name: 'Sub Pocket',
        threshold: -25,
        ratio: 4,
        attack: 4,
        release: 140,
        makeup: 1,
    });
    return { subHarmonics, subSidechainId };
}

function createGlassBells(parentId: string): Pick<ConcretePulseShowcaseTracks, 'glassBells'> {
    const glassBells = createFermenter({
        name: 'Glass Bells',
        parentId,
        presetId: 'fermenter-fm-bell',
        color: 'oklch(0.7 0.1 190)',
        gain: 0.18,
        pan: 24,
    });
    glassBells.devices = [
        ...glassBells.devices,
        buildDevice({
            type: 'builtin-chorus',
            name: 'Glass Width',
            params: { 'chorus-rate': 0.2, 'chorus-depth': 8, 'chorus-feedback': 0.2, 'chorus-mix': 0.34 },
        }),
    ];
    return { glassBells };
}

function createNaanSitar(parentId: string): Pick<ConcretePulseShowcaseTracks, 'naanSitar'> {
    const naanSitar = createFermenter({
        name: 'Naan Sitar',
        parentId,
        presetId: 'fermenter-sitar',
        color: 'oklch(0.66 0.15 55)',
        gain: 0,
        pan: -12,
    });
    naanSitar.devices = [
        ...naanSitar.devices,
        buildDevice({
            type: 'builtin-delay',
            name: 'Sitar Echo',
            params: { 'delay-time': 340, 'delay-feedback': 0.34, 'delay-mix': 0.22 },
        }),
    ];
    return { naanSitar };
}

function createPullmanOrgan(parentId: string): Pick<ConcretePulseShowcaseTracks, 'pullmanOrgan'> {
    const pullmanOrgan = createFermenter({
        name: 'Pullman Organ',
        parentId,
        presetId: 'fermenter-fm-organ',
        color: 'oklch(0.6 0.12 130)',
        gain: 0,
        pan: -20,
    });
    pullmanOrgan.devices = [
        ...pullmanOrgan.devices,
        buildDevice({
            type: 'builtin-phaser',
            name: 'Pullman Motion',
            params: { 'phaser-rate': 0.12, 'phaser-depth': 0.4, 'phaser-feedback': 0.3, 'phaser-stages': 6 },
        }),
    ];
    return { pullmanOrgan };
}

function createLevainStrings(
    parentId: string
): Pick<ConcretePulseShowcaseTracks, 'levainStrings' | 'stringsSidechainId'> {
    const levainStrings = createInstrumentTrack({
        name: 'Levain Strings',
        parentId,
        deviceType: 'levain',
        deviceName: 'Levain Strings',
        deviceParams: {
            masterGain: 0.8,
            humanize: 0.38,
            vibratoDepth: 0.16,
            legatoEnabled: 1,
            autoDivisi: 0,
            ensembleTiming: 1,
        },
        color: 'oklch(0.62 0.1 315)',
        gain: 0,
        pan: 10,
    });
    levainStrings.followChordTrack = true;
    const stringsSidechainId = attachSidechainCompressor({
        track: levainStrings,
        name: 'Strings Pocket',
        threshold: -23,
        ratio: 2.5,
        attack: 12,
        release: 220,
        makeup: 1,
    });
    return { levainStrings, stringsSidechainId };
}

function createGrandBoulePiano(parentId: string): Pick<ConcretePulseShowcaseTracks, 'grandBoulePiano'> {
    const grandBoulePiano = createInstrumentTrack({
        name: 'Grand Boule Piano',
        parentId,
        deviceType: 'grand-boule',
        deviceName: 'Grand Boule',
        deviceParams: {
            masterGain: 0.55,
            soundboardSend: 0.4,
            sympatheticSend: 0.32,
            lidPosition: 0.6,
            micPosition: 1,
        },
        color: 'oklch(0.64 0.13 80)',
        gain: 0.5,
        pan: 18,
    });
    grandBoulePiano.devices = [
        ...grandBoulePiano.devices,
        buildDevice({
            type: 'builtin-autopan',
            name: 'Piano Orbit',
            params: { 'autopan-rate': 0.18, 'autopan-depth': 0.7 },
        }),
    ];
    return { grandBoulePiano };
}

function createShowcaseInstruments(): Omit<ConcretePulseShowcaseTracks, 'proofBus' | 'toasterFolder' | 'toasterPads'> {
    const showcaseFolder = createFolder({
        name: 'Showcase Instruments',
        color: 'oklch(0.55 0.12 215)',
        collapsed: false,
    });
    return {
        showcaseFolder,
        ...createSubHarmonics(showcaseFolder.id),
        ...createGlassBells(showcaseFolder.id),
        ...createNaanSitar(showcaseFolder.id),
        ...createPullmanOrgan(showcaseFolder.id),
        ...createLevainStrings(showcaseFolder.id),
        ...createGrandBoulePiano(showcaseFolder.id),
    };
}

export function createConcretePulseShowcase(): ConcretePulseShowcaseTracks {
    const tracks = {
        proofBus: createProofBus(),
        ...createToasterTracks(),
        ...createShowcaseInstruments(),
    };
    for (const pad of tracks.toasterPads) {
        addSend({ from: pad, to: tracks.proofBus, level: 0.08 });
    }
    addSend({ from: tracks.glassBells, to: tracks.proofBus, level: 0.42 });
    addSend({ from: tracks.naanSitar, to: tracks.proofBus, level: 0.24 });
    addSend({ from: tracks.pullmanOrgan, to: tracks.proofBus, level: 0.2 });
    addSend({ from: tracks.levainStrings, to: tracks.proofBus, level: 0.34 });
    addSend({ from: tracks.grandBoulePiano, to: tracks.proofBus, level: 0.3 });
    return tracks;
}
