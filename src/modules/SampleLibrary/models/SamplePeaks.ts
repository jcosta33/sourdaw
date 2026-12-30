import { type SampleRecord } from './LibraryTypes';

/** How many slices a row's waveform is drawn from. */
export const ROW_PEAK_COUNT = 150;

export type StoredSamplePeaks = {
    sampleId: string;
    libraryRootId: string;
    /** The size and time of the audio the peaks were taken from. */
    fingerprint: string;
    peaks: readonly number[];
};

export type PeaksWorkerRequest = {
    /** The channels of each sound, one entry per sound. */
    sounds: Float32Array[][];
    count: number;
};

/** The loudest magnitude in each of `count` equal slices, across every channel. */
export function readSamplePeaks(channels: readonly Float32Array[], count: number): number[] {
    return Array.from({ length: count }, (_, slice) => {
        let peak = 0;
        for (const channel of channels) {
            const start = Math.floor((slice * channel.length) / count);
            const end = Math.floor(((slice + 1) * channel.length) / count);
            for (const value of channel.subarray(start, end)) {
                peak = Math.max(peak, Math.abs(value));
            }
        }
        return peak;
    });
}

export function readBufferChannels(buffer: AudioBuffer): Float32Array[] {
    return Array.from({ length: buffer.numberOfChannels }, (_, index) => buffer.getChannelData(index));
}

/** Changes when a rescan finds another file behind the same record. */
export function readSampleFileVersion(sample: Pick<SampleRecord, 'sync'>): string {
    return `${sample.sync.sizeBytes ?? 'unknown'}:${sample.sync.mtimeMs ?? 'unknown'}`;
}
