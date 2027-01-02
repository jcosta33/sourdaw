import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { amplitudeToDb, dbToAmplitude } from '../listening/dsp.ts';
import { createLiveLoopbackAudioBackend, type LoopbackAudioBackend } from '../listening/loopback/loopbackAudioIo.ts';
import {
    measureLoopbackDrift,
    measureLoopbackPass,
    REAL_LOOPBACK_MAX_OFFSET_MS,
} from '../listening/loopback/loopbackMeasure.ts';
import { checkBluetoothDevice, evaluateInputSafety } from '../listening/loopback/loopbackSafety.ts';
import { generateLoopbackSweep, generateSafetyProbe } from '../listening/loopback/loopbackSignal.ts';
import { formatLoopbackSummaryTable } from '../listening/loopback/loopbackTable.ts';
import { runListenLoopback } from '../listening/loopback/runListenLoopback.ts';
import { readWav, writeWav } from '../listening/readWav.ts';

const SAMPLE_RATE = 48_000;

function delaySignal(signal: Float32Array, delaySamples: number, totalLength = signal.length + 256): Float32Array {
    const out = new Float32Array(totalLength);
    for (let index = 0; index < signal.length; index++) {
        const dest = index + delaySamples;
        if (dest >= 0 && dest < out.length) {
            out[dest] = signal[index] ?? 0;
        }
    }
    return out;
}

function peakLinear(samples: Float32Array): number {
    let peak = 0;
    for (let index = 0; index < samples.length; index++) {
        const value = Math.abs(samples[index] ?? 0);
        if (value > peak) {
            peak = value;
        }
    }
    return peak;
}

function makeFakeBackend(options: {
    inputDevice?: string;
    outputDevice?: string;
    ambientLevel?: number;
    probeOverride?: Float32Array;
    startDelaySamples: number;
    endDelaySamples?: number;
}): LoopbackAudioBackend {
    let sweepCount = 0;
    return {
        readDefaultDevices: async () => ({
            input: options.inputDevice ?? 'Scarlett 2i2 USB',
            output: options.outputDevice ?? 'Scarlett 2i2 USB',
        }),
        recordAmbient: async ({ sampleRate, durationSeconds }) => {
            const length = Math.round(sampleRate * durationSeconds);
            const samples = new Float32Array(length);
            if (options.ambientLevel && options.ambientLevel > 0) {
                for (let index = 0; index < length; index++) {
                    samples[index] = options.ambientLevel * Math.sin((2 * Math.PI * 60 * index) / sampleRate);
                }
            }
            return samples;
        },
        playAndRecord: async ({ playbackSamples, sampleRate, captureDurationSeconds }) => {
            const isProbe = playbackSamples.length < Math.round(0.4 * sampleRate);
            if (isProbe && options.probeOverride) {
                return options.probeOverride;
            }
            const totalFrames = Math.round(captureDurationSeconds * sampleRate);
            if (isProbe) {
                return delaySignal(playbackSamples, 64, totalFrames);
            }
            sweepCount += 1;
            const delay =
                sweepCount >= 2 && options.endDelaySamples !== undefined
                    ? options.endDelaySamples
                    : options.startDelaySamples;
            return delaySignal(playbackSamples, delay, totalFrames);
        },
    };
}

describe('loopback signal generation', () => {
    it('generates identical deterministic sweeps with safe -18 dBFS peak', () => {
        const first = generateLoopbackSweep({ sampleRate: SAMPLE_RATE });
        const second = generateLoopbackSweep({ sampleRate: SAMPLE_RATE });

        expect(first).toEqual(second);
        expect(first.length).toBeGreaterThan(Math.round(0.5 * SAMPLE_RATE));
        const peakDbfs = amplitudeToDb(peakLinear(first));
        expect(peakDbfs).toBeLessThanOrEqual(-17.9);
        expect(peakDbfs).toBeGreaterThan(-18.5);
    });
});

