import { getAudioContext, getCompensationDelay, getCurrentTime } from '#/modules/AudioEngine/useCases';

import { BEAT_EPSILON, beatToSamples, samplesToBeat } from '../../models/TempoMap';
import { type TransportState } from '../../models/TransportState';
import { type TempoChange } from '../../stores/tempoMapStore';

export type PlaceSamplesOnClockInput = {
    startSamples: number;
    accumulatedSamples: number;
    sampleRate: number;
    compensation: number;
    /**
     * The audio-clock time `accumulatedSamples` stands for. The context's clock when absent; a note that is
     * moved on by later windows passes the time it started at, so its changes stay on the clock its release
     * was placed on instead of sliding with the playhead.
     */
    currentTime?: number;
};

export type MidiWindowClock = {
    placeSamplesOnClock(input: PlaceSamplesOnClockInput): { time: number; sampleFrame: number };
    sampleFrameAtBeatOnTrack(trackId: string, currentTime?: number): (beat: number) => number;
    beatAtFrameOnTrack(trackId: string, currentTime: number): (frame: number) => number;
    clockFloorFrame(clockFloorBeat: number): number;
    sampleRate(): number;
    accumulatedSamples(sampleRate: number): number;
};

export type MidiWindowClockInput = {
    changes: readonly TempoChange[];
    transport: TransportState;
    accumulatedPosition: number;
    eventSchedulingAnchor: number | undefined;
};

type MidiWindowClockState = MidiWindowClockInput;

/**
 * The audio-clock time and sample frame an event `startSamples` into the
 * timeline is posted at. Notes and stored controllers both place themselves
 * through this, so a controller and a note on one beat get the same frame.
 */
function placeSamplesOnClock({
    startSamples,
    accumulatedSamples,
    sampleRate,
    compensation,
    currentTime = getCurrentTime(),
}: PlaceSamplesOnClockInput): { time: number; sampleFrame: number } {
    const time = currentTime + (startSamples - accumulatedSamples) / sampleRate + compensation;
    return { time, sampleFrame: Math.round(time * sampleRate) };
}

function readSampleRate(): number {
    return getAudioContext().sampleRate;
}

function accumulatedSamplesAt(state: MidiWindowClockState, sampleRate: number): number {
    return beatToSamples(state.changes, state.accumulatedPosition, state.transport.tempo, sampleRate);
}

/**
 * The sample frame a beat is posted at on one track's clock, for the window's
 * own moves and for a relocation's restore alike. A caller that keeps the clock
 * past this window freezes the time it stands for (`currentTime`), as a started
 * note does.
 */
function sampleFrameAtBeatOnTrack(
    state: MidiWindowClockState,
    trackId: string,
    currentTime: number | undefined
): (beat: number) => number {
    return (beat) => {
        const sampleRate = readSampleRate();
        return placeSamplesOnClock({
            startSamples: beatToSamples(state.changes, beat, state.transport.tempo, sampleRate),
            accumulatedSamples: accumulatedSamplesAt(state, sampleRate),
            sampleRate,
            compensation: getCompensationDelay(trackId),
            currentTime,
        }).sampleFrame;
    };
}

/** The beat `sampleFrameAtBeatOnTrack` places on a frame: where a released note ends in this window's beats. */
function beatAtFrameOnTrack(
    state: MidiWindowClockState,
    trackId: string,
    currentTime: number
): (frame: number) => number {
    return (frame) => {
        const sampleRate = readSampleRate();
        const accumulatedSamples = accumulatedSamplesAt(state, sampleRate);
        const compensation = getCompensationDelay(trackId);
        return samplesToBeat(
            state.changes,
            accumulatedSamples + frame - (currentTime + compensation) * sampleRate,
            state.transport.tempo,
            sampleRate
        );
    };
}

/** The frame the window's clock floor beat lands on, without track compensation. */
function clockFloorFrameFor(state: MidiWindowClockState, clockFloorBeat: number): number {
    const sampleRate = readSampleRate();
    const accumulatedSamples = accumulatedSamplesAt(state, sampleRate);
    return placeSamplesOnClock({
        startSamples: beatToSamples(state.changes, clockFloorBeat - BEAT_EPSILON, state.transport.tempo, sampleRate),
        accumulatedSamples,
        sampleRate,
        compensation: 0,
        currentTime: state.eventSchedulingAnchor,
    }).sampleFrame;
}

/**
 * One schedule window's compensated beat/frame mapping, shared by its notes,
 * stored controllers and relocation restore. It owns no scheduling state; each
 * operation reads the audio context's sample rate and a track's compensation
 * when it runs, so a caller can keep the clock past the window by freezing the
 * time it stands for.
 */
export function createMidiWindowClock({
    changes,
    transport,
    accumulatedPosition,
    eventSchedulingAnchor,
}: MidiWindowClockInput): MidiWindowClock {
    const state: MidiWindowClockState = { changes, transport, accumulatedPosition, eventSchedulingAnchor };
    return {
        placeSamplesOnClock(input) {
            return placeSamplesOnClock(input);
        },
        sampleFrameAtBeatOnTrack(trackId, currentTime = eventSchedulingAnchor) {
            return sampleFrameAtBeatOnTrack(state, trackId, currentTime);
        },
        beatAtFrameOnTrack(trackId, currentTime) {
            return beatAtFrameOnTrack(state, trackId, currentTime);
        },
        clockFloorFrame(clockFloorBeat) {
            return clockFloorFrameFor(state, clockFloorBeat);
        },
        sampleRate() {
            return readSampleRate();
        },
        accumulatedSamples(sampleRate) {
            return accumulatedSamplesAt(state, sampleRate);
        },
    };
}
