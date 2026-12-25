/**
 * Which AudioParams of a built-in synth voice a set of automated parameters reaches.
 */

import { type BuiltinSynthAutomatableParam, type BuiltinSynthParams } from '../models/BuiltinSynthTypes';

export type BuiltinSynthVoiceTarget =
    | 'envelope'
    | 'filterFrequency'
    | 'filterResonance'
    | 'osc1Detune'
    | 'osc2Detune'
    | 'osc1Level'
    | 'osc2Level'
    | 'subLevel'
    | 'noiseLevel'
    | 'panLeft'
    | 'panRight'
    | 'vibratoFrequency'
    | 'vibratoDepth';

const TARGET_SOURCES: Record<BuiltinSynthVoiceTarget, readonly BuiltinSynthAutomatableParam[]> = {
    envelope: ['gain', 'attack', 'decay', 'sustain', 'release'],
    filterFrequency: ['filterCutoff', 'filterEnvAmount'],
    filterResonance: ['filterResonance'],
    osc1Detune: ['detune'],
    osc2Detune: ['detune', 'osc2Detune'],
    osc1Level: ['osc2Mix'],
    osc2Level: ['osc2Mix'],
    subLevel: ['subOscLevel'],
    noiseLevel: ['noiseLevel'],
    panLeft: ['stereoSpread'],
    panRight: ['stereoSpread'],
    vibratoFrequency: ['vibratoRate'],
    vibratoDepth: ['vibratoRate', 'vibratoDepth', 'attack'],
};

type IsBuiltinSynthTargetFollowedInput = {
    target: BuiltinSynthVoiceTarget;
    followedParams: ReadonlySet<string>;
    params: BuiltinSynthParams;
    slide: number | undefined;
};

export function isBuiltinSynthTargetFollowed({
    target,
    followedParams,
    params,
    slide,
}: IsBuiltinSynthTargetFollowedInput): boolean {
    // MPE slide owns the resonance for the whole note.
    if (target === 'filterResonance' && slide !== undefined) {
        return false;
    }
    if (TARGET_SOURCES[target].some((param) => followedParams.has(param))) {
        return true;
    }
    // The stage times only reach the filter through its envelope.
    const movesFilterStages = followedParams.has('attack') || followedParams.has('decay');
    return target === 'filterFrequency' && params.filterEnvAmount > 0 && movesFilterStages;
}
