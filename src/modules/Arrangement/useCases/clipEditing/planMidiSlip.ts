import { resolveLoopedOffsetBeats } from '#/utils/clipLoopOrigin';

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

/**
 * The clip a MIDI slip leaves, and the shift of its stored rows, as a pure law over
 * the clip as it stands. Returns `'refused'` when the resulting offset or anchor is
 * not finite and no write may happen.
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
    const restoreLoopOriginBeat = normalizeTrimRestoration(restoration.loopOriginBeat);
    if (restoration.rowLiftBeats !== undefined) {
        if (!Number.isFinite(restoration.rowLiftBeats)) {
            return 'refused';
        }
        const clip: Clip = { ...context, midiOffsetBeats: newOffset };
        if (restoreLoopOriginBeat === null) {
            delete clip.loopOriginBeat;
        } else if (restoreLoopOriginBeat !== undefined) {
            clip.loopOriginBeat = restoreLoopOriginBeat;
        }
        return { clip, rowShiftBeats: restoration.rowLiftBeats };
    }

    const loopEnabled = context.loopEnabled ?? false;
    if (!loopEnabled) {
        return { clip: { ...context, midiOffsetBeats: newOffset }, rowShiftBeats: 0 };
    }

    const wrappedOffsetBeats = resolveLoopedOffsetBeats({
        offsetBeats: newOffset,
        loopEnabled: true,
        clipDurationBeats: context.endBeat - context.startBeat,
        configuredLoopLengthBeats: context.loopLength,
    });
    if (!Number.isFinite(wrappedOffsetBeats)) {
        return 'refused';
    }
    const midiOffsetBeats = wrappedOffsetBeats === 0 ? 0 : wrappedOffsetBeats;
    const clip: Clip = { ...context, midiOffsetBeats };

    const oldOffset = context.midiOffsetBeats ?? 0;
    const hasFiniteAnchor = context.loopOriginBeat !== undefined && Number.isFinite(context.loopOriginBeat);
    if (hasFiniteAnchor && midiOffsetBeats !== oldOffset) {
        const nextLoopOriginBeat = context.loopOriginBeat! - (midiOffsetBeats - oldOffset);
        if (!Number.isFinite(nextLoopOriginBeat)) {
            return 'refused';
        }
        clip.loopOriginBeat = nextLoopOriginBeat === 0 ? 0 : nextLoopOriginBeat;
    }

    return { clip, rowShiftBeats: 0 };
}
