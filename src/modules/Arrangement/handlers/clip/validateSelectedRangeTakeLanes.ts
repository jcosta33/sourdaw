import { isRecord } from '#/utils/structuralEquality';

import { type TakeLane } from '../../models/TakeLane';
import { takeLaneStore } from '../../stores/takeLaneStore';

import {
    type DeleteRange,
    mapClipIdByTakeId,
    readReKeyedLaneIdentity,
    readRetiredLaneIdentity,
    reKeyedLaneTouchesOnlySelected,
    retiredLaneTouchesOnlySelected,
    takeLaneIdentitiesConsistent,
} from './validateSelectedRangeTakeLaneRegions';

type TakeLaneOwner = { laneId: string; trackId: string };

type TakeOccurrence = {
    readonly takeId: string;
    readonly clipId: string;
};

type TakeOwnershipState = {
    readonly ownerByTakeId: Map<string, TakeLaneOwner>;
    readonly clipByTakeIdBefore: Map<string, string>;
    readonly clipByTakeIdAfter: Map<string, string>;
    readonly retiredClipByTakeId: Map<string, string>;
    readonly occurrences: TakeOccurrence[];
};

function takeHasValidIdentity(take: unknown): take is { id: string; clipId: string } {
    return isRecord(take) && typeof take.id === 'string' && typeof take.clipId === 'string';
}

function takeLaneOwnerIsValid(owner: TakeLaneOwner): boolean {
    return owner.laneId.length > 0 && owner.trackId.length > 0;
}

function recordTakeOwner(ownerByTakeId: Map<string, TakeLaneOwner>, takeId: string, owner: TakeLaneOwner): boolean {
    const existingOwner = ownerByTakeId.get(takeId);
    if (existingOwner && (existingOwner.laneId !== owner.laneId || existingOwner.trackId !== owner.trackId)) {
        return false;
    }
    if (existingOwner === undefined) {
        ownerByTakeId.set(takeId, owner);
    }
    return true;
}

function recordTakeClip(clips: Map<string, string>, takeId: string, clipId: string): boolean {
    const existingClip = clips.get(takeId);
    if (existingClip !== undefined && existingClip !== clipId) {
        return false;
    }
    clips.set(takeId, clipId);
    return true;
}

function recordRetiredTakeClip(
    retiredClipByTakeId: Map<string, string>,
    retiredTakeIds: ReadonlySet<string> | undefined,
    takeId: string,
    clipId: string
): boolean {
    if (!retiredTakeIds?.has(takeId)) {
        return true;
    }
    const existingRetiredClip = retiredClipByTakeId.get(takeId);
    if (existingRetiredClip !== undefined && existingRetiredClip !== clipId) {
        return false;
    }
    retiredClipByTakeId.set(takeId, clipId);
    return true;
}

type RegisterTakeOwnershipInput = {
    readonly takes: unknown;
    readonly owner: TakeLaneOwner;
    readonly phase: 'before' | 'after';
    readonly retiredTakeIds?: ReadonlySet<string>;
    readonly state: TakeOwnershipState;
};

function registerTakeOwnership(input: RegisterTakeOwnershipInput): boolean {
    if (!Array.isArray(input.takes)) {
        return false;
    }
    for (const take of input.takes) {
        if (!takeHasValidIdentity(take) || !takeLaneOwnerIsValid(input.owner)) {
            return false;
        }
        if (!recordTakeOwner(input.state.ownerByTakeId, take.id, input.owner)) {
            return false;
        }
        const clips = input.phase === 'before' ? input.state.clipByTakeIdBefore : input.state.clipByTakeIdAfter;
        if (!recordTakeClip(clips, take.id, take.clipId)) {
            return false;
        }
        if (!recordRetiredTakeClip(input.state.retiredClipByTakeId, input.retiredTakeIds, take.id, take.clipId)) {
            return false;
        }
        input.state.occurrences.push({ takeId: take.id, clipId: take.clipId });
    }
    return true;
}

