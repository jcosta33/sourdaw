import { setTrackVcaMultiplier as engineSetTrackVcaMultiplier } from '#/modules/AudioEngine/useCases';

import { getTrackById } from '../../repositories/track/getTrackById';
import { updateTrack } from '../../repositories/track/updateTrack';
import { trackStore } from '../../stores/trackStore';
import { deriveVcaMultiplier, getVcaGroupsState } from '../../stores/vcaGroupStore';
import { applySoloLogic } from '../toggleTrackState/applySoloLogic';

type SetTrackVcaResult = { ok: true; changed: boolean } | { ok: false; reason: string };

export function setTrackVca(trackId: string, vcaTrackId: string | null): SetTrackVcaResult {
    const track = getTrackById(trackId);
    if (!track) {
        return { ok: false, reason: 'Track not found' };
    }
    if (track.kind === 'vca') {
        return { ok: false, reason: 'VCA tracks cannot be assigned to another VCA track' };
    }
    if (track.kind === 'master') {
        return { ok: false, reason: 'Master track cannot be assigned to a VCA track' };
    }
    if (vcaTrackId === trackId) {
        return { ok: false, reason: 'A track cannot be assigned to itself as a VCA' };
    }
    if (vcaTrackId !== null) {
        const target = getTrackById(vcaTrackId);
        if (!target || target.kind !== 'vca') {
            return { ok: false, reason: 'VCA assignment target must be a VCA track' };
        }
    }
    if ((track.vcaGroupId ?? null) === vcaTrackId) {
        return { ok: true, changed: false };
    }
    updateTrack(trackId, (current) => ({ ...current, vcaGroupId: vcaTrackId }));
    engineSetTrackVcaMultiplier(
        trackId,
        deriveVcaMultiplier({
            vcaGroupId: vcaTrackId,
            groups: getVcaGroupsState(),
            tracks: trackStore.value?.tracks,
        })
    );
    applySoloLogic();
    return { ok: true, changed: true };
}