describe('loopback safety preflight', () => {
    it('rejects Bluetooth and AirPods devices unless explicitly allowed', () => {
        expect(checkBluetoothDevice('AirPods Pro').ok).toBe(false);
        expect(checkBluetoothDevice('Bluetooth Audio Headphones').ok).toBe(false);
        expect(checkBluetoothDevice('Scarlett 2i2 USB').ok).toBe(true);
        expect(checkBluetoothDevice('AirPods Pro', true).ok).toBe(true);
    });

    it('rejects hot ambient input before playback', () => {
        const hotAmbient = new Float32Array(4800).fill(dbToAmplitude(-5));
        const probe = generateSafetyProbe(SAMPLE_RATE);
        const result = evaluateInputSafety(hotAmbient, probe.samples, SAMPLE_RATE, probe.burstDurationSeconds);

        expect(result.ok).toBe(false);
        expect(result).toMatchObject({ ok: false, code: 'hot-ambient' });
    });

    it('rejects clipping probe captures', () => {
        const quietAmbient = new Float32Array(4800);
        const probe = generateSafetyProbe(SAMPLE_RATE);
        const clipped = new Float32Array(probe.samples.length);
        clipped.set(probe.samples);
        clipped[200] = 0.95;
        const result = evaluateInputSafety(quietAmbient, clipped, SAMPLE_RATE, probe.burstDurationSeconds);

        expect(result).toMatchObject({ ok: false, code: 'clipping' });
    });

    it('rejects runaway monitoring feedback in the post-probe silence tail', () => {
        const quietAmbient = new Float32Array(4800);
        const probe = generateSafetyProbe(SAMPLE_RATE);
        const feedback = new Float32Array(probe.samples.length);
        feedback.set(probe.samples);
        for (let index = Math.round(0.15 * SAMPLE_RATE); index < feedback.length; index++) {
            feedback[index] = dbToAmplitude(-14) * Math.sin((2 * Math.PI * 1000 * index) / SAMPLE_RATE);
        }
        const result = evaluateInputSafety(quietAmbient, feedback, SAMPLE_RATE, probe.burstDurationSeconds);

        expect(result).toMatchObject({ ok: false, code: 'feedback' });
    });

    it('rejects silent or unplugged loopback cables', () => {
        const quietAmbient = new Float32Array(4800);
        const silentProbe = new Float32Array(Math.round(0.35 * SAMPLE_RATE)).fill(dbToAmplitude(-75));
        const result = evaluateInputSafety(quietAmbient, silentProbe, SAMPLE_RATE, 0.1);

        expect(result).toMatchObject({ ok: false, code: 'no-signal' });
    });

    it('passes a clean loopback safety probe, including an 80 ms delayed probe', () => {
        const quietAmbient = new Float32Array(4800).fill(dbToAmplitude(-72));
        const probe = generateSafetyProbe(SAMPLE_RATE);
        const delayedProbe = delaySignal(probe.samples, 64, probe.samples.length + 128);
        const result = evaluateInputSafety(quietAmbient, delayedProbe, SAMPLE_RATE, probe.burstDurationSeconds);

        expect(result.ok).toBe(true);

        const startupDelayedProbe = delaySignal(
            probe.samples,
            Math.round(0.08 * SAMPLE_RATE),
            probe.samples.length + Math.round(0.2 * SAMPLE_RATE)
        );
        const delayedResult = evaluateInputSafety(
            quietAmbient,
            startupDelayedProbe,
            SAMPLE_RATE,
            probe.burstDurationSeconds
        );
        expect(delayedResult.ok).toBe(true);
    });

    it('rejects non-finite samples in ambient or probe input', () => {
        const quietAmbient = new Float32Array(4800);
        const probe = generateSafetyProbe(SAMPLE_RATE);
        const nanProbe = new Float32Array(probe.samples);
        nanProbe[100] = Number.NaN;
        const result = evaluateInputSafety(quietAmbient, nanProbe, SAMPLE_RATE, probe.burstDurationSeconds);

        expect(result).toMatchObject({ ok: false, code: 'clipping' });
    });
});

