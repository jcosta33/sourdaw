import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { type TrackAlternativeStateSnapshot } from '../../events/arrangementTrackAppActions';
import { getHeldClips } from '../../models/TrackAlternativeClips';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { setTrackStoreState } from '../../useCases/setTrackStoreState';
import { clipsMatch } from '../clip/clipSnapshotMatches';

import { isPromotableRuntimeClipCollection } from './isPromotableRuntimeClipCollection';
import { isRestorableAlternatives, isRestorableClips } from './isRestorableAlternativeState';
import {
    applyRetiredClipLanes,
    applyRetiredClipRows,
    applyRetiredTakeLanes,
    retiredClipsMatchLive,
    retiredClipsTransitionIsAdmissible,
} from './retiredAlternativeClips';

type TrackState = NonNullable<ReturnType<typeof getTrackStoreState>>;
type Track = TrackState['tracks'][number];
type TrackAlternative = Track['alternatives'][number];
type Clip = Track['clips'][number];
type TrackClipCollections = Pick<Track, 'activeAlternativeId' | 'alternatives' | 'clips'>;
type RestoreTrackAlternativeStateAction = Extract<AppAction, { type: 'restoreTrackAlternativeState' }>;

// Compares the alternative id sequence and active id rather than deep-equating the
// snapshot: a deep compare would spuriously conflict on recomputed fields, while an id
// sequence compare is exactly what detects an alternative added, removed, or reordered.
function alternativeStateMatches(track: Track, snapshot: TrackAlternativeStateSnapshot): boolean {
    if (track.activeAlternativeId !== snapshot.activeAlternativeId) {
        return false;
    }
    if (track.alternatives.length !== snapshot.alternatives.length) {
        return false;
    }
    return track.alternatives.every((alternative, index) => alternative.id === snapshot.alternatives[index]?.id);
}

function hasExpectedAlternativeContents(
    value: unknown
): value is { readonly id: string; readonly name: string; readonly clips: readonly unknown[] } {
    return (
        isRecord(value) && typeof value.id === 'string' && typeof value.name === 'string' && Array.isArray(value.clips)
    );
}

function expectedAlternativeMatchesLive(
    liveAlt: TrackAlternative | undefined,
    expectedAlt: { readonly id: string },
    trackId: string
): boolean {
    if (!liveAlt || liveAlt.id !== expectedAlt.id) {
        return false;
    }
    if (!hasExpectedAlternativeContents(expectedAlt)) {
        return true;
    }
    return (
        liveAlt.name === expectedAlt.name &&
        isRestorableClips(expectedAlt.clips, trackId) &&
        clipsMatch(liveAlt.clips, expectedAlt.clips)
    );
}

function alternativesContentsMatch(track: Track, replacement: TrackAlternativeStateSnapshot): boolean {
    return replacement.alternatives.every((replacementAlt, index) =>
        expectedAlternativeMatchesLive(track.alternatives[index], replacementAlt, track.id)
    );
}

function activeSwitchAlternativesMatchExpected(
    track: Track,
    expected: TrackAlternativeStateSnapshot,
    replacementActiveAlternativeId: string
): boolean {
    const liveAltMap = new Map(track.alternatives.map((alt) => [alt.id, alt]));
    for (const expectedAlt of expected.alternatives) {
        const isWatched =
            expectedAlt.id === track.activeAlternativeId || expectedAlt.id === replacementActiveAlternativeId;
        if (isWatched && !expectedAlternativeMatchesLive(liveAltMap.get(expectedAlt.id), expectedAlt, track.id)) {
            return false;
        }
    }
    return true;
}

function resolveActiveSwitchAlternative(
    replacementAlt: TrackAlternative,
    track: Track,
    replacementActiveAlternativeId: string,
    survivingMap: ReadonlyMap<string, TrackAlternative>
): TrackAlternative {
    const surviving = survivingMap.get(replacementAlt.id);
    if (!surviving) {
        return replacementAlt;
    }
    if (replacementAlt.id === track.activeAlternativeId) {
        return { ...surviving, clips: [...track.clips] };
    }
    if (replacementAlt.id === replacementActiveAlternativeId) {
        if (clipsMatch(surviving.clips, replacementAlt.clips)) {
            return surviving;
        }
        return { ...replacementAlt, name: surviving.name };
    }
    return surviving;
}

