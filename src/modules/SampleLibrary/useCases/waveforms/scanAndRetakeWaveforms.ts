import { canProveUnchanged } from '../../models/SamplePeaks';
import { deleteStoredPeaks } from '../../repositories/libraryPeaks/deleteStoredPeaks';
import { libraryStore } from '../../stores/libraryStore';
import { removeWaveforms } from '../../stores/waveformStore';

/**
 * Runs a root's scan, then lets the rows it cannot vouch for take their waveforms again: those whose record
 * cannot prove its file is unchanged, and those that have failed.
 */
export async function scanAndRetakeWaveforms(libraryRootId: string, scan: () => Promise<void>): Promise<void> {
    const unproven = new Set<string>();
    for (const sample of libraryStore.value?.samples ?? []) {
        if (sample.libraryRootId === libraryRootId && !canProveUnchanged(sample)) {
            unproven.add(sample.id);
        }
    }
    // Stored peaks go first, while the root is scanning and no row is asking for them.
    await deleteStoredPeaks(unproven);

    await scan();

    removeWaveforms(
        (sampleId, waveform) =>
            waveform.libraryRootId === libraryRootId && (waveform.status === 'none' || unproven.has(sampleId))
    );
}
