/**
 * Start one piece of source material, with the level envelope that keeps its
 * edges from clicking.
 *
 * Lifted out of `scheduleTrackClips`, which is still its only caller on the
 * export path, so that the offline `AudioGraphBackend` implements the
 * contract's clip command with the same body rather than a second one written
 * to match it. The two branch conditions the caller used to evaluate — "is
 * this the first iteration, untrimmed" and "is this the last" — became the
 * presence of {@link OfflineClipFadeIn} and {@link OfflineClipFadeOut}.
 * Fade lengths go through the shared half-play-duration clamp (#2867) that
 * the live scheduler also uses.
 */

import { FADE_BOUNDARY_TOLERANCE_SECONDS } from '#/utils/clipFadeEnvelope';
import { clampClipFadeInDurationSeconds, clampClipFadeOutStartSeconds } from '#/utils/clipFadeScheduleClamp';
import {
    applyGainCurveAnchorsToParam,
    foldGainCurveAnchorsToAudibleStart,
    type GainCurveAnchor,
} from '#/utils/clipGainEnvelopeSchedule';
import { offlineDeterministicSum } from '#/utils/offlineDeterministicSum';
import { type LoopedClipFadeRamp } from '#/utils/projectLoopedClipFadeEnvelope';
import { windowLoopedClipFadeRamp } from '#/utils/windowLoopedClipFadeRamp';

export type OfflineClipFadeIn = {
    /**
     * Absolute destination time at which the *user's* fade reaches full level,
     * when the clip carries one. Absent means the clip has no fade in and only
     * the anti-click micro-fade applies.
     */
    userEndSec?: number;
    startGain?: number;
    endGain?: number;
};

export type OfflineClipFadeOut = {
    /**
     * Absolute destination time at which the *user's* fade begins, when the
     * clip carries one. Absent means only the anti-click micro-fade applies.
     */
    userStartSec?: number;
    startGain?: number;
    endGain?: number;
};

/**
 * One anchor of a clip's gain-envelope curve, already on the destination
 * timeline: when the curve reaches this level, as a linear amplitude (#2865).
 */
export type OfflineClipEnvelopeAnchor = Readonly<{
    timeSec: number;
    gain: number;
}>;

export type OfflineCrossingFades = {
    fadeIn?: LoopedClipFadeRamp;
    fadeOut?: LoopedClipFadeRamp;
    partial: boolean;
    isLastSegment: boolean;
};

export type ScheduleOfflineClipSourceInput = {
    context: BaseAudioContext;
    /** Where the faded source lands — a track strip's input, in the export. */
    destinationNode: AudioNode;
    buffer: AudioBuffer;
    /** Destination-timeline second at which the first frame is heard. */
    startSec: number;
    /** Where playback enters the source material, in source seconds. */
    bufferOffsetSec: number;
    /** How long the uncut clip sounds, measured on the destination timeline. */
    playDuration: number;
    /**
     * Seconds after `startSec` at which a region end stops the playback. The
     * fades and the envelope keep the uncut clip's shape, and a closing ramp on
     * a node of its own multiplies them down to zero there.
     */
    cutAfterSec?: number;
    /**
     * Source frames consumed per destination frame. Left off the node entirely
     * at `1`, because assigning it is not free and the default already is one.
     */
    playbackRate: number;
    /** The clip's own level, as a linear amplitude. */
    clipGainValue: number;
    /**
     * Absent when this playback continues an unbroken sound — a loop iteration
     * that follows the previous one, or one entered part-way by a region trim.
     * Re-fading at that seam would be an audible dip, not an anti-click.
     */
    fadeIn?: OfflineClipFadeIn;
    /** Absent when the sound continues past this playback. */
    fadeOut?: OfflineClipFadeOut;
    crossingFades?: OfflineCrossingFades;
    /**
     * The clip's gain-envelope curve over this playback, in destination
     * seconds (#2865). Absent when the clip carries no envelope the render
     * applies. A curve cannot share the fade param with the fades below — a
     * param timeline is one series, and two curves on one node multiply only
     * through two nodes — so this rides its own gain node, exactly as the
     * live scheduler chains one beside its fade gain.
     */
    envelope?: readonly OfflineClipEnvelopeAnchor[];
    /**
     * The anti-click floor. Applied whether or not the user asked for a fade,
     * and also the minimum a user's own fade is held to: a buffer started or
     * stopped on a non-zero sample steps the output.
     */
    microFadeSeconds: number;
};

