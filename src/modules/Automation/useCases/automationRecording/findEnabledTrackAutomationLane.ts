import { automationStore } from '../../stores/automationStore';

export function findEnabledTrackAutomationLane(trackId: string, parameterId: string, laneId?: string) {
    return automationStore.value?.lanes.find(
        (lane) =>
            lane.trackId === trackId &&
            lane.parameterId === parameterId &&
            lane.clipId === undefined &&
            lane.enabled &&
            (laneId === undefined || lane.id === laneId)
    );
}
