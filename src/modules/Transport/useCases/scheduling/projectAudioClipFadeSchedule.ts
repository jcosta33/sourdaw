import { FADE_BOUNDARY_TOLERANCE_SECONDS } from '#/utils/clipFadeEnvelope';
import {
    MICRO_FADE_SECONDS,
    clampClipFadeInDurationSeconds,
    clampClipFadeOutStartSeconds,
} from '#/utils/clipFadeScheduleClamp';
import { type LoopedClipFadeRamp } from '#/utils/projectLoopedClipFadeEnvelope';
import { windowLoopedClipFadeRamp } from '#/utils/windowLoopedClipFadeRamp';

type Segment = {
    soundStartTime: number;
    playDuration: number;
    audibleStartTime: number;
    preRollSeconds: number;
};
type FadeEvent = { kind: 'set' | 'linear'; gain: number; time: number };
type FadeInput = {
    first: Segment;
    last: Segment;
    now: number;
    clipGain: number;
    fadeInEndTime: number | null;
    fadeIn?: { startGain?: number; endGain?: number };
    fadeOut: { endTime: number; duration: number; startGain?: number; endGain?: number } | null;
    microFadeIn: boolean;
    microFadeOut: boolean;
    crossingFades?: { fadeIn?: LoopedClipFadeRamp; fadeOut?: LoopedClipFadeRamp };
    isLastIteration?: boolean;
    crossingHasPartialFade?: boolean;
};

function hasPartialFade(input: FadeInput): boolean {
    return (
        input.fadeIn?.startGain !== undefined ||
        input.fadeIn?.endGain !== undefined ||
        input.fadeOut?.startGain !== undefined ||
        input.fadeOut?.endGain !== undefined
    );
}

function resolvePartialFadeInEnd(input: FadeInput): number {
    if (input.crossingFades?.fadeIn) {
        const soundEnd = input.last.soundStartTime + input.last.playDuration;
        return Math.max(input.first.soundStartTime, Math.min(soundEnd, input.crossingFades.fadeIn.endTime));
    }
    if (input.fadeInEndTime === null) {
        return input.first.soundStartTime;
    }
    const duration = Math.min(input.first.playDuration, Math.max(0, input.fadeInEndTime - input.first.soundStartTime));
    return input.first.soundStartTime + duration;
}

function resolvePartialHeadPlateauGain(input: FadeInput): number {
    return (input.fadeOut?.startGain ?? 1) * input.clipGain;
}

function resolvePartialTailPlateauGain(input: FadeInput): number {
    if (input.crossingFades?.fadeIn) {
        return input.crossingFades.fadeIn.endGain * input.clipGain;
    }
    if (input.fadeInEndTime === null) {
        return input.clipGain;
    }
    return (input.fadeIn?.endGain ?? 1) * input.clipGain;
}

function partialFadeInAttackEvents(input: FadeInput, effectiveStart: number, fadeInEndTime: number): FadeEvent[] {
    const { first, clipGain } = input;
    const rawDuration = Math.max(0, fadeInEndTime - first.soundStartTime);
    const clampedDuration = Math.min(first.playDuration, rawDuration);
    const end = first.soundStartTime + clampedDuration;
    const startGain = input.fadeIn?.startGain ?? 0;
    const endGain = input.fadeIn?.endGain ?? 1;
    let effectiveEndGain = endGain;
    if (rawDuration > 0) {
        effectiveEndGain = startGain + (clampedDuration / rawDuration) * (endGain - startGain);
    }
    if (effectiveStart < end && rawDuration > 0) {
        const startProgress = Math.max(0, effectiveStart - first.soundStartTime) / rawDuration;
        return [
            {
                kind: 'set',
                gain: (startGain + startProgress * (endGain - startGain)) * clipGain,
                time: effectiveStart,
            },
            { kind: 'linear', gain: effectiveEndGain * clipGain, time: end },
        ];
    }
    if (first.preRollSeconds === 0) {
        return [{ kind: 'set', gain: effectiveEndGain * clipGain, time: effectiveStart }];
    }
    return [
        { kind: 'set', gain: 0, time: effectiveStart },
        { kind: 'linear', gain: effectiveEndGain * clipGain, time: effectiveStart + MICRO_FADE_SECONDS },
    ];
}

