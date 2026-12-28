import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { getHeldClips } from '../../models/TrackAlternativeClips';
import { takeLaneStore } from '../../stores/takeLaneStore';
import { type TrackStoreState } from '../../stores/trackStore';
import { timeOperationStateCodec } from '../../useCases/timeOperations/timeOperationStateCodec';

type DecodedNodeResult = { ok: true; value: unknown } | { ok: false };

const REJECTED_NODE: DecodedNodeResult = { ok: false };

function hasUnchangedNonSelectedTracks(
    expectedTracks: ReadonlyArray<{ id: string }>,
    replacementTracks: ReadonlyArray<{ id: string }>,
    selectedTrackIds: ReadonlySet<string>
): boolean {
    if (expectedTracks.length !== replacementTracks.length) {
        return false;
    }
    return expectedTracks.every((expectedTrack, index) => {
        const replacementTrack = replacementTracks[index];
        return (
            replacementTrack !== undefined &&
            expectedTrack.id === replacementTrack.id &&
            (selectedTrackIds.has(expectedTrack.id) || valuesEqual(expectedTrack, replacementTrack))
        );
    });
}

function collectSelectedClipIds(
    expectedTracks: TrackStoreState['tracks'],
    replacementTracks: TrackStoreState['tracks'],
    selectedTrackIds: ReadonlySet<string>
): ReadonlySet<string> {
    const nonSelectedClipIds = new Set<string>();
    const allTracks = [...expectedTracks, ...replacementTracks];
    for (const track of allTracks) {
        if (selectedTrackIds.has(track.id)) {
            continue;
        }
        for (const clip of getHeldClips(track)) {
            nonSelectedClipIds.add(clip.id);
        }
    }
    const selectedClipIds = new Set<string>();
    for (const track of allTracks) {
        if (!selectedTrackIds.has(track.id)) {
            continue;
        }
        for (const clip of getHeldClips(track)) {
            if (!nonSelectedClipIds.has(clip.id)) {
                selectedClipIds.add(clip.id);
            }
        }
    }
    return selectedClipIds;
}

function unwrapOwnerPlan(value: unknown): Record<string, unknown> | null {
    if (
        isRecord(value) &&
        value.version === 1 &&
        Object.hasOwn(value, 'expected') &&
        Object.hasOwn(value, 'replacement')
    ) {
        return value;
    }
    const decoded = timeOperationStateCodec.decodeOpaqueJsonPlan(value);
    if (
        decoded &&
        decoded.version === 1 &&
        Object.hasOwn(decoded, 'expected') &&
        Object.hasOwn(decoded, 'replacement')
    ) {
        return decoded;
    }
    return null;
}

function decodePrimitiveMidiNode(type: string, node: Record<string, unknown>): DecodedNodeResult | null {
    switch (type) {
        case 'null':
            return { ok: true, value: null };
        case 'undefined':
            return { ok: true, value: undefined };
        case 'negative-zero':
            return { ok: true, value: -0 };
        case 'boolean':
            return typeof node.value === 'boolean' ? { ok: true, value: node.value } : REJECTED_NODE;
        case 'number':
            return typeof node.value === 'number' ? { ok: true, value: node.value } : REJECTED_NODE;
        case 'string':
            return typeof node.value === 'string' ? { ok: true, value: node.value } : REJECTED_NODE;
        default:
            return null;
    }
}

function decodeArrayMidiNode(node: Record<string, unknown>): DecodedNodeResult {
    if (typeof node.length !== 'number' || !Number.isSafeInteger(node.length) || node.length < 0) {
        return REJECTED_NODE;
    }
    if (!Array.isArray(node.entries)) {
        return REJECTED_NODE;
    }
    const items: unknown[] = [];
    items.length = node.length;
    for (const entry of node.entries) {
        if (!isRecord(entry) || typeof entry.index !== 'number' || !Number.isSafeInteger(entry.index)) {
            return REJECTED_NODE;
        }
        if (entry.index < 0 || entry.index >= node.length) {
            return REJECTED_NODE;
        }
        const decoded = decodeMidiNode(entry.value);
        if (!decoded.ok) {
            return REJECTED_NODE;
        }
        items[entry.index] = decoded.value;
    }
    return { ok: true, value: items };
}

