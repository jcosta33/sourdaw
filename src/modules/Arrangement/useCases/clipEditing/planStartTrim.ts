import { getNotesForClip } from '#/modules/MIDI/useCases';
import {
    isBeatInClipLoopWindow,
    loopOriginEntry,
    positiveLoopModulo,
    resolveLoopedOffsetBeats,
} from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

import { type Clip } from '../../models/Track';

import { normalizeTrimRestoration } from './normalizeTrimRestoration';

/**
 * A looped clip reads its notes at `note.startBeat - midiOffsetBeats` wrapped by
 * the loop length, so scheduling only sees the offset's phase inside
 * `[0, loopLength)` — but the piano roll, splitting, and glue all read the raw
 * figure. Wrap the trim's advance into that range so every consumer stays
 * inside the loop the clip plays. The wrap is the util's single implementation,
 * shared with `slipClipContent`.
 */
function loopedMidiOffsetBeats(clip: Clip, offset: number): number {
    return resolveLoopedOffsetBeats({
        offsetBeats: offset,
        loopEnabled: clip.loopEnabled ?? false,
        clipDurationBeats: clip.endBeat - clip.startBeat,
        configuredLoopLengthBeats: clip.loopLength,
    });
}

export type StartTrimPlan = {
    clip: Clip;
    /** The beats the MIDI rows shift by, or null when the clip carries none. */
    rowShiftBeats: number | null;
};

type StartTrimRestoration = {
    anchorBeat?: number | null;
    audioOffsetBeats?: number | null;
    midiOffsetBeats?: number | null;
    hasNotesBeforeOffset?: boolean;
};

function mintStartTrimLoopOriginBeat(context: Clip, hasNotesBeforeOffset: boolean | undefined): number {
    const midiOffsetBeats = context.midiOffsetBeats ?? 0;
    if (
        hasNotesBeforeOffset !== true ||
        context.type !== 'midi' ||
        !Number.isFinite(midiOffsetBeats) ||
        midiOffsetBeats <= 0
    ) {
        return context.startBeat;
    }
    const { loopLengthBeats } = projectClipLoopExpansion({
        clipDurationBeats: context.endBeat - context.startBeat,
        configuredLoopLengthBeats: context.loopLength,
        loopEnabled: true,
    });
    if (!(loopLengthBeats > 0)) {
        return context.startBeat;
    }
    const phase = positiveLoopModulo(midiOffsetBeats, loopLengthBeats);
    const anchored = context.startBeat - phase;
    return Number.isFinite(anchored) ? anchored : context.startBeat;
}

/**
 * The anchor a fresh leftward trim gives a looped MIDI clip with none that reveals
 * space before its content: the old head less the content offset, so the lifted rows
 * stay inside the anchored loop window (#8996). A negative offset reveals content by
 * more than the move and lifts the rows by a whole loop; anchoring it the same way
 * keeps those rows in the window. A clip without a usable stored loop length keeps
 * the pre-anchor reading.
 */
function freshLeftRevealAnchorBeat(context: Clip, startBeat: number): number | undefined {
    if (context.type !== 'midi' || context.loopEnabled !== true) {
        return undefined;
    }
    const midiOffsetBeats = context.midiOffsetBeats ?? 0;
    if (!Number.isFinite(midiOffsetBeats)) {
        return undefined;
    }
    const revealsBeforeContent = midiOffsetBeats + (startBeat - context.startBeat) < 0;
    if (!revealsBeforeContent) {
        return undefined;
    }
    const configuredLoopLengthBeats = context.loopLength;
    if (
        configuredLoopLengthBeats === undefined ||
        !Number.isFinite(configuredLoopLengthBeats) ||
        configuredLoopLengthBeats <= 0
    ) {
        return undefined;
    }
    const { loopLengthBeats } = projectClipLoopExpansion({
        clipDurationBeats: context.endBeat - startBeat,
        configuredLoopLengthBeats,
        loopEnabled: true,
    });
    if (!(loopLengthBeats > 0)) {
        return undefined;
    }
    return anchorCoveringRevealedRows(context, startBeat, loopLengthBeats);
}

/**
 * A fresh leftward reveal shifts every row by the same amount. Only the rows
 * the unanchored post-trim window retains constrain the anchor; rows that
 * window would drop must not widen the retained span. Keep the default anchor
 * when it covers those rows, otherwise lower the floor to the earliest
 * retained row, prioritizing the earliest rows when the retained span exceeds
 * one effective loop.
 */
