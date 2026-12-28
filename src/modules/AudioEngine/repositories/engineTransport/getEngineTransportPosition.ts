import { isDesktopRuntime, desktopInvoke } from '#/utils/desktopBridge';

import { type NativeGrinderModelReceipt } from '../../models/AudioGraphBackend';
import {
    stoppedEngineTransportPosition,
    type ClapAuxReturnReadiness,
    type EngineTransportPosition,
    type NativeFermenterReading,
    type NativeTunerReading,
    type EngineCaptureClock,
    type EngineCaptureClockQuery,
} from '../../models/EngineTransportPosition';
import { readNativeEngineIncarnation } from '../nativeEngineIncarnation';

function readNumber(payload: Record<string, unknown>, key: keyof EngineTransportPosition): number {
    const value = payload[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * A linear peak as itself, and `null` for anything else.
 *
 * `+Infinity` is a peak: an output that blew up is a measurement, and reading
 * it as silence would hide the very fault a meter exists to show. JSON cannot
 * carry an infinite number (the native bridge would write `null`), so the
 * native payload sends the exact string `"Infinity"` for one; a raw `Infinity`
 * number from an in-process caller is read the same way. NaN, a negative,
 * `-Infinity`, any other string and a non-number are not peaks.
 */
function peakLevel(value: unknown): number | null {
    if (value === 'Infinity') {
        return Number.POSITIVE_INFINITY;
    }
    return typeof value === 'number' && value >= 0 ? value : null;
}

/**
 * Keep only the strip peaks that are non-negative numbers — an infinite one
 * from a blown-up strip included — on their own keys. A payload from an
 * untrusted bridge call gets no benefit of the doubt, and a malformed or
 * missing entry is dropped rather than coerced.
 */
function readStripPeaks(payload: Record<string, unknown>): Readonly<Record<string, number>> {
    const raw = payload.stripPeaks;
    if (typeof raw !== 'object' || raw === null) {
        return {};
    }

    const peaks: Record<string, number> = {};
    for (const [trackId, value] of Object.entries(raw as Record<string, unknown>)) {
        const peak = peakLevel(value);
        if (peak !== null) {
            peaks[trackId] = peak;
        }
    }
    return peaks;
}

/**
 * Keep only the tuner readings that carry a whole, well-formed detection,
 * on their own keys.
 *
 * The same law [readStripPeaks] applies, for the same reason: nothing from a
 * bridge call is trusted, and an entry missing a field or carrying a
 * non-finite one is dropped whole rather than filled in. A partly coerced
 * reading would put a number in front of the musician that no analyser
 * computed — worse than showing no reading at all, because the needle cannot
 * say which of its fields it made up.
 *
 * `active` is read as a boolean rather than truthiness so a malformed entry
 * cannot present itself as a live detection.
 */
function readTunerTelemetry(payload: Record<string, unknown>): Readonly<Record<string, NativeTunerReading>> {
    const raw = payload.tunerTelemetry;
    if (typeof raw !== 'object' || raw === null) {
        return {};
    }

    const readings: Record<string, NativeTunerReading> = {};
    for (const [deviceId, value] of Object.entries(raw as Record<string, unknown>)) {
        const reading = asTunerReading(value);
        if (reading !== null) {
            readings[deviceId] = reading;
        }
    }
    return readings;
}

/** The fixed length of the Fermenter's left-channel telemetry window. */
const FERMENTER_TELEMETRY_SCOPE_SAMPLES = 128;

/**
 * Keep only the Fermenter readings that carry a whole, well-formed meter,
 * on their own keys.
 *
 * The same law [readStripPeaks] and [readTunerTelemetry] apply: nothing from a
 * bridge call is trusted, and an entry whose voice count is not a non-negative
 * safe integer, whose peaks are not peaks, or whose scope is not exactly 128
 * finite samples is dropped whole rather than filled in. A partly coerced
 * reading would put a number in front of the musician that no meter computed.
 */
function readFermenterTelemetry(payload: Record<string, unknown>): Readonly<Record<string, NativeFermenterReading>> {
    const raw = payload.fermenterTelemetry;
    if (typeof raw !== 'object' || raw === null) {
        return {};
    }

    const readings: Record<string, NativeFermenterReading> = {};
    for (const [deviceId, value] of Object.entries(raw as Record<string, unknown>)) {
        const reading = asFermenterReading(value);
        if (reading !== null) {
            readings[deviceId] = reading;
        }
    }
    return readings;
}

/** One payload entry as a Fermenter reading, or `null` when any part is unusable. */
function asFermenterReading(value: unknown): NativeFermenterReading | null {
    if (typeof value !== 'object' || value === null) {
        return null;
    }

    const entry = value as Record<string, unknown>;
    const activeVoices = entry.activeVoices;
    if (typeof activeVoices !== 'number' || !Number.isSafeInteger(activeVoices) || activeVoices < 0) {
        return null;
    }
    const peakL = peakLevel(entry.peakL);
    const peakR = peakLevel(entry.peakR);
    if (peakL === null || peakR === null) {
        return null;
    }

    const scope = finiteNumberArray(entry.scope, FERMENTER_TELEMETRY_SCOPE_SAMPLES);
    if (scope === null) {
        return null;
    }
    return { activeVoices, peakL, peakR, scope };
}

/** A finite number as itself, and `null` for anything else. */
function finiteNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** A fixed-length array of finite numbers as it stands, or `null` for anything else. */
function finiteNumberArray(value: unknown, length: number): number[] | null {
    if (!Array.isArray(value) || value.length !== length) {
        return null;
    }
    const numbers: number[] = [];
    for (const sample of value) {
        const number = finiteNumber(sample);
        if (number === null) {
            return null;
        }
        numbers.push(number);
    }
    return numbers;
}

function record(value: unknown): Record<string, unknown> | null {
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function positiveEpoch(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function readCaptureClock(value: unknown): EngineCaptureClock | null {
    const clock = record(value);
    if (!clock || !positiveEpoch(clock.epoch) || !positiveEpoch(clock.streamEpoch)) {
        return null;
    }
    const sampleRate = finiteNumber(clock.sampleRate);
    const presentationSeconds = finiteNumber(clock.presentationSeconds);
    const uncertaintySeconds = clock.uncertaintySeconds === null ? null : finiteNumber(clock.uncertaintySeconds);
    if (
        sampleRate === null ||
        sampleRate <= 0 ||
        presentationSeconds === null ||
        presentationSeconds < 0 ||
        (clock.quality !== 'estimated' && clock.quality !== 'degraded') ||
        (clock.uncertaintySeconds !== null && (uncertaintySeconds === null || uncertaintySeconds < 0))
    ) {
        return null;
    }
    return {
        epoch: clock.epoch,
        streamEpoch: clock.streamEpoch,
        sampleRate,
        presentationSeconds,
        quality: clock.quality,
        uncertaintySeconds,
    };
}

function readCaptureClockQuery(value: unknown): EngineCaptureClockQuery | null {
    const query = record(value);
    if (!query || !positiveEpoch(query.epoch)) {
        return null;
    }
    const enteredSeconds = finiteNumber(query.enteredSeconds);
    const leavingSeconds = finiteNumber(query.leavingSeconds);
    if (enteredSeconds === null || enteredSeconds < 0 || leavingSeconds === null || leavingSeconds < enteredSeconds) {
        return null;
    }
    return { epoch: query.epoch, enteredSeconds, leavingSeconds };
}

/** One payload entry as a reading, or `null` when any part of it is unusable. */
function asTunerReading(value: unknown): NativeTunerReading | null {
    if (typeof value !== 'object' || value === null) {
        return null;
    }

    const entry = value as Record<string, unknown>;
    const frequency = finiteNumber(entry.frequency);
    const cents = finiteNumber(entry.cents);
    const confidence = finiteNumber(entry.confidence);
    const noteIndex = finiteNumber(entry.noteIndex);
    const octave = finiteNumber(entry.octave);
    const midiNote = finiteNumber(entry.midiNote);
    if (
        typeof entry.active !== 'boolean' ||
        frequency === null ||
        cents === null ||
        confidence === null ||
        noteIndex === null ||
        octave === null ||
        midiNote === null
    ) {
        return null;
    }

    return { active: entry.active, frequency, cents, confidence, noteIndex, octave, midiNote };
}

// Normalization can turn malformed facts into stopped defaults. Authenticate
// the optional readiness witness against the raw wire values first.
function readPositionIncarnation(payload: Record<string, unknown>): string | null | undefined {
    const batchesApplied = payload.batchesApplied;
    if (
        typeof payload.running !== 'boolean' ||
        typeof payload.playing !== 'boolean' ||
        typeof batchesApplied !== 'number' ||
        !Number.isSafeInteger(batchesApplied) ||
        batchesApplied < 0
    ) {
        return undefined;
    }
    if (payload.engineIncarnation === null) {
        return !payload.running && !payload.playing && batchesApplied === 0 ? null : undefined;
    }
    return readNativeEngineIncarnation(payload.engineIncarnation);
}

function nativeIdentity(value: unknown): value is string {
    return (
        typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) <= 18_446_744_073_709_551_615n
    );
}
function readGrinderReceipts(value: unknown): readonly NativeGrinderModelReceipt[] | undefined {
    if (!Array.isArray(value) || value.length > 64) {
        return undefined;
    }
    const receipts: NativeGrinderModelReceipt[] = [];
    for (const raw of value) {
        if (typeof raw !== 'object' || raw === null) {
            return undefined;
        }
        const row = raw as Record<string, unknown>;
        if (
            typeof row.trackId !== 'string' ||
            typeof row.deviceId !== 'string' ||
            typeof row.requestId !== 'string' ||
            !row.requestId ||
            row.requestId.length > 128 ||
            !nativeIdentity(row.engineId) ||
            !nativeIdentity(row.targetGeneration) ||
            typeof row.contentHash !== 'string' ||
            !/^[0-9a-f]{64}$/.test(row.contentHash)
        ) {
            return undefined;
        }
        if (receipts.some((old) => old.deviceId === row.deviceId)) {
            return undefined;
        }
        receipts.push({
            trackId: row.trackId,
            deviceId: row.deviceId,
            requestId: row.requestId,
            engineId: row.engineId,
            targetGeneration: row.targetGeneration,
            contentHash: row.contentHash,
        });
    }
    return receipts;
}

function readGraphObservation(payload: Record<string, unknown>, position: EngineTransportPosition): void {
    const incarnation = readPositionIncarnation(payload);
    if (incarnation !== undefined) {
        position.engineIncarnation = incarnation;
    }
    const readiness = payload.clapAuxReturnReadiness;
    if (typeof readiness === 'object' && readiness !== null && !Array.isArray(readiness)) {
        const entries = Object.entries(readiness);
        const valid = entries.filter(
            (entry): entry is [string, ClapAuxReturnReadiness] =>
                entry[1] === 'ready' || entry[1] === 'needs-latency-alignment' || entry[1] === 'activation-invalidated'
        );
        if (valid.length === entries.length && entries.length <= 2) {
            position.clapAuxReturnReadinessComplete = true;
        }
        if (valid.length > 0) {
            position.clapAuxReturnReadiness = Object.fromEntries(valid);
        }
    }
    if (typeof payload.inputMonitorReady === 'boolean') {
        position.inputMonitorReady = payload.inputMonitorReady;
    }
    if (nativeIdentity(payload.engineId)) {
        position.engineId = payload.engineId;
    }
    const models = readGrinderReceipts(payload.grinderModels);
    if (models) {
        position.grinderModels = models;
    }
}

function toEngineTransportPosition(response: unknown): EngineTransportPosition {
    if (typeof response !== 'object' || response === null) {
        return stoppedEngineTransportPosition;
    }

    const payload = response as Record<string, unknown>;
    const positionSeconds = finiteNumber(payload.positionSeconds);
    const captureClockQuery = readCaptureClockQuery(payload.captureClockQuery);
    const captureClock = readCaptureClock(payload.captureClock);
    const counterFields = ['playheadFrame', 'loopWraps', 'batchesApplied'] as const;
    const pairedCountersAvailable = counterFields.every((field) => {
        const value = payload[field];
        return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
    });
    const position: EngineTransportPosition = {
        captureClock:
            positionSeconds !== null && pairedCountersAvailable && captureClock?.epoch === captureClockQuery?.epoch
                ? captureClock
                : null,
        captureClockQuery,
        running: payload.running === true,
        playing: payload.playing === true,
        positionSeconds: positionSeconds ?? 0,
        playheadFrame: readNumber(payload, 'playheadFrame'),
        loopWraps: readNumber(payload, 'loopWraps'),
        batchesApplied: readNumber(payload, 'batchesApplied'),
        tempo: readNumber(payload, 'tempo'),
        timeSigNum: readNumber(payload, 'timeSigNum'),
        timeSigDenom: readNumber(payload, 'timeSigDenom'),
        masterPeak: peakLevel(payload.masterPeak) ?? 0,
        stripPeaks: readStripPeaks(payload),
        tunerTelemetry: readTunerTelemetry(payload),
        fermenterTelemetry: readFermenterTelemetry(payload),
    };
    readGraphObservation(payload, position);
    return position;
}

/**
 * Read where the native engine's transport stands.
 *
 * A poll, not a subscription: the engine publishes its position once per audio
 * callback into a slot that keeps only the newest value, so reading it costs
 * one bridge round trip and never wakes the renderer. The caller therefore owns
 * the rate — UI rate, never audio-block rate.
 *
 * The browser build has no native engine and reports the stopped shape rather
 * than failing, so a caller polls with the same call on both platforms.
 */
export async function getEngineTransportPosition(): Promise<EngineTransportPosition> {
    if (!isDesktopRuntime()) {
        return stoppedEngineTransportPosition;
    }

    return toEngineTransportPosition(await desktopInvoke('engine_transport_position'));
}
