import { readPortablePluginId } from '#/utils/readPortablePluginId';
import { isRecord } from '#/utils/structuralEquality';
import { MAX_TRACK_HEIGHT, MIN_TRACK_HEIGHT } from '#/utils/trackHeightLimits';

import { PAN_FIELD_FULL_SCALE, type Track } from '../models/Track';

import { isClipShape } from './isExactClipSnapshot';

const TRACK_KINDS: ReadonlySet<string> = new Set(['audio', 'midi', 'bus', 'master', 'folder', 'vca']);
const INPUT_MONITORING_MODES: ReadonlySet<string> = new Set(['auto', 'on', 'off']);
const AUTOMATION_MODES: ReadonlySet<string> = new Set(['read', 'write', 'touch', 'latch', 'off']);
const MIDI_FX_TYPES: ReadonlySet<string> = new Set(['arp', 'velocity', 'probability']);
const FREEZE_STATUSES: ReadonlySet<string> = new Set(['unfrozen', 'freezing', 'frozen', 'stale', 'error']);

const REQUIRED_TRACK_KEYS = [
    'id',
    'name',
    'kind',
    'muted',
    'soloed',
    'armed',
    'gain',
    'pan',
    'color',
    'clips',
    'devices',
    'sends',
    'midiFx',
    'frozen',
    'freezeState',
    'parentId',
    'collapsed',
    'inputMonitoring',
    'hidden',
    'disabled',
    'height',
    'outputId',
    'automationMode',
    'groupId',
    'soloSafe',
    'notes',
    'inputId',
    'activeAlternativeId',
    'alternatives',
    'vcaGroupId',
    'midiOutputTrackId',
    'followChordTrack',
] as const;

const OPTIONAL_TRACK_KEYS = ['frozenBufferId', 'showVariationLanes'] as const;

const REQUIRED_DEVICE_KEYS = ['id', 'name', 'type', 'bypassed', 'parameterValues'] as const;
const OPTIONAL_DEVICE_KEYS = [
    'externalPluginId',
    'externalInstanceId',
    'externalStateChunk',
    'externalPluginPortableId',
    'deviceState',
] as const;
const DEVICE_STATE_KEYS = ['version', 'data'] as const;
const SEND_KEYS = ['busId', 'level', 'preFader'] as const;
const MIDI_FX_KEYS = ['id', 'name', 'type', 'bypassed', 'parameterValues'] as const;
const ALTERNATIVE_KEYS = ['id', 'name', 'clips'] as const;

const REQUIRED_FREEZE_KEYS = ['status'] as const;
const OPTIONAL_FREEZE_KEYS = [
    'freezeId',
    'frozenBufferId',
    'frozenAudioHash',
    'sourceContentHash',
    'deviceChainHash',
    'renderSettings',
    'compensationSeconds',
    'renderProgress',
    'errorMessage',
    'renderedAt',
] as const;

const REQUIRED_RENDER_SETTINGS_KEYS = ['sampleRate', 'bitDepth', 'channelCount', 'tailLengthSeconds'] as const;
const OPTIONAL_RENDER_SETTINGS_KEYS = ['bakeVersion', 'printedLatencySeconds'] as const;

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

function isNullableNonEmptyString(value: unknown): value is string | null {
    return value === null || isNonEmptyString(value);
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isOptionalField(value: Record<string, unknown>, key: string, accepts: (field: unknown) => boolean): boolean {
    return !Object.hasOwn(value, key) || value[key] === undefined || accepts(value[key]);
}

function isParameterValueRecord(value: unknown): boolean {
    return isPlainRecord(value) && Object.values(value).every(isFiniteNumber);
}

function isDeviceStateValue(value: unknown, seen: Set<object>): boolean {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') {
        return true;
    }
    if (isFiniteNumber(value)) {
        return true;
    }
    if (isDenseArray(value)) {
        if (seen.has(value)) {
            return false;
        }
        seen.add(value);
        const valid = value.every((item) => isDeviceStateValue(item, seen));
        seen.delete(value);
        return valid;
    }
    if (isPlainRecord(value)) {
        if (seen.has(value)) {
            return false;
        }
        seen.add(value);
        const valid = Object.values(value).every((item) => isDeviceStateValue(item, seen));
        seen.delete(value);
        return valid;
    }
    return false;
}