function isPartialFadeSchedule(
    fadeIn: OfflineClipFadeIn | undefined,
    fadeOut: OfflineClipFadeOut | undefined
): boolean {
    return (
        fadeIn?.startGain !== undefined ||
        fadeIn?.endGain !== undefined ||
        fadeOut?.startGain !== undefined ||
        fadeOut?.endGain !== undefined
    );
}

type FadeScheduleInput = {
    fadeGain: GainNode;
    startSec: number;
    endSec: number;
    playDuration: number;
    clipGainValue: number;
    fadeIn?: OfflineClipFadeIn;
    fadeOut?: OfflineClipFadeOut;
    microFadeSeconds: number;
};

function resolveHeadPlateauGain(fadeOut: OfflineClipFadeOut | undefined, clipGainValue: number): number {
    if (fadeOut?.userStartSec === undefined) {
        return clipGainValue;
    }
    return (fadeOut.startGain ?? 1) * clipGainValue;
}

function resolveTailPlateauGain(fadeIn: OfflineClipFadeIn | undefined, clipGainValue: number): number {
    if (fadeIn?.userEndSec === undefined) {
        return clipGainValue;
    }
    return (fadeIn.endGain ?? 1) * clipGainValue;
}

function schedulePartialFadeIn(input: FadeScheduleInput): number {
    const { fadeGain, startSec, playDuration, clipGainValue, fadeIn, fadeOut, microFadeSeconds } = input;
    const startsInFadeOut =
        (fadeIn === undefined || fadeIn.userEndSec === undefined) &&
        fadeOut?.userStartSec !== undefined &&
        fadeOut.userStartSec <= startSec + FADE_BOUNDARY_TOLERANCE_SECONDS;
    if (startsInFadeOut) {
        return startSec;
    }
    const plateauGain = resolveHeadPlateauGain(fadeOut, clipGainValue);
    if (!fadeIn) {
        fadeGain.gain.setValueAtTime(plateauGain, startSec);
        return startSec;
    }
    if (fadeIn.userEndSec === undefined) {
        fadeGain.gain.setValueAtTime(0, startSec);
        fadeGain.gain.linearRampToValueAtTime(plateauGain, startSec + microFadeSeconds);
        return startSec;
    }
    const rawDuration = Math.max(0, fadeIn.userEndSec - startSec);
    const clampedDuration = Math.min(rawDuration, playDuration);
    const fadeInEnd = startSec + clampedDuration;
    const inStartGain = fadeIn.startGain ?? 0;
    const inEndGain = fadeIn.endGain ?? 1;
    if (rawDuration <= 0) {
        fadeGain.gain.setValueAtTime(inEndGain * clipGainValue, startSec);
        return fadeInEnd;
    }
    const effectiveEndGain = inStartGain + (clampedDuration / rawDuration) * (inEndGain - inStartGain);
    fadeGain.gain.setValueAtTime(inStartGain * clipGainValue, startSec);
    fadeGain.gain.linearRampToValueAtTime(effectiveEndGain * clipGainValue, fadeInEnd);
    return fadeInEnd;
}

function schedulePartialFadeOut(input: FadeScheduleInput, fadeInEnd: number): void {
    const { fadeGain, startSec, endSec, clipGainValue, fadeIn, fadeOut, microFadeSeconds } = input;
    if (!fadeOut) {
        return;
    }
    if (fadeOut.userStartSec === undefined) {
        if (fadeIn?.userEndSec !== undefined && fadeInEnd >= endSec - FADE_BOUNDARY_TOLERANCE_SECONDS) {
            return;
        }
        const plateauGain = resolveTailPlateauGain(fadeIn, clipGainValue);
        fadeGain.gain.setValueAtTime(plateauGain, Math.max(startSec, endSec - microFadeSeconds));
        fadeGain.gain.linearRampToValueAtTime(0, endSec);
        return;
    }
    const rawStart = fadeOut.userStartSec;
    const snapToStart =
        (fadeIn === undefined || fadeIn.userEndSec === undefined) &&
        rawStart <= startSec + FADE_BOUNDARY_TOLERANCE_SECONDS;
    let fadeOutStart = Math.max(fadeInEnd, Math.min(endSec, rawStart));
    if (snapToStart) {
        fadeOutStart = startSec;
    }
    const rawDuration = endSec - rawStart;
    const outStartGain = fadeOut.startGain ?? 1;
    const outEndGain = fadeOut.endGain ?? 0;
    const progress = rawDuration > 0 ? Math.max(0, Math.min(1, (fadeOutStart - rawStart) / rawDuration)) : 1;
    fadeGain.gain.setValueAtTime((outStartGain + progress * (outEndGain - outStartGain)) * clipGainValue, fadeOutStart);
    fadeGain.gain.linearRampToValueAtTime(outEndGain * clipGainValue, endSec);
}

