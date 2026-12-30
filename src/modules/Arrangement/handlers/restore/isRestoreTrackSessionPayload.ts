import { isExactAutomationLaneSnapshots } from '#/modules/Automation/useCases';
import { decodeMidiClipDataSnapshots } from '#/modules/MIDI/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { isExactTrackSnapshot } from '../../stores/isExactTrackSnapshot';
import { decodeExactTakeLaneSnapshots } from '../../stores/takeLaneStore';
import { decodeRestoredTrackRows } from '../../useCases/decodeRestoredTrackRows';
import { clipSatelliteStateCodec } from '../../useCases/timeOperations/clipSatelliteStateCodec';

import {
    isValidIncomingMappings,
    isValidOwnedModulators,
    isValidSidechainRoutes,
} from './isRestoreTrackModulationAndSidechainValid';

type RestoreTrackPayload = Extract<AppAction, { type: 'restoreTrack' }>['payload'];
type RestoreTracksPayload = Extract<AppAction, { type: 'restoreTracks' }>['payload'];

const REMOVABLE_TRACK_KINDS: ReadonlySet<string> = new Set(['audio', 'midi', 'bus', 'folder', 'vca']);

const REQUIRED_RESTORE_KEYS = [
    'trackId',
    'trackSnapshot',
    'trackName',
    'trackKind',
    'trackGain',
    'trackParentId',
    'trackIndex',
    'wasSelected',
    'routingPatches',
    'automationLaneSnapshots',
    'clipSatellites',
    'midiNotesByClipId',
    'midiCcByClipId',
    'midiPitchBendByClipId',
    'takeLaneSnapshots',
    'sidechainRouteSnapshots',
    'ownedModulatorSnapshots',
    'incomingModulationMappingSnapshots',
] as const;

