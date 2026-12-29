/**
 * FM Synth and Rhodes are already registered as built-in Faust instruments — do
 * not re-register them here.
 */

import { registerFaustDSP } from '#/modules/PluginHost/useCases';

import additiveSynthDsp from './dsp/additive-synth.dsp?raw';
import morphingSynthDsp from './dsp/morphing-synth.dsp?raw';
import physicalModelStringDsp from './dsp/physical-model-string.dsp?raw';

/**
 * Register all pro synth instruments.
 */
export function registerProSynthInstruments(): void {
    registerFaustDSP(
        'Morphing Synth',
        morphingSynthDsp,
        [
            {
                address: '/wt/morph',
                label: 'Morph',
                min: 0,
                max: 1,
                defaultValue: 0,
                step: 0.001,
                type: 'hslider' as const,
            },
            {
                address: '/wt/attack',
                label: 'Attack',
                min: 0.001,
                max: 5,
                defaultValue: 0.01,
                step: 0.001,
                type: 'hslider',
                scaling: 'log' as const,
            },
            {
                address: '/wt/decay',
                label: 'Decay',
                min: 0.01,
                max: 5,
                defaultValue: 0.3,
                step: 0.01,
                type: 'hslider',
                scaling: 'log' as const,
            },
            {
                address: '/wt/sustain',
                label: 'Sustain',
                min: 0,
                max: 1,
                defaultValue: 0.6,
                step: 0.01,
                type: 'hslider' as const,
            },
            {
                address: '/wt/release',
                label: 'Release',
                min: 0.01,
                max: 10,
                defaultValue: 0.5,
                step: 0.01,
                type: 'hslider',
                scaling: 'log' as const,
            },
            {
                address: '/wt/gain',
                label: 'Gain',
                min: 0,
                max: 1,
                defaultValue: 0.5,
                step: 0.01,
                type: 'hslider' as const,
            },
            {
                address: '/wt/freq',
                label: 'Freq',
                min: 20,
                max: 12000,
                defaultValue: 440,
                step: 0.01,
                type: 'hslider' as const,
            },
            {
                address: '/wt/gate',
                label: 'Gate',
                min: 0,
                max: 1,
                defaultValue: 0,
                step: 1,
                type: 'button',
            },
        ],
        true,
        'none'
    );

    registerFaustDSP(
        'Physical Model String',
        physicalModelStringDsp,
        [
            {
                address: '/pm/damping',
                label: 'Damping',
                min: 0,
                max: 1,
                defaultValue: 0.5,
                step: 0.01,
                type: 'hslider' as const,
            },
            {
                address: '/pm/excitation',
                label: 'Excitation',
                min: 0,
                max: 1,
                defaultValue: 0.8,
                step: 0.01,
                type: 'hslider' as const,
            },
            {
                address: '/pm/body',
                label: 'Body',
                min: 0,
                max: 1,
                defaultValue: 0.5,
                step: 0.01,
                type: 'hslider' as const,
            },
            {
                address: '/pm/gain',
                label: 'Gain',
                min: 0,
                max: 1,
                defaultValue: 0.5,
                step: 0.01,
                type: 'hslider' as const,
            },
            {
                address: '/pm/freq',
                label: 'Freq',
                min: 20,
                max: 12000,
                defaultValue: 440,
                step: 0.01,
                type: 'hslider' as const,
            },
            {
                address: '/pm/gate',
                label: 'Gate',
                min: 0,
                max: 1,
                defaultValue: 0,
                step: 1,
                type: 'button',
            },
        ],
        true,
        'none'
    );

    // The compiled node exposes only rolloff, gain, freq and gate; its ADSR and
    // 16-partial count are hardcoded, so the registration must mirror that
    // control set exactly.
    registerFaustDSP(
        'Additive Synth',
        additiveSynthDsp,
        [
            {
                address: '/additive/rolloff',
                label: 'Harmonic Rolloff',
                min: 0.5,
                max: 4,
                defaultValue: 1.5,
                step: 0.01,
                type: 'hslider',
            },
            { address: '/additive/gain', label: 'Gain', min: 0, max: 1, defaultValue: 1, step: 0.01, type: 'hslider' },
            {
                address: '/additive/freq',
                label: 'Freq',
                min: 20,
                max: 12000,
                defaultValue: 440,
                step: 0.01,
                type: 'hslider',
            },
            { address: '/additive/gate', label: 'Gate', min: 0, max: 1, defaultValue: 0, step: 1, type: 'button' },
        ],
        true,
        'none'
    );
}
