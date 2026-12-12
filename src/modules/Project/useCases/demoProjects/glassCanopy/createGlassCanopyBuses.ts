import { createBus } from '../../projectTemplates/templateHelpers/createBus';

import { BPM } from './glassCanopyConstants';

function createSharedSpaces() {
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
    return { hallBus, cathedralBus, delayBus };
}

function createSectionBuses() {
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
    return { stringsBus, windsBus, brassBus, colorsBus, percussionBus };
}

export function createGlassCanopyBuses() {
    return { ...createSharedSpaces(), ...createSectionBuses() };
}
