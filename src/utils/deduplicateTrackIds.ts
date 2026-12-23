type ClipWithTrackId = {
    trackId: string;
};

type AlternativeWithClips = {
    clips: readonly ClipWithTrackId[];
};

type TrackWithId = {
    id: string;
    clips?: readonly ClipWithTrackId[];
    alternatives?: readonly AlternativeWithClips[];
};

function hasDuplicateTrackIds(tracks: readonly TrackWithId[]): boolean {
    const seen = new Set<string>();
    for (const track of tracks) {
        if (seen.has(track.id)) {
            return true;
        }
        seen.add(track.id);
    }
    return false;
}

function retagClips<TClip extends ClipWithTrackId>(
    clips: readonly TClip[],
    oldId: string,
    nextId: string
): readonly TClip[] {
    const mapped = clips.map((clip) => (clip.trackId === oldId ? { ...clip, trackId: nextId } : clip));
    return mapped.some((clip, index) => clip !== clips[index]) ? mapped : clips;
}

function retagAlternatives<TAlternative extends AlternativeWithClips>(
    alternatives: readonly TAlternative[],
    oldId: string,
    nextId: string
): readonly TAlternative[] {
    const mapped = alternatives.map((alternative) => {
        const nextClips = retagClips(alternative.clips, oldId, nextId);
        return nextClips === alternative.clips ? alternative : { ...alternative, clips: nextClips };
    });
    return mapped.some((alternative, index) => alternative !== alternatives[index]) ? mapped : alternatives;
}

function nextUniqueTrackId(oldId: string, used: Set<string>): string {
    let suffix = 2;
    let candidate = `${oldId}-dup-${String(suffix)}`;
    while (used.has(candidate)) {
        suffix += 1;
        candidate = `${oldId}-dup-${String(suffix)}`;
    }
    return candidate;
}

/**
 * Returns tracks with unique `id` values by keeping the first occurrence of
 * each id untouched and renaming later duplicates to `${id}-dup-2`, `${id}-dup-3`,
 * and so on (skipping ids already present anywhere in the list). Clips on a
 * renamed track whose `trackId` matched the old id are updated to the new id.
 * Returns the input array unchanged when every track id is already unique.
 */
export function deduplicateTrackIds<TTrack extends TrackWithId>(tracks: TTrack[]): TTrack[] {
    if (!hasDuplicateTrackIds(tracks)) {
        return tracks;
    }

    const used = new Set(tracks.map((track) => track.id));
    const assigned = new Set<string>();

    return tracks.map((track) => {
        const oldId = track.id;
        if (!assigned.has(oldId)) {
            assigned.add(oldId);
            return track;
        }

        const nextId = nextUniqueTrackId(oldId, used);
        used.add(nextId);
        assigned.add(nextId);

        const nextTrack = { ...track, id: nextId };
        if (track.clips !== undefined) {
            nextTrack.clips = retagClips(track.clips, oldId, nextId);
        }
        if (track.alternatives !== undefined) {
            nextTrack.alternatives = retagAlternatives(track.alternatives, oldId, nextId);
        }
        return nextTrack;
    });
}
