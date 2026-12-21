import { type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { type OverdubControllerRowIds, type OverdubControllerRowsSnapshot } from '../../events/midiAppActions';
import { isOverdubControllerIdsPayload } from '../../transformers/isOverdubControllerIdsPayload';
import { isOverdubControllerRowsPayload } from '../../transformers/isOverdubControllerRowsPayload';

function isInOrderSubsequence(subIds: readonly string[], fullIds: readonly string[]): boolean {
    let fullIndex = 0;
    for (const id of subIds) {
        while (fullIndex < fullIds.length && fullIds[fullIndex] !== id) {
            fullIndex += 1;
        }
        if (fullIndex >= fullIds.length) {
            return false;
        }
        fullIndex += 1;
    }
    return true;
}

function isNoopOverdubRows(clips: readonly OverdubControllerRowsSnapshot[]): boolean {
    return clips.every(
        (clip) => (clip.notes?.length ?? 0) === 0 && clip.cc.length === 0 && clip.pitchBend.length === 0
    );
}

function indexForwardClipsById(
    clips: readonly OverdubControllerRowsSnapshot[]
): Map<string, OverdubControllerRowsSnapshot> | null {
    const byId = new Map<string, OverdubControllerRowsSnapshot>();
    for (const clip of clips) {
        if (byId.has(clip.clipId)) {
            return null;
        }
        byId.set(clip.clipId, clip);
    }
    return byId;
}

function isMatchingInverseClip(
    forwardClip: OverdubControllerRowsSnapshot,
    inverseClip: OverdubControllerRowIds
): boolean {
    const removedCount =
        (inverseClip.noteIds?.length ?? 0) + inverseClip.ccIds.length + inverseClip.pitchBendIds.length;
    if (removedCount === 0) {
        return false;
    }
    const forwardNoteIds = (forwardClip.notes ?? []).map((note) => note.id);
    if (forwardNoteIds.length === 0) {
        if (inverseClip.noteIds !== undefined) {
            return false;
        }
    } else if (
        inverseClip.noteIds !== undefined &&
        (inverseClip.noteIds.length === 0 || !isInOrderSubsequence(inverseClip.noteIds, forwardNoteIds))
    ) {
        return false;
    }
    const forwardCcIds = forwardClip.cc.map((row) => row.id);
    if (!isInOrderSubsequence(inverseClip.ccIds, forwardCcIds)) {
        return false;
    }
    const forwardBendIds = forwardClip.pitchBend.map((row) => row.id);
    return isInOrderSubsequence(inverseClip.pitchBendIds, forwardBendIds);
}

function hasMatchingInverseClips(
    forwardClipsById: ReadonlyMap<string, OverdubControllerRowsSnapshot>,
    inverseClips: readonly OverdubControllerRowIds[]
): boolean {
    const seenInverseClipIds = new Set<string>();
    for (const inverseClip of inverseClips) {
        if (seenInverseClipIds.has(inverseClip.clipId)) {
            return false;
        }
        seenInverseClipIds.add(inverseClip.clipId);
        const forwardClip = forwardClipsById.get(inverseClip.clipId);
        if (!forwardClip || !isMatchingInverseClip(forwardClip, inverseClip)) {
            return false;
        }
    }
    return true;
}

/**
 * A saved overdub pass is replayable only when its inverse removes an in-order subset of the
 * rows the forward pass records, clip for clip, and never claims a redo snapshot of its own.
 * `describe` names only the rows `readOverdubRowsToAppend` actually wrote, so the inverse is
 * a subsequence of the forward rows (rows already present stay out), never an arbitrary id list.
 * List-existed flags stay trusted same-origin pre-state facts.
 */
export function isOverdubControllerSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (
        entry.action.type !== 'appendOverdubControllers' ||
        entry.inverseAction?.type !== 'removeOverdubControllers' ||
        entry.redoAction !== undefined
    ) {
        return false;
    }
    const forwardPayload = entry.action.payload;
    const inversePayload = entry.inverseAction.payload;
    if (!isOverdubControllerRowsPayload(forwardPayload) || !isOverdubControllerIdsPayload(inversePayload)) {
        return false;
    }
    if (isNoopOverdubRows(forwardPayload.clips) || inversePayload.clips.length === 0) {
        return false;
    }
    const forwardClipsById = indexForwardClipsById(forwardPayload.clips);
    if (!forwardClipsById) {
        return false;
    }
    return hasMatchingInverseClips(forwardClipsById, inversePayload.clips);
}
