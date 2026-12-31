import { clamp } from '#/utils/Math/clamp';

import { type CrustAlgorithm, type CrustPatch } from '../../models/CrustPatch';

type ReleaseCurveSettings = Pick<
    CrustPatch,
    'algorithm' | 'lookahead' | 'attack' | 'attackAuto' | 'release' | 'releaseAuto' | 'truePeak'
>;

const SAMPLES_PER_MS = 48;
/** Half a second, read every 2.5 ms: 200 points. */
const CURVE_SAMPLES = 24_000;
const SAMPLES_PER_POINT = 120;
/** A 100 ms hit, 6 dB over the ceiling. */
const HIT_FIRST_SAMPLE = 1_920;
const HIT_END_SAMPLE = 6_720;
const HIT_TARGET_GAIN = 10 ** (-6 / 20);

const TRUE_PEAK_DELAY_SAMPLES = 6;
const GAIN_AVERAGE_MS = 250;
const TRANSIENT_DEADBAND = 0.05;

/** The times the engine runs for each algorithm while the auto switches are on. */
const ALGORITHM_TIMES: Record<CrustAlgorithm, { attackMs: number; releaseMs: number }> = {
    transparent: { attackMs: 0, releaseMs: 320 },
    punchy: { attackMs: 0.4, releaseMs: 60 },
    dynamic: { attackMs: 0.2, releaseMs: 150 },
    allround: { attackMs: 0.1, releaseMs: 120 },
    aggressive: { attackMs: 0, releaseMs: 30 },
    bus: { attackMs: 0.6, releaseMs: 260 },
    safe: { attackMs: 0, releaseMs: 450 },
    wall: { attackMs: 0, releaseMs: 12 },
};

const smoothingCoefficient = (ms: number): number => Math.exp(-1 / (ms * SAMPLES_PER_MS));

/** How much of the fast release an isolated peak earns, from how far the gain sits below its own average. */
function transientShare(gain: number, average: number): number {
    const gap = clamp((average - gain) / average, 0, 1);

    return Math.sqrt(clamp((gap - TRANSIENT_DEADBAND) / (1 - TRANSIENT_DEADBAND), 0, 1));
}

type Envelope = {
    /** How far the look-ahead lets the gain move before a peak comes out, in samples. */
    rampBudget: number;
    rampSamples: number;
    releaseAuto: boolean;
    slowRelease: number;
    fastRelease: number;
};

function envelopeFor(settings: ReleaseCurveSettings): Envelope {
    const times = ALGORITHM_TIMES[settings.algorithm];

    const detectorDelay = settings.truePeak ? TRUE_PEAK_DELAY_SAMPLES : 0;
    const lookaheadSamples = Math.max(detectorDelay, Math.round(settings.lookahead * SAMPLES_PER_MS));
    const rampBudget = lookaheadSamples - detectorDelay;

    const attackMs = settings.attackAuto ? times.attackMs : settings.attack;
    const rampSamples = Math.min(rampBudget, Math.round(attackMs * SAMPLES_PER_MS));

    const releaseAuto = settings.releaseAuto || settings.release <= 0;
    const releaseMs = releaseAuto ? times.releaseMs : settings.release;

    return {
        rampBudget,
        rampSamples,
        releaseAuto,
        slowRelease: smoothingCoefficient(releaseMs),
        fastRelease: smoothingCoefficient(Math.max(5, releaseMs * 0.12)),
    };
}

/** One sample of the gain: a linear ramp down to the target, or a release back up to it. */
function nextGain(envelope: Envelope, gain: number, average: number, target: number): number {
    if (target < gain) {
        return envelope.rampSamples > 0 ? Math.max(target, gain - 1 / envelope.rampSamples) : target;
    }

    const share = envelope.releaseAuto ? transientShare(gain, average) : 0;
    const release = envelope.slowRelease + (envelope.fastRelease - envelope.slowRelease) * share;
    return release * gain + (1 - release) * target;
}

/** The limiter's gain in dB over time as it takes one short hit over the ceiling and lets go. */
export function crustReleaseCurve(settings: ReleaseCurveSettings): number[] {
    const envelope = envelopeFor(settings);
    const averaging = smoothingCoefficient(GAIN_AVERAGE_MS);
    // The look-ahead lets the gain start falling before the hit comes out.
    const firstLimitedSample = HIT_FIRST_SAMPLE - envelope.rampBudget;

    const curve: number[] = [];
    let gain = 1;
    let average = 1;

    for (let sample = 0; sample < CURVE_SAMPLES; sample += 1) {
        const isLimited = sample >= firstLimitedSample && sample < HIT_END_SAMPLE;
        gain = nextGain(envelope, gain, average, isLimited ? HIT_TARGET_GAIN : 1);
        average = averaging * average + (1 - averaging) * gain;

        if (sample % SAMPLES_PER_POINT === 0) {
            curve.push(20 * Math.log10(gain));
        }
    }

    return curve;
}
