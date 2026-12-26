export const MIN_CLIP_LOOP_LENGTH_BEATS = 1 / 480;
export const MAX_CLIP_LOOP_ITERATIONS = 4096;

// A clip's length is a difference of two rounded timeline beats: its error grows with position and stays below this up to
// beat 30,000 (over four hours at 120 BPM). It does not cover a loop length that is itself such a difference, whose error
// repeats every pass. A longer remainder is a pass, and MIDI plays and flattens it as one.
const CLIP_LENGTH_ROUNDING_BEATS = 4e-11;

// A remainder that is rounding is not a pass, so the last pass is always index count - 1.
export function countClipLoopPasses(spanBeats: number, loopLengthBeats: number): number {
    return Math.max(1, Math.ceil((spanBeats - CLIP_LENGTH_ROUNDING_BEATS) / loopLengthBeats));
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
