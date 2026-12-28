import { type trackStore } from '#/modules/Arrangement/stores';
import {
    type builtinSynthVoice,
    getAudioContext,
    getCurrentTime,
    isBuiltinSynthDevice,
} from '#/modules/AudioEngine/useCases';
import { type automationStore } from '#/modules/Automation/stores';
import { type BuiltinSynthAutomation } from '#/utils/builtinSynthAutomation';

import { createLaneIdLookup } from './createLaneIdLookup';
import { createLateSynthLanes } from './createLateSynthLanes';
import { createSynthVoiceReader } from './createSynthVoiceReader';
import { createWindowProjections } from './createWindowProjections';
import { heldSynthVoicesByTrack, monitoredSynthVoices, type HeldSynthVoice } from './heldSynthVoiceState';

type SchedulerTrack = NonNullable<(typeof trackStore)['value']>['tracks'][number];
type SchedulerLane = NonNullable<(typeof automationStore)['value']>['lanes'][number];
type BuiltinSynthVoicePort = ReturnType<typeof builtinSynthVoice.read>;
type AutomatedNoteInput = Parameters<BuiltinSynthVoicePort['scheduleAutomatedNote']>[0];
type ValueAt = Parameters<HeldSynthVoice['advance']>[0]['valueAt'];
type SynthVoiceReaderOptions = Omit<
    Parameters<typeof createSynthVoiceReader>[0],
    'beatAtFrame' | 'windowOpeningTime'
> & { trackId: string };

/** Past a note's start by less than one grid step: enough for the voice to write its first point. */
export const FIRST_POINT_REACH_SECONDS = 1e-6;

type CreateSynthAutomationWindowInput = {
    voice: BuiltinSynthVoicePort;
    tracks: readonly SchedulerTrack[];
    lanes: readonly SchedulerLane[];
    fromBeat: number;
    toBeat: number;
    /** The time the window's position stands for; the context's clock when absent. */
    eventSchedulingAnchor: number | undefined;
    sampleFrameAtBeatOnTrack: (trackId: string, currentTime: number) => (beat: number) => number;
    beatAtFrameOnTrack: (trackId: string, currentTime: number) => (frame: number) => number;
};

type SynthNoteInput = Omit<AutomatedNoteInput, 'followedParams'> & {
    track: SchedulerTrack;
    startBeat: number;
    endBeat: number;
};

function createWindowVoiceReader({
    fromBeat,
    beatAtFrameOnTrack,
    sampleFrameAtBeatOnTrack,
    clockTime,
}: {
    fromBeat: number;
    beatAtFrameOnTrack: CreateSynthAutomationWindowInput['beatAtFrameOnTrack'];
    sampleFrameAtBeatOnTrack: CreateSynthAutomationWindowInput['sampleFrameAtBeatOnTrack'];
    clockTime: () => number;
}) {
    return (options: SynthVoiceReaderOptions, floorAtWindow = true): ValueAt =>
        createSynthVoiceReader({
            ...options,
            beatAtFrame: () => {
                const inverse = beatAtFrameOnTrack(options.trackId, clockTime());
                return (frame) => {
                    const beat = inverse(frame);
                    return floorAtWindow ? Math.max(fromBeat, beat) : beat;
                };
            },
            windowOpeningTime: () =>
                sampleFrameAtBeatOnTrack(options.trackId, clockTime())(fromBeat) / getAudioContext().sampleRate,
        });
}

/** Advances every held voice through `advanceHeldVoice` and keeps those with points left to write. */
function keepUnfinishedHeldVoices(
    tracks: readonly SchedulerTrack[],
    advanceHeldVoice: (trackId: string, track: SchedulerTrack | undefined, held: HeldSynthVoice) => boolean
): void {
    for (const [trackId, voices] of heldSynthVoicesByTrack) {
        const track = tracks.find((candidate) => candidate.id === trackId);
        const unfinished = voices.filter((held) => !advanceHeldVoice(trackId, track, held));
        if (unfinished.length > 0) {
            heldSynthVoicesByTrack.set(trackId, unfinished);
        } else {
            heldSynthVoicesByTrack.delete(trackId);
        }
    }
}

function holdSynthVoice(trackId: string, voice: HeldSynthVoice): void {
    const held = heldSynthVoicesByTrack.get(trackId) ?? [];
    held.push(voice);
    heldSynthVoicesByTrack.set(trackId, held);
}

/** A note on its stored settings, with no followed parameters. */
function startStoredNote(
    voice: BuiltinSynthVoicePort,
    { ctx, destination, pitch, startTime, duration, velocity, params, mpe, clipGain }: SynthNoteInput
) {
    return voice.scheduleNote(ctx, destination, pitch, startTime, duration, velocity, params, mpe, clipGain);
}

