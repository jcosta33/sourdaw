/**
 * The envelope stages of one followed built-in synth voice: their lengths, where they start and end, and
 * the amplitude envelope's level across them.
 */

import { MAX_MIDI_DATA_7BIT } from '#/utils/midiData';

import { type BuiltinSynthAutomatableParam } from '../models/BuiltinSynthTypes';

import { type BuiltinSynthVoiceTarget } from './isBuiltinSynthTargetFollowed';

export const NOISE_BURST_SECONDS = 0.05;
export const VIBRATO_FADE_IN_SECONDS = 0.1;
export const DEFAULT_VIBRATO_DELAY_SECONDS = 0.3;
/** Closer points than this are one point, so a stage edge absorbs the grid point beside it. */
export const SAME_POINT_SECONDS = 1e-9;

/** The shortest attack, decay and release the synth declares. */
const MIN_STAGE_SECONDS = 0.001;

/** A parameter's value at a time, as this voice reads it. */
export type BuiltinSynthRead = (param: BuiltinSynthAutomatableParam, time: number) => number;

type AmpStage = { decay: number; sustain: number };

/** The amplitude envelope while the note is held; `attack` is already scaled by velocity. */
type HeldEnvelope = { startTime: number; attack: number; amp: AmpStage | null };

/** A time the held envelope turns at, or ends at, and its level there. */
type HeldCorner = { time: number; level: number };

/** Stage values are read once, at the start of their own stage. */
type Latched = {
    attack: number | null;
    amp: AmpStage | null;
    filterDecay: number | null;
    release: number | null;
};

type CreateBuiltinSynthVoiceStagesInput = {
    targets: ReadonlyMap<BuiltinSynthVoiceTarget, AudioParam>;
    startTime: number;
    duration: number;
    velocity: number;
    vibratoDelay: number;
    onReleaseLatched: (releaseEnd: number) => void;
};

export type BuiltinSynthVoiceStages = {
    releaseStart: number;
    /** The latched release, or null until the note reaches it. */
    release: () => number | null;
    readRelease: (read: BuiltinSynthRead) => number;
    latchRelease: (release: number) => void;
    latchStages: (time: number, read: BuiltinSynthRead) => void;
    /** Where the stages known so far start and end. */
    edges: () => number[];
    envelopeLevel: (time: number) => number;
    /**
     * The corners of the held envelope after `after`, the last of them at note-off. Decay and sustain not
     * latched yet are read as they would be latched, and stay unlatched.
     */
    heldCorners: (after: number, read: BuiltinSynthRead) => HeldCorner[];
    filterAttackEnd: () => number;
    filterDecay: () => number | null;
    vibratoStart: () => number;
};

/** A stored 0 is below the declared range, and a stage of no length would have no points of its own. */
function readStageTime(read: BuiltinSynthRead, param: 'attack' | 'decay' | 'release', time: number): number {
    return Math.max(MIN_STAGE_SECONDS, read(param, time));
}

function velocityAttack(attack: number, velocity: number): number {
    return attack * (1.5 - velocity / MAX_MIDI_DATA_7BIT);
}

function readAmpStage(read: BuiltinSynthRead, attackEnd: number): AmpStage {
    return { decay: readStageTime(read, 'decay', attackEnd), sustain: read('sustain', attackEnd) };
}

function heldLevel({ startTime, attack, amp }: HeldEnvelope, time: number): number {
    const attackEnd = startTime + attack;
    if (amp === null || time <= attackEnd) {
        return attack > 0 ? Math.max(0, Math.min(1, (time - startTime) / attack)) : 1;
    }
    const { decay, sustain } = amp;
    const progress = decay > 0 ? Math.min(1, (time - attackEnd) / decay) : 1;
    return progress < 1 ? 1 + (sustain - 1) * progress : sustain;
}

function cornersAfter(envelope: HeldEnvelope, after: number, releaseStart: number): HeldCorner[] {
    const attackEnd = envelope.startTime + envelope.attack;
    const turns = envelope.amp === null ? [attackEnd] : [attackEnd, attackEnd + envelope.amp.decay];
    const ahead = turns.filter((time) => time > after + SAME_POINT_SECONDS && time < releaseStart - SAME_POINT_SECONDS);
    return [...ahead, releaseStart].map((time) => ({ time, level: heldLevel(envelope, time) }));
}

type StageEdgesInput = Pick<CreateBuiltinSynthVoiceStagesInput, 'startTime' | 'velocity' | 'vibratoDelay'> & {
    latched: Latched;
    releaseStart: number;
};

function stageEdges({ latched, startTime, releaseStart, velocity, vibratoDelay }: StageEdgesInput): number[] {
    const edges = [releaseStart, startTime + NOISE_BURST_SECONDS];
    if (latched.attack !== null) {
        const attackEnd = startTime + velocityAttack(latched.attack, velocity);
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

export function createBuiltinSynthVoiceStages({
    targets,
    startTime,
    duration,
    velocity,
    vibratoDelay,
    onReleaseLatched,
}: CreateBuiltinSynthVoiceStagesInput): BuiltinSynthVoiceStages {
    const releaseStart = startTime + duration;
    const latched: Latched = { attack: null, amp: null, filterDecay: null, release: null };

    function latchRelease(release: number): void {
        latched.release = release;
        onReleaseLatched(releaseStart + release);
    }

    function readRelease(read: BuiltinSynthRead): number {
        return readStageTime(read, 'release', releaseStart);
    }

    function latchStages(time: number, read: BuiltinSynthRead): void {
        latched.attack ??= readStageTime(read, 'attack', startTime);
        const attackEnd = startTime + velocityAttack(latched.attack, velocity);
        const filterAttackEnd = startTime + latched.attack;
        if (latched.amp === null && releaseStart > attackEnd && time >= attackEnd) {
            latched.amp = readAmpStage(read, attackEnd);
        }
        if (latched.filterDecay === null && targets.has('filterFrequency') && time >= filterAttackEnd) {
            latched.filterDecay = readStageTime(read, 'decay', filterAttackEnd);
        }
        if (latched.release === null && time >= releaseStart) {
            latchRelease(readRelease(read));
        }
    }

    function heldEnvelope(): HeldEnvelope {
        return { startTime, attack: velocityAttack(latched.attack ?? 0, velocity), amp: latched.amp };
    }

    function heldCorners(after: number, read: BuiltinSynthRead): HeldCorner[] {
        const envelope = heldEnvelope();
        const attackEnd = startTime + envelope.attack;
        if (envelope.amp === null && releaseStart > attackEnd) {
            envelope.amp = readAmpStage(read, attackEnd);
        }
        return cornersAfter(envelope, after, releaseStart);
    }

    function envelopeLevel(time: number): number {
        const { release } = latched;
        if (release !== null && time >= releaseStart + release) {
            return 0;
        }
        if (time <= releaseStart) {
            return heldLevel(heldEnvelope(), time);
        }
        const progress = release !== null && release > 0 ? (time - releaseStart) / release : 1;
        return heldLevel(heldEnvelope(), releaseStart) * Math.max(0, 1 - progress);
    }

    return {
        releaseStart,
        release: () => latched.release,
        readRelease,
        latchRelease,
        latchStages,
        edges: () => stageEdges({ latched, startTime, releaseStart, velocity, vibratoDelay }),
        envelopeLevel,
        heldCorners,
        filterAttackEnd: () => startTime + (latched.attack ?? 0),
        filterDecay: () => latched.filterDecay,
        vibratoStart: () => startTime + velocityAttack(latched.attack ?? 0, velocity) + vibratoDelay,
    };
}
