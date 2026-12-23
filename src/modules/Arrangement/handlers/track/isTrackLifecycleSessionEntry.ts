import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { jsonValuesEqual, matchesJsonFingerprint } from '#/utils/jsonSemanticEquality';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { getAlternativeClips, getHeldClips } from '../../models/TrackAlternativeClips';
import { isExactTrackSnapshot } from '../../stores/isExactTrackSnapshot';
import { decodeTrackSnapshot } from '../../stores/trackStore';
import { isRestoreTrackSessionPayload, isRestoreTracksSessionPayload } from '../restore/isRestoreTrackSessionPayload';

import { hasCleanCreatedTrackDefaults } from './hasCleanCreatedTrackDefaults';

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

function matchesClipIdGuards(
    payload: Record<string, unknown>,
    track: NonNullable<ReturnType<typeof decodeTrackSnapshot>>
): boolean {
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
    return true;
}

function matchesVcaGuards(
    payload: Record<string, unknown>,
    track: NonNullable<ReturnType<typeof decodeTrackSnapshot>>
): boolean {
    if (Object.hasOwn(payload, 'expectedVcaGroupId') && payload.expectedVcaGroupId !== undefined) {
        const expected = track.vcaGroupId ?? null;
        const validType = payload.expectedVcaGroupId === null || isNonEmptyString(payload.expectedVcaGroupId);
        if (!validType || payload.expectedVcaGroupId !== expected) {
            return false;
        }
    }
    if (
        Object.hasOwn(payload, 'expectedVcaMembershipGroupIds') &&
        payload.expectedVcaMembershipGroupIds !== undefined
    ) {
        return (
            isNonEmptyStringArray(payload.expectedVcaMembershipGroupIds) &&
            new Set(payload.expectedVcaMembershipGroupIds).size === payload.expectedVcaMembershipGroupIds.length
        );
    }
    return true;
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
    return matchesClipIdGuards(payload, track) && matchesVcaGuards(payload, track);
}

function readValidRemoveTrackAction(payload: unknown): (Record<string, unknown> & { trackId: string }) | null {
    if (
        !isPlainRecord(payload) ||
        !hasAllowedKeys(payload, REMOVE_TRACK_REQUIRED_KEYS, REMOVE_TRACK_OPTIONAL_KEYS) ||
        !isNonEmptyString(payload.trackId)
    ) {
        return null;
    }
    return payload as Record<string, unknown> & { trackId: string };
}

export function isRemoveTrackSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (
        entry.action.type !== 'removeTrack' ||
        entry.inverseAction?.type !== 'restoreTrack' ||
        entry.redoAction !== undefined
    ) {
        return false;
    }
    const actionPayload = readValidRemoveTrackAction(entry.action.payload);
    const inverse = entry.inverseAction.payload;
    if (!actionPayload || !isRestoreTrackSessionPayload(inverse) || inverse.trackId !== actionPayload.trackId) {
        return false;
    }
    const track = decodeTrackSnapshot(inverse.trackSnapshot);
    if (!track || !hasMatchingRemoveTrackGuards(actionPayload, track)) {
        return false;
    }
    return inverse.routingPatches.every(
        (patch) =>
            !routingStateReferencesTrack(patch.expected, actionPayload.trackId) &&
            routingStateReferencesTrack(patch.replacement, actionPayload.trackId)
    );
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

function readValidDuplicateTargetId(payload: unknown): string | null {
    if (
        !isPlainRecord(payload) ||
        !hasAllowedKeys(payload, DUPLICATE_TRACK_REQUIRED_KEYS, DUPLICATE_TRACK_OPTIONAL_KEYS) ||
        !isNonEmptyString(payload.trackId) ||
        !isNonEmptyString(payload.targetTrackId) ||
        payload.trackId === payload.targetTrackId
    ) {
        return null;
    }
    if (Object.hasOwn(payload, 'select') && payload.select !== undefined && typeof payload.select !== 'boolean') {
        return null;
    }
    return payload.targetTrackId;
}

