import { trackStore } from '#/modules/Arrangement/stores';

import { isSafeRecordKey } from '../models/KneadSanitizeGuards';
import { kneadStore, type KneadClipState } from '../stores/kneadStore';

import { expandClipKneadState } from './expandClipKneadState';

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

    const { tracks } = trackStoreValue;
    // Copy lazily on the first changed clip so in-memory-only entries (clips
    // not yet represented in the projected trackStore) survive while unchanged
    // re-hydrations allocate nothing.
    let mergedClips: Record<string, KneadClipState> | null = null;

    for (const track of tracks) {
        for (const clip of track.clips) {
            if (!clip.kneadState || !isSafeRecordKey(clip.id)) {
                continue;
            }
            const existing = Object.hasOwn(currentKnead.clips, clip.id) ? currentKnead.clips[clip.id] : undefined;
            const hydrated = expandClipKneadState(clip.id, clip.kneadState, existing);
            if (hydrated && hydrated !== existing) {
                mergedClips ??= Object.assign({}, currentKnead.clips);
                mergedClips[clip.id] = hydrated;
            }
        }
    }

    if (!mergedClips) {
        return;
    }

    kneadStore.set({
        ...currentKnead,
        clips: mergedClips,
    });
}
