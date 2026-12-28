import { type trackStore } from '#/modules/Arrangement/stores';
import {
    type builtinSynthVoice,
    getAudioContext,
    getCurrentTime,
    isBuiltinSynthDevice,
} from '#/modules/AudioEngine/useCases';
import { type automationStore } from '#/modules/Automation/stores';
import {
    buildOfflineModulatorPlans,
    getAutomationValueAtBeat,
    isRecordingAutomation,
} from '#/modules/Automation/useCases';
import { type BuiltinSynthAutomation, projectBuiltinSynthAutomation } from '#/utils/builtinSynthAutomation';

import { clampToDeclaredParameterRange } from './applyAutomation/clampToDeclaredParameterRange';
import { deviceAcceptsAutomationParameter } from './applyAutomation/deviceAcceptsAutomationParameter';
import { heldSynthVoicesByTrack, monitoredSynthVoices, type HeldSynthVoice } from './heldSynthVoiceState';

type SchedulerTrack = NonNullable<(typeof trackStore)['value']>['tracks'][number];
type SchedulerDevice = SchedulerTrack['devices'][number];
type SchedulerLane = NonNullable<(typeof automationStore)['value']>['lanes'][number];
type BuiltinSynthVoicePort = ReturnType<typeof builtinSynthVoice.read>;
type AutomatedNoteInput = Parameters<BuiltinSynthVoicePort['scheduleAutomatedNote']>[0];
type ValueAt = Parameters<HeldSynthVoice['advance']>[0]['valueAt'];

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

type ProjectDeviceSynthAutomationInput = {
    voice: BuiltinSynthVoicePort;
    track: SchedulerTrack;
    device: SchedulerDevice;
    lanes: readonly SchedulerLane[];
    modulators: ReturnType<typeof buildOfflineModulatorPlans>;
};

function projectDeviceSynthAutomation({
    voice,
    track,
    device,
    lanes,
    modulators,
}: ProjectDeviceSynthAutomationInput): BuiltinSynthAutomation | null {
    // A key the device no longer stores reads as the synth's default for it.
    const stored = voice.getSynthParamsFromDevices([device]);
    return projectBuiltinSynthAutomation({
        trackId: track.id,
        automationMode: track.automationMode,
        devices: track.devices,
        synthDeviceId: device.id,
        clips: track.clips,
        lanes,
        modulators,
        evaluateAutomationValue: getAutomationValueAtBeat,
        acceptsParameter: deviceAcceptsAutomationParameter,
        clampValue: (parameterId, value) => clampToDeclaredParameterRange(device, parameterId, value),
        isAutomationRecording: isRecordingAutomation,
        // Only the synth's automatable parameters are read, all of them numbers.
        baseValue: (parameterId) => stored[parameterId as Parameters<ValueAt>[0]],
    });
}

type CreateSynthVoiceReaderInput = {
    projection: BuiltinSynthAutomation | null;
    params: HeldSynthVoice['params'];
    lastRead: HeldSynthVoice['lastRead'];
    laneParams: ReadonlySet<string>;
    lateLanes: HeldSynthVoice['lateLanes'];
    /** The caller's frame-to-beat inverse, taken only when lanes are read. */
    beatAtFrame: () => (frame: number) => number;
    windowOpeningTime: () => number;
};

type SynthVoiceReaderOptions = Omit<CreateSynthVoiceReaderInput, 'beatAtFrame' | 'windowOpeningTime'> & {
    trackId: string;
};

/** The values a voice reads: its lanes as they are now, else the settings in `params`. */
export function createSynthVoiceReader({
    projection,
    params,
    lastRead,
    laneParams,
    lateLanes,
    beatAtFrame: getBeatAtFrame,
    windowOpeningTime,
}: CreateSynthVoiceReaderInput): ValueAt {
    if (!projection) {
        return (param) => {
            lastRead.set(param, { value: params[param] });
            return params[param];
        };
    }
    const beatAtFrame = getBeatAtFrame();
    const { sampleRate } = getAudioContext();
    // The voice reads every parameter at one point before the next, so one inversion serves them all.
    let read: { time: number; beat: number } | undefined;
    let openingTime: number | undefined;
    return (param, time) => {
        if (read?.time !== time) {
            // `beatToSamples` rounds a beat to a whole sample, so the inverse can land up to half a sample
            // before that beat. Reading half a sample later counts a point on the note's own beat.
            read = { time, beat: beatAtFrame(time * sampleRate + 0.5) };
        }
        let reading: ReturnType<BuiltinSynthAutomation['readAtBeat']> | undefined;
        if (laneParams.has(param)) {
            reading = projection.readAtBeat(param, read.beat, lastRead.get(param));
        } else if (lateLanes?.params.has(param)) {
            reading = projection.readAtBeat(param, read.beat, lastRead.get(param), lateLanes.eligibleLaneIds);
        } else if (lateLanes && time < lateLanes.gateEndTime) {
            openingTime ??= windowOpeningTime();
            if (openingTime < lateLanes.gateEndTime) {
                const current = projection.currentLaneAtBeat(param, read.beat, lateLanes.eligibleLaneIds);
                if (current) {
                    lateLanes.params.add(param);
                    reading = current;
                }
            }
        }
        reading ??= { value: params[param] };
        lastRead.set(param, reading);
        return projection.modulatedValueAtBeat(param, read.beat, reading.value);
    };
}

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

