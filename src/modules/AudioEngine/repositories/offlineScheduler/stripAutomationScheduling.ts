import {
    clampFaderGain,
    dbToGain,
    DEFAULT_PAN_LAW_DB,
    PAN_LAW_GLIDE_TIME_CONSTANT_SECONDS,
    panLawCompensationGain,
    type PanLawDb,
} from '#/utils/audioLevelLaw';

import { automationEventGroups, type AutomationEventGroup } from './automationEventGroups';
import { type AutomationLaneSource } from './automationLaneSource';
import { type AutomationTempoChange } from './automationSchedulingContract';
import { compileAutomationEvents, type CompiledAutomationEvent } from './compileAutomationEvents';
import { scheduleCompiledEventsOnParam } from './scheduleCompiledEventsOnParam';

type ScheduleStripAutomationInput = {
    source: AutomationLaneSource;
    eventGroupsByKey: Map<string, AutomationEventGroup>;
    trackId: string;
    trackGainNode: { gain: AudioParam };
    trackPanNode: { pan: AudioParam };
    trackPanLawGain?: { gain: AudioParam };
    panLawDb?: PanLawDb;
    sendAutomationParams: ReadonlyMap<string, AudioParam> | undefined;
    durationSeconds: number;
    changes: AutomationTempoChange[];
    regionStartSeconds: number;
    projectBeatToSeconds: (beat: number) => number;
    compensationDelaySec: number;
    vcaMultiplier: number;
};

type ScheduleSendLaneInput = ScheduleStripAutomationInput & {
    sendParam: AudioParam;
};

export function scheduleStripAutomation(input: ScheduleStripAutomationInput): boolean {
    const { lane } = input.source;
    if (lane.parameterId === 'gain') {
        scheduleGainLane(input);
        return true;
    }
    if (lane.parameterId === 'pan') {
        schedulePanLane(input);
        return true;
    }
    const sendParam = input.sendAutomationParams?.get(lane.parameterId);
    if (!sendParam) {
        return false;
    }
    scheduleSendLane({ ...input, sendParam });
    return true;
}

function scheduleGainLane(input: ScheduleStripAutomationInput): void {
    const { source, trackId } = input;
    const { lane } = source;
    // The fader level law is the live path's, applied offline too: live
    // reads a lane with `minValue < 0` as a decibel lane and writes
    // `dbToGain(value)`, and `TrackNode` clamps every fader write to
    // [0, 1]. `valueTransform` runs after linkScale, matching the live
    // order (scale the dB scalar, then convert, then clamp).
    const isDecibelLane = lane.minValue < 0;
    // Collected, not applied. The strip families group per track: the fader is
    // one param per track, and a clip lane and the track lane driving it must
    // resolve by the scope law, not by write order on the shared AudioParam.
    automationEventGroups.collectDeviceEventStream(input.eventGroupsByKey, {
        groupKey: `track:${trackId}::gain`,
        deviceId: trackId,
        parameterId: 'gain',
        laneId: lane.id,
        scope: source.scope,
        targetIndex: 0,
        events: compileAutomationEvents(
            source.points,
            input.durationSeconds,
            input.changes,
            input.regionStartSeconds,
            input.projectBeatToSeconds,
            {
                ...source.laneOptions,
                ...source.boundOptions,
                // The VCA group master composes in exactly where live puts
                // it: after the dB→linear conversion and before the fader
                // clamp (`dbToGain(value) * vcaMultiplier` handed to
                // `scheduleTrackGain`, clamped inside `TrackNode`). Folding
                // it into `valueScale` instead would apply it ahead of the
                // dB conversion and scale decibels, not amplitude.
                valueTransform: (value) =>
                    clampFaderGain((isDecibelLane ? dbToGain(value) : value) * input.vcaMultiplier),
            }
        ),
        windowEndSeconds: source.clipWindowEndSeconds,
        apply: (mergedEvents) =>
            scheduleCompiledEventsOnParam(input.trackGainNode.gain, mergedEvents, input.compensationDelaySec),
    });
}

