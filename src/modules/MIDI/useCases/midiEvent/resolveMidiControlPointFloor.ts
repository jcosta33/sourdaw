import { type Track } from '#/modules/Arrangement/stores';
import { resolveClipLoopAnchorGeometry, resolveClipLoopOriginAdvance } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

/** The editable floor for a lane whose head has returned to the loop seam. */
export function resolveMidiControlPointFloor(clipId: string | null, tracks: readonly Track[]): number {
    if (!clipId) {
        return 0;
    }
    const track = tracks.find((candidate) => candidate.clips.some((clip) => clip.id === clipId));
    const clip = track?.clips.find((candidate) => candidate.id === clipId);
    if (!clip || !clip.loopEnabled) {
        return 0;
    }

    const { iterationCount, loopLengthBeats } = projectClipLoopExpansion({
        clipDurationBeats: clip.endBeat - clip.startBeat,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled: clip.loopEnabled,
    });
    const advance = resolveClipLoopOriginAdvance({
        startBeat: clip.startBeat,
        loopOriginBeat: clip.loopOriginBeat,
        loopEnabled: clip.loopEnabled,
    });
    if (iterationCount < 1 || !Number.isFinite(advance) || Math.round(advance / loopLengthBeats) < 1) {
        return 0;
    }

    const { remainderBeats, regionStartBeat } = resolveClipLoopAnchorGeometry({
        clipStartBeat: clip.startBeat,
        midiOffsetBeats: clip.midiOffsetBeats ?? 0,
        loopLengthBeats,
        loopAdvanceBeats: advance,
    });
    if (remainderBeats !== 0) {
        return 0;
    }
    return Math.min(0, regionStartBeat);
}
