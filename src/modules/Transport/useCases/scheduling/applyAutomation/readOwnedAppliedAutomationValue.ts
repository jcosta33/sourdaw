import { resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';
import { isRecordingAutomation } from '#/modules/Automation/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { getDeviceAutomationParameterId, resolveDeviceAutomationTargetIndex } from '#/utils/automationDeviceTarget';

import { schedulerSession } from '../../playheadScheduler/schedulerSession';
import { automationState } from './automationState';
import { clipContainsAutomationBeat } from './clipContainsAutomationBeat';
import { deviceReadBeatByTrack } from './deviceReadBeatByTrack';
import { readAppliedAutomationValue } from './readAppliedAutomationValue';

type AutomationDevice = NonNullable<typeof trackStore.value>['tracks'][number]['devices'][number];

export function readOwnedAppliedAutomationValueFromState(
    trackId: string,
    deviceId: string,
    paramId: string,
    accepts: (device: AutomationDevice, paramId: string) => boolean
): number | undefined {
    const delivered = readAppliedAutomationValue(deviceId, paramId)?.value;
    if (
        delivered === undefined ||
        automationState.rootIdentity !== captureProjectRootIdentity() ||
        automationState.schedulerGeneration !== schedulerSession.generation
    ) {
        return undefined;
    }
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
    if (!track || track.automationMode === 'off') {
        return undefined;
    }
    for (const lane of automationStore.value?.lanes ?? []) {
        const previous = automationState.drivingLanes.get(lane.id);
        if (
            !previous ||
            previous.trackId !== trackId ||
            lane.trackId !== trackId ||
            lane.parameterId !== previous.parameterId ||
            lane.clipId !== previous.clipId ||
            lane.enabled === false ||
            (lane.points.length === 0 && !lane.linkedLaneId) ||
            isRecordingAutomation(trackId, lane.parameterId)
        ) {
            continue;
        }
        if (lane.clipId) {
            const beat = deviceReadBeatByTrack.get(trackId);
            if (beat === undefined || !clipContainsAutomationBeat(track, lane.clipId, beat)) {
                continue;
            }
        }
        const index = resolveDeviceAutomationTargetIndex(lane.parameterId, track.devices, accepts);
        const device = track.devices[index];
        if (!device || device.id !== deviceId || getDeviceAutomationParameterId(lane.parameterId) !== paramId) {
            continue;
        }
        const owner = resolveEligibleDeviceWriteTarget(deviceId);
        if (owner.status === 'eligible' && owner.trackId === trackId) {
            return delivered;
        }
    }
    return undefined;
}
