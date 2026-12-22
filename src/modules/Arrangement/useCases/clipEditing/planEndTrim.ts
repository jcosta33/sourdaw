import { holdsLoopAnchorBeat, unstoredLoopLengthEntry } from '#/utils/clipLoopOrigin';

import { type ClipLoopFieldsSnapshot } from '../../events/arrangementClipAppActions';
import { type Clip } from '../../models/Track';

import { type ClipEndTrimLoopWrite } from './readEndTrimLoopWrite';

/**
 * The clip a trim of the end leaves, as a pure law over the clip as it stands. Null when the
 * request is not finite or not past the clip's start, so nothing is written. A looped clip with
 * no stored loop length takes the one it played, so the new end repeats it (#8996), and an
 * anchor on its head if it has none, so a later start trim reveals that loop.
 */
export function planEndTrim(clip: Clip, newEndBeat: number, loopWrite: ClipEndTrimLoopWrite = 'played'): Clip | null {
    if (!Number.isFinite(newEndBeat) || newEndBeat <= clip.startBeat) {
        return null;
    }
    const trimmed = { ...clip, endBeat: newEndBeat };
    if (loopWrite === 'unchanged') {
        return trimmed;
    }
    if (loopWrite === 'played') {
        return writePlayedLoop(clip, trimmed);
    }
    if (holdsLoopFields(clip, loopWrite.from)) {
        writeLoopFields(trimmed, loopWrite.to);
    }
    return trimmed;
}

function writePlayedLoop(before: Clip, trimmed: Clip): Clip {
    const entry = unstoredLoopLengthEntry(before);
    if (before.loopEnabled !== true || !('loopLength' in entry)) {
        return trimmed;
    }
    return { ...trimmed, ...entry, loopOriginBeat: before.loopOriginBeat ?? before.startBeat };
}

function holdsLoopFields(clip: Clip, { loopLength, loopOriginBeat }: ClipLoopFieldsSnapshot): boolean {
    if (loopLength !== undefined && !Object.is(clip.loopLength ?? null, loopLength)) {
        return false;
    }
    if (loopOriginBeat === undefined) {
        return true;
    }
    if (loopOriginBeat === null) {
        return clip.loopOriginBeat === undefined;
    }
    return holdsLoopAnchorBeat(clip.loopOriginBeat, loopOriginBeat);
}

/** Writes each recorded field onto `clip`. A persisted `1e999` decodes as Infinity: corrupted, not restored. */
function writeLoopFields(clip: Clip, fields: ClipLoopFieldsSnapshot): void {
    for (const key of ['loopLength', 'loopOriginBeat'] as const) {
        const value = fields[key];
        if (value === null) {
            delete clip[key];
        } else if (value !== undefined && Number.isFinite(value)) {
            clip[key] = value;
        }
    }
}
