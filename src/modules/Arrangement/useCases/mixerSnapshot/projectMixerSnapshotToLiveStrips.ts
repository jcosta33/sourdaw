import {
    hostsPadOutputs,
    projectTrackFaderWithAdjustmentLayers,
    setTrackGain,
    setTrackMute,
    setTrackPan,
    setTrackVcaMultiplier,
} from '#/modules/AudioEngine/useCases';

import { shouldCreateLiveTrackStrip } from '../../stores/trackEligibility';
import { deriveVcaMultiplier } from '../../stores/vcaGroupStore';
import { getTrackStoreState } from '../getTrackStoreState';
import { applySoloLogic } from '../toggleTrackState/applySoloLogic';

export function projectMixerSnapshotToLiveStrips(trackIds: ReadonlySet<string>): void {
    const tracks = getTrackStoreState()?.tracks;
    if (!tracks) {
        return;
    }

    for (const track of tracks) {
        if (!shouldCreateLiveTrackStrip(track, hostsPadOutputs)) {
            continue;
        }
        if (trackIds.has(track.id)) {
            setTrackGain(track.id, projectTrackFaderWithAdjustmentLayers(track.id, 'gain', track.gain));
            setTrackPan(track.id, projectTrackFaderWithAdjustmentLayers(track.id, 'pan', track.pan));
            if (track.kind === 'master') {
                setTrackMute(track.id, track.muted);
            }
        }
        if (track.vcaGroupId && trackIds.has(track.vcaGroupId)) {
            setTrackVcaMultiplier(track.id, deriveVcaMultiplier({ vcaGroupId: track.vcaGroupId, tracks }));
        }
    }

    applySoloLogic({ refreshSavedGainsFor: trackIds });
}
