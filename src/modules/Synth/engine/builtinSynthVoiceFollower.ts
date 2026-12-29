/**
 * Drives the AudioParams of one built-in synth voice that depend on automated
 * parameters, by writing their whole value at increasing points in time.
 */

import {
    type BuiltinSynthAdvance,
    type BuiltinSynthAutomationSlice,
    type BuiltinSynthParams,
} from '../models/BuiltinSynthTypes';

import {
    type BuiltinSynthRead,
    createBuiltinSynthVoiceStages,
    SAME_POINT_SECONDS,
} from './createBuiltinSynthVoiceStages';
import { createBuiltinSynthVoiceValues } from './createBuiltinSynthVoiceValues';
import { createBuiltinSynthVoiceWriter } from './createBuiltinSynthVoiceWriter';
import { type BuiltinSynthVoiceTarget } from './isBuiltinSynthTargetFollowed';

const GRID_STEP_SECONDS = 0.005;

type CreateBuiltinSynthVoiceFollowerInput = {
    targets: ReadonlyMap<BuiltinSynthVoiceTarget, AudioParam>;
    followedParams: ReadonlySet<string>;
    params: BuiltinSynthParams;
    startTime: number;
    duration: number;
    velocity: number;
    clipGain: number;
    frequency: number;
    pressure: number | undefined;
    onReleaseLatched: (releaseEnd: number) => void;
    /** The context's clock. */
    now: () => number;
};

type BuiltinSynthVoiceFollower = {
    advance: BuiltinSynthAdvance;
    end: () => void;
    retireAutomation: (audioTime: number) => boolean;
};

/** The voice's stage positions, the values built on them, and the writer of those values. */
function createFollowerParts({
    targets,
    params,
    startTime,
    duration,
    velocity,
    clipGain,
    frequency,
    pressure,
    onReleaseLatched,
    now,
}: CreateBuiltinSynthVoiceFollowerInput) {
    const stages = createBuiltinSynthVoiceStages({
        targets,
        startTime,
        duration,
        velocity,
        vibratoDelay: params.vibratoDelay,
        onReleaseLatched,
    });
    const { targetValue, heldEnvelopeCorners } = createBuiltinSynthVoiceValues({
        stages,
        params,
        startTime,
        velocity,
        clipGain,
        frequency,
        pressure,
    });
    const writer = createBuiltinSynthVoiceWriter({ targets, stages, heldEnvelopeCorners, now });
    return { stages, targetValue, writer };
}

export function createBuiltinSynthVoiceFollower(
    input: CreateBuiltinSynthVoiceFollowerInput
): BuiltinSynthVoiceFollower {
    const { followedParams, params, startTime } = input;
    const { stages, targetValue, writer } = createFollowerParts(input);
    let previousPoint: number | null = null;
    let gridIndex = 1;
    let ended = false;
    let retired = false;

    function nextPoint(): number {
        if (previousPoint === null) {
            return startTime;
        }
        const after = previousPoint + SAME_POINT_SECONDS;
        const gridPoint = startTime + gridIndex * GRID_STEP_SECONDS;
        const edge = Math.min(...stages.edges().filter((candidate) => candidate > after));
        return edge <= gridPoint + SAME_POINT_SECONDS ? edge : gridPoint;
    }

    /** Ends the voice if the audio is already playing the provisional ending, else removes that ending. */
    function takeBackProvisionalEnding(): void {
        if (ended) {
            return;
        }
        const playingRelease = writer.takeBackProvisionalEnding();
        if (playingRelease === null) {
            return;
        }
        if (stages.release() === null) {
            stages.latchRelease(playingRelease);
        }
        ended = true;
    }

    function advance({ valueAt, untilTime }: BuiltinSynthAutomationSlice): boolean {
        const read: BuiltinSynthRead = (param, time) =>
            followedParams.has(param) ? valueAt(param, time) : params[param];
        takeBackProvisionalEnding();
        while (!ended) {
            const time = nextPoint();
            const release = stages.release();
            if (release !== null && time > stages.releaseStart + release + SAME_POINT_SECONDS) {
                return true;
            }
            if (time >= untilTime) {
                writer.writeProvisionalEnding(previousPoint, read);
                return false;
            }
            stages.latchStages(time, read);
            writer.write(time, previousPoint, (target) => targetValue(target, time, read));
            previousPoint = time;
            while (startTime + gridIndex * GRID_STEP_SECONDS <= time + SAME_POINT_SECONDS) {
                gridIndex++;
            }
        }
        return true;
    }

    return {
        advance,
        retireAutomation: (audioTime) => {
            if (retired) {
                return false;
            }
            retired = true;
            ended = true;
            return writer.retireAutomation(audioTime);
        },
        end: () => {
            ended = true;
            retired = true;
        },
    };
}
