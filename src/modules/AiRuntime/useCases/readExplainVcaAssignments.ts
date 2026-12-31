import { deriveVcaMultiplier, findActiveVcaTrack, trackStore } from '#/modules/Arrangement/stores';

import { type ProjectContext } from '../models/ProjectContext';

import { MAX_CONTEXT_TARGETS } from './buildAgentContext/contextValues';

export function readExplainVcaAssignments(context: ProjectContext) {
    const tracks = trackStore.value?.tracks ?? [];
    const selectedTrackId = context.selectedTrackId;
    const visibleIds = new Set(context.tracks.slice(0, MAX_CONTEXT_TARGETS).map((track) => track.id));
    if (selectedTrackId !== null) {
        visibleIds.add(selectedTrackId);
    }
    const candidates = tracks
        .filter((track) => visibleIds.has(track.id) && track.vcaGroupId)
        .sort((left, right) => Number(right.id === selectedTrackId) - Number(left.id === selectedTrackId))
        .slice(0, MAX_CONTEXT_TARGETS);

    return candidates.map((track) => {
        const activeVca = findActiveVcaTrack(track.vcaGroupId, tracks);
        const multiplier = deriveVcaMultiplier({ vcaGroupId: track.vcaGroupId, tracks });
        const active = activeVca ? { id: activeVca.id, name: activeVca.name, multiplier } : null;

        return {
            trackId: track.id,
            trackName: track.name,
            ownGain: track.gain,
            vcaTrackId: track.vcaGroupId ?? null,
            activeVca: active,
            effectiveGain: track.gain * multiplier,
        };
    });
}
