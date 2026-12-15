import { resolveEligibleClipWriteTarget } from './resolveEligibleClipWriteTarget';
import { type Clip, type Track, trackStore } from './trackStore';

/**
 * Efficient single-clip update. Owned by Arrangement (mutates `trackStore`'s
 * authoritative state). Colocated with the store — NOT in `useCases/` — so
 * Arrangement-owned operations can reuse one eligibility and replacement path.
 * Returning null from the updater refuses without publishing a replacement.
 *
 * Only clones the one containing track and its clips array — avoids the
 * full-project re-map that a naive `trackStore.set({...state, tracks: ...})`
 * incurs.
 */
export function updateClipInStoreIf(clipId: string, updater: (clip: Clip) => Clip | null): boolean {
    const target = resolveEligibleClipWriteTarget({ clipId });
    if (target.status !== 'eligible' || !('clipId' in target)) {
        return false;
    }

    const state = trackStore.value;
    if (!state) {
        return false;
    }

    const trackIdx = state.tracks.findIndex((track) => track.id === target.trackId);
    if (trackIdx === -1) {
        return false;
    }

    const targetTrack = state.tracks[trackIdx]!;
    const clipIdx = targetTrack.clips.findIndex((clip) => clip.id === target.clipId);
    if (clipIdx === -1) {
        return false;
    }

    const updatedClip = updater(targetTrack.clips[clipIdx]!);
    if (updatedClip === null) {
        return false;
    }
    const nextClips = targetTrack.clips.slice();
    nextClips[clipIdx] = updatedClip;

    const nextTracks: Track[] = state.tracks.slice();
    nextTracks[trackIdx] = { ...targetTrack, clips: nextClips };

    trackStore.set({ ...state, tracks: nextTracks });
    return true;
}

/** Replace an eligible clip through the shared Arrangement write path. */
export function updateClipInStore(clipId: string, updater: (clip: Clip) => Clip): boolean {
    return updateClipInStoreIf(clipId, updater);
}
