import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';

import { type TrackStoreState } from '../../stores/trackStore';
import { collectAudioBufferIdFields } from '../collectAudioBufferIdFields';
import { readUndoHistoryAudioBufferIds } from '../readUndoHistoryAudioBufferIds';

/**
 * The reverse caches its mirrored audio under its minted id, so an id the cache, any clip of the project
 * or any undo entry already names, the clip's own among them, would overwrite audio a clip or a later
 * undo replay still needs. The cache is bounded, so it alone cannot say an id is free.
 */
function isAudioBufferInUse(bufferId: string, trackState: TrackStoreState | null | undefined): boolean {
    return (
        getCachedAudioBuffer({ bufferId }) !== null ||
        collectAudioBufferIdFields(trackState).includes(bufferId) ||
        readUndoHistoryAudioBufferIds().has(bufferId)
    );
}

/**
 * Refuses a supplied reversed buffer id when it is blank or already in use by the audio cache,
 * project track state, or undo/redo history. Returns `null` when the id is absent or free.
 */
export function findReversedBufferIdRefusal(
    reversedBufferId: string | undefined,
    trackState: TrackStoreState | null | undefined
): string | null {
    if (reversedBufferId === undefined) {
        return null;
    }
    if (reversedBufferId.trim() === '') {
        return 'The reversed buffer ID must not be blank';
    }
    if (isAudioBufferInUse(reversedBufferId, trackState)) {
        return `Audio buffer "${reversedBufferId}" already exists, so it cannot hold the reversed audio`;
    }
    return null;
}