function collectTakeIds(takes: readonly unknown[]): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const take of takes) {
        if (isRecord(take) && typeof take.id === 'string') {
            ids.add(take.id);
        }
    }
    return ids;
}

function readRetiredTakeIdSet(value: unknown): ReadonlySet<string> | null {
    if (value === undefined) {
        return new Set<string>();
    }
    if (!Array.isArray(value)) {
        return null;
    }
    const retiredTakeIds = new Set<string>();
    for (const takeId of value) {
        if (typeof takeId !== 'string') {
            return null;
        }
        retiredTakeIds.add(takeId);
    }
    return retiredTakeIds;
}

function registerRetiredLaneOwnership(retiredLanes: readonly unknown[], state: TakeOwnershipState): boolean {
    for (const entry of retiredLanes) {
        const owner = readRetiredLaneIdentity(entry);
        if (!owner || !isRecord(entry) || !isRecord(entry.lane) || !Array.isArray(entry.lane.takes)) {
            return false;
        }
        const laneTakes = entry.lane.takes;
        const retiredTakeIds = readRetiredTakeIdSet(entry.retiredTakeIds);
        if (retiredTakeIds === null) {
            return false;
        }
        if (
            !registerTakeOwnership({
                takes: laneTakes,
                owner,
                phase: 'before',
                retiredTakeIds,
                state,
            })
        ) {
            return false;
        }
        const laneTakeIds = collectTakeIds(laneTakes);
        if (![...retiredTakeIds].every((takeId) => laneTakeIds.has(takeId))) {
            return false;
        }
    }
    return true;
}

function registerReKeyedLaneOwnership(reKeyedLanes: readonly unknown[], state: TakeOwnershipState): boolean {
    for (const transition of reKeyedLanes) {
        const owner = readReKeyedLaneIdentity(transition);
        if (!owner || !isRecord(transition)) {
            return false;
        }
        if (
            !registerTakeOwnership({
                takes: transition.takesBefore,
                owner,
                phase: 'before',
                state,
            }) ||
            !registerTakeOwnership({
                takes: transition.takesAfter,
                owner,
                phase: 'after',
                state,
            })
        ) {
            return false;
        }
    }
    return true;
}

function retiredTakeClipsMatchOccurrences(state: TakeOwnershipState): boolean {
    return state.occurrences.every((occurrence) => {
        const retiredClip = state.retiredClipByTakeId.get(occurrence.takeId);
        return retiredClip === undefined || retiredClip === occurrence.clipId;
    });
}

/**
 * Take ids name one take across the whole take-lane store, not just within a
 * lane. Retired and re-keyed captures describe the same pre-operation lanes, so
 * their pre-operation ownership must agree, and a re-key may change a take's
 * clip only on one lane's transition.
 */
function takeLanePlanOwnershipIsConsistent(
    retiredLanes: readonly unknown[],
    reKeyedLanes: readonly unknown[]
): boolean {
    const state: TakeOwnershipState = {
        ownerByTakeId: new Map<string, TakeLaneOwner>(),
        clipByTakeIdBefore: new Map<string, string>(),
        clipByTakeIdAfter: new Map<string, string>(),
        retiredClipByTakeId: new Map<string, string>(),
        occurrences: [],
    };
    return (
        registerRetiredLaneOwnership(retiredLanes, state) &&
        registerReKeyedLaneOwnership(reKeyedLanes, state) &&
        retiredTakeClipsMatchOccurrences(state)
    );
}

function liveLanePreservesRetiredTake(
    liveLane: TakeLane,
    retiredTakeId: string,
    owner: TakeLaneOwner,
    capturedClipId: string
): boolean {
    const liveTake = liveLane.takes.find((take) => take.id === retiredTakeId);
    if (!liveTake) {
        return true;
    }
    return liveLane.id === owner.laneId && liveLane.trackId === owner.trackId && liveTake.clipId === capturedClipId;
}

