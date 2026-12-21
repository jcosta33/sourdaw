import { getTrackStoreState } from '../useCases/getTrackStoreState';

type ShadowTrackClip = { readonly id: string };
type ShadowTrackAlternative = { readonly id: string; readonly clips: readonly ShadowTrackClip[] };

export type ShadowTrack = {
    readonly id: string;
    readonly activeAlternativeId: string;
    readonly clips: readonly ShadowTrackClip[];
    readonly alternatives: readonly ShadowTrackAlternative[];
};

export type AlternativeSnapshotWithClips = {
    readonly id: string;
    readonly clips: readonly { readonly id: string }[];
};

export function hasAlternativeSnapshotClips(alternative: {
    readonly id: string;
}): alternative is AlternativeSnapshotWithClips {
    return 'clips' in alternative && Array.isArray(alternative.clips);
}

export type AlternativeStateSnapshot = {
    readonly alternatives: readonly { readonly id: string }[];
    readonly activeAlternativeId: string | null;
    readonly clips: readonly { readonly id: string }[];
};

export function shadowTrackFromTrack(track: ShadowTrack): ShadowTrack {
    return {
        id: track.id,
        activeAlternativeId: track.activeAlternativeId,
        clips: track.clips,
        alternatives: track.alternatives.map((alternative) => ({
            id: alternative.id,
            clips: alternative.clips,
        })),
    };
}

export function shadowTrackFor(shadowTracks: Map<string, ShadowTrack>, trackId: string): ShadowTrack | undefined {
    const shadow = shadowTracks.get(trackId);
    if (shadow !== undefined) {
        return shadow;
    }
    const live = getTrackStoreState()?.tracks.find((track) => track.id === trackId);
    if (live === undefined) {
        return undefined;
    }
    const snapshot = shadowTrackFromTrack(live);
    shadowTracks.set(trackId, snapshot);
    return snapshot;
}

export function setShadowTrackFromSnapshot(
    shadowTracks: Map<string, ShadowTrack>,
    trackId: string,
    snapshot: AlternativeStateSnapshot
): void {
    shadowTracks.set(trackId, {
        id: trackId,
        activeAlternativeId: snapshot.activeAlternativeId ?? '',
        clips: snapshot.clips,
        alternatives: snapshot.alternatives.map((alternative) => ({
            id: alternative.id,
            clips: hasAlternativeSnapshotClips(alternative) ? alternative.clips : [],
        })),
    });
}

export function replaceShadowClips(
    shadowTracks: Map<string, ShadowTrack>,
    trackId: string,
    expectedClips: readonly { readonly id: string }[],
    replacementClips: readonly { readonly id: string }[]
): void {
    const track = shadowTrackFor(shadowTracks, trackId);
    if (track === undefined) {
        return;
    }
    const removedIds = new Set(expectedClips.map((clip) => clip.id));
    const clips = track.clips.filter((clip) => !removedIds.has(clip.id));
    const presentIds = new Set(clips.map((clip) => clip.id));
    for (const clip of replacementClips) {
        if (!presentIds.has(clip.id)) {
            clips.push({ id: clip.id });
            presentIds.add(clip.id);
        }
    }
    shadowTracks.set(trackId, { ...track, clips });
}

export function addShadowClip(
    shadowTracks: Map<string, ShadowTrack>,
    trackId: string,
    clipId: string | undefined
): void {
    if (clipId === undefined) {
        return;
    }
    const track = shadowTrackFor(shadowTracks, trackId);
    if (track === undefined) {
        return;
    }
    shadowTracks.set(trackId, { ...track, clips: [...track.clips, { id: clipId }] });
}

export function shadowTrackContainingClip(
    shadowTracks: Map<string, ShadowTrack>,
    clipIds: readonly string[]
): ShadowTrack | undefined {
    for (const track of shadowTracks.values()) {
        if (track.clips.some((clip) => clipIds.includes(clip.id))) {
            return track;
        }
    }
    const live = getTrackStoreState()?.tracks.find((track) => track.clips.some((clip) => clipIds.includes(clip.id)));
    if (live === undefined) {
        return undefined;
    }
    const snapshot = shadowTrackFromTrack(live);
    shadowTracks.set(live.id, snapshot);
    return snapshot;
}
