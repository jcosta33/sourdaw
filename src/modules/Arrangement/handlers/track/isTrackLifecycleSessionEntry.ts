import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { jsonValuesEqual, matchesJsonFingerprint } from '#/utils/jsonSemanticEquality';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { getAlternativeClips } from '../../models/TrackAlternativeClips';
import { collectTrackClipIds } from '../../services/collectTrackClipIds';
import { isExactTrackSnapshot } from '../../stores/isExactTrackSnapshot';
import { decodeTrackSnapshot } from '../../stores/trackStore';
import { isRestoreTrackSessionPayload, isRestoreTracksSessionPayload } from '../restore/isRestoreTrackSessionPayload';

const REMOVE_TRACK_REQUIRED_KEYS = ['trackId'] as const;
const REMOVE_TRACK_OPTIONAL_KEYS = [
    'expectedKind',
    'expectedMuted',
    'expectedClipIds',
    'expectedAlternativeClipIds',
    'expectedVcaGroupId',
    'expectedVcaMembershipGroupIds',
] as const;

const DUPLICATE_TRACK_REQUIRED_KEYS = ['trackId', 'targetTrackId'] as const;
const DUPLICATE_TRACK_OPTIONAL_KEYS = ['select'] as const;
const DISCARD_CREATED_TRACK_KEYS = ['trackId', 'generatedMidiStateGuard'] as const;
const DUPLICATE_GUARD_KEYS = ['entityJson', 'midiByClipIdJson', 'clipAutomationLanesJson'] as const;
const CREATE_BUS_GUARD_KEYS = ['entityJson', 'midiByClipIdJson'] as const;
const MIDI_CLIP_GUARD_KEYS = ['notes', 'cc', 'pitchBends', 'migrated'] as const;
const MIDI_CHANNEL_GUARD_KEYS = ['present', 'value'] as const;

const CREATE_BUS_REQUIRED_KEYS = ['name', 'busId', 'color', 'initialAlternativeId'] as const;
const CREATE_BUS_OPTIONAL_KEYS = ['initialGain', 'expectedAbsentTrackNames', 'expectedTrackOutputs'] as const;
const EXPECTED_TRACK_OUTPUT_KEYS = ['trackId', 'outputId'] as const;
const DEFAULT_BUS_GAIN = 0.8;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (!isRecord(value)) {
        return false;
    }
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function hasAllowedKeys(
    value: Record<string, unknown>,
    requiredKeys: readonly string[],
    optionalKeys: readonly string[] = []
): boolean {
    const allowed = new Set([...requiredKeys, ...optionalKeys]);
    return (
        requiredKeys.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => allowed.has(key))
    );
}

