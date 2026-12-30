import { type SoundPreset } from '../../../models/SoundPreset';

import { chorus } from '../presetHelpers/faust/chorus';
import { comp } from '../presetHelpers/faust/comp';
import { delay } from '../presetHelpers/faust/delay';
import { eq } from '../presetHelpers/faust/eq';
import { faust } from '../presetHelpers/faust/faust';
import { reverb } from '../presetHelpers/faust/reverb';
import { AUTHOR } from '../presetHelpers/helpers';

export const FAUST_PHYSICAL_MODEL_PRESETS: SoundPreset[] = [
    {
        id: 'factory-faust-pm-pluck',
        name: 'Karplus Pluck',
        category: 'strings',
        subcategory: 'acoustic',
        description: 'Karplus-Strong plucked string. Natural guitar-like pluck.',
        trackKind: 'midi',
        devices: [
            faust('faust-physical-model-string', 'Plucked String', {
                damping: 0.5,
                excitation: 0.8,
                body: 0.5,
                gain: 0.5,
            }),
            eq('Body', { lf_gain: 2, lf_freq: 150, mf_gain: 1, mf_freq: 800 }),
            comp('Sustain', { threshold: -20, ratio: 3, attack: 0.002, release: 0.15 }),
            reverb('Room', { decay_time: 1.2, dry_wet: 0.2 }),
        ],
        tags: ['physical', 'pluck', 'string', 'guitar', 'acoustic'],
        author: AUTHOR,
        isFactory: true,
    },
    {
        id: 'factory-faust-pm-harp',
        name: 'Harp',
        category: 'strings',
        subcategory: 'acoustic',
        description: 'Bright harp-like pluck with resonant body and medium decay.',
        trackKind: 'midi',
        devices: [
            faust('faust-physical-model-string', 'Harp', {
                damping: 0.3,
                excitation: 1.0,
                body: 0.8,
                gain: 0.5,
            }),
            eq('Sparkle', { hf_gain: 4, hf_freq: 6000, mf_gain: -2, mf_freq: 400 }),
            chorus('Width', { 'chorus-rate': 0.6, 'chorus-depth': 4, 'chorus-mix': 0.25 }),
            reverb('Chamber', { decay_time: 2.5, dry_wet: 0.3 }),
        ],
        tags: ['physical', 'harp', 'string', 'bright', 'acoustic'],
        author: AUTHOR,
        isFactory: true,
    },
    {
        id: 'factory-faust-pm-dulcimer',
        name: 'Dulcimer',
        category: 'strings',
        subcategory: 'acoustic',
        description: 'Hammered dulcimer-style string with bright attack and quick decay.',
        trackKind: 'midi',
        devices: [
            faust('faust-physical-model-string', 'Dulcimer', {
                damping: 0.6,
                excitation: 0.9,
                body: 0.6,
                gain: 0.5,
            }),
            eq('Brightness', { hf_gain: 3, hf_freq: 5000, lf_gain: -2, lf_freq: 200 }),
            delay('Echo', { delay: 0.18, feedback: 0.3, dry_wet: 0.2 }),
            reverb('Hall', { decay_time: 3, dry_wet: 0.25 }),
        ],
        tags: ['physical', 'dulcimer', 'hammer', 'bright', 'acoustic'],
        author: AUTHOR,
        isFactory: true,
    },
];