function anchorCoveringRevealedRows(context: Clip, startBeat: number, loopLengthBeats: number): number {
    const midiOffsetBeats = context.midiOffsetBeats ?? 0;
    const defaultAnchor = context.startBeat - midiOffsetBeats;
    const defaultFloor = defaultAnchor - startBeat;
    const delta = startBeat - context.startBeat;
    let earliest = Number.POSITIVE_INFINITY;
    for (const note of getNotesForClip(context.id)) {
        const relativeBefore = note.startBeat - midiOffsetBeats;
        if (!Number.isFinite(relativeBefore)) {
            continue;
        }
        const relativeAfter = relativeBefore - delta;
        if (
            !isBeatInClipLoopWindow({
                relativeBeat: relativeAfter,
                startBeat,
                loopOriginBeat: undefined,
                loopLengthBeats,
                loopEnabled: true,
            })
        ) {
            continue;
        }
        earliest = Math.min(earliest, relativeAfter);
    }
    if (!Number.isFinite(earliest) || earliest >= defaultFloor) {
        return defaultAnchor;
    }
    const anchor = startBeat + earliest;
    return Number.isFinite(anchor) ? anchor : defaultAnchor;
}

/** The clip with its head at `startBeat`, carrying the anchor the trim leaves it. */
function withTrimmedHead(
    context: Clip,
    options: {
        startBeat: number;
        restoreAnchorBeat: number | null | undefined;
        restoreAudioOffsetBeats: number | null | undefined;
        hasNotesBeforeOffset: boolean | undefined;
    }
): Clip {
    const { startBeat, restoreAnchorBeat, restoreAudioOffsetBeats, hasNotesBeforeOffset } = options;
    const delta = startBeat - context.startBeat;
    // A trim advances the content offset but never the loop anchor:
    // the loop window and the pass count stay anchored to the source
    // (#4988). A clip born looped gets its anchor at this first trim;
    // an already-anchored clip keeps theirs. When an unanchored looped
    // MIDI clip carries a positive content offset, the anchor sits at
    // `startBeat - phase` so the trim preserves the pre-trim phase
    // instead of dropping notes stored before the offset (#9136). A leftward
    // move mints only where it reveals space before the content
    // (`freshLeftRevealAnchorBeat`). A recorded inverse carries the pre-action
    // anchor explicitly (`null` when the clip carried none), and the Command
    // undo seam normalizes keyless legacy entries to that anchorless form, so
    // a legacy replay stays anchorless at the pre-anchor reading, advance
    // zero (#5198). The key is written only when an anchor results — an
    // explicit-undefined key is a shape no clip writer may leave behind
    // (#4988).
    let restoredAnchorBeat: number | null | undefined;
    if (restoreAnchorBeat !== undefined) {
        restoredAnchorBeat = restoreAnchorBeat;
    } else if (context.loopOriginBeat !== undefined) {
        restoredAnchorBeat = context.loopOriginBeat;
    } else if (context.loopEnabled === true && startBeat >= context.startBeat) {
        restoredAnchorBeat = mintStartTrimLoopOriginBeat(context, hasNotesBeforeOffset);
    } else if (context.loopEnabled === true) {
        restoredAnchorBeat = freshLeftRevealAnchorBeat(context, startBeat);
    } else {
        restoredAnchorBeat = undefined;
    }
    let audioOffsetBeats: number;
    if (restoreAudioOffsetBeats === undefined) {
        audioOffsetBeats = (context.audioOffsetBeats ?? 0) + delta;
    } else {
        audioOffsetBeats = restoreAudioOffsetBeats ?? 0;
    }
    const updated = {
        ...context,
        startBeat,
        audioOffsetBeats,
        ...loopOriginEntry(restoredAnchorBeat === null ? undefined : restoredAnchorBeat),
    };
    if (restoredAnchorBeat === null) {
        // `loopOriginEntry` expresses "no anchor" by leaving the key
        // out; the exact-anchorless leg must also remove one the clip
        // spread carried over.
        delete updated.loopOriginBeat;
    }
    return updated;
}

