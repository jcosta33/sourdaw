import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { matchesJsonFingerprint } from '#/utils/jsonSemanticEquality';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type AdjustmentLayerSnapshot } from '../../events/arrangementClipSnapshots';
import { DEFAULT_REGION_FADE_BEATS } from '../../useCases/adjustmentLayer/addAdjustmentRegion';

const ADJUSTMENT_EFFECT_TYPES = new Set([
    'eq',
    'compressor',
    'reverb',
    'delay',
    'saturation',
    'filter',
    'stereo-width',
    'volume',
    'pan',
]);
const PARAMETER_KEYS = ['name', 'value', 'min', 'max', 'unit'] as const;
const REGION_KEYS = ['id', 'startBeat', 'endBeat', 'blend', 'fadeInBeats', 'fadeOutBeats'] as const;
const LAYER_KEYS = [
    'id',
    'name',
    'effectType',
    'parameters',
    'affectedTrackIds',
    'insertionIndex',
    'regions',
    'enabled',
    'mix',
    'color',
] as const;
const FREEZE_TRANSITION_KEYS = ['trackId', 'previousStatus', 'expectedSourceSignature'] as const;
const RESTORE_KEYS = ['layers', 'expectedLayersFingerprint', 'freezeTransitions'] as const;
const EXPECTED_TRACK_KEYS = ['trackId', 'trackName', 'frozen'] as const;
const SECTION_KEYS = ['id', 'name', 'startBeat', 'endBeat'] as const;
const REMOVE_REGION_ALLOWED_KEYS = ['layerId', 'regionId', 'expectedRegion', 'expectedTracks'] as const;
const MANUAL_ADD_ALLOWED_KEYS = [
    'layerId',
    'startBeat',
    'endBeat',
    'blend',
    'fadeInBeats',
    'fadeOutBeats',
    'regionId',
] as const;
const GUARDED_ADD_ALLOWED_KEYS = [
    'layerId',
    'startBeat',
    'endBeat',
    'blend',
    'fadeInBeats',
    'fadeOutBeats',
    'regionId',
    'sourceRegionId',
    'sourceSection',
    'targetSection',
    'expectedLayer',
    'expectedTracks',
] as const;

type AdjustmentRegionSnapshot = AdjustmentLayerSnapshot['regions'][number];
type FreezeTransitionSnapshot = {
    readonly trackId: string;
    readonly previousStatus: 'frozen';
    readonly expectedSourceSignature: string;
};
type ExpectedTrackSnapshot = {
    readonly trackId: string;
    readonly trackName: string;
    readonly frozen: boolean;
};
type RestoreAdjustmentLayerMutationPayload = {
    readonly layers: readonly AdjustmentLayerSnapshot[];
    readonly expectedLayersFingerprint: string;
    readonly freezeTransitions: readonly FreezeTransitionSnapshot[];
};
type RemoveAdjustmentRegionPayload = {
    readonly layerId: string;
    readonly regionId: string;
    readonly expectedRegion: AdjustmentRegionSnapshot;
    readonly expectedTracks?: readonly ExpectedTrackSnapshot[];
};

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isDenseArray(value: unknown): value is unknown[] {
    return Array.isArray(value) && Object.keys(value).length === value.length;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    const ownKeys = Object.keys(value);
    return ownKeys.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function hasOnlyAllowedKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
    return Object.keys(value).every((key) => allowed.includes(key));
}

function isAdjustmentParameter(value: unknown): boolean {
    return (
        isRecord(value) &&
        hasExactKeys(value, PARAMETER_KEYS) &&
        isNonEmptyString(value.name) &&
        isFiniteNumber(value.value) &&
        isFiniteNumber(value.min) &&
        isFiniteNumber(value.max) &&
        value.min <= value.max &&
        value.value >= value.min &&
        value.value <= value.max &&
        typeof value.unit === 'string'
    );
}

function hasValidBeatRange(startBeat: unknown, endBeat: unknown): boolean {
    return isFiniteNumber(startBeat) && startBeat >= 0 && isFiniteNumber(endBeat) && endBeat >= startBeat;
}

function hasValidRegionLevels(blend: unknown, fadeInBeats: unknown, fadeOutBeats: unknown): boolean {
    return (
        isFiniteNumber(blend) &&
        blend >= 0 &&
        blend <= 1 &&
        isFiniteNumber(fadeInBeats) &&
        fadeInBeats >= 0 &&
        isFiniteNumber(fadeOutBeats) &&
        fadeOutBeats >= 0
    );
}

