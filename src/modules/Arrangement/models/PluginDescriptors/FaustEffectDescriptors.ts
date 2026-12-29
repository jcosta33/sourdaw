import { type PluginDescriptor, type DeviceParameter } from '../DeviceParameterTypes';

import { applyDescriptorGuidance } from './DescriptorGuidance';
import { FAUST_EFFECT_DESCRIPTORS_GUIDANCE } from './FaustEffectDescriptorsGuidance';

/**
 * Plugin descriptors for Faust DSP effects.
 *
 * Parameters populated from the known Faust DSP definitions in builtinDSP.ts
 * so the inspector shows controls immediately (before Faust compilation).
 */

function fp(
    id: string,
    deviceId: string,
    name: string,
    min: number,
    max: number,
    defaultValue: number,
    _step: number,
    unit = '',
    scaling?: 'log' | 'linear'
): DeviceParameter {
    return {
        id,
        deviceId,
        name,
        type: 'float',
        value: defaultValue,
        defaultValue,
        minValue: min,
        maxValue: max,
        unit,
        scaling,
        automatable: true,
        hasAutomation: false,
    };
}

const FAUST_EFFECT_DESCRIPTOR_DATA: PluginDescriptor[] = [
    {
        id: 'faust-zita-rev1-reverb',
        name: 'Zita-Rev1 Reverb',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'effect',
        effectFamily: 'reverb',
        hasCustomUI: false,
        tail: { kind: 'decaySeconds', parameterId: 'decay_time', defaultSeconds: 3 },
        parameters: [
            fp('decay_time', 'faust-zita-rev1-reverb', 'Decay Time', 0.1, 15, 3, 0.1, 's', 'log'),
            fp('damping', 'faust-zita-rev1-reverb', 'Damping', 200, 12000, 6000, 100, 'Hz', 'log'),
            fp('dry_wet', 'faust-zita-rev1-reverb', 'Dry/Wet', 0, 1, 0.3, 0.01),
        ],
    },
    {
        id: 'faust-1176-compressor',
        name: '1176 Compressor',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'effect',
        hasCustomUI: false,
        parameters: [
            fp('ratio', 'faust-1176-compressor', 'Ratio', 1, 20, 4, 0.1),
            fp('threshold', 'faust-1176-compressor', 'Threshold', -60, 0, -20, 0.1, 'dB'),
            fp('attack', 'faust-1176-compressor', 'Attack', 0.0001, 0.1, 0.001, 0.0001, 's', 'log'),
            fp('release', 'faust-1176-compressor', 'Release', 0.01, 1, 0.1, 0.001, 's', 'log'),
        ],
    },
    {
        id: 'faust-multiband-compressor',
        name: 'Multiband Compressor',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'effect',
        hasCustomUI: false,
        parameters: [
            fp('low_threshold', 'faust-multiband-compressor', 'Low Threshold', -60, 0, -20, 0.5, 'dB'),
            fp('mid_threshold', 'faust-multiband-compressor', 'Mid Threshold', -60, 0, -15, 0.5, 'dB'),
            fp('high_threshold', 'faust-multiband-compressor', 'High Threshold', -60, 0, -10, 0.5, 'dB'),
            fp('crossover_low', 'faust-multiband-compressor', 'Low Crossover', 50, 500, 200, 10, 'Hz', 'log'),
            fp('crossover_high', 'faust-multiband-compressor', 'High Crossover', 1000, 10000, 3000, 100, 'Hz', 'log'),
        ],
    },
    {
        id: 'faust-pro-parametric-eq',
        name: 'Pro Parametric EQ',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'effect',
        hasCustomUI: false,
        parameters: [
            fp('lf_gain', 'faust-pro-parametric-eq', 'Low Gain', -18, 18, 0, 0.1, 'dB'),
            fp('lf_freq', 'faust-pro-parametric-eq', 'Low Freq', 20, 500, 100, 1, 'Hz', 'log'),
            fp('mf_gain', 'faust-pro-parametric-eq', 'Mid Gain', -18, 18, 0, 0.1, 'dB'),
            fp('mf_freq', 'faust-pro-parametric-eq', 'Mid Freq', 200, 8000, 1000, 1, 'Hz', 'log'),
            fp('mf_q', 'faust-pro-parametric-eq', 'Mid Q', 0.1, 10, 1, 0.1),
            fp('hf_gain', 'faust-pro-parametric-eq', 'High Gain', -18, 18, 0, 0.1, 'dB'),
            fp('hf_freq', 'faust-pro-parametric-eq', 'High Freq', 1000, 20000, 8000, 100, 'Hz', 'log'),
        ],
    },
    {
        id: 'faust-tape-delay',
        name: 'Tape Delay',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'effect',
        hasCustomUI: false,
        characterTags: ['tape'],
        tail: {
            kind: 'feedbackLoop',
            feedbackParameterId: 'feedback',
            defaultFeedback: 0.5,
            maxFeedback: 0.95,
            loopParameterId: 'delay',
            loopUnit: 's',
            defaultLoopSeconds: 0.3,
        },
        parameters: [
            fp('delay', 'faust-tape-delay', 'Delay Time', 0.01, 2, 0.3, 0.01, 's', 'log'),
            fp('feedback', 'faust-tape-delay', 'Feedback', 0, 0.95, 0.5, 0.01),
            fp('dry_wet', 'faust-tape-delay', 'Dry/Wet', 0, 1, 0.3, 0.01),
            fp('tone', 'faust-tape-delay', 'Tone', 500, 12000, 4000, 100, 'Hz', 'log'),
        ],
    },
    {
        id: 'faust-brick-wall-limiter',
        name: 'Brick-Wall Limiter',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'effect',
        hasCustomUI: false,
        parameters: [
            // Release and look-ahead are milliseconds, matching both the DSP
            // and how every shipping limiter displays them. Release used to be
            // declared here in seconds while nothing in the compiled node read
            // it at all, so no stored project value ever reached the DSP.
            fp('ceiling', 'faust-brick-wall-limiter', 'Ceiling', -12, 0, -0.3, 0.1, 'dB'),
            fp('release', 'faust-brick-wall-limiter', 'Release', 1, 1000, 100, 1, 'ms', 'log'),
            fp('lookahead', 'faust-brick-wall-limiter', 'Lookahead', 0, 10, 5, 0.1, 'ms'),
        ],
    },
    {
        id: 'faust-spring-reverb',
        name: 'Spring Reverb',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'effect',
        effectFamily: 'reverb',
        hasCustomUI: false,
        characterTags: ['spring'],
        tail: { kind: 'decaySeconds', parameterId: 'decay', defaultSeconds: 2 },
        parameters: [
            // 8 s, not 10: the DSP's own `decay` slider stops at 8, so a stored
            // 9 or 10 has always rendered as 8. Declaring 10 offered two
            // settings that sound identical to 8.
            fp('decay', 'faust-spring-reverb', 'Decay', 0.1, 8, 2, 0.1, 's', 'log'),
            fp('brightness', 'faust-spring-reverb', 'Brightness', 0, 1, 0.5, 0.01),
            fp('mix', 'faust-spring-reverb', 'Mix', 0, 1, 0.3, 0.01),
        ],
    },
    {
        id: 'faust-noise-gate',
        name: 'Noise Gate',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'effect',
        hasCustomUI: false,
        parameters: [
            fp('threshold', 'faust-noise-gate', 'Threshold', -90, 0, -40, 0.5, 'dB'),
            fp('attack', 'faust-noise-gate', 'Attack', 0.0001, 0.1, 0.001, 0.0001, 's', 'log'),
            fp('hold', 'faust-noise-gate', 'Hold', 0, 0.5, 0.01, 0.001, 's'),
            fp('release', 'faust-noise-gate', 'Release', 0.01, 1, 0.1, 0.01, 's', 'log'),
        ],
    },
    {
        id: 'faust-gain-utility',
        name: 'Gain Utility',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'utility',
        hasCustomUI: false,
        parameters: [
            // -36..36, which is what the DSP's `gain` slider implements. The
            // declared -60..12 was wrong at both ends: -60 delivered -36, and
            // the top 24 dB of the DSP's range was unreachable from the UI.
            fp('gain', 'faust-gain-utility', 'Gain', -36, 36, 0, 0.1, 'dB'),
            // Both of these compile in the DSP and neither was declared, so
            // neither reached the inspector — `hasCustomUI` is false, so the
            // declared list IS the UI.
            {
                ...fp('invert_phase', 'faust-gain-utility', 'Invert Phase', 0, 1, 0, 1),
                type: 'bool',
                quantisation: 'floor',
            },
            fp('width', 'faust-gain-utility', 'Width', 0, 2, 1, 0.01),
        ],
    },
    {
        id: 'faust-lufs-meter',
        name: 'Live LUFS Meter',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'analyzer',
        hasCustomUI: false,
        parameters: [],
    },
    {
        id: 'faust-stereo-widener',
        name: 'Simple Stereo Widener',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'utility',
        hasCustomUI: false,
        parameters: [
            // PERCENT, because that is the scale the DSP reads:
            // `hslider("width", 100, 0, 200, 1) / 100.0`. Declaring 0..2
            // against it meant every value the UI could write landed on a
            // 0..200 slider, so maximum Width was an effective 0.02 and the
            // device collapsed to near-mono at its widest setting.
            fp('width', 'faust-stereo-widener', 'Width', 0, 200, 100, 1, '%'),
            fp('mono_bass', 'faust-stereo-widener', 'Mono Bass', 0, 500, 0, 1, 'Hz'),
            // A new device starts on (24 dB/oct Linkwitz-Riley); a stored device without the
            // value reads as off, the first-order filter (`StoredDeviceParameterMigration`, ADR 0068).
            {
                ...fp('mono_bass_steep', 'faust-stereo-widener', 'Steep Mono Bass', 0, 1, 1, 1),
                type: 'bool',
                automatable: false,
            },
        ],
    },
    {
        id: 'faust-de-esser',
        name: 'Wideband De-esser',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'effect',
        hasCustomUI: false,
        parameters: [
            fp('threshold', 'faust-de-esser', 'Threshold', -60, 0, -15, 0.5, 'dB'),
            fp('frequency', 'faust-de-esser', 'Frequency', 2000, 12000, 6000, 100, 'Hz', 'log'),
            fp('bandwidth', 'faust-de-esser', 'Bandwidth', 0.5, 6, 2, 0.1),
            fp('ratio', 'faust-de-esser', 'Ratio', 1, 20, 4, 0.5),
            fp('reduction', 'faust-de-esser', 'Reduction', 0, 20, 6, 0.5, 'dB'),
            {
                ...fp('listen', 'faust-de-esser', 'Listen', 0, 1, 0, 1),
                type: 'bool',
                quantisation: 'floor',
            },
        ],
    },
];

export const FAUST_EFFECT_DESCRIPTORS = applyDescriptorGuidance(
    FAUST_EFFECT_DESCRIPTOR_DATA,
    FAUST_EFFECT_DESCRIPTORS_GUIDANCE
);
