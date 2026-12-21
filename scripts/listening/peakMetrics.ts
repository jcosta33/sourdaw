import { amplitudeToDb, MAX_LISTED_EVENTS, type Channels } from './dsp';

/** A run this long at full scale is a flattened waveform, not a lone loud sample. */
const CLIP_MIN_RUN_SAMPLES = 3;
/** One LSB below full scale at 16 bits still counts as the rail. */
const CLIP_THRESHOLD = 0.999;

export type ClipEvent = { timeSeconds: number; channel: number; samples: number };
export type ClippingMetrics = { count: number; events: ClipEvent[] };
export type DcOffsetMetrics = { perChannel: { channel: number; mean: number; dbfs: number }[]; maxDbfs: number };

export function measureSamplePeakDbfs(channels: Channels, length: number): number {
    let peak = 0;
    for (const channel of channels) {
        for (let index = 0; index < length; index++) {
            const value = Math.abs(channel[index]!);
            if (value > peak) {
                peak = value;
            }
        }
    }
    return amplitudeToDb(peak);
}

export function measureClipping(channels: Channels, length: number, sampleRate: number): ClippingMetrics {
    const events: ClipEvent[] = [];
    let count = 0;
    const closeRun = (channel: number, start: number, end: number) => {
        if (end - start < CLIP_MIN_RUN_SAMPLES) {
            return;
        }
        count++;
        if (events.length < MAX_LISTED_EVENTS) {
            events.push({ timeSeconds: start / sampleRate, channel, samples: end - start });
        }
    };
    for (const [channelIndex, channel] of channels.entries()) {
        let runStart = -1;
        for (let index = 0; index < length; index++) {
            const clipped = Math.abs(channel[index]!) >= CLIP_THRESHOLD;
            if (clipped && runStart < 0) {
                runStart = index;
            } else if (!clipped && runStart >= 0) {
                closeRun(channelIndex, runStart, index);
                runStart = -1;
            }
        }
        if (runStart >= 0) {
            closeRun(channelIndex, runStart, length);
        }
    }
    events.sort((a, b) => a.timeSeconds - b.timeSeconds);
    return { count, events };
}

export function measureDcOffset(channels: Channels, length: number): DcOffsetMetrics {
    const perChannel = channels.map((channel, index) => {
        let sum = 0;
        for (let sample = 0; sample < length; sample++) {
            sum += channel[sample]!;
        }
        const mean = length > 0 ? sum / length : 0;
        return { channel: index, mean, dbfs: amplitudeToDb(Math.abs(mean)) };
    });
    const maxDbfs = perChannel.reduce((max, entry) => Math.max(max, entry.dbfs), amplitudeToDb(0));
    return { perChannel, maxDbfs };
}
