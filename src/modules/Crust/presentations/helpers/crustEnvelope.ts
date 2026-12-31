import { clamp } from '#/utils/Math/clamp';

import { type CrustAlgorithm, type CrustPatch } from '../../models/CrustPatch';

export type CrustEnvelopeSettings = Pick<
    CrustPatch,
    'algorithm' | 'lookahead' | 'attack' | 'attackAuto' | 'release' | 'releaseAuto' | 'truePeak'
>;

type AlgorithmProfile = {
    attackMs: number;
    releaseMs: number;
    /** The share of each link control the algorithm keeps. */
    linkScale: number;
};

/** What the engine runs for each algorithm, the two times only while their auto switches are on. */
const ALGORITHM_PROFILES: Record<CrustAlgorithm, AlgorithmProfile> = {
    transparent: { attackMs: 0, releaseMs: 320, linkScale: 1 },
    punchy: { attackMs: 0.4, releaseMs: 60, linkScale: 0.8 },
    dynamic: { attackMs: 0.2, releaseMs: 150, linkScale: 0.9 },
    allround: { attackMs: 0.1, releaseMs: 120, linkScale: 1 },
    aggressive: { attackMs: 0, releaseMs: 30, linkScale: 0.6 },
    bus: { attackMs: 0.6, releaseMs: 260, linkScale: 1 },
    safe: { attackMs: 0, releaseMs: 450, linkScale: 1 },
    wall: { attackMs: 0, releaseMs: 12, linkScale: 1 },
};

const TRUE_PEAK_DELAY_SAMPLES = 6;
const GAIN_AVERAGE_MS = 250;
const TRANSIENT_DEADBAND = 0.05;

export type CrustEnvelope = {
    /** How far the look-ahead lets the gain move before a peak comes out, in samples. */
    rampBudget: number;
    rampSamples: number;
    releaseAuto: boolean;
    slowRelease: number;
    fastRelease: number;
    averaging: number;
};

export type CrustChannelGain = { gain: number; average: number };

export const CRUST_CHANNEL_AT_REST: CrustChannelGain = { gain: 1, average: 1 };

/** How much of itself a one-pole keeps from one sample to the next. */
export function crustSmoothingCoefficient(ms: number, sampleRate: number): number {
    return Math.exp(-1 / (ms * 0.001 * sampleRate));
}

export function crustEnvelope(settings: CrustEnvelopeSettings, sampleRate: number): CrustEnvelope {
    const profile = ALGORITHM_PROFILES[settings.algorithm];
    const samples = (ms: number): number => Math.round(ms * 0.001 * sampleRate);

    const detectorDelay = settings.truePeak ? TRUE_PEAK_DELAY_SAMPLES : 0;
    const lookaheadSamples = Math.max(detectorDelay, samples(clamp(settings.lookahead, 0, 10)));
    const rampBudget = lookaheadSamples - detectorDelay;

    const attackMs = settings.attackAuto ? profile.attackMs : clamp(settings.attack, 0, 100);
    const rampSamples = Math.min(rampBudget, samples(attackMs));

    const releaseAuto = settings.releaseAuto || settings.release <= 0;
    const releaseMs = releaseAuto ? profile.releaseMs : clamp(settings.release, 1, 1_000);

    return {
        rampBudget,
        rampSamples,
        releaseAuto,
        slowRelease: crustSmoothingCoefficient(releaseMs, sampleRate),
        fastRelease: crustSmoothingCoefficient(Math.max(5, releaseMs * 0.12), sampleRate),
        averaging: crustSmoothingCoefficient(GAIN_AVERAGE_MS, sampleRate),
    };
}

/** How far a channel is pulled to the other's gain, while it goes down and while it comes back. */
export type CrustLinkShares = { transient: number; release: number };

type LinkSettings = Pick<CrustPatch, 'algorithm' | 'channelLinkTransient' | 'channelLinkRelease'>;

export function crustLinkShares({
    algorithm,
    channelLinkTransient,
    channelLinkRelease,
}: LinkSettings): CrustLinkShares {
    const { linkScale } = ALGORITHM_PROFILES[algorithm];
    const share = (percent: number): number => clamp(clamp(percent * 0.01, 0, 1) * linkScale, 0, 1);

    return { transient: share(channelLinkTransient), release: share(channelLinkRelease) };
}

/** How much of the fast release an isolated peak earns, from how far the gain sits below its own average. */
function transientShare({ gain, average }: CrustChannelGain): number {
    const gap = clamp((average - gain) / average, 0, 1);

    return Math.sqrt(clamp((gap - TRANSIENT_DEADBAND) / (1 - TRANSIENT_DEADBAND), 0, 1));
}

/** One sample of the gain: a linear ramp down to the target, or a release back up to it. */
function steppedGain(envelope: CrustEnvelope, channel: CrustChannelGain, target: number): number {
    if (target < channel.gain) {
        return envelope.rampSamples > 0 ? Math.max(target, channel.gain - 1 / envelope.rampSamples) : target;
    }

    const share = envelope.releaseAuto ? transientShare(channel) : 0;
    const release = envelope.slowRelease + (envelope.fastRelease - envelope.slowRelease) * share;
    return release * channel.gain + (1 - release) * target;
}

export function crustNextGain(envelope: CrustEnvelope, channel: CrustChannelGain, target: number): CrustChannelGain {
    const gain = steppedGain(envelope, channel, target);

    return { gain, average: envelope.averaging * channel.average + (1 - envelope.averaging) * gain };
}