function isDenseArray(value: unknown): value is unknown[] {
    return Array.isArray(value) && Object.keys(value).length === value.length;
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isNonEmptyStringArray(value: unknown): value is string[] {
    return isDenseArray(value) && value.every(isNonEmptyString);
}

function parseJsonString(raw: string): { valid: true; value: unknown } | { valid: false } {
    try {
        return { valid: true, value: JSON.parse(raw) };
    } catch {
        return { valid: false };
    }
}

function routingStateReferencesTrack(
    state: { outputId: string; sends: readonly { busId: string }[] },
    trackId: string
): boolean {
    return state.outputId === trackId || state.sends.some((send) => send.busId === trackId);
}

function hasMatchingRemoveTrackGuards(
    payload: Record<string, unknown>,
    track: NonNullable<ReturnType<typeof decodeTrackSnapshot>>
): boolean {
    if (Object.hasOwn(payload, 'expectedKind') && payload.expectedKind !== undefined) {
        if (payload.expectedKind === 'master' || payload.expectedKind !== track.kind) {
            return false;
        }
    }
    if (Object.hasOwn(payload, 'expectedMuted') && payload.expectedMuted !== undefined) {
        if (payload.expectedMuted !== track.muted) {
            return false;
        }
    }
    if (Object.hasOwn(payload, 'expectedClipIds') && payload.expectedClipIds !== undefined) {
        const expected = track.clips.map((clip) => clip.id);
        if (!isNonEmptyStringArray(payload.expectedClipIds) || !valuesEqual(payload.expectedClipIds, expected)) {
            return false;
        }
    }
    if (Object.hasOwn(payload, 'expectedAlternativeClipIds') && payload.expectedAlternativeClipIds !== undefined) {
        const expected = track.alternatives.flatMap((alt) => getAlternativeClips(track, alt).map((clip) => clip.id));
        if (
            !isNonEmptyStringArray(payload.expectedAlternativeClipIds) ||
            !valuesEqual(payload.expectedAlternativeClipIds, expected)
        ) {
            return false;
        }
    }
    if (Object.hasOwn(payload, 'expectedVcaGroupId') && payload.expectedVcaGroupId !== undefined) {
        const expected = track.vcaGroupId ?? null;
        if (payload.expectedVcaGroupId !== null && !isNonEmptyString(payload.expectedVcaGroupId)) {
            return false;
        }
        if (payload.expectedVcaGroupId !== expected) {
            return false;
        }
    }
    if (
        Object.hasOwn(payload, 'expectedVcaMembershipGroupIds') &&
        payload.expectedVcaMembershipGroupIds !== undefined
    ) {
        if (
            !isNonEmptyStringArray(payload.expectedVcaMembershipGroupIds) ||
            new Set(payload.expectedVcaMembershipGroupIds).size !== payload.expectedVcaMembershipGroupIds.length
        ) {
            return false;
        }
    }
    return true;
}

export function isRemoveTrackSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (
        entry.action.type !== 'removeTrack' ||
        entry.inverseAction?.type !== 'restoreTrack' ||
        entry.redoAction !== undefined
    ) {
        return false;
    }
    const actionPayload = entry.action.payload;
    if (
        !isPlainRecord(actionPayload) ||
        !hasAllowedKeys(actionPayload, REMOVE_TRACK_REQUIRED_KEYS, REMOVE_TRACK_OPTIONAL_KEYS) ||
        !isNonEmptyString(actionPayload.trackId)
    ) {
        return false;
    }
    const inverse = entry.inverseAction.payload;
    if (!isRestoreTrackSessionPayload(inverse) || inverse.trackId !== actionPayload.trackId) {
        return false;
    }
    const track = decodeTrackSnapshot(inverse.trackSnapshot);
    if (!track || !hasMatchingRemoveTrackGuards(actionPayload, track)) {
        return false;
    }
    if (inverse.batchRestoreTracks === undefined) {
        const patchesValid = inverse.routingPatches.every(
            (patch) =>
                !routingStateReferencesTrack(patch.expected, actionPayload.trackId) &&
                routingStateReferencesTrack(patch.replacement, actionPayload.trackId)
        );
        if (!patchesValid) {
            return false;
        }
    }
    return true;
}

function matchesMidiChannelGuard(channel: unknown, restoreMap: Record<string, unknown>, clipId: string): boolean {
    if (!isPlainRecord(channel) || !hasAllowedKeys(channel, MIDI_CHANNEL_GUARD_KEYS)) {
        return false;
    }
    if (typeof channel.present !== 'boolean' || !isDenseArray(channel.value)) {
        return false;
    }
    const hasOwn = Object.hasOwn(restoreMap, clipId);
    const restoreValue = hasOwn ? restoreMap[clipId] : [];
    return channel.present === hasOwn && jsonValuesEqual(channel.value, restoreValue);
}