/** The MIDI clip's offset after the trim, and the row shift that keeps its notes where they play. */
function planMidiOffset(
    context: Clip,
    updated: Clip,
    delta: number,
    restoreMidiOffsetBeats: number | null | undefined
): StartTrimPlan | 'refused' {
    if (!Number.isFinite(delta) || !Number.isFinite(updated.audioOffsetBeats)) {
        return 'refused';
    }
    if (restoreMidiOffsetBeats !== undefined) {
        // The recorded-inverse offset restore (#5512). The forward
        // trim wrapped its raw advance against the loop length the
        // clip plays AFTER the trim — the duration itself when
        // `loopLength` is unset — while this replay's wrap below
        // (`loopedMidiOffsetBeats`) derives against the length the
        // clip plays AFTER the restore. With a configured
        // `loopLength` the two bases are the same constant L: the
        // forward wrap lowered the raw figure `raw` to `raw − k·L`
        // and shifted the rows −k·L, so re-wrapping here raises by
        // exactly k·L and the pair composes back to the captured
        // figures. On a duration-derived loop the basis moves under
        // the pair — the trim changed the very duration the wrap
        // derives from — and the replay's re-derived phase lands
        // `k·D′` away from the captured figure, displacing the
        // stored rows the slip's own verbatim inverse then restores
        // against. So the inverse restores its capture verbatim and
        // shifts the rows by the exact reverse of the forward
        // displacement: the raw figure the forward trim wrapped
        // FROM was `capture − delta` (the replay's `delta` is the
        // forward trim's negated), minus the offset the clip
        // carries now. The relative law is untouched —
        // `rows + shift − capture = rows − offset − delta`, the
        // same figure the re-wrapping leg leaves — so a divergent
        // replay keeps today's reading, and only the stored bytes
        // become the ones the pre-action clip carried. Presence of
        // the capture keys this law (zero included, the slip's
        // `rowLiftBeats` precedent): fresh dispatches and entries
        // recorded before the field existed take the re-wrapping
        // leg below exactly as they always did.
        const currentOffsetBeats = context.midiOffsetBeats ?? 0;
        const restoredOffsetBeats = restoreMidiOffsetBeats ?? 0;
        const rowShiftBeats = restoredOffsetBeats - delta - currentOffsetBeats;
        const clip: Clip = { ...updated, midiOffsetBeats: restoredOffsetBeats };
        if (restoreMidiOffsetBeats === null) {
            delete clip.midiOffsetBeats;
        }
        return { clip, rowShiftBeats };
    }
    const rawOffsetBeats = (context.midiOffsetBeats ?? 0) + delta;
    const midiOffsetBeats = loopedMidiOffsetBeats(updated, rawOffsetBeats);
    if (!Number.isFinite(midiOffsetBeats)) {
        return 'refused';
    }
    return { clip: { ...updated, midiOffsetBeats }, rowShiftBeats: midiOffsetBeats - rawOffsetBeats };
}

/**
 * The clip a trim of the start leaves, and the shift of its MIDI rows, as pure laws over the clip as
 * it stands. Null when the requested start does not precede the clip's end, so nothing is written;
 * 'refused' when the figures are not finite and the write must not happen. An audio clip that
 * requires the source trim is not planned here.
 */
export function planStartTrim(
    context: Clip,
    newStartBeat: number,
    restoration: StartTrimRestoration = {}
): StartTrimPlan | 'refused' | null {
    if (!(newStartBeat < context.endBeat)) {
        return null;
    }
    // Non-finite figures are corrupted data, dropped to the absent form (#5198, #5512).
    const restoreAnchorBeat = normalizeTrimRestoration(restoration.anchorBeat);
    const restoreAudioOffsetBeats = normalizeTrimRestoration(restoration.audioOffsetBeats);
    const restoreMidiOffsetBeats = normalizeTrimRestoration(restoration.midiOffsetBeats);
    const startBeat = Math.max(0, newStartBeat);
    const updated = withTrimmedHead(context, {
        startBeat,
        restoreAnchorBeat,
        restoreAudioOffsetBeats,
        hasNotesBeforeOffset: restoration.hasNotesBeforeOffset,
    });
    let plan: StartTrimPlan | 'refused';
    if (context.type !== 'midi') {
        plan = { clip: updated, rowShiftBeats: null };
    } else {
        plan = planMidiOffset(context, updated, startBeat - context.startBeat, restoreMidiOffsetBeats);
    }
    if (plan !== 'refused' && restoreAudioOffsetBeats === null) {
        delete plan.clip.audioOffsetBeats;
    }
    return plan;
}