function partialAttackEvents(input: FadeInput, effectiveStart: number): FadeEvent[] {
    const { fadeInEndTime, fadeOut } = input;
    if (fadeInEndTime !== null) {
        return partialFadeInAttackEvents(input, effectiveStart, fadeInEndTime);
    }
    const plateauGain = resolvePartialHeadPlateauGain(input);
    if (fadeOut && fadeOut.endTime - fadeOut.duration <= effectiveStart + FADE_BOUNDARY_TOLERANCE_SECONDS) {
        return [];
    }
    if (!input.microFadeIn) {
        return [{ kind: 'set', gain: plateauGain, time: effectiveStart }];
    }
    return [
        { kind: 'set', gain: 0, time: effectiveStart },
        { kind: 'linear', gain: plateauGain, time: effectiveStart + MICRO_FADE_SECONDS },
    ];
}

function partialReleaseEvents(input: FadeInput, effectiveStart: number): FadeEvent[] {
    const { last, clipGain, fadeOut } = input;
    if (fadeOut) {
        const rawStart = fadeOut.endTime - fadeOut.duration;
        const minStart = resolvePartialFadeInEnd(input);
        const start = Math.max(minStart, Math.min(fadeOut.endTime, rawStart));
        const eventTime = Math.max(start, effectiveStart);
        const startGain = fadeOut.startGain ?? 1;
        const endGain = fadeOut.endGain ?? 0;
        const progress = fadeOut.duration > 0 ? Math.max(0, Math.min(1, (eventTime - rawStart) / fadeOut.duration)) : 1;
        return [
            { kind: 'set', gain: (startGain + progress * (endGain - startGain)) * clipGain, time: eventTime },
            { kind: 'linear', gain: endGain * clipGain, time: fadeOut.endTime },
        ];
    }
    if (
        !input.microFadeOut ||
        ((input.fadeInEndTime !== null || input.crossingFades?.fadeIn !== undefined) &&
            resolvePartialFadeInEnd(input) >= last.soundStartTime + last.playDuration - FADE_BOUNDARY_TOLERANCE_SECONDS)
    ) {
        return [];
    }
    const end = last.soundStartTime + last.playDuration;
    const plateauGain = resolvePartialTailPlateauGain(input);
    return [
        { kind: 'set', gain: plateauGain, time: Math.max(effectiveStart, end - MICRO_FADE_SECONDS) },
        { kind: 'linear', gain: 0, time: end },
    ];
}

function attackEvents(input: FadeInput, effectiveStart: number): FadeEvent[] {
    const { first, clipGain, fadeInEndTime } = input;
    if (fadeInEndTime !== null) {
        const duration = clampClipFadeInDurationSeconds(fadeInEndTime - first.soundStartTime, first.playDuration);
        const end = first.soundStartTime + duration;
        if (effectiveStart < end) {
            const progress = Math.max(0, effectiveStart - first.soundStartTime) / duration;
            return [
                { kind: 'set', gain: progress * clipGain, time: effectiveStart },
                { kind: 'linear', gain: clipGain, time: end },
            ];
        }
        if (first.preRollSeconds === 0) {
            return [{ kind: 'set', gain: clipGain, time: effectiveStart }];
        }
    } else if (!input.microFadeIn) {
        return [{ kind: 'set', gain: clipGain, time: effectiveStart }];
    }
    return [
        { kind: 'set', gain: 0, time: effectiveStart },
        { kind: 'linear', gain: clipGain, time: effectiveStart + MICRO_FADE_SECONDS },
    ];
}

