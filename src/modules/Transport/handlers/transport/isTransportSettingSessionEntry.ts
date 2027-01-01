import { METRONOME_LEVEL_LAW, resolveLevelFields } from '#/utils/audioLevelLaw';
import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { isValidTimeSignature } from './projectTransportSettingThroughPriorBatchActions';

const TOGGLE_KEYS = new Set(['enabled', 'expectedEnabled']);
const VOLUME_FORWARD_KEYS = new Set(['volume', 'volumeDb', 'deltaDb', 'expectedVolume']);
const TIME_SIGNATURE_KEYS = new Set(['numerator', 'denominator', 'expectedNumerator', 'expectedDenominator']);

type BooleanToggleType = 'setMetronomeEnabled' | 'setPunchEnabled';

type TogglePayload = {
    readonly enabled: boolean;
    readonly expectedEnabled?: boolean;
};

type MetronomeVolumeLeg = {
    readonly volume: number;
    readonly expectedVolume: number;
};

type MeterForward = {
    readonly numerator: number;
    readonly denominator: number;
    readonly expectedNumerator?: number;
    readonly expectedDenominator?: number;
};

type MeterLeg = {
    readonly numerator: number;
    readonly denominator: number;
    readonly expectedNumerator: number;
    readonly expectedDenominator: number;
};

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isOptionalNumberValue(value: unknown): value is number | undefined {
    return value === undefined || typeof value === 'number';
}

function isUnitVolume(value: unknown): value is number {
    return isFiniteNumber(value) && value >= 0 && value <= 1;
}

function hasAllowedKeys(value: unknown, allowed: ReadonlySet<string>): value is Record<string, unknown> {
    return isRecord(value) && Object.keys(value).every((key) => allowed.has(key));
}

function isValidTogglePayload(value: unknown): value is TogglePayload {
    if (!hasAllowedKeys(value, TOGGLE_KEYS)) {
        return false;
    }
    if (!Object.hasOwn(value, 'enabled') || typeof value.enabled !== 'boolean') {
        return false;
    }
    return value.expectedEnabled === undefined || typeof value.expectedEnabled === 'boolean';
}

function readToggleLeg(action: AppAction | null | undefined, type: BooleanToggleType): TogglePayload | null {
    if (action === null || action === undefined || action.type !== type || !isValidTogglePayload(action.payload)) {
        return null;
    }
    return { enabled: action.payload.enabled, expectedEnabled: action.payload.expectedEnabled };
}

function matchesToggleGuards(forward: TogglePayload, inverse: TogglePayload, redo: TogglePayload): boolean {
    const { expectedEnabled: inverseExpected } = inverse;
    const { expectedEnabled: redoExpected } = redo;
    if (inverseExpected === undefined || redoExpected === undefined) {
        return false;
    }
    const previous = inverse.enabled;
    if (inverseExpected !== forward.enabled || redo.enabled !== forward.enabled || redoExpected !== previous) {
        return false;
    }
    return forward.expectedEnabled === undefined || forward.expectedEnabled === previous;
}

function isBooleanToggleSessionEntry(entry: HandlerSessionActionEntry, type: BooleanToggleType): boolean {
    const forward = readToggleLeg(entry.action, type);
    if (forward === null) {
        return false;
    }
    if (entry.inverseAction === null) {
        return entry.redoAction === undefined;
    }
    const inverse = readToggleLeg(entry.inverseAction, type);
    const redo = readToggleLeg(entry.redoAction, type);
    if (inverse === null || redo === null) {
        return false;
    }
    return matchesToggleGuards(forward, inverse, redo);
}

export function isSetMetronomeEnabledSessionEntry(entry: HandlerSessionActionEntry): boolean {
    return isBooleanToggleSessionEntry(entry, 'setMetronomeEnabled');
}

export function isSetPunchEnabledSessionEntry(entry: HandlerSessionActionEntry): boolean {
    return isBooleanToggleSessionEntry(entry, 'setPunchEnabled');
}

function isOptionalFiniteField(value: Record<string, unknown>, key: string): boolean {
    const field = value[key];
    return field === undefined || isFiniteNumber(field);
}

function isValidVolumeForwardPayload(value: unknown): value is Record<string, unknown> {
    if (!hasAllowedKeys(value, VOLUME_FORWARD_KEYS)) {
        return false;
    }
    return (
        isOptionalFiniteField(value, 'volume') &&
        isOptionalFiniteField(value, 'volumeDb') &&
        isOptionalFiniteField(value, 'deltaDb') &&
        isOptionalFiniteField(value, 'expectedVolume')
    );
}

function readVolumeLeg(action: AppAction | null | undefined): MetronomeVolumeLeg | null {
    if (action === null || action === undefined || action.type !== 'setMetronomeVolume') {
        return null;
    }
    const payload: unknown = action.payload;
    if (!isRecord(payload) || Object.keys(payload).length !== 2) {
        return null;
    }
    if (!isUnitVolume(payload.volume) || !isUnitVolume(payload.expectedVolume)) {
        return null;
    }
    return { volume: payload.volume, expectedVolume: payload.expectedVolume };
}

function countStatedVolumeFields(payload: Record<string, unknown>): number {
    let count = 0;
    if (payload.volume !== undefined) {
        count += 1;
    }
    if (payload.volumeDb !== undefined) {
        count += 1;
    }
    if (payload.deltaDb !== undefined) {
        count += 1;
    }
    return count;
}

