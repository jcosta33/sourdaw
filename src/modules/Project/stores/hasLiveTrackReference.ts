import { type ArrangementStoreState } from './arrangementStore';

export function hasLiveTrackReference(
    trackId: string,
    tracks: readonly { id: string }[] | undefined,
    state: ArrangementStoreState | null | undefined
): boolean {
    if (tracks?.some((track) => track.id === trackId)) {
        return true;
    }
    if (!state) {
        return false;
    }
    return state.arrangements.some(
        (arrangement) =>
            arrangement.id !== state.activeArrangementId &&
            arrangement.tracks.tracks.some((track) => track.id === trackId)
    );
}