function retiredTakeIdsLeaveLiveLanesUnchanged(
    retiredTakeIds: readonly unknown[],
    laneTakes: readonly unknown[],
    owner: TakeLaneOwner,
    liveLanes: readonly TakeLane[]
): boolean {
    const capturedClipByTakeId = mapClipIdByTakeId(laneTakes);
    if (!capturedClipByTakeId) {
        return false;
    }
    for (const retiredTakeId of retiredTakeIds) {
        if (typeof retiredTakeId !== 'string') {
            return false;
        }
        const capturedClipId = capturedClipByTakeId.get(retiredTakeId);
        if (capturedClipId === undefined) {
            return false;
        }
        for (const liveLane of liveLanes) {
            if (!liveLanePreservesRetiredTake(liveLane, retiredTakeId, owner, capturedClipId)) {
                return false;
            }
        }
    }
    return true;
}

function retiredTakeIdsAreNotLiveOnAnotherLane(retiredLanes: readonly unknown[]): boolean {
    const liveLanes = takeLaneStore.value?.lanes ?? [];
    for (const entry of retiredLanes) {
        if (!isRecord(entry) || !isRecord(entry.lane) || !Array.isArray(entry.lane.takes)) {
            return false;
        }
        const laneTakes = entry.lane.takes;
        const owner = readRetiredLaneIdentity(entry);
        if (!owner) {
            return false;
        }
        if (!Array.isArray(entry.retiredTakeIds)) {
            continue;
        }
        if (!retiredTakeIdsLeaveLiveLanesUnchanged(entry.retiredTakeIds, laneTakes, owner, liveLanes)) {
            return false;
        }
    }
    return true;
}

function removedClipIdsTouchOnlySelected(value: unknown, selectedClipIds: ReadonlySet<string>): boolean {
    return Array.isArray(value) && value.every((id) => typeof id === 'string' && selectedClipIds.has(id));
}

function retiredLanesTouchingOnlySelected(
    value: unknown,
    selectedClipIds: ReadonlySet<string>
): readonly unknown[] | null {
    if (!Array.isArray(value)) {
        return null;
    }
    return value.every((entry) => retiredLaneTouchesOnlySelected(entry, selectedClipIds)) ? value : null;
}

function reKeyedLanesTouchingOnlySelected(
    value: unknown,
    selectedTrackIds: ReadonlySet<string>,
    selectedClipIds: ReadonlySet<string>,
    range: DeleteRange
): readonly unknown[] | null {
    if (value === undefined) {
        return [];
    }
    if (!Array.isArray(value)) {
        return null;
    }
    return value.every((transition) =>
        reKeyedLaneTouchesOnlySelected(transition, selectedTrackIds, selectedClipIds, range)
    )
        ? value
        : null;
}

export function takeLanesTouchesOnlySelected(
    takeLanes: unknown,
    selectedTrackIds: ReadonlySet<string>,
    selectedClipIds: ReadonlySet<string>,
    range: DeleteRange
): boolean {
    if (takeLanes === null || takeLanes === undefined) {
        return true;
    }
    if (!isRecord(takeLanes)) {
        return false;
    }
    if (!removedClipIdsTouchOnlySelected(takeLanes.removedClipIds, selectedClipIds)) {
        return false;
    }
    const retiredLanes = retiredLanesTouchingOnlySelected(takeLanes.retiredLanes, selectedClipIds);
    if (retiredLanes === null) {
        return false;
    }
    const reKeyedLanes = reKeyedLanesTouchingOnlySelected(
        takeLanes.reKeyedLanes,
        selectedTrackIds,
        selectedClipIds,
        range
    );
    if (reKeyedLanes === null) {
        return false;
    }
    return (
        takeLaneIdentitiesConsistent(retiredLanes, reKeyedLanes) &&
        takeLanePlanOwnershipIsConsistent(retiredLanes, reKeyedLanes) &&
        retiredTakeIdsAreNotLiveOnAnotherLane(retiredLanes)
    );
}