function isAdjustmentRegion(value: unknown): value is AdjustmentRegionSnapshot {
    return (
        isRecord(value) &&
        hasExactKeys(value, REGION_KEYS) &&
        isNonEmptyString(value.id) &&
        hasValidBeatRange(value.startBeat, value.endBeat) &&
        hasValidRegionLevels(value.blend, value.fadeInBeats, value.fadeOutBeats)
    );
}

function isValidMix(value: unknown): boolean {
    return isFiniteNumber(value) && value >= 0 && value <= 1;
}

function hasValidLayerFields(value: Record<string, unknown>): boolean {
    const validIndex =
        typeof value.insertionIndex === 'number' &&
        Number.isSafeInteger(value.insertionIndex) &&
        value.insertionIndex >= 0;
    const validEffect = typeof value.effectType === 'string' && ADJUSTMENT_EFFECT_TYPES.has(value.effectType);
    return (
        hasExactKeys(value, LAYER_KEYS) &&
        isNonEmptyString(value.id) &&
        typeof value.name === 'string' &&
        validEffect &&
        validIndex &&
        typeof value.enabled === 'boolean' &&
        isValidMix(value.mix) &&
        typeof value.color === 'string'
    );
}

function hasValidUniqueParameters(value: unknown): boolean {
    if (!isDenseArray(value)) {
        return false;
    }
    const parameterNames = new Set<string>();
    for (const parameter of value) {
        if (!isAdjustmentParameter(parameter)) {
            return false;
        }
        const name = (parameter as { name: string }).name;
        if (parameterNames.has(name)) {
            return false;
        }
        parameterNames.add(name);
    }
    return true;
}

function hasValidUniqueTrackIds(value: unknown): boolean {
    if (!isDenseArray(value)) {
        return false;
    }
    const affectedTrackIds = new Set<string>();
    for (const trackId of value) {
        if (!isNonEmptyString(trackId) || affectedTrackIds.has(trackId)) {
            return false;
        }
        affectedTrackIds.add(trackId);
    }
    return true;
}

function isAdjustmentLayerSnapshot(value: unknown, seenRegionIds: Set<string>): value is AdjustmentLayerSnapshot {
    if (
        !isRecord(value) ||
        !hasValidLayerFields(value) ||
        !hasValidUniqueParameters(value.parameters) ||
        !hasValidUniqueTrackIds(value.affectedTrackIds) ||
        !isDenseArray(value.regions)
    ) {
        return false;
    }
    for (const region of value.regions) {
        if (!isAdjustmentRegion(region) || seenRegionIds.has(region.id)) {
            return false;
        }
        seenRegionIds.add(region.id);
    }
    return true;
}

function isAdjustmentLayerSnapshotArray(value: unknown): value is AdjustmentLayerSnapshot[] {
    if (!isDenseArray(value)) {
        return false;
    }
    const seenLayerIds = new Set<string>();
    const seenRegionIds = new Set<string>();
    for (const layer of value) {
        if (!isAdjustmentLayerSnapshot(layer, seenRegionIds) || seenLayerIds.has(layer.id)) {
            return false;
        }
        seenLayerIds.add(layer.id);
    }
    return true;
}

function isValidLayersFingerprint(value: unknown): value is string {
    if (!isNonEmptyString(value)) {
        return false;
    }
    try {
        return isAdjustmentLayerSnapshotArray(JSON.parse(value));
    } catch {
        return false;
    }
}

function isFreezeTransitionsArray(value: unknown): value is FreezeTransitionSnapshot[] {
    if (!isDenseArray(value)) {
        return false;
    }
    const seenTrackIds = new Set<string>();
    for (const item of value) {
        if (
            !isRecord(item) ||
            !hasExactKeys(item, FREEZE_TRANSITION_KEYS) ||
            !isNonEmptyString(item.trackId) ||
            seenTrackIds.has(item.trackId) ||
            item.previousStatus !== 'frozen' ||
            typeof item.expectedSourceSignature !== 'string' ||
            !item.expectedSourceSignature.includes('||')
        ) {
            return false;
        }
        seenTrackIds.add(item.trackId);
    }
    return true;
}

