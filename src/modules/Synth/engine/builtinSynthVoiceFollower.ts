/**
 * Drives the AudioParams of one built-in synth voice that depend on automated
 * parameters, by writing their whole value at increasing points in time.
 */

import { MAX_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';
import { MAX_MIDI_DATA_7BIT } from '#/utils/midiData';

import {
    type BuiltinSynthAdvance,
    type BuiltinSynthAutomatableParam,
    type BuiltinSynthAutomationSlice,
    type BuiltinSynthParams,
} from '../models/BuiltinSynthTypes';

import { resolveBuiltinSynthFilterCutoff } from './resolveBuiltinSynthFilterCutoff';

export const NOISE_BURST_SECONDS = 0.05;
export const VIBRATO_FADE_IN_SECONDS = 0.1;
export const DEFAULT_VIBRATO_DELAY_SECONDS = 0.3;

const GRID_STEP_SECONDS = 0.005;
/** The shortest attack, decay and release the synth declares. */
const MIN_STAGE_SECONDS = 0.001;
/** Closer points than this are one point, so a stage edge absorbs the grid point beside it. */
const SAME_POINT_SECONDS = 1e-9;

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

type CreateBuiltinSynthVoiceFollowerInput = {
    targets: ReadonlyMap<BuiltinSynthVoiceTarget, AudioParam>;
    followedParams: ReadonlySet<string>;
    params: BuiltinSynthParams;
    startTime: number;
    duration: number;
    velocity: number;
    clipGain: number;
    frequency: number;
    pressure: number | undefined;
    onReleaseLatched: (releaseEnd: number) => void;
    /** The context's clock. */
    now: () => number;
};

/**
 * The provisional ending of the envelope, written so that the note ends on time if no further advance
 * comes: the audio plays it from `reachedAt`, and `cancelScheduledValues(cancelFrom)` removes it.
 */
type ProvisionalEnding = { reachedAt: number; cancelFrom: number; release: number };

type BuiltinSynthVoiceFollower = {
    advance: BuiltinSynthAdvance;
    end: () => void;
};

/** Stage values are read once, at the start of their own stage. */
type Latched = {
    attack: number | null;
    amp: { decay: number; sustain: number } | null;
    filterDecay: number | null;
    release: number | null;
};

type WrittenValue = { value: number; time: number };

type Read = (param: BuiltinSynthAutomatableParam, time: number) => number;

export function createBuiltinSynthVoiceFollower({
    targets,
    followedParams,
    params,
    startTime,
    duration,
    velocity,
    clipGain,
    frequency,
    pressure,
    onReleaseLatched,
    now,
}: CreateBuiltinSynthVoiceFollowerInput): BuiltinSynthVoiceFollower {
    const releaseStart = startTime + duration;
    const vibratoDelay = params.vibratoDelay ?? DEFAULT_VIBRATO_DELAY_SECONDS;
    const latched: Latched = { attack: null, amp: null, filterDecay: null, release: null };
    const written = new Map<BuiltinSynthVoiceTarget, WrittenValue>();
    let previousPoint: number | null = null;
    let gridIndex = 1;
    let ended = false;
    let provisionalEnding: ProvisionalEnding | null = null;

    /** A stored 0 is below the declared range, and a stage of no length would have no points of its own. */
    function readStageTime(read: Read, param: 'attack' | 'decay' | 'release', time: number): number {
        return Math.max(MIN_STAGE_SECONDS, read(param, time));
    }

    function latchRelease(release: number): void {
        latched.release = release;
        onReleaseLatched(releaseStart + release);
    }

    function velocityAttack(attack: number): number {
        return attack * (1.5 - velocity / MAX_MIDI_DATA_7BIT);
    }

    function stageEdges(): number[] {
        const edges = [releaseStart, startTime + NOISE_BURST_SECONDS];
        if (latched.attack !== null) {
            const attackEnd = startTime + velocityAttack(latched.attack);
            const filterAttackEnd = startTime + latched.attack;
            const vibratoStart = attackEnd + vibratoDelay;
            edges.push(attackEnd, filterAttackEnd, vibratoStart, vibratoStart + VIBRATO_FADE_IN_SECONDS);
            if (latched.amp !== null) {
                edges.push(attackEnd + latched.amp.decay);
            }
            if (latched.filterDecay !== null) {
                edges.push(filterAttackEnd + latched.filterDecay);
            }
        }
        if (latched.release !== null) {
            edges.push(releaseStart + latched.release);
        }
        return edges;
    }

    function nextPoint(): number {
        if (previousPoint === null) {
            return startTime;
        }
        const after = previousPoint + SAME_POINT_SECONDS;
        const gridPoint = startTime + gridIndex * GRID_STEP_SECONDS;
        const edge = Math.min(...stageEdges().filter((candidate) => candidate > after));
        return edge <= gridPoint + SAME_POINT_SECONDS ? edge : gridPoint;
    }

    function latchStages(time: number, read: Read): void {
        latched.attack ??= readStageTime(read, 'attack', startTime);
        const attackEnd = startTime + velocityAttack(latched.attack);
        const filterAttackEnd = startTime + latched.attack;
        if (latched.amp === null && releaseStart > attackEnd && time >= attackEnd) {
            latched.amp = { decay: readStageTime(read, 'decay', attackEnd), sustain: read('sustain', attackEnd) };
        }
        if (latched.filterDecay === null && targets.has('filterFrequency') && time >= filterAttackEnd) {
            latched.filterDecay = readStageTime(read, 'decay', filterAttackEnd);
        }
        if (latched.release === null && time >= releaseStart) {
            latchRelease(readStageTime(read, 'release', releaseStart));
        }
    }

    /** The amplitude envelope's level while the note is held. */
    function heldLevel(time: number): number {
        const attack = velocityAttack(latched.attack ?? 0);
        const attackEnd = startTime + attack;
        if (latched.amp === null || time <= attackEnd) {
            return attack > 0 ? Math.max(0, Math.min(1, (time - startTime) / attack)) : 1;
        }
        const { decay, sustain } = latched.amp;
        const progress = decay > 0 ? Math.min(1, (time - attackEnd) / decay) : 1;
        return progress < 1 ? 1 + (sustain - 1) * progress : sustain;
    }

    function envelopeLevel(time: number): number {
        const { release } = latched;
        if (release !== null && time >= releaseStart + release) {
            return 0;
        }
        if (time <= releaseStart) {
            return heldLevel(time);
        }
        const progress = release !== null && release > 0 ? (time - releaseStart) / release : 1;
        return heldLevel(releaseStart) * Math.max(0, 1 - progress);
    }

    function filterFrequency(time: number, read: Read): number {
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
        const filterAttackEnd = startTime + (latched.attack ?? 0);
        const { filterDecay } = latched;
        if (filterDecay === null || time <= filterAttackEnd) {
            return peak;
        }
        const floor = Math.max(cutoff, 20);
        const progress = filterDecay > 0 ? (time - filterAttackEnd) / filterDecay : 1;
        return progress < 1 ? peak * (floor / peak) ** progress : floor;
    }

    function vibratoDepth(time: number, read: Read): number {
        if (read('vibratoRate', time) <= 0) {
            return 0;
        }
        const vibratoStart = startTime + velocityAttack(latched.attack ?? 0) + vibratoDelay;
        const fadeIn = Math.max(0, Math.min(1, (time - vibratoStart) / VIBRATO_FADE_IN_SECONDS));
        return read('vibratoDepth', time) * fadeIn;
    }

    /** The target's whole value at `time`, or null once it has nothing left to say. */
    function valueOf(target: BuiltinSynthVoiceTarget, time: number, read: Read): number | null {
        switch (target) {
            case 'envelope':
                return (velocity / MAX_MIDI_DATA_7BIT) * read('gain', time) * clipGain * envelopeLevel(time);
            case 'filterFrequency':
                return filterFrequency(time, read);
            case 'filterResonance':
                return read('filterResonance', time);
            case 'osc1Detune':
                return read('detune', time);
            case 'osc2Detune':
                return read('detune', time) + read('osc2Detune', time);
            case 'osc1Level':
                return 1 - read('osc2Mix', time);
            case 'osc2Level':
                return read('osc2Mix', time);
            case 'subLevel':
                return read('subOscLevel', time);
            case 'noiseLevel': {
                const burstEnd = startTime + NOISE_BURST_SECONDS;
                if (time > burstEnd + SAME_POINT_SECONDS) {
                    return null;
                }
                const onset = read('noiseLevel', time) * 0.5;
                const progress = Math.min(1, (time - startTime) / NOISE_BURST_SECONDS);
                return onset > 0 ? onset * (0.001 / onset) ** progress : 0;
            }
            case 'panLeft':
                return -read('stereoSpread', time);
            case 'panRight':
                return read('stereoSpread', time);
            case 'vibratoFrequency':
                return read('vibratoRate', time);
            case 'vibratoDepth':
                return vibratoDepth(time, read);
        }
    }

    function write(time: number, read: Read): void {
        for (const [target, audioParam] of targets) {
            const value = valueOf(target, time, read);
            if (value === null) {
                continue;
            }
            const last = written.get(target);
            if (last === undefined) {
                audioParam.setValueAtTime(value, time);
            } else if (last.value === value) {
                continue;
            } else {
                // Without an anchor the ramp would stretch back across the points that wrote nothing.
                if (previousPoint !== null && last.time < previousPoint) {
                    audioParam.setValueAtTime(last.value, previousPoint);
                }
                audioParam.linearRampToValueAtTime(value, time);
            }
            written.set(target, { value, time });
        }
    }

    function writeProvisionalEnding(read: Read): void {
        const envelope = targets.get('envelope');
        const last = written.get('envelope');
        if (!envelope || !last || previousPoint === null) {
            return;
        }
        if (latched.release === null) {
            const release = readStageTime(read, 'release', releaseStart);
            envelope.setValueAtTime(last.value, releaseStart);
            envelope.linearRampToValueAtTime(0, releaseStart + release);
            provisionalEnding = { reachedAt: releaseStart, cancelFrom: releaseStart, release };
        } else if (last.value !== 0) {
            // A ramp starts at the event before it, which on a flat stretch lies well before the last point: hold
            // the level up to that point first. It stays, being the anchor the next change would have written.
            if (last.time < previousPoint) {
                envelope.setValueAtTime(last.value, previousPoint);
                written.set('envelope', { value: last.value, time: previousPoint });
            }
            const releaseEnd = releaseStart + latched.release;
            envelope.linearRampToValueAtTime(0, releaseEnd);
            provisionalEnding = { reachedAt: previousPoint, cancelFrom: releaseEnd, release: latched.release };
        }
    }

    /** Ends the voice if the audio is already playing the provisional ending, else removes that ending. */
    function takeBackProvisionalEnding(): void {
        if (ended || !provisionalEnding) {
            return;
        }
        const { reachedAt, cancelFrom, release } = provisionalEnding;
        provisionalEnding = null;
        if (now() < reachedAt) {
            targets.get('envelope')?.cancelScheduledValues(cancelFrom);
            return;
        }
        if (latched.release === null) {
            latchRelease(release);
        }
        ended = true;
    }

    function advance({ valueAt, untilTime }: BuiltinSynthAutomationSlice): boolean {
        const read: Read = (param, time) => (followedParams.has(param) ? valueAt(param, time) : params[param]);
        takeBackProvisionalEnding();
        while (!ended) {
            const time = nextPoint();
            if (latched.release !== null && time > releaseStart + latched.release + SAME_POINT_SECONDS) {
                return true;
            }
            if (time >= untilTime) {
                writeProvisionalEnding(read);
                return false;
            }
            latchStages(time, read);
            write(time, read);
            previousPoint = time;
            while (startTime + gridIndex * GRID_STEP_SECONDS <= time + SAME_POINT_SECONDS) {
                gridIndex++;
            }
        }
        return true;
    }

    return {
        advance,
        end: () => {
            ended = true;
        },
    };
}
