import { hasPartialFadeEndpoints, type PartialClipFadeEndpoints } from './clipFadeEnvelope';
import {
    MICRO_FADE_SECONDS,
    clampClipFadeInDurationSeconds,
    clampClipFadeOutStartSeconds,
} from './clipFadeScheduleClamp';
import { type projectClipLoopExpansion } from './clipLoopProjection';

type ClipFade = PartialClipFadeEndpoints & {
    startBeat: number;
    endBeat: number;
    fadeInBeats: number;
    fadeOutBeats: number;
};

export type LoopedClipFadeRamp = Readonly<{
    startTime: number;
    endTime: number;
    startGain: number;
    endGain: number;
}>;

function projectCrossingFadeIn(input: {
    clip: ClipFade;
    clipStart: number;
    duration: number;
    firstSeamBeat: number;
    firstSeam: number;
    partial: boolean;
    beatToSeconds: (beat: number) => number;
}): { fadeIn?: LoopedClipFadeRamp; fadeInEnd: number } {
    const { clip, clipStart, duration, firstSeamBeat, firstSeam, partial, beatToSeconds } = input;
    if (clip.fadeInBeats <= 0) {
        return { fadeInEnd: clipStart };
    }
    const rawEnd = beatToSeconds(clip.startBeat + clip.fadeInBeats);
    const rawDuration = Math.max(0, rawEnd - clipStart);
    let fadeDuration: number;
    if (partial) {
        fadeDuration = Math.min(duration, rawDuration);
    } else {
        fadeDuration = clampClipFadeInDurationSeconds(rawDuration, duration);
    }
    const fadeInEnd = clipStart + fadeDuration;
    if (clip.startBeat + clip.fadeInBeats <= firstSeamBeat || fadeInEnd <= firstSeam) {
        return { fadeInEnd };
    }
    const startGain = clip.fadeInStartGain ?? 0;
    const endGain = clip.fadeInEndGain ?? 1;
    let clampedEndGain = endGain;
    if (partial && rawDuration > 0) {
        clampedEndGain = startGain + (fadeDuration / rawDuration) * (endGain - startGain);
    }
    return {
        fadeIn: {
            startTime: clipStart,
            endTime: fadeInEnd,
            startGain,
            endGain: clampedEndGain,
        },
        fadeInEnd,
    };
}

function projectCrossingFadeOut(input: {
    clip: ClipFade;
    clipStart: number;
    clipEnd: number;
    duration: number;
    fadeInEnd: number;
    lastSeamBeat: number;
    lastSeam: number;
    partial: boolean;
    beatToSeconds: (beat: number) => number;
}): LoopedClipFadeRamp | undefined {
    const { clip, clipStart, clipEnd, duration, fadeInEnd, lastSeamBeat, lastSeam, partial, beatToSeconds } = input;
    if (clip.fadeOutBeats <= 0) {
        return undefined;
    }
    const rawStartBeat = clip.endBeat - clip.fadeOutBeats;
    const rawStart = beatToSeconds(rawStartBeat);
    let start: number;
    if (partial) {
        start = Math.max(fadeInEnd, Math.min(clipEnd, rawStart));
    } else {
        start = clampClipFadeOutStartSeconds(Math.min(rawStart, clipEnd - MICRO_FADE_SECONDS), clipStart, duration);
    }
    if (rawStartBeat >= lastSeamBeat || start >= lastSeam) {
        return undefined;
    }
    const startGain = clip.fadeOutStartGain ?? 1;
    const endGain = clip.fadeOutEndGain ?? 0;
    const rawDuration = clipEnd - rawStart;
    let progress = 0;
    if (partial && rawDuration > 0) {
        progress = Math.max(0, Math.min(1, (start - rawStart) / rawDuration));
    }
    return {
        startTime: start,
        endTime: clipEnd,
        startGain: startGain + progress * (endGain - startGain),
        endGain,
    };
}

export function projectLoopedClipFadeEnvelope(input: {
    clip: ClipFade;
    loop: ReturnType<typeof projectClipLoopExpansion>;
    beatToSeconds: (beat: number) => number;
}): { fadeIn?: LoopedClipFadeRamp; fadeOut?: LoopedClipFadeRamp } {
    const { clip, loop, beatToSeconds } = input;
    if (loop.iterationCount < 2) {
        return {};
    }

    const clipStart = beatToSeconds(clip.startBeat);
    const clipEnd = beatToSeconds(clip.endBeat);
    const duration = clipEnd - clipStart;
    const firstSeamBeat = clip.startBeat + loop.loopLengthBeats;
    const lastSeamBeat = clip.startBeat + (loop.iterationCount - 1) * loop.loopLengthBeats;
    const firstSeam = beatToSeconds(firstSeamBeat);
    const lastSeam = beatToSeconds(lastSeamBeat);
    const partial = hasPartialFadeEndpoints(clip);

    const { fadeIn, fadeInEnd } = projectCrossingFadeIn({
        clip,
        clipStart,
        duration,
        firstSeamBeat,
        firstSeam,
        partial,
        beatToSeconds,
    });
    const fadeOut = projectCrossingFadeOut({
        clip,
        clipStart,
        clipEnd,
        duration,
        fadeInEnd,
        lastSeamBeat,
        lastSeam,
        partial,
        beatToSeconds,
    });

    return { fadeIn, fadeOut };
}
