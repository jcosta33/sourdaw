/** How long a sample is and how loud each slice of it gets: what a waveform needs once the audio is let go. */
export type SampleOutline = { id: string; durationSec: number; peaks: readonly number[] };

const COLUMNS = 200;
const SAMPLES_PER_SLICE = 250_000;

function yieldToEventLoop(): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, 0);
    });
}

function readColumnPeak(channels: readonly Float32Array[], column: number, count: number): number {
    let peak = 0;
    for (const channel of channels) {
        const start = Math.floor((column * channel.length) / count);
        const end = Math.floor(((column + 1) * channel.length) / count);
        for (const value of channel.subarray(start, end)) {
            peak = Math.max(peak, Math.abs(value));
        }
    }
    return peak;
}

/**
 * The loudest magnitude in each of `count` equal parts, across every channel, read in slices that leave the
 * event loop free between them. Null once `signal` aborts. The channels are asked for again in every column,
 * because a buffer that starts playing takes back the views it handed out before.
 */
export async function readSamplePeaks(
    readChannels: () => readonly Float32Array[],
    count: number,
    signal: AbortSignal
): Promise<number[] | null> {
    const channels = readChannels();
    const samplesPerColumn = Math.ceil((channels[0]?.length ?? 0) / count) * channels.length;
    const peaks: number[] = [];
    let readSinceYield = SAMPLES_PER_SLICE;
    for (let column = 0; column < count; column += 1) {
        if (readSinceYield >= SAMPLES_PER_SLICE) {
            await yieldToEventLoop();
            readSinceYield = 0;
        }
        if (signal.aborted) {
            return null;
        }
        peaks.push(readColumnPeak(readChannels(), column, count));
        readSinceYield += samplesPerColumn;
    }
    return peaks;
}

export function readBufferChannels(buffer: AudioBuffer): Float32Array<ArrayBuffer>[] {
    return Array.from({ length: buffer.numberOfChannels }, (_, index) => buffer.getChannelData(index));
}

export async function readSampleOutline(
    id: string,
    buffer: AudioBuffer,
    signal: AbortSignal
): Promise<SampleOutline | null> {
    const durationSec = buffer.duration;
    const peaks = await readSamplePeaks(() => readBufferChannels(buffer), COLUMNS, signal);
    if (peaks === null) {
        return null;
    }
    return { id, durationSec, peaks };
}
