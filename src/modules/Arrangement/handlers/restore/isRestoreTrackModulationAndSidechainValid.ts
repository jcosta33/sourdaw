import { isRecord } from '#/utils/structuralEquality';

const LFO_WAVEFORMS: ReadonlySet<string> = new Set(['sine', 'square', 'saw', 'triangle', 'random']);
const TRIGGER_MODES: ReadonlySet<string> = new Set(['midi', 'audio', 'sync']);

const SIDECHAIN_ROUTE_KEYS = [
    'id',
    'sourceTrackId',
    'targetTrackId',
    'targetDeviceId',
    'targetParameterId',
    'gain',
] as const;
const MODULATOR_KEYS = ['id', 'name', 'trackId', 'kind', 'config', 'mappings', 'enabled'] as const;
const LFO_CONFIG_KEYS = ['kind', 'waveform', 'rate', 'sync', 'phase', 'depth'] as const;
const ENVELOPE_CONFIG_KEYS = ['kind', 'attack', 'decay', 'sustain', 'release', 'triggerMode'] as const;
const STEP_CONFIG_KEYS = ['kind', 'steps', 'rate', 'smooth'] as const;
const MODULATION_MAPPING_KEYS = ['targetTrackId', 'targetDeviceId', 'targetParamId', 'amount'] as const;
const INCOMING_MAPPING_REQUIRED_KEYS = ['modulatorId', 'mapping'] as const;
const INCOMING_MAPPING_OPTIONAL_KEYS = ['targetOrder'] as const;
const MODULATION_TARGET_KEYS = ['targetTrackId', 'targetDeviceId', 'targetParamId'] as const;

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

function hasValidSidechainTargets(route: Record<string, unknown>, trackId: string): boolean {
    if (
        !isNonEmptyString(route.sourceTrackId) ||
        !isNonEmptyString(route.targetTrackId) ||
        !isNonEmptyString(route.targetDeviceId) ||
        !isNonEmptyString(route.targetParameterId)
    ) {
        return false;
    }
    return route.sourceTrackId === trackId || route.targetTrackId === trackId;
}

function isValidSidechainRoute(route: unknown, trackId: string): { id: string; pairKey: string } | null {
    if (!isPlainRecord(route) || !hasAllowedKeys(route, SIDECHAIN_ROUTE_KEYS, ['tap'])) {
        return null;
    }
    if (route.tap !== undefined && route.tap !== 'pre-fader' && route.tap !== 'post-fader') {
        return null;
    }
    if (!isNonEmptyString(route.id) || !isFiniteNumber(route.gain) || route.gain < 0) {
        return null;
    }
    if (!hasValidSidechainTargets(route, trackId)) {
        return null;
    }
    return { id: route.id, pairKey: JSON.stringify([route.sourceTrackId, route.targetDeviceId]) };
}

export function isValidSidechainRoutes(value: unknown, trackId: string): string[] | null {
    if (!isDenseArray(value)) {
        return null;
    }
    const routeIds = new Set<string>();
    const sourceDevicePairs = new Set<string>();
    for (const route of value) {
        const parsed = isValidSidechainRoute(route, trackId);
        if (!parsed || routeIds.has(parsed.id) || sourceDevicePairs.has(parsed.pairKey)) {
            return null;
        }
        routeIds.add(parsed.id);
        sourceDevicePairs.add(parsed.pairKey);
    }
    return [...routeIds];
}

function isValidLfoConfig(config: Record<string, unknown>): boolean {
    return (
        hasAllowedKeys(config, LFO_CONFIG_KEYS) &&
        config.kind === 'lfo' &&
        typeof config.waveform === 'string' &&
        LFO_WAVEFORMS.has(config.waveform) &&
        isFiniteNumber(config.rate) &&
        typeof config.sync === 'boolean' &&
        isFiniteNumber(config.phase) &&
        isFiniteNumber(config.depth)
    );
}

function isValidEnvelopeConfig(config: Record<string, unknown>): boolean {
    return (
        hasAllowedKeys(config, ENVELOPE_CONFIG_KEYS) &&
        config.kind === 'envelope' &&
        isFiniteNumber(config.attack) &&
        isFiniteNumber(config.decay) &&
        isFiniteNumber(config.sustain) &&
        isFiniteNumber(config.release) &&
        typeof config.triggerMode === 'string' &&
        TRIGGER_MODES.has(config.triggerMode)
    );
}

