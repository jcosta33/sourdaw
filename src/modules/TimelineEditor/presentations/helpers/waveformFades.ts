import { type Clip } from '#/modules/Arrangement/stores';
import { projectAudioClipFadeSchedule } from '#/modules/Transport/useCases';
import { projectAudioPlaybackPassSegments } from '#/utils/audioSourceTime';

export type HeardPasses = {
    clip: Clip;
    loopLengthBeats: number;
    iterationCount: number;
    rate: number;
    tempoAtClipStart: number;
    durationSeconds: number;
    secondsAtBeat: (beat: number) => number;
};

type FadeSchedule = ReturnType<typeof projectAudioClipFadeSchedule>;

type SoundSpan = {
    soundStartTime: number;
    playDuration: number;
    audibleStartTime: number;
    preRollSeconds: number;
};

// The stretches of one pass that sound, on the clock the playback engine schedules them on.
function soundSpansOf(passes: HeardPasses, iteration: number): SoundSpan[] {
    const { clip, loopLengthBeats, rate, secondsAtBeat } = passes;
    const iterationStartBeat = clip.startBeat + iteration * loopLengthBeats;
    const segments = projectAudioPlaybackPassSegments({
        clip,
        loopLengthBeats,
        iterationStartBeat,
        iterationEndBeat: Math.min(clip.endBeat, iterationStartBeat + loopLengthBeats),
        stretchRatio: rate,
        tempoAtClipStart: passes.tempoAtClipStart,
        secondsAtBeat,
        isFirstIteration: iteration === 0,
        fadeInBeats: clip.fadeInBeats,
    });

    return segments.flatMap((segment) => {
        const startTime = secondsAtBeat(iterationStartBeat + segment.startOffsetBeats);
        const endTime = secondsAtBeat(iterationStartBeat + segment.endOffsetBeats);
        const preRollSeconds = Math.max(0, -segment.sourceStartSeconds) / rate;
        const soundStartTime = startTime + preRollSeconds;
        const playDuration = Math.min(
            endTime - startTime - preRollSeconds,
            (passes.durationSeconds - Math.max(0, segment.sourceStartSeconds)) / rate
        );
        if (playDuration <= 0) {
            return [];
        }
        return [{ soundStartTime, playDuration, audibleStartTime: soundStartTime, preRollSeconds }];
    });
}

function fadeScheduleOf(passes: HeardPasses, iteration: number): FadeSchedule | null {
    const spans = soundSpansOf(passes, iteration);
    const first = spans[0];
    const last = spans.at(-1);
    if (!first || !last) {
        return null;
    }
    const { clip, secondsAtBeat } = passes;

    let fadeInEndTime: number | null = null;
    let fadeIn: { startGain?: number; endGain?: number } | undefined;
    if (iteration === 0 && clip.fadeInBeats > 0) {
        fadeInEndTime = secondsAtBeat(clip.startBeat + clip.fadeInBeats);
        fadeIn = { startGain: clip.fadeInStartGain, endGain: clip.fadeInEndGain };
    }

    let fadeOut: { endTime: number; duration: number; startGain?: number; endGain?: number } | null = null;
    if (iteration === passes.iterationCount - 1 && clip.fadeOutBeats > 0) {
        const endTime = secondsAtBeat(clip.endBeat);
        fadeOut = {
            endTime,
            duration: endTime - secondsAtBeat(clip.endBeat - clip.fadeOutBeats),
            startGain: clip.fadeOutStartGain,
            endGain: clip.fadeOutEndGain,
        };
    }

    return projectAudioClipFadeSchedule({
        first,
        last,
        now: first.soundStartTime,
        clipGain: clip.gain,
        fadeInEndTime,
        fadeIn,
        fadeOut,
        microFadeIn: false,
        microFadeOut: false,
    });
}

// Reads the gain the schedule's automation holds at one instant.
function scheduledGainAt(schedule: FadeSchedule, time: number): number {
    let gain = schedule.initialGain;
    let previousTime = -Infinity;
    for (const event of schedule.events) {
        if (event.time <= time) {
            gain = event.gain;
            previousTime = event.time;
            continue;
        }
        if (event.kind === 'linear' && Number.isFinite(previousTime)) {
            return gain + ((event.gain - gain) * (time - previousTime)) / (event.time - previousTime);
        }
        return gain;
    }
    return gain;
}

/** The clip gain and fades a listener hears at a beat inside the clip. */
export function createHeardFadeGain(passes: HeardPasses): (beat: number) => number {
    const { clip, loopLengthBeats, iterationCount } = passes;
    const schedules = new Map<number, FadeSchedule | null>();

    return (beat) => {
        const passed = Math.floor((beat - clip.startBeat) / loopLengthBeats);
        const iteration = Math.max(0, Math.min(iterationCount - 1, passed));
        let schedule = schedules.get(iteration);
        if (schedule === undefined) {
            schedule = fadeScheduleOf(passes, iteration);
            schedules.set(iteration, schedule);
        }
        if (!schedule) {
            return clip.gain;
        }
        return scheduledGainAt(schedule, passes.secondsAtBeat(beat));
    };
}
