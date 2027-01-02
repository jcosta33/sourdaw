import { amplitudeToDb, rangeRms } from '../dsp';

export const MAX_SAFE_AMBIENT_DBFS = -6;
export const MAX_SAFE_PROBE_PEAK_DBFS = -1;
export const MAX_SAFE_TAIL_RMS_DBFS = -24;
export const MIN_DETECTED_PROBE_PEAK_DBFS = -60;

const BLUETOOTH_DEVICE_PATTERN = /\b(bluetooth|airpods|hands[- ]?free|headset)\b/i;

export type BluetoothCheckResult = { ok: true } | { ok: false; reason: string };

export function checkBluetoothDevice(deviceName: string, allowBluetooth = false): BluetoothCheckResult {
    if (!allowBluetooth && BLUETOOTH_DEVICE_PATTERN.test(deviceName)) {
        return {
            ok: false,
            reason:
                `Refusing Bluetooth device "${deviceName}": Bluetooth audio introduces large, variable ` +
                'buffering latency unsuitable for hardware loopback verification. ' +
                'Select a wired interface or pass --allow-bluetooth.',
        };
    }
    return { ok: true };
}

export type InputSafetyFailureCode = 'hot-ambient' | 'clipping' | 'feedback' | 'no-signal';

export type InputSafetyResult =
    | { ok: true; ambientPeakDbfs: number; probePeakDbfs: number; tailRmsDbfs: number }
    | { ok: false; code: InputSafetyFailureCode; reason: string };

function analyzeSamples(samples: Float32Array): { ok: true; peak: number; peakIndex: number } | { ok: false } {
    let peak = 0;
    let peakIndex = 0;
    for (let index = 0; index < samples.length; index++) {
        const sample = samples[index] ?? 0;
        if (!Number.isFinite(sample)) {
            return { ok: false };
        }
        const absValue = Math.abs(sample);
        if (absValue > peak) {
            peak = absValue;
            peakIndex = index;
        }
    }
    return { ok: true, peak, peakIndex };
}

/**
 * Preflight safety evaluation before sending the full measurement sweep:
 * 1. Ambient input must be below -6 dBFS (catches hot signals or active monitoring loops).
 * 2. Probe capture must not clip (< -1 dBFS) and must contain finite samples.
 * 3. Post-probe silence tail must stay quiet (catches runaway monitoring feedback).
 * 4. Probe capture must exceed -60 dBFS (catches unplugged/muted loopback cables).
 */
export function evaluateInputSafety(
    ambientSamples: Float32Array,
    probeCaptureSamples: Float32Array,
    sampleRate: number,
    burstDurationSeconds = 0.1
): InputSafetyResult {
    const ambientStats = analyzeSamples(ambientSamples);
    if (!ambientStats.ok) {
        return { ok: false, code: 'clipping', reason: 'Non-finite (NaN/Infinity) sample detected in audio input.' };
    }

    const ambientPeakDbfs = amplitudeToDb(ambientStats.peak);
    if (ambientPeakDbfs >= MAX_SAFE_AMBIENT_DBFS) {
        return {
            ok: false,
            code: 'hot-ambient',
            reason:
                `Input is already hot before playback (${ambientPeakDbfs.toFixed(1)} dBFS >= ` +
                `${MAX_SAFE_AMBIENT_DBFS} dBFS). Switch off automatic or direct input monitoring first ` +
                'to protect ears and speakers, then retry.',
        };
    }

    const probeStats = analyzeSamples(probeCaptureSamples);
    if (!probeStats.ok) {
        return { ok: false, code: 'clipping', reason: 'Non-finite (NaN/Infinity) sample detected in audio input.' };
    }

    const { peak: probePeak, peakIndex } = probeStats;
    const probePeakDbfs = amplitudeToDb(probePeak);
    if (probePeakDbfs >= MAX_SAFE_PROBE_PEAK_DBFS) {
        return {
            ok: false,
            code: 'clipping',
            reason:
                `Safety probe clipped (${probePeakDbfs.toFixed(1)} dBFS >= ${MAX_SAFE_PROBE_PEAK_DBFS} dBFS). ` +
                'Lower interface gain and verify direct input monitoring is disabled.',
        };
    }

    const burstEndEstimate = Math.max(
        Math.round((burstDurationSeconds + 0.05) * sampleRate),
        peakIndex + Math.round((burstDurationSeconds + 0.03) * sampleRate)
    );
    const tailWindowFrames = Math.round(0.12 * sampleRate);
    const tailStart = Math.min(Math.max(0, probeCaptureSamples.length - tailWindowFrames), burstEndEstimate);
    const tailRmsDbfs = amplitudeToDb(rangeRms(probeCaptureSamples, tailStart, probeCaptureSamples.length));
    const tailStats = analyzeSamples(probeCaptureSamples.subarray(tailStart));
    const tailPeak = tailStats.ok ? tailStats.peak : Number.POSITIVE_INFINITY;

    if (
        tailRmsDbfs > MAX_SAFE_TAIL_RMS_DBFS ||
        (probePeakDbfs >= MIN_DETECTED_PROBE_PEAK_DBFS && tailPeak >= probePeak * 0.85)
    ) {
        return {
            ok: false,
            code: 'feedback',
            reason:
                `Post-probe silence tail stayed loud (${tailRmsDbfs.toFixed(1)} dBFS RMS) — ` +
                'monitoring feedback loop detected. Disable input/direct monitoring before retrying.',
        };
    }

    if (probePeakDbfs < MIN_DETECTED_PROBE_PEAK_DBFS) {
        return {
            ok: false,
            code: 'no-signal',
            reason:
                `No loopback signal detected (${probePeakDbfs.toFixed(1)} dBFS < ` +
                `${MIN_DETECTED_PROBE_PEAK_DBFS} dBFS). ` +
                'Check your physical loopback cable, output routing, and input gain.',
        };
    }

    return { ok: true, ambientPeakDbfs, probePeakDbfs, tailRmsDbfs };
}
