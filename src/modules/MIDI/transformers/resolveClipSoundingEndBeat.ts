import {
    CLIP_LOOP_WINDOW_BEAT_TOLERANCE,
    positiveLoopModulo,
    resolveClipLoopOriginAdvance,
} from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

type ClipSoundingGeometry = {
    readonly startBeat: number;
    readonly endBeat: number;
    readonly midiOffsetBeats?: number;
    readonly loopEnabled?: boolean;
    readonly loopLength?: number;
    readonly loopOriginBeat?: number;
};

type CoveredWindow = { readonly startBeat: number; readonly endBeat: number };

/** The arrangement beats where the clip's own notes go silent: its end and each take window's start. */
function resolveTimelineCutBeats(clip: ClipSoundingGeometry, coveredWindows: readonly CoveredWindow[]): number[] {
    const beats = [clip.endBeat, ...coveredWindows.map((window) => window.startBeat)];
    // A beat before the clip, or inside time already covered, stops nothing that was sounding.
    return beats.filter(
        (beat) =>
            beat > clip.startBeat && !coveredWindows.some((window) => window.startBeat < beat && beat <= window.endBeat)
    );
}

/** Beats from a note struck at `onsetBeat` to each place it is cut. */
function resolveRoomBeats(
    clip: ClipSoundingGeometry,
    onsetBeat: number,
    coveredWindows: readonly CoveredWindow[]
): number[] {
    const offsetBeats = clip.midiOffsetBeats ?? 0;
    const cutBeats = resolveTimelineCutBeats(clip, coveredWindows);
    if (clip.loopEnabled !== true) {
        return cutBeats
            .map((cutBeat) => offsetBeats + (cutBeat - clip.startBeat) - onsetBeat)
            .filter((roomBeats) => roomBeats > CLIP_LOOP_WINDOW_BEAT_TOLERANCE);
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
    const onsetPhaseBeats = positiveLoopModulo(onsetBeat - (offsetBeats - advanceBeats), loopLengthBeats);
    const seamPhaseBeats = 0;
    const cutPhasesBeats = [
        seamPhaseBeats,
        ...cutBeats.map((cutBeat) => positiveLoopModulo(headPhaseBeats + (cutBeat - clip.startBeat), loopLengthBeats)),
    ];
    return cutPhasesBeats.map((cutPhaseBeats) => {
        const roomBeats = positiveLoopModulo(cutPhaseBeats - onsetPhaseBeats, loopLengthBeats);
        // A cut on the onset closes the pass before it, so the note has the whole pass ahead of it.
        const onOnset =
            roomBeats <= CLIP_LOOP_WINDOW_BEAT_TOLERANCE ||
            loopLengthBeats - roomBeats <= CLIP_LOOP_WINDOW_BEAT_TOLERANCE;
        return onOnset ? loopLengthBeats : roomBeats;
    });
}

/**
 * Where a note struck at `onsetBeat` is first cut, in the clip's note coordinates: it may not be delayed to or
 * past that beat. Infinity when nothing cuts after the onset, which is hidden material.
 */
export function resolveClipSoundingEndBeat(
    clip: ClipSoundingGeometry,
    onsetBeat: number,
    coveredWindows: readonly CoveredWindow[]
): number {
    return onsetBeat + Math.min(...resolveRoomBeats(clip, onsetBeat, coveredWindows));
}