function matchesVolumeLegConsistency(inverse: MetronomeVolumeLeg, redo: MetronomeVolumeLeg): boolean {
    return Object.is(inverse.expectedVolume, redo.volume) && Object.is(inverse.volume, redo.expectedVolume);
}

function resolveLinearExpectedVolume(payload: Record<string, unknown>): number | null {
    if (!isFiniteNumber(payload.volume)) {
        return null;
    }
    // Linear resolution returns the finite input untouched, independent of `current` and the law.
    const resolution = resolveLevelFields({ linear: payload.volume }, 0, METRONOME_LEVEL_LAW);
    if (!resolution.ok) {
        return null;
    }
    const clamped = Math.max(0, Math.min(1, resolution.linear));
    // Match `describe`'s `normalizeZero` so a `-0` forward binds to `+0` legs.
    if (clamped === 0) {
        return 0;
    }
    return clamped;
}

export function isSetMetronomeVolumeSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action } = entry;
    if (action.type !== 'setMetronomeVolume' || !isValidVolumeForwardPayload(action.payload)) {
        return false;
    }
    if (entry.inverseAction === null) {
        // `describe` emits no inverse when transport is absent or the level fields do not resolve.
        return entry.redoAction === undefined;
    }
    const inverse = readVolumeLeg(entry.inverseAction);
    const redo = readVolumeLeg(entry.redoAction);
    if (inverse === null || redo === null || countStatedVolumeFields(action.payload) !== 1) {
        return false;
    }
    if (!matchesVolumeLegConsistency(inverse, redo)) {
        return false;
    }
    if (action.payload.volume === undefined) {
        return true;
    }
    const expectedLinear = resolveLinearExpectedVolume(action.payload);
    if (expectedLinear === null) {
        return false;
    }
    return Object.is(redo.volume, expectedLinear) && Object.is(inverse.expectedVolume, expectedLinear);
}

function readMeterForward(action: AppAction | null | undefined): MeterForward | null {
    if (action === null || action === undefined || action.type !== 'setTimeSignature') {
        return null;
    }
    const payload: unknown = action.payload;
    if (!isRecord(payload) || !hasAllowedKeys(payload, TIME_SIGNATURE_KEYS)) {
        return null;
    }
    const { numerator, denominator, expectedNumerator, expectedDenominator } = payload;
    if (typeof numerator !== 'number' || typeof denominator !== 'number') {
        return null;
    }
    if (!isOptionalNumberValue(expectedNumerator) || !isOptionalNumberValue(expectedDenominator)) {
        return null;
    }
    return { numerator, denominator, expectedNumerator, expectedDenominator };
}

function readMeterLeg(action: AppAction | null | undefined): MeterLeg | null {
    if (action === null || action === undefined || action.type !== 'setTimeSignature') {
        return null;
    }
    const payload: unknown = action.payload;
    if (!isRecord(payload) || Object.keys(payload).length !== TIME_SIGNATURE_KEYS.size) {
        return null;
    }
    const { numerator, denominator, expectedNumerator, expectedDenominator } = payload;
    if (
        typeof numerator !== 'number' ||
        typeof denominator !== 'number' ||
        typeof expectedNumerator !== 'number' ||
        typeof expectedDenominator !== 'number'
    ) {
        return null;
    }
    return { numerator, denominator, expectedNumerator, expectedDenominator };
}

function metersEqual(
    a: { readonly numerator: number; readonly denominator: number },
    b: { readonly numerator: number; readonly denominator: number }
): boolean {
    return a.numerator === b.numerator && a.denominator === b.denominator;
}

function matchesOptionalMeterGuard(forward: MeterForward, previous: MeterLeg): boolean {
    const numOk = forward.expectedNumerator === undefined || forward.expectedNumerator === previous.numerator;
    const denOk = forward.expectedDenominator === undefined || forward.expectedDenominator === previous.denominator;
    return numOk && denOk;
}

function isMeterReversalMatch(forward: MeterForward, inverse: MeterLeg, redo: MeterLeg): boolean {
    if (!isValidTimeSignature(forward.numerator, forward.denominator)) {
        return false;
    }
    if (!isValidTimeSignature(inverse.numerator, inverse.denominator)) {
        return false;
    }
    const written = { numerator: forward.numerator, denominator: forward.denominator };
    const inverseExpected = { numerator: inverse.expectedNumerator, denominator: inverse.expectedDenominator };
    const redoExpected = { numerator: redo.expectedNumerator, denominator: redo.expectedDenominator };
    if (!metersEqual(inverseExpected, written) || !metersEqual(redo, written)) {
        return false;
    }
    return metersEqual(inverse, redoExpected) && matchesOptionalMeterGuard(forward, inverse);
}

export function isSetTimeSignatureSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const forward = readMeterForward(entry.action);
    if (forward === null) {
        return false;
    }
    if (entry.inverseAction === null) {
        return entry.redoAction === undefined;
    }
    const inverse = readMeterLeg(entry.inverseAction);
    const redo = readMeterLeg(entry.redoAction);
    if (inverse === null || redo === null) {
        return false;
    }
    return isMeterReversalMatch(forward, inverse, redo);
}
