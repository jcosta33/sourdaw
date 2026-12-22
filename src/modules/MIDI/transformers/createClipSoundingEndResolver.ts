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

/** Prepares the beats from a note struck at an onset to the first place it is cut. */
function createRoomResolver(
    clip: ClipSoundingGeometry,
    coveredWindows: readonly CoveredWindow[]
): (onsetBeat: number) => number {
    const offsetBeats = clip.midiOffsetBeats ?? 0;
    const cutBeats = resolveTimelineCutBeats(clip, coveredWindows);
    if (clip.loopEnabled !== true) {
        const cutNoteBeats = cutBeats.map((cutBeat) => offsetBeats + (cutBeat - clip.startBeat));
        return (onsetBeat) => {
            let firstRoomBeats = Infinity;
            for (const cutNoteBeat of cutNoteBeats) {
                const roomBeats = cutNoteBeat - onsetBeat;
                if (roomBeats > CLIP_LOOP_WINDOW_BEAT_TOLERANCE) {
                    firstRoomBeats = Math.min(firstRoomBeats, roomBeats);
                }
            }
            return firstRoomBeats;
        };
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
    const seamPhaseBeats = 0;
    const cutPhasesBeats = [
        seamPhaseBeats,
        ...cutBeats.map((cutBeat) => positiveLoopModulo(headPhaseBeats + (cutBeat - clip.startBeat), loopLengthBeats)),
    ];
    return (onsetBeat) => {
        const onsetPhaseBeats = positiveLoopModulo(onsetBeat - (offsetBeats - advanceBeats), loopLengthBeats);
        let firstRoomBeats = Infinity;
        for (const cutPhaseBeats of cutPhasesBeats) {
            const roomBeats = positiveLoopModulo(cutPhaseBeats - onsetPhaseBeats, loopLengthBeats);
            // A cut on the onset closes the pass before it, so the note has the whole pass ahead of it.
            const onOnset =
                roomBeats <= CLIP_LOOP_WINDOW_BEAT_TOLERANCE ||
                loopLengthBeats - roomBeats <= CLIP_LOOP_WINDOW_BEAT_TOLERANCE;
            firstRoomBeats = Math.min(firstRoomBeats, onOnset ? loopLengthBeats : roomBeats);
        }
        return firstRoomBeats;
    };
}

/**
 * Answers where a note struck at an onset is first cut, in the clip's note coordinates: it may not be delayed
 * to or past that beat. Infinity when nothing cuts after the onset, which is hidden material. The cuts are
 * worked out here, once, so asking about many onsets costs one pass over them each.
 */
export function createClipSoundingEndResolver(
    clip: ClipSoundingGeometry,
    coveredWindows: readonly CoveredWindow[]
): (onsetBeat: number) => number {
    const roomBeatsAfter = createRoomResolver(clip, coveredWindows);
    return (onsetBeat) => onsetBeat + roomBeatsAfter(onsetBeat);
}