describe('loopback alignment and drift measurement', () => {
    const reference = generateLoopbackSweep({ sampleRate: SAMPLE_RATE });

    it('passes at 0-sample offset and +0.5 ms offset after subtracting reported latency', () => {
        const reported = 128;
        const zeroPass = measureLoopbackPass({
            label: 'zero',
            reference,
            capture: delaySignal(reference, reported),
            sampleRate: SAMPLE_RATE,
            reportedLatencySamples: reported,
        });
        expect(zeroPass.pass).toBe(true);
        expect(zeroPass.offsetSamples).toBe(0);
        expect(zeroPass.offsetMs).toBe(0);
        expect(zeroPass.correlation).toBeGreaterThan(0.99);

        const halfMsPass = measureLoopbackPass({
            label: 'half-ms',
            reference,
            capture: delaySignal(reference, reported + 24),
            sampleRate: SAMPLE_RATE,
            reportedLatencySamples: reported,
        });
        expect(halfMsPass.pass).toBe(true);
        expect(halfMsPass.offsetSamples).toBe(24);
        expect(halfMsPass.offsetMs).toBeCloseTo(0.5, 6);
    });

    it('fails when offset exceeds ±1.00 ms (+1.5 ms and -1.5 ms)', () => {
        const reported = 200;
        const late = measureLoopbackPass({
            label: 'late',
            reference,
            capture: delaySignal(reference, reported + 72),
            sampleRate: SAMPLE_RATE,
            reportedLatencySamples: reported,
        });
        expect(late.pass).toBe(false);
        expect(late.offsetSamples).toBe(72);
        expect(late.offsetMs).toBeCloseTo(1.5, 6);

        const early = measureLoopbackPass({
            label: 'early',
            reference,
            capture: delaySignal(reference, reported - 72),
            sampleRate: SAMPLE_RATE,
            reportedLatencySamples: reported,
        });
        expect(early.pass).toBe(false);
        expect(early.offsetSamples).toBe(-72);
        expect(early.offsetMs).toBeCloseTo(-1.5, 6);
    });

    it('computes drift in ms and ppm and enforces the ±1.00 ms drift bound', () => {
        const startPass = measureLoopbackPass({
            label: 'start',
            reference,
            capture: delaySignal(reference, 128),
            sampleRate: SAMPLE_RATE,
            reportedLatencySamples: 128,
        });
        const zeroDriftEnd = measureLoopbackPass({
            label: 'end-zero',
            reference,
            capture: delaySignal(reference, 128),
            sampleRate: SAMPLE_RATE,
            reportedLatencySamples: 128,
        });
        const zeroDrift = measureLoopbackDrift({
            startPass,
            endPass: zeroDriftEnd,
            elapsedSeconds: 600,
            sampleRate: SAMPLE_RATE,
        });
        expect(zeroDrift.pass).toBe(true);
        expect(zeroDrift.driftMs).toBe(0);
        expect(zeroDrift.driftPpm).toBe(0);

        const quarterMsEnd = measureLoopbackPass({
            label: 'end-quarter',
            reference,
            capture: delaySignal(reference, 128 + 12),
            sampleRate: SAMPLE_RATE,
            reportedLatencySamples: 128,
        });
        const quarterDrift = measureLoopbackDrift({
            startPass,
            endPass: quarterMsEnd,
            elapsedSeconds: 600,
            sampleRate: SAMPLE_RATE,
        });
        expect(quarterDrift.pass).toBe(true);
        expect(quarterDrift.driftMs).toBeCloseTo(0.25, 6);
        expect(quarterDrift.driftPpm).toBeCloseTo((12 / (600 * SAMPLE_RATE)) * 1_000_000, 6);

        const excessEnd = measureLoopbackPass({
            label: 'end-excess',
            reference,
            capture: delaySignal(reference, 128 + 72),
            sampleRate: SAMPLE_RATE,
            reportedLatencySamples: 128,
        });
        const excessDrift = measureLoopbackDrift({
            startPass,
            endPass: excessEnd,
            elapsedSeconds: 600,
            sampleRate: SAMPLE_RATE,
        });
        expect(excessDrift.pass).toBe(false);
        expect(excessDrift.driftMs).toBeCloseTo(1.5, 6);
    });

    it('renders a clear summary table with headers, limits, drift, and verdict', () => {
        const startPass = measureLoopbackPass({
            label: 'start',
            reference,
            capture: delaySignal(reference, 128),
            sampleRate: SAMPLE_RATE,
            reportedLatencySamples: 128,
        });
        const endPass = measureLoopbackPass({
            label: 'end',
            reference,
            capture: delaySignal(reference, 128 + 12),
            sampleRate: SAMPLE_RATE,
            reportedLatencySamples: 128,
        });
        const drift = measureLoopbackDrift({
            startPass,
            endPass,
            elapsedSeconds: 600,
            sampleRate: SAMPLE_RATE,
        });

        const table = formatLoopbackSummaryTable([startPass, endPass], drift);
        expect(table).toContain('Pass');
        expect(table).toContain('Reported');
        expect(table).toContain('Measured');
        expect(table).toContain('Offset');
        expect(table).toContain('Drift');
        expect(table).toContain(`±${REAL_LOOPBACK_MAX_OFFSET_MS.toFixed(2)} ms`);
        expect(table).toContain('+0.25 ms (+0.4 ppm)');
        expect(table).toContain('PASS');
        expect(table).toContain('OVERALL: PASS');
    });
});