function decodeObjectMidiNode(node: Record<string, unknown>): DecodedNodeResult {
    if ((node.prototype !== 'object' && node.prototype !== 'null') || !Array.isArray(node.entries)) {
        return REJECTED_NODE;
    }
    const decodedObject: Record<string, unknown> = {};
    if (node.prototype === 'null') {
        Object.setPrototypeOf(decodedObject, null);
    }
    for (const entry of node.entries) {
        if (!isRecord(entry) || typeof entry.key !== 'string') {
            return REJECTED_NODE;
        }
        const decoded = decodeMidiNode(entry.value);
        if (!decoded.ok) {
            return REJECTED_NODE;
        }
        Object.defineProperty(decodedObject, entry.key, {
            configurable: true,
            enumerable: true,
            value: decoded.value,
            writable: true,
        });
    }
    return { ok: true, value: decodedObject };
}

function decodeMidiNode(node: unknown): DecodedNodeResult {
    if (!isRecord(node) || typeof node.type !== 'string') {
        return REJECTED_NODE;
    }
    if (node.type === 'array') {
        return decodeArrayMidiNode(node);
    }
    if (node.type === 'object') {
        return decodeObjectMidiNode(node);
    }
    return decodePrimitiveMidiNode(node.type, node) ?? REJECTED_NODE;
}

function midiClipMapPreservesUnselected(
    expectedMap: unknown,
    replacementMap: unknown,
    selectedClipIds: ReadonlySet<string>
): boolean {
    if (!isRecord(expectedMap) || !isRecord(replacementMap)) {
        return false;
    }
    const allClipIds = new Set([...Object.keys(expectedMap), ...Object.keys(replacementMap)]);
    for (const clipId of allClipIds) {
        if (selectedClipIds.has(clipId)) {
            continue;
        }
        if (
            Object.hasOwn(expectedMap, clipId) !== Object.hasOwn(replacementMap, clipId) ||
            !valuesEqual(expectedMap[clipId], replacementMap[clipId])
        ) {
            return false;
        }
    }
    return true;
}

function midiMigratedClipIdsMatch(
    expectedIds: unknown,
    replacementIds: unknown,
    selectedClipIds: ReadonlySet<string>
): boolean {
    if (
        (expectedIds !== undefined && !Array.isArray(expectedIds)) ||
        (replacementIds !== undefined && !Array.isArray(replacementIds))
    ) {
        return false;
    }
    const filterUnselected = (ids: readonly unknown[]) =>
        ids.filter((id) => typeof id !== 'string' || !selectedClipIds.has(id));
    return valuesEqual(filterUnselected(expectedIds ?? []), filterUnselected(replacementIds ?? []));
}

function midiPlanTouchesOnlySelected(midiPlan: unknown, selectedClipIds: ReadonlySet<string>): boolean {
    if (midiPlan === null) {
        return true;
    }
    const plan = unwrapOwnerPlan(midiPlan);
    if (!plan) {
        return false;
    }
    const expectedDecoded = decodeMidiNode(plan.expected);
    const replacementDecoded = decodeMidiNode(plan.replacement);
    if (
        !expectedDecoded.ok ||
        !replacementDecoded.ok ||
        !isRecord(expectedDecoded.value) ||
        !isRecord(replacementDecoded.value)
    ) {
        return false;
    }
    const expected = expectedDecoded.value;
    const replacement = replacementDecoded.value;
    if (
        !Object.is(expected.probabilitySeed, replacement.probabilitySeed) ||
        expected.noteCoordinateFormat !== replacement.noteCoordinateFormat
    ) {
        return false;
    }
    return (
        ['notesByClipId', 'ccByClipId', 'pitchBendByClipId'].every((key) =>
            midiClipMapPreservesUnselected(expected[key], replacement[key], selectedClipIds)
        ) &&
        midiMigratedClipIdsMatch(
            expected.migratedAbsoluteNoteClipIds,
            replacement.migratedAbsoluteNoteClipIds,
            selectedClipIds
        )
    );
}

