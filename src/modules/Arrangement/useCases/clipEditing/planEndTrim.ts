import { holdsLoopAnchorBeat, unstoredLoopLengthEntry } from '#/utils/clipLoopOrigin';
import { valuesEqual } from '#/utils/structuralEquality';

import { type ClipLoopFieldsSnapshot } from '../../events/arrangementClipLoopFieldSnapshots';
import { type Clip } from '../../models/Track';

import { readEndTrimLoopChange } from './readEndTrimLoopChange';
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
        const recorded = usableRecordedLoopWrite(loopWrite);
        if (!recorded) {
            return trimmed;
        }
        if (!isRecordedLoopWrite(clip, newEndBeat, recorded)) {
            return null;
        }
        writeLoopFields(trimmed, recorded.to);
    }
    return trimmed;
}

type RecordedLoopWrite = Readonly<{ from: ClipLoopFieldsSnapshot; to: ClipLoopFieldsSnapshot }>;

function usableRecordedLoopWrite(recorded: RecordedLoopWrite): RecordedLoopWrite | undefined {
    const from: ClipLoopFieldsSnapshot = {};
    const to: ClipLoopFieldsSnapshot = {};
    let keys = 0;
    for (const key of ['loopLength', 'loopOriginBeat'] as const) {
        if (!Object.hasOwn(recorded.from, key) || !Object.hasOwn(recorded.to, key)) {
            continue;
        }
        const fromValue = recorded.from[key];
        const toValue = recorded.to[key];
        if (fromValue === undefined || toValue === undefined) {
            continue;
        }
        const usableTo =
            toValue === null ||
            (key === 'loopLength' ? Number.isFinite(toValue) && toValue > 0 : Number.isFinite(toValue));
        if (!usableTo) {
            continue;
        }
        from[key] = fromValue;
        to[key] = toValue;
        keys += 1;
    }
    return keys > 0 ? { from, to } : undefined;
}

function loopFieldsOf(clip: Clip, fields: ClipLoopFieldsSnapshot): boolean {
    for (const key of ['loopLength', 'loopOriginBeat'] as const) {
        const value = fields[key];
        if (value === undefined) {
            continue;
        }
        if (value === null) {
            if (clip[key] !== undefined) {
                return false;
            }
            continue;
        }
        if (!Number.isFinite(value) || (key === 'loopLength' && value <= 0) || !Object.is(clip[key], value)) {
            return false;
        }
    }
    return true;
}

function recordedFieldsOf(clip: Clip, endBeat: number, fields: ClipLoopFieldsSnapshot): Clip | null {
    const held: Clip = { ...clip, endBeat };
    for (const key of ['loopLength', 'loopOriginBeat'] as const) {
        const value = fields[key];
        if (value === undefined) {
            continue;
        }
        if (value === null) {
            delete held[key];
        } else if (Number.isFinite(value) && (key !== 'loopLength' || value > 0)) {
            held[key] = value;
        } else {
            return null;
        }
    }
    return loopFieldsOf(held, fields) ? held : null;
}

/**
 * The loop fields an end trim's recorded write restores must be exactly what the
 * trim law produces, in either direction. Its predecessor has the end the recorded
 * write restores, and its forward law must land on the clip the replay starts from.
 */
function isRecordedLoopWrite(clip: Clip, newEndBeat: number, recorded: RecordedLoopWrite): boolean {
    const forward = planEndTrim(clip, newEndBeat, 'played');
    const forwardChange = forward ? readEndTrimLoopChange(clip, forward) : undefined;
    if (
        forwardChange &&
        valuesEqual(forwardChange.before, recorded.from) &&
        valuesEqual(forwardChange.after, recorded.to)
    ) {
        return true;
    }

    const predecessor = recordedFieldsOf(clip, newEndBeat, recorded.to);
    if (!predecessor) {
        return false;
    }
    const restored = planEndTrim(predecessor, clip.endBeat, 'played');
    const restoredChange = restored ? readEndTrimLoopChange(predecessor, restored) : undefined;
    return (
        restoredChange !== undefined &&
        valuesEqual(restoredChange.before, recorded.to) &&
        valuesEqual(restoredChange.after, recorded.from)
    );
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
