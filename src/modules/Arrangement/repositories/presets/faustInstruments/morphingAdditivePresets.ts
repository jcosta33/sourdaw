import { type SoundPreset } from '../../../models/SoundPreset';

import { chorus } from '../presetHelpers/faust/chorus';
import { comp } from '../presetHelpers/faust/comp';
import { delay } from '../presetHelpers/faust/delay';
import { eq } from '../presetHelpers/faust/eq';
import { faust } from '../presetHelpers/faust/faust';
import { reverb } from '../presetHelpers/faust/reverb';
import { AUTHOR } from '../presetHelpers/helpers';

export const FAUST_MORPHING_ADDITIVE_PRESETS: SoundPreset[] = [
    {
        id: 'factory-faust-morphing-pad',
        name: 'Morph Pad',
        category: 'pad',
        subcategory: 'digital',
        description: 'Slowly morphing pad. Evolving timbral texture.',
        trackKind: 'midi',
        devices: [
            faust('faust-morphing-synth', 'Morph Pad', {
                morph: 0.3,
                attack: 0.6,
                decay: 0.5,
                sustain: 0.8,
                release: 2.5,
                gain: 0.45,
            }),
            reverb('Space', { decay_time: 5, dry_wet: 0.4 }),
            chorus('Width', { 'chorus-rate': 0.4, 'chorus-depth': 6, 'chorus-mix': 0.3 }),
        ],
        tags: ['wavetable', 'pad', 'morph', 'evolving', 'digital'],
        author: AUTHOR,
        isFactory: true,
    },
    {
        id: 'factory-faust-morphing-lead',
        name: 'Morphing Lead',
        category: 'lead',
        subcategory: 'digital',
        description: 'Bright morphing lead. Sharp and cutting.',
        trackKind: 'midi',
        devices: [
            faust('faust-morphing-synth', 'Digital Lead', {
                morph: 0.8,
                attack: 0.01,
                decay: 0.2,
                sustain: 0.7,
                release: 0.3,
                gain: 0.5,
            }),
            delay('Delay', { delay: 0.25, feedback: 0.3, dry_wet: 0.2 }),
            reverb('Room', { decay_time: 1.5, dry_wet: 0.2 }),
        ],
        tags: ['wavetable', 'lead', 'digital', 'bright', 'sharp'],
        author: AUTHOR,
        isFactory: true,
    },
    {
        id: 'factory-faust-morphing-fx',
        name: 'Morphing FX',
        category: 'fx',
        subcategory: 'digital',
        description: 'Fast-morphing texture for glitch and experimental use.',
        trackKind: 'midi',
        devices: [
            faust('faust-morphing-synth', 'Glitch', {
                morph: 0.6,
                attack: 0.001,
                decay: 0.05,
                sustain: 0.4,
                release: 0.05,
                gain: 0.5,
            }),
            delay('Stutter', { delay: 0.08, feedback: 0.5, dry_wet: 0.3 }),
            reverb('Space', { decay_time: 2.5, dry_wet: 0.25 }),
        ],
        tags: ['wavetable', 'glitch', 'experimental', 'fx', 'fast'],
        author: AUTHOR,
        isFactory: true,
    },

    // The additive DSP hardcodes its envelope, so presets author only the
    // compiled node's real controls — rolloff, gain, freq, gate.
    {
        id: 'factory-faust-additive-organ',
        name: 'Additive Organ',
        category: 'keys',
        subcategory: 'digital',
        description: 'Organ-like tone from additive harmonics. Clean and pure.',
        trackKind: 'midi',
        devices: [
            faust('faust-additive-synth', 'Additive Organ', {
                rolloff: 1.0,
            }),
            eq('Warmth', { lf_gain: 2, lf_freq: 250, mf_gain: -1, mf_freq: 2000 }),
            chorus('Rotary', { 'chorus-rate': 5.0, 'chorus-depth': 3, 'chorus-mix': 0.2 }),
        ],
        tags: ['additive', 'organ', 'digital', 'clean', 'pure'],
        author: AUTHOR,
        isFactory: true,
    },
    {
        id: 'factory-faust-additive-glass',
        name: 'Glass Harmonics',
        category: 'keys',
        subcategory: 'digital',
        description: 'Sparse high-rolloff harmonics. Delicate glass-like bell tones.',
        trackKind: 'midi',
        devices: [
            faust('faust-additive-synth', 'Glass', {
                rolloff: 3.5,
            }),
            eq('Shimmer', { hf_gain: 5, hf_freq: 10000, mf_gain: -3, mf_freq: 500 }),
            chorus('Stereo', { 'chorus-rate': 0.4, 'chorus-depth': 6, 'chorus-mix': 0.3 }),
            delay('Sparkle', { delay: 0.12, feedback: 0.25, dry_wet: 0.15 }),
            reverb('Hall', { decay_time: 4, dry_wet: 0.35 }),
        ],
        tags: ['additive', 'glass', 'bell', 'delicate', 'digital'],
        author: AUTHOR,
        isFactory: true,
    },
    {
        id: 'factory-faust-additive-saw-approx',
        name: 'Additive Saw',
        category: 'synth',
        subcategory: 'digital',
        description: 'Sawtooth approximation from 16 harmonics. Band-limited by construction.',
        trackKind: 'midi',
        devices: [
            faust('faust-additive-synth', 'Additive Saw', {
                rolloff: 1.0,
            }),
            eq('Presence', { mf_gain: 3, mf_freq: 2500, mf_q: 1.5 }),
            comp('Glue', { threshold: -16, ratio: 3, attack: 0.008, release: 0.1 }),
        ],
        tags: ['additive', 'saw', 'synth', 'analog', 'harmonics'],
        author: AUTHOR,
        isFactory: true,
    },
];
