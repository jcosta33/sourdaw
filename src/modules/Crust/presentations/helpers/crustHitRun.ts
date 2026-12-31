import { clamp } from '#/utils/Math/clamp';

import { type CrustPatch, type CrustStereoMode } from '../../models/CrustPatch';

import {
    type CrustComplex,
    crustBandResponses,
    crustBandSum,
    crustMagnitude,
    crustSectionResponse,
} from './crustBandResponses';
import { crustSplitFrequencies, type CrustSplitSettings } from './crustCrossoverFrequencies';
import {
    CRUST_CHANNEL_AT_REST,
    type CrustChannelGain,
    type CrustEnvelope,
    crustEnvelope,
    type CrustEnvelopeSettings,
    crustLinkShares,
    type CrustLinkShares,
    crustNextGain,
    crustSmoothingCoefficient,
} from './crustEnvelope';

const HIT_MS = 100;
/** 6 dB over the ceiling, taken as twice it, counting the ceiling as one. */
const HIT_LEVEL = 2;
const FINAL_RELEASE_MS = 20;

/** The times a run is read at, in milliseconds from the last sample of the hit. */
export const CRUST_HIT_FIRST_MS = -50;
export const CRUST_HIT_LAST_MS = 1_000;

export type CrustHitSettings = CrustEnvelopeSettings &
    CrustSplitSettings &
    Pick<CrustPatch, 'stereoMode' | 'channelLinkTransient' | 'channelLinkRelease' | 'scHpfEnabled' | 'scHpfFreq'>;

/** Where the hit lies: its frequency, and its place from -45 (hard left) to 45 (hard right) degrees. */
export type CrustHit = { frequencyHz: number; pan: number };

/** Left and right, or mid and side. */
export type CrustChannelPair = readonly [number, number];

export type CrustGainFrame = {
    /** Linear gain of each band's two channels, lowest band first. */
    bandGains: CrustChannelPair[];
    /** Linear gain of the wideband stage after the bands. */
    finalGain: number;
};

export type CrustHitRun = {
    sampleRate: number;
    stereoMode: CrustStereoMode;
    splitsHz: number[];
    /** The hit's level in each channel, counting the ceiling as one. */
    source: CrustChannelPair;
    hitResponses: CrustComplex[];
    /** One per millisecond, from the first time a run is read at to the last. */
    frames: CrustGainFrame[];
};

type Band = {
    /** The gain each channel needs on its own to stay under the ceiling. */
    need: CrustChannelPair;
    channels: readonly [CrustChannelGain, CrustChannelGain];
};

type Stage = { envelope: CrustEnvelope; links: CrustLinkShares };

/** The louder of left and right is the hit's level, whichever pair the limiter works on. */
function hitSource(pan: number, stereoMode: CrustStereoMode): CrustChannelPair {
    const angle = (pan * Math.PI) / 180;
    const left = Math.cos(angle) - Math.sin(angle);
    const right = Math.cos(angle) + Math.sin(angle);
    const scale = HIT_LEVEL / Math.max(left, right);

    if (stereoMode === 'ms') {
        return [((left + right) * scale) / 2, ((left - right) * scale) / 2];
    }
    return [left * scale, right * scale];
}

/** How much of the hit the detector hears through its high-pass. */
function detectorShare(settings: CrustHitSettings, hit: CrustHit, sampleRate: number): number {
    if (!settings.scHpfEnabled) {
        return 1;
    }
    const cutoffHz = clamp(settings.scHpfFreq, 20, 200);

    return crustMagnitude(crustSectionResponse('highpass', cutoffHz, sampleRate, hit.frequencyHz));
}

function restingBands(responses: readonly CrustComplex[], source: CrustChannelPair, heard: number): Band[] {
    return responses.map((response): Band => {
        const passed = crustMagnitude(response) * heard;
        const needed = (level: number): number => 1 / Math.max(1, Math.abs(level) * passed);
        const need: CrustChannelPair = [needed(source[0]), needed(source[1])];

        return { need, channels: [CRUST_CHANNEL_AT_REST, CRUST_CHANNEL_AT_REST] };
    });
}

function steppedBand({ envelope, links }: Stage, band: Band, isHeld: boolean): Band {
    const need: CrustChannelPair = isHeld ? band.need : [1, 1];
    const linked = Math.min(need[0], need[1]);

    const stepped = (side: 0 | 1): CrustChannelGain => {
        const channel = band.channels[side];
        const link = linked < channel.gain ? links.transient : links.release;

        return crustNextGain(envelope, channel, need[side] + (linked - need[side]) * link);
    };

    return { need: band.need, channels: [stepped(0), stepped(1)] };
}

