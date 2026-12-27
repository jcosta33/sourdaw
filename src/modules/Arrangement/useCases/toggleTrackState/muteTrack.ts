import { setTrackMute as engineSetTrackMute } from '#/modules/AudioEngine/useCases';

import { getTrackById } from '../../repositories/track/getTrackById';
import { updateTrack } from '../../repositories/track/updateTrack';

import { applySoloLogic } from './applySoloLogic';

export function muteTrack(trackId: string, muted: boolean): void {
    const track = getTrackById(trackId);
    updateTrack(trackId, (time) => ({ ...time, muted }));
    if (track?.kind !== 'vca') {
        engineSetTrackMute(trackId, muted);
    }
    applySoloLogic();
}