function isDeviceStateChunk(value: unknown): boolean {
    if (!isPlainRecord(value) || !hasAllowedKeys(value, DEVICE_STATE_KEYS)) {
        return false;
    }
    if (!isFiniteNumber(value.version) || !isPlainRecord(value.data)) {
        return false;
    }
    return isDeviceStateValue(value.data, new Set());
}

function isTrackClipsArray(value: unknown, trackId: string): boolean {
    if (!isDenseArray(value)) {
        return false;
    }
    const clipIds = new Set<string>();
    for (const clip of value) {
        if (!isClipShape(clip) || !isNonEmptyString(clip.id) || clip.trackId !== trackId || clipIds.has(clip.id)) {
            return false;
        }
        clipIds.add(clip.id);
    }
    return true;
}

function isValidDevice(value: unknown): value is { id: string } {
    return (
        isPlainRecord(value) &&
        hasAllowedKeys(value, REQUIRED_DEVICE_KEYS, OPTIONAL_DEVICE_KEYS) &&
        isNonEmptyString(value.id) &&
        typeof value.name === 'string' &&
        isNonEmptyString(value.type) &&
        typeof value.bypassed === 'boolean' &&
        isParameterValueRecord(value.parameterValues) &&
        isOptionalField(value, 'externalPluginId', isNonEmptyString) &&
        isOptionalField(value, 'externalInstanceId', isNonEmptyString) &&
        isOptionalField(value, 'externalStateChunk', (field) => typeof field === 'string') &&
        isOptionalField(value, 'externalPluginPortableId', (field) => readPortablePluginId(field) !== undefined) &&
        isOptionalField(value, 'deviceState', isDeviceStateChunk)
    );
}

function isDevicesArray(value: unknown): boolean {
    if (!isDenseArray(value)) {
        return false;
    }
    const ids = new Set<string>();
    for (const device of value) {
        if (!isValidDevice(device) || ids.has(device.id)) {
            return false;
        }
        ids.add(device.id);
    }
    return true;
}

function isSendsArray(value: unknown): boolean {
    if (!isDenseArray(value)) {
        return false;
    }
    const busIds = new Set<string>();
    for (const send of value) {
        if (
            !isPlainRecord(send) ||
            !hasAllowedKeys(send, SEND_KEYS) ||
            !isNonEmptyString(send.busId) ||
            !isFiniteNumber(send.level) ||
            send.level < 0 ||
            typeof send.preFader !== 'boolean' ||
            busIds.has(send.busId)
        ) {
            return false;
        }
        busIds.add(send.busId);
    }
    return true;
}

function isMidiFxArray(value: unknown): boolean {
    if (!isDenseArray(value)) {
        return false;
    }
    const ids = new Set<string>();
    for (const fx of value) {
        if (
            !isPlainRecord(fx) ||
            !hasAllowedKeys(fx, MIDI_FX_KEYS) ||
            !isNonEmptyString(fx.id) ||
            typeof fx.name !== 'string' ||
            typeof fx.type !== 'string' ||
            !MIDI_FX_TYPES.has(fx.type) ||
            typeof fx.bypassed !== 'boolean' ||
            !isParameterValueRecord(fx.parameterValues) ||
            ids.has(fx.id)
        ) {
            return false;
        }
        ids.add(fx.id);
    }
    return true;
}

function isRenderSettings(value: unknown): boolean {
    return (
        isPlainRecord(value) &&
        hasAllowedKeys(value, REQUIRED_RENDER_SETTINGS_KEYS, OPTIONAL_RENDER_SETTINGS_KEYS) &&
        isFiniteNumber(value.sampleRate) &&
        value.sampleRate > 0 &&
        isFiniteNumber(value.bitDepth) &&
        value.bitDepth > 0 &&
        isFiniteNumber(value.channelCount) &&
        value.channelCount > 0 &&
        isFiniteNumber(value.tailLengthSeconds) &&
        value.tailLengthSeconds >= 0 &&
        isOptionalField(value, 'bakeVersion', isFiniteNumber) &&
        isOptionalField(value, 'printedLatencySeconds', isNonNegativeFinite)
    );
}