function releaseEvents(input: FadeInput, effectiveStart: number): FadeEvent[] {
    const { last, clipGain, fadeOut } = input;
    if (fadeOut) {
        const start = clampClipFadeOutStartSeconds(
            fadeOut.endTime - fadeOut.duration,
            last.soundStartTime,
            last.playDuration
        );
        return [
            { kind: 'set', gain: clipGain, time: Math.max(start, effectiveStart) },
            { kind: 'linear', gain: 0, time: fadeOut.endTime },
        ];
    }
    if (!input.microFadeOut) {
        return [];
    }
    const end = last.soundStartTime + last.playDuration;
    return [
        { kind: 'set', gain: clipGain, time: Math.max(effectiveStart, end - MICRO_FADE_SECONDS) },
        { kind: 'linear', gain: 0, time: end },
    ];
}

function crossingReleaseEvents(
    input: FadeInput,
    crossingOut: LoopedClipFadeRamp,
    effectiveStart: number,
    soundEnd: number
): FadeEvent[] {
    let releaseEnd = soundEnd;
    if (
        input.isLastIteration &&
        soundEnd < crossingOut.endTime &&
        crossingOut.endTime - soundEnd <= FADE_BOUNDARY_TOLERANCE_SECONDS
    ) {
        releaseEnd = crossingOut.endTime;
    }
    const points = windowLoopedClipFadeRamp(crossingOut, effectiveStart, releaseEnd).map((point) => ({
        ...point,
        gain: point.gain * input.clipGain,
    }));
    if (crossingOut.startTime <= effectiveStart) {
        return points;
    }
    return points.slice(1);
}

function applyCrossingFadeOverrides(
    input: FadeInput,
    effectiveStart: number,
    initialAttack: FadeEvent[],
    initialRelease: FadeEvent[]
): FadeEvent[] {
    const crossingIn = input.crossingFades?.fadeIn;
    const crossingOut = input.crossingFades?.fadeOut;
    if (!crossingIn && !crossingOut) {
        return [...initialAttack, ...initialRelease];
    }
    let attack = initialAttack;
    let release = initialRelease;
    const soundEnd = input.last.soundStartTime + input.last.playDuration;
    if (crossingIn) {
        attack = windowLoopedClipFadeRamp(crossingIn, effectiveStart, soundEnd).map((point) => ({
            ...point,
            gain: point.gain * input.clipGain,
        }));
    } else if (crossingOut && input.fadeInEndTime === null) {
        attack = attack.map((event) => ({ ...event, gain: event.gain * crossingOut.startGain }));
    }
    if (crossingOut) {
        if (crossingOut.startTime <= effectiveStart) {
            attack = [];
        }
        release = crossingReleaseEvents(input, crossingOut, effectiveStart, soundEnd);
    }
    return [...attack, ...release];
}

/** One ordered fade law supplies both its pre-event seed and its later automation. */
export function projectAudioClipFadeSchedule(input: FadeInput) {
    const effectiveStart = Math.max(input.first.audibleStartTime, input.now);
    const crossingIn = input.crossingFades?.fadeIn;
    const crossingOut = input.crossingFades?.fadeOut;
    const isPartial =
        hasPartialFade(input) ||
        (input.crossingHasPartialFade === true && (crossingIn !== undefined || crossingOut !== undefined));
    const legacyInput = crossingOut ? { ...input, fadeOut: null } : input;
    let attack: FadeEvent[];
    let release: FadeEvent[];
    if (isPartial) {
        attack = partialAttackEvents(legacyInput, effectiveStart);
        release = partialReleaseEvents(input, effectiveStart);
    } else {
        attack = attackEvents(legacyInput, effectiveStart);
        release = releaseEvents(input, effectiveStart);
    }
    const events = applyCrossingFadeOverrides(input, effectiveStart, attack, release);
    let initialGain = events[0]!.gain;
    // A later plateau at the same instant replaces the attack, including on
    // legal sub-microfade durations. Seeding only the first call would mute it.
    for (const event of events) {
        if (event.time <= effectiveStart) {
            initialGain = event.gain;
        }
    }
    return { initialGain, events };
}
