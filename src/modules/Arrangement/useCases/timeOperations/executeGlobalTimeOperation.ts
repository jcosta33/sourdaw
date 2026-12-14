import { batchStoreUpdates } from '#/infra/store/createStore';
import { getAudioSourcePositionSeconds, resolveAudioSourceOffsetSeconds } from '#/utils/audioSourceTime';
import { continuesLoopingMidiPhase, loopingMidiLengthEntry, shiftLoopOriginEntry } from '#/utils/clipLoopOrigin';
import { hasExactAudioSourceFields } from '#/utils/hasExactAudioSourceFields';

import { type Clip, type Track } from '../../models/Track';
import { getTrackState, type TrackState } from '../../repositories/track/getTrackState';
import { setTrackState } from '../../repositories/track/setTrackState';
import {
    type ClipSatelliteEntry,
    type ClipSatelliteMigration,
    type ClipSatelliteStateRestorePlan,
    type ClipSatelliteTransition,
    createClipSatelliteTransitionPlan,
} from '../../stores/clipSatelliteState';
import { markerStore, type MarkerStoreState } from '../../stores/markerStore';
import { createClipWriteTargetIndex } from '../../stores/resolveEligibleClipWriteTarget';
import { type AutomationLaneValue } from '../clip/readClipScopedAutomationLanes';
import { removeClipSatelliteData } from '../clip/removeClipSatelliteData';
import { consumedStretchFactor } from '../clipEditing/consumedStretchFactor';
import { prepareAudioClipCutFields } from '../clipEditing/prepareAudioClipCutFields';
import { prepareClipSplitSatellites } from '../clipEditing/splitClipSatellites';
import { applyTakeReKeyTransitions } from '../comping/applyTakeReKeyTransitions';
import { captureRetiredTakeLanes } from '../comping/captureRetiredTakeLanes';
import { captureTakeReKeyTransitions } from '../comping/captureTakeReKeyTransitions';
import { captureTrackTakeReKeyTransitions } from '../comping/captureTrackTakeReKeyTransitions';
import { collectCompPlayedMediaWindows } from '../comping/collectCompPlayedMediaWindows';
import { removeTakesForClips } from '../comping/removeTakesForClips';
import { type TakeReKeyClipWindow, type TakeReKeyLaneTransition } from '../comping/takeReKeyTransition';
import { liveTempoTimeline } from '../liveTempoTimeline';

import { createTakeLaneTransitionPlan } from './createTakeLaneTransitionPlan';
import { deletedRightContentEntry } from './deletedRightContentEntry';
import { prepareClipSatelliteStateRestore } from './prepareClipSatelliteStateRestore';
import { timeOperationDependencies, type TimeOperationDependencies } from './timeOperationDependencies';
import { timeOperationStateCodec } from './timeOperationStateCodec';

type InsertGlobalTimeOperation = {
    type: 'insert';
    atBeat: number;
    durationBeats: number;
};

type DeleteGlobalTimeOperation = {
    type: 'delete';
    startBeat: number;
    endBeat: number;
};

type DuplicateGlobalTimeOperation = {
    type: 'duplicate';
    startBeat: number;
    endBeat: number;
};

type GlobalTimeOperation = InsertGlobalTimeOperation | DeleteGlobalTimeOperation | DuplicateGlobalTimeOperation;

type ClipIdentityRole = 'insert-right' | 'delete-right' | 'delete-discard' | 'duplicate-copy';

type ClipIdentityRequest = {
    role: ClipIdentityRole;
    sourceTrackId: string;
    sourceClipId: string;
};

type ClipReplayIdentity = ClipIdentityRequest & {
    targetClipId: string;
};

type MidiPreparation = ReturnType<TimeOperationDependencies['prepareMidiGlobalTimeTransaction']>;
type MidiReplayPlan = MidiPreparation['replayPlan'];

type GlobalTimeReplayPlan = {
    version: 1;
    operation: GlobalTimeOperation;
    clips: readonly ClipReplayIdentity[];
    midi: MidiReplayPlan;
};

type ExecuteGlobalTimeOperationInput = {
    operation: GlobalTimeOperation;
    replayPlan?: GlobalTimeReplayPlan;
};

type AppliedGlobalTimeResult = {
    status: 'applied';
    hasChanges: true;
    replayPlan: GlobalTimeReplayPlan;
    inversePlan: Record<string, unknown>;
};

type NoChangeGlobalTimeResult = {
    status: 'no-change';
    hasChanges: false;
    replayPlan: GlobalTimeReplayPlan;
    inversePlan: null;
};

type RejectedGlobalTimeResult = {
    status: 'rejected';
    hasChanges: false;
    replayPlan: null;
    inversePlan: null;
};

type GlobalTimeResult = AppliedGlobalTimeResult | NoChangeGlobalTimeResult | RejectedGlobalTimeResult;

type NormalizedOwner = {
    id: string;
    source: Track;
    clips: readonly {
        id: string;
        source: Clip;
    }[];
    acceptsClipUpdate: boolean;
};

type PreparedHandle = {
    name: string;
    hasChanges: boolean;
    apply: () => boolean;
    revert: () => boolean;
};

type TransactionPhase = 'prepared' | 'publishing' | 'applied' | 'closed';

type SplitAudioInsertRecord = {
    sourceTrackId: string;
    sourceClip: Clip;
    fragmentClipId: string;
    clipRelativeSplitBeats: number;
    contentSplitBeats: number;
    absoluteSplitBeats: number;
};

type PlannedLocalState = {
    trackState: TrackState;
    markerState: MarkerStoreState;
    clipIdentities: readonly ClipReplayIdentity[];
    splitAudioClips: readonly SplitAudioInsertRecord[];
    midiOperation:
        | InsertGlobalTimeOperation
        | (DeleteGlobalTimeOperation & {
              splits: readonly {
                  sourceClipId: string;
                  newClipId: string;
                  splitBeat: number;
                  discardBeforeBeat?: number;
                  retainOnSourceWindows?: readonly { start: number; end: number }[];
                  copiesLoopMaterial?: true;
              }[];
              removeClipIds: readonly string[];
          })
        | (DuplicateGlobalTimeOperation & {
              copies: readonly { sourceClipId: string; newClipId: string }[];
          });
};

const INPUT_KEYS = ['operation'] as const;
const INPUT_WITH_REPLAY_KEYS = ['operation', 'replayPlan'] as const;
const INSERT_KEYS = ['type', 'atBeat', 'durationBeats'] as const;
const RANGE_KEYS = ['type', 'startBeat', 'endBeat'] as const;
const REPLAY_KEYS = ['version', 'operation', 'clips', 'midi'] as const;
const CLIP_REPLAY_KEYS = ['role', 'sourceTrackId', 'sourceClipId', 'targetClipId'] as const;

export class UnrecoveredGlobalTimeStateError extends Error {
    readonly originalFailure: unknown;
    readonly compensationFailures: readonly unknown[];

    constructor(originalFailure: unknown, compensationFailures: readonly unknown[]) {
        super('Global time operation left unrecovered partial state', {
            cause: new AggregateError(
                [originalFailure, ...compensationFailures],
                'Global time publication and compensation both failed'
            ),
        });
        this.name = 'UnrecoveredGlobalTimeStateError';
        this.originalFailure = originalFailure;
        this.compensationFailures = compensationFailures;
    }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }

    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    const valueKeys = Object.keys(value);
    return valueKeys.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function hasExactOptionalReplayKey(value: Record<string, unknown>): boolean {
    if (Object.hasOwn(value, 'replayPlan')) {
        return hasExactKeys(value, INPUT_WITH_REPLAY_KEYS);
    }
    return hasExactKeys(value, INPUT_KEYS);
}

