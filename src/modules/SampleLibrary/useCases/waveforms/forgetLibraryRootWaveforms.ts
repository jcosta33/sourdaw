import { deleteStoredPeaksForRoot } from '../../repositories/libraryPeaks/deleteStoredPeaksForRoot';
import { removeRootWaveforms } from '../../stores/waveformStore';

export async function forgetLibraryRootWaveforms(libraryRootId: string): Promise<void> {
    // Memory goes first and without waiting, so a running job finds its claim gone before it can store.
    removeRootWaveforms(libraryRootId);
    await deleteStoredPeaksForRoot(libraryRootId);
}