function isValidStepConfig(config: Record<string, unknown>): boolean {
    return (
        hasAllowedKeys(config, STEP_CONFIG_KEYS) &&
        config.kind === 'step' &&
        isDenseArray(config.steps) &&
        config.steps.every(isFiniteNumber) &&
        isFiniteNumber(config.rate) &&
        isFiniteNumber(config.smooth)
    );
}

function isValidModulatorConfig(config: unknown, kind: unknown): boolean {
    if (!isPlainRecord(config)) {
        return false;
    }
    if (kind === 'lfo') {
        return isValidLfoConfig(config);
    }
    if (kind === 'envelope') {
        return isValidEnvelopeConfig(config);
    }
    if (kind === 'step') {
        return isValidStepConfig(config);
    }
    return false;
}

function readTargetKey(value: Record<string, unknown>): string | null {
    if (
        !isNonEmptyString(value.targetTrackId) ||
        !isNonEmptyString(value.targetDeviceId) ||
        !isNonEmptyString(value.targetParamId)
    ) {
        return null;
    }
    return JSON.stringify([value.targetTrackId, value.targetDeviceId, value.targetParamId]);
}

function isValidModulationMapping(value: unknown): string | null {
    if (!isPlainRecord(value) || !hasAllowedKeys(value, MODULATION_MAPPING_KEYS) || !isFiniteNumber(value.amount)) {
        return null;
    }
    return readTargetKey(value);
}

function readValidOwnedModulatorId(modulator: unknown, trackId: string): string | null {
    if (
        !isPlainRecord(modulator) ||
        !hasAllowedKeys(modulator, MODULATOR_KEYS) ||
        !isNonEmptyString(modulator.id) ||
        typeof modulator.name !== 'string' ||
        modulator.trackId !== trackId ||
        typeof modulator.enabled !== 'boolean' ||
        !isValidModulatorConfig(modulator.config, modulator.kind) ||
        !isDenseArray(modulator.mappings)
    ) {
        return null;
    }
    const targets = new Set<string>();
    for (const mapping of modulator.mappings) {
        const targetKey = isValidModulationMapping(mapping);
        if (targetKey === null || targets.has(targetKey)) {
            return null;
        }
        targets.add(targetKey);
    }
    return modulator.id;
}

export function isValidOwnedModulators(value: unknown, trackId: string): Set<string> | null {
    if (!isDenseArray(value)) {
        return null;
    }
    const modulatorIds = new Set<string>();
    for (const modulator of value) {
        const modulatorId = readValidOwnedModulatorId(modulator, trackId);
        if (modulatorId === null || modulatorIds.has(modulatorId)) {
            return null;
        }
        modulatorIds.add(modulatorId);
    }
    return modulatorIds;
}

function isValidTargetOrder(value: unknown): boolean {
    if (!isDenseArray(value)) {
        return false;
    }
    const targets = new Set<string>();
    for (const entry of value) {
        if (!isPlainRecord(entry) || !hasAllowedKeys(entry, MODULATION_TARGET_KEYS)) {
            return false;
        }
        const targetKey = readTargetKey(entry);
        if (targetKey === null || targets.has(targetKey)) {
            return false;
        }
        targets.add(targetKey);
    }
    return true;
}

function readValidIncomingMappingKey(
    entry: unknown,
    trackId: string,
    ownedModulatorIds: ReadonlySet<string>
): string | null {
    if (
        !isPlainRecord(entry) ||
        !hasAllowedKeys(entry, INCOMING_MAPPING_REQUIRED_KEYS, INCOMING_MAPPING_OPTIONAL_KEYS) ||
        !isNonEmptyString(entry.modulatorId) ||
        ownedModulatorIds.has(entry.modulatorId)
    ) {
        return null;
    }
    const targetKey = isValidModulationMapping(entry.mapping);
    if (targetKey === null || !isPlainRecord(entry.mapping) || entry.mapping.targetTrackId !== trackId) {
        return null;
    }
    const hasTargetOrder = Object.hasOwn(entry, 'targetOrder') && entry.targetOrder !== undefined;
    if (hasTargetOrder && !isValidTargetOrder(entry.targetOrder)) {
        return null;
    }
    return JSON.stringify([entry.modulatorId, targetKey]);
}

export function isValidIncomingMappings(
    value: unknown,
    trackId: string,
    ownedModulatorIds: ReadonlySet<string>
): boolean {
    if (!isDenseArray(value)) {
        return false;
    }
    const seen = new Set<string>();
    for (const entry of value) {
        const key = readValidIncomingMappingKey(entry, trackId, ownedModulatorIds);
        if (key === null || seen.has(key)) {
            return false;
        }
        seen.add(key);
    }
    return true;
}
