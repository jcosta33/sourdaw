import { hasPartialFadeEndpoints, stripPartialFadeEndpoints, type PartialClipFadeEndpoints } from './clipFadeEnvelope';

export type FadeSliceTimeline = {
    secondsAtBeat(beat: number): number;
    beatAtSeconds(seconds: number): number;
};

export type SliceableClipFade = PartialClipFadeEndpoints & {
    type: string;
    startBeat: number;
    endBeat: number;
    fadeInBeats: number;
    fadeOutBeats: number;
};

export type SlicedClipFade = {
    fadeInBeats: number;
    fadeOutBeats: number;
} & PartialClipFadeEndpoints;

type CutEdgeStripClip = PartialClipFadeEndpoints & {
    skipMicroFadeIn?: boolean;
    skipMicroFadeOut?: boolean;
    fadeInBeats: number;
    fadeOutBeats: number;
};

type RampSpan = {
    startSec: number;
    endSec: number;
    startBeat: number;
    endBeat: number;
    startGain: number;
    endGain: number;
};

function interpolateGain(span: RampSpan, timeSec: number): number {
    const duration = span.endSec - span.startSec;
    if (duration <= 0) {
        return span.endGain;
    }
    const t = Math.max(0, Math.min(1, (timeSec - span.startSec) / duration));
    return span.startGain + t * (span.endGain - span.startGain);
}

type ResolveContext = {
    clip: SliceableClipFade;
    clipStartSec: number;
    clipEndSec: number;
    isPartial: boolean;
    timeline: FadeSliceTimeline;
};

type PieceBounds = {
    startSec: number;
    endSec: number;
    startBeat: number;
    endBeat: number;
};

function resolveEffectiveFadeIn(context: ResolveContext): RampSpan | null {
    const { clip, clipStartSec, clipEndSec, isPartial, timeline } = context;
    if (clip.fadeInBeats <= 0) {
        return null;
    }
    const rawEndBeat = clip.startBeat + clip.fadeInBeats;
    const rawDurSec = Math.max(0, timeline.secondsAtBeat(rawEndBeat) - clipStartSec);
    const clipDurSec = Math.max(0, clipEndSec - clipStartSec);
    const maxDurSec = isPartial ? clipDurSec : clipDurSec * 0.5;
    const durSec = Math.min(rawDurSec, maxDurSec);
    if (durSec <= 0) {
        return null;
    }
    const endSec = clipStartSec + durSec;
    let endBeat: number;
    if (durSec === rawDurSec) {
        endBeat = rawEndBeat;
    } else if (endSec === clipEndSec) {
        endBeat = clip.endBeat;
    } else {
        endBeat = timeline.beatAtSeconds(endSec);
    }
    return {
        startSec: clipStartSec,
        endSec,
        startBeat: clip.startBeat,
        endBeat,
        startGain: clip.fadeInStartGain ?? 0,
        endGain: clip.fadeInEndGain ?? 1,
    };
}

function resolveEffectiveFadeOutStartGain(input: {
    clip: SliceableClipFade;
    isPartial: boolean;
    rawStartSec: number;
    startSec: number;
    clipEndSec: number;
}): number {
    const rawStartGain = input.clip.fadeOutStartGain ?? 1;
    if (!input.isPartial || input.rawStartSec >= input.startSec || input.clipEndSec <= input.rawStartSec) {
        return rawStartGain;
    }
    const rawEndGain = input.clip.fadeOutEndGain ?? 0;
    const progress = Math.max(
        0,
        Math.min(1, (input.startSec - input.rawStartSec) / (input.clipEndSec - input.rawStartSec))
    );
    return rawStartGain + progress * (rawEndGain - rawStartGain);
}

