import { type PluginDescriptor, type DeviceParameter } from '../DeviceParameterTypes';

import { applyDescriptorGuidance, descriptorGuidance } from './DescriptorGuidance';
import {
    ELECTRIC_PIANO_GUIDANCE,
    ELECTRIC_PIANO_PARAMETER_GUIDANCE,
    SUPERSAW_GUIDANCE,
    SUPERSAW_PARAMETER_GUIDANCE,
} from './FaustInstrumentDescriptorsGuidance';
import {
    ACID_BASS_303_GUIDANCE,
    ACID_BASS_303_PARAMETER_GUIDANCE,
    MINIMOOG_LEAD_GUIDANCE,
    MINIMOOG_LEAD_PARAMETER_GUIDANCE,
} from './FaustInstrumentDescriptorsGuidanceBuiltin';
import { FM_SYNTH_GUIDANCE, FM_SYNTH_PARAMETER_GUIDANCE } from './FaustInstrumentDescriptorsGuidanceFm';
import {
    ADDITIVE_SYNTH_GUIDANCE,
    ADDITIVE_SYNTH_PARAMETER_GUIDANCE,
    MORPHING_SYNTH_GUIDANCE,
    MORPHING_SYNTH_PARAMETER_GUIDANCE,
    PHYSICAL_MODEL_STRING_GUIDANCE,
    PHYSICAL_MODEL_STRING_PARAMETER_GUIDANCE,
} from './FaustInstrumentDescriptorsGuidancePro';

/**
 * Plugin descriptors for Faust DSP instruments.
 *
 * Built the same way FaustEffectDescriptors was built: parameters copied from
 * the live `registerFaustDSP` registrations (PluginHost's builtinDSP.ts and
 * Synth's proSynthInstruments.ts), id for id and bound for bound, so the
 * inspector, the write law, and the command contract all resolve against the
 * controls the compiled node actually accepts.
 */

