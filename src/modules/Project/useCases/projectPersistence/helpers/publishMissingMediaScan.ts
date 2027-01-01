import { trackStore } from '#/modules/Arrangement/stores';
import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';

import { committedLoopSlotsPort } from '../../../ports/committedLoopSlotsPort';
import { type MissingMediaItem, missingMediaStore } from '../../../stores/missingMediaStore';
import { readOpenProjectAudioArrivesFromSession } from '../../../stores/projectAudioArrival';

import { collectMissingMedia } from './collectMissingMedia';

/**
 * Scan the open project's audio references against the audio buffer cache and
 * publish the whole result, a clean one included, so the record always
 * describes the project as it is now. No track state means no project to make
 * a claim about, which clears the record rather than leave stale rows.
 */
export function publishMissingMediaScan(): MissingMediaItem[] {
    // A shared project receives its audio through the session. Local absence is
    // not missing media until the project is next opened on its own.
    let items: MissingMediaItem[];
    if (readOpenProjectAudioArrivesFromSession()) {
        items = [];
    } else {
        items = collectMissingMedia(
            trackStore.value?.tracks ?? [],
            (bufferId) => getCachedAudioBuffer({ bufferId }) !== null,
            committedLoopSlotsPort.read('publishMissingMediaScan').readSlots()
        );
    }
    missingMediaStore.set({ items });
    return items;
}
