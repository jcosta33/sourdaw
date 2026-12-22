import {
    CLIP_LOOP_WINDOW_BEAT_TOLERANCE,
    resolveClipLoopOriginAdvance,
    resolveLoopedOffsetBeats,
} from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

import { type Clip } from '../../models/Track';

type SlipOffsetWrap = {
    /** The offset the slip stores. */
    midiOffsetBeats: number;
    /** How far the stored rows rise so that each keeps its place against the stored offset. */
    rowLiftBeats: number;
};

/**
 * The offset a fresh MIDI slip stores, and the row lift that goes with it. A looped clip wraps the
 * offset inside the loop its stored offset already counts from: a start trim leaves the offset whole
 * loops on, with the rows unmoved, and wrapping to the first loop would leave them behind. The rows
 * rise only when the wrap raises the offset: a lowered offset carries the phase alone, under a window
 * the slip does not move.
 */
export function resolveSlipOffsetWrap(clip: Clip, offsetBeats: number): SlipOffsetWrap {
    if (clip.loopEnabled !== true) {
        return { midiOffsetBeats: offsetBeats, rowLiftBeats: 0 };
    }
    const loop = {
        loopEnabled: true,
        clipDurationBeats: clip.endBeat - clip.startBeat,
        configuredLoopLengthBeats: clip.loopLength,
    };
    const { loopLengthBeats } = projectClipLoopExpansion(loop);
    const advanceBeats = resolveClipLoopOriginAdvance({
        startBeat: clip.startBeat,
        loopOriginBeat: clip.loopOriginBeat,
        loopEnabled: true,
    });
    // Only a start trim leaves the offset whole loops on. With none, an offset past the loop is a
    // phase a shorter loop length left behind, and it wraps to the first loop.
    const startIsTrimmed = advanceBeats > CLIP_LOOP_WINDOW_BEAT_TOLERANCE;
    const storedBeats = startIsTrimmed ? Math.max(0, clip.midiOffsetBeats ?? 0) : 0;
    const countedLoops = Math.floor((storedBeats + CLIP_LOOP_WINDOW_BEAT_TOLERANCE) / loopLengthBeats);
    const baseBeats = countedLoops * loopLengthBeats;
    const fromBaseBeats = offsetBeats - baseBeats;
    const phaseBeats = resolveLoopedOffsetBeats({ ...loop, offsetBeats: fromBaseBeats });
    return {
        midiOffsetBeats: baseBeats + phaseBeats,
        rowLiftBeats: phaseBeats > fromBaseBeats ? phaseBeats - fromBaseBeats : 0,
    };
}
