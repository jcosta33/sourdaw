type ClipWithTrackId = {
    trackId: string;
};

type AlternativeWithClips = {
    id?: string;
    clips: readonly ClipWithTrackId[];
};

type TrackWithId = {
    id: string;
    activeAlternativeId?: string;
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

function collectAlternativeIds(tracks: readonly TrackWithId[]): Set<string> {
    const used = new Set<string>();
    for (const track of tracks) {
        if (track.alternatives === undefined) {
            continue;
        }
        for (const alternative of track.alternatives) {
            if (typeof alternative.id === 'string') {
                used.add(alternative.id);
            }
        }
    }
    return used;
}

function retagClips<TClip extends ClipWithTrackId>(
    clips: readonly TClip[],
    oldId: string,
    nextId: string
): readonly TClip[] {
    if (oldId === nextId) {
        return clips;
    }
    const mapped = clips.map((clip) => (clip.trackId === oldId ? { ...clip, trackId: nextId } : clip));
    return mapped.some((clip, index) => clip !== clips[index]) ? mapped : clips;
}

function nextUniqueId(baseId: string, used: Set<string>): string {
    let suffix = 2;
    let candidate = `${baseId}-dup-${String(suffix)}`;
    while (used.has(candidate)) {
        suffix += 1;
        candidate = `${baseId}-dup-${String(suffix)}`;
    }
    return candidate;
}

function normalizeTrackAlternatives<TAlternative extends AlternativeWithClips>(input: {
    alternatives: readonly TAlternative[];
    oldId: string;
    nextId: string;
    usedAltIds: Set<string>;
    assignedAltIds: Set<string>;
}): { alternatives: readonly TAlternative[]; renamedAltIds: Map<string, string> } {
    const { alternatives, oldId, nextId, usedAltIds, assignedAltIds } = input;
    const renamedAltIds = new Map<string, string>();
    const mapped = alternatives.map((alternative) => {
        const nextClips = retagClips(alternative.clips, oldId, nextId);
        let nextAltId = alternative.id;
        if (typeof alternative.id === 'string') {
            if (assignedAltIds.has(alternative.id)) {
                nextAltId = nextUniqueId(alternative.id, usedAltIds);
                usedAltIds.add(nextAltId);
                assignedAltIds.add(nextAltId);
                renamedAltIds.set(alternative.id, nextAltId);
            } else {
                assignedAltIds.add(alternative.id);
            }
        }
        const clipsChanged = nextClips !== alternative.clips;
        const idChanged = nextAltId !== alternative.id;
        if (!clipsChanged && !idChanged) {
            return alternative;
        }
        const updated = { ...alternative, clips: nextClips };
        if (idChanged && typeof nextAltId === 'string') {
            updated.id = nextAltId;
        }
        return updated;
    });
    return {
        alternatives: mapped.some((alternative, index) => alternative !== alternatives[index]) ? mapped : alternatives,
        renamedAltIds,
    };
}

function resolveNextActiveAlternativeId(
    activeAlternativeId: string | undefined,
    renamedAltIds: Map<string, string>
): string | undefined {
    if (typeof activeAlternativeId !== 'string') {
        return activeAlternativeId;
    }
    return renamedAltIds.get(activeAlternativeId) ?? activeAlternativeId;
}

function applyDeduplicatedTrackFields<TTrack extends TrackWithId>(input: {
    track: TTrack;
    nextId: string;
    nextClips: readonly ClipWithTrackId[] | undefined;
    nextAlternatives: readonly AlternativeWithClips[] | undefined;
    nextActiveAltId: string | undefined;
}): TTrack {
    const { track, nextId, nextClips, nextAlternatives, nextActiveAltId } = input;
    const nextTrack = { ...track, id: nextId };
    if (nextClips !== undefined) {
        nextTrack.clips = nextClips;
    }
    if (nextAlternatives !== undefined) {
        nextTrack.alternatives = nextAlternatives;
    }
    if (nextActiveAltId !== undefined) {
        nextTrack.activeAlternativeId = nextActiveAltId;
    }
    return nextTrack;
}

function normalizeOptionalAlternatives<TTrack extends TrackWithId>(input: {
    track: TTrack;
    oldId: string;
    nextId: string;
    usedAltIds: Set<string>;
    assignedAltIds: Set<string>;
}): { nextAlternatives: TTrack['alternatives']; nextActiveAltId: string | undefined } {
    const { track, oldId, nextId, usedAltIds, assignedAltIds } = input;
    if (track.alternatives === undefined) {
        return { nextAlternatives: undefined, nextActiveAltId: track.activeAlternativeId };
    }
    const normalized = normalizeTrackAlternatives({
        alternatives: track.alternatives,
        oldId,
        nextId,
        usedAltIds,
        assignedAltIds,
    });
    return {
        nextAlternatives: normalized.alternatives,
        nextActiveAltId: resolveNextActiveAlternativeId(track.activeAlternativeId, normalized.renamedAltIds),
    };
}

/**
 * Returns tracks with unique `id` values by keeping the first occurrence of
 * each id untouched and renaming later duplicates to `${id}-dup-2`, `${id}-dup-3`,
 * and so on (skipping ids already present anywhere in the list). Clips on a
 * renamed track whose `trackId` matched the old id are updated to the new id,
 * and colliding `alternatives[].id` / `activeAlternativeId` entries are
 * reminted with the same collision-free suffix scheme.
 * Returns the input array unchanged when every track id is already unique.
 */
export function deduplicateTrackIds<TTrack extends TrackWithId>(tracks: TTrack[]): TTrack[] {
    if (!hasDuplicateTrackIds(tracks)) {
        return tracks;
    }

    const used = new Set(tracks.map((track) => track.id));
    const assigned = new Set<string>();
    const usedAltIds = collectAlternativeIds(tracks);
    const assignedAltIds = new Set<string>();

    return tracks.map((track) => {
        const oldId = track.id;
        const isDuplicateTrackId = assigned.has(oldId);
        const nextId = isDuplicateTrackId ? nextUniqueId(oldId, used) : oldId;
        used.add(nextId);
        assigned.add(nextId);

        const nextClips = track.clips === undefined ? undefined : retagClips(track.clips, oldId, nextId);
        const { nextAlternatives, nextActiveAltId } = normalizeOptionalAlternatives({
            track,
            oldId,
            nextId,
            usedAltIds,
            assignedAltIds,
        });

        if (
            !isDuplicateTrackId &&
            nextClips === track.clips &&
            nextAlternatives === track.alternatives &&
            nextActiveAltId === track.activeAlternativeId
        ) {
            return track;
        }

        return applyDeduplicatedTrackFields({
            track,
            nextId,
            nextClips,
            nextAlternatives,
            nextActiveAltId,
        });
    });
}
