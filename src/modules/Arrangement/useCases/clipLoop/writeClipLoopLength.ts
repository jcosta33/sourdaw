import { unstoredLoopLengthEntry } from '#/utils/clipLoopOrigin';

import { type Clip } from '../../models/Track';

/**
 * What an edit does to a clip's stored loop length. `played` is a fresh edit:
 * write out the length the clip played before it, if it stores none. `unchanged`
 * leaves the key as it is, as a history entry recorded before the length was
 * carried expects. A number restores that length and `null` removes the key.
 */
export type ClipLoopLengthWrite = number | null | 'played' | 'unchanged';

/** The edited clip with its loop length written; `before` is the clip the edit started from. */
export function writeClipLoopLength(before: Clip, edited: Clip, write: ClipLoopLengthWrite): Clip {
    if (write === 'unchanged') {
        return edited;
    }
    if (write === 'played') {
        return { ...edited, ...unstoredLoopLengthEntry(before) };
    }
    if (write === null) {
        const { loopLength: _removed, ...withoutLength } = edited;
        return withoutLength;
    }
    // A persisted `1e999` decodes as Infinity: corrupted data, not a length to restore.
    // A non-positive number is equally unusable and is refused rather than written.
    if (!Number.isFinite(write) || write <= 0) {
        return edited;
    }
    return { ...edited, loopLength: write };
}
