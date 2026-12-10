import { audioBufferCache } from '../stores/audioBufferCache';
import { openAudioBufferResidencyHold } from '../stores/audioBufferResidencyHolds';
import { readLiveAudioBufferReferences } from '../stores/liveAudioBufferReferences';

type AudioBufferReplayPreparation =
    | { readonly status: 'ready'; readonly release: () => void }
    | { readonly status: 'refused'; readonly reason: string };

/**
 * The named buffers that are not resident and that the arrangement does not
 * already reference. A buffer the arrangement references without its audio
 * (missing media) was unplayable before the replay, so the replay does not
 * make it so; any other absent buffer would leave a restored clip silent.
 */
function findUnloadedBufferIds(bufferIds: readonly string[]): string[] {
    const liveReferences = readLiveAudioBufferReferences();
    return [...new Set(bufferIds)].filter((id) => !audioBufferCache.has(id) && !liveReferences.has(id));
}

function describeUnloadedAudio(unloadedIds: readonly string[], absentIds: readonly string[]): string {
    if (unloadedIds.some((id) => absentIds.includes(id))) {
        return 'the audio it restores is no longer stored';
    }
    return 'the audio it restores could not be read from storage';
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
 * applied or failed. When a named buffer still is not resident, the replay is
 * refused with the reason and nothing stays held: a replay that ran would
 * point a clip at audio that is not loaded.
 */
export async function prepareCachedAudioBuffersForReplay(
    bufferIds: readonly string[]
): Promise<AudioBufferReplayPreparation> {
    const hold = openAudioBufferResidencyHold();
    for (const id of bufferIds) {
        hold.retain(id);
    }
    let absentIds: readonly string[];
    try {
        ({ absent: absentIds } = await audioBufferCache.restoreUnpinned(bufferIds));
    } catch (error) {
        hold.release();
        throw error;
    }
    const unloadedIds = findUnloadedBufferIds(bufferIds);
    if (unloadedIds.length === 0) {
        return { status: 'ready', release: hold.release };
    }
    hold.release();
    return { status: 'refused', reason: describeUnloadedAudio(unloadedIds, absentIds) };
}
