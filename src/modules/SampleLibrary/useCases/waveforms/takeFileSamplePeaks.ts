import { type SampleRecord } from '../../models/LibraryTypes';
import { ROW_PEAK_COUNT, isTooLargeForPeaks } from '../../models/SamplePeaks';
import { decodeSampleChannels } from '../../repositories/libraryPeaks/decodeSampleChannels';
import { reduceSamplePeaks } from '../../repositories/libraryPeaks/reduceSamplePeaks';
import { libraryStore } from '../../stores/libraryStore';
import { isNativeSampleLibraryRuntimeAvailable } from '../isNativeSampleLibraryRuntimeAvailable';
import { resolveDroppedSampleFile } from '../resolveDroppedSampleFile';

import { readNativeSampleSize } from './readNativeSampleSize';

/** A file's row peaks; nothing when the file cannot be reached or is too large to decode for a row. */
export async function takeFileSamplePeaks(sample: SampleRecord): Promise<number[] | undefined> {
    const root = libraryStore.value?.roots.find((candidate) => candidate.id === sample.libraryRootId);
    // Resolving a desktop sample reads the whole file, so its size has to be known to fit before that.
    if (isNativeSampleLibraryRuntimeAvailable() && root?.provider === 'desktop' && root.rootRef) {
        const listedBytes = await readNativeSampleSize(root.rootRef, sample.relativePath);
        if (listedBytes === undefined || isTooLargeForPeaks(sample.ext, listedBytes)) {
            return undefined;
        }
    }

    const resolved = await resolveDroppedSampleFile({
        libraryRootId: sample.libraryRootId,
        relativePath: sample.relativePath,
        fallbackName: sample.displayName,
    });
    if (resolved.status !== 'resolved' || isTooLargeForPeaks(sample.ext, resolved.file.size)) {
        return undefined;
    }
    const channels = await decodeSampleChannels(resolved.file);
    const [peaks] = await reduceSamplePeaks({ sounds: [channels], count: ROW_PEAK_COUNT });
    return peaks;
}
