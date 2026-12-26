import { MAX_LISTED_EVENTS, type Channels } from './dsp';

/** One run of consecutive frames in which at least one channel holds NaN or an infinity. */
export type NonFiniteEvent = { timeSeconds: number; durationSeconds: number };

export type NonFiniteMetrics = {
    /** Runs of consecutive non-finite frames. */
    count: number;
    /** Non-finite samples across all channels. */
    samples: number;
    events: NonFiniteEvent[];
};

/**
 * A capture that holds NaN or an infinity is broken audio, and every level, null and
 * click measure would otherwise mistake it for silence or for a perfect match. The
 * analyzer therefore counts these samples on the raw channels, and every other metric
 * reads {@link replaceNonFinite} output instead.
 */
export function measureNonFinite(channels: Channels, length: number, sampleRate: number): NonFiniteMetrics {
    const events: NonFiniteEvent[] = [];
    let count = 0;
    let samples = 0;
    let runStart = -1;
    for (let frame = 0; frame <= length; frame++) {
        let bad = false;
        if (frame < length) {
            for (const channel of channels) {
                if (!Number.isFinite(channel[frame])) {
                    samples++;
                    bad = true;
                }
            }
        }
        if (bad && runStart < 0) {
            runStart = frame;
        }
        if (!bad && runStart >= 0) {
            count++;
            if (events.length < MAX_LISTED_EVENTS) {
                events.push({ timeSeconds: runStart / sampleRate, durationSeconds: (frame - runStart) / sampleRate });
            }
            runStart = -1;
        }
    }
    return { count, samples, events };
}

/**
 * Copies of the channels in which every non-finite sample holds the last finite value of
 * its channel (0 before the first). A held value is neither silence nor a step at the start
 * of the run, so the other metrics keep measuring the audio around the fault. Channels
 * without a fault are returned as they are.
 */
export function replaceNonFinite(channels: Channels, length: number): Channels {
    return channels.map((channel) => {
        let clean = true;
        for (let index = 0; index < length; index++) {
            if (!Number.isFinite(channel[index])) {
                clean = false;
                break;
            }
        }
        if (clean) {
            return channel;
        }
        const copy = new Float32Array(channel.length);
        let held = 0;
        for (let index = 0; index < channel.length; index++) {
            const value = channel[index]!;
            if (Number.isFinite(value)) {
                held = value;
            }
            copy[index] = held;
        }
        return copy;
    });
}