/** The louder of left and right once the bands are summed, which is what the final stage has to catch. */
function summedPeak(run: Omit<CrustHitRun, 'frames'>, bands: readonly Band[]): number {
    const summed = (side: 0 | 1): CrustComplex => {
        const gains = bands.map((band) => band.channels[side].gain * run.source[side]);
        return crustBandSum(run.hitResponses, gains);
    };
    const channels = [summed(0), summed(1)];

    // Mid and side decode to their sum on the left and their difference on the right.
    const outputs =
        run.stereoMode === 'ms' ? [crustBandSum(channels, [1, 1]), crustBandSum(channels, [1, -1])] : channels;

    return Math.max(...outputs.map((output) => crustMagnitude(output)));
}

/** Every gain Crust applies while one 100 ms hit, 6 dB over the ceiling, goes through it and after it. */
export function crustHitRun(settings: CrustHitSettings, hit: CrustHit, sampleRate: number): CrustHitRun {
    const stage: Stage = { envelope: crustEnvelope(settings, sampleRate), links: crustLinkShares(settings) };
    const splitsHz = crustSplitFrequencies(settings, sampleRate);
    const run = {
        sampleRate,
        stereoMode: settings.stereoMode,
        splitsHz,
        source: hitSource(hit.pan, settings.stereoMode),
        hitResponses: crustBandResponses(splitsHz, sampleRate, hit.frequencyHz),
    };

    const finalRelease = crustSmoothingCoefficient(FINAL_RELEASE_MS, sampleRate);
    const lastHitSample = Math.round((HIT_MS * sampleRate) / 1_000) - 1;
    const frameSample = (index: number): number =>
        lastHitSample + Math.round(((CRUST_HIT_FIRST_MS + index) * sampleRate) / 1_000);
    const frameCount = CRUST_HIT_LAST_MS - CRUST_HIT_FIRST_MS + 1;

    let bands = restingBands(run.hitResponses, run.source, detectorShare(settings, hit, sampleRate));
    let finalGain = 1;
    const frames: CrustGainFrame[] = [];

    for (let sample = -stage.envelope.rampBudget; frames.length < frameCount; sample += 1) {
        const isHeld = sample <= lastHitSample;
        bands = bands.map((band) => steppedBand(stage, band, isHeld));

        const wanted = isHeld && sample >= 0 ? 1 / Math.max(1, summedPeak(run, bands)) : 1;
        finalGain = wanted < finalGain ? wanted : finalRelease * finalGain + (1 - finalRelease) * wanted;

        if (sample === frameSample(frames.length)) {
            const bandGains = bands.map((band): CrustChannelPair => [band.channels[0].gain, band.channels[1].gain]);
            frames.push({ bandGains, finalGain });
        }
    }

    return { ...run, frames };
}

/** The gains at the whole millisecond nearest to a time after the hit, held to the times the run covers. */
export function crustHitFrame(run: CrustHitRun, ms: number): CrustGainFrame {
    const index = Math.round(clamp(ms, CRUST_HIT_FIRST_MS, CRUST_HIT_LAST_MS) - CRUST_HIT_FIRST_MS);
    const frame = run.frames[index];
    if (frame === undefined) {
        throw new Error(`Crust hit run has no frame at ${ms} ms`);
    }
    return frame;
}

/**
 * The level change in dB of a sound that lies where the hit lies in the stereo field, at the frequency the band
 * responses were taken at.
 */
export function crustGainDb(run: CrustHitRun, frame: CrustGainFrame, responses: readonly CrustComplex[]): number {
    const passed = (side: 0 | 1): number => {
        const gains = frame.bandGains.map((pair) => pair[side] * run.source[side]);
        return crustMagnitude(crustBandSum(responses, gains));
    };
    const share = Math.hypot(passed(0), passed(1)) / Math.hypot(...run.source);

    return 20 * Math.log10(share * frame.finalGain);
}

/** The most each band takes from either of its channels, lowest band first, in dB. */
export function crustBandTakesDb(frame: CrustGainFrame): number[] {
    return frame.bandGains.map((gains) => 20 * Math.log10(Math.min(...gains)));
}

/** Milliseconds after the hit until less than 1 dB is missing where it lies, or null past the end of the run. */
export function crustRecoveryMs(run: CrustHitRun): number | null {
    for (let ms = 0; ms <= CRUST_HIT_LAST_MS; ms += 1) {
        if (crustGainDb(run, crustHitFrame(run, ms), run.hitResponses) > -1) {
            return ms;
        }
    }
    return null;
}
