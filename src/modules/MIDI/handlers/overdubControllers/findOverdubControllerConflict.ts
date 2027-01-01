import { trackStore } from '#/modules/Arrangement/stores';
import { valuesEqual } from '#/utils/structuralEquality';

import { type OverdubControllerRowsSnapshot } from '../../events/midiAppActions';
import { midiStore } from '../../stores/midiStore';

function findClipProtectionConflict(clipId: string): string | null {
    for (const track of trackStore.value?.tracks ?? []) {
        const clip = track.clips.find((candidate) => candidate.id === clipId);
        if (!clip) {
            continue;
        }
        if (clip.locked === true) {
            return `Cannot modify overdub controllers: clip "${clipId}" is locked`;
        }
        if (track.frozen === true) {
            return `Cannot modify overdub controllers: track "${track.id}" is frozen`;
        }
        return null;
    }
    return null;
}

/**
 * Refuse overdub controller writes to clips currently locked or on frozen tracks.
 * Clips that left the timeline are ignored so existing no-write semantics hold.
 */
export function findLockedOrFrozenOverdubClipConflict(clipIds: readonly string[]): string | null {
    for (const clipId of clipIds) {
        const conflict = findClipProtectionConflict(clipId);
        if (conflict !== null) {
            return conflict;
        }
    }
    return null;
}

function findRowListContentConflict<Row extends { readonly id: string }>(
    clipId: string,
    kind: string,
    existingRows: readonly Row[] | undefined,
    incomingRows: readonly Row[] | undefined
): string | null {
    if (!existingRows || !incomingRows || incomingRows.length === 0) {
        return null;
    }
    const existingById = new Map(existingRows.map((row) => [row.id, row]));
    for (const incoming of incomingRows) {
        const existing = existingById.get(incoming.id);
        if (existing !== undefined && !valuesEqual(existing, incoming)) {
            return `Cannot append overdub ${kind}: row "${incoming.id}" on clip "${clipId}" diverged`;
        }
    }
    return null;
}

/**
 * Refuse an overdub append when a row ID already stored on the clip holds different content.
 * Identical stored rows stay allowed so idempotent replay remains a no-write.
 */
export function findOverdubAppendRowContentConflict(clips: readonly OverdubControllerRowsSnapshot[]): string | null {
    const midiState = midiStore.value;
    if (!midiState) {
        return null;
    }
    for (const clip of clips) {
        const noteConflict = findRowListContentConflict(
            clip.clipId,
            'notes',
            midiState.notesByClipId[clip.clipId],
            clip.notes
        );
        if (noteConflict !== null) {
            return noteConflict;
        }
        const ccConflict = findRowListContentConflict(clip.clipId, 'CC', midiState.ccByClipId[clip.clipId], clip.cc);
        if (ccConflict !== null) {
            return ccConflict;
        }
        const bendConflict = findRowListContentConflict(
            clip.clipId,
            'pitch bend',
            midiState.pitchBendByClipId[clip.clipId],
            clip.pitchBend
        );
        if (bendConflict !== null) {
            return bendConflict;
        }
    }
    return null;
}