function readValidDuplicateGuard(
    inversePayload: unknown,
    targetTrackId: string
): { entityJson: string; midiByClipIdJson: string; clipAutomationLanesJson: string } | null {
    if (
        !isPlainRecord(inversePayload) ||
        !hasAllowedKeys(inversePayload, DISCARD_CREATED_TRACK_KEYS) ||
        inversePayload.trackId !== targetTrackId
    ) {
        return null;
    }
    const guard = inversePayload.generatedMidiStateGuard;
    if (
        !isPlainRecord(guard) ||
        !hasAllowedKeys(guard, DUPLICATE_GUARD_KEYS) ||
        typeof guard.entityJson !== 'string' ||
        typeof guard.midiByClipIdJson !== 'string' ||
        typeof guard.clipAutomationLanesJson !== 'string'
    ) {
        return null;
    }
    return {
        entityJson: guard.entityJson,
        midiByClipIdJson: guard.midiByClipIdJson,
        clipAutomationLanesJson: guard.clipAutomationLanesJson,
    };
}

function isCleanDuplicateRestore(
    restore: {
        trackId: string;
        batchRestoreTracks?: unknown;
        routingPatches: readonly unknown[];
        clipSatellites: readonly unknown[];
        takeLaneSnapshots: readonly unknown[];
        sidechainRouteSnapshots: readonly unknown[];
        ownedModulatorSnapshots: readonly unknown[];
        incomingModulationMappingSnapshots: readonly unknown[];
    },
    targetTrackId: string
): boolean {
    return (
        restore.trackId === targetTrackId &&
        restore.batchRestoreTracks === undefined &&
        restore.routingPatches.length === 0 &&
        restore.clipSatellites.length === 0 &&
        restore.takeLaneSnapshots.length === 0 &&
        restore.sidechainRouteSnapshots.length === 0 &&
        restore.ownedModulatorSnapshots.length === 0 &&
        restore.incomingModulationMappingSnapshots.length === 0
    );
}

function isDuplicateTrackEntryShape(entry: HandlerSessionActionEntry): boolean {
    return (
        entry.action.type === 'duplicateTrack' &&
        entry.inverseAction?.type === 'discardCreatedTrack' &&
        entry.redoAction?.type === 'restoreTracks'
    );
}

function matchesDuplicateRestore(
    redoPayload: unknown,
    guard: { entityJson: string; midiByClipIdJson: string; clipAutomationLanesJson: string },
    targetTrackId: string
): boolean {
    if (!isRestoreTracksSessionPayload(redoPayload) || redoPayload.restores.length !== 1) {
        return false;
    }
    const [restore] = redoPayload.restores;
    if (
        !restore ||
        !isCleanDuplicateRestore(restore, targetTrackId) ||
        !matchesJsonFingerprint(restore.trackSnapshot, guard.entityJson)
    ) {
        return false;
    }
    const decodedTrack = decodeTrackSnapshot(restore.trackSnapshot);
    if (!decodedTrack) {
        return false;
    }
    const activeAlt = decodedTrack.alternatives.find((alt) => alt.id === decodedTrack.activeAlternativeId);
    if (!activeAlt || !valuesEqual(activeAlt.clips, decodedTrack.clips)) {
        return false;
    }
    const ownClipIds = [...new Set(getHeldClips(decodedTrack).map((clip) => clip.id))];
    return (
        matchesDuplicateMidiGuard(guard.midiByClipIdJson, ownClipIds, restore) &&
        matchesDuplicateAutomationGuard(
            guard.clipAutomationLanesJson,
            restore.automationLaneSnapshots,
            new Set(ownClipIds)
        )
    );
}

export function isDuplicateTrackSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (!isDuplicateTrackEntryShape(entry)) {
        return false;
    }
    const targetTrackId = readValidDuplicateTargetId(entry.action.payload);
    if (targetTrackId === null) {
        return false;
    }
    const guard = readValidDuplicateGuard(entry.inverseAction?.payload, targetTrackId);
    return guard !== null && matchesDuplicateRestore(entry.redoAction?.payload, guard, targetTrackId);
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

type ValidCreateBusAction = {
    name: string;
    busId: string;
    color: string;
    initialAlternativeId: string;
    expectedGain: number;
};