function fp(
    id: string,
    deviceId: string,
    name: string,
    min: number,
    max: number,
    defaultValue: number,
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

const FAUST_INSTRUMENT_DESCRIPTOR_DATA: PluginDescriptor[] = [
    {
        id: 'faust-rhodes',
        name: 'Rhodes',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'instrument',
        hasCustomUI: false,
        // The body envelope governs how long a struck note keeps ringing.
        tail: { kind: 'decaySeconds', parameterId: 'body_decay', defaultSeconds: 1.5 },
        parameters: [
            fp('brightness', 'faust-rhodes', 'Brightness', 0, 1, 0.5),
            fp('body_decay', 'faust-rhodes', 'Body Decay', 0.1, 5, 1.5, 's'),
            fp('bell_decay', 'faust-rhodes', 'Bell Decay', 0.01, 1, 0.15, 's'),
            fp('gain', 'faust-rhodes', 'Gain', 0, 1, 0.5),
            fp('freq', 'faust-rhodes', 'Freq', 20, 10000, 440, 'Hz'),
            fp('gate', 'faust-rhodes', 'Gate', 0, 1, 0),
        ],
    },
    {
        // Every input control the compiled node exposes, copied from the
        // registration id for id and bound for bound: algorithm, four
        // ratio/level/ADSR operator blocks, gain, and the note-level freq and
        // gate. Declaring these with DSP-side defaults is orthogonal to the FM
        // preset migration (#3155), which maps the retired single-operator
        // preset keys onto them.
        id: 'faust-fm-synth',
        name: 'FM Synth',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'instrument',
        hasCustomUI: false,
        tail: {
            kind: 'parallel',
            tails: [
                { kind: 'decaySeconds', parameterId: 'op1_release', defaultSeconds: 0.5 },
                { kind: 'decaySeconds', parameterId: 'op2_release', defaultSeconds: 0.5 },
                { kind: 'decaySeconds', parameterId: 'op3_release', defaultSeconds: 0.5 },
                { kind: 'decaySeconds', parameterId: 'op4_release', defaultSeconds: 0.5 },
            ],
        },
        parameters: [
            {
                ...fp('algorithm', 'faust-fm-synth', 'Algorithm', 0, 3, 0),
                type: 'choice',
                choices: [
                    'Cascade (4→3→2→1)',
                    'Parallel modulators (4+3→2→1)',
                    'Split modulation (4→3, 3+2→1)',
                    'Parallel carriers (4→3, 2→1)',
                ],
                quantisation: 'floor',
            },
            fp('op1_ratio', 'faust-fm-synth', 'OP1 Ratio', 0.5, 16, 1),
            fp('op1_level', 'faust-fm-synth', 'OP1 Level', 0, 1, 1),
            fp('op1_attack', 'faust-fm-synth', 'OP1 Attack', 0.001, 5, 0.01, 's'),
            fp('op1_decay', 'faust-fm-synth', 'OP1 Decay', 0.01, 5, 0.1, 's'),
            fp('op1_sustain', 'faust-fm-synth', 'OP1 Sustain', 0, 1, 0.8),
            fp('op1_release', 'faust-fm-synth', 'OP1 Release', 0.01, 10, 0.5, 's'),
            fp('op2_ratio', 'faust-fm-synth', 'OP2 Ratio', 0.5, 16, 2),
            fp('op2_level', 'faust-fm-synth', 'OP2 Level', 0, 1, 0.5),
            fp('op2_attack', 'faust-fm-synth', 'OP2 Attack', 0.001, 5, 0.01, 's'),
            fp('op2_decay', 'faust-fm-synth', 'OP2 Decay', 0.01, 5, 0.1, 's'),
            fp('op2_sustain', 'faust-fm-synth', 'OP2 Sustain', 0, 1, 0.8),
            fp('op2_release', 'faust-fm-synth', 'OP2 Release', 0.01, 10, 0.5, 's'),
            fp('op3_ratio', 'faust-fm-synth', 'OP3 Ratio', 0.5, 16, 3),
            fp('op3_level', 'faust-fm-synth', 'OP3 Level', 0, 1, 0.5),
            fp('op3_attack', 'faust-fm-synth', 'OP3 Attack', 0.001, 5, 0.01, 's'),
            fp('op3_decay', 'faust-fm-synth', 'OP3 Decay', 0.01, 5, 0.1, 's'),
            fp('op3_sustain', 'faust-fm-synth', 'OP3 Sustain', 0, 1, 0.8),
            fp('op3_release', 'faust-fm-synth', 'OP3 Release', 0.01, 10, 0.5, 's'),
            fp('op4_ratio', 'faust-fm-synth', 'OP4 Ratio', 0.5, 16, 4),
            fp('op4_level', 'faust-fm-synth', 'OP4 Level', 0, 1, 0.5),
            fp('op4_attack', 'faust-fm-synth', 'OP4 Attack', 0.001, 5, 0.01, 's'),
            fp('op4_decay', 'faust-fm-synth', 'OP4 Decay', 0.01, 5, 0.1, 's'),
            fp('op4_sustain', 'faust-fm-synth', 'OP4 Sustain', 0, 1, 0.8),
            fp('op4_release', 'faust-fm-synth', 'OP4 Release', 0.01, 10, 0.5, 's'),
            fp('gain', 'faust-fm-synth', 'Gain', 0, 1, 0.5),
            fp('freq', 'faust-fm-synth', 'Freq', 20, 10000, 440, 'Hz'),
            fp('gate', 'faust-fm-synth', 'Gate', 0, 1, 0),
        ],
    },
    {
        id: 'faust-supersaw-unison',
        name: 'Supersaw Unison',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'instrument',
        hasCustomUI: false,
        tail: { kind: 'decaySeconds', parameterId: 'release', defaultSeconds: 0.5 },
        // The note-level freq and gate sit after the timbre and envelope
        // controls, copied from the registration bound for bound like every
        // entry here. This DSP's freq ceiling is 12000, not the 10000 rhodes
        // and fm-synth declare, because its .dsp says 12000.
        parameters: [
            fp('lfo_rate', 'faust-supersaw-unison', 'LFO Rate', 0.1, 20, 5, 'Hz'),
            fp('lfo_depth', 'faust-supersaw-unison', 'LFO Depth', 0, 1, 0),
            fp('detune', 'faust-supersaw-unison', 'Detune (cents)', 0, 100, 15),
            fp('center_mix', 'faust-supersaw-unison', 'Center Mix', 0, 1, 0.7),
            fp('cutoff', 'faust-supersaw-unison', 'Cutoff', 100, 20000, 6000, 'Hz', 'log'),
            fp('resonance', 'faust-supersaw-unison', 'Resonance', 0, 0.99, 0.3),
            fp('attack', 'faust-supersaw-unison', 'Attack', 0.001, 5, 0.01, 's', 'log'),
            fp('decay', 'faust-supersaw-unison', 'Decay', 0.01, 5, 0.3, 's', 'log'),
            fp('sustain', 'faust-supersaw-unison', 'Sustain', 0, 1, 0.8),
            fp('release', 'faust-supersaw-unison', 'Release', 0.01, 10, 0.5, 's', 'log'),
            fp('gain', 'faust-supersaw-unison', 'Gain', 0, 1, 0.5),
            fp('freq', 'faust-supersaw-unison', 'Freq', 20, 12000, 440, 'Hz'),
            fp('gate', 'faust-supersaw-unison', 'Gate', 0, 1, 0),
        ],
    },
    {
        id: 'faust-minimoog-lead',
        name: 'Minimoog Lead',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'instrument',
        hasCustomUI: false,
        tail: { kind: 'decaySeconds', parameterId: 'release', defaultSeconds: 0.3 },
        parameters: [
            fp('glide', 'faust-minimoog-lead', 'Glide', 0.001, 0.5, 0.08, 's'),
            fp('lfo_rate', 'faust-minimoog-lead', 'LFO Rate', 0.1, 20, 5, 'Hz'),
            fp('lfo_depth', 'faust-minimoog-lead', 'LFO Depth', 0, 1, 0),
            fp('detune', 'faust-minimoog-lead', 'Osc Detune (%)', 0, 50, 7),
            fp('osc3', 'faust-minimoog-lead', 'Osc3 Level', 0, 1, 0.3),
            fp('cutoff', 'faust-minimoog-lead', 'Filter Cutoff', 80, 18000, 1800, 'Hz'),
            fp('resonance', 'faust-minimoog-lead', 'Resonance', 0.707, 25, 4),
            fp('env_amount', 'faust-minimoog-lead', 'Filter Env Amt', 0, 1, 0.3),
            fp('attack', 'faust-minimoog-lead', 'Attack', 0.001, 5, 0.005, 's', 'log'),
            fp('decay', 'faust-minimoog-lead', 'Decay', 0.01, 5, 0.25, 's', 'log'),
            fp('sustain', 'faust-minimoog-lead', 'Sustain', 0, 1, 0.6),
            fp('release', 'faust-minimoog-lead', 'Release', 0.01, 5, 0.3, 's', 'log'),
            fp('gain', 'faust-minimoog-lead', 'Gain', 0, 1, 0.5),
            fp('freq', 'faust-minimoog-lead', 'Freq', 20, 12000, 440, 'Hz'),
            fp('gate', 'faust-minimoog-lead', 'Gate', 0, 1, 0),
        ],
    },
    {
        id: 'faust-acid-bass-303',
        name: 'Acid Bass 303',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'instrument',
        hasCustomUI: false,
        tail: { kind: 'fixed', seconds: 0.05 },
        parameters: [
            fp('lfo_rate', 'faust-acid-bass-303', 'LFO Rate', 0.1, 20, 5, 'Hz'),
            fp('lfo_depth', 'faust-acid-bass-303', 'LFO Depth', 0, 1, 0),
            fp('cutoff', 'faust-acid-bass-303', 'Cutoff', 0.01, 1, 0.3, '', 'log'),
            fp('resonance', 'faust-acid-bass-303', 'Resonance', 0.7, 20, 8),
            fp('envmod', 'faust-acid-bass-303', 'Env Mod', 0, 1, 0.5),
            fp('decay', 'faust-acid-bass-303', 'Decay', 0.01, 1, 0.15, 's', 'log'),
            fp('slide', 'faust-acid-bass-303', 'Slide', 0.001, 0.5, 0.06, 's'),
            fp('drive', 'faust-acid-bass-303', 'Drive', 1, 5, 1),
            fp('gain', 'faust-acid-bass-303', 'Gain', 0, 1, 0.5),
            fp('freq', 'faust-acid-bass-303', 'Freq', 50, 1000, 200, 'Hz'),
            fp('gate', 'faust-acid-bass-303', 'Gate', 0, 1, 0),
        ],
    },
    {
        id: 'faust-morphing-synth',
        name: 'Morphing Synth',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'instrument',
        hasCustomUI: false,
        tail: { kind: 'decaySeconds', parameterId: 'release', defaultSeconds: 0.5 },
        parameters: [
            fp('morph', 'faust-morphing-synth', 'Morph', 0, 1, 0),
            fp('attack', 'faust-morphing-synth', 'Attack', 0.001, 5, 0.01, 's', 'log'),
            fp('decay', 'faust-morphing-synth', 'Decay', 0.01, 5, 0.3, 's', 'log'),
            fp('sustain', 'faust-morphing-synth', 'Sustain', 0, 1, 0.6),
            fp('release', 'faust-morphing-synth', 'Release', 0.01, 10, 0.5, 's', 'log'),
            fp('gain', 'faust-morphing-synth', 'Gain', 0, 1, 0.5),
            fp('freq', 'faust-morphing-synth', 'Freq', 20, 12000, 440, 'Hz'),
            fp('gate', 'faust-morphing-synth', 'Gate', 0, 1, 0),
        ],
    },
    {
        id: 'faust-additive-synth',
        name: 'Additive Synth',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'instrument',
        hasCustomUI: false,
        tail: { kind: 'fixed', seconds: 0.5 },
        parameters: [
            fp('rolloff', 'faust-additive-synth', 'Harmonic Rolloff', 0.5, 4, 1.5),
            fp('gain', 'faust-additive-synth', 'Gain', 0, 1, 1),
            fp('freq', 'faust-additive-synth', 'Freq', 20, 12000, 440, 'Hz'),
            fp('gate', 'faust-additive-synth', 'Gate', 0, 1, 0),
        ],
    },
    {
        id: 'faust-physical-model-string',
        name: 'Physical Model String',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'instrument',
        hasCustomUI: false,
        // Note pitch is written per voice, not into parameterValues, so use the longest
        // loop the delay line can produce at the minimum 44.1 kHz render rate.
        tail: {
            kind: 'mappedFeedbackLoop',
            feedbackParameterId: 'damping',
            defaultFeedbackControlValue: 0.5,
            feedbackAtZero: 0.99,
            feedbackPerUnit: -0.15,
            maxFeedback: 0.99,
            loopSeconds: 4098 / 44100,
        },
        parameters: [
            fp('damping', 'faust-physical-model-string', 'Damping', 0, 1, 0.5),
            fp('excitation', 'faust-physical-model-string', 'Excitation', 0, 1, 0.8),
            fp('body', 'faust-physical-model-string', 'Body', 0, 1, 0.5),
            fp('gain', 'faust-physical-model-string', 'Gain', 0, 1, 0.5),
            fp('freq', 'faust-physical-model-string', 'Freq', 20, 12000, 440, 'Hz'),
            fp('gate', 'faust-physical-model-string', 'Gate', 0, 1, 0),
        ],
    },
];

// No fallback: every parameter is authored in the guidance files above.
const FAUST_INSTRUMENT_DESCRIPTORS_GUIDANCE = [
    descriptorGuidance('faust-rhodes', ELECTRIC_PIANO_GUIDANCE, undefined, ELECTRIC_PIANO_PARAMETER_GUIDANCE),
    descriptorGuidance('faust-fm-synth', FM_SYNTH_GUIDANCE, undefined, FM_SYNTH_PARAMETER_GUIDANCE),
    descriptorGuidance('faust-supersaw-unison', SUPERSAW_GUIDANCE, undefined, SUPERSAW_PARAMETER_GUIDANCE),
    descriptorGuidance('faust-minimoog-lead', MINIMOOG_LEAD_GUIDANCE, undefined, MINIMOOG_LEAD_PARAMETER_GUIDANCE),
    descriptorGuidance('faust-acid-bass-303', ACID_BASS_303_GUIDANCE, undefined, ACID_BASS_303_PARAMETER_GUIDANCE),
    descriptorGuidance('faust-morphing-synth', MORPHING_SYNTH_GUIDANCE, undefined, MORPHING_SYNTH_PARAMETER_GUIDANCE),
    descriptorGuidance('faust-additive-synth', ADDITIVE_SYNTH_GUIDANCE, undefined, ADDITIVE_SYNTH_PARAMETER_GUIDANCE),
    descriptorGuidance(
        'faust-physical-model-string',
        PHYSICAL_MODEL_STRING_GUIDANCE,
        undefined,
        PHYSICAL_MODEL_STRING_PARAMETER_GUIDANCE
    ),
];

export const FAUST_INSTRUMENT_DESCRIPTORS = applyDescriptorGuidance(
    FAUST_INSTRUMENT_DESCRIPTOR_DATA,
    FAUST_INSTRUMENT_DESCRIPTORS_GUIDANCE
);
