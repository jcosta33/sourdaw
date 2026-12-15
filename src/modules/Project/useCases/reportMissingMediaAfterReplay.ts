import { notifyUser } from '#/utils/Notification/notifyUser';

import { publishMissingMediaScan } from './projectPersistence/helpers/publishMissingMediaScan';
import { summarizeMissingMediaLabels } from './projectPersistence/helpers/summarizeMissingMediaLabels';

/**
 * After an undo, redo or revert has applied while audio it names stayed
 * unloaded because storage no longer holds it, rescan the project so every
 * clip it brought back without audio is listed as missing media (where it can
 * be relinked), and warn once naming the clips on `newlyMissingBufferIds`,
 * the buffers whose audio was not already missing before the replay. The
 * rescan publishes the whole record, so rows the load found stay listed while
 * their audio is still missing. A replay that brought back nothing on those
 * buffers warns nothing.
 */
export function reportMissingMediaAfterReplay(newlyMissingBufferIds: readonly string[]): void {
    const newlyMissing = new Set(newlyMissingBufferIds);
    const restored = publishMissingMediaScan().filter((item) => newlyMissing.has(item.bufferId));
    if (restored.length === 0) {
        return;
    }
    notifyUser(
        `Audio missing from storage for: ${summarizeMissingMediaLabels(restored)} — relink the audio files`,
        'warning'
    );
}
