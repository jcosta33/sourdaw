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
    type CrustEnvelope,
    crustEnvelope,
    type CrustEnvelopeSettings,
    crustLinkShares,
    type CrustLinkShares,
    crustNextAverage,
    crustNextGain,
    crustReleaseCoefficient,
    crustSmoothingCoefficient,
} from './crustEnvelope';

const HIT_MS = 100;
/** 6 dB over the ceiling, taken as twice it, counting the ceiling as one. */
const HIT_LEVEL = 2;
const FINAL_RELEASE_MS = 20;
/** After the hit every gain only comes back, so it is followed in steps this long rather than sample by sample. */
const RELEASE_STEP_MS = 0.25;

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

/** One channel of one band. It is stepped in place, so that following a run makes nothing new for each sample. */
type Channel = {
    gain: number;
    average: number;
    /** What the channel adds to the hit's sum at a gain of one. */
    re: number;
    im: number;
    /** While the hit lasts: the gain its pair links to, and its target on either side of that gain. */
    linked: number;
    fallingTarget: number;
    risingTarget: number;
};

type Band = readonly [Channel, Channel];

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

function restingBand(
    response: CrustComplex,
    source: CrustChannelPair,
    heard: number,
    links: CrustLinkShares
): Band {
    const passed = crustMagnitude(response) * heard;
    // The gain each channel needs on its own to stay under the ceiling.
    const needed = (level: number): number => 1 / Math.max(1, Math.abs(level) * passed);
    const need: CrustChannelPair = [needed(source[0]), needed(source[1])];
    const linked = Math.min(need[0], need[1]);

    const channel = (side: 0 | 1): Channel => ({
        gain: 1,
        average: 1,
        re: response.re * source[side],
        im: response.im * source[side],
        linked,
        fallingTarget: need[side] + (linked - need[side]) * links.transient,
        risingTarget: need[side] + (linked - need[side]) * links.release,
    });

    return [channel(0), channel(1)];
}

/** One sample of a channel while the hit lasts. */
function holdChannel(envelope: CrustEnvelope, channel: Channel): void {
    const target = channel.linked < channel.gain ? channel.fallingTarget : channel.risingTarget;

    channel.gain = crustNextGain(envelope, channel.gain, channel.average, target);
    channel.average = crustNextAverage(envelope, channel.average, channel.gain);
}

/** Some samples of a channel coming back after the hit, at the release it has halfway through them. */
function releaseChannel(envelope: CrustEnvelope, channel: Channel, samples: number): void {
    const { gain, average } = channel;
    const averageKept = envelope.averaging ** samples;

    const halfKept = crustReleaseCoefficient(envelope, gain, average) ** (samples / 2);
    const halfGain = 1 - halfKept * (1 - gain);
    const halfAverageKept = Math.sqrt(averageKept);
    const halfAverage = halfAverageKept * average + ((1 - halfAverageKept) * (gain + halfGain)) / 2;

    const nextGain = 1 - crustReleaseCoefficient(envelope, halfGain, halfAverage) ** samples * (1 - gain);
    channel.gain = nextGain;
    channel.average = averageKept * average + ((1 - averageKept) * (gain + nextGain)) / 2;
}

/** The louder of left and right once the bands are summed, which is what the final stage has to catch. */
function summedPeak(bands: readonly Band[], stereoMode: CrustStereoMode): number {
    let firstRe = 0;
    let firstIm = 0;
    let secondRe = 0;
    let secondIm = 0;
    for (const band of bands) {
        firstRe += band[0].gain * band[0].re;
        firstIm += band[0].gain * band[0].im;
        secondRe += band[1].gain * band[1].re;
        secondIm += band[1].gain * band[1].im;
    }

    // Mid and side decode to their sum on the left and their difference on the right.
    if (stereoMode === 'ms') {
        const left = (firstRe + secondRe) ** 2 + (firstIm + secondIm) ** 2;
        const right = (firstRe - secondRe) ** 2 + (firstIm - secondIm) ** 2;
        return Math.sqrt(Math.max(left, right));
    }
    return Math.sqrt(Math.max(firstRe ** 2 + firstIm ** 2, secondRe ** 2 + secondIm ** 2));
}

/** Every gain Crust applies while one 100 ms hit, 6 dB over the ceiling, goes through it and after it. */
export function crustHitRun(settings: CrustHitSettings, hit: CrustHit, sampleRate: number): CrustHitRun {
    const envelope = crustEnvelope(settings, sampleRate);
    const links = crustLinkShares(settings);
    const splitsHz = crustSplitFrequencies(settings, sampleRate);
    const source = hitSource(hit.pan, settings.stereoMode);
    const hitResponses = crustBandResponses(splitsHz, sampleRate, hit.frequencyHz);

    const heard = detectorShare(settings, hit, sampleRate);
    const bands = hitResponses.map((response) => restingBand(response, source, heard, links));
    // A band the hit never takes over the ceiling keeps a gain of one throughout.
    const working = bands.filter((band) => band[0].linked < 1);

    const finalRelease = crustSmoothingCoefficient(FINAL_RELEASE_MS, sampleRate);
    let finalGain = 1;

    const lastHitSample = Math.round((HIT_MS * sampleRate) / 1_000) - 1;
    const frameSample = (index: number): number =>
        lastHitSample + Math.round(((CRUST_HIT_FIRST_MS + index) * sampleRate) / 1_000);
    const frameCount = CRUST_HIT_LAST_MS - CRUST_HIT_FIRST_MS + 1;
    const frames: CrustGainFrame[] = [];
    const readFrame = (): void => {
        const bandGains = bands.map((band): CrustChannelPair => [band[0].gain, band[1].gain]);
        frames.push({ bandGains, finalGain });
    };

    for (let sample = -envelope.rampBudget; sample <= lastHitSample; sample += 1) {
        for (const band of working) {
            holdChannel(envelope, band[0]);
            holdChannel(envelope, band[1]);
        }

        const wanted = sample >= 0 ? 1 / Math.max(1, summedPeak(bands, settings.stereoMode)) : 1;
        finalGain = wanted < finalGain ? wanted : finalRelease * finalGain + (1 - finalRelease) * wanted;

        if (sample === frameSample(frames.length)) {
            readFrame();
        }
    }

    const releaseStep = Math.round((RELEASE_STEP_MS * sampleRate) / 1_000);
    let sample = lastHitSample;
    while (frames.length < frameCount) {
        const due = frameSample(frames.length);
        const samples = Math.min(releaseStep, due - sample);

        for (const band of working) {
            releaseChannel(envelope, band[0], samples);
            releaseChannel(envelope, band[1], samples);
        }
        finalGain = 1 - (1 - finalGain) * finalRelease ** samples;
        sample += samples;

        if (sample === due) {
            readFrame();
        }
    }

    return { sampleRate, stereoMode: settings.stereoMode, splitsHz, source, hitResponses, frames };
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