function matchesDuplicateMidiGuard(
    rawMidiGuard: string,
    ownClipIds: readonly string[],
    restore: {
        midiNotesByClipId: Record<string, unknown>;
        midiCcByClipId: Record<string, unknown>;
        midiPitchBendByClipId: Record<string, unknown>;
    }
): boolean {
    const parsed = parseJsonString(rawMidiGuard);
    if (!parsed.valid || !isPlainRecord(parsed.value)) {
        return false;
    }
    const guardMap = parsed.value;
    if (!hasAllowedKeys(guardMap, ownClipIds)) {
        return false;
    }
    for (const clipId of ownClipIds) {
        const entry = guardMap[clipId];
        if (
            !isPlainRecord(entry) ||
            !hasAllowedKeys(entry, MIDI_CLIP_GUARD_KEYS) ||
            typeof entry.migrated !== 'boolean'
        ) {
            return false;
        }
        if (
            !matchesMidiChannelGuard(entry.notes, restore.midiNotesByClipId, clipId) ||
            !matchesMidiChannelGuard(entry.cc, restore.midiCcByClipId, clipId) ||
            !matchesMidiChannelGuard(entry.pitchBends, restore.midiPitchBendByClipId, clipId)
        ) {
            return false;
        }
    }
    return true;
}

function matchesDuplicateAutomationGuard(
    rawLanesGuard: string,
    automationLaneSnapshots: readonly { id: string; clipId?: string }[],
    ownClipIdSet: ReadonlySet<string>
): boolean {
    const parsed = parseJsonString(rawLanesGuard);
    if (!parsed.valid || !isDenseArray(parsed.value)) {
        return false;
    }
    if (!automationLaneSnapshots.every((lane) => lane.clipId !== undefined && ownClipIdSet.has(lane.clipId))) {
        return false;
    }
    const sortedLanes = [...automationLaneSnapshots].sort((left, right) => left.id.localeCompare(right.id));
    return matchesJsonFingerprint(sortedLanes, rawLanesGuard);
}

export function isDuplicateTrackSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (
        entry.action.type !== 'duplicateTrack' ||
        entry.inverseAction?.type !== 'discardCreatedTrack' ||
        entry.redoAction?.type !== 'restoreTracks'
    ) {
        return false;
    }
    const actionPayload = entry.action.payload;
    if (
        !isPlainRecord(actionPayload) ||
        !hasAllowedKeys(actionPayload, DUPLICATE_TRACK_REQUIRED_KEYS, DUPLICATE_TRACK_OPTIONAL_KEYS) ||
        !isNonEmptyString(actionPayload.trackId) ||
        !isNonEmptyString(actionPayload.targetTrackId) ||
        actionPayload.trackId === actionPayload.targetTrackId
    ) {
        return false;
    }
    if (
        Object.hasOwn(actionPayload, 'select') &&
        actionPayload.select !== undefined &&
        typeof actionPayload.select !== 'boolean'
    ) {
        return false;
    }
    const inversePayload = entry.inverseAction.payload;
    if (
        !isPlainRecord(inversePayload) ||
        !hasAllowedKeys(inversePayload, DISCARD_CREATED_TRACK_KEYS) ||
        inversePayload.trackId !== actionPayload.targetTrackId
    ) {
        return false;
    }
    const guard = inversePayload.generatedMidiStateGuard;
    if (
        !isPlainRecord(guard) ||
        !hasAllowedKeys(guard, DUPLICATE_GUARD_KEYS) ||
        typeof guard.entityJson !== 'string' ||
        typeof guard.midiByClipIdJson !== 'string' ||
        typeof guard.clipAutomationLanesJson !== 'string'
    ) {
        return false;
    }
    const redoPayload = entry.redoAction.payload;
    if (!isRestoreTracksSessionPayload(redoPayload) || redoPayload.restores.length !== 1) {
        return false;
    }
    const restore = redoPayload.restores[0]!;
    if (
        restore.trackId !== actionPayload.targetTrackId ||
        restore.batchRestoreTracks !== undefined ||
        restore.routingPatches.length > 0 ||
        restore.clipSatellites.length > 0 ||
        restore.takeLaneSnapshots.length > 0 ||
        restore.sidechainRouteSnapshots.length > 0 ||
        restore.ownedModulatorSnapshots.length > 0 ||
        restore.incomingModulationMappingSnapshots.length > 0
    ) {
        return false;
    }
    if (!matchesJsonFingerprint(restore.trackSnapshot, guard.entityJson)) {
        return false;
    }
    const decodedTrack = decodeTrackSnapshot(restore.trackSnapshot);
    if (!decodedTrack) {
        return false;
    }
    const ownClipIds = collectTrackClipIds(decodedTrack);
    return (
        matchesDuplicateMidiGuard(guard.midiByClipIdJson, ownClipIds, restore) &&
        matchesDuplicateAutomationGuard(
            guard.clipAutomationLanesJson,
            restore.automationLaneSnapshots,
            new Set(ownClipIds)
        )
    );
}

