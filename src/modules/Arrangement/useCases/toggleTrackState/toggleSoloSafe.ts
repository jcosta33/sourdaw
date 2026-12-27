import { getTrackState } from '../../repositories/track/getTrackState';
import { updateTrack } from '../../repositories/track/updateTrack';

import { applySoloLogic } from './applySoloLogic';

export function toggleSoloSafe(trackId: string): void {
    const track = getTrackState()?.tracks.find((candidate) => candidate.id === trackId);
    if (track?.kind === 'vca') {
        return;
    }
    updateTrack(trackId, (time) => (time.kind === 'vca' ? time : { ...time, soloSafe: !time.soloSafe }));
    applySoloLogic();
}
