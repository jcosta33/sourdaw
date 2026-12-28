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
    return restoreRecordedLoop(clip, trimmed, loopWrite);
}

type RecordedLoopWrite = Readonly<{ from: ClipLoopFieldsSnapshot; to: ClipLoopFieldsSnapshot }>;
type RecordedLoopKey = 'loopLength' | 'loopOriginBeat';

function restoreRecordedLoop(clip: Clip, trimmed: Clip, recorded: RecordedLoopWrite): Clip | null {
    for (const key of ['loopLength', 'loopOriginBeat'] as const) {
        const from = recorded.from[key];
        const to = recorded.to[key];
        if (from === undefined || to === undefined || !holdsRecordedFrom(clip, key, from)) {
            continue;
        }
        const lawful = recordedWriteIsLawful(clip, key, from, to);
        if (lawful === null) {
            continue;
        }
        if (!lawful) {
            return null;
        }
        writeLoopField(trimmed, key, to);
    }
    return trimmed;
}

function holdsRecordedFrom(clip: Clip, key: RecordedLoopKey, from: number | null): boolean {
    if (key === 'loopLength') {
        return Object.is(clip.loopLength ?? null, from);
    }
    if (from === null) {
        return clip.loopOriginBeat === undefined;
    }
    return holdsLoopAnchorBeat(clip.loopOriginBeat, from);
}

/**
 * Whether one recorded field write is still the trim law, or null when its stored
 * target is unusable and must be ignored. An add must restore the exact length
 * the clip played or the audio anchor at its head; a removal restores absence.
 */
function recordedWriteIsLawful(
    clip: Clip,
    key: RecordedLoopKey,
    from: number | null,
    to: number | null
): boolean | null {
    if (to !== null && !isUsableRecordedField(key, to)) {
        return null;
    }
    if (key === 'loopOriginBeat' && clip.type !== 'audio') {
        return false;
    }
    if (to === null) {
        return isUsableRecordedField(key, from);
    }
    if (from !== null) {
        return false;
    }
    if (key === 'loopLength') {
        const entry = unstoredLoopLengthEntry(clip);
        return 'loopLength' in entry && Object.is(to, entry.loopLength);
    }
    return Object.is(to, clip.startBeat);
}

function isUsableRecordedField(key: RecordedLoopKey, value: number | null): boolean {
    return typeof value === 'number' && Number.isFinite(value) && (key !== 'loopLength' || value > 0);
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

/** The recorded write has already been checked as usable and lawful. */
function writeLoopField(clip: Clip, key: RecordedLoopKey, value: number | null): void {
    if (value === null) {
        delete clip[key];
    } else {
        clip[key] = value;
    }
}
