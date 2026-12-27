import { createBus } from '../../projectTemplates/templateHelpers/createBus';

import { BPM } from './amberCrumbConstants';

import type { Track } from '#/modules/Arrangement/stores';

export type AmberCrumbBuses = {
    springBus: Track;
    tapeDelayBus: Track;
    dustBus: Track;
    drumsBus: Track;
    keysBus: Track;
    textureBus: Track;
    dustBacteriaDeviceId: string;
    tapeDelayDeviceId: string;
};

function createSpringRoom(): Track {
    return createBus({
        name: 'Spring Room',
        color: 'oklch(0.54 0.08 55)',
        gain: 0.56,
        devices: [{ type: 'faust-spring-reverb', name: 'Spring Room', params: {} }],
    });
}

function createTapeEcho(): Track {
    return createBus({
        name: 'Tape Echo',
        color: 'oklch(0.56 0.09 185)',
        gain: 0.48,
        devices: [
            {
                type: 'faust-tape-delay',
                name: 'Tape Echo',
                params: { delay: (60 / BPM) * 0.75, feedback: 0.46, dry_wet: 1 },
            },
        ],
    });
}

function bacteriaBand(bandIndex: number, params: Record<string, number>): Record<string, number> {
    const prefixed: Record<string, number> = {};
    for (const [key, value] of Object.entries(params)) {
        prefixed[`band${bandIndex}_${key}`] = value;
    }
    return prefixed;
}

function dustBacteriaBands(): Record<string, number> {
    return {
        ...bacteriaBand(0, {
            distortionEnabled: 1,
            distortionMode: 0,
            drive: 18,
            lofiEnabled: 1,
            lofiAmount: 16,
            filterEnabled: 1,
            filterCutoff: 5_800,
            filterResonance: 0.2,
        }),
        ...bacteriaBand(1, {
            distortionEnabled: 1,
            distortionMode: 4,
            drive: 34,
            lofiEnabled: 1,
            lofiAmount: 38,
            bitDepth: 12,
            sampleRateReduce: 2,
            filterEnabled: 1,
            filterCutoff: 5_800,
            filterResonance: 0.25,
        }),
        ...bacteriaBand(2, {
            distortionEnabled: 1,
            distortionMode: 4,
            drive: 24,
            lofiEnabled: 1,
            lofiAmount: 42,
            bitDepth: 12,
            sampleRateReduce: 2,
            filterEnabled: 1,
            filterCutoff: 5_800,
            filterResonance: 0.25,
        }),
    };
}

function createDustBus(): Track {
    return createBus({
        name: 'Dust Bus',
        color: 'oklch(0.48 0.09 35)',
        gain: 0.52,
        devices: [
            {
                type: 'bacteria',
                name: 'Bacteria Dust',
                params: {
                    globalRouting: 1,
                    mix: 0.72,
                    bandCount: 3,
                    crossoverFreq1: 220,
                    crossoverFreq2: 2_600,
                    ...dustBacteriaBands(),
                },
            },
            {
                type: 'builtin-eq',
                name: 'Dust Tilt',
                params: {
                    'eq-low-gain': -2,
                    'eq-low-freq': 120,
                    'eq-low-q': 0.8,
                    'eq-mid-gain': 1,
                    'eq-mid-freq': 1_200,
                    'eq-mid-q': 0.9,
                    'eq-high-gain': -4.5,
                    'eq-high-freq': 6_800,
                    'eq-high-q': 0.7,
                },
            },
        ],
    });
}

function drumsBacteriaBands(): Record<string, number> {
    return {
        ...bacteriaBand(0, {
            distortionEnabled: 1,
            distortionMode: 0,
            drive: 20,
            lofiEnabled: 1,
            lofiAmount: 12,
            filterEnabled: 1,
            filterCutoff: 9_200,
        }),
        ...bacteriaBand(1, {
            distortionEnabled: 1,
            distortionMode: 0,
            drive: 26,
            lofiEnabled: 1,
            lofiAmount: 22,
            filterEnabled: 1,
            filterCutoff: 9_200,
        }),
    };
}

function createDrumsBus(): Track {
    return createBus({
        name: 'Drums Bus',
        color: 'oklch(0.52 0.11 30)',
        gain: 0.68,
        devices: [
            {
                type: 'gluten',
                name: 'Drum Glue',
                params: {
                    topology: 0,
                    amount: 36,
                    threshold: -18,
                    ratio: 2.5,
                    attack: 18,
                    release: 160,
                    knee: 8,
                    makeup: 0,
                    mix: 1,
                    autoMakeup: 1,
                    autoRelease: 1,
                },
            },
            {
                type: 'bacteria',
                name: 'Tape Crunch',
                params: {
                    globalRouting: 1,
                    mix: 0.28,
                    bandCount: 2,
                    crossoverFreq1: 300,
                    ...drumsBacteriaBands(),
                },
            },
        ],
    });
}

function createKeysBus(): Track {
    return createBus({
        name: 'Keys Bus',
        color: 'oklch(0.62 0.11 85)',
        gain: 0.64,
        devices: [
            {
                type: 'builtin-eq',
                name: 'Keys Warmth',
                params: {
                    'eq-low-gain': -1.5,
                    'eq-low-freq': 110,
                    'eq-low-q': 0.8,
                    'eq-mid-gain': 1.2,
                    'eq-mid-freq': 900,
                    'eq-mid-q': 0.9,
                    'eq-high-gain': -2.5,
                    'eq-high-freq': 7_500,
                    'eq-high-q': 0.7,
                },
            },
        ],
    });
}

function createTextureBus(): Track {
    return createBus({
        name: 'Texture Bus',
        color: 'oklch(0.56 0.08 270)',
        gain: 0.56,
        devices: [
            {
                type: 'dutch-oven',
                name: 'Amber Air',
                params: {
                    fdn_damping_version: 2,
                    mix: 0.34,
                    decay: 0.68,
                    damping: 0.48,
                    predelay: 24,
                    size: 0.76,
                    mod_rate: 0.28,
                    mod_depth: 0.38,
                    diffusion: 0.8,
                    high_cut: 6_400,
                    low_cut: 160,
                    width: 1.45,
                    shimmer: 0,
                    shimmer_amount: 0,
                },
            },
        ],
    });
}

function bacteriaDeviceId(dustBus: Track): string {
    const bacteria = dustBus.devices.find((device) => device.type === 'bacteria');
    if (bacteria === undefined) {
        throw new Error('Amber Crumb requires the Bacteria device on Dust Bus');
    }
    return bacteria.id;
}

function requireTapeDelayDeviceId(tapeDelayBus: Track): string {
    const tapeDelay = tapeDelayBus.devices.find((device) => device.type === 'faust-tape-delay');
    if (tapeDelay === undefined) {
        throw new Error('Amber Crumb requires the Faust tape delay on Tape Echo');
    }
    return tapeDelay.id;
}

export function createAmberCrumbBuses(): AmberCrumbBuses {
    const springBus = createSpringRoom();
    const tapeDelayBus = createTapeEcho();
    const dustBus = createDustBus();
    return {
        springBus,
        tapeDelayBus,
        dustBus,
        drumsBus: createDrumsBus(),
        keysBus: createKeysBus(),
        textureBus: createTextureBus(),
        dustBacteriaDeviceId: bacteriaDeviceId(dustBus),
        tapeDelayDeviceId: requireTapeDelayDeviceId(tapeDelayBus),
    };
}