function schedulePartialFades(input: FadeScheduleInput): void {
    const fadeInEnd = schedulePartialFadeIn(input);
    schedulePartialFadeOut(input, fadeInEnd);
}

function scheduleStandardFades(input: FadeScheduleInput): void {
    const { fadeGain, startSec, endSec, playDuration, clipGainValue, fadeIn, fadeOut, microFadeSeconds } = input;
    fadeGain.gain.setValueAtTime(clipGainValue, startSec);
    if (fadeIn) {
        let end = startSec + microFadeSeconds;
        if (fadeIn.userEndSec !== undefined) {
            end =
                startSec + clampClipFadeInDurationSeconds(fadeIn.userEndSec - startSec, playDuration, microFadeSeconds);
        }
        fadeGain.gain.setValueAtTime(0, startSec);
        fadeGain.gain.linearRampToValueAtTime(clipGainValue, end);
    }
    if (fadeOut) {
        let start = Math.max(startSec, endSec - microFadeSeconds);
        if (fadeOut.userStartSec !== undefined) {
            start = clampClipFadeOutStartSeconds(Math.min(fadeOut.userStartSec, start), startSec, playDuration);
        }
        fadeGain.gain.setValueAtTime(clipGainValue, start);
        fadeGain.gain.linearRampToValueAtTime(0, endSec);
    }
}

function setCrossingPoints(
    fadeGain: GainNode,
    clipGainValue: number,
    points: ReturnType<typeof windowLoopedClipFadeRamp>
): void {
    for (const point of points) {
        const gain = point.gain * clipGainValue;
        if (point.kind === 'set') {
            fadeGain.gain.setValueAtTime(gain, point.time);
        } else {
            fadeGain.gain.linearRampToValueAtTime(gain, point.time);
        }
    }
}

function scheduleCrossingContainedAttack(input: FadeScheduleInput, partial: boolean, plateau: number): number {
    const { fadeGain, startSec, playDuration, clipGainValue, fadeIn, microFadeSeconds } = input;
    if (fadeIn?.userEndSec !== undefined) {
        if (partial || isPartialFadeSchedule(input.fadeIn, input.fadeOut)) {
            return schedulePartialFadeIn({ ...input, fadeOut: undefined });
        }
        const attackEnd =
            startSec + clampClipFadeInDurationSeconds(fadeIn.userEndSec - startSec, playDuration, microFadeSeconds);
        fadeGain.gain.setValueAtTime(0, startSec);
        fadeGain.gain.linearRampToValueAtTime(clipGainValue, attackEnd);
        return attackEnd;
    }
    if (fadeIn) {
        fadeGain.gain.setValueAtTime(0, startSec);
        fadeGain.gain.linearRampToValueAtTime(plateau, startSec + microFadeSeconds);
    } else {
        fadeGain.gain.setValueAtTime(plateau, startSec);
    }
    return startSec;
}

function scheduleCrossingAttack(input: FadeScheduleInput, crossing: OfflineCrossingFades): number {
    const { fadeGain, startSec, endSec, clipGainValue } = input;
    const { fadeIn: crossingIn, fadeOut: crossingOut } = crossing;
    if (crossingIn) {
        setCrossingPoints(fadeGain, clipGainValue, windowLoopedClipFadeRamp(crossingIn, startSec, endSec));
        return Math.max(startSec, Math.min(endSec, crossingIn.endTime));
    }
    if (crossingOut && crossingOut.startTime <= startSec) {
        return startSec;
    }
    const fadeOutRef = crossingOut ?? input.fadeOut;
    const plateau = (fadeOutRef?.startGain ?? 1) * clipGainValue;
    return scheduleCrossingContainedAttack(input, crossing.partial, plateau);
}

function scheduleCrossingContainedRelease(
    input: FadeScheduleInput,
    crossing: OfflineCrossingFades,
    attackEnd: number
): void {
    const { fadeGain, startSec, endSec, playDuration, clipGainValue, fadeOut, microFadeSeconds } = input;
    if (!fadeOut) {
        return;
    }
    if (crossing.partial || isPartialFadeSchedule(input.fadeIn, input.fadeOut)) {
        const crossingIn = crossing.fadeIn;
        let partialInput = input;
        if (crossingIn) {
            partialInput = { ...input, fadeIn: { userEndSec: crossingIn.endTime, endGain: crossingIn.endGain } };
        }
        schedulePartialFadeOut(partialInput, attackEnd);
        return;
    }
    let releaseStart = Math.max(startSec, endSec - microFadeSeconds);
    if (fadeOut.userStartSec !== undefined) {
        releaseStart = clampClipFadeOutStartSeconds(
            Math.min(fadeOut.userStartSec, releaseStart),
            startSec,
            playDuration
        );
    }
    fadeGain.gain.setValueAtTime(clipGainValue, releaseStart);
    fadeGain.gain.linearRampToValueAtTime(0, endSec);
}

