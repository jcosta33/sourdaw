import { type AppAction } from '#/utils/handlerContract';

import { type Track } from '../../stores/trackStore';

import { describeMissingTrack } from './readPlannedDisplayTrack';

type DisableTrackAction = Extract<AppAction, { type: 'disableTrack' }>;

export function findDisableTrackRefusal(action: DisableTrackAction, track: Track | null): string | null {
    if (track === null) {
        return describeMissingTrack(action.payload.trackId);
    }
    // The master is the project's one output bus. Only a disable is refused: a master a saved project
    // holds disabled can still be enabled.
    if (track.kind === 'master' && action.payload.disabled) {
        return 'The master track cannot be disabled';
    }
    return null;
}