function isPreservedAutomationLane(
    lane: Record<string, unknown>,
    selectedTrackIds: ReadonlySet<string>,
    selectedClipIds: ReadonlySet<string>
): boolean {
    if (lane.clipId === undefined) {
        return true;
    }
    if (typeof lane.trackId !== 'string' || !selectedTrackIds.has(lane.trackId)) {
        return true;
    }
    return typeof lane.clipId !== 'string' || !selectedClipIds.has(lane.clipId);
}

function automationPlanTouchesOnlySelected(
    automationPlan: unknown,
    selectedTrackIds: ReadonlySet<string>,
    selectedClipIds: ReadonlySet<string>
): boolean {
    if (automationPlan === null) {
        return true;
    }
    const plan = unwrapOwnerPlan(automationPlan);
    if (
        !plan ||
        !isRecord(plan.expected) ||
        !isRecord(plan.replacement) ||
        !Array.isArray(plan.expected.lanes) ||
        !Array.isArray(plan.replacement.lanes)
    ) {
        return false;
    }
    const expectedLanes = plan.expected.lanes;
    const replacementLanes = plan.replacement.lanes;
    if (!expectedLanes.every(isRecord) || !replacementLanes.every(isRecord)) {
        return false;
    }
    return valuesEqual(
        expectedLanes.filter((lane) => isPreservedAutomationLane(lane, selectedTrackIds, selectedClipIds)),
        replacementLanes.filter((lane) => isPreservedAutomationLane(lane, selectedTrackIds, selectedClipIds))
    );
}

function clipSatellitesTouchesOnlySelected(clipSatellitesPlan: unknown, selectedClipIds: ReadonlySet<string>): boolean {
    if (clipSatellitesPlan === null) {
        return true;
    }
    const plan = unwrapOwnerPlan(clipSatellitesPlan);
    if (
        !plan ||
        !isRecord(plan.expected) ||
        !isRecord(plan.replacement) ||
        !Array.isArray(plan.expected.entries) ||
        !Array.isArray(plan.replacement.entries)
    ) {
        return false;
    }
    const entriesTouchOnlySelected = (entries: readonly unknown[]) =>
        entries.every(
            (entry) => isRecord(entry) && typeof entry.clipId === 'string' && selectedClipIds.has(entry.clipId)
        );
    return entriesTouchOnlySelected(plan.expected.entries) && entriesTouchOnlySelected(plan.replacement.entries);
}

function mapClipIdByTakeId(takes: readonly unknown[]): Map<string, string> | null {
    const clipIdByTakeId = new Map<string, string>();
    for (const take of takes) {
        if (!isRecord(take) || typeof take.id !== 'string' || typeof take.clipId !== 'string') {
            return null;
        }
        if (clipIdByTakeId.has(take.id)) {
            return null;
        }
        clipIdByTakeId.set(take.id, take.clipId);
    }
    return clipIdByTakeId;
}

function retiredTakeIdsTouchOnlySelected(
    retiredTakeIds: unknown,
    laneTakes: readonly unknown[],
    selectedClipIds: ReadonlySet<string>
): boolean {
    const clipIdByTakeId = mapClipIdByTakeId(laneTakes);
    if (!clipIdByTakeId) {
        return false;
    }
    if (retiredTakeIds === undefined) {
        return true;
    }
    if (!Array.isArray(retiredTakeIds)) {
        return false;
    }
    return retiredTakeIds.every((takeId) => {
        if (typeof takeId !== 'string') {
            return false;
        }
        const clipId = clipIdByTakeId.get(takeId);
        return clipId !== undefined && selectedClipIds.has(clipId);
    });
}

