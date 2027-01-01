import { type automationStore } from '#/modules/Automation/stores';

type SchedulerLane = NonNullable<(typeof automationStore)['value']>['lanes'][number];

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