function hasValidExpectedTrackOutputs(value: unknown): boolean {
    if (!isDenseArray(value)) {
        return false;
    }
    return value.every(
        (item) =>
            isPlainRecord(item) &&
            hasAllowedKeys(item, EXPECTED_TRACK_OUTPUT_KEYS) &&
            isNonEmptyString(item.trackId) &&
            isNonEmptyString(item.outputId)
    );
}

export function isCreateBusSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (
        entry.action.type !== 'createBus' ||
        entry.inverseAction?.type !== 'discardCreatedTrack' ||
        entry.redoAction !== undefined
    ) {
        return false;
    }
    const actionPayload = entry.action.payload;
    if (
        !isPlainRecord(actionPayload) ||
        !hasAllowedKeys(actionPayload, CREATE_BUS_REQUIRED_KEYS, CREATE_BUS_OPTIONAL_KEYS) ||
        typeof actionPayload.name !== 'string' ||
        !isNonEmptyString(actionPayload.busId) ||
        typeof actionPayload.color !== 'string' ||
        !isNonEmptyString(actionPayload.initialAlternativeId)
    ) {
        return false;
    }
    const expectedGain =
        Object.hasOwn(actionPayload, 'initialGain') && actionPayload.initialGain !== undefined
            ? actionPayload.initialGain
            : DEFAULT_BUS_GAIN;
    if (typeof expectedGain !== 'number' || !Number.isFinite(expectedGain) || expectedGain < 0) {
        return false;
    }
    if (
        Object.hasOwn(actionPayload, 'expectedAbsentTrackNames') &&
        actionPayload.expectedAbsentTrackNames !== undefined &&
        (!isDenseArray(actionPayload.expectedAbsentTrackNames) ||
            !actionPayload.expectedAbsentTrackNames.every((item) => typeof item === 'string'))
    ) {
        return false;
    }
    if (
        Object.hasOwn(actionPayload, 'expectedTrackOutputs') &&
        actionPayload.expectedTrackOutputs !== undefined &&
        !hasValidExpectedTrackOutputs(actionPayload.expectedTrackOutputs)
    ) {
        return false;
    }
    const inversePayload = entry.inverseAction.payload;
    if (
        !isPlainRecord(inversePayload) ||
        !hasAllowedKeys(inversePayload, DISCARD_CREATED_TRACK_KEYS) ||
        inversePayload.trackId !== actionPayload.busId
    ) {
        return false;
    }
    const guard = inversePayload.generatedMidiStateGuard;
    if (
        !isPlainRecord(guard) ||
        !hasAllowedKeys(guard, CREATE_BUS_GUARD_KEYS) ||
        typeof guard.entityJson !== 'string' ||
        typeof guard.midiByClipIdJson !== 'string'
    ) {
        return false;
    }
    const midiParsed = parseJsonString(guard.midiByClipIdJson);
    const entityParsed = parseJsonString(guard.entityJson);
    if (
        !midiParsed.valid ||
        !isPlainRecord(midiParsed.value) ||
        Object.keys(midiParsed.value).length > 0 ||
        !entityParsed.valid ||
        !isExactTrackSnapshot(entityParsed.value, actionPayload.busId)
    ) {
        return false;
    }
    const bus = entityParsed.value;
    return (
        bus.kind === 'bus' &&
        bus.name === actionPayload.name &&
        bus.color === actionPayload.color &&
        bus.activeAlternativeId === actionPayload.initialAlternativeId &&
        bus.parentId === null &&
        bus.clips.length === 0 &&
        bus.gain === expectedGain
    );
}
