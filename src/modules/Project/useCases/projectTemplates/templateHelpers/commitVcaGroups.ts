import { normalizeTrack, setTrackState } from '#/modules/Arrangement/useCases';

import type { Track } from '#/modules/Arrangement/stores';
import type { VcaGroupHandle } from './createVca';

type CommitVcaGroupsInput = {
    handles: readonly VcaGroupHandle[];
    tracks: readonly Track[];
    selectedTrackId: string | null;
};

export function commitVcaGroups(input: CommitVcaGroupsInput): Track[] {
    const vcaIds = new Set<string>();
    for (const handle of input.handles) {
        if (vcaIds.has(handle.id)) {
            throw new Error(`Duplicate VCA track id: ${handle.id}`);
        }
        vcaIds.add(handle.id);
    }

    const eligibleTrackIds = new Set(
        input.tracks.filter((track) => track.kind !== 'vca' && track.kind !== 'master').map((track) => track.id)
    );
    const ownerByTrackId = new Map<string, string>();
    const vcaTracks: Track[] = [];

    for (const handle of input.handles) {
        for (const trackId of handle.memberTrackIds) {
            if (!eligibleTrackIds.has(trackId) || ownerByTrackId.has(trackId)) {
                continue;
            }
            ownerByTrackId.set(trackId, handle.id);
        }

        const defaultAlternativeId = `${handle.id}-alt-default`;
        const trackInput: Parameters<typeof normalizeTrack>[0] = {
            id: handle.id,
            name: handle.name,
            kind: 'vca',
            gain: handle.gain,
            muted: handle.muted,
            soloed: handle.soloed,
            activeAlternativeId: defaultAlternativeId,
            alternatives: [{ id: defaultAlternativeId, name: 'Alternative 1', clips: [] }],
        };
        if (handle.color) {
            trackInput.color = handle.color;
        }
        vcaTracks.push(normalizeTrack(trackInput));
    }

    const assignedTracks = input.tracks.map((track) => {
        const assignedVcaId = ownerByTrackId.get(track.id);
        if (assignedVcaId === undefined) {
            return track;
        }
        return { ...track, vcaGroupId: assignedVcaId };
    });

    const committedTracks = [...assignedTracks, ...vcaTracks];
    setTrackState({
        tracks: committedTracks,
        selectedTrackId: input.selectedTrackId,
    });
    return committedTracks;
}