function prepareActiveSwitchCollections({
    state,
    track,
    expected,
    replacementActiveAlternativeId,
    alternatives,
    clips,
}: {
    state: TrackState;
    track: Track;
    expected: TrackAlternativeStateSnapshot;
    replacementActiveAlternativeId: string;
    alternatives: TrackAlternative[];
    clips: Clip[];
}): TrackClipCollections | null {
    if (
        !isRestorableClips(expected.clips, track.id) ||
        !clipsMatch(track.clips, expected.clips) ||
        !activeSwitchAlternativesMatchExpected(track, expected, replacementActiveAlternativeId) ||
        !isPromotableRuntimeClipCollection({
            value: clips,
            targetTrackId: track.id,
            tracks: state.tracks,
            source: { kind: 'alternative', trackId: track.id, alternativeId: replacementActiveAlternativeId },
        })
    ) {
        return null;
    }
    const survivingMap = new Map(track.alternatives.map((alt) => [alt.id, alt]));
    const promotedSurviving = survivingMap.get(replacementActiveAlternativeId);
    let nextClips = clips;
    if (promotedSurviving && clipsMatch(promotedSurviving.clips, clips)) {
        nextClips = [...promotedSurviving.clips];
    }
    return {
        activeAlternativeId: replacementActiveAlternativeId,
        clips: nextClips,
        alternatives: alternatives.map((replacementAlt) =>
            resolveActiveSwitchAlternative(replacementAlt, track, replacementActiveAlternativeId, survivingMap)
        ),
    };
}

function hasLegacyRestoredClipCollision(
    tracks: TrackState['tracks'],
    expectedAltMap: ReadonlyMap<string, { readonly id: string }>,
    alternatives: readonly TrackAlternative[]
): boolean {
    const addedAlternatives = alternatives.filter((replacementAlt) => !expectedAltMap.has(replacementAlt.id));
    if (addedAlternatives.length === 0) {
        return false;
    }
    const heldClipIds = new Set(tracks.flatMap((candidate) => getHeldClips(candidate).map((clip) => clip.id)));
    return addedAlternatives.some((replacementAlt) => replacementAlt.clips.some((clip) => heldClipIds.has(clip.id)));
}

function prepareInactiveRestoreCollections({
    state,
    track,
    expected,
    replacementActiveAlternativeId,
    alternatives,
    retiredClips,
}: {
    state: TrackState;
    track: Track;
    expected: TrackAlternativeStateSnapshot;
    replacementActiveAlternativeId: string;
    alternatives: TrackAlternative[];
    retiredClips: RetiredClipsTransition;
}): TrackClipCollections | null {
    const liveAltMap = new Map(track.alternatives.map((alt) => [alt.id, alt]));
    const expectedAltMap = new Map(expected.alternatives.map((alt) => [alt.id, alt]));

    const removedAlternativesMatch = expected.alternatives.every(
        (expectedAlt) =>
            alternatives.some((alt) => alt.id === expectedAlt.id) ||
            expectedAlternativeMatchesLive(liveAltMap.get(expectedAlt.id), expectedAlt, track.id)
    );
    if (!removedAlternativesMatch) {
        return null;
    }
    if (retiredClips.kind === 'none' && hasLegacyRestoredClipCollision(state.tracks, expectedAltMap, alternatives)) {
        return null;
    }

    return {
        activeAlternativeId: replacementActiveAlternativeId,
        clips: track.clips,
        alternatives: alternatives.map((replacementAlt) => liveAltMap.get(replacementAlt.id) ?? replacementAlt),
    };
}

function readRetiredClipOwners(track: TrackClipCollections, retiredIds: ReadonlySet<string>) {
    const tagOwners = (clips: Track['clips'], alternativeId: string) =>
        clips.filter((clip) => retiredIds.has(clip.id)).map((clip) => ({ clipId: clip.id, alternativeId }));
    const owners = getHeldClips({
        activeAlternativeId: track.activeAlternativeId,
        clips: tagOwners(track.clips, track.activeAlternativeId),
        alternatives: track.alternatives.map(({ id, clips }) => ({ id, clips: tagOwners(clips, id) })),
    });
    return Map.groupBy(owners, (owner) => owner.clipId);
}

