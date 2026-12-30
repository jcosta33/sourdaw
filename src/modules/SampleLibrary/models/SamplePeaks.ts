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

/** Changes when a rescan finds another file behind the same record. */
export function readSampleFileVersion(sample: Pick<SampleRecord, 'sync'>): string {
    return `${sample.sync.sizeBytes ?? 'unknown'}:${sample.sync.mtimeMs ?? 'unknown'}`;
}
