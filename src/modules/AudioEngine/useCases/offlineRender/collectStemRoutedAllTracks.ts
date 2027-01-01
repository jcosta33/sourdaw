import { resolveMidiOutputDestinationTrack } from '#/utils/midiOutputRouting';

import type { Track } from '#/modules/Arrangement/stores';

function markUpstreamRoutedTracks(
    candidate: Track,
    allProjectTracks: readonly Track[],
    groupedIds: ReadonlySet<string>,
    neededIds: Set<string>
): void {
    if (!candidate.midiOutputTrackId || groupedIds.has(candidate.id)) {
        return;
    }
    const resolved = resolveMidiOutputDestinationTrack(allProjectTracks, candidate);
    if (!resolved || !groupedIds.has(resolved.id)) {
        return;
    }
    let currentId: string | null | undefined = candidate.id;
    while (currentId && !groupedIds.has(currentId) && !neededIds.has(currentId)) {
        neededIds.add(currentId);
        currentId = allProjectTracks.find((hop) => hop.id === currentId)?.midiOutputTrackId;
    }
}

export function collectStemRoutedAllTracks(
    groupedTopology: readonly Track[],
    allProjectTracks: readonly Track[]
): Track[] {
    const groupedIds = new Set(groupedTopology.map((candidate) => candidate.id));
    const neededIds = new Set<string>();
    for (const candidate of allProjectTracks) {
        markUpstreamRoutedTracks(candidate, allProjectTracks, groupedIds, neededIds);
    }
    if (neededIds.size === 0) {
        return [...groupedTopology];
    }
    return [
        ...groupedTopology,
        ...allProjectTracks.filter((candidate) => !groupedIds.has(candidate.id) && neededIds.has(candidate.id)),
    ];
}
