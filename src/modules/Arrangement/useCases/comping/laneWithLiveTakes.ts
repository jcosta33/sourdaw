import { type TakeLane } from '../../models/TakeLane';
import { collectLiveClipIds } from '../../services/collectLiveClipIds';
import { getTrackStoreState } from '../getTrackStoreState';

import { laneWithClipIds } from './laneWithClipIds';

/** The lane filtered to takes and base-gap sources whose clips are currently live. */
export function laneWithLiveTakes(lane: TakeLane): TakeLane {
    return laneWithClipIds(lane, collectLiveClipIds(getTrackStoreState()?.tracks ?? []));
}