function resolveEffectiveFadeOut(context: ResolveContext, fadeIn: RampSpan | null): RampSpan | null {
    const { clip, clipStartSec, clipEndSec, isPartial, timeline } = context;
    if (clip.fadeOutBeats <= 0) {
        return null;
    }
    const rawStartBeat = clip.endBeat - clip.fadeOutBeats;
    const rawStartSec = timeline.secondsAtBeat(rawStartBeat);
    const clipDurSec = Math.max(0, clipEndSec - clipStartSec);
    const minStartSec = isPartial ? (fadeIn?.endSec ?? clipStartSec) : clipStartSec + clipDurSec * 0.5;
    const startSec = Math.max(minStartSec, Math.min(clipEndSec, rawStartSec));
    if (startSec >= clipEndSec) {
        return null;
    }
    let startBeat: number;
    if (startSec === rawStartSec) {
        startBeat = rawStartBeat;
    } else if (startSec === clipStartSec) {
        startBeat = clip.startBeat;
    } else if (fadeIn && startSec === fadeIn.endSec) {
        startBeat = fadeIn.endBeat;
    } else {
        startBeat = timeline.beatAtSeconds(startSec);
    }
    return {
        startSec,
        endSec: clipEndSec,
        startBeat,
        endBeat: clip.endBeat,
        startGain: resolveEffectiveFadeOutStartGain({ clip, isPartial, rawStartSec, startSec, clipEndSec }),
        endGain: clip.fadeOutEndGain ?? 0,
    };
}

function sliceSpan(span: RampSpan | null, piece: PieceBounds): RampSpan | null {
    if (!span) {
        return null;
    }
    const startSec = Math.max(piece.startSec, span.startSec);
    const endSec = Math.min(piece.endSec, span.endSec);
    if (startSec >= endSec) {
        return null;
    }
    const startBeat = startSec === piece.startSec ? piece.startBeat : span.startBeat;
    const endBeat = endSec === piece.endSec ? piece.endBeat : span.endBeat;
    const startGain = startSec === span.startSec ? span.startGain : interpolateGain(span, startSec);
    const endGain = endSec === span.endSec ? span.endGain : interpolateGain(span, endSec);
    return { startSec, endSec, startBeat, endBeat, startGain, endGain };
}

function applySlicedFadeIn(result: SlicedClipFade, slicedIn: RampSpan | null, pieceDurSec: number): void {
    if (!slicedIn || result.fadeInBeats <= 0) {
        return;
    }
    const slicedInDurSec = slicedIn.endSec - slicedIn.startSec;
    if (slicedIn.startGain !== 0) {
        result.fadeInStartGain = slicedIn.startGain;
    }
    // Keep `fadeInEndGain: 1` when the surviving outer fade exceeds half the shortened
    // piece, so runtime schedulers do not re-clamp it back to half the piece duration.
    if (slicedIn.endGain !== 1 || slicedInDurSec > pieceDurSec * 0.5) {
        result.fadeInEndGain = slicedIn.endGain;
    }
}

function applySlicedFadeOut(result: SlicedClipFade, slicedOut: RampSpan | null, pieceDurSec: number): void {
    if (!slicedOut || result.fadeOutBeats <= 0) {
        return;
    }
    const slicedOutDurSec = slicedOut.endSec - slicedOut.startSec;
    // Keep `fadeOutStartGain: 1` when the surviving outer fade exceeds half the shortened
    // piece, so runtime schedulers do not re-clamp it back to half the piece duration.
    if (slicedOut.startGain !== 1 || slicedOutDurSec > pieceDurSec * 0.5) {
        result.fadeOutStartGain = slicedOut.startGain;
    }
    if (slicedOut.endGain !== 0) {
        result.fadeOutEndGain = slicedOut.endGain;
    }
}

/**
 * Slices a clip's fade-in and fade-out onto `[pieceStartBeat, pieceEndBeat]` while
 * preserving the exact continuous linear gain envelope in integrated seconds.
 */
export function sliceClipFades(
    clip: SliceableClipFade,
    pieceStartBeat: number,
    pieceEndBeat: number,
    timeline: FadeSliceTimeline
): SlicedClipFade {
    if (clip.type !== 'audio') {
        return {
            fadeInBeats: pieceStartBeat > clip.startBeat ? 0 : clip.fadeInBeats,
            fadeOutBeats: pieceEndBeat < clip.endBeat ? 0 : clip.fadeOutBeats,
        };
    }

    const context: ResolveContext = {
        clip,
        clipStartSec: timeline.secondsAtBeat(clip.startBeat),
        clipEndSec: timeline.secondsAtBeat(clip.endBeat),
        isPartial: hasPartialFadeEndpoints(clip),
        timeline,
    };
    const piece: PieceBounds = {
        startSec: timeline.secondsAtBeat(pieceStartBeat),
        endSec: timeline.secondsAtBeat(pieceEndBeat),
        startBeat: pieceStartBeat,
        endBeat: pieceEndBeat,
    };
    const pieceDurSec = Math.max(0, piece.endSec - piece.startSec);

    const effectiveIn = resolveEffectiveFadeIn(context);
    const effectiveOut = resolveEffectiveFadeOut(context, effectiveIn);

    const slicedIn = sliceSpan(effectiveIn, piece);
    const slicedOut = sliceSpan(effectiveOut, piece);

    const result: SlicedClipFade = {
        fadeInBeats: slicedIn ? Math.max(0, slicedIn.endBeat - slicedIn.startBeat) : 0,
        fadeOutBeats: slicedOut ? Math.max(0, slicedOut.endBeat - slicedOut.startBeat) : 0,
    };
    applySlicedFadeIn(result, slicedIn, pieceDurSec);
    applySlicedFadeOut(result, slicedOut, pieceDurSec);
    return result;
}