function isExpectedTracksArray(value: unknown): value is ExpectedTrackSnapshot[] {
    if (!isDenseArray(value)) {
        return false;
    }
    const seenTrackIds = new Set<string>();
    for (const item of value) {
        if (
            !isRecord(item) ||
            !hasExactKeys(item, EXPECTED_TRACK_KEYS) ||
            !isNonEmptyString(item.trackId) ||
            seenTrackIds.has(item.trackId) ||
            typeof item.trackName !== 'string' ||
            typeof item.frozen !== 'boolean'
        ) {
            return false;
        }
        seenTrackIds.add(item.trackId);
    }
    return true;
}

function isOptionalSectionSnapshot(payload: Record<string, unknown>, key: string): boolean {
    if (!Object.hasOwn(payload, key) || payload[key] === undefined) {
        return true;
    }
    const value = payload[key];
    return (
        isRecord(value) &&
        hasExactKeys(value, SECTION_KEYS) &&
        isNonEmptyString(value.id) &&
        typeof value.name === 'string' &&
        isFiniteNumber(value.startBeat) &&
        value.startBeat >= 0 &&
        isFiniteNumber(value.endBeat) &&
        value.endBeat >= value.startBeat
    );
}

export function isRestoreAdjustmentLayerMutationPayload(
    payload: unknown
): payload is RestoreAdjustmentLayerMutationPayload {
    return (
        isRecord(payload) &&
        hasExactKeys(payload, RESTORE_KEYS) &&
        isAdjustmentLayerSnapshotArray(payload.layers) &&
        isValidLayersFingerprint(payload.expectedLayersFingerprint) &&
        isFreezeTransitionsArray(payload.freezeTransitions)
    );
}

export function isRemoveAdjustmentRegionPayload(payload: unknown): payload is RemoveAdjustmentRegionPayload {
    if (
        !isRecord(payload) ||
        !hasOnlyAllowedKeys(payload, REMOVE_REGION_ALLOWED_KEYS) ||
        !isNonEmptyString(payload.layerId) ||
        !isNonEmptyString(payload.regionId) ||
        !isAdjustmentRegion(payload.expectedRegion) ||
        payload.expectedRegion.id !== payload.regionId
    ) {
        return false;
    }
    if (
        Object.hasOwn(payload, 'expectedTracks') &&
        payload.expectedTracks !== undefined &&
        !isExpectedTracksArray(payload.expectedTracks)
    ) {
        return false;
    }
    return true;
}

function readOptionalNumber(payload: Record<string, unknown>, key: string, fallback: number): number | null {
    if (!Object.hasOwn(payload, key) || payload[key] === undefined) {
        return fallback;
    }
    const value = payload[key];
    return isFiniteNumber(value) ? value : null;
}

function parseAddRegionExpected(payload: Record<string, unknown>): {
    readonly layerId: string;
    readonly region: AdjustmentRegionSnapshot;
} | null {
    const { layerId, regionId, startBeat, endBeat } = payload;
    if (!isNonEmptyString(layerId) || !isNonEmptyString(regionId)) {
        return null;
    }
    if (!hasValidBeatRange(startBeat, endBeat) || (endBeat as number) <= 0) {
        return null;
    }
    const blend = readOptionalNumber(payload, 'blend', 1);
    const fadeInBeats = readOptionalNumber(payload, 'fadeInBeats', DEFAULT_REGION_FADE_BEATS);
    const fadeOutBeats = readOptionalNumber(payload, 'fadeOutBeats', DEFAULT_REGION_FADE_BEATS);
    if (!hasValidRegionLevels(blend, fadeInBeats, fadeOutBeats)) {
        return null;
    }
    return {
        layerId,
        region: {
            id: regionId,
            startBeat: startBeat as number,
            endBeat: endBeat as number,
            blend: blend as number,
            fadeInBeats: fadeInBeats as number,
            fadeOutBeats: fadeOutBeats as number,
        },
    };
}

function hasValidGuardedAddMetadata(payload: Record<string, unknown>): boolean {
    if (
        Object.hasOwn(payload, 'sourceRegionId') &&
        payload.sourceRegionId !== undefined &&
        !isNonEmptyString(payload.sourceRegionId)
    ) {
        return false;
    }
    if (!isOptionalSectionSnapshot(payload, 'sourceSection') || !isOptionalSectionSnapshot(payload, 'targetSection')) {
        return false;
    }
    return (
        !Object.hasOwn(payload, 'expectedTracks') ||
        payload.expectedTracks === undefined ||
        isExpectedTracksArray(payload.expectedTracks)
    );
}

