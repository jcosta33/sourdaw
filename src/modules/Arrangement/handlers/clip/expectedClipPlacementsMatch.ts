import { getTrackStoreState } from '../../useCases/getTrackStoreState';

export type ExpectedClipPlacement = {
    readonly clipId: string;
    readonly trackId: string;
    readonly startBeat: number;
    readonly endBeat: number;
};

/**
 * Verifies every captured post-action clip placement against the live track store
 * before an undo replay mutates any clip or track state.
 */
export function expectedClipPlacementsMatch(expectedPlacements: readonly ExpectedClipPlacement[]): boolean {
    const tracks = getTrackStoreState()?.tracks ?? [];
    return expectedPlacements.every((expected) => {
        const track = tracks.find((candidate) => candidate.id === expected.trackId);
        const clip = track?.clips.find((candidate) => candidate.id === expected.clipId);
        return (
            clip !== undefined &&
            Object.is(clip.startBeat, expected.startBeat) &&
            Object.is(clip.endBeat, expected.endBeat)
        );
    });
}
