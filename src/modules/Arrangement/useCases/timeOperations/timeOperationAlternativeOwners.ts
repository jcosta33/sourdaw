import { type Clip, type Track } from '../../models/Track';
import { getHeldClips } from '../../models/TrackAlternativeClips';
import { type TrackState } from '../../repositories/track/getTrackState';
import { createClipWriteTargetIndex } from '../../stores/resolveEligibleClipWriteTarget';

export type TimeOperationOwner = {
    id: string;
    source: Track;
    clips: readonly {
        id: string;
        source: Clip;
    }[];
    acceptsClipUpdate: boolean;
};

export type TimeOperationClipCollection = {
    trackId: string;
    clips: readonly Clip[];
};

type AlternativeBucket = {
    trackIndex: number;
    alternativeIndex: number | null;
    owner: TimeOperationOwner;
};

type AlternativeBucketProjection = {
    owners: readonly TimeOperationOwner[];
    buckets: readonly AlternativeBucket[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasValidAlternatives(track: Track): boolean {
    const alternatives: unknown = track.alternatives;
    const activeAlternativeId: unknown = track.activeAlternativeId;
    if (!Array.isArray(alternatives) || typeof activeAlternativeId !== 'string' || activeAlternativeId.length === 0) {
        return false;
    }

    const alternativeIds = new Set<string>();
    let activeMatches = 0;
    for (const candidate of alternatives) {
        if (!isRecord(candidate)) {
            return false;
        }
        const id: unknown = candidate.id;
        const clips: unknown = candidate.clips;
        if (typeof id !== 'string' || id.length === 0 || !Array.isArray(clips) || alternativeIds.has(id)) {
            return false;
        }
        alternativeIds.add(id);
        if (id === activeAlternativeId) {
            activeMatches += 1;
        }
    }
    return activeMatches === 1;
}

function collectOwnedClips(
    clips: readonly Clip[],
    trackId: string,
    usedClipIds: Set<string>
): TimeOperationOwner['clips'] | null {
    const runtimeClips: unknown = clips;
    if (!Array.isArray(runtimeClips)) {
        return null;
    }
    const owned: { id: string; source: Clip }[] = [];
    for (const candidate of clips) {
        const runtimeCandidate: unknown = candidate;
        if (!isRecord(runtimeCandidate)) {
            return null;
        }
        const id: unknown = runtimeCandidate.id;
        const clipTrackId: unknown = runtimeCandidate.trackId;
        if (typeof id !== 'string' || id.length === 0 || clipTrackId !== trackId || usedClipIds.has(id)) {
            return null;
        }
        usedClipIds.add(id);
        owned.push({ id, source: candidate });
    }
    return owned;
}

/**
 * The owners a global time edit judges: every clip the track holds, with the active
 * alternative read from `track.clips` and each inactive alternative's stored clips.
 * The active alternative's stored copy is stale and never enters this view.
 */
function normalizeTimeOperationOwners(state: TrackState): readonly TimeOperationOwner[] | null {
    const normalized = createClipWriteTargetIndex(state);
    if (normalized.status !== 'valid') {
        return null;
    }

    const usedClipIds = new Set<string>();
    for (const owner of normalized.tracks) {
        for (const clip of owner.clips) {
            usedClipIds.add(clip.id);
        }
    }

    const owners: TimeOperationOwner[] = [];
    for (const normalizedOwner of normalized.tracks) {
        const track = normalizedOwner.source;
        if (!hasValidAlternatives(track)) {
            return null;
        }
        const clips: { id: string; source: Clip }[] = [...normalizedOwner.clips];
        for (const alternative of track.alternatives) {
            if (alternative.id === track.activeAlternativeId) {
                continue;
            }
            const inactiveClips = collectOwnedClips(alternative.clips, track.id, usedClipIds);
            if (!inactiveClips) {
                return null;
            }
            clips.push(...inactiveClips);
        }
        owners.push({
            id: normalizedOwner.id,
            source: track,
            clips,
            acceptsClipUpdate: normalizedOwner.acceptsClipUpdate,
        });
    }
    return owners;
}

function projectAlternativeBuckets(owners: readonly TimeOperationOwner[]): AlternativeBucketProjection {
    const buckets: AlternativeBucket[] = [];
    const bucketOwners: TimeOperationOwner[] = [];
    for (const [trackIndex, owner] of owners.entries()) {
        const track = owner.source;
        const activeOwner: TimeOperationOwner = {
            id: owner.id,
            source: { ...track, clips: track.clips },
            clips: track.clips.map((clip) => ({ id: clip.id, source: clip })),
            acceptsClipUpdate: owner.acceptsClipUpdate,
        };
        buckets.push({ trackIndex, alternativeIndex: null, owner: activeOwner });
        bucketOwners.push(activeOwner);
        for (const [alternativeIndex, alternative] of track.alternatives.entries()) {
            if (alternative.id === track.activeAlternativeId) {
                continue;
            }
            const inactiveOwner: TimeOperationOwner = {
                id: owner.id,
                source: { ...track, clips: alternative.clips },
                clips: alternative.clips.map((clip) => ({ id: clip.id, source: clip })),
                acceptsClipUpdate: owner.acceptsClipUpdate,
            };
            buckets.push({ trackIndex, alternativeIndex, owner: inactiveOwner });
            bucketOwners.push(inactiveOwner);
        }
    }
    return { owners: bucketOwners, buckets };
}

function composeAlternativeBuckets(
    originalTracks: readonly Track[],
    buckets: readonly AlternativeBucket[],
    transformedTracks: readonly Track[]
): Track[] | null {
    if (transformedTracks.length !== buckets.length) {
        return null;
    }
    const composed = [...originalTracks];
    const built = new Map<number, Track>();
    for (let index = 0; index < buckets.length; index += 1) {
        const bucket = buckets[index];
        const transformed = transformedTracks[index];
        if (!bucket || !transformed) {
            return null;
        }
        if (transformed.clips === bucket.owner.source.clips) {
            continue;
        }
        let track = built.get(bucket.trackIndex);
        if (!track) {
            const original = originalTracks[bucket.trackIndex];
            if (!original) {
                return null;
            }
            track = { ...original, alternatives: [...original.alternatives] };
            built.set(bucket.trackIndex, track);
            composed[bucket.trackIndex] = track;
        }
        if (bucket.alternativeIndex === null) {
            track.clips = transformed.clips;
            continue;
        }
        const originalAlternative = track.alternatives[bucket.alternativeIndex];
        if (!originalAlternative) {
            return null;
        }
        track.alternatives[bucket.alternativeIndex] = { ...originalAlternative, clips: transformed.clips };
    }
    return composed;
}

/**
 * Apply the existing active-clip geometry to each held bucket (the active clips and
 * every inactive alternative's clips) and rebuild the original tracks from the
 * transformed buckets. Each inactive alternative keeps its position and id, and the
 * active alternative's stale stored copy is never rewritten.
 */
function runAlternativeBucketGeometry<TResult extends { state: TrackState }>(input: {
    state: TrackState;
    owners: readonly TimeOperationOwner[];
    run: (bucketOwners: readonly TimeOperationOwner[]) => TResult | null;
}): TResult | null {
    const projection = projectAlternativeBuckets(input.owners);
    const result = input.run(projection.owners);
    if (!result) {
        return null;
    }
    if (result.state === input.state) {
        return result;
    }
    const tracks = composeAlternativeBuckets(
        input.owners.map((owner) => owner.source),
        projection.buckets,
        result.state.tracks
    );
    if (!tracks) {
        return null;
    }
    return { ...result, state: { ...result.state, tracks } };
}

function collectTrackStateClipIds(state: TrackState): ReadonlySet<string> {
    const clipIds = new Set<string>();
    for (const track of state.tracks) {
        for (const clip of getHeldClips(track)) {
            clipIds.add(clip.id);
        }
    }
    return clipIds;
}

function collectExistingClipIds(owners: readonly TimeOperationOwner[]): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const owner of owners) {
        for (const clip of owner.clips) {
            ids.add(clip.id);
        }
    }
    return ids;
}