function expectedTracksMatch(payload: Record<string, unknown>, inverse: RemoveAdjustmentRegionPayload): boolean {
    const actionHasTracks = payload.expectedTracks !== undefined;
    const inverseHasTracks = inverse.expectedTracks !== undefined;
    if (actionHasTracks !== inverseHasTracks) {
        return false;
    }
    return !actionHasTracks || valuesEqual(payload.expectedTracks, inverse.expectedTracks);
}

function isGuardedAddAdjustmentRegionEntry(
    payload: Record<string, unknown>,
    expected: { readonly layerId: string; readonly region: AdjustmentRegionSnapshot },
    inverseAction: HandlerSessionActionEntry['inverseAction']
): boolean {
    if (!hasOnlyAllowedKeys(payload, GUARDED_ADD_ALLOWED_KEYS) || !hasValidGuardedAddMetadata(payload)) {
        return false;
    }
    const seenRegionIds = new Set<string>();
    if (
        !isAdjustmentLayerSnapshot(payload.expectedLayer, seenRegionIds) ||
        payload.expectedLayer.id !== expected.layerId ||
        seenRegionIds.has(expected.region.id)
    ) {
        return false;
    }
    if (inverseAction?.type !== 'removeAdjustmentRegion' || !isRemoveAdjustmentRegionPayload(inverseAction.payload)) {
        return false;
    }
    const inverse = inverseAction.payload;
    const regionMatches =
        inverse.layerId === expected.layerId &&
        inverse.regionId === expected.region.id &&
        valuesEqual(inverse.expectedRegion, expected.region);
    return regionMatches && expectedTracksMatch(payload, inverse);
}

function appendSortedRegion(layer: AdjustmentLayerSnapshot, region: AdjustmentRegionSnapshot): AdjustmentLayerSnapshot {
    return {
        ...layer,
        regions: [...layer.regions, region].sort((alpha, beta) => alpha.startBeat - beta.startBeat),
    };
}

function hasOnlyManualKeysOrUndefinedGuarded(payload: Record<string, unknown>): boolean {
    return Object.keys(payload).every((key) => {
        if ((MANUAL_ADD_ALLOWED_KEYS as readonly string[]).includes(key)) {
            return true;
        }
        return (GUARDED_ADD_ALLOWED_KEYS as readonly string[]).includes(key) && payload[key] === undefined;
    });
}

function isManualAddAdjustmentRegionEntry(
    payload: Record<string, unknown>,
    expected: { readonly layerId: string; readonly region: AdjustmentRegionSnapshot },
    inverseAction: HandlerSessionActionEntry['inverseAction']
): boolean {
    if (
        !hasOnlyManualKeysOrUndefinedGuarded(payload) ||
        inverseAction?.type !== 'restoreAdjustmentLayerMutation' ||
        !isRestoreAdjustmentLayerMutationPayload(inverseAction.payload)
    ) {
        return false;
    }
    const inverse = inverseAction.payload;
    const beforeLayer = inverse.layers.find((layer) => layer.id === expected.layerId);
    if (!beforeLayer) {
        return false;
    }
    const regionIdExists = inverse.layers.some((layer) =>
        layer.regions.some((region) => region.id === expected.region.id)
    );
    if (regionIdExists) {
        return false;
    }
    const expectedAfterLayers = inverse.layers.map((layer) => {
        if (layer.id === expected.layerId) {
            return appendSortedRegion(layer, expected.region);
        }
        return layer;
    });
    if (!matchesJsonFingerprint(expectedAfterLayers, inverse.expectedLayersFingerprint)) {
        return false;
    }
    if (!beforeLayer.enabled || beforeLayer.mix <= 0) {
        return inverse.freezeTransitions.length === 0;
    }
    if (beforeLayer.affectedTrackIds.length > 0) {
        const affected = new Set(beforeLayer.affectedTrackIds);
        return inverse.freezeTransitions.every((transition) => affected.has(transition.trackId));
    }
    return true;
}

export function isAddAdjustmentRegionSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (
        entry.action.type !== 'addAdjustmentRegion' ||
        entry.redoAction !== undefined ||
        !isRecord(entry.action.payload)
    ) {
        return false;
    }
    const expected = parseAddRegionExpected(entry.action.payload);
    if (!expected) {
        return false;
    }
    if (entry.action.payload.expectedLayer !== undefined) {
        return isGuardedAddAdjustmentRegionEntry(entry.action.payload, expected, entry.inverseAction);
    }
    return isManualAddAdjustmentRegionEntry(entry.action.payload, expected, entry.inverseAction);
}
