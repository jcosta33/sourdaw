import { deriveVcaMultiplier, getVcaGroupsState, trackStore } from '#/modules/Arrangement/stores';
import { setTrackVcaMultiplier as engineSetTrackVcaMultiplier } from '#/modules/AudioEngine/useCases';

type ReconcileVcaRuntimeGainInput = {
    groupIds: readonly string[];
    trackIds: readonly string[];
};

export function reconcileVcaRuntimeGain({ groupIds, trackIds }: ReconcileVcaRuntimeGainInput): void {
    const targetGroupIds = new Set(groupIds);
    const targetTrackIds = new Set(trackIds);
    if (targetGroupIds.size === 0 && targetTrackIds.size === 0) {
        return;
    }

    const tracks = trackStore.value?.tracks ?? [];
    const groups = getVcaGroupsState();

    for (const track of tracks) {
        if (track.kind === 'vca') {
            continue;
        }
        const targetsCurrentGroup = track.vcaGroupId ? targetGroupIds.has(track.vcaGroupId) : false;
        if (!targetTrackIds.has(track.id) && !targetsCurrentGroup) {
            continue;
        }
        const vcaMultiplier = deriveVcaMultiplier({
            vcaGroupId: track.vcaGroupId,
            groups,
            tracks,
        });
        engineSetTrackVcaMultiplier(track.id, vcaMultiplier);
    }
}
