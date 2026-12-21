import { type OfflineAutomationSegment } from '../deviceStrategy/AudioDeviceStrategy';

import { type CompiledAutomationEvent } from './compileAutomationEvents';
import { mergeAutomationEventStreams, type AutomationEventStream } from './mergeAutomationEventStreams';
import {
    mergeAutomationSegmentStreams,
    type AutomationSegmentScope,
    type AutomationSegmentStream,
} from './mergeAutomationSegmentStreams';

type OnWithheldDeviceLanes = (clash: { deviceId: string; parameterId: string; laneIds: readonly string[] }) => void;

/**
 * One AudioParam target's (or the curve-write pair's) collected streams on one
 * (device, parameter) group, with the application call that consumes the one
 * spliced stream the group resolves to.
 */
export type AutomationEventTargetGroup = {
    apply: (events: readonly CompiledAutomationEvent[]) => void;
    streams: AutomationEventStream[];
};

export type AutomationEventGroup = {
    deviceId: string;
    parameterId: string;
    targets: AutomationEventTargetGroup[];
};

/**
 * Collect one lane's compiled events onto its (device, parameter) group — the
 * event-bound families' counterpart of the `segments` branch's group push. A
 * group's targets fill in lane order; every lane that resolves the same
 * binding visits the same targets in the same order, so the index is dense.
 */
function collectDeviceEventStream(
    groups: Map<string, AutomationEventGroup>,
    entry: {
        groupKey: string;
        deviceId: string;
        parameterId: string;
        laneId: string;
        scope: AutomationSegmentScope;
        targetIndex: number;
        events: CompiledAutomationEvent[];
        /** A clip-scoped lane's window end, region-relative seconds. */
        windowEndSeconds?: number;
        apply: (events: readonly CompiledAutomationEvent[]) => void;
    }
): void {
    let group = groups.get(entry.groupKey);
    if (!group) {
        group = { deviceId: entry.deviceId, parameterId: entry.parameterId, targets: [] };
        groups.set(entry.groupKey, group);
    }
    const targetGroup = group.targets[entry.targetIndex] ?? { apply: entry.apply, streams: [] };
    group.targets[entry.targetIndex] = targetGroup;
    targetGroup.streams.push({
        laneId: entry.laneId,
        scope: entry.scope,
        events: entry.events,
        windowEndSeconds: entry.windowEndSeconds,
    });
}

export type AutomationSegmentGroup = {
    apply: (segments: readonly OfflineAutomationSegment[]) => void;
    deviceId: string;
    parameterId: string;
    streams: AutomationSegmentStream[];
};

/**
 * Collect one `segments`-bound lane's compiled stream onto its (device, parameter)
 * group. A `segments` consumer keeps only its most recent `apply` call, so the
 * group resolves every lane's material through `mergeAutomationSegmentStreams`
 * after the lane loop and applies the merged spans once.
 */
function collectDeviceSegmentStream(
    groups: Map<string, AutomationSegmentGroup>,
    entry: {
        groupKey: string;
        apply: (segments: readonly OfflineAutomationSegment[]) => void;
        deviceId: string;
        parameterId: string;
        laneId: string;
        scope: AutomationSegmentScope;
        segments: OfflineAutomationSegment[];
        windowEndFrame: number | undefined;
    }
): void {
    const stream: AutomationSegmentStream = {
        laneId: entry.laneId,
        scope: entry.scope,
        segments: entry.segments,
        windowEndFrame: entry.windowEndFrame,
    };
    const group = groups.get(entry.groupKey);
    if (group) {
        group.streams.push(stream);
    } else {
        groups.set(entry.groupKey, {
            apply: entry.apply,
            deviceId: entry.deviceId,
            parameterId: entry.parameterId,
            streams: [stream],
        });
    }
}

/**
 * Resolve and apply every collected `segments` group by the scope law — a
 * clip-scoped lane owns every span its clip window covers, a track-level lane
 * owns the rest, equal scopes break to the lane latest in lane-array order —
 * keeping every lane's material on the spans it owns, so nothing is withheld
 * and the group still applies exactly once. A caller that must account for
 * lanes the merge could not keep learns about it through
 * `onWithheldDeviceLanes`, which the total law leaves silent.
 */
function applyMergedSegmentGroups(
    groups: Iterable<AutomationSegmentGroup>,
    onWithheldDeviceLanes?: OnWithheldDeviceLanes
): void {
    for (const { apply, deviceId, parameterId, streams } of groups) {
        const merged = mergeAutomationSegmentStreams(streams);
        if (merged.withheldLaneIds.length > 0) {
            onWithheldDeviceLanes?.({ deviceId, parameterId, laneIds: merged.withheldLaneIds });
        }
        if (merged.segments.length > 0) {
            apply(merged.segments);
        }
    }
}

/**
 * The event-bound families (device `audioParam`/`curveWrite` targets and the
 * strip parameters) apply once per parameter group the same way the segments
 * family applies once per group. A lone lane keeps the direct application its
 * family always had — the merge of one stream is that stream, so both routes
 * resolve identically. Overlapping lanes resolve by the scope law, and what
 * each consumer receives is one spliced event stream — an AudioParam timeline,
 * or the curve-write pair's write schedule — that plays the clip lane inside
 * its window and the track lane around it, whichever order the lanes arrived in.
 */
function applyMergedEventGroups(
    groups: Iterable<AutomationEventGroup>,
    sampleRate: number,
    durationSeconds: number,
    onWithheldDeviceLanes?: OnWithheldDeviceLanes
): void {
    for (const { deviceId, parameterId, targets } of groups) {
        for (const { apply, streams } of targets) {
            let events: readonly CompiledAutomationEvent[];
            if (streams.length <= 1) {
                const single = streams[0];
                events = single?.events ?? [];
            } else {
                const merged = mergeAutomationEventStreams(streams, sampleRate, durationSeconds);
                if (merged.withheldLaneIds.length > 0) {
                    onWithheldDeviceLanes?.({ deviceId, parameterId, laneIds: merged.withheldLaneIds });
                }
                events = merged.events;
            }
            if (events.length === 0) {
                continue;
            }
            apply(events);
        }
    }
}

export const automationEventGroups = {
    collectDeviceEventStream,
    collectDeviceSegmentStream,
    applyMergedSegmentGroups,
    applyMergedEventGroups,
};
