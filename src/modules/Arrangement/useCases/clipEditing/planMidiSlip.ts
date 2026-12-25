import { LOOP_MODULO_NOISE_TOLERANCE, resolveLoopedOffsetBeats } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

import { type Clip } from '../../models/Track';

import { normalizeTrimRestoration } from './normalizeTrimRestoration';

export type MidiSlipPlan = {
    clip: Clip;
    /** The beats the stored MIDI rows shift by; always 0 for fresh slips. */
    rowShiftBeats: number;
};

type MidiSlipRestoration = {
    rowLiftBeats?: number;
    loopOriginBeat?: number | null;
};

function restoreRecordedSlip(
    context: Clip,
    newOffset: number,
    rowLiftBeats: number,
    restoreLoopOriginBeat: number | null | undefined
): MidiSlipPlan | 'refused' {
    if (!Number.isFinite(rowLiftBeats)) {
        return 'refused';
    }
    const clip: Clip = { ...context, midiOffsetBeats: newOffset };
    if (restoreLoopOriginBeat === null) {
        delete clip.loopOriginBeat;
    } else if (restoreLoopOriginBeat !== undefined) {
        clip.loopOriginBeat = restoreLoopOriginBeat;
    }
    return { clip, rowShiftBeats: rowLiftBeats };
}

function normalizeZero(value: number): number {
    return value === 0 ? 0 : value;
}

function snapWholeLoopOffset(wrappedOffsetBeats: number, oldOffset: number, loopLengthBeats: number): number {
    const normalized = normalizeZero(wrappedOffsetBeats);
    if (Number.isFinite(oldOffset) && Math.abs(normalized - oldOffset) <= LOOP_MODULO_NOISE_TOLERANCE) {
        return normalizeZero(oldOffset);
    }
    if (oldOffset === 0 && loopLengthBeats > 0 && loopLengthBeats - normalized <= LOOP_MODULO_NOISE_TOLERANCE) {
        return 0;
    }
    return normalized;
}

function applyLoopedAnchor(clip: Clip, context: Clip, midiOffsetBeats: number, oldOffset: number): boolean {
    const originBeat = context.loopOriginBeat;
    if (originBeat === undefined) {
        return true;
    }
    if (!Number.isFinite(originBeat)) {
        delete clip.loopOriginBeat;
        return true;
    }
    if (midiOffsetBeats === oldOffset) {
        return true;
    }
    // Slipping a de-phased clip to a different offset preserves regionStart via a
    // negative advance (`passesAheadOfAnchor < 0` on Yeast and the scheduler).
    const nextLoopOriginBeat = originBeat - (midiOffsetBeats - oldOffset);
    if (!Number.isFinite(nextLoopOriginBeat)) {
        return false;
    }
    clip.loopOriginBeat = normalizeZero(nextLoopOriginBeat);
    return true;
}

/**
 * The clip a MIDI slip leaves, and the shift of its stored rows, as a pure law over
 * the clip as it stands. Returns `'refused'` when the resulting offset or anchor is
 * not finite, or when `loopOriginBeat` is supplied without `rowLiftBeats`.
 *
 * A recorded inverse (`rowLiftBeats !== undefined`) restores its captured offset,
 * row shift, and optional loop anchor verbatim so saved history replays byte-for-byte.
 * A keyless legacy inverse omits `loopOriginBeat`, leaving the clip's anchor intact.
 *
 * A fresh looped slip keeps stored rows untouched (`rowShiftBeats: 0`), wraps the
 * offset into `[0, loopLength)`, and on an anchored clip shifts `loopOriginBeat`
 * inversely so the loop region `[midiOffsetBeats - (startBeat - loopOriginBeat), +loopLength)`
 * stays fixed while notes rotate seamlessly through the loop. Whole-loop slips leave
 * both `midiOffsetBeats` and `loopOriginBeat` unchanged. Unanchored clips stay unanchored.
 */
export function planMidiSlip(
    context: Clip,
    newOffset: number,
    restoration: MidiSlipRestoration = {}
): MidiSlipPlan | 'refused' {
    if (!Number.isFinite(newOffset)) {
        return 'refused';
    }
    if (restoration.rowLiftBeats === undefined && restoration.loopOriginBeat !== undefined) {
        return 'refused';
    }
    const restoreLoopOriginBeat = normalizeTrimRestoration(restoration.loopOriginBeat);
    if (restoration.rowLiftBeats !== undefined) {
        return restoreRecordedSlip(context, newOffset, restoration.rowLiftBeats, restoreLoopOriginBeat);
    }
    if (!(context.loopEnabled ?? false)) {
        return { clip: { ...context, midiOffsetBeats: newOffset }, rowShiftBeats: 0 };
    }
    const oldOffset = context.midiOffsetBeats ?? 0;
    if (newOffset === oldOffset) {
        return { clip: { ...context, midiOffsetBeats: normalizeZero(oldOffset) }, rowShiftBeats: 0 };
    }

    const clipDurationBeats = context.endBeat - context.startBeat;
    const { loopLengthBeats } = projectClipLoopExpansion({
        clipDurationBeats,
        configuredLoopLengthBeats: context.loopLength,
        loopEnabled: true,
    });
    const wrappedOffsetBeats = resolveLoopedOffsetBeats({
        offsetBeats: newOffset,
        loopEnabled: true,
        clipDurationBeats,
        configuredLoopLengthBeats: context.loopLength,
    });
    if (!Number.isFinite(wrappedOffsetBeats)) {
        return 'refused';
    }
    const midiOffsetBeats = snapWholeLoopOffset(wrappedOffsetBeats, oldOffset, loopLengthBeats);
    const clip: Clip = { ...context, midiOffsetBeats };
    if (!applyLoopedAnchor(clip, context, midiOffsetBeats, oldOffset)) {
        return 'refused';
    }
    return { clip, rowShiftBeats: 0 };
}
