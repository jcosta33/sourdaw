import { alignSignals, DEFAULT_ALIGN_MAX_MS } from '../alignSignals';

export const REAL_LOOPBACK_MAX_OFFSET_MS = 1.0;
export const REAL_LOOPBACK_MAX_DRIFT_MS = 1.0;
export const MIN_REAL_LOOPBACK_CORRELATION = 0.7;

export type LoopbackPassMeasurement = {
    label: string;
    sampleRate: number;
    reportedLatencySamples: number;
    reportedLatencyMs: number;
    measuredLagSamples: number;
    measuredLagMs: number;
    offsetSamples: number;
    offsetMs: number;
    correlation: number;
    maxOffsetMs: number;
    pass: boolean;
    failureReason: string | null;
};

export type MeasureLoopbackPassInput = {
    label: string;
    reference: Float32Array;
    capture: Float32Array;
    sampleRate: number;
    reportedLatencySamples: number;
    maxOffsetMs?: number;
    alignMaxMs?: number;
};

/**
 * Aligns a captured hardware loopback recording against the deterministic reference
 * using `alignSignals`, subtracts the interface's reported round-trip latency, and
 * enforces both correlation and offset bounds.
 */
export function measureLoopbackPass(input: MeasureLoopbackPassInput): LoopbackPassMeasurement {
    const {
        label,
        reference,
        capture,
        sampleRate,
        reportedLatencySamples,
        maxOffsetMs = REAL_LOOPBACK_MAX_OFFSET_MS,
        alignMaxMs = DEFAULT_ALIGN_MAX_MS,
    } = input;

    const { lagSamples, correlation } = alignSignals(capture, reference, sampleRate, alignMaxMs);
    const reportedLatencyMs = (reportedLatencySamples / sampleRate) * 1000;
    const measuredLagMs = (lagSamples / sampleRate) * 1000;
    const offsetSamples = lagSamples - reportedLatencySamples;
    const offsetMs = (offsetSamples / sampleRate) * 1000;

    let failureReason: string | null = null;
    if (correlation < MIN_REAL_LOOPBACK_CORRELATION) {
        failureReason = `low correlation ${correlation.toFixed(4)} < ${MIN_REAL_LOOPBACK_CORRELATION}`;
    } else if (Math.abs(offsetMs) > maxOffsetMs) {
        failureReason = `offset ${offsetMs.toFixed(3)} ms exceeds ±${maxOffsetMs.toFixed(2)} ms`;
    }

    return {
        label,
        sampleRate,
        reportedLatencySamples,
        reportedLatencyMs,
        measuredLagSamples: lagSamples,
        measuredLagMs,
        offsetSamples,
        offsetMs,
        correlation,
        maxOffsetMs,
        pass: failureReason === null,
        failureReason,
    };
}

export type LoopbackDriftMeasurement = {
    elapsedSeconds: number;
    driftSamples: number;
    driftMs: number;
    driftPpm: number;
    maxDriftMs: number;
    pass: boolean;
    failureReason: string | null;
};

export type MeasureLoopbackDriftInput = {
    startPass: LoopbackPassMeasurement;
    endPass: LoopbackPassMeasurement;
    elapsedSeconds: number;
    sampleRate: number;
    maxDriftMs?: number;
};

/**
 * Measures round-trip timing drift between a start-of-session pass and an
 * end-of-session pass over `elapsedSeconds`.
 */
export function measureLoopbackDrift(input: MeasureLoopbackDriftInput): LoopbackDriftMeasurement {
    const {
        startPass,
        endPass,
        elapsedSeconds,
        sampleRate,
        maxDriftMs = REAL_LOOPBACK_MAX_DRIFT_MS,
    } = input;

    const driftSamples = endPass.offsetSamples - startPass.offsetSamples;
    const driftMs = (driftSamples / sampleRate) * 1000;
    const driftPpm = elapsedSeconds > 0 ? (driftSamples / (elapsedSeconds * sampleRate)) * 1_000_000 : 0;

    let failureReason: string | null = null;
    if (!startPass.pass) {
        failureReason = `start pass failed (${startPass.failureReason ?? 'unknown'})`;
    } else if (!endPass.pass) {
        failureReason = `end pass failed (${endPass.failureReason ?? 'unknown'})`;
    } else if (Math.abs(driftMs) > maxDriftMs) {
        failureReason = `drift ${driftMs.toFixed(3)} ms exceeds ±${maxDriftMs.toFixed(2)} ms`;
    }

    return {
        elapsedSeconds,
        driftSamples,
        driftMs,
        driftPpm,
        maxDriftMs,
        pass: failureReason === null,
        failureReason,
    };
}
