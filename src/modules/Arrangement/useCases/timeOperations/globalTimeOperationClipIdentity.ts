import { type GlobalTimeReplayPlan } from '../../models/GlobalTimeReplayPlan';
import { type Clip } from '../../models/Track';
import { getHeldClips } from '../../models/TrackAlternativeClips';
import { type TrackState } from '../../repositories/track/getTrackState';
import { type ClipSatelliteMigration, type ClipSatelliteTransition } from '../../stores/clipSatelliteState';
import { captureTrackTakeReKeyTransitions } from '../comping/captureTrackTakeReKeyTransitions';
import { type TakeReKeyLaneTransition } from '../comping/takeReKeyTransition';

import {
    type ClipIdentityRequest,
    type ClipIdentityRole,
    type ClipReplayIdentity,
    type DeleteGlobalTimeOperation,
    type GlobalTimeOperation,
    type NormalizedOwner,
    globalTimeOperationInput,
} from './globalTimeOperationInput';
import { insertAudioSplitHelpers } from './insertAudioSplitHelpers';
import { timeOperationAlternativeOwners } from './timeOperationAlternativeOwners';

const REPLAY_KEYS = ['version', 'operation', 'clips', 'midi'] as const;
const CLIP_REPLAY_KEYS = ['role', 'sourceTrackId', 'sourceClipId', 'targetClipId'] as const;

function collectDuplicateCopyRequest(
    requests: ClipIdentityRequest[],
    owner: NormalizedOwner,
    clip: Clip,
    operation: GlobalTimeOperation
): void {
    if (operation.type === 'duplicate' && clip.startBeat >= operation.startBeat && clip.endBeat <= operation.endBeat) {
        requests.push({
            role: 'duplicate-copy',
            sourceTrackId: owner.id,
            sourceClipId: clip.id,
        });
    }
}

function collectDeleteIdentityRequest(
    requests: ClipIdentityRequest[],
    owner: NormalizedOwner,
    clip: Clip,
    operation: DeleteGlobalTimeOperation
): void {
    if (clip.startBeat < operation.startBeat && clip.endBeat > operation.endBeat) {
        requests.push({
            role: 'delete-right',
            sourceTrackId: owner.id,
            sourceClipId: clip.id,
        });
        return;
    }
    if (clip.startBeat < operation.startBeat && clip.endBeat > operation.startBeat) {
        if (clip.type === 'midi') {
            requests.push({
                role: 'delete-discard',
                sourceTrackId: owner.id,
                sourceClipId: clip.id,
            });
        }
        return;
    }
    if (clip.startBeat < operation.endBeat && clip.endBeat > operation.endBeat) {
        requests.push({
            role: 'delete-right',
            sourceTrackId: owner.id,
            sourceClipId: clip.id,
        });
    }
}

function createClipIdentityRequests(
    owners: readonly NormalizedOwner[],
    operation: GlobalTimeOperation
): readonly ClipIdentityRequest[] {
    if (operation.type === 'insert') {
        return insertAudioSplitHelpers.collectInsertClipIdentityRequests(owners, operation);
    }

    const requests: ClipIdentityRequest[] = [];
    for (const owner of owners) {
        if (!owner.acceptsClipUpdate) {
            continue;
        }
        for (const normalizedClip of owner.clips) {
            const clip = normalizedClip.source;
            if (operation.type === 'duplicate') {
                collectDuplicateCopyRequest(requests, owner, clip, operation);
                continue;
            }
            collectDeleteIdentityRequest(requests, owner, clip, operation);
        }
    }
    return requests;
}

/**
 * How this operation changes clip identity: which ids leave the arrangement for
 * good, and which survive the edit under a new id. Mirrors `prepareDeletedTracks`
 * branch for branch; the caller cross-checks the result against the prepared
 * track state before publishing.
 *
 * The distinction decides what happens to a clip's satellite data. A removed
 * clip's automation lane, gain envelope and warp state are retired with it; a
 * re-keyed clip keeps all three, because the audio is still in the arrangement
 * and non-destructive editing must not silently discard it.
 *
 * Insert never touches identity. Duplicate only mints new ids, so neither
 * removes nor re-keys one.
 */
