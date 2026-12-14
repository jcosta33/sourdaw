import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { arrangementStore } from '#/modules/Project/stores';

import { type TrackStoreState } from '../../stores/trackStore';
import { collectAudioBufferIdFields } from '../collectAudioBufferIdFields';
import { readUndoHistoryAudioBufferIds } from '../readUndoHistoryAudioBufferIds';

function isBufferInInactiveArrangements(bufferId: string): boolean {
    const arrangementState = arrangementStore.value;
    if (!arrangementState) {
        return false;
    }
    for (const arrangement of arrangementState.arrangements) {
        if (arrangement.id === arrangementState.activeArrangementId) {
            continue;
        }
        if (
            collectAudioBufferIdFields(arrangement.tracks).includes(bufferId) ||
            (arrangement.takeLanes !== undefined &&
                collectAudioBufferIdFields(arrangement.takeLanes).includes(bufferId))
        ) {
            return true;
        }
    }
    return false;
}

/**
 * The reverse caches its mirrored audio under its minted id, so an id the cache, any clip of the project
 * (including inactive arrangements), or any undo entry already names, the clip's own among them, would
 * overwrite audio a clip or a later undo replay still needs. The cache is bounded, so it alone cannot say an id is free.
 */
function isAudioBufferInUse(bufferId: string, trackState: TrackStoreState | null | undefined): boolean {
    return (
        getCachedAudioBuffer({ bufferId }) !== null ||
        collectAudioBufferIdFields(trackState).includes(bufferId) ||
        isBufferInInactiveArrangements(bufferId) ||
        readUndoHistoryAudioBufferIds().has(bufferId)
    );
}

/**
 * Refuses a supplied reversed buffer id when it is blank or already in use by the audio cache,
 * active project track state, inactive arrangements, or undo/redo history. Returns `null` when the id is absent or free.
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
