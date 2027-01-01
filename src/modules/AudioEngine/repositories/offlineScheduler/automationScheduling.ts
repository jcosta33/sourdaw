import { AUTOMATION_SLEW_ALPHA } from '#/utils/automationSlew';

import { type AutomationLane } from '../../models/AutomationViewTypes';

import { automationEventGroups, type AutomationEventGroup, type AutomationSegmentGroup } from './automationEventGroups';
import { resolveAutomationLaneSource } from './automationLaneSource';
import {
    automationModulation,
    type ModulatedAutomationStream,
    type OfflineModulatorPlan,
} from './automationModulation';
import { type ScheduleTrackAutomationInput } from './automationSchedulingContract';
import { scheduleDeviceAutomation } from './deviceAutomationScheduling';
import { applyModulatedAutomationGroups } from './modulatedAutomationApplication';
import { scheduleStripAutomation } from './stripAutomationScheduling';

export type { OfflineModulatorPlan } from './automationModulation';
export type { OfflineDeviceAutomationLaw, ScheduleTrackAutomationInput } from './automationSchedulingContract';

type ScheduleAutomationLanesInput = {
    input: ScheduleTrackAutomationInput;
    sampleRate: number;
    laneById: Map<string, AutomationLane>;
    deviceSlewGrid: { alpha: number; tickSeconds: number };
    trackLanes: AutomationLane[];
    segmentGroupsByKey: Map<string, AutomationSegmentGroup>;
    eventGroupsByKey: Map<string, AutomationEventGroup>;
    modulatorPlansByGroup: Map<string, OfflineModulatorPlan[]>;
    deviceUnitStreamsByKey: Map<string, ModulatedAutomationStream[]>;
};

export function scheduleTrackAutomation(input: ScheduleTrackAutomationInput): void {
    const laneById = new Map<string, AutomationLane>();
    for (const lane of input.lanes) {
        laneById.set(lane.id, lane);
    }
    // AU-2: device/MIDI-FX params carry the live control slew; gain/pan do not.
    // The tick grid is the live scheduler grain, not a constant — see
    // `automationSlewTickSecondsForGrain`.
    const deviceSlewGrid = { alpha: AUTOMATION_SLEW_ALPHA, tickSeconds: input.slewTickSeconds };

    // AU-12: track-level lanes (no clipId) AND clip-scoped lanes both render; a
    // clip lane emits only within its clip span (the resolved lane source's
    // `activeWindowSeconds`).
    // A lane the project marks disabled drives nothing — offline as live.
    // Compared against `false` (not falsy) so a lane persisted before the flag
    // existed, which normalizes to `enabled: true`, still renders.
    const trackLanes = input.lanes.filter((lane) => lane.trackId === input.trackId && lane.enabled !== false);

    /**
     * Every `segments`-bound lane on one (device, parameter) collects its
     * compiled stream here instead of applying immediately, keyed by
     * `${deviceId}::${parameterId}`, alongside the lane id and scope that
     * produced each stream. A `segments` consumer keeps only its most recent
     * `apply` call, so two lanes driving one parameter used to lose every
     * lane but the last; the group applies exactly once, after the loop,
     * through `mergeAutomationSegmentStreams` (see the call site below),
     * which resolves every span by the scope law and keeps each lane's
     * material on the spans it owns.
     */
    const segmentGroupsByKey = new Map<string, AutomationSegmentGroup>();

    /**
     * Every `curveWrite`-, `audioParam`-, or strip-parameter-bound lane (`gain`,
     * `pan`, an existing send) on one parameter collects its compiled events
     * here, keyed so strip parameters group per track (`track:<trackId>::…`)
     * and device parameters per device. Those families used to apply each
     * overlapping lane immediately onto the same target, so exports resolved a
     * track lane against a clip lane by lane-array insertion order — and a
     * lone one-point clip lane's `set` interleaved into the track lane's
     * timeline, re-anchoring its ramps, while live played the clip lane. The
     * group applies once, after the loop, through `mergeAutomationEventStreams`
     * — the same scope law the segments branch applies, so the applied curve
     * for one project is identical across every export family.
     */
    const eventGroupsByKey = new Map<string, AutomationEventGroup>();

    const modulatorPlansByGroup = automationModulation.groupModulatorPlans(input.modulatorPlans);
    const deviceUnitStreamsByKey = new Map<string, ModulatedAutomationStream[]>();
    const sampleRate = input.sampleRate ?? 44_100;

    scheduleAutomationLanes({
        input,
        sampleRate,
        laneById,
        deviceSlewGrid,
        trackLanes,
        segmentGroupsByKey,
        eventGroupsByKey,
        modulatorPlansByGroup,
        deviceUnitStreamsByKey,
    });

    // One `apply` per (device, parameter) group, now that every lane's stream
    // is collected: `mergeAutomationSegmentStreams` resolves the group by the
    // scope law — a clip-scoped lane owns every span its clip window covers,
    // a track-level lane owns the rest, equal scopes break to the lane latest
    // in lane-array order — and keeps every lane's material on the spans it
    // owns, so nothing is withheld and the group still applies exactly once.
    // A caller that must account for lanes the merge could not keep learns
    // about it through `onWithheldDeviceLanes`, which the total law leaves
    // silent.
    automationEventGroups.applyMergedSegmentGroups(segmentGroupsByKey.values(), input.onWithheldDeviceLanes);

    // The event-bound families (device `audioParam`/`curveWrite` targets and
    // the strip parameters) apply once per parameter group the same way the
    // segments family applies once per group above. A lone lane keeps the
    // direct application its family always had — the merge of one stream is
    // that stream, so both routes resolve identically. Overlapping lanes
    // resolve by the scope law, and what each consumer receives is one
    // spliced event stream — an AudioParam timeline, or the curve-write
    // pair's write schedule — that plays the clip lane inside its window and
    // the track lane around it, whichever order the lanes arrived in.
    automationEventGroups.applyMergedEventGroups(
        eventGroupsByKey.values(),
        sampleRate,
        input.durationSeconds,
        input.onWithheldDeviceLanes
    );

    applyModulatedAutomationGroups({
        modulatorPlansByGroup,
        deviceUnitStreamsByKey,
        deviceEntries: input.deviceEntries,
        scheduleFrame: input.scheduleFrame,
        durationSeconds: input.durationSeconds,
        sampleRate,
        slewTickSeconds: input.slewTickSeconds,
        projectSecondsToBeat: input.projectSecondsToBeat,
        compensationDelaySec: input.compensationDelaySec ?? 0,
        deviceParameterLaw: input.deviceParameterLaw,
    });
}

