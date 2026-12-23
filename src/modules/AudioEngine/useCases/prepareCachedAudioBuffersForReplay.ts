import { audioBufferCache } from '../stores/audioBufferCache';
import { openAudioBufferResidencyHold } from '../stores/audioBufferResidencyHolds';
import { readLiveAudioBufferReferences } from '../stores/liveAudioBufferReferences';

type AudioBufferReplayPreparation =
    | {
          readonly status: 'ready';
          readonly release: () => void;
          /** Named buffers still not resident, which the replay restores without audio. */
          readonly unloadedBufferIds: readonly string[];
          /** Those of them the arrangement did not already reference without audio. */
          readonly newlyMissingBufferIds: readonly string[];
      }
    | { readonly status: 'refused'; readonly reason: string };

/**
 * A buffer the arrangement already references without its audio (missing
 * media) was unplayable before the replay, so the replay does not make it so.
 */
function excludeAlreadyMissing(unloadedBufferIds: readonly string[]): string[] {
    const liveReferences = readLiveAudioBufferReferences();
    return unloadedBufferIds.filter((id) => !liveReferences.has(id));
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
 * Only a project transition superseding the restore or a storage that could not
 * be read at all (it would not open, or its read transaction failed) refuses
 * the replay, with nothing held — and for an unreadable storage only when a
 * named buffer that was not already missing media stays unloaded, because a
 * later retry can still load the audio. A buffer storage no longer holds
 * usable audio for (no record, one that is invalid, leased or superseded, or
 * one whose PCM cannot be read back) is gone for good, so the replay applies as
 * it would without this preparation and reports the buffer in
 * `unloadedBufferIds` for its caller to flag, and in `newlyMissingBufferIds`
 * unless it was already missing.
 */
export async function prepareCachedAudioBuffersForReplay(
    bufferIds: readonly string[],
    options?: { readonly isCurrent?: () => boolean }
): Promise<AudioBufferReplayPreparation> {
    const hold = openAudioBufferResidencyHold();
    for (const id of bufferIds) {
        hold.retain(id);
    }
    // Only a ready result hands the hold to the caller; every other exit releases it here.
    let handedOff = false;
    try {
        const admittedTransitionRevision = audioBufferCache.readTransitionRevision();
        function isCurrent(): boolean {
            return (
                audioBufferCache.readTransitionRevision() === admittedTransitionRevision &&
                options?.isCurrent?.() !== false
            );
        }
        if (!isCurrent()) {
            return { status: 'refused', reason: 'the project changed before the audio finished loading' };
        }
        const { readFailed, superseded } = await audioBufferCache.restoreUnpinned(bufferIds, isCurrent);
        if (superseded === true || !isCurrent()) {
            return { status: 'refused', reason: 'the project changed before the audio finished loading' };
        }
        const unloadedBufferIds = bufferIds.filter((id) => !audioBufferCache.has(id));
        const newlyMissingBufferIds = excludeAlreadyMissing(unloadedBufferIds);
        if (readFailed && newlyMissingBufferIds.length > 0) {
            return { status: 'refused', reason: 'the audio it restores could not be read from storage' };
        }
        handedOff = true;
        return { status: 'ready', release: hold.release, unloadedBufferIds, newlyMissingBufferIds };
    } finally {
        if (!handedOff) {
            hold.release();
        }
    }
}
