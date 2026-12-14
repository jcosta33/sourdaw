import { setTrackMute as engineSetTrackMute } from '#/modules/AudioEngine/useCases';

import { getTrackById } from '../../repositories/track/getTrackById';
import { updateTrack } from '../../repositories/track/updateTrack';
import { getTrackStoreState } from '../getTrackStoreState';

import { applySoloLogic } from './applySoloLogic';

export function disableTrack(trackId: string, disabled: boolean): void {
    const track = getTrackById(trackId);
    updateTrack(trackId, (time) => ({ ...time, disabled }));

    if (getTrackStoreState()) {
        applySoloLogic();
        return;
    }

    if (disabled) {
        engineSetTrackMute(trackId, true);
    } else {
        engineSetTrackMute(trackId, track?.muted ?? false);
    }
}