function scheduleCrossingRelease(input: FadeScheduleInput, crossing: OfflineCrossingFades, attackEnd: number): void {
    const { fadeGain, startSec, endSec, clipGainValue } = input;
    const crossingOut = crossing.fadeOut;
    if (!crossingOut) {
        scheduleCrossingContainedRelease(input, crossing, attackEnd);
        return;
    }
    let releaseEnd = endSec;
    if (
        crossing.isLastSegment &&
        endSec < crossingOut.endTime &&
        crossingOut.endTime - endSec <= FADE_BOUNDARY_TOLERANCE_SECONDS
    ) {
        releaseEnd = crossingOut.endTime;
    }
    const points = windowLoopedClipFadeRamp(crossingOut, startSec, releaseEnd);
    setCrossingPoints(fadeGain, clipGainValue, crossingOut.startTime <= startSec ? points : points.slice(1));
}

function scheduleCrossingFades(input: FadeScheduleInput, crossing: OfflineCrossingFades): void {
    const attackEnd = scheduleCrossingAttack(input, crossing);
    scheduleCrossingRelease(input, crossing, attackEnd);
}

export function scheduleOfflineClipSource(input: ScheduleOfflineClipSourceInput): AudioBufferSourceNode {
    const {
        context,
        destinationNode,
        buffer,
        startSec,
        bufferOffsetSec,
        playDuration,
        cutAfterSec,
        playbackRate,
        clipGainValue,
        fadeIn,
        fadeOut,
        envelope,
        microFadeSeconds,
    } = input;

    const source = context.createBufferSource();
    source.buffer = buffer;
    if (playbackRate !== 1) {
        source.playbackRate.value = playbackRate;
    }
    const sum = offlineDeterministicSum(context);

    const endSec = startSec + playDuration;

    // Source → envelope → fade → destination, the same chain the live
    // scheduler builds (and in the same node order — fade first, envelope
    // second): the envelope shapes the material, the fades own the edges, and
    // the clip's own level stays the plateau the fades target.
    const fadeGain = context.createGain();
    const envelopeGain = context.createGain();
    source.connect(envelopeGain);
    envelopeGain.connect(fadeGain);
    if (cutAfterSec === undefined) {
        sum.connect(fadeGain, destinationNode);
    } else {
        const cutGain = context.createGain();
        const cutSec = startSec + cutAfterSec;
        cutGain.gain.setValueAtTime(1, Math.max(startSec, cutSec - microFadeSeconds));
        cutGain.gain.linearRampToValueAtTime(0, cutSec);
        fadeGain.connect(cutGain);
        sum.connect(cutGain, destinationNode);
    }

    if (envelope && envelope.length > 0) {
        // Folded to where this playback's sound begins — the same hold the
        // live scheduler makes at its own audible start — so an iteration
        // entered part-way by a region trim or a pre-roll enters the curve at
        // the level it holds there instead of stepping to a breakpoint.
        const anchors = foldGainCurveAnchorsToAudibleStart(
            envelope.map((anchor): GainCurveAnchor => ({ time: anchor.timeSec, gain: anchor.gain })),
            startSec
        );
        applyGainCurveAnchorsToParam(envelopeGain.gain, anchors);
    }

    const fadeScheduleInput = {
        fadeGain,
        startSec,
        endSec,
        playDuration,
        clipGainValue,
        fadeIn,
        fadeOut,
        microFadeSeconds,
    };
    if (input.crossingFades) {
        scheduleCrossingFades(fadeScheduleInput, input.crossingFades);
    } else if (isPartialFadeSchedule(fadeIn, fadeOut)) {
        schedulePartialFades(fadeScheduleInput);
    } else {
        scheduleStandardFades(fadeScheduleInput);
    }

    // `start`'s third argument is measured in the *source buffer's* own time:
    // the node stops once it has consumed that many source seconds, which takes
    // `duration / playbackRate` seconds on the destination timeline. Everything
    // above — `endSec`, both fade spans — is destination seconds, so the one
    // number that leaves that frame is scaled into source seconds here, exactly
    // as the live scheduler does. The caller clamps `playDuration` to
    // `(buffer.duration - bufferOffsetSec) / playbackRate`, so the scaled value
    // never reaches past the end of the material.
    source.start(startSec, bufferOffsetSec, (cutAfterSec ?? playDuration) * playbackRate);
    return source;
}
