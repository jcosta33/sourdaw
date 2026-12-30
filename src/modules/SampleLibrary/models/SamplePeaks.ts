import { type SampleRecord } from './LibraryTypes';

/** How many slices a row's waveform is drawn from. */
export const ROW_PEAK_COUNT = 150;

const BYTES_PER_MEBIBYTE = 1024 * 1024;
const UNCOMPRESSED_EXTENSIONS: ReadonlySet<string> = new Set(['wav', 'wave', 'aiff', 'aif']);
/** The largest files decoded for a row; a compressed one decodes to many times its size. */
const UNCOMPRESSED_LIMIT_BYTES = 32 * BYTES_PER_MEBIBYTE;
const COMPRESSED_LIMIT_BYTES = 8 * BYTES_PER_MEBIBYTE;

export function isTooLargeForPeaks(ext: string, sizeBytes: number): boolean {
    if (UNCOMPRESSED_EXTENSIONS.has(ext)) {
        return sizeBytes > UNCOMPRESSED_LIMIT_BYTES;
    }
    return sizeBytes > COMPRESSED_LIMIT_BYTES;
}

export type StoredSamplePeaks = {
    sampleId: string;
    libraryRootId: string;
    /** The sample record's file version when the peaks were taken. */
    fingerprint: string;
    peaks: readonly number[];
};

export type PeaksWorkerRequest = {
    /** The channels of each sound, one entry per sound. */
    sounds: Float32Array<ArrayBuffer>[][];
    count: number;
};

/** A record without a file time cannot tell a rescan whether its file is the one it was. */
export function canProveUnchanged(sample: Pick<SampleRecord, 'sync'>): boolean {
    return sample.sync.mtimeMs !== undefined;
}

/** Changes when a rescan finds another file behind the same record. */
export function readSampleFileVersion(sample: Pick<SampleRecord, 'sync'>): string {
    return `${sample.sync.sizeBytes ?? 'unknown'}:${sample.sync.mtimeMs ?? 'unknown'}`;
}
