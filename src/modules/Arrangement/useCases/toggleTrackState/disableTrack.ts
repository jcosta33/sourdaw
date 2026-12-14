import { setTrackMute as engineSetTrackMute } from '#/modules/AudioEngine/useCases';

import { getTrackById } from '../../repositories/track/getTrackById';
import { updateTrack } from '../../repositories/track/updateTrack';
import { applySoloLogic as calculateSoloLogic } from '../../services/applySoloLogic';
import { soloModeStore } from '../../stores/soloModeStore';
import { collectLiveStripTrackIds } from './collectLiveStripTrackIds';
import { getTrackStoreState } from '../getTrackStoreState';

function resolveEnabledTrackMute(trackId: string, fallbackMuted: boolean): boolean {
    const state = getTrackStoreState();
    if (!state) {
        return fallbackMuted;
    }
    const liveStripTrackIds = collectLiveStripTrackIds(state.tracks);
    const result = calculateSoloLogic({
        tracks: state.tracks,
        soloMode: soloModeStore.value?.soloMode ?? 'sip',
        savedGains: new Map(),
        liveStripTrackIds,
    });
    const muteAction = result.actions.find((action) => action.type === 'setMute' && action.trackId === trackId);
    return muteAction?.type === 'setMute' ? muteAction.muted : fallbackMuted;
}

export function disableTrack(trackId: string, disabled: boolean): void {
    const track = getTrackById(trackId);
    updateTrack(trackId, (time) => ({ ...time, disabled }));

    if (disabled) {
        engineSetTrackMute(trackId, true);
    } else {
        const resolvedMute = resolveEnabledTrackMute(trackId, track?.muted ?? false);
        engineSetTrackMute(trackId, resolvedMute);
    }
}