const OPTIONAL_RESTORE_KEYS = ['batchRestoreTracks', 'listOrder', 'vcaMemberPatches', 'committedLoopSlots'] as const;
const ROUTING_PATCH_KEYS = ['trackId', 'expected', 'replacement'] as const;
const VCA_MEMBER_PATCH_KEYS = ['trackId', 'expectedVcaGroupId', 'replacementVcaGroupId'] as const;
const ROUTING_STATE_KEYS = ['outputId', 'sends'] as const;
const OPTIONAL_ROUTING_STATE_KEYS = ['midiOutputTrackId'] as const;
const SEND_KEYS = ['busId', 'level', 'preFader'] as const;
const BATCH_RESTORE_TRACK_KEYS = ['trackId', 'trackIndex'] as const;
const LIST_ORDER_KEYS = ['trackIds', 'automationLaneIds', 'takeLaneIds', 'sidechainRouteIds', 'modulatorIds'] as const;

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

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeSafeInt(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isUniqueNonEmptyStringArray(value: unknown): value is string[] {
    if (!isDenseArray(value)) {
        return false;
    }
    const seen = new Set<string>();
    for (const item of value) {
        if (!isNonEmptyString(item) || seen.has(item)) {
            return false;
        }
        seen.add(item);
    }
    return true;
}

function readValidSendBusId(send: unknown): string | null {
    if (
        !isPlainRecord(send) ||
        !hasAllowedKeys(send, SEND_KEYS) ||
        !isNonEmptyString(send.busId) ||
        !isFiniteNumber(send.level) ||
        send.level < 0 ||
        typeof send.preFader !== 'boolean'
    ) {
        return null;
    }
    return send.busId;
}

function isValidRoutingState(value: unknown): boolean {
    if (!isPlainRecord(value) || !hasAllowedKeys(value, ROUTING_STATE_KEYS, OPTIONAL_ROUTING_STATE_KEYS)) {
        return false;
    }
    if (
        Object.hasOwn(value, 'midiOutputTrackId') &&
        value.midiOutputTrackId !== null &&
        !isNonEmptyString(value.midiOutputTrackId)
    ) {
        return false;
    }
    if (!isNonEmptyString(value.outputId) || !isDenseArray(value.sends)) {
        return false;
    }
    const busIds = new Set<string>();
    for (const send of value.sends) {
        const busId = readValidSendBusId(send);
        if (busId === null || busIds.has(busId)) {
            return false;
        }
        busIds.add(busId);
    }
    return true;
}

function isValidVcaMemberPatch(patch: unknown, trackId: string): patch is { trackId: string } {
    if (!isPlainRecord(patch) || !hasAllowedKeys(patch, VCA_MEMBER_PATCH_KEYS)) {
        return false;
    }
    if (!isNonEmptyString(patch.trackId) || patch.trackId === trackId) {
        return false;
    }
    return patch.expectedVcaGroupId === null && patch.replacementVcaGroupId === trackId;
}

function isValidVcaMemberPatches(value: unknown, trackId: string, trackKind: string): boolean {
    if (trackKind !== 'vca' || !isDenseArray(value)) {
        return false;
    }
    const patchTrackIds = new Set<string>();
    for (const patch of value) {
        if (!isValidVcaMemberPatch(patch, trackId) || patchTrackIds.has(patch.trackId)) {
            return false;
        }
        patchTrackIds.add(patch.trackId);
    }
    return true;
}

function isValidRoutingPatches(value: unknown, trackId: string): boolean {
    if (!isDenseArray(value)) {
        return false;
    }
    const patchTrackIds = new Set<string>();
    for (const patch of value) {
        if (
            !isPlainRecord(patch) ||
            !hasAllowedKeys(patch, ROUTING_PATCH_KEYS) ||
            !isNonEmptyString(patch.trackId) ||
            patch.trackId === trackId ||
            patchTrackIds.has(patch.trackId) ||
            !isValidRoutingState(patch.expected) ||
            !isValidRoutingState(patch.replacement) ||
            valuesEqual(patch.expected, patch.replacement)
        ) {
            return false;
        }
        patchTrackIds.add(patch.trackId);
    }
    return true;
}

function isValidMidiMap(value: unknown, ownClipIds: ReadonlySet<string>): value is Record<string, unknown[]> {
    if (!isPlainRecord(value)) {
        return false;
    }
    for (const [clipId, entries] of Object.entries(value)) {
        if (!ownClipIds.has(clipId) || !isDenseArray(entries)) {
            return false;
        }
    }
    return true;
}

function isValidMidiMaps(
    notesMap: unknown,
    ccMap: unknown,
    pitchBendMap: unknown,
    ownClipIds: ReadonlySet<string>
): boolean {
    if (
        !isValidMidiMap(notesMap, ownClipIds) ||
        !isValidMidiMap(ccMap, ownClipIds) ||
        !isValidMidiMap(pitchBendMap, ownClipIds)
    ) {
        return false;
    }
    const allClipIds = new Set([...Object.keys(notesMap), ...Object.keys(ccMap), ...Object.keys(pitchBendMap)]);
    for (const clipId of allClipIds) {
        const decoded = decodeMidiClipDataSnapshots({
            notesSnapshot: Object.hasOwn(notesMap, clipId) ? notesMap[clipId] : null,
            controlChangeSnapshot: Object.hasOwn(ccMap, clipId) ? ccMap[clipId] : null,
            pitchBendSnapshot: Object.hasOwn(pitchBendMap, clipId) ? pitchBendMap[clipId] : null,
        });
        if (decoded === null) {
            return false;
        }
    }
    return true;
}

function isValidClipSatellites(value: unknown, ownClipIds: ReadonlySet<string>): boolean {
    const decoded = clipSatelliteStateCodec.decodeEntries(value);
    return (
        decoded !== null &&
        decoded.every(
            (entry) => ownClipIds.has(entry.clipId) && (entry.gainEnvelope !== null || entry.warpState !== null)
        )
    );
}

function isValidBatchRestoreTracks(value: unknown, trackId: string, trackIndex: number): boolean {
    if (!isDenseArray(value) || value.length < 2) {
        return false;
    }
    const seen = new Set<string>();
    let containsSelf = false;
    for (const entry of value) {
        if (
            !isPlainRecord(entry) ||
            !hasAllowedKeys(entry, BATCH_RESTORE_TRACK_KEYS) ||
            !isNonEmptyString(entry.trackId) ||
            !isNonNegativeSafeInt(entry.trackIndex) ||
            seen.has(entry.trackId)
        ) {
            return false;
        }
        seen.add(entry.trackId);
        if (entry.trackId === trackId && entry.trackIndex === trackIndex) {
            containsSelf = true;
        }
    }
    return containsSelf;
}

function containsAllIds(list: readonly string[], requiredIds: Iterable<string>): boolean {
    const present = new Set(list);
    for (const id of requiredIds) {
        if (!present.has(id)) {
            return false;
        }
    }
    return true;
}

function isValidListOrder(
    value: unknown,
    expected: {
        trackId: string;
        automationLaneIds: readonly string[];
        takeLaneIds: readonly string[];
        sidechainRouteIds: readonly string[];
        modulatorIds: ReadonlySet<string>;
    }
): boolean {
    if (!isPlainRecord(value) || !hasAllowedKeys(value, LIST_ORDER_KEYS)) {
        return false;
    }
    if (
        !isUniqueNonEmptyStringArray(value.trackIds) ||
        !isUniqueNonEmptyStringArray(value.automationLaneIds) ||
        !isUniqueNonEmptyStringArray(value.takeLaneIds) ||
        !isUniqueNonEmptyStringArray(value.sidechainRouteIds) ||
        !isUniqueNonEmptyStringArray(value.modulatorIds)
    ) {
        return false;
    }
    return (
        value.trackIds.includes(expected.trackId) &&
        containsAllIds(value.automationLaneIds, expected.automationLaneIds) &&
        containsAllIds(value.takeLaneIds, expected.takeLaneIds) &&
        containsAllIds(value.sidechainRouteIds, expected.sidechainRouteIds) &&
        containsAllIds(value.modulatorIds, expected.modulatorIds)
    );
}

function hasUniqueIds(ids: readonly string[]): boolean {
    return new Set(ids).size === ids.length;
}

function hasValidRestoreScalars(payload: Record<string, unknown>): payload is Record<string, unknown> & {
    trackId: string;
    trackKind: string;
    trackGain: number;
    trackIndex: number;
    wasSelected: boolean;
} {
    return (
        isNonEmptyString(payload.trackId) &&
        typeof payload.trackKind === 'string' &&
        REMOVABLE_TRACK_KINDS.has(payload.trackKind) &&
        isFiniteNumber(payload.trackGain) &&
        payload.trackGain >= 0 &&
        isNonNegativeSafeInt(payload.trackIndex) &&
        typeof payload.wasSelected === 'boolean'
    );
}

function readValidatedTakeLaneIds(value: unknown, trackId: string): string[] | null {
    if (!isDenseArray(value)) {
        return null;
    }
    const decodedTakeLanes = decodeExactTakeLaneSnapshots(value);
    if (!decodedTakeLanes || !decodedTakeLanes.every((lane) => isNonEmptyString(lane.id) && lane.trackId === trackId)) {
        return null;
    }
    const takeLaneIds = decodedTakeLanes.map((lane) => lane.id);
    return hasUniqueIds(takeLaneIds) ? takeLaneIds : null;
}

function validateRestoreCollections(
    payload: Record<string, unknown>,
    trackId: string
): {
    takeLaneIds: string[];
    sidechainRouteIds: string[];
    ownedModulatorIds: Set<string>;
    automationLaneIds: string[];
} | null {
    if (!isExactTrackSnapshot(payload.trackSnapshot, trackId)) {
        return null;
    }
    const takeLaneIds = readValidatedTakeLaneIds(payload.takeLaneSnapshots, trackId);
    if (
        !takeLaneIds ||
        !isExactAutomationLaneSnapshots(payload.automationLaneSnapshots) ||
        !payload.automationLaneSnapshots.every((lane) => lane.trackId === trackId)
    ) {
        return null;
    }
    const ownedModulatorIds = isValidOwnedModulators(payload.ownedModulatorSnapshots, trackId);
    const sidechainRouteIds = isValidSidechainRoutes(payload.sidechainRouteSnapshots, trackId);
    if (
        !ownedModulatorIds ||
        !sidechainRouteIds ||
        !isValidRoutingPatches(payload.routingPatches, trackId) ||
        !isValidIncomingMappings(payload.incomingModulationMappingSnapshots, trackId, ownedModulatorIds)
    ) {
        return null;
    }
    return {
        takeLaneIds,
        sidechainRouteIds,
        ownedModulatorIds,
        automationLaneIds: payload.automationLaneSnapshots.map((lane) => lane.id),
    };
}

function hasValidRestoreOptionalFields(
    payload: Record<string, unknown>,
    expected: {
        trackId: string;
        trackKind: string;
        trackIndex: number;
        automationLaneIds: readonly string[];
        takeLaneIds: readonly string[];
        sidechainRouteIds: readonly string[];
        modulatorIds: ReadonlySet<string>;
    }
): boolean {
    if (
        Object.hasOwn(payload, 'batchRestoreTracks') &&
        payload.batchRestoreTracks !== undefined &&
        !isValidBatchRestoreTracks(payload.batchRestoreTracks, expected.trackId, expected.trackIndex)
    ) {
        return false;
    }
    if (
        Object.hasOwn(payload, 'vcaMemberPatches') &&
        payload.vcaMemberPatches !== undefined &&
        !isValidVcaMemberPatches(payload.vcaMemberPatches, expected.trackId, expected.trackKind)
    ) {
        return false;
    }
    if (Object.hasOwn(payload, 'listOrder') && payload.listOrder !== undefined) {
        return isValidListOrder(payload.listOrder, expected);
    }
    return true;
}

/**
 * Validates the complete owner-only `restoreTrack` session payload, preserving
 * clipless/orphan take lanes (#7733) while rejecting unknown keys and foreign IDs.
 */
export function isRestoreTrackSessionPayload(payload: unknown): payload is RestoreTrackPayload {
    if (
        !isPlainRecord(payload) ||
        !hasAllowedKeys(payload, REQUIRED_RESTORE_KEYS, OPTIONAL_RESTORE_KEYS) ||
        !hasValidRestoreScalars(payload)
    ) {
        return false;
    }
    const collections = validateRestoreCollections(payload, payload.trackId);
    if (!collections) {
        return false;
    }
    const restored = decodeRestoredTrackRows(payload as RestoreTrackPayload);
    if (!restored) {
        return false;
    }
    const { track, ownClipIds } = restored;
    const mirrorsMatch =
        payload.trackName === track.name &&
        payload.trackKind === track.kind &&
        payload.trackGain === track.gain &&
        payload.trackParentId === track.parentId;
    if (
        !mirrorsMatch ||
        !isValidClipSatellites(payload.clipSatellites, ownClipIds) ||
        !isValidMidiMaps(payload.midiNotesByClipId, payload.midiCcByClipId, payload.midiPitchBendByClipId, ownClipIds)
    ) {
        return false;
    }
    return hasValidRestoreOptionalFields(payload, {
        trackId: payload.trackId,
        trackKind: payload.trackKind,
        trackIndex: payload.trackIndex,
        automationLaneIds: collections.automationLaneIds,
        takeLaneIds: collections.takeLaneIds,
        sidechainRouteIds: collections.sidechainRouteIds,
        modulatorIds: collections.ownedModulatorIds,
    });
}

function addAllOrFail(target: Set<string>, items: Iterable<string>): boolean {
    for (const item of items) {
        if (target.has(item)) {
            return false;
        }
        target.add(item);
    }
    return true;
}

type SeenRestoreIds = {
    trackIds: Set<string>;
    trackIndexes: Set<number>;
    clipIds: Set<string>;
    automationLaneIds: Set<string>;
    takeLaneIds: Set<string>;
    modulatorIds: Set<string>;
    sidechainRoutesById: Map<string, unknown>;
};

function claimConsistentSidechainRoutes(routes: readonly { id: string }[], seen: Map<string, unknown>): boolean {
    for (const route of routes) {
        if (seen.has(route.id) && !valuesEqual(seen.get(route.id), route)) {
            return false;
        }
        seen.set(route.id, route);
    }
    return true;
}

function claimRestoreBatchIds(restore: unknown, seen: SeenRestoreIds): boolean {
    if (!isRestoreTrackSessionPayload(restore)) {
        return false;
    }
    const restored = decodeRestoredTrackRows(restore);
    if (!restored || seen.trackIndexes.has(restore.trackIndex)) {
        return false;
    }
    seen.trackIndexes.add(restore.trackIndex);
    return (
        claimConsistentSidechainRoutes(restore.sidechainRouteSnapshots, seen.sidechainRoutesById) &&
        addAllOrFail(seen.trackIds, [restore.trackId]) &&
        addAllOrFail(seen.clipIds, restored.ownClipIds) &&
        addAllOrFail(
            seen.automationLaneIds,
            restore.automationLaneSnapshots.map((lane) => lane.id)
        ) &&
        addAllOrFail(
            seen.takeLaneIds,
            restored.takeLanes.map((lane) => lane.id)
        ) &&
        addAllOrFail(
            seen.modulatorIds,
            restore.ownedModulatorSnapshots.map((modulator) => modulator.id)
        )
    );
}

/**
 * Validates the owner-only `restoreTracks` payload and enforces cross-restore
 * disjointness for tracks, track indices, held clips, automation lanes, take lanes,
 * and owned modulators. Shared sidechain route IDs must carry identical route bodies.
 */
export function isRestoreTracksSessionPayload(payload: unknown): payload is RestoreTracksPayload {
    if (!isPlainRecord(payload) || !hasAllowedKeys(payload, ['restores']) || !isDenseArray(payload.restores)) {
        return false;
    }
    if (payload.restores.length === 0) {
        return false;
    }
    const seen: SeenRestoreIds = {
        trackIds: new Set<string>(),
        trackIndexes: new Set<number>(),
        clipIds: new Set<string>(),
        automationLaneIds: new Set<string>(),
        takeLaneIds: new Set<string>(),
        modulatorIds: new Set<string>(),
        sidechainRoutesById: new Map<string, unknown>(),
    };
    return payload.restores.every((restore) => claimRestoreBatchIds(restore, seen));
}