function retiredLaneTouchesOnlySelected(retired: unknown, selectedClipIds: ReadonlySet<string>): boolean {
    if (
        !isRecord(retired) ||
        !isRecord(retired.lane) ||
        typeof retired.lane.id !== 'string' ||
        typeof retired.lane.trackId !== 'string' ||
        !Array.isArray(retired.lane.takes)
    ) {
        return false;
    }
    if (retired.retiredBaseGapAudioSources !== undefined) {
        if (
            !Array.isArray(retired.retiredBaseGapAudioSources) ||
            !retired.retiredBaseGapAudioSources.every(
                (tile) => isRecord(tile) && typeof tile.clipId === 'string' && selectedClipIds.has(tile.clipId)
            )
        ) {
            return false;
        }
    }
    return retiredTakeIdsTouchOnlySelected(retired.retiredTakeIds, retired.lane.takes, selectedClipIds);
}

function unselectedClipRecordsMatch(before: unknown, after: unknown, selectedClipIds: ReadonlySet<string>): boolean {
    if (!Array.isArray(before) || !Array.isArray(after)) {
        return false;
    }
    const isValidEntry = (entry: unknown): entry is Record<string, unknown> =>
        isRecord(entry) && typeof entry.clipId === 'string';
    if (!before.every(isValidEntry) || !after.every(isValidEntry)) {
        return false;
    }
    const keepUnselected = (entries: readonly Record<string, unknown>[]) =>
        entries.filter((entry) => typeof entry.clipId === 'string' && !selectedClipIds.has(entry.clipId));
    return valuesEqual(keepUnselected(before), keepUnselected(after));
}

type DeleteRange = { startBeat: number; endBeat: number };

function trimmedRegionsForDelete(
    region: Record<string, unknown>,
    range: DeleteRange
): Record<string, unknown>[] | null {
    const { startBeat, endBeat } = region;
    if (
        typeof startBeat !== 'number' ||
        typeof endBeat !== 'number' ||
        !Number.isFinite(startBeat) ||
        !Number.isFinite(endBeat) ||
        endBeat <= startBeat
    ) {
        return null;
    }
    if (endBeat <= range.startBeat || startBeat >= range.endBeat) {
        return [region];
    }
    const trimmed: Record<string, unknown>[] = [];
    if (startBeat < range.startBeat) {
        trimmed.push({ ...region, endBeat: range.startBeat });
    }
    if (endBeat > range.endBeat) {
        trimmed.push({ ...region, startBeat: range.endBeat });
    }
    return trimmed;
}

/**
 * Selected-range deletion cuts in place and never shifts a surviving clip
 * window, so the capture's `rightSideUnmoved` is true on every selected lane.
 */
function unselectedRegionsFollowDeleteRangeLaw(
    regionsBefore: unknown,
    regionsAfter: unknown,
    takesBefore: unknown,
    takesAfter: unknown,
    selectedClipIds: ReadonlySet<string>,
    range: DeleteRange
): boolean {
    if (
        !Array.isArray(regionsBefore) ||
        !Array.isArray(regionsAfter) ||
        !Array.isArray(takesBefore) ||
        !Array.isArray(takesAfter)
    ) {
        return false;
    }
    const clipIdByBeforeTakeId = mapClipIdByTakeId(takesBefore);
    const clipIdByAfterTakeId = mapClipIdByTakeId(takesAfter);
    if (!clipIdByBeforeTakeId || !clipIdByAfterTakeId) {
        return false;
    }
    const expectedAfter: Record<string, unknown>[] = [];
    const regionsWithoutBeforeTake: Record<string, unknown>[] = [];
    for (const region of regionsBefore) {
        if (!isRecord(region) || typeof region.takeId !== 'string') {
            return false;
        }
        const clipId = clipIdByBeforeTakeId.get(region.takeId);
        if (clipId === undefined) {
            regionsWithoutBeforeTake.push(region);
            continue;
        }
        if (selectedClipIds.has(clipId)) {
            continue;
        }
        const trimmed = trimmedRegionsForDelete(region, range);
        if (trimmed === null) {
            return false;
        }
        expectedAfter.push(...trimmed);
    }
    const actualUnselectedAfter: Record<string, unknown>[] = [];
    const regionsWithoutAfterTake: Record<string, unknown>[] = [];
    for (const region of regionsAfter) {
        if (!isRecord(region) || typeof region.takeId !== 'string') {
            return false;
        }
        const clipId = clipIdByAfterTakeId.get(region.takeId);
        if (clipId === undefined) {
            regionsWithoutAfterTake.push(region);
            continue;
        }
        if (!selectedClipIds.has(clipId)) {
            actualUnselectedAfter.push(region);
        }
    }
    if (!valuesEqual(expectedAfter, actualUnselectedAfter)) {
        return false;
    }
    return (
        regionsWithoutBeforeTake.every((region) => regionsAfter.some((other) => valuesEqual(region, other))) &&
        regionsWithoutAfterTake.every((region) => regionsBefore.some((other) => valuesEqual(region, other)))
    );
}