function scheduleAutomationLanes(context: ScheduleAutomationLanesInput): void {
    const { input, sampleRate } = context;
    const regionStartSeconds = input.regionStartSeconds ?? 0;
    const compensationDelaySec = input.compensationDelaySec ?? 0;
    const vcaMultiplier = input.vcaMultiplier ?? 1;

    const laneSourceContext = {
        laneById: context.laneById,
        clipBoundsById: input.clipBoundsById,
        projectBeatToSeconds: input.projectBeatToSeconds,
        resolveLaneCeiling: input.resolveLaneCeiling,
        regionStartSeconds,
        compensationDelaySec,
        durationSeconds: input.durationSeconds,
        segmentFrameHorizonSeconds: input.segmentFrameHorizonSeconds,
        sampleRate,
    };
    const stripContext = {
        trackId: input.trackId,
        durationSeconds: input.durationSeconds,
        changes: input.changes,
        regionStartSeconds,
        projectBeatToSeconds: input.projectBeatToSeconds,
        trackGainNode: input.trackGainNode,
        trackPanNode: input.trackPanNode,
        trackPanLawGain: input.trackPanLawGain,
        panLawDb: input.panLawDb,
        sendAutomationParams: input.sendAutomationParams,
        compensationDelaySec,
        vcaMultiplier,
        eventGroupsByKey: context.eventGroupsByKey,
    };
    const deviceContext = {
        changes: input.changes,
        regionStartSeconds,
        projectBeatToSeconds: input.projectBeatToSeconds,
        durationSeconds: input.durationSeconds,
        sampleRate,
        compensationDelaySec,
        segmentFrameHorizonSeconds: input.segmentFrameHorizonSeconds,
        slewTickSeconds: input.slewTickSeconds,
        deviceEntries: input.deviceEntries,
        deviceParameterLaw: input.deviceParameterLaw,
        scheduleFrame: input.scheduleFrame,
        deviceSlewGrid: context.deviceSlewGrid,
        segmentGroupsByKey: context.segmentGroupsByKey,
        eventGroupsByKey: context.eventGroupsByKey,
        modulatorPlansByGroup: context.modulatorPlansByGroup,
        deviceUnitStreamsByKey: context.deviceUnitStreamsByKey,
    };

    for (const lane of context.trackLanes) {
        const source = resolveAutomationLaneSource({ ...laneSourceContext, lane });
        if (!source) {
            continue;
        }
        if (scheduleStripAutomation({ ...stripContext, source })) {
            continue;
        }
        scheduleDeviceAutomation({ ...deviceContext, source });
    }
}