function hasValidCreateBusExpectations(payload: Record<string, unknown>): boolean {
    const hasNames =
        Object.hasOwn(payload, 'expectedAbsentTrackNames') && payload.expectedAbsentTrackNames !== undefined;
    const namesValid =
        !hasNames ||
        (isDenseArray(payload.expectedAbsentTrackNames) &&
            payload.expectedAbsentTrackNames.every((item) => typeof item === 'string'));
    const hasOutputs = Object.hasOwn(payload, 'expectedTrackOutputs') && payload.expectedTrackOutputs !== undefined;
    return namesValid && (!hasOutputs || hasValidExpectedTrackOutputs(payload.expectedTrackOutputs));
}

function readExpectedBusGain(payload: Record<string, unknown>): number | null {
    const expectedGain =
        Object.hasOwn(payload, 'initialGain') && payload.initialGain !== undefined
            ? payload.initialGain
            : DEFAULT_BUS_GAIN;
    return typeof expectedGain === 'number' && Number.isFinite(expectedGain) && expectedGain >= 0 ? expectedGain : null;
}

function readValidCreateBusAction(payload: unknown): ValidCreateBusAction | null {
    if (!isPlainRecord(payload) || !hasAllowedKeys(payload, CREATE_BUS_REQUIRED_KEYS, CREATE_BUS_OPTIONAL_KEYS)) {
        return null;
    }
    const expectedGain = readExpectedBusGain(payload);
    if (
        expectedGain === null ||
        typeof payload.name !== 'string' ||
        !isNonEmptyString(payload.busId) ||
        typeof payload.color !== 'string' ||
        !isNonEmptyString(payload.initialAlternativeId) ||
        !hasValidCreateBusExpectations(payload)
    ) {
        return null;
    }
    return {
        name: payload.name,
        busId: payload.busId,
        color: payload.color,
        initialAlternativeId: payload.initialAlternativeId,
        expectedGain,
    };
}

function readValidCreateBusGuard(
    inversePayload: unknown,
    busId: string
): { entityJson: string; midiByClipIdJson: string } | null {
    if (
        !isPlainRecord(inversePayload) ||
        !hasAllowedKeys(inversePayload, DISCARD_CREATED_TRACK_KEYS) ||
        inversePayload.trackId !== busId
    ) {
        return null;
    }
    const guard = inversePayload.generatedMidiStateGuard;
    if (
        !isPlainRecord(guard) ||
        !hasAllowedKeys(guard, CREATE_BUS_GUARD_KEYS) ||
        typeof guard.entityJson !== 'string' ||
        typeof guard.midiByClipIdJson !== 'string'
    ) {
        return null;
    }
    return { entityJson: guard.entityJson, midiByClipIdJson: guard.midiByClipIdJson };
}

function busFieldsMatchAction(
    bus: NonNullable<ReturnType<typeof decodeTrackSnapshot>>,
    action: ValidCreateBusAction
): boolean {
    return (
        bus.kind === 'bus' &&
        bus.name === action.name &&
        bus.color === action.color &&
        bus.activeAlternativeId === action.initialAlternativeId &&
        bus.parentId === null &&
        bus.clips.length === 0 &&
        bus.gain === action.expectedGain
    );
}

function busGuardMatchesAction(
    guard: { entityJson: string; midiByClipIdJson: string },
    action: ValidCreateBusAction
): boolean {
    const midiParsed = parseJsonString(guard.midiByClipIdJson);
    const entityParsed = parseJsonString(guard.entityJson);
    const emptyMidi = midiParsed.valid && isPlainRecord(midiParsed.value) && Object.keys(midiParsed.value).length === 0;
    if (!emptyMidi || !entityParsed.valid || !isExactTrackSnapshot(entityParsed.value, action.busId)) {
        return false;
    }
    return (
        busFieldsMatchAction(entityParsed.value, action) &&
        hasCleanCreatedTrackDefaults(entityParsed.value, { soloSafe: true, checkPanZero: true })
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
    const action = readValidCreateBusAction(entry.action.payload);
    const guard = action ? readValidCreateBusGuard(entry.inverseAction.payload, action.busId) : null;
    return action !== null && guard !== null && busGuardMatchesAction(guard, action);
}
