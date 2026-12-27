/**
 * What each followed AudioParam of one built-in synth voice is worth at a time.
 */

import { MAX_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';
import { MAX_MIDI_DATA_7BIT } from '#/utils/midiData';

import { type BuiltinSynthParams } from '../models/BuiltinSynthTypes';

import {
    type BuiltinSynthRead,
    type BuiltinSynthVoiceStages,
    NOISE_BURST_SECONDS,
    SAME_POINT_SECONDS,
    VIBRATO_FADE_IN_SECONDS,
} from './createBuiltinSynthVoiceStages';
import { type BuiltinSynthVoiceTarget } from './isBuiltinSynthTargetFollowed';
import { resolveBuiltinSynthFilterCutoff } from './resolveBuiltinSynthFilterCutoff';

type CreateBuiltinSynthVoiceValuesInput = {
    stages: BuiltinSynthVoiceStages;
    params: BuiltinSynthParams;
    startTime: number;
    velocity: number;
    clipGain: number;
    frequency: number;
    pressure: number | undefined;
};

/** The target's whole value at `time`, or null once it has nothing left to say. */
type BuiltinSynthVoiceValueOf = (
    target: BuiltinSynthVoiceTarget,
    time: number,
    read: BuiltinSynthRead
) => number | null;

type BuiltinSynthVoiceValues = {
    targetValue: BuiltinSynthVoiceValueOf;
    /** The envelope's value at each corner still ahead while the note is held, read as it stands at `after`. */
    heldEnvelopeCorners: (after: number, read: BuiltinSynthRead) => { time: number; value: number }[];
};

export function createBuiltinSynthVoiceValues({
    stages,
    params,
    startTime,
    velocity,
    clipGain,
    frequency,
    pressure,
}: CreateBuiltinSynthVoiceValuesInput): BuiltinSynthVoiceValues {
    function envelopeValue(level: number, time: number, read: BuiltinSynthRead): number {
        return (velocity / MAX_MIDI_DATA_7BIT) * read('gain', time) * clipGain * level;
    }

    function filterFrequency(time: number, read: BuiltinSynthRead): number {
        const cutoff = resolveBuiltinSynthFilterCutoff({
            cutoff: read('filterCutoff', time),
            velocity,
            velocitySensitivity: params.filterVelocitySensitivity,
            frequency,
            pressure,
        });
        const envelopeAmount = read('filterEnvAmount', time);
        if (envelopeAmount <= 0) {
            return cutoff;
        }
        const peak = Math.min(cutoff + envelopeAmount, MAX_AUDIBLE_FREQ_HZ);
        const filterAttackEnd = stages.filterAttackEnd();
        const filterDecay = stages.filterDecay();
        if (filterDecay === null || time <= filterAttackEnd) {
            return peak;
        }
        const floor = Math.max(cutoff, 20);
        const progress = filterDecay > 0 ? (time - filterAttackEnd) / filterDecay : 1;
        return progress < 1 ? peak * (floor / peak) ** progress : floor;
    }

    function noiseBurst(time: number, read: BuiltinSynthRead): number | null {
        const burstEnd = startTime + NOISE_BURST_SECONDS;
        if (time > burstEnd + SAME_POINT_SECONDS) {
            return null;
        }
        const onset = read('noiseLevel', time) * 0.5;
        const progress = Math.min(1, (time - startTime) / NOISE_BURST_SECONDS);
        return onset > 0 ? onset * (0.001 / onset) ** progress : 0;
    }

    function vibratoDepth(time: number, read: BuiltinSynthRead): number {
        if (read('vibratoRate', time) <= 0) {
            return 0;
        }
        const fadeIn = Math.max(0, Math.min(1, (time - stages.vibratoStart()) / VIBRATO_FADE_IN_SECONDS));
        return read('vibratoDepth', time) * fadeIn;
    }

    const valueByTarget: Record<BuiltinSynthVoiceTarget, (time: number, read: BuiltinSynthRead) => number | null> = {
        envelope: (time, read) => envelopeValue(stages.envelopeLevel(time), time, read),
        filterFrequency,
        filterResonance: (time, read) => read('filterResonance', time),
        osc1Detune: (time, read) => read('detune', time),
        osc2Detune: (time, read) => read('detune', time) + read('osc2Detune', time),
        osc1Level: (time, read) => 1 - read('osc2Mix', time),
        osc2Level: (time, read) => read('osc2Mix', time),
        subLevel: (time, read) => read('subOscLevel', time),
        noiseLevel: noiseBurst,
        panLeft: (time, read) => -read('stereoSpread', time),
        panRight: (time, read) => read('stereoSpread', time),
        vibratoFrequency: (time, read) => read('vibratoRate', time),
        vibratoDepth,
    };

    function heldEnvelopeCorners(after: number, read: BuiltinSynthRead): { time: number; value: number }[] {
        const frozen: BuiltinSynthRead = (param) => read(param, after);
        return stages
            .heldCorners(after, frozen)
            .map(({ time, level }) => ({ time, value: envelopeValue(level, time, frozen) }));
    }

    return {
        targetValue: (target, time, read) => valueByTarget[target](time, read),
        heldEnvelopeCorners,
    };
}