const FREEZE_ID_FIELDS = [
    'freezeId',
    'frozenBufferId',
    'frozenAudioHash',
    'sourceContentHash',
    'deviceChainHash',
] as const;

function isStringField(field: unknown): boolean {
    return typeof field === 'string';
}

function isNonNegativeFinite(field: unknown): boolean {
    return isFiniteNumber(field) && field >= 0;
}

function isUnitInterval(field: unknown): boolean {
    return isFiniteNumber(field) && field >= 0 && field <= 1;
}

function isFreezeState(value: unknown): boolean {
    if (!isPlainRecord(value) || !hasAllowedKeys(value, REQUIRED_FREEZE_KEYS, OPTIONAL_FREEZE_KEYS)) {
        return false;
    }
    return (
        typeof value.status === 'string' &&
        FREEZE_STATUSES.has(value.status) &&
        FREEZE_ID_FIELDS.every((key) => isOptionalField(value, key, isNonEmptyString)) &&
        isOptionalField(value, 'errorMessage', isStringField) &&
        isOptionalField(value, 'renderSettings', isRenderSettings) &&
        isOptionalField(value, 'compensationSeconds', isNonNegativeFinite) &&
        isOptionalField(value, 'renderProgress', isUnitInterval) &&
        isOptionalField(value, 'renderedAt', isFiniteNumber)
    );
}

function isAlternativesArray(value: unknown, trackId: string, activeAlternativeId: string): boolean {
    if (!isDenseArray(value) || value.length === 0) {
        return false;
    }
    const altIds = new Set<string>();
    for (const alt of value) {
        if (
            !isPlainRecord(alt) ||
            !hasAllowedKeys(alt, ALTERNATIVE_KEYS) ||
            !isNonEmptyString(alt.id) ||
            typeof alt.name !== 'string' ||
            altIds.has(alt.id) ||
            !isTrackClipsArray(alt.clips, trackId)
        ) {
            return false;
        }
        altIds.add(alt.id);
    }
    return altIds.has(activeAlternativeId);
}

function hasValidTrackBooleans(value: Record<string, unknown>): boolean {
    return (
        typeof value.muted === 'boolean' &&
        typeof value.soloed === 'boolean' &&
        typeof value.armed === 'boolean' &&
        typeof value.frozen === 'boolean' &&
        typeof value.collapsed === 'boolean' &&
        typeof value.hidden === 'boolean' &&
        typeof value.disabled === 'boolean' &&
        typeof value.soloSafe === 'boolean' &&
        typeof value.followChordTrack === 'boolean'
    );
}

function hasValidTrackEnums(value: Record<string, unknown>): boolean {
    return (
        typeof value.name === 'string' &&
        typeof value.kind === 'string' &&
        TRACK_KINDS.has(value.kind) &&
        typeof value.inputMonitoring === 'string' &&
        INPUT_MONITORING_MODES.has(value.inputMonitoring) &&
        typeof value.automationMode === 'string' &&
        AUTOMATION_MODES.has(value.automationMode)
    );
}

function hasValidTrackRangesAndEnums(value: Record<string, unknown>): boolean {
    return (
        hasValidTrackEnums(value) &&
        isFiniteNumber(value.gain) &&
        value.gain >= 0 &&
        isFiniteNumber(value.pan) &&
        value.pan >= -PAN_FIELD_FULL_SCALE &&
        value.pan <= PAN_FIELD_FULL_SCALE &&
        isFiniteNumber(value.height) &&
        value.height >= MIN_TRACK_HEIGHT &&
        value.height <= MAX_TRACK_HEIGHT
    );
}