function takesAreDistinctAndUnchanged(
    takesBefore: unknown,
    takesAfter: unknown,
    selectedClipIds: ReadonlySet<string>
): boolean {
    if (!Array.isArray(takesBefore) || !Array.isArray(takesAfter)) {
        return false;
    }
    if (mapClipIdByTakeId(takesBefore) === null || mapClipIdByTakeId(takesAfter) === null) {
        return false;
    }
    return unselectedClipRecordsMatch(takesBefore, takesAfter, selectedClipIds);
}

function reKeyedLaneTouchesOnlySelected(
    transition: unknown,
    selectedTrackIds: ReadonlySet<string>,
    selectedClipIds: ReadonlySet<string>,
    range: DeleteRange
): boolean {
    const identity = readReKeyedLaneIdentity(transition);
    if (!identity || !selectedTrackIds.has(identity.trackId) || !isRecord(transition)) {
        return false;
    }
    return (
        takesAreDistinctAndUnchanged(transition.takesBefore, transition.takesAfter, selectedClipIds) &&
        unselectedRegionsFollowDeleteRangeLaw(
            transition.regionsBefore,
            transition.regionsAfter,
            transition.takesBefore,
            transition.takesAfter,
            selectedClipIds,
            range
        ) &&
        unselectedClipRecordsMatch(
            transition.baseGapAudioSourcesBefore ?? [],
            transition.baseGapAudioSourcesAfter ?? [],
            selectedClipIds
        )
    );
}

function readRetiredLaneIdentity(entry: unknown): { laneId: string; trackId: string } | null {
    if (!isRecord(entry) || !isRecord(entry.lane)) {
        return null;
    }
    if (typeof entry.lane.id !== 'string' || typeof entry.lane.trackId !== 'string') {
        return null;
    }
    return { laneId: entry.lane.id, trackId: entry.lane.trackId };
}

function readReKeyedLaneIdentity(entry: unknown): { laneId: string; trackId: string } | null {
    if (!isRecord(entry) || typeof entry.laneId !== 'string' || typeof entry.trackId !== 'string') {
        return null;
    }
    return { laneId: entry.laneId, trackId: entry.trackId };
}

function collectUniqueLaneMaps(
    entries: readonly unknown[],
    readIdentity: (entry: unknown) => { laneId: string; trackId: string } | null
): { trackByLaneId: Map<string, string>; laneIdByTrack: Map<string, string> } | null {
    const trackByLaneId = new Map<string, string>();
    const laneIdByTrack = new Map<string, string>();
    for (const entry of entries) {
        const identity = readIdentity(entry);
        if (!identity || trackByLaneId.has(identity.laneId) || laneIdByTrack.has(identity.trackId)) {
            return null;
        }
        trackByLaneId.set(identity.laneId, identity.trackId);
        laneIdByTrack.set(identity.trackId, identity.laneId);
    }
    return { trackByLaneId, laneIdByTrack };
}

function takeLaneIdentitiesConsistent(retiredLanes: readonly unknown[], reKeyedLanes: readonly unknown[]): boolean {
    const retired = collectUniqueLaneMaps(retiredLanes, readRetiredLaneIdentity);
    const reKeyed = collectUniqueLaneMaps(reKeyedLanes, readReKeyedLaneIdentity);
    if (!retired || !reKeyed) {
        return false;
    }
    for (const [laneId, trackId] of reKeyed.trackByLaneId) {
        const retiredTrack = retired.trackByLaneId.get(laneId);
        const retiredLaneId = retired.laneIdByTrack.get(trackId);
        const idMismatch = retiredTrack !== undefined && retiredTrack !== trackId;
        const trackMismatch = retiredLaneId !== undefined && retiredLaneId !== laneId;
        if (idMismatch || trackMismatch) {
            return false;
        }
    }
    return true;
}

