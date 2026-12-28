import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

import { consumedStretchFactor } from './consumedStretchFactor';

/**
 * The beats one reversed window consumes at the clip-start tempo. A looped clip
 * mirrors one loop body per pass, so its consumed length is the projected loop
 * length's integrated span seconds, not the whole clip span. A non-flat tempo
 * map changes the seconds one loop body spans, so the beat count that lands the
 * legacy beat alias on the correct source second is that integrated span over
 * the clip-start tempo.
 */
export function reversedClipConsumedLengthBeats(
    clip: {
        startBeat: number;
        endBeat: number;
        loopEnabled?: boolean;
        loopLength?: number;
        stretchMode?: string;
        stretchRatio?: number;
    },
    tempoAtClipStart: number,
    secondsAtBeat: (beat: number) => number
): number {
    const clipLengthBeats = clip.endBeat - clip.startBeat;
    if (!clip.loopEnabled) {
        return clipLengthBeats;
    }
    const { loopLengthBeats } = projectClipLoopExpansion({
        clipDurationBeats: clipLengthBeats,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled: true,
    });
    const stretch = consumedStretchFactor(clip);
    const spanSeconds = stretch * (secondsAtBeat(clip.startBeat + loopLengthBeats) - secondsAtBeat(clip.startBeat));
    const secondsPerBeat = 60 / tempoAtClipStart;
    return spanSeconds / (secondsPerBeat * stretch);
}
