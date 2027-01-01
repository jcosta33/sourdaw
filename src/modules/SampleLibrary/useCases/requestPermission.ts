import { requestPermission as requestPermissionFromRepo } from '../repositories/libraryPersistence/requestPermission';
import { removeWaveforms } from '../stores/waveformStore';

/**
 * Request file system permission for a browser directory handle that needs
 * re-authorisation. Returns true if permission was granted.
 */
export async function requestPermission(rootId: string): Promise<boolean> {
    const granted = await requestPermissionFromRepo(rootId);
    if (granted) {
        // Rows that failed while the folder could not be read are tried again.
        removeWaveforms((_sampleId, waveform) => waveform.libraryRootId === rootId && waveform.status === 'none');
    }
    return granted;
}
