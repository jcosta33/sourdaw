import { canProveUnchanged } from '../../models/SamplePeaks';
import { deleteStoredPeaks } from '../../repositories/libraryPeaks/deleteStoredPeaks';
import { libraryStore } from '../../stores/libraryStore';
import { removeWaveforms } from '../../stores/waveformStore';

/**
 * Runs a root's scan, then lets the rows it cannot vouch for take their waveforms again: those whose record
 * cannot prove its file is unchanged, those that have failed, and those still unanswered.
 */
export async function scanAndRetakeWaveforms(libraryRootId: string, scan: () => Promise<void>): Promise<void> {
    const unproven = new Set<string>();
    for (const sample of libraryStore.value?.samples ?? []) {
        if (sample.libraryRootId === libraryRootId && !canProveUnchanged(sample)) {
            unproven.add(sample.id);
        }
    }
    // Their unfinished requests go first, so none can write old peaks back once the stored ones are gone.
    removeWaveforms(
        (sampleId, waveform) =>
            unproven.has(sampleId) && (waveform.status === 'queued' || waveform.status === 'reading')
    );
    await deleteStoredPeaks(unproven);

    await scan();

    // A request still unanswered may never be, so only drawn rows that the records vouch for are kept.
    removeWaveforms(
        (sampleId, waveform) =>
            waveform.libraryRootId === libraryRootId && (waveform.status !== 'drawn' || unproven.has(sampleId))
    );
}
