export const MIN_CLIP_LOOP_LENGTH_BEATS = 1 / 480;
export const MAX_CLIP_LOOP_ITERATIONS = 4096;

/**
 * Beats closer than this are one instant — the same tolerance
 * `src/modules/MIDI/models/SameBeatTolerance.ts` gives the loop, groove, and
 * export machinery (`src/utils` never imports domain modules, so the value is
 * restated here). Projected beats on non-dyadic grids miss the exact figure by
 * about 1e-16 per beat, six orders below any length a musician places.
 */
export const CLIP_LOOP_WINDOW_BEAT_TOLERANCE = 1e-9;

// A remainder within the same-beat tolerance is rounding, not a pass, so the last pass is always index count - 1.
export function countClipLoopPasses(spanBeats: number, loopLengthBeats: number): number {
    return Math.max(1, Math.ceil((spanBeats - CLIP_LOOP_WINDOW_BEAT_TOLERANCE) / loopLengthBeats));
}

type ProjectClipLoopExpansionInput = {
    clipDurationBeats: number;
    configuredLoopLengthBeats?: number;
    loopEnabled: boolean;
};

type ProjectClipLoopExpansionOutput = {
    iterationCount: number;
    loopLengthBeats: number;
};

export function projectClipLoopExpansion({
    clipDurationBeats,
    configuredLoopLengthBeats,
    loopEnabled,
}: ProjectClipLoopExpansionInput): ProjectClipLoopExpansionOutput {
    if (!Number.isFinite(clipDurationBeats) || clipDurationBeats <= 0) {
        return { iterationCount: 0, loopLengthBeats: MIN_CLIP_LOOP_LENGTH_BEATS };
    }
    const safeClipDuration = clipDurationBeats;
    if (!loopEnabled) {
        return { iterationCount: 1, loopLengthBeats: safeClipDuration };
    }

    const hasUsableConfiguredLength =
        configuredLoopLengthBeats !== undefined &&
        Number.isFinite(configuredLoopLengthBeats) &&
        configuredLoopLengthBeats > 0;
    const requestedLoopLength = hasUsableConfiguredLength ? configuredLoopLengthBeats : safeClipDuration;
    const minimumBoundedLength = Math.max(MIN_CLIP_LOOP_LENGTH_BEATS, safeClipDuration / MAX_CLIP_LOOP_ITERATIONS);
    const loopLengthBeats = Math.max(requestedLoopLength, minimumBoundedLength);
    const iterationCount = Math.min(MAX_CLIP_LOOP_ITERATIONS, countClipLoopPasses(safeClipDuration, loopLengthBeats));
    return { iterationCount, loopLengthBeats };
}
