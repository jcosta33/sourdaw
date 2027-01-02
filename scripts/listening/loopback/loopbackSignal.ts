import { dbToAmplitude } from '../dsp';

export const DEFAULT_SWEEP_SAMPLE_RATE = 48_000;
export const DEFAULT_SWEEP_DURATION_SECONDS = 0.25;
export const DEFAULT_SWEEP_START_HZ = 200;
export const DEFAULT_SWEEP_END_HZ = 8000;
export const DEFAULT_SWEEP_LEVEL_DBFS = -18;
export const DEFAULT_PRE_SILENCE_SECONDS = 0.1;
export const DEFAULT_POST_SILENCE_SECONDS = 0.25;

export type LoopbackSignalOptions = {
    sampleRate?: number;
    durationSeconds?: number;
    startHz?: number;
    endHz?: number;
    levelDbfs?: number;
    preSilenceSeconds?: number;
    postSilenceSeconds?: number;
    includeClick?: boolean;
};

/**
 * Generates a deterministic Hann-tapered rising logarithmic sine sweep with an optional
 * leading marker click and leading/trailing silence margins for clean cross-correlation.
 */
export function generateLoopbackSweep(options: LoopbackSignalOptions = {}): Float32Array {
    const sampleRate = options.sampleRate ?? DEFAULT_SWEEP_SAMPLE_RATE;
    const durationSeconds = options.durationSeconds ?? DEFAULT_SWEEP_DURATION_SECONDS;
    const startHz = options.startHz ?? DEFAULT_SWEEP_START_HZ;
    const endHz = options.endHz ?? DEFAULT_SWEEP_END_HZ;
    const levelDbfs = options.levelDbfs ?? DEFAULT_SWEEP_LEVEL_DBFS;
    const preSilenceSeconds = options.preSilenceSeconds ?? DEFAULT_PRE_SILENCE_SECONDS;
    const postSilenceSeconds = options.postSilenceSeconds ?? DEFAULT_POST_SILENCE_SECONDS;
    const includeClick = options.includeClick ?? true;

    const amplitude = dbToAmplitude(levelDbfs);
    const preFrames = Math.max(0, Math.round(preSilenceSeconds * sampleRate));
    const clickGapFrames = includeClick ? Math.round(0.02 * sampleRate) : 0;
    const sweepFrames = Math.max(2, Math.round(durationSeconds * sampleRate));
    const postFrames = Math.max(0, Math.round(postSilenceSeconds * sampleRate));

    const totalFrames = preFrames + clickGapFrames + sweepFrames + postFrames;
    const samples = new Float32Array(totalFrames);

    if (includeClick && preFrames + 1 < totalFrames) {
        samples[preFrames] = amplitude;
        samples[preFrames + 1] = -0.5 * amplitude;
    }

    const sweepStart = preFrames + clickGapFrames;
    const sweepDuration = sweepFrames / sampleRate;
    const logRatio = Math.log(endHz / startHz);
    const rate = logRatio / sweepDuration;
    const denom = sweepFrames - 1;

    for (let index = 0; index < sweepFrames; index++) {
        const seconds = index / sampleRate;
        const phase = (2 * Math.PI * startHz * (Math.exp(rate * seconds) - 1)) / rate;
        const hann = 0.5 * (1 - Math.cos((2 * Math.PI * index) / denom));
        samples[sweepStart + index] = amplitude * hann * Math.sin(phase);
    }

    return samples;
}

export type SafetyProbeSignal = {
    samples: Float32Array;
    burstDurationSeconds: number;
};

/**
 * Generates a quiet -30 dBFS 0.1 s tone burst followed by a 0.25 s silence tail
 * to verify physical loopback routing and catch monitoring feedback safely.
 */
export function generateSafetyProbe(sampleRate = DEFAULT_SWEEP_SAMPLE_RATE): SafetyProbeSignal {
    const burstDurationSeconds = 0.1;
    const tailDurationSeconds = 0.25;
    const burstFrames = Math.round(burstDurationSeconds * sampleRate);
    const tailFrames = Math.round(tailDurationSeconds * sampleRate);
    const fadeFrames = Math.min(Math.floor(burstFrames / 4), Math.round(0.005 * sampleRate));
    const amplitude = dbToAmplitude(-30);
    const samples = new Float32Array(burstFrames + tailFrames);

    for (let index = 0; index < burstFrames; index++) {
        let envelope = 1;
        if (index < fadeFrames) {
            envelope = 0.5 * (1 - Math.cos((Math.PI * index) / fadeFrames));
        } else if (index >= burstFrames - fadeFrames) {
            const tailIndex = burstFrames - 1 - index;
            envelope = 0.5 * (1 - Math.cos((Math.PI * tailIndex) / fadeFrames));
        }
        const phase = (2 * Math.PI * 1000 * index) / sampleRate;
        samples[index] = amplitude * envelope * Math.sin(phase);
    }

    return { samples, burstDurationSeconds };
}