type TakeLaneOwner = { laneId: string; trackId: string };

type TakeOccurrence = {
    readonly takeId: string;
    readonly clipId: string;
};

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
    const ownerByTakeId = new Map<string, TakeLaneOwner>();
    const clipByTakeIdBefore = new Map<string, string>();
    const clipByTakeIdAfter = new Map<string, string>();
    const retiredClipByTakeId = new Map<string, string>();
    const occurrences: TakeOccurrence[] = [];

    const registerTakes = (
        takes: unknown,
        owner: TakeLaneOwner,
        phase: 'before' | 'after',
        retiredTakeIds?: ReadonlySet<string>
    ): boolean => {
        if (!Array.isArray(takes)) {
            return false;
        }
        for (const take of takes) {
            if (
                !isRecord(take) ||
                typeof take.id !== 'string' ||
                typeof take.clipId !== 'string' ||
                owner.laneId.length === 0 ||
                owner.trackId.length === 0
            ) {
                return false;
            }
            const existingOwner = ownerByTakeId.get(take.id);
            if (existingOwner && (existingOwner.laneId !== owner.laneId || existingOwner.trackId !== owner.trackId)) {
                return false;
            }
            if (!existingOwner) {
                ownerByTakeId.set(take.id, owner);
            }
            const clips = phase === 'before' ? clipByTakeIdBefore : clipByTakeIdAfter;
            const existingClip = clips.get(take.id);
            if (existingClip !== undefined && existingClip !== take.clipId) {
                return false;
            }
            clips.set(take.id, take.clipId);
            if (retiredTakeIds?.has(take.id)) {
                const existingRetiredClip = retiredClipByTakeId.get(take.id);
                if (existingRetiredClip !== undefined && existingRetiredClip !== take.clipId) {
                    return false;
                }
                retiredClipByTakeId.set(take.id, take.clipId);
            }
            occurrences.push({ takeId: take.id, clipId: take.clipId });
        }
        return true;
    };

    for (const entry of retiredLanes) {
        const owner = readRetiredLaneIdentity(entry);
        if (!owner || !isRecord(entry) || !isRecord(entry.lane) || !Array.isArray(entry.lane.takes)) {
            return false;
        }
        const retiredTakeIdsValue = entry.retiredTakeIds;
        if (retiredTakeIdsValue !== undefined && !Array.isArray(retiredTakeIdsValue)) {
            return false;
        }
        const retiredTakeIds = new Set<string>();
        for (const takeId of retiredTakeIdsValue ?? []) {
            if (typeof takeId !== 'string') {
                return false;
            }
            retiredTakeIds.add(takeId);
        }
        const laneTakes = entry.lane.takes;
        if (!Array.isArray(laneTakes)) {
            return false;
        }
        if (!registerTakes(laneTakes, owner, 'before', retiredTakeIds)) {
            return false;
        }
        const laneTakeIds = new Set(
            laneTakes.flatMap((take) => (isRecord(take) && typeof take.id === 'string' ? [take.id] : []))
        );
        if (![...retiredTakeIds].every((takeId) => laneTakeIds.has(takeId))) {
            return false;
        }
    }

    for (const transition of reKeyedLanes) {
        const owner = readReKeyedLaneIdentity(transition);
        if (!owner || !isRecord(transition)) {
            return false;
        }
        if (
            !registerTakes(transition.takesBefore, owner, 'before') ||
            !registerTakes(transition.takesAfter, owner, 'after')
        ) {
            return false;
        }
    }

    return occurrences.every((occurrence) => {
        const retiredClip = retiredClipByTakeId.get(occurrence.takeId);
        return retiredClip === undefined || retiredClip === occurrence.clipId;
    });
}

