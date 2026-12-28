import { holdsLoopAnchorBeat, unstoredLoopLengthEntry } from '#/utils/clipLoopOrigin';

import { type ClipLoopFieldsSnapshot } from '../../events/arrangementClipLoopFieldSnapshots';
import { type Clip } from '../../models/Track';

import { type ClipEndTrimLoopWrite } from './readEndTrimLoopWrite';

/**
 * The clip a trim of the end leaves, as a pure law over the clip as it stands. Null when the
 * request is not finite or not past the clip's start, so nothing is written. A changed end drops
 * `skipMicroFadeOut`. A looped clip with no stored loop length takes the one it played, so the
 * new end repeats it (#8996). Audio also takes an anchor on the head if it has none, so a later
 * start trim reveals that loop. MIDI takes none here: an anchored window drops the rows before
 * its content offset, so leaving it unanchored keeps every row playing; the start trim that
 * needs an anchor mints it.
 */
export function planEndTrim(clip: Clip, newEndBeat: number, loopWrite: ClipEndTrimLoopWrite = 'played'): Clip | null {
    if (!Number.isFinite(newEndBeat) || newEndBeat <= clip.startBeat) {
        return null;
    }
    const trimmed: Clip = { ...clip, endBeat: newEndBeat };
    if (newEndBeat !== clip.endBeat && Object.hasOwn(trimmed, 'skipMicroFadeOut')) {
        delete trimmed.skipMicroFadeOut;
    }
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
    const lengthOnly = { ...trimmed, ...entry };
    // An anchored window drops the MIDI rows before the content offset, an early
    // downbeat among them, which an unanchored one plays wrapped. So no MIDI clip
    // takes an anchor here; audio keeps its head anchor for a later reveal.
    if (before.type === 'midi') {
        return lengthOnly;
    }
    return { ...lengthOnly, loopOriginBeat: before.loopOriginBeat ?? before.startBeat };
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

/**
 * Writes each recorded field onto `clip`. A persisted `1e999` decodes as Infinity:
 * corrupted, not restored. A loop length also has to be usable; a recorded zero
 * or negative value is ignored rather than stored.
 */
function writeLoopFields(clip: Clip, fields: ClipLoopFieldsSnapshot): void {
    for (const key of ['loopLength', 'loopOriginBeat'] as const) {
        const value = fields[key];
        if (value === null) {
            delete clip[key];
        } else if (value !== undefined && Number.isFinite(value) && (key !== 'loopLength' || value > 0)) {
            clip[key] = value;
        }
    }
}