type RetiredClipOwnersMatchInput = {
    tracks: TrackState['tracks'];
    track: Track;
    expected: TrackAlternativeStateSnapshot;
    replacement: TrackClipCollections;
    clipIds: readonly string[];
};

function retiredClipOwnersMatch({
    tracks,
    track,
    expected,
    replacement,
    clipIds,
}: RetiredClipOwnersMatchInput): boolean {
    if (clipIds.length === 0) {
        return true;
    }
    if (!isRestorableAlternatives(expected.alternatives, track.id) || !isRestorableClips(expected.clips, track.id)) {
        return false;
    }
    const retiredIds = new Set(clipIds);
    const hasOtherTrackOwner = tracks.some(
        (candidate) => candidate.id !== track.id && getHeldClips(candidate).some((clip) => retiredIds.has(clip.id))
    );
    if (hasOtherTrackOwner) {
        return false;
    }
    const liveOwners = readRetiredClipOwners(track, retiredIds);
    const expectedOwners = readRetiredClipOwners(
        { activeAlternativeId: track.activeAlternativeId, alternatives: expected.alternatives, clips: expected.clips },
        retiredIds
    );
    const replacementOwners = readRetiredClipOwners(replacement, retiredIds);
    return clipIds.every((clipId) => {
        const live = liveOwners.get(clipId) ?? [];
        const before = expectedOwners.get(clipId) ?? [];
        const after = replacementOwners.get(clipId) ?? [];
        // Undo adds one owner and redo removes it. An active alternative's stored copy is stale.
        return (
            before.length + after.length === 1 &&
            live.length === before.length &&
            live[0]?.alternativeId === before[0]?.alternativeId
        );
    });
}

type RetiredClipsTransition =
    | { readonly kind: 'none' }
    | {
          readonly kind: 'move';
          readonly expected: NonNullable<TrackAlternativeStateSnapshot['retiredClips']>;
          readonly replacement: NonNullable<TrackAlternativeStateSnapshot['retiredClips']>;
      }
    | { readonly kind: 'refused' };

// Entries recorded before deletes retired clip data carry neither side and move
// nothing; a payload carrying only one side is not one the delete produced.
function readRetiredClipsTransition(
    expected: TrackAlternativeStateSnapshot,
    replacement: TrackAlternativeStateSnapshot
): RetiredClipsTransition {
    if (expected.retiredClips === undefined && replacement.retiredClips === undefined) {
        return { kind: 'none' };
    }
    if (
        expected.retiredClips === undefined ||
        replacement.retiredClips === undefined ||
        !retiredClipsTransitionIsAdmissible(expected.retiredClips, replacement.retiredClips)
    ) {
        return { kind: 'refused' };
    }
    return { kind: 'move', expected: expected.retiredClips, replacement: replacement.retiredClips };
}

type ValidatedRestoreInputs = {
    state: TrackState;
    track: Track;
    expected: TrackAlternativeStateSnapshot;
    replacementActiveAlternativeId: string;
    alternatives: TrackAlternative[];
    clips: Clip[];
    retiredClips: RetiredClipsTransition;
};

function isValidReplacementShape(
    replacement: TrackAlternativeStateSnapshot,
    trackId: string
): replacement is TrackAlternativeStateSnapshot & {
    activeAlternativeId: string;
    alternatives: TrackAlternative[];
    clips: Clip[];
} {
    const { activeAlternativeId, alternatives, clips } = replacement;
    return (
        typeof activeAlternativeId === 'string' &&
        activeAlternativeId.length > 0 &&
        isRestorableAlternatives(alternatives, trackId) &&
        isRestorableClips(clips, trackId)
    );
}

function validateRestoreInputs(action: RestoreTrackAlternativeStateAction): ValidatedRestoreInputs | null {
    const { trackId, expected, replacement } = action.payload;
    const state = getTrackStoreState();
    const track = state?.tracks.find((candidate) => candidate.id === trackId);
    if (
        !state ||
        !track ||
        !alternativeStateMatches(track, expected) ||
        !isValidReplacementShape(replacement, trackId)
    ) {
        return null;
    }

    const retiredClips = readRetiredClipsTransition(expected, replacement);
    if (retiredClips.kind === 'refused') {
        return null;
    }

    return {
        state,
        track,
        expected,
        replacementActiveAlternativeId: replacement.activeAlternativeId,
        alternatives: replacement.alternatives,
        clips: replacement.clips,
        retiredClips,
    };
}

