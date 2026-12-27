type ClipLike = { id?: unknown };
type AlternativeLike = { id?: unknown; clips?: readonly ClipLike[] };
type TrackWithClips = {
    id?: unknown;
    activeAlternativeId?: unknown;
    clips?: readonly ClipLike[];
    alternatives?: readonly AlternativeLike[];
};

export type FindDuplicateHeldClipResolutionsOptions = {
    isEligibleTrack?: (track: unknown) => boolean;
    isEligibleAlternative?: (alternative: unknown) => boolean;
    isEligibleClip?: (clip: unknown) => boolean;
};

export type DuplicateHeldClipRemoval = {
    trackIndex: number;
    alternativeIndex: number;
    clipIndex: number;
    clipId: string;
    trackId: string;
    alternativeId: string;
};

export type DuplicateHeldClipResolutions = {
    removals: DuplicateHeldClipRemoval[];
    winnerTrackIdByClipId: Map<string, string>;
};

type HeldClipOccurrence = DuplicateHeldClipRemoval & { isInactive: boolean };

type CollectContext = {
    isEligibleAlternative?: (alternative: unknown) => boolean;
    isEligibleClip?: (clip: unknown) => boolean;
    byClipId: Map<string, HeldClipOccurrence[]>;
    duplicateClipIds: Set<string>;
};

function isObjectRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function compareStrings(left: string, right: string): number {
    if (left < right) {
        return -1;
    }
    if (left > right) {
        return 1;
    }
    return 0;
}

/**
 * Total order over held clip occurrences, independent of merge order, actor IDs,
 * and track/alternative array order so every peer settles to the same winner:
 * live `track.clips` beats inactive `alternative.clips`, then smallest
 * `trackId`, `trackIndex`, `alternativeId`, `alternativeIndex`, `clipIndex`.
 */
function compareOccurrences(left: HeldClipOccurrence, right: HeldClipOccurrence): number {
    if (left.isInactive !== right.isInactive) {
        return left.isInactive ? 1 : -1;
    }
    return (
        compareStrings(left.trackId, right.trackId) ||
        left.trackIndex - right.trackIndex ||
        compareStrings(left.alternativeId, right.alternativeId) ||
        left.alternativeIndex - right.alternativeIndex ||
        left.clipIndex - right.clipIndex
    );
}

function collectList(
    clips: unknown,
    meta: Omit<HeldClipOccurrence, 'clipIndex' | 'clipId'>,
    context: CollectContext
): void {
    if (!Array.isArray(clips)) {
        return;
    }
    for (let clipIndex = 0; clipIndex < clips.length; clipIndex += 1) {
        const clip: unknown = clips[clipIndex];
        if (!isObjectRecord(clip) || (context.isEligibleClip && !context.isEligibleClip(clip))) {
            continue;
        }
        const clipId: unknown = Reflect.get(clip, 'id');
        if (typeof clipId !== 'string' || clipId.length === 0) {
            continue;
        }
        const occurrence: HeldClipOccurrence = { ...meta, clipIndex, clipId };
        const existing = context.byClipId.get(clipId);
        if (existing) {
            existing.push(occurrence);
            context.duplicateClipIds.add(clipId);
        } else {
            context.byClipId.set(clipId, [occurrence]);
        }
    }
}

function collectAlternativeOccurrences(
    alternatives: unknown,
    trackMeta: { trackId: string; trackIndex: number; activeAlternativeId: unknown },
    context: CollectContext
): void {
    if (!Array.isArray(alternatives)) {
        return;
    }
    for (let alternativeIndex = 0; alternativeIndex < alternatives.length; alternativeIndex += 1) {
        const alternative: unknown = alternatives[alternativeIndex];
        if (
            !isObjectRecord(alternative) ||
            (context.isEligibleAlternative && !context.isEligibleAlternative(alternative))
        ) {
            continue;
        }
        const rawAltId: unknown = Reflect.get(alternative, 'id');
        // Skip the active alternative's stale snapshot so it never competes with
        // a live clip moved to a track whose id sorts later (#8460/#8517).
        if (
            typeof trackMeta.activeAlternativeId === 'string' &&
            trackMeta.activeAlternativeId.length > 0 &&
            rawAltId === trackMeta.activeAlternativeId
        ) {
            continue;
        }
        collectList(
            Reflect.get(alternative, 'clips'),
            {
                isInactive: true,
                trackId: trackMeta.trackId,
                trackIndex: trackMeta.trackIndex,
                alternativeId: typeof rawAltId === 'string' ? rawAltId : '',
                alternativeIndex,
            },
            context
        );
    }
}

function buildResolutions(
    byClipId: Map<string, HeldClipOccurrence[]>,
    duplicateClipIds: Set<string>
): DuplicateHeldClipResolutions {
    const removals: DuplicateHeldClipRemoval[] = [];
    const winnerTrackIdByClipId = new Map<string, string>();

    for (const clipId of duplicateClipIds) {
        const occurrences = byClipId.get(clipId);
        if (!occurrences) {
            continue;
        }
        occurrences.sort(compareOccurrences);
        const winner = occurrences[0];
        if (!winner) {
            continue;
        }
        winnerTrackIdByClipId.set(clipId, winner.trackId);

        for (let index = 1; index < occurrences.length; index += 1) {
            const entry = occurrences[index];
            if (!entry) {
                continue;
            }
            const { isInactive: _isInactive, ...removal } = entry;
            removals.push(removal);
        }
    }

    // Order removals with descending clipIndex per (trackIndex, alternativeIndex)
    // so callers can splice in place safely without shifting earlier indices.
    removals.sort(
        (left, right) =>
            left.trackIndex - right.trackIndex ||
            left.alternativeIndex - right.alternativeIndex ||
            right.clipIndex - left.clipIndex
    );

    return { removals, winnerTrackIdByClipId };
}

