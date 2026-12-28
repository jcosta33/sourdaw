import { resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';
import { isRecordingAutomation } from '#/modules/Automation/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { getDeviceAutomationParameterId, resolveDeviceAutomationTargetIndex } from '#/utils/automationDeviceTarget';
import { resolveLinkedLane } from '#/utils/automationLaneLink';

import { schedulerSession } from '../../playheadScheduler/schedulerSession';

import { automationState } from './automationState';
import { clipContainsAutomationBeat } from './clipContainsAutomationBeat';
import { deviceAcceptsAutomationParameter } from './deviceAcceptsAutomationParameter';
import { deviceReadBeatByTrack } from './deviceReadBeatByTrack';
import { resolveZeroSpanDuplicateTrackLanes } from './resolveZeroSpanDuplicateTrackLanes';

export function readOwnedAppliedAutomationValue(
    trackId: string,
    deviceId: string,
    paramId: string
): number | undefined {
    if (
        automationState.rootIdentity !== captureProjectRootIdentity() ||
        automationState.schedulerGeneration !== schedulerSession.generation
    ) {
        return undefined;
    }
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
    if (!track || track.automationMode === 'off') {
        return undefined;
    }
    return readCurrentTarget(track, deviceId, paramId);
}

function readCurrentTarget(
    track: NonNullable<typeof trackStore.value>['tracks'][number],
    deviceId: string,
    paramId: string
): number | undefined {
    let value: number | undefined;
    const lanes = automationStore.value?.lanes ?? [];
    const tracks = new Map((trackStore.value?.tracks ?? []).map((item) => [item.id, item]));
    const suppressed = resolveZeroSpanDuplicateTrackLanes(lanes, tracks);
    for (const lane of lanes) {
        if (suppressed.has(lane.id)) {
            continue;
        }
        const delivered = readLaneTarget(lane, track, deviceId, paramId);
        if (delivered !== undefined) {
            value = delivered;
        }
    }

    return value;
}

function readLaneTarget(
    lane: NonNullable<typeof automationStore.value>['lanes'][number],
    track: NonNullable<typeof trackStore.value>['tracks'][number],
    deviceId: string,
    paramId: string
): number | undefined {
    if (!isCurrentDriver(lane, track, track.id)) {
        return undefined;
    }
    const receipt = automationState.deliveredLanes.get(lane.id);
    if (!receipt || receipt.trackId !== track.id || receipt.deviceId !== deviceId || receipt.paramId !== paramId) {
        return undefined;
    }
    const index = resolveDeviceAutomationTargetIndex(lane.parameterId, track.devices, deviceAcceptsAutomationParameter);
    const device = track.devices[index];
    if (!device || device.id !== deviceId || getDeviceAutomationParameterId(lane.parameterId) !== paramId) {
        return undefined;
    }
    const owner = resolveEligibleDeviceWriteTarget(deviceId);
    if (owner.status !== 'eligible' || owner.trackId !== track.id) {
        return undefined;
    }
    return receipt.value;
}

function isCurrentDriver(
    lane: NonNullable<typeof automationStore.value>['lanes'][number],
    track: NonNullable<typeof trackStore.value>['tracks'][number],
    trackId: string
): boolean {
    if (!matchesPreviousDriver(lane, trackId) || isRecordingAutomation(trackId, lane.parameterId)) {
        return false;
    }
    if (lane.linkedLaneId && !hasSameLinkedSource(lane.id)) {
        return false;
    }
    if (lane.clipId) {
        const beat = deviceReadBeatByTrack.get(trackId);
        if (beat === undefined || !clipContainsAutomationBeat(track, lane.clipId, beat)) {
            return false;
        }
    }
    return true;
}

function hasSameLinkedSource(laneId: string): boolean {
    const previous = automationState.deliveredLaneSnapshot;
    const current = automationStore.value?.lanes;
    if (!previous || !current) {
        return false;
    }
    const oldSource = resolveLinkedLane(laneId, (id) => previous.find((lane) => lane.id === id));
    const newSource = resolveLinkedLane(laneId, (id) => current.find((lane) => lane.id === id));
    if (
        !oldSource ||
        !newSource ||
        oldSource.sourceLaneId !== newSource.sourceLaneId ||
        oldSource.scale !== newSource.scale
    ) {
        return false;
    }
    return (current.find((lane) => lane.id === newSource.sourceLaneId)?.points.length ?? 0) > 0;
}

function matchesPreviousDriver(
    lane: NonNullable<typeof automationStore.value>['lanes'][number],
    trackId: string
): boolean {
    const previous = automationState.drivingLanes.get(lane.id);
    return (
        previous !== undefined &&
        previous.trackId === trackId &&
        lane.trackId === trackId &&
        lane.parameterId === previous.parameterId &&
        lane.clipId === previous.clipId &&
        lane.linkedLaneId === previous.linkedLaneId &&
        lane.enabled !== false &&
        (lane.points.length > 0 || Boolean(lane.linkedLaneId))
    );
}