function resolveReplacementCollections(inputs: ValidatedRestoreInputs): TrackClipCollections | null {
    const { state, track, expected, replacementActiveAlternativeId, alternatives, clips, retiredClips } = inputs;
    if (track.activeAlternativeId !== replacementActiveAlternativeId) {
        return prepareActiveSwitchCollections({
            state,
            track,
            expected,
            replacementActiveAlternativeId,
            alternatives,
            clips,
        });
    }
    return prepareInactiveRestoreCollections({
        state,
        track,
        expected,
        replacementActiveAlternativeId,
        alternatives,
        retiredClips,
    });
}

/**
 * Inverse and redo of `deleteTrackAlternative`. Deletion drops the alternative, may
 * promote a different one, rewrites the track's live clips, and retires the MIDI,
 * satellite, clip-lane and take rows of the clips the alternative held — all of it comes
 * back (or goes forward again, for redo) together in one guarded write.
 */
export const handleRestoreTrackAlternativeState = createHandler<'restoreTrackAlternativeState'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        typeof action.payload.trackId === 'string' &&
        action.payload.trackId.length > 0 &&
        isValidReplacementShape(action.payload.replacement, action.payload.trackId) &&
        isRecord(action.payload.expected) &&
        (action.payload.expected.activeAlternativeId === null ||
            (typeof action.payload.expected.activeAlternativeId === 'string' &&
                action.payload.expected.activeAlternativeId.length > 0)) &&
        Array.isArray(action.payload.expected.alternatives) &&
        Array.isArray(action.payload.expected.clips),
    validate: (action) => {
        const inputs = validateRestoreInputs(action);
        if (!inputs) {
            return false;
        }
        const replacementCollections = resolveReplacementCollections(inputs);
        if (!replacementCollections) {
            return false;
        }
        if (inputs.retiredClips.kind === 'move') {
            return retiredClipOwnersMatch({
                tracks: inputs.state.tracks,
                track: inputs.track,
                expected: inputs.expected,
                replacement: replacementCollections,
                clipIds: inputs.retiredClips.expected.clipIds,
            });
        }
        return true;
    },
    execute: (action) => {
        const inputs = validateRestoreInputs(action);
        if (!inputs) {
            return { status: 'conflict' };
        }
        const replacementCollections = resolveReplacementCollections(inputs);
        if (!replacementCollections) {
            return { status: 'conflict' };
        }

        const { state, track, expected, retiredClips } = inputs;
        if (
            retiredClips.kind === 'move' &&
            (!retiredClipOwnersMatch({
                tracks: state.tracks,
                track,
                expected,
                replacement: replacementCollections,
                clipIds: retiredClips.expected.clipIds,
            }) ||
                !applyRetiredClipLanes(retiredClips.expected, retiredClips.replacement))
        ) {
            return { status: 'conflict' };
        }

        setTrackStoreState({
            ...state,
            tracks: state.tracks.map((candidate) =>
                candidate.id === track.id ? { ...candidate, ...replacementCollections } : candidate
            ),
        });
        if (retiredClips.kind === 'move') {
            applyRetiredClipRows(retiredClips.expected, retiredClips.replacement);
            applyRetiredTakeLanes(retiredClips.expected, retiredClips.replacement);
        }

        return { status: 'written' };
    },
    describe: () => ({ label: 'Restore track alternative state', inverseAction: null }),
    isNoop: (action) => {
        const { trackId, expected, replacement } = action.payload;
        const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === trackId);
        if (!track || !alternativeStateMatches(track, replacement) || !alternativesContentsMatch(track, replacement)) {
            return false;
        }
        if (
            expected.activeAlternativeId !== null &&
            expected.activeAlternativeId !== replacement.activeAlternativeId &&
            (!isRestorableClips(replacement.clips, trackId) || !clipsMatch(track.clips, replacement.clips))
        ) {
            return false;
        }
        return replacement.retiredClips === undefined || retiredClipsMatchLive(replacement.retiredClips);
    },
    undoable: false,
});
