import {
    setTrackMute as engineSetTrackMute,
    setTrackVcaMultiplier as engineSetTrackVcaMultiplier,
} from '#/modules/AudioEngine/useCases';

import { getTrackById } from '../../repositories/track/getTrackById';
import { updateTrack } from '../../repositories/track/updateTrack';
import { getTrackStoreState } from '../getTrackStoreState';

import { applySoloLogic } from './applySoloLogic';

export function disableTrack(trackId: string, disabled: boolean): void {
    const track = getTrackById(trackId);
    updateTrack(trackId, (time) => ({ ...time, disabled }));

    const trackState = getTrackStoreState();
    if (track?.kind === 'vca' && trackState) {
        const multiplier = disabled ? 1 : track.gain;
        for (const member of trackState.tracks) {
            if (member.kind !== 'vca' && member.vcaGroupId === trackId) {
                engineSetTrackVcaMultiplier(member.id, multiplier);
            }
        }
    }

    if (trackState) {
        applySoloLogic();
        return;
    }

    if (disabled) {
        engineSetTrackMute(trackId, true);
    } else {
        engineSetTrackMute(trackId, track?.muted ?? false);
    }
}
