import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { getHeldClips } from '../../models/TrackAlternativeClips';
import { type TrackStoreState } from '../../stores/trackStore';
import { timeOperationStateCodec } from '../../useCases/timeOperations/timeOperationStateCodec';

import { type DeleteRange } from './validateSelectedRangeTakeLaneRegions';
import { takeLanesTouchesOnlySelected } from './validateSelectedRangeTakeLanes';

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
