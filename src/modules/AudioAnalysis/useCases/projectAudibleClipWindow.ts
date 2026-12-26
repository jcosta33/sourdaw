import { projectAudioLoopPassSegments } from '#/utils/audioSourceTime';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { boundStretchRatio } from '#/utils/stretchRatioBound';

import type { getAllTracks } from '#/modules/Arrangement/useCases';

export type ClipPlaybackFields = ReturnType<typeof getAllTracks>[number]['clips'][number];

export type AudibleSourceSpan = {
    /** Absolute song second where this source read first sounds, pre-roll included. */
    timelineStartSec: number;
    /** The first source second this segment reads. */
    startSec: number;
    /** The source seconds this segment reads. */
    durationSec: number;
};

export type AudibleClipWindow = {
    clipBeats: number;
    secondsPerBeat: number;
    stretchRatio: number;
    spans: AudibleSourceSpan[];
    /** Maps a second inside a source span's evaluated window onto absolute song time. */
    windowSecondsToSongSeconds: (span: AudibleSourceSpan, windowSeconds: number) => number;
};

/**
 * The physical source spans live playback reads for a raw clip. The shared
 * projector owns its canonical entry, wrap, and original pass seams; the
 * Transport reader owns the tempo map along each destination span.
 */
export function projectAudibleClipWindow(
    clip: ClipPlaybackFields,
    tempo: number,
    bufferDurationSec: number,
    secondsAtBeat: (beat: number) => number
): AudibleClipWindow | null {
    const clipBeats = clip.endBeat - clip.startBeat;
    if (!Number.isFinite(clipBeats) || clipBeats <= 0) {
        return null;
    }

    const secondsPerBeat = 60 / tempo;
    const stretchRatio = clip.stretchMode && clip.stretchMode !== 'off' ? boundStretchRatio(clip.stretchRatio ?? 1) : 1;
    const loop = projectClipLoopExpansion({
        clipDurationBeats: clipBeats,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled: clip.loopEnabled ?? false,
    });
    const loopLen = loop.loopLengthBeats;

    const spans: AudibleSourceSpan[] = [];
    for (let iteration = 0; iteration < loop.iterationCount && iteration * loopLen < clipBeats; iteration++) {
        const iterationStartBeat = clip.startBeat + iteration * loopLen;
        const iterationEndBeat = Math.min(clip.endBeat, iterationStartBeat + loopLen);
        const segments = projectAudioLoopPassSegments({
            clip,
            loopLengthBeats: loopLen,
            iterationStartBeat,
            iterationEndBeat,
            stretchRatio,
            tempoAtClipStart: tempo,
            secondsAtBeat,
        });
        for (const segment of segments) {
            const segmentSourceStartSec = segment.sourceStartSeconds;
            const segmentStartSec = secondsAtBeat(iterationStartBeat + segment.startOffsetBeats);
            const segmentEndSec = secondsAtBeat(iterationStartBeat + segment.endOffsetBeats);
            const segmentPreRollSec = Math.max(0, -segmentSourceStartSec) / stretchRatio;
            const timelineStartSec = segmentStartSec + segmentPreRollSec;
            const audibleDestSec = segmentEndSec - timelineStartSec;
            if (!(audibleDestSec > 0)) {
                continue;
            }
            const segmentBufferStartSec = Math.max(0, segmentSourceStartSec);
            const remainingBufferSourceSec = Math.max(0, bufferDurationSec - segmentBufferStartSec);
            const sourceDurationSec = Math.min(audibleDestSec * stretchRatio, remainingBufferSourceSec);
            if (!(sourceDurationSec > 0)) {
                continue;
            }
            spans.push({
                timelineStartSec,
                startSec: segmentBufferStartSec,
                durationSec: sourceDurationSec,
            });
        }
    }

    return {
        clipBeats,
        secondsPerBeat,
        stretchRatio,
        spans,
        windowSecondsToSongSeconds: (span, windowSeconds) => span.timelineStartSec + windowSeconds / stretchRatio,
    };
}
