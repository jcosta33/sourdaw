import { trackStore, type ClipKneadState, type Track } from '#/modules/Arrangement/stores';

import { isRecord, isSafeRecordKey } from '../models/KneadSanitizeGuards';
import { kneadStore, type KneadClipState } from '../stores/kneadStore';

import { expandClipKneadState } from './expandClipKneadState';

function readOwnClip(clips: Record<string, KneadClipState>, clipId: string): KneadClipState | undefined {
    return Object.hasOwn(clips, clipId) ? clips[clipId] : undefined;
}

function writeMergedClip(
    baseClips: Record<string, KneadClipState>,
    mergedClips: Record<string, KneadClipState> | null,
    clipId: string,
    hydrated: KneadClipState
): Record<string, KneadClipState> {
    if (mergedClips) {
        mergedClips[clipId] = hydrated;
        return mergedClips;
    }
    return { ...baseClips, [clipId]: hydrated };
}

function collectProjectedClipStates(tracks: readonly Track[]): Map<string, ClipKneadState> {
    const byClipId = new Map<string, ClipKneadState>();
    for (const track of tracks) {
        for (const clip of track.clips) {
            if (!clip.kneadState || !isSafeRecordKey(clip.id)) {
                continue;
            }
            if (!isRecord(clip.kneadState) || !Array.isArray(clip.kneadState.blobs)) {
                continue;
            }
            byClipId.set(clip.id, clip.kneadState);
        }
    }
    return byClipId;
}

function collectMergedClips(
    tracks: readonly Track[],
    baseClips: Record<string, KneadClipState>
): Record<string, KneadClipState> | null {
    // Copy lazily on the first changed clip so in-memory-only entries (clips
    // not yet represented in the projected trackStore) survive while unchanged
    // re-hydrations allocate nothing.
    let mergedClips: Record<string, KneadClipState> | null = null;

    for (const [clipId, projected] of collectProjectedClipStates(tracks)) {
        const existing = readOwnClip(baseClips, clipId);
        const hydrated = expandClipKneadState(clipId, projected, existing);
        if (!hydrated || hydrated === existing) {
            continue;
        }
        mergedClips = writeMergedClip(baseClips, mergedClips, clipId, hydrated);
    }

    return mergedClips;
}

/**
 * Hydrates the kneadStore with pitch-correction data extracted from
 * the clips in the trackStore.
 *
 * Expands each persisted `ClipKneadState` into a complete `KneadClipState`,
 * preserving Knead-owned clip and per-blob tuning fields on already-hydrated
 * clips and merging on top of existing kneadStore entries so session-only
 * in-memory clips (not yet persisted on the Arrangement clip) survive. The
 * store is only written when the merged result actually differs, so
 * re-projecting an unchanged document does not spuriously trigger downstream
 * engine re-syncs.
 */
export function hydrateKneadFromTrackStore(): void {
    const trackStoreValue = trackStore.value;
    if (!trackStoreValue) {
        return;
    }

    const currentKnead = kneadStore.value;
    if (!currentKnead) {
        return;
    }

    const mergedClips = collectMergedClips(trackStoreValue.tracks, currentKnead.clips);
    if (!mergedClips) {
        return;
    }

    kneadStore.set({
        ...currentKnead,
        clips: mergedClips,
    });
}
