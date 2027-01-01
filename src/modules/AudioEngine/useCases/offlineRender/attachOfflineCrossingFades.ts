import {
    FADE_BOUNDARY_TOLERANCE_SECONDS,
    hasPartialFadeEndpoints,
    type PartialClipFadeEndpoints,
} from '#/utils/clipFadeEnvelope';
import { type projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { projectLoopedClipFadeEnvelope } from '#/utils/projectLoopedClipFadeEnvelope';

import { type OfflineCrossingFades } from './scheduleOfflineClipSource';

type CrossingFadeInput = Readonly<{
    clip: PartialClipFadeEndpoints & {
        startBeat: number;
        endBeat: number;
        fadeInBeats: number;
        fadeOutBeats: number;
    };
    compensationDelay: number;
    regionStartSec: number;
    projectBeatToSeconds: (beat: number) => number;
    projectWebAudioFades?: boolean;
}>;

export function attachOfflineCrossingFades<
    TPlayback extends Readonly<{
        startSec: number;
        rawIterEndSec: number;
        webAudioFades?: OfflineCrossingFades;
    }>,
>(params: {
    input: CrossingFadeInput;
    loop: ReturnType<typeof projectClipLoopExpansion>;
    bounded: TPlayback[];
    finalCandidate: TPlayback | undefined;
}): Array<TPlayback & { webAudioFades?: OfflineCrossingFades }> {
    const { input, loop, bounded, finalCandidate } = params;
    if (!input.projectWebAudioFades) {
        return bounded;
    }
    const crossingFades = projectLoopedClipFadeEnvelope({
        clip: input.clip,
        loop,
        beatToSeconds: (beat) => input.projectBeatToSeconds(beat) + input.compensationDelay - input.regionStartSec,
    });
    if (!crossingFades.fadeIn && !crossingFades.fadeOut) {
        return bounded;
    }
    const clipEnd = input.projectBeatToSeconds(input.clip.endBeat) + input.compensationDelay;
    let finalSegment: TPlayback | undefined;
    if (
        finalCandidate !== undefined &&
        Math.abs(finalCandidate.rawIterEndSec - clipEnd) <= FADE_BOUNDARY_TOLERANCE_SECONDS
    ) {
        finalSegment = finalCandidate;
    }
    const partial = hasPartialFadeEndpoints(input.clip);
    return bounded.map((playback) =>
        Object.assign({}, playback, {
            webAudioFades: {
                ...crossingFades,
                partial,
                isLastSegment:
                    finalSegment !== undefined &&
                    playback.startSec === finalSegment.startSec &&
                    playback.rawIterEndSec === finalSegment.rawIterEndSec,
            },
        })
    );
}
