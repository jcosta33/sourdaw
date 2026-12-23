import { hasPartialFadeEndpoints, type PartialClipFadeEndpoints } from '#/utils/clipFadeEnvelope';

import { type OfflineClipFadeIn, type OfflineClipFadeOut } from './scheduleOfflineClipSource';

type TrimmedFadeClip = PartialClipFadeEndpoints & {
    startBeat: number;
    endBeat: number;
    fadeInBeats: number;
    fadeOutBeats: number;
};

type ClipFadeBounds = {
    clipStartSec: number;
    clipEndSec: number;
    inEndSec: number;
    outStartSec: number;
    outStartGain: number;
};

export type ResolveOfflineTrimmedClipFadesInput = {
    clip: TrimmedFadeClip;
    regionStartBeat: number;
    lastEmittedStartSec?: number;
    lastEmittedPlayDuration?: number;
    projectBeatToSeconds: (beat: number) => number;
    compensationDelay: number;
    regionStartSec: number;
};

function interpolateFadeGain(input: {
    startSec: number;
    endSec: number;
    startGain: number;
    endGain: number;
    atSec: number;
}): number {
    const span = input.endSec - input.startSec;
    if (span <= 0) {
        return input.endGain;
    }
    const progress = Math.max(0, Math.min(1, (input.atSec - input.startSec) / span));
    return input.startGain + progress * (input.endGain - input.startGain);
}

function resolveEffectiveClipFadeBounds(input: ResolveOfflineTrimmedClipFadesInput): ClipFadeBounds {
    const { clip, projectBeatToSeconds, compensationDelay, regionStartSec } = input;
    const clipStartSec = projectBeatToSeconds(clip.startBeat) + compensationDelay - regionStartSec;
    const clipEndSec = projectBeatToSeconds(clip.endBeat) + compensationDelay - regionStartSec;
    const clipDurSec = Math.max(0, clipEndSec - clipStartSec);
    const isPartial = hasPartialFadeEndpoints(clip);
    const halfDurSec = clipDurSec * 0.5;

    let rawInEndSec = clipStartSec;
    if (clip.fadeInBeats > 0) {
        rawInEndSec = projectBeatToSeconds(clip.startBeat + clip.fadeInBeats) + compensationDelay - regionStartSec;
    }
    const inDur = Math.max(0, rawInEndSec - clipStartSec);
    const effectiveInDur = isPartial ? Math.min(inDur, clipDurSec) : Math.min(inDur, halfDurSec);
    const inEndSec = clipStartSec + effectiveInDur;

    let rawOutStartSec = clipEndSec;
    if (clip.fadeOutBeats > 0) {
        rawOutStartSec = projectBeatToSeconds(clip.endBeat - clip.fadeOutBeats) + compensationDelay - regionStartSec;
    }
    const outDur = Math.max(0, clipEndSec - rawOutStartSec);
    let outStartSec = clipEndSec - Math.min(outDur, halfDurSec);
    let outStartGain = clip.fadeOutStartGain ?? 1;
    if (isPartial) {
        outStartSec = Math.max(inEndSec, clipEndSec - Math.min(outDur, clipDurSec));
        if (rawOutStartSec < outStartSec && clipEndSec > rawOutStartSec) {
            outStartGain = interpolateFadeGain({
                startSec: rawOutStartSec,
                endSec: clipEndSec,
                startGain: outStartGain,
                endGain: clip.fadeOutEndGain ?? 0,
                atSec: outStartSec,
            });
        }
    }

    return { clipStartSec, clipEndSec, inEndSec, outStartSec, outStartGain };
}

function computeTrimmedFadeIn(clip: TrimmedFadeClip, bounds: ClipFadeBounds): OfflineClipFadeIn | undefined {
    if (clip.fadeInBeats <= 0) {
        return undefined;
    }
    if (bounds.inEndSec <= 0) {
        if (clip.fadeInEndGain !== undefined && clip.fadeInEndGain < 1) {
            return { userEndSec: 0, startGain: clip.fadeInEndGain, endGain: clip.fadeInEndGain };
        }
        return undefined;
    }
    if (bounds.inEndSec <= bounds.clipStartSec) {
        return undefined;
    }
    const startGain = clip.fadeInStartGain ?? 0;
    const endGain = clip.fadeInEndGain ?? 1;
    return {
        userEndSec: bounds.inEndSec,
        startGain: interpolateFadeGain({
            startSec: bounds.clipStartSec,
            endSec: bounds.inEndSec,
            startGain,
            endGain,
            atSec: 0,
        }),
        endGain,
    };
}

function computeTrimmedFadeOut(
    input: ResolveOfflineTrimmedClipFadesInput,
    bounds: ClipFadeBounds
): OfflineClipFadeOut | null {
    const { clip, regionStartBeat, lastEmittedStartSec, lastEmittedPlayDuration } = input;
    if (
        lastEmittedStartSec === undefined ||
        lastEmittedPlayDuration === undefined ||
        regionStartBeat <= clip.startBeat ||
        clip.fadeOutBeats <= 0 ||
        lastEmittedStartSec <= bounds.clipStartSec ||
        bounds.outStartSec >= bounds.clipEndSec
    ) {
        return null;
    }
    const startGain = bounds.outStartGain;
    const endGain = clip.fadeOutEndGain ?? 0;
    if (bounds.outStartSec <= lastEmittedStartSec) {
        return {
            userStartSec: lastEmittedStartSec,
            startGain: interpolateFadeGain({
                startSec: bounds.outStartSec,
                endSec: bounds.clipEndSec,
                startGain,
                endGain,
                atSec: lastEmittedStartSec,
            }),
            endGain,
        };
    }
    if (bounds.outStartSec < lastEmittedStartSec + lastEmittedPlayDuration * 0.5) {
        const fadeOut: OfflineClipFadeOut = { userStartSec: bounds.outStartSec, startGain };
        if (endGain !== 0) {
            fadeOut.endGain = endGain;
        }
        return fadeOut;
    }
    return null;
}

/** Projects effective fade-in/fade-out ramps when a region render starts past an uncut clip's head. */
export function resolveOfflineTrimmedClipFades(input: ResolveOfflineTrimmedClipFadesInput): {
    fadeIn: OfflineClipFadeIn | undefined;
    fadeOut: OfflineClipFadeOut | null;
} {
    const bounds = resolveEffectiveClipFadeBounds(input);
    return {
        fadeIn: computeTrimmedFadeIn(input.clip, bounds),
        fadeOut: computeTrimmedFadeOut(input, bounds),
    };
}