function collectClipIdentityTransition(
    owners: readonly NormalizedOwner[],
    operation: GlobalTimeOperation,
    identities: readonly ClipReplayIdentity[]
): ClipSatelliteTransition | null {
    if (operation.type !== 'delete') {
        return { removedClipIds: [], migrations: [] };
    }

    const identityIndex = indexClipIdentities(identities);
    const removedClipIds: string[] = [];
    const migrations: ClipSatelliteMigration[] = [];
    for (const owner of owners) {
        if (!owner.acceptsClipUpdate) {
            continue;
        }
        for (const normalizedClip of owner.clips) {
            const clip = normalizedClip.source;
            if (clip.endBeat <= operation.startBeat || clip.startBeat >= operation.endBeat) {
                continue;
            }
            if (clip.startBeat >= operation.startBeat && clip.endBeat <= operation.endBeat) {
                // Fully inside the deleted range: the clip goes away.
                removedClipIds.push(clip.id);
                continue;
            }
            if (clip.startBeat < operation.startBeat) {
                // The left fragment keeps the original id.
                continue;
            }
            // Starts inside the range and outlives it: survives under a new id.
            const identity = identityIndex.get(`delete-right:${owner.id}:${clip.id}`);
            if (!identity) {
                return null;
            }
            migrations.push({ sourceClipId: clip.id, targetClipId: identity.targetClipId });
        }
    }
    return { removedClipIds, migrations };
}

function collectRetiredClipIds(transition: ClipSatelliteTransition): readonly string[] {
    return [...transition.removedClipIds, ...transition.migrations.map((migration) => migration.sourceClipId)];
}

/**
 * The take-lane half of a delete that re-keys instead of removes (#4841): only
 * owners that accept clip updates take part, and the re-key targets come from
 * the delete-right identities, including the spanning clip's, whose own id
 * stays on the left half. Captured alongside the retirement, before any handle
 * publishes, so the inverse plan replays the exact facets — including the take
 * ids a split minted, which a replayed redo re-mints identically. The
 * projection and capture are `captureTrackTakeReKeyTransitions`.
 */
function captureDeleteTakeReKeyTransitions(input: {
    owners: readonly NormalizedOwner[];
    operation: DeleteGlobalTimeOperation;
    nextTrackState: TrackState;
    identities: readonly ClipReplayIdentity[];
    removedClipIds: readonly string[];
}): readonly TakeReKeyLaneTransition[] {
    const owners = input.owners.filter((owner) => owner.acceptsClipUpdate);
    return captureTrackTakeReKeyTransitions({
        owners,
        sourceClipCollections: timeOperationAlternativeOwners.collectSourceClipCollections(owners),
        afterTracks: input.nextTrackState.tracks.map((track) => ({ ...track, clips: getHeldClips(track) })),
        reKeyTargets: new Map(
            input.identities
                .filter((identity) => identity.role === 'delete-right')
                .map((identity) => [identity.sourceClipId, identity.targetClipId])
        ),
        removedClipIds: new Set(input.removedClipIds),
        deleteStartBeat: input.operation.startBeat,
        deleteEndBeat: input.operation.endBeat,
    });
}

/**
 * The retired set has to be exactly the ids the prepared track state drops, and
 * every migration target has to be an id that state newly carries. A miss in
 * either direction would strand satellite data, destroy a live clip's
 * automation, or move a record onto an id nothing owns, so the operation
 * refuses rather than guessing.
 */
function clipIdentityTransitionMatchesPreparedState(
    transition: ClipSatelliteTransition,
    existingClipIds: ReadonlySet<string>,
    nextTrackState: TrackState
): boolean {
    const survivingClipIds = timeOperationAlternativeOwners.collectTrackStateClipIds(nextTrackState);
    const retiredClipIds = collectRetiredClipIds(transition);
    const retired = new Set(retiredClipIds);
    if (retired.size !== retiredClipIds.length) {
        return false;
    }
    for (const clipId of existingClipIds) {
        if (survivingClipIds.has(clipId) === retired.has(clipId)) {
            return false;
        }
    }
    for (const clipId of retired) {
        if (!existingClipIds.has(clipId)) {
            return false;
        }
    }
    for (const migration of transition.migrations) {
        if (existingClipIds.has(migration.targetClipId) || !survivingClipIds.has(migration.targetClipId)) {
            return false;
        }
    }
    return true;
}