/** One projection per device for the window, so every voice on a device reads the same one. */
export function createWindowProjections(
    voice: BuiltinSynthVoicePort,
    lanes: readonly SchedulerLane[],
    tracks: readonly SchedulerTrack[]
): (track: SchedulerTrack, device: SchedulerDevice) => BuiltinSynthAutomation | null {
    const projections = new Map<SchedulerDevice, BuiltinSynthAutomation | null>();
    let plansByTrack: Map<string, Map<string, ReturnType<typeof buildOfflineModulatorPlans>>> | undefined;
    function plansFor(track: SchedulerTrack, device: SchedulerDevice) {
        if (!plansByTrack) {
            plansByTrack = new Map();
            for (const plan of buildOfflineModulatorPlans({ tracks })) {
                if (!plan.canModulate || !isBuiltinSynthDevice(plan.deviceType)) {
                    continue;
                }
                let devices = plansByTrack.get(plan.targetTrackId);
                if (!devices) {
                    devices = new Map();
                    plansByTrack.set(plan.targetTrackId, devices);
                }
                const plans = devices.get(plan.deviceId) ?? [];
                plans.push(plan);
                devices.set(plan.deviceId, plans);
            }
        }
        return plansByTrack.get(track.id)?.get(device.id) ?? [];
    }
    return (track, device) => {
        let projection = projections.get(device);
        if (projection === undefined) {
            const modulators = plansFor(track, device);
            const hasLane = lanes.some((lane) => lane.trackId === track.id);
            const hasMapping = modulators.length > 0;
            projection = null;
            if (hasLane || hasMapping) {
                projection = projectDeviceSynthAutomation({ voice, track, device, lanes, modulators });
            }
            projections.set(device, projection);
        }
        return projection;
    };
}

type SynthParams = HeldSynthVoice['params'];
type NumericSynthParam = {
    [Key in keyof SynthParams]: SynthParams[Key] extends number ? Key : never;
}[keyof SynthParams];

function isNumericSynthParam(params: SynthParams, key: string): key is NumericSynthParam {
    return typeof Object.getOwnPropertyDescriptor(params, key)?.value === 'number';
}

/** Read a newly admitted voice without keeping automation values in project state. */
export function readSynthOnsetParams(
    projection: BuiltinSynthAutomation | null,
    params: SynthParams,
    beat: number
): SynthParams | null {
    if (!projection) {
        return null;
    }
    const { followedParams } = projection.parametersForNote(beat, Infinity);
    let effective: SynthParams | null = null;
    for (const key of followedParams) {
        if (!isNumericSynthParam(params, key)) {
            continue;
        }
        effective ??= { ...params };
        const reading = projection.readAtBeat(key, beat);
        effective[key] = projection.modulatedValueAtBeat(key, beat, reading.value);
    }
    return effective;
}

export function createLaneIdLookup(lanes: readonly SchedulerLane[]) {
    const laneIdsByTrack = new Map<string, ReadonlySet<string>>();
    return (trackId: string): ReadonlySet<string> => {
        let ids = laneIdsByTrack.get(trackId);
        if (!ids) {
            ids = new Set(lanes.filter((lane) => lane.trackId === trackId).map((lane) => lane.id));
            laneIdsByTrack.set(trackId, ids);
        }
        return ids;
    };
}

export function createLateSynthLanes(
    followedParams: ReadonlySet<string>,
    laneParams: ReadonlySet<string>,
    eligibleLaneIds: (trackId: string) => ReadonlySet<string>,
    trackId: string,
    gateEndTime: number
): HeldSynthVoice['lateLanes'] {
    if (followedParams.size <= laneParams.size) {
        return undefined;
    }
    return { params: new Set(), eligibleLaneIds: eligibleLaneIds(trackId), gateEndTime };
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
        const lateLanes = createLateSynthLanes(
            followedParams,
            laneParams,
            laneIdsAtNoteStart,
            track.id,
            note.startTime + note.duration
        );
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