function retiredTakeIdsAreNotLiveOnAnotherLane(retiredLanes: readonly unknown[]): boolean {
    const liveLanes = takeLaneStore.value?.lanes ?? [];
    for (const entry of retiredLanes) {
        if (!isRecord(entry) || !isRecord(entry.lane) || !Array.isArray(entry.lane.takes)) {
            return false;
        }
        const owner = readRetiredLaneIdentity(entry);
        if (!owner) {
            return false;
        }
        const retiredTakeIds = entry.retiredTakeIds;
        if (!Array.isArray(retiredTakeIds)) {
            continue;
        }
        const laneTakes = entry.lane.takes;
        if (!Array.isArray(laneTakes)) {
            return false;
        }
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
                const liveTake = liveLane.takes.find((take) => take.id === retiredTakeId);
                if (!liveTake) {
                    continue;
                }
                if (liveLane.id !== owner.laneId || liveLane.trackId !== owner.trackId) {
                    return false;
                }
                if (liveTake.clipId !== capturedClipId) {
                    return false;
                }
            }
        }
    }
    return true;
}

function takeLanesTouchesOnlySelected(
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
    if (
        !Array.isArray(takeLanes.removedClipIds) ||
        !takeLanes.removedClipIds.every((id) => typeof id === 'string' && selectedClipIds.has(id))
    ) {
        return false;
    }
    if (
        !Array.isArray(takeLanes.retiredLanes) ||
        !takeLanes.retiredLanes.every((entry) => retiredLaneTouchesOnlySelected(entry, selectedClipIds))
    ) {
        return false;
    }
    if (
        takeLanes.reKeyedLanes !== undefined &&
        (!Array.isArray(takeLanes.reKeyedLanes) ||
            !takeLanes.reKeyedLanes.every((transition) =>
                reKeyedLaneTouchesOnlySelected(transition, selectedTrackIds, selectedClipIds, range)
            ))
    ) {
        return false;
    }
    const reKeyedLanes = Array.isArray(takeLanes.reKeyedLanes) ? takeLanes.reKeyedLanes : [];
    return (
        takeLaneIdentitiesConsistent(takeLanes.retiredLanes, reKeyedLanes) &&
        takeLanePlanOwnershipIsConsistent(takeLanes.retiredLanes, reKeyedLanes) &&
        retiredTakeIdsAreNotLiveOnAnotherLane(takeLanes.retiredLanes)
    );
}

export function selectedRangeTouchesOnlyTrackIds(
    inversePlan: Record<string, unknown>,
    trackIds: readonly string[],
    range: DeleteRange
): boolean {
    if (
        !isRecord(inversePlan.local) ||
        !isRecord(inversePlan.local.expected) ||
        !isRecord(inversePlan.local.replacement)
    ) {
        return false;
    }
    const expectedState = timeOperationStateCodec.decodeTrackState(inversePlan.local.expected.trackState);
    const replacementState = timeOperationStateCodec.decodeTrackState(inversePlan.local.replacement.trackState);
    if (!expectedState || !replacementState) {
        return false;
    }
    const selectedTrackIds = new Set(trackIds);
    if (
        expectedState.selectedTrackId !== replacementState.selectedTrackId ||
        !valuesEqual(expectedState.ghostClips, replacementState.ghostClips) ||
        !hasUnchangedNonSelectedTracks(expectedState.tracks, replacementState.tracks, selectedTrackIds)
    ) {
        return false;
    }
    const selectedClipIds = collectSelectedClipIds(expectedState.tracks, replacementState.tracks, selectedTrackIds);
    return (
        midiPlanTouchesOnlySelected(inversePlan.midi, selectedClipIds) &&
        automationPlanTouchesOnlySelected(inversePlan.automation, selectedTrackIds, selectedClipIds) &&
        clipSatellitesTouchesOnlySelected(inversePlan.clipSatellites, selectedClipIds) &&
        takeLanesTouchesOnlySelected(inversePlan.takeLanes, selectedTrackIds, selectedClipIds, range)
    );
}
