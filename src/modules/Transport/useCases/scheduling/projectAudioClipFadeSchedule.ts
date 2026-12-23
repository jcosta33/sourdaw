import { FADE_BOUNDARY_TOLERANCE_SECONDS } from '#/utils/clipFadeEnvelope';
import {
    MICRO_FADE_SECONDS,
    clampClipFadeInDurationSeconds,
    clampClipFadeOutStartSeconds,
} from '#/utils/clipFadeScheduleClamp';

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
    if (input.fadeInEndTime === null) {
        return input.clipGain;
    }
    return (input.fadeIn?.endGain ?? 1) * input.clipGain;
}

function partialAttackEvents(input: FadeInput, effectiveStart: number): FadeEvent[] {
    const { first, clipGain, fadeInEndTime, fadeOut } = input;
    const plateauGain = resolvePartialHeadPlateauGain(input);
    if (fadeInEndTime !== null) {
        const end = resolvePartialFadeInEnd(input);
        const duration = end - first.soundStartTime;
        const startGain = input.fadeIn?.startGain ?? 0;
        const endGain = input.fadeIn?.endGain ?? 1;
        if (effectiveStart < end && duration > 0) {
            const progress = Math.max(0, effectiveStart - first.soundStartTime) / duration;
            return [
                { kind: 'set', gain: (startGain + progress * (endGain - startGain)) * clipGain, time: effectiveStart },
                { kind: 'linear', gain: endGain * clipGain, time: end },
            ];
        }
        if (first.preRollSeconds === 0) {
            return [{ kind: 'set', gain: endGain * clipGain, time: effectiveStart }];
        }
    } else if (fadeOut && fadeOut.endTime - fadeOut.duration <= effectiveStart + FADE_BOUNDARY_TOLERANCE_SECONDS) {
        return [];
    } else if (!input.microFadeIn) {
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
        (input.fadeInEndTime !== null &&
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

/** One ordered fade law supplies both its pre-event seed and its later automation. */
export function projectAudioClipFadeSchedule(input: FadeInput) {
    const effectiveStart = Math.max(input.first.audibleStartTime, input.now);
    const isPartial = hasPartialFade(input);
    let events: FadeEvent[];
    if (isPartial) {
        events = [...partialAttackEvents(input, effectiveStart), ...partialReleaseEvents(input, effectiveStart)];
    } else {
        events = [...attackEvents(input, effectiveStart), ...releaseEvents(input, effectiveStart)];
    }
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
