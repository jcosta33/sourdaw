import { audioSourceSnapshotAtBeat, captureAudioSourceSnapshot } from '#/utils/audioSourceTime';
import { resolveLoopAnchoredStartBeat } from '#/utils/clipLoopOrigin';
import { applyCompFragmentFades } from '#/utils/sliceClipFades';
import { boundStretchRatio } from '#/utils/stretchRatioBound';

import { type ResolvedClip } from '../../models/ResolvedClip';
import { type TempoTimeline } from '../../models/TempoTimeline';
import { type Clip } from '../../models/Track';
import { clipMediaOffsetAt } from '../clipMediaOffsetAt';
import { withMediaOffsetBeats } from '../withMediaOffsetBeats';

function shouldCaptureBaseGapSnapshot(clip: Clip, rate: number): boolean {
    if (clip.type !== 'audio') {
        return false;
    }
    return clip.audioOffsetSeconds !== undefined || (Boolean(clip.loopEnabled) && rate !== 1);
}

/** The actual base-gap window producer, also used to authenticate support conversions. */
export function resolveCompBaseGapWindow(
    clip: Clip,
    window: {
        readonly startBeat: number;
        readonly endBeat: number;
        readonly audioSource?: import('#/utils/audioSourceTime').AudioSourceSnapshot;
    },
    timeline: TempoTimeline
): ResolvedClip {
    const rate = clip.stretchMode && clip.stretchMode !== 'off' ? boundStretchRatio(clip.stretchRatio ?? 1) : 1;
    let snapshot = window.audioSource ?? null;
    if (snapshot === null && shouldCaptureBaseGapSnapshot(clip, rate)) {
        snapshot = captureAudioSourceSnapshot(
            clip,
            clip.loopLength ?? clip.endBeat - clip.startBeat,
            timeline.tempoAtBeat(clip.startBeat)
        );
    }
    let source: ReturnType<typeof audioSourceSnapshotAtBeat> = null;
    if (snapshot) {
        source = audioSourceSnapshotAtBeat(
            snapshot,
            window.startBeat,
            rate,
            clip.loopEnabled ?? false,
            timeline.secondsAtBeat
        );
    }
    const fragment: ResolvedClip = {
        ...withMediaOffsetBeats(clip, clipMediaOffsetAt(clip, window.startBeat, timeline)),
        ...source,
        startBeat: window.startBeat,
        endBeat: window.endBeat,
        regionStartBeat: window.startBeat,
        regionEndBeat: window.endBeat,
        sourceStartBeat: resolveLoopAnchoredStartBeat({
            startBeat: clip.startBeat,
            loopOriginBeat: clip.loopOriginBeat,
            loopEnabled: clip.loopEnabled ?? false,
        }),
    };
    return applyCompFragmentFades(fragment, {
        source: clip,
        span: { startBeat: window.startBeat, endBeat: window.endBeat },
        cut: { start: window.startBeat > clip.startBeat, end: window.endBeat < clip.endBeat },
        timeline,
    });
}
