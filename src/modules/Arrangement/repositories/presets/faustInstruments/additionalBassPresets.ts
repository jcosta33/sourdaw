import { type SoundPreset } from '../../../models/SoundPreset';

import { comp } from '../presetHelpers/faust/comp';
import { delay } from '../presetHelpers/faust/delay';
import { distortion } from '../presetHelpers/faust/distortion';
import { faust } from '../presetHelpers/faust/faust';
import { AUTHOR } from '../presetHelpers/helpers';

export const FAUST_ADDITIONAL_BASS_PRESETS: SoundPreset[] = [
    {
        id: 'factory-faust-minimoog-sub',
        name: 'Deep Sub Bass',
        category: 'bass',
        subcategory: 'analog',
        description: 'A deep analog sub bass using only one oscillator and a low filter.',
        trackKind: 'midi',
        devices: [
            faust('faust-minimoog', 'Sub Bass', {
                cutoff: 150,
                resonance: 1,
                env_amount: 0,
                osc3: 0,
                attack: 0.05,
                decay: 0.3,
                sustain: 1,
                release: 0.3,
            }),
            comp('Control', { threshold: -15, ratio: 4, attack: 0.05 }),
        ],
        tags: ['sub', 'bass', 'analog', 'deep'],
        author: AUTHOR,
        isFactory: true,
    },
    {
        id: 'factory-faust-acid-303-wobble',
        name: 'Wobble Acid',
        category: 'bass',
        subcategory: 'analog',
        description: 'Acid bass with a slow LFO wobble on the filter.',
        trackKind: 'midi',
        devices: [
            faust('faust-acid-bass-303', 'Wobble Bass', {
                cutoff: 0.2,
                resonance: 12,
                envmod: 0.3,
                decay: 0.4,
                lfo_rate: 1.5,
                lfo_depth: 0.4,
            }),
            distortion('Scream', { 'dist-drive': 30, 'dist-tone': 3000 }),
            delay('Slap', { delay: 0.1, feedback: 0.2 }),
        ],
        tags: ['acid', 'bass', 'wobble', 'lfo', 'analog'],
        author: AUTHOR,
        isFactory: true,
    },
];