function clipReplayMatchesRequest(value: unknown, request: ClipIdentityRequest): value is ClipReplayIdentity {
    if (
        !globalTimeOperationInput.isPlainObject(value) ||
        !globalTimeOperationInput.hasExactKeys(value, CLIP_REPLAY_KEYS)
    ) {
        return false;
    }
    return (
        value.role === request.role &&
        value.sourceTrackId === request.sourceTrackId &&
        value.sourceClipId === request.sourceClipId &&
        globalTimeOperationInput.isNonEmptyId(value.targetClipId)
    );
}

function isValidSuppliedReplayPlan(
    value: unknown,
    operation: GlobalTimeOperation,
    requests: readonly ClipIdentityRequest[],
    existingClipIds: ReadonlySet<string>
): value is GlobalTimeReplayPlan {
    if (
        !globalTimeOperationInput.isPlainObject(value) ||
        !globalTimeOperationInput.hasExactKeys(value, REPLAY_KEYS) ||
        value.version !== 1
    ) {
        return false;
    }
    const replayOperation = globalTimeOperationInput.validateOperation(value.operation);
    if (!replayOperation || !globalTimeOperationInput.operationsMatch(operation, replayOperation)) {
        return false;
    }
    if (!globalTimeOperationInput.isUnknownArray(value.clips) || value.clips.length !== requests.length) {
        return false;
    }

    const replayClips = value.clips;
    const targetIds = new Set<string>();
    for (const [index, request] of requests.entries()) {
        const replayClip = replayClips[index];
        if (!clipReplayMatchesRequest(replayClip, request)) {
            return false;
        }
        if (existingClipIds.has(replayClip.targetClipId) || targetIds.has(replayClip.targetClipId)) {
            return false;
        }
        targetIds.add(replayClip.targetClipId);
    }

    return true;
}

function allocateClipReplayPlan(
    requests: readonly ClipIdentityRequest[],
    existingClipIds: ReadonlySet<string>
): readonly ClipReplayIdentity[] | null {
    const targetIds = new Set<string>();
    const identities: ClipReplayIdentity[] = [];
    for (const request of requests) {
        const randomId = crypto.randomUUID();
        let targetClipId = `clip-dt-${randomId}`;
        if (request.role === 'insert-right') {
            targetClipId = `clip-it-${randomId.slice(0, 8)}`;
        }
        if (request.role === 'delete-discard') {
            targetClipId = `clip-dt-discard-${randomId}`;
        }
        if (request.role === 'duplicate-copy') {
            targetClipId = `clip-dup-${randomId}`;
        }
        if (existingClipIds.has(targetClipId) || targetIds.has(targetClipId)) {
            return null;
        }
        targetIds.add(targetClipId);
        identities.push({ ...request, targetClipId });
    }
    return identities;
}

function indexClipIdentities(identities: readonly ClipReplayIdentity[]): ReadonlyMap<string, ClipReplayIdentity> {
    const index = new Map<string, ClipReplayIdentity>();
    for (const identity of identities) {
        index.set(`${identity.role}:${identity.sourceTrackId}:${identity.sourceClipId}`, identity);
    }
    return index;
}

function getClipIdentity(
    index: ReadonlyMap<string, ClipReplayIdentity>,
    role: ClipIdentityRole,
    trackId: string,
    clipId: string
): ClipReplayIdentity {
    const identity = index.get(`${role}:${trackId}:${clipId}`);
    if (!identity) {
        throw new Error(`Missing prepared ${role} identity for clip ${clipId}`);
    }
    return identity;
}

export const globalTimeOperationClipIdentity = {
    createClipIdentityRequests,
    collectClipIdentityTransition,
    collectRetiredClipIds,
    captureDeleteTakeReKeyTransitions,
    clipIdentityTransitionMatchesPreparedState,
    isValidSuppliedReplayPlan,
    allocateClipReplayPlan,
    indexClipIdentities,
    getClipIdentity,
};
