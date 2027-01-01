import { getTrackState } from '../../repositories/track/getTrackState';
import { setTrackState } from '../../repositories/track/setTrackState';

export function ungroupTracks(groupId: string): boolean {
    const state = getTrackState();
    if (!state) {
        return false;
    }

    const folder = state.tracks.find((track) => track.id === groupId && track.kind === 'folder');
    if (folder) {
        if (folder.devices.length > 0 || folder.clips.length > 0) {
            return false;
        }
        const hasIncomingRouting = state.tracks.some(
            (track) =>
                track.id !== folder.id &&
                (track.outputId === folder.id || track.sends.some((send) => send.busId === folder.id))
        );
        if (hasIncomingRouting) {
            return false;
        }
        const firstDirectChild = state.tracks.find((track) => track.parentId === folder.id);
        const nextTracks = state.tracks
            .filter((track) => track.id !== folder.id)
            .map((track) => {
                if (track.parentId !== folder.id) {
                    return track;
                }
                return {
                    ...track,
                    parentId: folder.parentId,
                    groupId: track.groupId === groupId ? null : track.groupId,
                };
            });
        const nextSelectedTrackId =
            state.selectedTrackId === folder.id ? (firstDirectChild?.id ?? null) : state.selectedTrackId;
        setTrackState({ ...state, tracks: nextTracks, selectedTrackId: nextSelectedTrackId });
        return true;
    }

    const hasLegacyMember = state.tracks.some((track) => track.groupId === groupId);
    if (!hasLegacyMember) {
        return false;
    }
    const nextTracks = state.tracks.map((track) => (track.groupId === groupId ? { ...track, groupId: null } : track));
    setTrackState({ ...state, tracks: nextTracks });
    return true;
}