function createHeldVoiceAdvancer({
    voice,
    projectionFor,
    readerFor,
    endTimeOnTrack,
}: {
    voice: BuiltinSynthVoicePort;
    projectionFor: ReturnType<typeof createWindowProjections>;
    readerFor: ReturnType<typeof createWindowVoiceReader>;
    endTimeOnTrack: (trackId: string) => number;
}) {
    return function advanceHeldVoice(
        trackId: string,
        track: SchedulerTrack | undefined,
        held: HeldSynthVoice,
        floorAtWindow = true
    ): boolean {
        const device = track?.devices.find((candidate) => candidate.id === held.deviceId && !candidate.bypassed);
        let projection: BuiltinSynthAutomation | null = null;
        if (track && device) {
            held.params = voice.getSynthParamsFromDevices([device]);
            projection = projectionFor(track, device);
        }
        return held.advance({
            valueAt: readerFor(
                {
                    trackId,
                    projection,
                    params: held.params,
                    lastRead: held.lastRead,
                    laneParams: held.laneParams,
                    lateLanes: held.lateLanes,
                },
                floorAtWindow
            ),
            untilTime: endTimeOnTrack(trackId),
        });
    };
}

/**
 * One scheduler window's share of the automation on built-in synth voices: it moves the sounding voices on
 * to the window's end and starts notes driven by lanes or mappings. Audio time and beats are read through the
 * window's own clock, frozen once, so a voice held across a loop seam follows the pass the window is in.
 */
export function createSynthAutomationWindow({
    voice,
    tracks,
    lanes,
    fromBeat,
    toBeat,
    eventSchedulingAnchor,
    sampleFrameAtBeatOnTrack,
    beatAtFrameOnTrack,
}: CreateSynthAutomationWindowInput) {
    const projectionFor = createWindowProjections(voice, lanes, tracks);
    let frozenClockTime: number | undefined;

    function clockTime(): number {
        frozenClockTime ??= eventSchedulingAnchor ?? getCurrentTime();
        return frozenClockTime;
    }

    function endTimeOnTrack(trackId: string): number {
        return sampleFrameAtBeatOnTrack(trackId, clockTime())(toBeat) / getAudioContext().sampleRate;
    }

    const readerFor = createWindowVoiceReader({ fromBeat, beatAtFrameOnTrack, sampleFrameAtBeatOnTrack, clockTime });
    const laneIdsAtNoteStart = createLaneIdLookup(lanes);

    const advanceHeldVoice = createHeldVoiceAdvancer({ voice, projectionFor, readerFor, endTimeOnTrack });

    /** The source of a followed note, or null when no parameter follows automation or modulation. */
    function startFollowedNote({ track, startBeat, endBeat, ...note }: SynthNoteInput) {
        const device = track.devices.find((candidate) => isBuiltinSynthDevice(candidate.type));
        let projection: BuiltinSynthAutomation | null = null;
        if (device) {
            projection = projectionFor(track, device);
        }
        const parameters = projection?.parametersForNote(startBeat, endBeat);
        if (!device || !projection || !parameters || parameters.followedParams.size === 0) {
            return null;
        }
        const { laneParams, followedParams } = parameters;
        const { source, advance } = voice.scheduleAutomatedNote({ ...note, followedParams });
        const lastRead: HeldSynthVoice['lastRead'] = new Map();
        const lateLanes = createLateSynthLanes({
            followedParams,
            laneParams,
            eligibleLaneIds: laneIdsAtNoteStart,
            trackId: track.id,
            gateEndTime: note.startTime + note.duration,
        });
        const done = advance({
            valueAt: readerFor({ trackId: track.id, projection, params: note.params, lastRead, laneParams, lateLanes }),
            // A groove can place the start past the window; the first point must be written all the same.
            untilTime: Math.max(endTimeOnTrack(track.id), note.startTime + FIRST_POINT_REACH_SECONDS),
        });
        if (!done) {
            holdSynthVoice(track.id, {
                deviceId: device.id,
                params: note.params,
                lastRead,
                laneParams,
                lateLanes,
                advance,
            });
        }
        return source;
    }

    return {
        /** Every held voice, whatever its track is doing now: only its own advance can end it. */
        advanceHeldVoices(isCurrent: () => boolean): void {
            if ((heldSynthVoicesByTrack.size === 0 && monitoredSynthVoices.size === 0) || !isCurrent()) {
                return;
            }
            keepUnfinishedHeldVoices(tracks, advanceHeldVoice);
            for (const record of monitoredSynthVoices) {
                const track = tracks.find((candidate) => candidate.id === record.trackId);
                if (advanceHeldVoice(record.trackId, track, record.voice, false)) {
                    monitoredSynthVoices.delete(record);
                }
            }
        },

        /** Starts a followed note when needed, otherwise a note on stored settings. */
        startNote(note: SynthNoteInput) {
            return startFollowedNote(note) ?? startStoredNote(voice, note);
        },
    };
}