export function findDuplicateHeldClipResolutions(
    tracks: unknown,
    options?: FindDuplicateHeldClipResolutionsOptions
): DuplicateHeldClipResolutions | null {
    if (!Array.isArray(tracks)) {
        return null;
    }

    const context: CollectContext = {
        isEligibleAlternative: options?.isEligibleAlternative,
        isEligibleClip: options?.isEligibleClip,
        byClipId: new Map<string, HeldClipOccurrence[]>(),
        duplicateClipIds: new Set<string>(),
    };

    for (let trackIndex = 0; trackIndex < tracks.length; trackIndex += 1) {
        const track: unknown = tracks[trackIndex];
        if (!isObjectRecord(track) || (options?.isEligibleTrack && !options.isEligibleTrack(track))) {
            continue;
        }
        const rawTrackId: unknown = Reflect.get(track, 'id');
        if (typeof rawTrackId !== 'string' || rawTrackId.length === 0) {
            continue;
        }
        const trackId = rawTrackId;
        const activeAlternativeId: unknown = Reflect.get(track, 'activeAlternativeId');

        collectList(
            Reflect.get(track, 'clips'),
            { isInactive: false, trackId, trackIndex, alternativeId: '', alternativeIndex: -1 },
            context
        );
        collectAlternativeOccurrences(
            Reflect.get(track, 'alternatives'),
            { trackId, trackIndex, activeAlternativeId },
            context
        );
    }

    if (context.duplicateClipIds.size === 0) {
        return null;
    }
    return buildResolutions(context.byClipId, context.duplicateClipIds);
}

function groupDuplicateClipRemovals(
    removals: readonly DuplicateHeldClipRemoval[]
): Map<number, Map<number, Set<number>>> {
    const byTrack = new Map<number, Map<number, Set<number>>>();
    for (const removal of removals) {
        let byAlternative = byTrack.get(removal.trackIndex);
        if (!byAlternative) {
            byAlternative = new Map<number, Set<number>>();
            byTrack.set(removal.trackIndex, byAlternative);
        }
        let indices = byAlternative.get(removal.alternativeIndex);
        if (!indices) {
            indices = new Set<number>();
            byAlternative.set(removal.alternativeIndex, indices);
        }
        indices.add(removal.clipIndex);
    }
    return byTrack;
}

function stripRemovedClipsFromTrack<TTrack extends Record<string, unknown>>(
    track: TTrack,
    byAlternative: Map<number, Set<number>>
): TTrack {
    const removedLiveIndices = byAlternative.get(-1);
    let nextClips = track.clips;
    if (removedLiveIndices && Array.isArray(track.clips)) {
        nextClips = track.clips.filter((_, index) => !removedLiveIndices.has(index));
    }

    let nextAlternatives = track.alternatives;
    if (Array.isArray(track.alternatives)) {
        const sourceAlternatives = track.alternatives;
        const mappedAlternatives = sourceAlternatives.map((alternative: unknown, alternativeIndex) => {
            const removedAltIndices = byAlternative.get(alternativeIndex);
            if (!removedAltIndices || !isObjectRecord(alternative) || !Array.isArray(alternative.clips)) {
                return alternative;
            }
            return {
                ...alternative,
                clips: alternative.clips.filter((_, index) => !removedAltIndices.has(index)),
            };
        });
        if (mappedAlternatives.some((alternative, index) => alternative !== sourceAlternatives[index])) {
            nextAlternatives = mappedAlternatives;
        }
    }

    if (nextClips === track.clips && nextAlternatives === track.alternatives) {
        return track;
    }
    if (nextClips === track.clips) {
        return { ...track, alternatives: nextAlternatives };
    }
    if (nextAlternatives === track.alternatives) {
        return { ...track, clips: nextClips };
    }
    return {
        ...track,
        clips: nextClips,
        alternatives: nextAlternatives,
    };
}

/**
 * Removes duplicate held clip IDs across live `track.clips` and inactive
 * `track.alternatives[].clips` using the deterministic total order in
 * `findDuplicateHeldClipResolutions`. Active alternative snapshots are never
 * inspected or mutated. Returns `tracks` unchanged when every held clip id
 * is already unique, and preserves identity of untouched tracks/alternatives.
 */
export function deduplicateClipIds<TTrack extends TrackWithClips>(tracks: TTrack[]): TTrack[] {
    const resolutions = findDuplicateHeldClipResolutions(tracks);
    if (!resolutions) {
        return tracks;
    }

    const removedByTrack = groupDuplicateClipRemovals(resolutions.removals);
    return tracks.map((track, trackIndex) => {
        const byAlternative = removedByTrack.get(trackIndex);
        if (!byAlternative) {
            return track;
        }
        return stripRemovedClipsFromTrack(track, byAlternative);
    });
}
