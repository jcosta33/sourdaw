import { type SoundPreset } from '../../../models/SoundPreset';

import { bitcrusher } from '../presetHelpers/bitcrusher';
import { chorus } from '../presetHelpers/chorus';
import { comp } from '../presetHelpers/comp';
import { delay } from '../presetHelpers/delay';
import { distortion } from '../presetHelpers/distortion';
import { eq } from '../presetHelpers/eq';
import { filter } from '../presetHelpers/filter';
import { AUTHOR } from '../presetHelpers/helpers';
import { limiter } from '../presetHelpers/limiter';
import { reverb } from '../presetHelpers/reverb';

export const EXPANDED_CHAINS_CREATIVE_PRESETS: SoundPreset[] = [
    // ── Mix Bus / Mastering Chains ──────────────────────────────────────
    {
        id: 'fx-chain-vocal-strip',
        name: 'Vocal Channel Strip',
        category: 'fx',
        subcategory: 'channel-strip',
        description: 'Complete vocal chain: EQ for clarity, compression for consistency, reverb for space.',
        trackKind: 'audio',
        devices: [
            eq('Vocal EQ', {
                'eq-low-gain': -4,
                'eq-low-freq': 120,
                'eq-mid-gain': 3,
                'eq-mid-freq': 3000,
                'eq-mid-q': 1.5,
                'eq-high-gain': 2,
                'eq-high-freq': 10000,
            }),
            comp('Vocal Comp', {
                'comp-threshold': -18,
                'comp-ratio': 3,
                'comp-attack': 10,
                'comp-release': 120,
                'comp-makeup': 3,
            }),
            reverb('Vocal Space', { 'rev-size': 0.4, 'rev-decay': 1.5, 'rev-damping': 0.5, 'rev-mix': 0.15 }),
        ],
        tags: ['vocal', 'channel-strip', 'complete', 'mixing'],
        author: AUTHOR,
        isFactory: true,
    },
    {
        id: 'fx-chain-guitar-clean',
        name: 'Clean Guitar Strip',
        category: 'fx',
        subcategory: 'channel-strip',
        description: 'Clean guitar chain: warm EQ, light compression, chorus, and spring reverb.',
        trackKind: 'audio',
        devices: [
            eq('Guitar EQ', {
                'eq-low-gain': -2,
                'eq-low-freq': 100,
                'eq-mid-gain': 2,
                'eq-mid-freq': 1500,
                'eq-high-gain': 1,
                'eq-high-freq': 6000,
            }),
            comp('Light Comp', {
                'comp-threshold': -15,
                'comp-ratio': 2.5,
                'comp-attack': 20,
                'comp-release': 150,
                'comp-makeup': 2,
            }),
            chorus('Guitar Chorus', { 'chorus-rate': 0.6, 'chorus-depth': 4, 'chorus-mix': 0.25 }),
            reverb('Spring', { 'rev-size': 0.3, 'rev-decay': 1.5, 'rev-damping': 0.2, 'rev-mix': 0.25 }),
        ],
        tags: ['guitar', 'clean', 'channel-strip', 'warm'],
        author: AUTHOR,
        isFactory: true,
    },
    {
        id: 'fx-chain-master-bus',
        name: 'Master Bus Polish',
        category: 'fx',
        subcategory: 'mastering',
        description: 'Subtle master bus chain: gentle EQ shaping, glue compression, and limiting.',
        trackKind: 'audio',
        devices: [
            eq('Master EQ', {
                'eq-low-gain': 1,
                'eq-low-freq': 60,
                'eq-mid-gain': -1,
                'eq-mid-freq': 350,
                'eq-high-gain': 1.5,
                'eq-high-freq': 12000,
            }),
            comp('Bus Glue', {
                'comp-threshold': -12,
                'comp-ratio': 2,
                'comp-attack': 30,
                'comp-release': 250,
                'comp-makeup': 1,
            }),
            // 150 ms, not 0.15 s — see the unit note in the `limiter` helper.
            limiter('Brick Wall', { 'lim-threshold': -1, 'lim-release': 150 }),
        ],
        tags: ['mastering', 'bus', 'polish', 'limiter', 'glue', 'master'],
        author: AUTHOR,
        isFactory: true,
    },
    {
        id: 'fx-chain-drum-punch',
        name: 'Drum Punch Strip',
        category: 'fx',
        subcategory: 'channel-strip',
        description: 'Drum processing chain: transient-enhancing EQ, fast compression, and tight room.',
        trackKind: 'audio',
        devices: [
            eq('Drum EQ', {
                'eq-low-gain': 3,
                'eq-low-freq': 80,
                'eq-mid-gain': 2,
                'eq-mid-freq': 4000,
                'eq-mid-q': 2,
                'eq-high-gain': 1,
                'eq-high-freq': 10000,
            }),
            comp('Drum Punch', {
                'comp-threshold': -20,
                'comp-ratio': 5,
                'comp-attack': 3,
                'comp-release': 60,
                'comp-makeup': 4,
            }),
            reverb('Tight Room', { 'rev-size': 0.15, 'rev-decay': 0.4, 'rev-damping': 0.7, 'rev-mix': 0.1 }),
        ],
        tags: ['drums', 'punch', 'transient', 'channel-strip'],
        author: AUTHOR,
        isFactory: true,
    },

    // ── Creative FX Presets ──────────────────────────────────────────────
    {
        id: 'fx-creative-space-echo',
        name: 'Echo Wash',
        category: 'fx',
        subcategory: 'creative',
        description: 'Modulated delay with reverb tail creating expansive space textures.',
        trackKind: 'audio',
        devices: [
            delay('Space Delay', { 'delay-time': 400, 'delay-feedback': 0.55, 'delay-mix': 0.35 }),
            chorus('Mod Wash', { 'chorus-rate': 0.3, 'chorus-depth': 6, 'chorus-mix': 0.2 }),
            reverb('Space Tail', { 'rev-size': 0.9, 'rev-decay': 5, 'rev-damping': 0.2, 'rev-mix': 0.4 }),
        ],
        tags: ['space', 'echo', 'ambient', 'creative'],
        author: AUTHOR,
        isFactory: true,
    },
    {
        id: 'fx-creative-shimmer',
        name: 'Shimmer Reverb',
        category: 'fx',
        subcategory: 'creative',
        description: 'Reverb with octave-up pitch shifting for ethereal, ambient textures.',
        trackKind: 'audio',
        devices: [
            reverb('Shimmer', { 'rev-size': 0.95, 'rev-decay': 7, 'rev-damping': 0.1, 'rev-mix': 0.5 }),
            eq('Shimmer Bright', { 'eq-high-gain': 4, 'eq-high-freq': 8000, 'eq-low-gain': -3 }),
            chorus('Detune', { 'chorus-rate': 0.1, 'chorus-depth': 12, 'chorus-mix': 0.3 }),
        ],
        tags: ['shimmer', 'ethereal', 'ambient', 'creative'],
        author: AUTHOR,
        isFactory: true,
    },
    {
        id: 'fx-creative-industrial',
        name: 'Industrial Crush',
        category: 'fx',
        subcategory: 'creative',
        description: 'Aggressive bitcrushing, distortion, and filtering for harsh industrial textures.',
        trackKind: 'audio',
        devices: [
            distortion('Industrial', { 'dist-drive': 8, 'dist-tone': 2500, 'dist-mix': 0.6 }),
            bitcrusher('Crush', { 'crush-bits': 6, 'crush-rate': 10, 'crush-mix': 0.5 }),
            filter('Resonant', { 'filter-cutoff': 2000, 'filter-resonance': 5, 'filter-type': 0 }),
        ],
        tags: ['industrial', 'harsh', 'noise', 'creative'],
        author: AUTHOR,
        isFactory: true,
    },
];
