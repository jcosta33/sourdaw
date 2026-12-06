import { trackStore } from '#/modules/Arrangement/stores';

import { kneadStore, type KneadClipState } from '../stores/kneadStore';

import { expandClipKneadState } from './expandClipKneadState';

function isSafeRecordKey(key: string): boolean {
    return key !== '__proto__' && key !== 'constructor' && key !== 'prototype';
}

/**
 * Shallow reference-equality for the per-clip Knead state maps.
 * {@link expandClipKneadState} preserves the existing clip-state reference
 * whenever an expanded `ClipKneadState` is structurally unchanged, so
 * reference equality here accurately detects whether any clip actually changed.
 */
function clipsAreEqual(a: Record<string, KneadClipState>, b: Record<string, KneadClipState>): boolean {
    const aKeys = Object.keys(a);
    if (aKeys.length !== Object.keys(b).length) {
        return false;
    }
    for (const key of aKeys) {
        if (!Object.hasOwn(b, key) || a[key] !== b[key]) {
            return false;
        }
    }
    return true;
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

    const { tracks } = trackStoreValue;
    // Copy lazily on the first changed clip so in-memory-only entries (clips
    // not yet represented in the projected trackStore) survive while unchanged
    // re-hydrations allocate nothing.
    let mergedClips: Record<string, KneadClipState> | null = null;

    for (const track of tracks) {
        for (const clip of track.clips) {
            if (clip.kneadState && isSafeRecordKey(clip.id)) {
                const existing = currentKnead.clips[clip.id];
                const hydrated = expandClipKneadState(clip.id, clip.kneadState, existing);
                if (hydrated && hydrated !== existing) {
                    mergedClips ??= Object.assign({}, currentKnead.clips);
                    mergedClips[clip.id] = hydrated;
                }
            }
        }
    }

    if (!mergedClips || clipsAreEqual(currentKnead.clips, mergedClips)) {
        return;
    }

    kneadStore.set({
        ...currentKnead,
        clips: mergedClips,
    });
}