function schedulePanLawGainFromEvents(
    param: AudioParam,
    events: readonly CompiledAutomationEvent[],
    panLawDb: PanLawDb,
    compensationDelaySec: number
): void {
    if (events.length === 0) {
        return;
    }
    const seed = events[0];
    if (!seed) {
        return;
    }
    if (compensationDelaySec > 0 && seed.type === 'set' && seed.timeSeconds === 0) {
        param.setValueAtTime(panLawCompensationGain(seed.value, panLawDb), 0);
    }
    let prevTime = seed.timeSeconds;
    let prevPan = seed.value;
    for (const event of events) {
        const timeSeconds = event.timeSeconds + compensationDelaySec;
        if (event.type === 'set') {
            param.setValueAtTime(panLawCompensationGain(event.value, panLawDb), timeSeconds);
        } else {
            const segmentDuration = event.timeSeconds - prevTime;
            if (segmentDuration > PAN_LAW_GLIDE_TIME_CONSTANT_SECONDS) {
                const steps = Math.ceil(segmentDuration / PAN_LAW_GLIDE_TIME_CONSTANT_SECONDS);
                for (let step = 1; step <= steps; step++) {
                    const fraction = step / steps;
                    const interpPan = prevPan + (event.value - prevPan) * fraction;
                    const interpTime = prevTime + segmentDuration * fraction + compensationDelaySec;
                    param.linearRampToValueAtTime(panLawCompensationGain(interpPan, panLawDb), interpTime);
                }
            } else {
                param.linearRampToValueAtTime(panLawCompensationGain(event.value, panLawDb), timeSeconds);
            }
        }
        prevTime = event.timeSeconds;
        prevPan = event.value;
    }
}

function schedulePanLane(input: ScheduleStripAutomationInput): void {
    const { source, trackId } = input;
    const { lane } = source;
    // No `valueTransform` here, live or offline: live maps the bounded
    // lane value through `fromStereoPan(value)` (× `PAN_SCALE_MAX`) and
    // `TrackNode` clamps the AudioParam's nominal [-1, 1] on every write;
    // offline writes the same bounded value in pan units and the platform
    // applies that same nominal clamp. The nominal range is the *param's*
    // law — the lane's declared range is the one the lane-source bound
    // applies, and a lane persisted with a range narrower than [-1, 1] must
    // be held to its own range offline exactly as `getAutomationValueAtBeat`
    // holds it live, not released to the param's wider nominal range.
    automationEventGroups.collectDeviceEventStream(input.eventGroupsByKey, {
        groupKey: `track:${trackId}::pan`,
        deviceId: trackId,
        parameterId: 'pan',
        laneId: lane.id,
        scope: source.scope,
        targetIndex: 0,
        events: compileAutomationEvents(
            source.points,
            input.durationSeconds,
            input.changes,
            input.regionStartSeconds,
            input.projectBeatToSeconds,
            { ...source.laneOptions, ...source.boundOptions }
        ),
        windowEndSeconds: source.clipWindowEndSeconds,
        apply: (mergedEvents) => {
            scheduleCompiledEventsOnParam(input.trackPanNode.pan, mergedEvents, input.compensationDelaySec);
            if (input.trackPanLawGain && input.panLawDb !== undefined && input.panLawDb !== DEFAULT_PAN_LAW_DB) {
                schedulePanLawGainFromEvents(
                    input.trackPanLawGain.gain,
                    mergedEvents,
                    input.panLawDb,
                    input.compensationDelaySec
                );
            }
        },
    });
}

function scheduleSendLane(input: ScheduleSendLaneInput): void {
    const { source, trackId, sendParam } = input;
    const { lane } = source;
    // Collected, not applied; the send pot groups per track like gain and pan
    // do.
    automationEventGroups.collectDeviceEventStream(input.eventGroupsByKey, {
        groupKey: `track:${trackId}::${lane.parameterId}`,
        deviceId: trackId,
        parameterId: lane.parameterId,
        laneId: lane.id,
        scope: source.scope,
        targetIndex: 0,
        events: compileAutomationEvents(
            source.points,
            input.durationSeconds,
            input.changes,
            input.regionStartSeconds,
            input.projectBeatToSeconds,
            {
                ...source.laneOptions,
                ...source.boundOptions,
                // The send pot's own [0, 1] law, in live's position: live
                // bounds the lane value in `getAutomationValueAtBeat`, then
                // `TrackNode.scheduleSendAutomation` clamps [0, 1] on the
                // write. `valueBound` (per segment, before this transform)
                // is the lane's declared range — NOT always [0, 1], so this
                // hardcoded clamp is not the only bound this branch carries.
                valueTransform: (value) => Math.max(0, Math.min(1, value)),
            }
        ),
        windowEndSeconds: source.clipWindowEndSeconds,
        apply: (mergedEvents) => scheduleCompiledEventsOnParam(sendParam, mergedEvents, input.compensationDelaySec),
    });
}
