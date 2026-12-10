import { audioBufferCache } from '../stores/audioBufferCache';
import { openAudioBufferResidencyHold } from '../stores/audioBufferResidencyHolds';
import { readLiveAudioBufferReferences } from '../stores/liveAudioBufferReferences';

type AudioBufferReplayPreparation =
    | {
          readonly status: 'ready';
          readonly release: () => void;
          /** Named buffers storage no longer holds, which the replay restores without audio. */
          readonly unloadedBufferIds: readonly string[];
      }
    | { readonly status: 'refused'; readonly reason: string };

/**
 * The named buffers that are not resident and that the arrangement does not
 * already reference. A buffer the arrangement references without its audio
 * (missing media) was unplayable before the replay, so the replay does not
 * make it so.
 */
function findUnloadedBufferIds(bufferIds: readonly string[]): string[] {
    const liveReferences = readLiveAudioBufferReferences();
    return bufferIds.filter((id) => !audioBufferCache.has(id) && !liveReferences.has(id));
}

/**
 * Make the buffers an undo or redo entry names resident before it replays.
 * The cache does not keep a buffer only the history names once its PCM is
 * durably stored, and a reload drops every buffer no clip referenced at load,
 * so each absent one is read back from the PCM stored for it, in this session
 * or an earlier one, under the same admission as any other restore of stored
 * audio (`restoreUnpinned`). Every named id is held until the returned release
 * runs, so writes racing the replay cannot evict it again before the restored
 * clip references it; call the release in a `finally` once the entry has
 * applied or failed.
 *
 * Only a storage that could not be read refuses the replay, with nothing
 * held, because a later retry can still load the audio. A buffer storage no
 * longer holds (no record, or one that is invalid, leased or superseded) is
 * gone for good, so the replay applies as it would without this preparation
 * and reports the buffer in `unloadedBufferIds` for its caller to flag.
 */
export async function prepareCachedAudioBuffersForReplay(
    bufferIds: readonly string[]
): Promise<AudioBufferReplayPreparation> {
    const hold = openAudioBufferResidencyHold();
    for (const id of bufferIds) {
        hold.retain(id);
    }
    let readFailed: boolean;
    try {
        ({ readFailed } = await audioBufferCache.restoreUnpinned(bufferIds));
    } catch (error) {
        hold.release();
        throw error;
    }
    const unloadedBufferIds = findUnloadedBufferIds(bufferIds);
    if (readFailed && unloadedBufferIds.length > 0) {
        hold.release();
        return { status: 'refused', reason: 'the audio it restores could not be read from storage' };
    }
    return { status: 'ready', release: hold.release, unloadedBufferIds };
}
