import { projectReplayFacets } from './replayFacetProjection';

export function projectTakeLaneSnapshots(lanes: readonly unknown[]): readonly unknown[] {
    return lanes.map((lane) => projectReplayFacets(lane));
}
