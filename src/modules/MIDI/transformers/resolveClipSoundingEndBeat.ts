import { LOOP_MODULO_NOISE_TOLERANCE, positiveLoopModulo, resolveClipLoopOriginAdvance } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

type ClipSoundingGeometry = {
    readonly startBeat: number;
    readonly endBeat: number;
    readonly midiOffsetBeats?: number;
    readonly loopEnabled?: boolean;
    readonly loopLength?: number;
    readonly loopOriginBeat?: number;
};

type CoveredWindow = { readonly startBeat: number };

/** Every content beat where something stops sounding: the clip end, a take window start, the loop seam. */
function resolveContentCutBeats(clip: ClipSoundingGeometry, coveredWindows: readonly CoveredWindow[]): number[] {
    const offsetBeats = clip.midiOffsetBeats ?? 0;
    const timelineCutBeats = [clip.endBeat, ...coveredWindows.map((window) => window.startBeat)];
    if (clip.loopEnabled !== true) {
        return timelineCutBeats.map((cutBeat) => offsetBeats + (cutBeat - clip.startBeat));
    }
    const { loopLengthBeats } = projectClipLoopExpansion({
        clipDurationBeats: clip.endBeat - clip.startBeat,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled: true,
    });
    const advanceBeats = resolveClipLoopOriginAdvance({
        startBeat: clip.startBeat,
        loopOriginBeat: clip.loopOriginBeat,
        loopEnabled: true,
    });
    const headPhaseBeats = positiveLoopModulo(advanceBeats, loopLengthBeats);
    const regionStartBeat = offsetBeats - advanceBeats;
    const regionEndBeat = regionStartBeat + loopLengthBeats;
    const foldedCutBeats = timelineCutBeats.map((cutBeat) => {
        const phaseBeats = positiveLoopModulo(headPhaseBeats + (cutBeat - clip.startBeat), loopLengthBeats);
        // A cut on the seam closes the pass before it; it must not cut a chord on the next downbeat.
        const onSeam =
            phaseBeats <= LOOP_MODULO_NOISE_TOLERANCE || loopLengthBeats - phaseBeats <= LOOP_MODULO_NOISE_TOLERANCE;
        return onSeam ? regionEndBeat : regionStartBeat + phaseBeats;
    });
    return [regionEndBeat, ...foldedCutBeats];
}

/**
 * The first cut after `onsetBeat`, in the clip's note coordinates: no note struck there may be delayed to or
 * past it. Infinity when nothing cuts after the onset, which is hidden material.
 */
export function resolveClipSoundingEndBeat(
    clip: ClipSoundingGeometry,
    onsetBeat: number,
    coveredWindows: readonly CoveredWindow[]
): number {
    return Math.min(...resolveContentCutBeats(clip, coveredWindows).filter((cutBeat) => cutBeat > onsetBeat));
}
