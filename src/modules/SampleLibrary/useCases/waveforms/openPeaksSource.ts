import { FACTORY_LIBRARY_ROOT_ID } from '#/modules/FactorySynthesis/useCases';

import { type SampleRecord } from '../../models/LibraryTypes';
import { ROW_PEAK_COUNT, readSampleFileVersion } from '../../models/SamplePeaks';
import { decodeSampleChannels } from '../../repositories/libraryPeaks/decodeSampleChannels';
import { reduceSamplePeaks } from '../../repositories/libraryPeaks/reduceSamplePeaks';
import { resolveDroppedSampleFile } from '../resolveDroppedSampleFile';

import { readFactorySamplePeaks } from './readFactorySamplePeaks';

type PeaksSource = {
    fingerprint: string;
    takePeaks: () => Promise<number[] | undefined>;
};

async function takeFilePeaks(file: File): Promise<number[] | undefined> {
    const channels = await decodeSampleChannels(file);
    const [peaks] = await reduceSamplePeaks({ sounds: [channels], count: ROW_PEAK_COUNT });
    return peaks;
}

/** Where a sample's peaks come from, and what tells that audio apart from an earlier one. */
export async function openPeaksSource(sample: SampleRecord): Promise<PeaksSource | undefined> {
    if (sample.libraryRootId === FACTORY_LIBRARY_ROOT_ID) {
        return { fingerprint: readSampleFileVersion(sample), takePeaks: () => readFactorySamplePeaks(sample.id) };
    }
    const resolved = await resolveDroppedSampleFile({
        libraryRootId: sample.libraryRootId,
        relativePath: sample.relativePath,
        fallbackName: sample.displayName,
    });
    if (resolved.status !== 'resolved') {
        return undefined;
    }
    // The desktop reader builds a new File, whose time is the time of the read.
    let modified = sample.sync.mtimeMs;
    if (resolved.provider === 'browser') {
        modified = resolved.file.lastModified;
    }
    return {
        fingerprint: `${resolved.file.size}:${modified ?? 'unknown'}`,
        takePeaks: () => takeFilePeaks(resolved.file),
    };
}
