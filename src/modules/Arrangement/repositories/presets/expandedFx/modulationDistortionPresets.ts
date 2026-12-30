import { type SoundPreset } from '../../../models/SoundPreset';

import { bitcrusher } from '../presetHelpers/bitcrusher';
import { chorus } from '../presetHelpers/chorus';
import { distortion } from '../presetHelpers/distortion';
import { eq } from '../presetHelpers/eq';
import { flanger } from '../presetHelpers/flanger';
import { AUTHOR } from '../presetHelpers/helpers';
import { phaser } from '../presetHelpers/phaser';
import { tremolo } from '../presetHelpers/tremolo';

export const EXPANDED_MODULATION_DISTORTION_PRESETS: SoundPreset[] = [
    // ── Modulation FX Presets ────────────────────────────────────────────
    {
        id: 'fx-chorus-classic',
        name: 'Classic Chorus',
        category: 'fx',
        subcategory: 'modulation',
        description: 'Warm, lush chorus like the Roland Dimension D — thickens any source.',
        trackKind: 'audio',
        devices: [
            chorus('Classic Chorus', {
                'chorus-rate': 0.8,
                'chorus-depth': 5,
                'chorus-feedback': 0.15,
                'chorus-mix': 0.4,
            }),
        ],
        tags: ['chorus', 'classic', 'lush', 'warm'],
        author: AUTHOR,
        isFactory: true,
    },
    {
        id: 'fx-chorus-slow-shimmer',
        name: 'Slow Shimmer',
        category: 'fx',
        subcategory: 'modulation',
        description: 'Ultra-slow, deep chorus for pads and strings — creates a shimmering width.',
        trackKind: 'audio',
        devices: [
            chorus('Slow Shimmer', {
                'chorus-rate': 0.2,
                'chorus-depth': 10,
                'chorus-feedback': 0.3,
                'chorus-mix': 0.5,
            }),
        ],
        tags: ['shimmer', 'slow', 'deep', 'pad'],
        author: AUTHOR,
        isFactory: true,
    },
    {
        id: 'fx-phaser-slow-sweep',
        name: 'Slow Phaser Sweep',
        category: 'fx',
        subcategory: 'modulation',
        description: 'Slow, deep phaser sweep for psychedelic guitar or synth pad textures.',
        trackKind: 'audio',
        devices: [
            phaser('Slow Sweep', {
                'phaser-rate': 0.15,
                'phaser-depth': 0.8,
                'phaser-feedback': 0.6,
                'phaser-stages': 6,
            }),
        ],
        tags: ['phaser', 'slow', 'psychedelic', 'sweep'],
        author: AUTHOR,
        isFactory: true,
    },
    {
        id: 'fx-flanger-jet',
        name: 'Jet Flanger',
        category: 'fx',
        subcategory: 'modulation',
        description: 'Metallic jet flyby effect with high feedback — dramatic and aggressive.',
        trackKind: 'audio',
        devices: [
            flanger('Jet Flanger', {
                'flanger-rate': 0.15,
                'flanger-depth': 8,
                'flanger-feedback': 0.85,
                'flanger-mix': 0.6,
            }),
        ],
        tags: ['jet', 'flanger', 'metallic', 'aggressive'],
        author: AUTHOR,
        isFactory: true,
    },
    {
        id: 'fx-trem-vintage',
        name: 'Vintage Tremolo',
        category: 'fx',
        subcategory: 'modulation',
        description: 'Classic tube-amp tremolo at medium speed for vintage guitar tones.',
        trackKind: 'audio',
        devices: [tremolo('Vintage Trem', { 'trem-rate': 5, 'trem-depth': 0.7, 'trem-shape': 0 })],
        tags: ['tremolo', 'vintage', 'guitar', 'classic'],
        author: AUTHOR,
        isFactory: true,
    },
    {
        id: 'fx-leslie-sim',
        name: 'Leslie Simulator',
        category: 'fx',
        subcategory: 'modulation',
        description: 'Simulated Leslie rotary speaker combining chorus, tremolo, and phasing.',
        trackKind: 'audio',
        devices: [
            chorus('Leslie Chorus', {
                'chorus-rate': 5.5,
                'chorus-depth': 4,
                'chorus-feedback': 0.1,
                'chorus-mix': 0.3,
            }),
            tremolo('Leslie Trem', { 'trem-rate': 6, 'trem-depth': 0.3, 'trem-shape': 0 }),
        ],
        tags: ['leslie', 'rotary', 'organ', 'speaker'],
        author: AUTHOR,
        isFactory: true,
    },

    // ── Distortion / Lo-Fi Presets ──────────────────────────────────────
    {
        id: 'fx-dist-warm-overdrive',
        name: 'Warm Overdrive',
        category: 'fx',
        subcategory: 'distortion',
        description: 'Mild tube-style overdrive that adds warmth and harmonics without harshness.',
        trackKind: 'audio',
        devices: [distortion('Warm OD', { 'dist-drive': 3, 'dist-tone': 4000, 'dist-mix': 0.4 })],
        tags: ['overdrive', 'warm', 'tube', 'subtle'],
        author: AUTHOR,
        isFactory: true,
    },
    {
        id: 'fx-dist-fuzz',
        name: 'Fuzz Box',
        category: 'fx',
        subcategory: 'distortion',
        description: 'Aggressive fuzz distortion for heavy guitar or synth leads.',
        trackKind: 'audio',
        devices: [distortion('Fuzz', { 'dist-drive': 9, 'dist-tone': 3000, 'dist-mix': 0.7 })],
        tags: ['fuzz', 'heavy', 'aggressive', 'guitar'],
        author: AUTHOR,
        isFactory: true,
    },
    {
        id: 'fx-lofi-vinyl',
        name: 'Lo-Fi Vinyl',
        category: 'fx',
        subcategory: 'lofi',
        description: 'Vinyl-style lo-fi with bitcrushing, filtering, and subtle noise texture.',
        trackKind: 'audio',
        devices: [
            bitcrusher('Vinyl Crunch', { 'crush-bits': 12, 'crush-rate': 2, 'crush-mix': 0.25 }),
            eq('Vinyl EQ', { 'eq-low-gain': -2, 'eq-high-gain': -5, 'eq-high-freq': 8000 }),
        ],
        tags: ['lo-fi', 'vinyl', 'retro', 'chill', 'bitcrush'],
        author: AUTHOR,
        isFactory: true,
    },
    {
        id: 'fx-lofi-retro-radio',
        name: 'Retro Radio',
        category: 'fx',
        subcategory: 'lofi',
        description: 'Old transistor radio simulation with bandpass filter and bitcrushing.',
        trackKind: 'audio',
        devices: [
            bitcrusher('Radio Bits', { 'crush-bits': 10, 'crush-rate': 4, 'crush-mix': 0.3 }),
            eq('Radio Band', {
                'eq-low-gain': -10,
                'eq-low-freq': 400,
                'eq-mid-gain': 5,
                'eq-mid-freq': 1800,
                'eq-mid-q': 3,
                'eq-high-gain': -10,
                'eq-high-freq': 3500,
            }),
        ],
        tags: ['radio', 'retro', 'lo-fi', 'bandpass'],
        author: AUTHOR,
        isFactory: true,
    },
];