function claimSourceClips(available: Map<string, Clip>, clips: readonly Clip[]): readonly Clip[] {
    const claimed: Clip[] = [];
    for (const clip of clips) {
        const source = available.get(clip.id);
        if (source !== undefined) {
            claimed.push(source);
            available.delete(clip.id);
        }
    }
    return claimed;
}

function collectSourceClipCollections(
    owners: readonly Pick<TimeOperationOwner, 'id' | 'source' | 'clips'>[]
): readonly TimeOperationClipCollection[] {
    const collections: TimeOperationClipCollection[] = [];
    for (const owner of owners) {
        const available = new Map(owner.clips.map((clip) => [clip.id, clip.source]));

        const activeClips = claimSourceClips(available, owner.source.clips);
        if (activeClips.length > 0) {
            collections.push({ trackId: owner.id, clips: activeClips });
        }
        for (const alternative of owner.source.alternatives) {
            if (alternative.id === owner.source.activeAlternativeId) {
                continue;
            }
            const clips = claimSourceClips(available, alternative.clips);
            if (clips.length > 0) {
                collections.push({ trackId: owner.id, clips });
            }
        }
        if (available.size > 0) {
            collections.push({
                trackId: owner.id,
                clips: owner.clips.filter((clip) => available.has(clip.id)).map((clip) => clip.source),
            });
        }
    }
    return collections;
}

export const timeOperationAlternativeOwners = {
    normalizeTimeOperationOwners,
    runAlternativeBucketGeometry,
    collectTrackStateClipIds,
    collectExistingClipIds,
    collectSourceClipCollections,
};
