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

export type LoopedClipFadePoint = Readonly<{
    time: number;
    gain: number;
    kind: 'set' | 'linear';
}>;

function gainAt(ramp: LoopedClipFadeRamp, time: number): number {
    const progress = Math.max(0, Math.min(1, (time - ramp.startTime) / (ramp.endTime - ramp.startTime)));
    return ramp.startGain + progress * (ramp.endGain - ramp.startGain);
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

    let fadeIn: LoopedClipFadeRamp | undefined;
    let fadeInEnd = clipStart;
    if (clip.fadeInBeats > 0) {
        const rawEnd = beatToSeconds(clip.startBeat + clip.fadeInBeats);
        const rawDuration = Math.max(0, rawEnd - clipStart);
        const fadeDuration = partial
            ? Math.min(duration, rawDuration)
            : clampClipFadeInDurationSeconds(rawDuration, duration);
        fadeInEnd = clipStart + fadeDuration;
        const startGain = clip.fadeInStartGain ?? 0;
        const endGain = clip.fadeInEndGain ?? 1;
        if (clip.startBeat + clip.fadeInBeats > firstSeamBeat && fadeInEnd > firstSeam) {
            fadeIn = {
                startTime: clipStart,
                endTime: fadeInEnd,
                startGain,
                endGain:
                    partial && rawDuration > 0
                        ? startGain + (fadeDuration / rawDuration) * (endGain - startGain)
                        : endGain,
            };
        }
    }

    let fadeOut: LoopedClipFadeRamp | undefined;
    if (clip.fadeOutBeats > 0) {
        const rawStartBeat = clip.endBeat - clip.fadeOutBeats;
        const rawStart = beatToSeconds(rawStartBeat);
        const start = partial
            ? Math.max(fadeInEnd, Math.min(clipEnd, rawStart))
            : clampClipFadeOutStartSeconds(Math.min(rawStart, clipEnd - MICRO_FADE_SECONDS), clipStart, duration);
        const startGain = clip.fadeOutStartGain ?? 1;
        const endGain = clip.fadeOutEndGain ?? 0;
        if (rawStartBeat < lastSeamBeat && start < lastSeam) {
            const rawDuration = clipEnd - rawStart;
            const progress =
                partial && rawDuration > 0 ? Math.max(0, Math.min(1, (start - rawStart) / rawDuration)) : 0;
            fadeOut = {
                startTime: start,
                endTime: clipEnd,
                startGain: startGain + progress * (endGain - startGain),
                endGain,
            };
        }
    }

    return { fadeIn, fadeOut };
}

export function windowLoopedClipFadeRamp(
    ramp: LoopedClipFadeRamp,
    windowStart: number,
    windowEnd: number
): LoopedClipFadePoint[] {
    const points: LoopedClipFadePoint[] = [{ time: windowStart, gain: gainAt(ramp, windowStart), kind: 'set' }];
    if (ramp.startTime > windowStart && ramp.startTime < windowEnd) {
        points.push({ time: ramp.startTime, gain: ramp.startGain, kind: 'set' });
    }
    const rampEnd = Math.min(windowEnd, ramp.endTime);
    if (rampEnd > Math.max(windowStart, ramp.startTime)) {
        points.push({ time: rampEnd, gain: gainAt(ramp, rampEnd), kind: 'linear' });
    }
    return points;
}