function isFiniteNonNegative(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isNonEmptyId(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

function validateOperation(value: unknown): GlobalTimeOperation | null {
    if (!isPlainObject(value)) {
        return null;
    }

    if (value.type === 'insert') {
        if (!hasExactKeys(value, INSERT_KEYS)) {
            return null;
        }
        if (!isFiniteNonNegative(value.atBeat)) {
            return null;
        }
        if (typeof value.durationBeats !== 'number' || !Number.isFinite(value.durationBeats)) {
            return null;
        }
        if (value.durationBeats <= 0 || !Number.isFinite(value.atBeat + value.durationBeats)) {
            return null;
        }
        return {
            type: 'insert',
            atBeat: value.atBeat,
            durationBeats: value.durationBeats,
        };
    }

    if (value.type !== 'delete' && value.type !== 'duplicate') {
        return null;
    }
    if (!hasExactKeys(value, RANGE_KEYS)) {
        return null;
    }
    if (!isFiniteNonNegative(value.startBeat)) {
        return null;
    }
    if (typeof value.endBeat !== 'number' || !Number.isFinite(value.endBeat) || value.endBeat <= value.startBeat) {
        return null;
    }

    if (value.type === 'delete') {
        return { type: 'delete', startBeat: value.startBeat, endBeat: value.endBeat };
    }
    return { type: 'duplicate', startBeat: value.startBeat, endBeat: value.endBeat };
}

function operationsMatch(left: GlobalTimeOperation, right: GlobalTimeOperation): boolean {
    if (left.type !== right.type) {
        return false;
    }
    if (left.type === 'insert' && right.type === 'insert') {
        return left.atBeat === right.atBeat && left.durationBeats === right.durationBeats;
    }
    if (left.type === 'insert' || right.type === 'insert') {
        return false;
    }
    return left.startBeat === right.startBeat && left.endBeat === right.endBeat;
}

function validateInput(input: unknown): {
    operation: GlobalTimeOperation;
    suppliedReplayPlan: unknown;
} | null {
    if (!isPlainObject(input) || !hasExactOptionalReplayKey(input)) {
        return null;
    }

    const operation = validateOperation(input.operation);
    if (!operation) {
        return null;
    }

    return {
        operation,
        suppliedReplayPlan: input.replayPlan,
    };
}

function isUnknownArray(value: unknown): value is unknown[] {
    return Array.isArray(value);
}

function validateClip(value: unknown): value is Clip {
    if (!isPlainObject(value)) {
        return false;
    }
    if (!isNonEmptyId(value.id) || !isNonEmptyId(value.trackId)) {
        return false;
    }
    if (
        !isFiniteNonNegative(value.startBeat) ||
        !isFiniteNonNegative(value.endBeat) ||
        value.endBeat <= value.startBeat
    ) {
        return false;
    }
    if (value.type !== 'audio' && value.type !== 'midi') {
        return false;
    }
    if (value.midiOffsetBeats !== undefined) {
        if (typeof value.midiOffsetBeats !== 'number' || !Number.isFinite(value.midiOffsetBeats)) {
            return false;
        }
    }
    if (value.audioOffsetBeats !== undefined) {
        if (typeof value.audioOffsetBeats !== 'number' || !Number.isFinite(value.audioOffsetBeats)) {
            return false;
        }
    }
    if (typeof value.fadeInBeats !== 'number' || typeof value.fadeOutBeats !== 'number') {
        return false;
    }
    if (typeof value.gain !== 'number' || typeof value.color !== 'string') {
        return false;
    }
    if (typeof value.locked !== 'boolean' || typeof value.muted !== 'boolean') {
        return false;
    }
    return hasExactAudioSourceFields(value);
}

function validateOwners(state: TrackState): readonly NormalizedOwner[] | null {
    const normalized = createClipWriteTargetIndex(state);
    if (normalized.status !== 'valid') {
        return null;
    }

    for (const owner of normalized.tracks) {
        for (const normalizedClip of owner.clips) {
            if (!validateClip(normalizedClip.source)) {
                return null;
            }
        }
    }
    return normalized.tracks;
}

function isValidComputedTime(value: number): boolean {
    return Number.isFinite(value) && value >= 0;
}

function isValidComputedOffset(value: number): boolean {
    return Number.isFinite(value);
}

function hasValidInsertedClipTimes(clip: Clip, operation: InsertGlobalTimeOperation): boolean {
    if (clip.endBeat <= operation.atBeat) {
        return true;
    }
    if (clip.startBeat >= operation.atBeat) {
        if (!isValidComputedTime(clip.startBeat + operation.durationBeats)) {
            return false;
        }
        return isValidComputedTime(clip.endBeat + operation.durationBeats);
    }
    if (
        clip.type === 'audio' &&
        !isValidComputedOffset(
            (clip.audioOffsetBeats ?? 0) + (operation.atBeat - clip.startBeat) * consumedStretchFactor(clip)
        )
    ) {
        return false;
    }
    return isValidComputedTime(clip.endBeat + operation.durationBeats);
}

function hasValidDeleteOffset(clip: Clip, operationEndBeat: number): boolean {
    const audioOffsetBeats = clip.audioOffsetBeats ?? 0;
    return isValidComputedOffset(audioOffsetBeats + (operationEndBeat - clip.startBeat));
}

function hasValidDeleteMidiSplitTimes(clip: Clip, splitTimelineBeat: number, discardTimelineBeat: number): boolean {
    if (clip.type !== 'midi') {
        return true;
    }
    const midiOffsetBeats = clip.midiOffsetBeats ?? 0;
    if (!isValidComputedTime(splitTimelineBeat - clip.startBeat + midiOffsetBeats)) {
        return false;
    }
    return isValidComputedTime(discardTimelineBeat - clip.startBeat + midiOffsetBeats);
}

function hasValidDeletedClipTimes(clip: Clip, operation: DeleteGlobalTimeOperation): boolean {
    const durationBeats = operation.endBeat - operation.startBeat;
    if (clip.endBeat <= operation.startBeat) {
        return true;
    }
    if (clip.startBeat >= operation.endBeat) {
        if (!isValidComputedTime(clip.startBeat - durationBeats)) {
            return false;
        }
        return isValidComputedTime(clip.endBeat - durationBeats);
    }
    if (clip.startBeat >= operation.startBeat && clip.endBeat <= operation.endBeat) {
        return true;
    }
    if (clip.startBeat < operation.startBeat && clip.endBeat > operation.endBeat) {
        if (!isValidComputedTime(clip.endBeat - durationBeats)) {
            return false;
        }
        if (!hasValidDeleteOffset(clip, operation.endBeat)) {
            return false;
        }
        return hasValidDeleteMidiSplitTimes(clip, operation.endBeat, operation.startBeat);
    }
    if (clip.startBeat < operation.startBeat) {
        return hasValidDeleteMidiSplitTimes(clip, operation.startBeat, operation.startBeat);
    }
    if (!isValidComputedTime(clip.endBeat - durationBeats)) {
        return false;
    }
    if (!hasValidDeleteOffset(clip, operation.endBeat)) {
        return false;
    }
    return hasValidDeleteMidiSplitTimes(clip, operation.endBeat, operation.endBeat);
}

function hasValidInsertedMarkerTimes(state: MarkerStoreState, operation: InsertGlobalTimeOperation): boolean {
    for (const marker of state.markers) {
        if (marker.beat >= operation.atBeat && !isValidComputedTime(marker.beat + operation.durationBeats)) {
            return false;
        }
    }
    return true;
}

function hasValidDeletedMarkerTimes(state: MarkerStoreState, operation: DeleteGlobalTimeOperation): boolean {
    const durationBeats = operation.endBeat - operation.startBeat;
    for (const marker of state.markers) {
        if (marker.beat >= operation.endBeat && !isValidComputedTime(marker.beat - durationBeats)) {
            return false;
        }
    }
    for (const section of state.sections) {
        if (section.endBeat <= operation.startBeat) {
            continue;
        }
        if (section.startBeat >= operation.endBeat) {
            if (!isValidComputedTime(section.startBeat - durationBeats)) {
                return false;
            }
            if (!isValidComputedTime(section.endBeat - durationBeats)) {
                return false;
            }
            continue;
        }
        if (section.startBeat >= operation.startBeat && section.endBeat <= operation.endBeat) {
            continue;
        }
        if (section.startBeat < operation.startBeat && section.endBeat > operation.endBeat) {
            if (!isValidComputedTime(section.endBeat - durationBeats)) {
                return false;
            }
            continue;
        }
        if (section.startBeat >= operation.startBeat && !isValidComputedTime(section.endBeat - durationBeats)) {
            return false;
        }
    }
    return true;
}

function hasValidDuplicateCopyTimes(clip: Clip, operation: DuplicateGlobalTimeOperation): boolean {
    if (clip.startBeat < operation.startBeat || clip.endBeat > operation.endBeat) {
        return true;
    }
    const durationBeats = operation.endBeat - operation.startBeat;
    if (!isValidComputedTime(clip.startBeat + durationBeats)) {
        return false;
    }
    return isValidComputedTime(clip.endBeat + durationBeats);
}

function hasValidComputedTimes(
    owners: readonly NormalizedOwner[],
    markerState: MarkerStoreState,
    operation: GlobalTimeOperation
): boolean {
    let insertionOperation: InsertGlobalTimeOperation | null = null;
    if (operation.type === 'insert') {
        insertionOperation = operation;
    }
    if (operation.type === 'duplicate') {
        insertionOperation = {
            type: 'insert',
            atBeat: operation.endBeat,
            durationBeats: operation.endBeat - operation.startBeat,
        };
    }

    for (const owner of owners) {
        if (!owner.acceptsClipUpdate) {
            continue;
        }
        for (const normalizedClip of owner.clips) {
            const clip = normalizedClip.source;
            if (insertionOperation && !hasValidInsertedClipTimes(clip, insertionOperation)) {
                return false;
            }
            if (operation.type === 'duplicate' && !hasValidDuplicateCopyTimes(clip, operation)) {
                return false;
            }
            if (operation.type === 'delete' && !hasValidDeletedClipTimes(clip, operation)) {
                return false;
            }
        }
    }

    if (insertionOperation) {
        return hasValidInsertedMarkerTimes(markerState, insertionOperation);
    }
    if (operation.type !== 'delete') {
        return false;
    }
    return hasValidDeletedMarkerTimes(markerState, operation);
}

function validateMarkerState(state: MarkerStoreState | null): state is MarkerStoreState {
    if (!state || !Array.isArray(state.markers) || !Array.isArray(state.sections)) {
        return false;
    }

    const markerIds = new Set<string>();
    for (const marker of state.markers) {
        if (!isNonEmptyId(marker.id) || markerIds.has(marker.id) || !isFiniteNonNegative(marker.beat)) {
            return false;
        }
        markerIds.add(marker.id);
    }

    const sectionIds = new Set<string>();
    for (const section of state.sections) {
        if (
            !isNonEmptyId(section.id) ||
            sectionIds.has(section.id) ||
            !isFiniteNonNegative(section.startBeat) ||
            !isFiniteNonNegative(section.endBeat) ||
            section.endBeat < section.startBeat
        ) {
            return false;
        }
        sectionIds.add(section.id);
    }
    return true;
}

function createAutomationOwners(owners: readonly NormalizedOwner[]) {
    return owners.map((owner) => ({
        trackId: owner.id,
        eligible: owner.acceptsClipUpdate,
        clipIds: owner.clips.map((clip) => clip.id),
    }));
}

function createMidiOwners(owners: readonly NormalizedOwner[]) {
    return owners.map((owner) => ({
        trackId: owner.id,
        eligible: owner.acceptsClipUpdate,
        clips: owner.clips.map((clip) => {
            const source = clip.source;
            if (source.midiOffsetBeats === undefined) {
                return {
                    clipId: clip.id,
                    startBeat: source.startBeat,
                    endBeat: source.endBeat,
                };
            }
            return {
                clipId: clip.id,
                startBeat: source.startBeat,
                endBeat: source.endBeat,
                midiOffsetBeats: source.midiOffsetBeats,
            };
        }),
    }));
}

function toOwnerTimeOperation(operation: GlobalTimeOperation) {
    if (operation.type === 'insert') {
        return operation;
    }
    if (operation.type === 'delete') {
        return operation;
    }
    return {
        type: 'insert' as const,
        atBeat: operation.endBeat,
        durationBeats: operation.endBeat - operation.startBeat,
    };
}

function createClipIdentityRequests(
    owners: readonly NormalizedOwner[],
    operation: GlobalTimeOperation
): readonly ClipIdentityRequest[] {
    const requests: ClipIdentityRequest[] = [];
    for (const owner of owners) {
        if (!owner.acceptsClipUpdate) {
            continue;
        }
        for (const normalizedClip of owner.clips) {
            const clip = normalizedClip.source;
            if (operation.type === 'insert') {
                if (clip.type === 'audio' && clip.startBeat < operation.atBeat && clip.endBeat > operation.atBeat) {
                    requests.push({
                        role: 'insert-right',
                        sourceTrackId: owner.id,
                        sourceClipId: clip.id,
                    });
                }
                continue;
            }
            if (operation.type === 'duplicate') {
                if (clip.startBeat >= operation.startBeat && clip.endBeat <= operation.endBeat) {
                    requests.push({
                        role: 'duplicate-copy',
                        sourceTrackId: owner.id,
                        sourceClipId: clip.id,
                    });
                }
                continue;
            }

            if (clip.startBeat < operation.startBeat && clip.endBeat > operation.endBeat) {
                requests.push({
                    role: 'delete-right',
                    sourceTrackId: owner.id,
                    sourceClipId: clip.id,
                });
                continue;
            }
            if (clip.startBeat < operation.startBeat && clip.endBeat > operation.startBeat) {
                if (clip.type === 'midi') {
                    requests.push({
                        role: 'delete-discard',
                        sourceTrackId: owner.id,
                        sourceClipId: clip.id,
                    });
                }
                continue;
            }
            if (clip.startBeat < operation.endBeat && clip.endBeat > operation.endBeat) {
                requests.push({
                    role: 'delete-right',
                    sourceTrackId: owner.id,
                    sourceClipId: clip.id,
                });
            }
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
function captureDeleteTakeReKeyTransitions(
    owners: readonly NormalizedOwner[],
    operation: DeleteGlobalTimeOperation,
    nextTrackState: TrackState,
    identities: readonly ClipReplayIdentity[],
    removedClipIds: readonly string[]
): readonly TakeReKeyLaneTransition[] {
    return captureTrackTakeReKeyTransitions({
        owners: owners.filter((owner) => owner.acceptsClipUpdate),
        afterTracks: nextTrackState.tracks,
        reKeyTargets: new Map(
            identities
                .filter((identity) => identity.role === 'delete-right')
                .map((identity) => [identity.sourceClipId, identity.targetClipId])
        ),
        removedClipIds: new Set(removedClipIds),
        deleteStartBeat: operation.startBeat,
        deleteEndBeat: operation.endBeat,
    });
}

function collectTrackStateClipIds(state: TrackState): ReadonlySet<string> {
    const clipIds = new Set<string>();
    for (const track of state.tracks) {
        for (const clip of track.clips) {
            clipIds.add(clip.id);
        }
    }
    return clipIds;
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
    const survivingClipIds = collectTrackStateClipIds(nextTrackState);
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
    if (!isPlainObject(value) || !hasExactKeys(value, CLIP_REPLAY_KEYS)) {
        return false;
    }
    return (
        value.role === request.role &&
        value.sourceTrackId === request.sourceTrackId &&
        value.sourceClipId === request.sourceClipId &&
        isNonEmptyId(value.targetClipId)
    );
}

function isValidSuppliedReplayPlan(
    value: unknown,
    operation: GlobalTimeOperation,
    requests: readonly ClipIdentityRequest[],
    existingClipIds: ReadonlySet<string>
): value is GlobalTimeReplayPlan {
    if (!isPlainObject(value) || !hasExactKeys(value, REPLAY_KEYS) || value.version !== 1) {
        return false;
    }
    const replayOperation = validateOperation(value.operation);
    if (!replayOperation || !operationsMatch(operation, replayOperation)) {
        return false;
    }
    if (!isUnknownArray(value.clips) || value.clips.length !== requests.length) {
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
        let targetClipId = `clip-dt-${randomId.slice(0, 8)}`;
        if (request.role === 'insert-right') {
            targetClipId = `clip-it-${randomId.slice(0, 8)}`;
        }
        if (request.role === 'delete-discard') {
            targetClipId = `clip-dt-discard-${randomId.slice(0, 8)}`;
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

function insertClipGeometry(clip: Clip, operation: InsertGlobalTimeOperation): Clip {
    if (clip.endBeat <= operation.atBeat) {
        return clip;
    }
    if (clip.startBeat >= operation.atBeat) {
        return {
            ...clip,
            startBeat: clip.startBeat + operation.durationBeats,
            endBeat: clip.endBeat + operation.durationBeats,
            // The whole clip relocates past the insert without touching its
            // content offset; the loop anchor rides the same delta so the
            // shift cannot re-roll which passes sound (#4988). Unanchored
            // clips keep the key absent — the inverse plan's snapshot is
            // compared structurally against the normalized live state.
            ...shiftLoopOriginEntry(clip, operation.durationBeats),
        };
    }
    return {
        ...clip,
        endBeat: clip.endBeat + operation.durationBeats,
    };
}

function sourceContentBeatAt(clip: Clip, beat: number): number {
    if (clip.type !== 'audio' || clip.audioOffsetSeconds === undefined) {
        return (clip.audioOffsetBeats ?? 0) + (beat - clip.startBeat) * consumedStretchFactor(clip);
    }
    const tempo = liveTempoTimeline.tempoAtBeat(clip.startBeat);
    const startOffsetSeconds = resolveAudioSourceOffsetSeconds(clip, tempo);
    const elapsedSeconds = liveTempoTimeline.secondsAtBeat(beat) - liveTempoTimeline.secondsAtBeat(clip.startBeat);
    return (
        (getAudioSourcePositionSeconds(startOffsetSeconds, elapsedSeconds, consumedStretchFactor(clip)) * tempo) / 60
    );
}

function splitInsertedAudioClip(
    clip: Clip,
    operation: InsertGlobalTimeOperation,
    identity: ClipReplayIdentity,
    trackId: string
): { leftClip: Clip; rightClip: Clip; record: SplitAudioInsertRecord } | null {
    const leftSource = prepareAudioClipCutFields(clip, clip.startBeat, 0);
    const rightSource = prepareAudioClipCutFields(clip, operation.atBeat, operation.durationBeats);
    if (!leftSource || !rightSource) {
        return null;
    }
    const timelineDelta = operation.atBeat - clip.startBeat;
    const contentDelta = timelineDelta * consumedStretchFactor(clip);
    const leftClip: Clip = {
        ...clip,
        endBeat: operation.atBeat,
        name: `${clip.name} (L)`,
        ...leftSource,
    };
    const rightClip: Clip = {
        ...clip,
        id: identity.targetClipId,
        startBeat: operation.atBeat + operation.durationBeats,
        endBeat: clip.endBeat + operation.durationBeats,
        name: `${clip.name} (R)`,
        audioOffsetBeats: (clip.audioOffsetBeats ?? 0) + contentDelta,
        ...shiftLoopOriginEntry(clip, timelineDelta - contentDelta + operation.durationBeats),
        ...rightSource,
    };
    const record: SplitAudioInsertRecord = {
        sourceTrackId: trackId,
        sourceClip: clip,
        fragmentClipId: identity.targetClipId,
        clipRelativeSplitBeats: timelineDelta,
        contentSplitBeats: sourceContentBeatAt(clip, operation.atBeat),
        absoluteSplitBeats: operation.atBeat,
    };
    return { leftClip, rightClip, record };
}

function prepareInsertedTracks(
    state: TrackState,
    owners: readonly NormalizedOwner[],
    operation: InsertGlobalTimeOperation,
    identities: readonly ClipReplayIdentity[]
): { state: TrackState; splitAudioClips: SplitAudioInsertRecord[] } | null {
    const identityIndex = indexClipIdentities(identities);
    const splitAudioClips: SplitAudioInsertRecord[] = [];
    let changed = false;
    const tracks: Track[] = [];
    for (const owner of owners) {
        if (!owner.acceptsClipUpdate) {
            tracks.push(owner.source);
            continue;
        }
        let trackChanged = false;
        const clips: Clip[] = [];
        for (const normalizedClip of owner.clips) {
            const source = normalizedClip.source;
            if (source.type === 'audio' && source.startBeat < operation.atBeat && source.endBeat > operation.atBeat) {
                const identity = getClipIdentity(identityIndex, 'insert-right', owner.id, source.id);
                const split = splitInsertedAudioClip(source, operation, identity, owner.id);
                if (!split) {
                    return null;
                }
                trackChanged = true;
                clips.push(split.leftClip, split.rightClip);
                splitAudioClips.push(split.record);
                continue;
            }
            const clip = insertClipGeometry(source, operation);
            if (clip !== source) {
                trackChanged = true;
            }
            clips.push(clip);
        }
        if (!trackChanged) {
            tracks.push(owner.source);
            continue;
        }
        changed = true;
        tracks.push({ ...owner.source, clips });
    }
    if (!changed) {
        return { state, splitAudioClips };
    }
    return { state: { ...state, tracks }, splitAudioClips };
}

/** A looping MIDI source's cut: the target copies the whole loop and the source keeps it. */
function loopCopyingSplit(clip: Clip, newClipId: string, cutBeat: number) {
    return {
        sourceClipId: clip.id,
        newClipId,
        splitBeat: cutBeat - clip.startBeat + (clip.midiOffsetBeats ?? 0),
        copiesLoopMaterial: true as const,
    };
}

function prepareDeletedTracks(
    state: TrackState,
    owners: readonly NormalizedOwner[],
    operation: DeleteGlobalTimeOperation,
    identities: readonly ClipReplayIdentity[],
    retainWindowsFor: (clip: Clip) => readonly { start: number; end: number }[]
): {
    state: TrackState;
    splits: Array<{
        sourceClipId: string;
        newClipId: string;
        splitBeat: number;
        discardBeforeBeat?: number;
        retainOnSourceWindows?: readonly { start: number; end: number }[];
        copiesLoopMaterial?: true;
    }>;
    removeClipIds: string[];
} | null {
    const duration = operation.endBeat - operation.startBeat;
    const identityIndex = indexClipIdentities(identities);
    const splits: Array<{
        sourceClipId: string;
        newClipId: string;
        splitBeat: number;
        discardBeforeBeat?: number;
        retainOnSourceWindows?: readonly { start: number; end: number }[];
        copiesLoopMaterial?: true;
    }> = [];
    const removeClipIds: string[] = [];
    let changed = false;
    const tracks: Track[] = [];

    for (const owner of owners) {
        if (!owner.acceptsClipUpdate) {
            tracks.push(owner.source);
            continue;
        }
        let trackChanged = false;
        const clips: Clip[] = [];
        for (const normalizedClip of owner.clips) {
            const clip = normalizedClip.source;
            if (clip.endBeat <= operation.startBeat) {
                clips.push(clip);
                continue;
            }
            if (clip.startBeat >= operation.endBeat) {
                const source = prepareAudioClipCutFields(clip, clip.startBeat, -duration);
                if (!source) {
                    return null;
                }
                trackChanged = true;
                clips.push({
                    ...clip,
                    startBeat: clip.startBeat - duration,
                    endBeat: clip.endBeat - duration,
                    // The whole clip relocates ahead of the deleted range
                    // without touching its content offset; the loop anchor
                    // rides the same delta (#4988). Unanchored clips keep the
                    // key absent — the inverse plan's snapshot is compared
                    // structurally against the normalized live state.
                    ...shiftLoopOriginEntry(clip, -duration),
                    ...source,
                });
                continue;
            }
            if (clip.startBeat >= operation.startBeat && clip.endBeat <= operation.endBeat) {
                trackChanged = true;
                removeClipIds.push(clip.id);
                continue;
            }
            if (clip.startBeat < operation.startBeat && clip.endBeat > operation.endBeat) {
                const leftSource = prepareAudioClipCutFields(clip, clip.startBeat, 0);
                const rightSource = prepareAudioClipCutFields(clip, operation.endBeat, -duration);
                if (!leftSource || !rightSource) {
                    return null;
                }
                trackChanged = true;
                const identity = getClipIdentity(identityIndex, 'delete-right', owner.id, clip.id);
                // The fragment anchor follows the basis it creates (#4988):
                // `deletedRightContentEntry`. A looping MIDI source keeps its
                // whole loop on both fragments, each with the loop length the
                // source played.
                clips.push(
                    {
                        ...clip,
                        endBeat: operation.startBeat,
                        name: `${clip.name} (L)`,
                        ...loopingMidiLengthEntry(clip),
                        ...leftSource,
                    },
                    {
                        ...clip,
                        id: identity.targetClipId,
                        startBeat: operation.startBeat,
                        endBeat: clip.endBeat - duration,
                        name: `${clip.name} (R)`,
                        audioOffsetBeats: (clip.audioOffsetBeats ?? 0) + (operation.endBeat - clip.startBeat),
                        ...deletedRightContentEntry(clip, operation),
                        ...rightSource,
                    }
                );
                if (continuesLoopingMidiPhase(clip)) {
                    splits.push(loopCopyingSplit(clip, identity.targetClipId, operation.endBeat));
                } else if (clip.type === 'midi') {
                    // #5112 — the left fragment keeps the media its comp
                    // regions play across the cut, not only what is stored
                    // before it.
                    const retainWindows = retainWindowsFor(clip);
                    const split: (typeof splits)[number] = {
                        sourceClipId: clip.id,
                        newClipId: identity.targetClipId,
                        splitBeat: operation.endBeat - clip.startBeat + (clip.midiOffsetBeats ?? 0),
                        discardBeforeBeat: operation.startBeat - clip.startBeat + (clip.midiOffsetBeats ?? 0),
                    };
                    if (retainWindows.length > 0) {
                        split.retainOnSourceWindows = retainWindows;
                    }
                    splits.push(split);
                }
                continue;
            }
            if (clip.startBeat < operation.startBeat) {
                const source = prepareAudioClipCutFields(clip, clip.startBeat, 0);
                if (!source) {
                    return null;
                }
                trackChanged = true;
                clips.push({ ...clip, endBeat: operation.startBeat, ...loopingMidiLengthEntry(clip), ...source });
                if (continuesLoopingMidiPhase(clip)) {
                    // A looping clip keeps its whole loop: the discard copy
                    // takes the rows only to be removed, leaving the source's.
                    const identity = getClipIdentity(identityIndex, 'delete-discard', owner.id, clip.id);
                    splits.push(loopCopyingSplit(clip, identity.targetClipId, operation.startBeat));
                    removeClipIds.push(identity.targetClipId);
                } else if (clip.type === 'midi') {
                    const mediaSplit = operation.startBeat - clip.startBeat + (clip.midiOffsetBeats ?? 0);
                    const identity = getClipIdentity(identityIndex, 'delete-discard', owner.id, clip.id);
                    const retainWindows = retainWindowsFor(clip);
                    const split: (typeof splits)[number] = {
                        sourceClipId: clip.id,
                        newClipId: identity.targetClipId,
                        splitBeat: mediaSplit,
                        discardBeforeBeat: mediaSplit,
                    };
                    if (retainWindows.length > 0) {
                        split.retainOnSourceWindows = retainWindows;
                    }
                    splits.push(split);
                    removeClipIds.push(identity.targetClipId);
                }
                continue;
            }

            trackChanged = true;
            const identity = getClipIdentity(identityIndex, 'delete-right', owner.id, clip.id);
            const source = prepareAudioClipCutFields(clip, operation.endBeat, -duration);
            if (!source) {
                return null;
            }
            // Same per-basis law as the spanning fragment above (#4988).
            clips.push({
                ...clip,
                id: identity.targetClipId,
                startBeat: operation.startBeat,
                endBeat: clip.endBeat - duration,
                audioOffsetBeats: (clip.audioOffsetBeats ?? 0) + (operation.endBeat - clip.startBeat),
                ...deletedRightContentEntry(clip, operation),
                ...source,
            });
            if (continuesLoopingMidiPhase(clip)) {
                splits.push(loopCopyingSplit(clip, identity.targetClipId, operation.endBeat));
                removeClipIds.push(clip.id);
            } else if (clip.type === 'midi') {
                const mediaSplit = operation.endBeat - clip.startBeat + (clip.midiOffsetBeats ?? 0);
                splits.push({
                    sourceClipId: clip.id,
                    newClipId: identity.targetClipId,
                    splitBeat: mediaSplit,
                    discardBeforeBeat: mediaSplit,
                });
                removeClipIds.push(clip.id);
            }
        }
        if (!trackChanged) {
            tracks.push(owner.source);
            continue;
        }
        changed = true;
        tracks.push({ ...owner.source, clips });
    }

    if (!changed) {
        return { state, splits, removeClipIds };
    }
    return {
        state: { ...state, tracks },
        splits,
        removeClipIds,
    };
}

function prepareDuplicatedTracks(
    state: TrackState,
    owners: readonly NormalizedOwner[],
    operation: DuplicateGlobalTimeOperation,
    identities: readonly ClipReplayIdentity[]
): {
    state: TrackState;
    copies: Array<{ sourceClipId: string; newClipId: string }>;
} {
    const duration = operation.endBeat - operation.startBeat;
    const insertOperation: InsertGlobalTimeOperation = {
        type: 'insert',
        atBeat: operation.endBeat,
        durationBeats: duration,
    };
    const identityIndex = indexClipIdentities(identities);
    const copies: Array<{ sourceClipId: string; newClipId: string }> = [];
    let changed = false;
    const tracks: Track[] = [];

    for (const owner of owners) {
        if (!owner.acceptsClipUpdate) {
            tracks.push(owner.source);
            continue;
        }
        let trackChanged = false;
        const clips: Clip[] = [];
        for (const normalizedClip of owner.clips) {
            const shifted = insertClipGeometry(normalizedClip.source, insertOperation);
            if (shifted !== normalizedClip.source) {
                trackChanged = true;
            }
            clips.push(shifted);
        }
        for (const normalizedClip of owner.clips) {
            const clip = normalizedClip.source;
            if (clip.startBeat < operation.startBeat || clip.endBeat > operation.endBeat) {
                continue;
            }
            trackChanged = true;
            const identity = getClipIdentity(identityIndex, 'duplicate-copy', owner.id, clip.id);
            clips.push({
                ...clip,
                id: identity.targetClipId,
                startBeat: clip.startBeat + duration,
                endBeat: clip.endBeat + duration,
                // The copy carries the source's loop anchor shifted to its own
                // placement: a copy is the same looped clip elsewhere, so its
                // window and pass count must read identically (#4988).
                // Unanchored clips keep the key absent — the inverse plan's
                // snapshot is compared structurally against the normalized
                // live state.
                ...shiftLoopOriginEntry(clip, duration),
            });
            if (clip.type === 'midi') {
                copies.push({ sourceClipId: clip.id, newClipId: identity.targetClipId });
            }
        }
        if (!trackChanged) {
            tracks.push(owner.source);
            continue;
        }
        changed = true;
        tracks.push({ ...owner.source, clips });
    }

    if (!changed) {
        return { state, copies };
    }
    return {
        state: { ...state, tracks },
        copies,
    };
}

function prepareInsertedMarkerState(state: MarkerStoreState, operation: InsertGlobalTimeOperation): MarkerStoreState {
    const markers = [];
    for (const marker of state.markers) {
        if (marker.beat < operation.atBeat) {
            markers.push(marker);
            continue;
        }
        markers.push({ ...marker, beat: marker.beat + operation.durationBeats });
    }
    if (markers.every((marker, index) => marker === state.markers[index])) {
        return state;
    }
    return { ...state, markers };
}

function allocateRightSectionFragmentId(input: {
    sourceId: string;
    operation: DeleteGlobalTimeOperation;
    usedIds: Set<string>;
}): string {
    const baseId = `${input.sourceId}:time-delete-right:${input.operation.startBeat}:${input.operation.endBeat}`;
    let candidate = baseId;
    let suffix = 1;
    while (input.usedIds.has(candidate)) {
        candidate = `${baseId}:${suffix}`;
        suffix += 1;
    }
    input.usedIds.add(candidate);
    return candidate;
}

function prepareDeletedMarkerState(state: MarkerStoreState, operation: DeleteGlobalTimeOperation): MarkerStoreState {
    const duration = operation.endBeat - operation.startBeat;
    let changed = false;
    const markers = [];
    for (const marker of state.markers) {
        if (marker.beat >= operation.startBeat && marker.beat < operation.endBeat) {
            changed = true;
            continue;
        }
        if (marker.beat >= operation.endBeat) {
            changed = true;
            markers.push({ ...marker, beat: marker.beat - duration });
            continue;
        }
        markers.push(marker);
    }

    const sections = [];
    const usedSectionIds = new Set(state.sections.map((section) => section.id));
    for (const section of state.sections) {
        if (section.endBeat <= operation.startBeat) {
            sections.push(section);
            continue;
        }
        if (section.startBeat >= operation.endBeat) {
            changed = true;
            sections.push({
                ...section,
                startBeat: section.startBeat - duration,
                endBeat: section.endBeat - duration,
            });
            continue;
        }
        if (section.startBeat >= operation.startBeat && section.endBeat <= operation.endBeat) {
            changed = true;
            continue;
        }
        if (section.startBeat < operation.startBeat && section.endBeat > operation.endBeat) {
            changed = true;
            const rightSectionId = allocateRightSectionFragmentId({
                sourceId: section.id,
                operation,
                usedIds: usedSectionIds,
            });
            sections.push(
                {
                    ...section,
                    endBeat: operation.startBeat,
                    name: `${section.name} (L)`,
                },
                {
                    ...section,
                    id: rightSectionId,
                    startBeat: operation.startBeat,
                    endBeat: section.endBeat - duration,
                    name: `${section.name} (R)`,
                }
            );
            continue;
        }
        if (section.startBeat < operation.startBeat) {
            changed = true;
            sections.push({ ...section, endBeat: operation.startBeat });
            continue;
        }
        changed = true;
        sections.push({
            ...section,
            startBeat: operation.startBeat,
            endBeat: section.endBeat - duration,
        });
    }

    if (!changed) {
        return state;
    }
    return { ...state, markers, sections };
}

function prepareLocalState(
    trackState: TrackState,
    markerState: MarkerStoreState,
    owners: readonly NormalizedOwner[],
    operation: GlobalTimeOperation,
    clipIdentities: readonly ClipReplayIdentity[],
    retainWindowsFor: (clip: Clip) => readonly { start: number; end: number }[]
): PlannedLocalState | null {
    if (operation.type === 'insert') {
        const inserted = prepareInsertedTracks(trackState, owners, operation, clipIdentities);
        if (!inserted) {
            return null;
        }
        return {
            trackState: inserted.state,
            markerState: prepareInsertedMarkerState(markerState, operation),
            clipIdentities,
            splitAudioClips: inserted.splitAudioClips,
            midiOperation: operation,
        };
    }
    if (operation.type === 'duplicate') {
        const duplicated = prepareDuplicatedTracks(trackState, owners, operation, clipIdentities);
        const insertOperation: InsertGlobalTimeOperation = {
            type: 'insert',
            atBeat: operation.endBeat,
            durationBeats: operation.endBeat - operation.startBeat,
        };
        return {
            trackState: duplicated.state,
            markerState: prepareInsertedMarkerState(markerState, insertOperation),
            clipIdentities,
            splitAudioClips: [],
            midiOperation: {
                ...operation,
                copies: duplicated.copies,
            },
        };
    }

    const deleted = prepareDeletedTracks(trackState, owners, operation, clipIdentities, retainWindowsFor);
    if (!deleted) {
        return null;
    }
    return {
        trackState: deleted.state,
        markerState: prepareDeletedMarkerState(markerState, operation),
        clipIdentities,
        splitAudioClips: [],
        midiOperation: {
            ...operation,
            splits: deleted.splits,
            removeClipIds: deleted.removeClipIds,
        },
    };
}

function createLocalHandle<TState>(input: {
    name: string;
    capturedState: TState;
    nextState: TState;
    read: () => TState | null;
    write: (state: TState) => void;
}): PreparedHandle {
    const hasChanges = input.capturedState !== input.nextState;
    let phase: TransactionPhase = 'closed';
    if (hasChanges) {
        phase = 'prepared';
    }

    function apply(): boolean {
        if (phase === 'publishing') {
            return false;
        }
        if (phase !== 'prepared') {
            phase = 'closed';
            return false;
        }
        if (input.read() !== input.capturedState) {
            phase = 'closed';
            return false;
        }

        phase = 'publishing';
        try {
            input.write(input.nextState);
        } catch (error) {
            const publishedState = input.read();
            if (publishedState === input.nextState) {
                phase = 'applied';
                const compensationFailures: unknown[] = [];
                try {
                    if (!revert()) {
                        compensationFailures.push(new Error(`${input.name} compensation returned false`));
                    }
                } catch (error) {
                    compensationFailures.push(error);
                }
                if (compensationFailures.length > 0) {
                    throw new UnrecoveredGlobalTimeStateError(error, compensationFailures);
                }
                throw error;
            }
            phase = 'closed';
            if (publishedState !== input.capturedState) {
                const unsafeCompensation = new Error(
                    `${input.name} cannot safely compensate an unexpected published reference`
                );
                throw new UnrecoveredGlobalTimeStateError(error, [unsafeCompensation]);
            }
            throw error;
        }
        const publishedState = input.read();
        if (publishedState !== input.nextState) {
            phase = 'closed';
            if (publishedState !== input.capturedState) {
                const verificationFailure = new Error(`${input.name} did not publish the prepared state`);
                const unsafeCompensation = new Error(
                    `${input.name} cannot safely compensate an unexpected published reference`
                );
                throw new UnrecoveredGlobalTimeStateError(verificationFailure, [unsafeCompensation]);
            }
            return false;
        }
        phase = 'applied';
        return true;
    }

    function revert(): boolean {
        if (phase !== 'applied') {
            phase = 'closed';
            return false;
        }
        if (input.read() !== input.nextState) {
            phase = 'closed';
            return false;
        }

        phase = 'publishing';
        try {
            input.write(input.capturedState);
        } catch (error) {
            phase = 'closed';
            throw error;
        }
        phase = 'closed';
        return input.read() === input.capturedState;
    }

    return {
        name: input.name,
        hasChanges,
        apply,
        revert,
    };
}

function asPreparedHandle(
    name: string,
    preparation: { hasChanges: boolean; apply: () => boolean; revert: () => boolean }
) {
    return {
        name,
        hasChanges: preparation.hasChanges,
        apply: preparation.apply,
        revert: preparation.revert,
    };
}

function collectExistingClipIds(owners: readonly NormalizedOwner[]): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const owner of owners) {
        for (const clip of owner.clips) {
            ids.add(clip.id);
        }
    }
    return ids;
}

function compensateAppliedHandles(applied: readonly PreparedHandle[]): unknown[] {
    const failures: unknown[] = [];
    for (let index = applied.length - 1; index >= 0; index--) {
        const handle = applied[index];
        if (!handle) {
            continue;
        }
        try {
            if (!handle.revert()) {
                failures.push(new Error(`${handle.name} compensation returned false`));
            }
        } catch (error) {
            failures.push(error);
        }
    }
    return failures;
}

function cloneOwnerInversePlan(preparation: {
    hasChanges: boolean;
    inversePlan: Record<string, unknown> | null;
}): Record<string, unknown> | null | false {
    if (!preparation.hasChanges) {
        if (preparation.inversePlan !== null) {
            return false;
        }
        return null;
    }
    if (preparation.inversePlan === null) {
        return false;
    }

    const cloned = timeOperationStateCodec.cloneJsonPlan(preparation.inversePlan);
    if (cloned) {
        return cloned;
    }
    const encoded = timeOperationStateCodec.encodeOpaqueJsonPlan(preparation.inversePlan);
    if (!encoded) {
        return false;
    }
    return encoded;
}

function createCombinedInversePlan(input: {
    expectedTrackState: TrackState;
    replacementTrackState: TrackState;
    expectedMarkerState: MarkerStoreState;
    replacementMarkerState: MarkerStoreState;
    automationPreparation: ReturnType<TimeOperationDependencies['prepareAutomationTimeOperation']>;
    midiPreparation: ReturnType<TimeOperationDependencies['prepareMidiGlobalTimeTransaction']>;
    timelineMapPreparation: ReturnType<TimeOperationDependencies['prepareTimelineMapTimeOperation']>;
    clipSatellitePreparation: { hasChanges: boolean; inversePlan: Record<string, unknown> | null };
    takeLanes: Record<string, unknown> | null;
}): Record<string, unknown> | null {
    const expectedTrackState = timeOperationStateCodec.encodeTrackState(input.expectedTrackState);
    const replacementTrackState = timeOperationStateCodec.encodeTrackState(input.replacementTrackState);
    const expectedMarkerState = timeOperationStateCodec.encodeMarkerState(input.expectedMarkerState);
    const replacementMarkerState = timeOperationStateCodec.encodeMarkerState(input.replacementMarkerState);
    if (!expectedTrackState || !replacementTrackState || !expectedMarkerState || !replacementMarkerState) {
        return null;
    }

    const automation = cloneOwnerInversePlan(input.automationPreparation);
    const midi = cloneOwnerInversePlan(input.midiPreparation);
    const timelineMap = cloneOwnerInversePlan(input.timelineMapPreparation);
    const clipSatellites = cloneOwnerInversePlan(input.clipSatellitePreparation);
    if (automation === false || midi === false || timelineMap === false || clipSatellites === false) {
        return null;
    }

    return {
        version: 1,
        scope: 'global',
        local: {
            version: 1,
            expected: {
                trackState: expectedTrackState,
                markerState: expectedMarkerState,
            },
            replacement: {
                trackState: replacementTrackState,
                markerState: replacementMarkerState,
            },
        },
        automation,
        midi,
        timelineMap,
        clipSatellites,
        takeLanes: input.takeLanes,
    };
}

type AutomationLanePoint = AutomationLaneValue['points'][number];

function shiftPointsByDelta(points: readonly AutomationLanePoint[], deltaBeats: number): AutomationLanePoint[] | null {
    const shifted: AutomationLanePoint[] = [];
    for (const point of points) {
        const beat = point.beat + deltaBeats;
        if (!Number.isFinite(beat)) {
            return null;
        }
        shifted.push({ ...point, beat });
    }
    return shifted;
}

function shiftAutomationLanePoints(lane: AutomationLaneValue, deltaBeats: number): AutomationLaneValue | null {
    const points = shiftPointsByDelta(lane.points, deltaBeats);
    if (!points) {
        return null;
    }
    let trimPoints: AutomationLanePoint[] | undefined;
    if (lane.trimPoints !== undefined) {
        const shiftedTrim = shiftPointsByDelta(lane.trimPoints, deltaBeats);
        if (!shiftedTrim) {
            return null;
        }
        trimPoints = shiftedTrim;
    }
    let ghostPoints: AutomationLanePoint[] | undefined;
    if (lane.ghostPoints !== undefined) {
        const shiftedGhost = shiftPointsByDelta(lane.ghostPoints, deltaBeats);
        if (!shiftedGhost) {
            return null;
        }
        ghostPoints = shiftedGhost;
    }
    return {
        ...lane,
        points,
        ...(trimPoints === undefined ? {} : { trimPoints }),
        ...(ghostPoints === undefined ? {} : { ghostPoints }),
    };
}

function captureInsertTakeReKeyTransitions(
    splitAudioClips: readonly SplitAudioInsertRecord[],
    operation: InsertGlobalTimeOperation
): readonly TakeReKeyLaneTransition[] {
    if (splitAudioClips.length === 0) {
        return [];
    }
    const windowsByTrackId = new Map<string, TakeReKeyClipWindow[]>();
    for (const record of splitAudioClips) {
        const trackWindows = windowsByTrackId.get(record.sourceTrackId) ?? [];
        trackWindows.push(
            {
                sourceClipId: record.sourceClip.id,
                targetClipId: record.sourceClip.id,
                sourceStartBeat: record.sourceClip.startBeat,
                sourceEndBeat: operation.atBeat,
                targetStartBeat: record.sourceClip.startBeat,
                targetEndBeat: operation.atBeat,
            },
            {
                sourceClipId: record.sourceClip.id,
                targetClipId: record.fragmentClipId,
                sourceStartBeat: operation.atBeat,
                sourceEndBeat: record.sourceClip.endBeat,
                targetStartBeat: operation.atBeat + operation.durationBeats,
                targetEndBeat: record.sourceClip.endBeat + operation.durationBeats,
            }
        );
        windowsByTrackId.set(record.sourceTrackId, trackWindows);
    }
    return captureTakeReKeyTransitions({
        sourceClips: splitAudioClips.map((record) => record.sourceClip),
        windowsByTrackId,
        removedClipIds: new Set(),
        deleteStartBeat: operation.atBeat,
        deleteEndBeat: operation.atBeat,
        operationKind: 'clip-transform',
    });
}

function rejectResult(): RejectedGlobalTimeResult {
    return {
        status: 'rejected',
        hasChanges: false,
        replayPlan: null,
        inversePlan: null,
    };
}

export function executeGlobalTimeOperation(input: ExecuteGlobalTimeOperationInput): GlobalTimeResult {
    const deps = timeOperationDependencies.read('executeGlobalTimeOperation');

    const validatedInput = validateInput(input);
    if (!validatedInput) {
        return rejectResult();
    }

    const trackState = getTrackState();
    if (!trackState) {
        return rejectResult();
    }
    const owners = validateOwners(trackState);
    const markerState = markerStore.value;
    if (!owners || !validateMarkerState(markerState)) {
        return rejectResult();
    }
    if (!hasValidComputedTimes(owners, markerState, validatedInput.operation)) {
        return rejectResult();
    }

    const ownerOperation = toOwnerTimeOperation(validatedInput.operation);
    const transportPreparation = deps.prepareTimelineMapTimeOperation({
        operation: ownerOperation,
    });
    if (transportPreparation.status !== 'ready') {
        return rejectResult();
    }

    const existingClipIds = collectExistingClipIds(owners);
    const clipRequests = createClipIdentityRequests(owners, validatedInput.operation);
    let clipIdentities: readonly ClipReplayIdentity[];
    let suppliedReplayPlan: GlobalTimeReplayPlan | null = null;
    if (validatedInput.suppliedReplayPlan === undefined) {
        const allocated = allocateClipReplayPlan(clipRequests, existingClipIds);
        if (!allocated) {
            return rejectResult();
        }
        clipIdentities = allocated;
    } else {
        if (
            !isValidSuppliedReplayPlan(
                validatedInput.suppliedReplayPlan,
                validatedInput.operation,
                clipRequests,
                existingClipIds
            )
        ) {
            return rejectResult();
        }
        suppliedReplayPlan = validatedInput.suppliedReplayPlan;
        clipIdentities = suppliedReplayPlan.clips;
    }

    // #5112 — a comped loop-pass clip's surviving left piece plays pass media
    // stored deeper in the shared note array than the cut. Read from the lane
    // before any handle publishes — the same pre-publication live read the
    // take re-key capture below makes — so the splits can keep the played
    // windows on the fragments that resolve them.
    const deleteOperation = validatedInput.operation.type === 'delete' ? validatedInput.operation : null;
    const retainWindowsFor: (clip: Clip) => readonly { start: number; end: number }[] = deleteOperation
        ? (clip) =>
              collectCompPlayedMediaWindows({ trackId: clip.trackId, clip, pieceEndBeat: deleteOperation.startBeat })
        : () => [];

    const local = prepareLocalState(
        trackState,
        markerState,
        owners,
        validatedInput.operation,
        clipIdentities,
        retainWindowsFor
    );
    if (!local) {
        return rejectResult();
    }
    const clipIdentityTransition = collectClipIdentityTransition(owners, validatedInput.operation, clipIdentities);
    if (
        !clipIdentityTransition ||
        !clipIdentityTransitionMatchesPreparedState(clipIdentityTransition, existingClipIds, local.trackState)
    ) {
        return rejectResult();
    }
    const retiredClipIds = collectRetiredClipIds(clipIdentityTransition);

    const fragmentSatelliteEntries: { expected: ClipSatelliteEntry; replacement: ClipSatelliteEntry }[] = [];
    const fragmentLaneCopies: AutomationLaneValue[] = [];
    for (const record of local.splitAudioClips) {
        const satellites = prepareClipSplitSatellites({
            clipId: record.sourceClip.id,
            rightClipId: record.fragmentClipId,
            clipRelativeSplitBeats: record.clipRelativeSplitBeats,
            contentSplitBeats: record.contentSplitBeats,
            absoluteSplitBeats: record.absoluteSplitBeats,
        });
        const fragmentEntry = satellites.next[1];
        if (fragmentEntry && (fragmentEntry.gainEnvelope !== null || fragmentEntry.warpState !== null)) {
            fragmentSatelliteEntries.push({
                expected: { clipId: record.fragmentClipId, gainEnvelope: null, warpState: null },
                replacement: fragmentEntry,
            });
        }
        if (validatedInput.operation.type === 'insert') {
            for (const lane of satellites.rightAutomationLanes) {
                const shiftedLane = shiftAutomationLanePoints(lane, validatedInput.operation.durationBeats);
                if (!shiftedLane) {
                    return rejectResult();
                }
                fragmentLaneCopies.push(shiftedLane);
            }
        }
    }

    const automationPreparation = deps.prepareAutomationTimeOperation({
        operation: ownerOperation,
        owners: createAutomationOwners(owners),
        removedClipIds: clipIdentityTransition.removedClipIds,
        clipIdMigrations: clipIdentityTransition.migrations,
        ...(fragmentLaneCopies.length > 0 ? { clipLaneCopies: fragmentLaneCopies } : {}),
    });
    if (automationPreparation.status !== 'ready') {
        return rejectResult();
    }

    const baseSatellitePlan = createClipSatelliteTransitionPlan(clipIdentityTransition);
    if (!baseSatellitePlan) {
        return rejectResult();
    }
    const clipSatellitePlan: ClipSatelliteStateRestorePlan = {
        version: 1,
        expected: {
            version: 1,
            entries: [...baseSatellitePlan.expected.entries, ...fragmentSatelliteEntries.map((pair) => pair.expected)],
        },
        replacement: {
            version: 1,
            entries: [
                ...baseSatellitePlan.replacement.entries,
                ...fragmentSatelliteEntries.map((pair) => pair.replacement),
            ],
        },
    };
    const clipSatellitePreparation = prepareClipSatelliteStateRestore(clipSatellitePlan);
    if (clipSatellitePreparation.status !== 'ready') {
        return rejectResult();
    }
    const midiOwners = createMidiOwners(owners);
    let midiPreparationInput: Parameters<TimeOperationDependencies['prepareMidiGlobalTimeTransaction']>[0] = {
        operation: local.midiOperation,
        owners: midiOwners,
    };
    if (suppliedReplayPlan) {
        midiPreparationInput = {
            ...midiPreparationInput,
            replayPlan: suppliedReplayPlan.midi,
        };
    }
    const midiPreparation = deps.prepareMidiGlobalTimeTransaction(midiPreparationInput);
    if (midiPreparation.status !== 'ready') {
        return rejectResult();
    }

    let replayPlan: GlobalTimeReplayPlan;
    if (suppliedReplayPlan) {
        if (midiPreparation.replayPlan !== suppliedReplayPlan.midi) {
            return rejectResult();
        }
        replayPlan = suppliedReplayPlan;
    } else {
        replayPlan = {
            version: 1,
            operation: validatedInput.operation,
            clips: local.clipIdentities,
            midi: midiPreparation.replayPlan,
        };
    }

    const handles: PreparedHandle[] = [
        createLocalHandle({
            name: 'Arrangement',
            capturedState: trackState,
            nextState: local.trackState,
            read: getTrackState,
            write: setTrackState,
        }),
        createLocalHandle({
            name: 'markers',
            capturedState: markerState,
            nextState: local.markerState,
            read: () => markerStore.value,
            write: (state) => markerStore.set(state),
        }),
        asPreparedHandle('Automation', automationPreparation),
        asPreparedHandle('Transport', transportPreparation),
        asPreparedHandle('MIDI', midiPreparation),
        asPreparedHandle('Clip satellites', clipSatellitePreparation),
    ];
    const changedHandles = handles.filter((handle) => handle.hasChanges);
    if (changedHandles.length === 0) {
        return {
            status: 'no-change',
            hasChanges: false,
            replayPlan,
            inversePlan: null,
        };
    }

    // The clips a delete fully removes take their takes and comp regions with
    // them (#4520). Captured here, before any handle publishes, so the inverse
    // plan restores exactly what the sweep below retires.
    const retiredTakeLanes = captureRetiredTakeLanes(clipIdentityTransition.removedClipIds);
    // A clip the delete re-keys, splits, trims, or shifts keeps its material,
    // so its takes and comp regions follow the surviving fragments instead of
    // retiring (#4841) — the other half of the same sweep.
    const reKeyedTakeLanes =
        validatedInput.operation.type === 'delete'
            ? captureDeleteTakeReKeyTransitions(
                  owners,
                  validatedInput.operation,
                  local.trackState,
                  clipIdentities,
                  clipIdentityTransition.removedClipIds
              )
            : validatedInput.operation.type === 'insert'
              ? captureInsertTakeReKeyTransitions(local.splitAudioClips, validatedInput.operation)
              : [];

    const inversePlan = createCombinedInversePlan({
        expectedTrackState: local.trackState,
        replacementTrackState: trackState,
        expectedMarkerState: local.markerState,
        replacementMarkerState: markerState,
        automationPreparation,
        midiPreparation,
        timelineMapPreparation: transportPreparation,
        clipSatellitePreparation: {
            hasChanges: clipSatellitePreparation.hasChanges,
            inversePlan: clipSatellitePreparation.hasChanges
                ? {
                      version: 1,
                      expected: clipSatellitePlan.replacement,
                      replacement: clipSatellitePlan.expected,
                  }
                : null,
        },
        takeLanes: createTakeLaneTransitionPlan(
            clipIdentityTransition.removedClipIds,
            retiredTakeLanes,
            reKeyedTakeLanes
        ),
    });
    if (!inversePlan) {
        return rejectResult();
    }

    const appliedAll = batchStoreUpdates(() => {
        const applied: PreparedHandle[] = [];
        for (const handle of changedHandles) {
            let appliedSuccessfully: boolean;
            try {
                appliedSuccessfully = handle.apply();
            } catch (error) {
                const compensationFailures = compensateAppliedHandles(applied);
                if (compensationFailures.length > 0) {
                    throw new UnrecoveredGlobalTimeStateError(error, compensationFailures);
                }
                throw error;
            }

            if (!appliedSuccessfully) {
                const failure = new Error(`${handle.name} publication returned false`);
                const compensationFailures = compensateAppliedHandles(applied);
                if (compensationFailures.length > 0) {
                    throw new UnrecoveredGlobalTimeStateError(failure, compensationFailures);
                }
                return false;
            }
            applied.push(handle);
        }

        // Undoable satellites (clip-scoped automation lanes, gain envelopes,
        // warp states) were retired by the handles above; this sweep clears the
        // rest of the per-clip records — clipboard entries and the ephemeral
        // drag-preview and active-recording refs, none of which participate in
        // undo. Every removal is a no-op for an id already dropped.
        removeClipSatelliteData(retiredClipIds);
        // Take-lane state is keyed by clip id too (#4520): a take whose clip
        // the span fully removed is a comp no resolver can play, and its orphan
        // region keeps advancing the comp cursor over the freed span, silencing
        // whatever clip shifts into it. Only the fully-removed ids retire — a
        // re-keyed clip's material is still in the arrangement, so those takes
        // and regions follow their clips' surviving fragments instead (#4841).
        removeTakesForClips(clipIdentityTransition.removedClipIds);
        applyTakeReKeyTransitions(reKeyedTakeLanes);
        return true;
    });

    if (!appliedAll) {
        return rejectResult();
    }
    return {
        status: 'applied',
        hasChanges: true,
        replayPlan,
        inversePlan,
    };
}
