import { positiveLoopModulo, resolveClipLoopOriginAdvance } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

type ClipSoundingGeometry = {
    readonly startBeat: number;
    readonly endBeat: number;
    readonly midiOffsetBeats?: number;
    readonly loopEnabled?: boolean;
    readonly loopLength?: number;
    readonly loopOriginBeat?: number;
};

/** The first content beat, in the clip's note coordinates, that no part of the clip sounds past. */
export function resolveClipSoundingEndBeat(clip: ClipSoundingGeometry): number {
    const offsetBeats = clip.midiOffsetBeats ?? 0;
    const durationBeats = clip.endBeat - clip.startBeat;
    if (clip.loopEnabled !== true) {
        return offsetBeats + durationBeats;
    }
    const { loopLengthBeats } = projectClipLoopExpansion({
        clipDurationBeats: durationBeats,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled: true,
    });
    const advanceBeats = resolveClipLoopOriginAdvance({
        startBeat: clip.startBeat,
        loopOriginBeat: clip.loopOriginBeat,
        loopEnabled: true,
    });
    const headPhaseBeats = positiveLoopModulo(advanceBeats, loopLengthBeats);
    // A clip shorter than its loop stops inside the region unless it wraps past the seam.
    const reachedBeats = Math.min(loopLengthBeats, headPhaseBeats + durationBeats);
    return offsetBeats - advanceBeats + reachedBeats;
}
