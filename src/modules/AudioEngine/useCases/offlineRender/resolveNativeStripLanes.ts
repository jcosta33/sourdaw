import { type AutomationLane } from '../../models/AutomationViewTypes';

import { drivesTrackMixer } from './drivesTrackMixer';

export type NativeStripLanePolicy = Readonly<{
    /** Tracks whose own automation writes are omitted while their lanes stay in the pool for linked followers. */
    excludedAllTrackIds: ReadonlySet<string>;
    /** Tracks whose own gain/pan mixer lanes are omitted while other tracks still read them as leaders. */
    excludedMixerTrackIds: ReadonlySet<string>;
}>;

/** Per-track lane view matching the Web Audio scheduler's per-track `scheduleAutomation` lane list. */
export function resolveNativeStripLanes(
    policy: NativeStripLanePolicy | undefined,
    trackId: string,
    lanes: readonly AutomationLane[]
): readonly AutomationLane[] {
    if (policy === undefined) {
        return lanes;
    }
    if (policy.excludedAllTrackIds.has(trackId)) {
        return [];
    }
    if (policy.excludedMixerTrackIds.has(trackId)) {
        return lanes.filter((lane) => !drivesTrackMixer(lane, trackId));
    }
    return lanes;
}