function hasValidTrackNullableRefs(value: Record<string, unknown>, trackId: string): boolean {
    return (
        isNullableNonEmptyString(value.parentId) &&
        value.parentId !== trackId &&
        isNullableNonEmptyString(value.groupId) &&
        isNullableNonEmptyString(value.inputId) &&
        isNullableNonEmptyString(value.vcaGroupId) &&
        isNullableNonEmptyString(value.midiOutputTrackId)
    );
}

function hasValidTrackStringsAndRefs(value: Record<string, unknown>, trackId: string): boolean {
    const validOutputId = value.kind === 'vca' ? value.outputId === '' : isNonEmptyString(value.outputId);
    return (
        typeof value.color === 'string' &&
        typeof value.notes === 'string' &&
        validOutputId &&
        isNonEmptyString(value.activeAlternativeId) &&
        hasValidTrackNullableRefs(value, trackId) &&
        isOptionalField(value, 'frozenBufferId', isNonEmptyString) &&
        isOptionalField(value, 'showVariationLanes', (field) => typeof field === 'boolean')
    );
}

function hasValidTrackScalars(value: Record<string, unknown>, trackId: string): boolean {
    return (
        hasValidTrackBooleans(value) &&
        hasValidTrackRangesAndEnums(value) &&
        hasValidTrackStringsAndRefs(value, trackId)
    );
}

function readValidTrackIdentity(value: unknown, expectedTrackId?: string): string | null {
    if (!isPlainRecord(value) || !hasAllowedKeys(value, REQUIRED_TRACK_KEYS, OPTIONAL_TRACK_KEYS)) {
        return null;
    }
    if (!isNonEmptyString(value.id) || (expectedTrackId !== undefined && value.id !== expectedTrackId)) {
        return null;
    }
    return value.id;
}

function hasNoVcaAudioFields(value: Record<string, unknown>): boolean {
    const freezeState = value.freezeState;
    return (
        value.armed === false &&
        value.pan === 0 &&
        value.frozen === false &&
        value.frozenBufferId === undefined &&
        isPlainRecord(freezeState) &&
        freezeState.status === 'unfrozen' &&
        value.inputId === null &&
        value.outputId === '' &&
        value.vcaGroupId === null &&
        value.midiOutputTrackId === null &&
        value.soloSafe === false &&
        value.followChordTrack === false
    );
}

function hasNoVcaAudioCollections(value: Record<string, unknown>): boolean {
    const alternatives = value.alternatives;
    return (
        Array.isArray(value.clips) &&
        value.clips.length === 0 &&
        Array.isArray(value.devices) &&
        value.devices.length === 0 &&
        Array.isArray(value.sends) &&
        value.sends.length === 0 &&
        Array.isArray(value.midiFx) &&
        value.midiFx.length === 0 &&
        Array.isArray(alternatives) &&
        alternatives.every((alt) => isPlainRecord(alt) && Array.isArray(alt.clips) && alt.clips.length === 0)
    );
}

function hasNoAudioPathForVca(value: Record<string, unknown>): boolean {
    if (value.kind !== 'vca') {
        return true;
    }
    return hasNoVcaAudioFields(value) && hasNoVcaAudioCollections(value);
}

/**
 * Validates that a value matches the exact `Track` store shape with no extra keys,
 * valid scalar bounds, unique member identities, and clip/alternative ownership.
 */
export function isExactTrackSnapshot(value: unknown, expectedTrackId?: string): value is Track {
    const trackId = readValidTrackIdentity(value, expectedTrackId);
    if (trackId === null || !isPlainRecord(value)) {
        return false;
    }
    if (!hasValidTrackScalars(value, trackId) || !isNonEmptyString(value.activeAlternativeId)) {
        return false;
    }
    return (
        isTrackClipsArray(value.clips, trackId) &&
        isDevicesArray(value.devices) &&
        isSendsArray(value.sends) &&
        isMidiFxArray(value.midiFx) &&
        isFreezeState(value.freezeState) &&
        isAlternativesArray(value.alternatives, trackId, value.activeAlternativeId) &&
        hasNoAudioPathForVca(value)
    );
}