describe('runListenLoopback CLI and host interlock', () => {
    const tempDirs: string[] = [];

    afterEach(() => {
        vi.restoreAllMocks();
        for (const dir of tempDirs.splice(0)) {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('refuses real hardware access under Vitest when no backend double is injected', async () => {
        const backend = createLiveLoopbackAudioBackend();
        await expect(backend.readDefaultDevices()).rejects.toThrow(/refused under Vitest/i);

        const errors: string[] = [];
        const code = await runListenLoopback([], { log: () => undefined, errorLog: (line) => errors.push(line) });
        expect(code).toBe(2);
        expect(errors.join('\n')).toMatch(/refused under Vitest/i);
    });

    it('returns exit 0 on pass, 1 on limit exceeded, and 2 on feedback or Bluetooth refusal', async () => {
        const logs: string[] = [];
        const errors: string[] = [];

        const passCode = await runListenLoopback(['--reported-latency-samples', '128'], {
            backend: makeFakeBackend({ startDelaySamples: 128 }),
            log: (line) => logs.push(line),
            errorLog: (line) => errors.push(line),
        });
        expect(passCode).toBe(0);
        expect(logs.join('\n')).toContain('OVERALL: PASS');

        const failLogs: string[] = [];
        const failCode = await runListenLoopback(['--reported-latency-samples', '128'], {
            backend: makeFakeBackend({ startDelaySamples: 128 + 72 }),
            log: (line) => failLogs.push(line),
            errorLog: (line) => errors.push(line),
        });
        expect(failCode).toBe(1);
        expect(failLogs.join('\n')).toContain('OVERALL: FAIL');

        const feedbackProbe = new Float32Array(Math.round(0.35 * SAMPLE_RATE)).fill(dbToAmplitude(-12));
        const feedbackCode = await runListenLoopback([], {
            backend: makeFakeBackend({ startDelaySamples: 128, probeOverride: feedbackProbe }),
            log: () => undefined,
            errorLog: (line) => errors.push(line),
        });
        expect(feedbackCode).toBe(2);

        const btCode = await runListenLoopback([], {
            backend: makeFakeBackend({ inputDevice: 'AirPods Max', startDelaySamples: 128 }),
            log: () => undefined,
            errorLog: (line) => errors.push(line),
        });
        expect(btCode).toBe(2);

        const btOutCode = await runListenLoopback(['--device', 'Scarlett 2i2 USB'], {
            backend: makeFakeBackend({ outputDevice: 'AirPods Pro', startDelaySamples: 128 }),
            log: () => undefined,
            errorLog: (line) => errors.push(line),
        });
        expect(btOutCode).toBe(2);
    });

    it('runs live --drift-seconds 600 with sleep spy and enforces drift limits', async () => {
        const passLogs: string[] = [];
        const passSleep = vi.fn(async () => undefined);
        const passCode = await runListenLoopback(
            ['--reported-latency-samples', '128', '--drift-seconds', '600'],
            {
                backend: makeFakeBackend({ startDelaySamples: 128, endDelaySamples: 128 + 12 }),
                sleep: passSleep,
                log: (line) => passLogs.push(line),
                errorLog: () => undefined,
            }
        );
        expect(passCode).toBe(0);
        expect(passSleep).toHaveBeenCalledExactlyOnceWith(600_000);
        expect(passLogs.join('\n')).toContain('+0.25 ms');
        expect(passLogs.join('\n')).toContain('OVERALL: PASS');

        const failLogs: string[] = [];
        const failSleep = vi.fn(async () => undefined);
        const failCode = await runListenLoopback(['--reported-latency-samples', '128', '--drift-seconds', '600'], {
            backend: makeFakeBackend({ startDelaySamples: 128, endDelaySamples: 128 + 72 }),
            sleep: failSleep,
            log: (line) => failLogs.push(line),
            errorLog: () => undefined,
        });
        expect(failCode).toBe(1);
        expect(failSleep).toHaveBeenCalledExactlyOnceWith(600_000);
        expect(failLogs.join('\n')).toContain('OVERALL: FAIL');
    });

    it('supports --write-reference, WAV analysis round-trip with drift, and refuses in-checkout output', async () => {
        const work = mkdtempSync(join(tmpdir(), 'sourdaw-loopback-cli-'));
        tempDirs.push(work);
        const refPath = join(work, 'reference.wav');
        const startCapPath = join(work, 'capture-start.wav');
        const endCapPath = join(work, 'capture-end.wav');
        const jsonPath = join(work, 'report.json');

        const logs: string[] = [];
        const errors: string[] = [];
        const writeCode = await runListenLoopback(['--write-reference', refPath, '--sample-rate', '48000'], {
            log: (line) => logs.push(line),
            errorLog: (line) => errors.push(line),
        });
        expect(writeCode).toBe(0);
        expect(existsSync(refPath)).toBe(true);

        const refWav = readWav(readFileSync(refPath));
        const refMono = refWav.channels[0]!;
        writeFileSync(
            startCapPath,
            writeWav({ sampleRate: 48000, channels: [delaySignal(refMono, 128)], format: 'float32' })
        );
        writeFileSync(
            endCapPath,
            writeWav({ sampleRate: 48000, channels: [delaySignal(refMono, 128 + 12)], format: 'float32' })
        );

        const analyzeLogs: string[] = [];
        const analyzeCode = await runListenLoopback(
            [
                '--reference',
                refPath,
                '--capture',
                startCapPath,
                '--capture-end',
                endCapPath,
                '--drift-seconds',
                '600',
                '--reported-latency-samples',
                '128',
                '--json',
                jsonPath,
            ],
            {
                log: (line) => analyzeLogs.push(line),
                errorLog: (line) => errors.push(line),
            }
        );
        expect(analyzeCode).toBe(0);
        expect(analyzeLogs.join('\n')).toContain('OVERALL: PASS');
        const report: unknown = JSON.parse(readFileSync(jsonPath, 'utf8'));
        expect(report).toMatchObject({
            passes: [{ offsetSamples: 0 }, { offsetSamples: 12 }],
            drift: { driftSamples: 12 },
        });

        const repoDir = dirname(dirname(fileURLToPath(import.meta.url)));
        const insideCode = await runListenLoopback(['--write-reference', join(repoDir, 'bad-ref.wav')], {
            log: () => undefined,
            errorLog: (line) => errors.push(line),
        });
        expect(insideCode).toBe(2);
    });
});