/** Applies sliced fade fields onto `clip`, deleting any stale partial-fade keys. */
export function applySlicedClipFades<TClip extends SliceableClipFade>(
    clip: TClip,
    source: SliceableClipFade,
    span: { startBeat: number; endBeat: number },
    timeline: FadeSliceTimeline
): TClip {
    const cleaned = stripPartialFadeEndpoints(clip, { fadeIn: true, fadeOut: true });
    return Object.assign(cleaned, sliceClipFades(source, span.startBeat, span.endBeat, timeline));
}

function resolveCutEdgeDrops(clip: CutEdgeStripClip, cut: { start: boolean; end: boolean }) {
    const dropFadeInEndpoints =
        cut.start &&
        clip.fadeInBeats <= 0 &&
        (Object.hasOwn(clip, 'fadeInStartGain') || Object.hasOwn(clip, 'fadeInEndGain'));
    const dropFadeOutEndpoints =
        cut.end &&
        clip.fadeOutBeats <= 0 &&
        (Object.hasOwn(clip, 'fadeOutStartGain') || Object.hasOwn(clip, 'fadeOutEndGain'));
    return {
        dropStart: cut.start && Object.hasOwn(clip, 'skipMicroFadeIn'),
        dropEnd: cut.end && Object.hasOwn(clip, 'skipMicroFadeOut'),
        dropFadeInEndpoints,
        dropFadeOutEndpoints,
    };
}

function applyCutEdgeDeletes(next: CutEdgeStripClip, drops: ReturnType<typeof resolveCutEdgeDrops>): void {
    if (drops.dropStart) {
        delete next.skipMicroFadeIn;
    }
    if (drops.dropEnd) {
        delete next.skipMicroFadeOut;
    }
    if (drops.dropFadeInEndpoints) {
        delete next.fadeInStartGain;
        delete next.fadeInEndGain;
    }
    if (drops.dropFadeOutEndpoints) {
        delete next.fadeOutStartGain;
        delete next.fadeOutEndGain;
    }
}

/**
 * Drops `skipMicroFadeIn`/`skipMicroFadeOut` and any dangling partial fade endpoints (when that
 * side's fade length is zero) for any edge that was cut, without writing explicit `false` or
 * `undefined` keys onto the clip.
 */
export function stripCutEdgeMicroFades<TClip extends CutEdgeStripClip>(
    clip: TClip,
    cut: { start: boolean; end: boolean }
): TClip {
    const drops = resolveCutEdgeDrops(clip, cut);
    if (!drops.dropStart && !drops.dropEnd && !drops.dropFadeInEndpoints && !drops.dropFadeOutEndpoints) {
        return clip;
    }
    const next: TClip = Object.assign({}, clip);
    applyCutEdgeDeletes(next, drops);
    return next;
}

/** Applies sliced source fades and strips stale cut-edge micro-fade flags for comped audio fragments. */
export function applyCompFragmentFades<TClip extends SliceableClipFade & CutEdgeStripClip>(
    fragment: TClip,
    input: {
        source: SliceableClipFade;
        span: { startBeat: number; endBeat: number };
        cut: { start: boolean; end: boolean };
        timeline: FadeSliceTimeline;
    }
): TClip {
    const { source, span, cut, timeline } = input;
    if (source.type !== 'audio') {
        return fragment;
    }
    const sliced = applySlicedClipFades(fragment, source, span, timeline);
    return stripCutEdgeMicroFades(sliced, cut);
}
