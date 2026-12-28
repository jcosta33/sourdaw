import { type Clip } from '../../models/Track';

import {
    type ClipIdentityRequest,
    type ClipReplayIdentity,
    type MidiReplayPlan,
    type NormalizedOwner,
    type NormalizedStore,
    type SelectedTimeRangeDeletionReplayPlan,
    type SelectedTimeRangeOperation,
    selectedTimeRangeDeletionInput,
} from './selectedTimeRangeDeletionInput';

const OPERATION_KEYS = ['type', 'startBeat', 'endBeat', 'trackIds'] as const;
const REPLAY_KEYS = ['version', 'operation', 'clips', 'midi'] as const;
const CLIP_REPLAY_KEYS = ['role', 'sourceTrackId', 'sourceClipId', 'targetClipId'] as const;
const MIDI_REPLAY_KEYS = ['version', 'notes'] as const;

function createClipIdentityRequests(
    normalized: NormalizedStore,
    operation: SelectedTimeRangeOperation
): readonly ClipIdentityRequest[] {
    const selectedTrackIds = new Set(operation.trackIds);
    const requests: ClipIdentityRequest[] = [];
    for (const owner of normalized.tracks) {
        if (!selectedTrackIds.has(owner.id)) {
            continue;
        }
        for (const normalizedClip of owner.clips) {
            const clip = normalizedClip.source;
            if (clip.startBeat < operation.startBeat && clip.endBeat > operation.endBeat) {
                requests.push({
                    role: 'selected-delete-right',
                    sourceTrackId: owner.id,
                    sourceClipId: clip.id,
                });
            }
        }
    }
    return requests;
}

function collectExistingClipIds(normalized: NormalizedStore): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const owner of normalized.tracks) {
        for (const clip of owner.clips) {
            ids.add(clip.id);
        }
    }
    return ids;
}

function allocateClipIdentities(
    requests: readonly ClipIdentityRequest[],
    existingClipIds: ReadonlySet<string>
): readonly ClipReplayIdentity[] | null {
    const targetIds = new Set<string>();
    const identities: ClipReplayIdentity[] = [];
    for (const request of requests) {
        let generatedUuid: string;
        try {
            generatedUuid = crypto.randomUUID();
        } catch {
            return null;
        }
        const fragment = generatedUuid.slice(0, 8);
        if (fragment.length === 0) {
            return null;
        }
        const targetClipId = `clip-dtr-${fragment}`;
        if (
            !selectedTimeRangeDeletionInput.isNonEmptyId(targetClipId) ||
            existingClipIds.has(targetClipId) ||
            targetIds.has(targetClipId)
        ) {
            return null;
        }
        targetIds.add(targetClipId);
        identities.push({ ...request, targetClipId });
    }
    return identities;
}

function operationsMatch(left: unknown, right: SelectedTimeRangeOperation): boolean {
    if (
        !selectedTimeRangeDeletionInput.isPlainObject(left) ||
        !selectedTimeRangeDeletionInput.hasExactKeys(left, OPERATION_KEYS)
    ) {
        return false;
    }
    if (left.type !== right.type || left.startBeat !== right.startBeat || left.endBeat !== right.endBeat) {
        return false;
    }
    if (!Array.isArray(left.trackIds) || left.trackIds.length !== right.trackIds.length) {
        return false;
    }
    for (const [index, trackId] of right.trackIds.entries()) {
        if (left.trackIds[index] !== trackId) {
            return false;
        }
    }
    return true;
}

function replayClipMatchesRequest(identity: unknown, request: ClipIdentityRequest): identity is ClipReplayIdentity {
    if (
        !selectedTimeRangeDeletionInput.isPlainObject(identity) ||
        !selectedTimeRangeDeletionInput.hasExactKeys(identity, CLIP_REPLAY_KEYS)
    ) {
        return false;
    }
    return (
        identity.role === request.role &&
        identity.sourceTrackId === request.sourceTrackId &&
        identity.sourceClipId === request.sourceClipId &&
        selectedTimeRangeDeletionInput.isNonEmptyId(identity.targetClipId)
    );
}

function validateReplayClipIdentities(
    clips: readonly unknown[],
    requests: readonly ClipIdentityRequest[],
    existingClipIds: ReadonlySet<string>
): boolean {
    const targetIds = new Set<string>();
    for (const [index, request] of requests.entries()) {
        const identity = clips[index];
        if (!replayClipMatchesRequest(identity, request)) {
            return false;
        }
        if (existingClipIds.has(identity.targetClipId) || targetIds.has(identity.targetClipId)) {
            return false;
        }
        targetIds.add(identity.targetClipId);
    }
    return true;
}

function validateSuppliedReplayPlan(
    value: unknown,
    operation: SelectedTimeRangeOperation,
    requests: readonly ClipIdentityRequest[],
    existingClipIds: ReadonlySet<string>
): value is SelectedTimeRangeDeletionReplayPlan {
    if (
        !selectedTimeRangeDeletionInput.isPlainObject(value) ||
        !selectedTimeRangeDeletionInput.hasExactKeys(value, REPLAY_KEYS) ||
        value.version !== 1
    ) {
        return false;
    }
    if (!operationsMatch(value.operation, operation) || !selectedTimeRangeDeletionInput.isUnknownArray(value.clips)) {
        return false;
    }
    if (value.clips.length !== requests.length || !selectedTimeRangeDeletionInput.isPlainObject(value.midi)) {
        return false;
    }

    return validateReplayClipIdentities(value.clips, requests, existingClipIds);
}

function isEmptyMidiReplayPlan(value: unknown): value is MidiReplayPlan {
    if (
        !selectedTimeRangeDeletionInput.isPlainObject(value) ||
        !selectedTimeRangeDeletionInput.hasExactKeys(value, MIDI_REPLAY_KEYS) ||
        value.version !== 1
    ) {
        return false;
    }
    return Array.isArray(value.notes) && value.notes.length === 0;
}

function createEmptyReplayPlan(
    operation: SelectedTimeRangeOperation,
    suppliedReplayPlan: unknown
): SelectedTimeRangeDeletionReplayPlan | null {
    if (suppliedReplayPlan === undefined) {
        return {
            version: 1,
            operation,
            clips: [],
            midi: { version: 1, notes: [] },
        };
    }
    if (
        !validateSuppliedReplayPlan(suppliedReplayPlan, operation, [], new Set<string>()) ||
        !isEmptyMidiReplayPlan(suppliedReplayPlan.midi)
    ) {
        return null;
    }
    return suppliedReplayPlan;
}

function getClipIdentity(
    identities: readonly ClipReplayIdentity[],
    identityIndex: number,
    owner: NormalizedOwner,
    clip: Clip
): ClipReplayIdentity | null {
    const identity = identities[identityIndex];
    if (!identity) {
        return null;
    }
    if (identity.sourceTrackId !== owner.id || identity.sourceClipId !== clip.id) {
        return null;
    }
    return identity;
}

export const selectedTimeRangeDeletionReplayPlan = {
    createClipIdentityRequests,
    collectExistingClipIds,
    allocateClipIdentities,
    validateSuppliedReplayPlan,
    createEmptyReplayPlan,
    getClipIdentity,
};
