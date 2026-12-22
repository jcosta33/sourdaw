import { CLIP_LOOP_WINDOW_BEAT_TOLERANCE, resolveLoopedOffsetBeats } from '#/utils/clipLoopOrigin';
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
 * new offset into the loop-long span its stored offset already counts from, so a slip moves the
 * content on from what plays now and a slip by a whole loop changes nothing. A start trim leaves the
 * stored offset whole loops on with the rows unmoved, and it stays there when the loop is turned off
 * and on again. The rows rise only when the wrap raises the offset: a lowered offset carries the
 * phase alone, under a window the slip does not move.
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
    const storedBeats = Math.max(0, clip.midiOffsetBeats ?? 0);
    const countedLoops = Math.floor((storedBeats + CLIP_LOOP_WINDOW_BEAT_TOLERANCE) / loopLengthBeats);
    const baseBeats = countedLoops * loopLengthBeats;
    const fromBaseBeats = offsetBeats - baseBeats;
    const phaseBeats = resolveLoopedOffsetBeats({ ...loop, offsetBeats: fromBaseBeats });
    return {
        midiOffsetBeats: baseBeats + phaseBeats,
        rowLiftBeats: phaseBeats > fromBaseBeats ? phaseBeats - fromBaseBeats : 0,
    };
}
