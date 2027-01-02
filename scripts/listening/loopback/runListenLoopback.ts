import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';

import { mixToMono } from '../dsp';
import { readWav, writeWav } from '../readWav';
import { assertOutsideCheckout } from '../runListen';
import { HarnessError, describeError } from '../runner/harnessError';

import { createLiveLoopbackAudioBackend, type LoopbackAudioBackend } from './loopbackAudioIo';
import {
    measureLoopbackDrift,
    measureLoopbackPass,
    REAL_LOOPBACK_MAX_DRIFT_MS,
    REAL_LOOPBACK_MAX_OFFSET_MS,
    type LoopbackDriftMeasurement,
    type LoopbackPassMeasurement,
} from './loopbackMeasure';
import { checkBluetoothDevice, evaluateInputSafety } from './loopbackSafety';
import { DEFAULT_SWEEP_SAMPLE_RATE, generateLoopbackSweep, generateSafetyProbe } from './loopbackSignal';
import { formatLoopbackSummaryTable } from './loopbackTable';

export const LOOPBACK_USAGE =
    'Usage: pnpm listen:loopback [--write-reference <wav>] [--reference <wav> --capture <wav> [--capture-end <wav>]] ' +
    '[--drift-seconds <n>] [--sample-rate <hz>] [--reported-latency-samples <n> | --reported-latency-ms <n>] ' +
    '[--max-offset-ms <n>] [--max-drift-ms <n>] [--device <name>] [--allow-bluetooth] [--json <path>]';

export type ListenLoopbackArgs = {
    help: boolean;
    writeReference: string | null;
    reference: string | null;
    capture: string | null;
    captureEnd: string | null;
    driftSeconds: number;
    sampleRate: number;
    reportedLatencySamples: number | null;
    reportedLatencyMs: number | null;
    maxOffsetMs: number;
    maxDriftMs: number;
    device: string | null;
    allowBluetooth: boolean;
    jsonPath: string | null;
};

export type ListenLoopbackDependencies = {
    backend?: LoopbackAudioBackend;
    sleep?: (ms: number) => Promise<void>;
    log?: (line: string) => void;
    errorLog?: (line: string) => void;
};

function parsePositiveNumber(raw: string | undefined, flag: string, fallback: number): number {
    if (raw === undefined) {
        return fallback;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new HarnessError(`${flag} must be a positive number (received "${raw}").`);
    }
    return parsed;
}

function parseNonNegativeNumber(raw: string | undefined, flag: string, fallback: number): number {
    if (raw === undefined) {
        return fallback;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0) {
        throw new HarnessError(`${flag} must be a non-negative number (received "${raw}").`);
    }
    return parsed;
}

function parseOptionalNonNegativeNumber(raw: string | undefined, flag: string): number | null {
    if (raw === undefined) {
        return null;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0) {
        throw new HarnessError(`${flag} must be a non-negative number (received "${raw}").`);
    }
    return parsed;
}

export function parseListenLoopbackArgs(argv: readonly string[]): ListenLoopbackArgs {
    let parsed: ReturnType<typeof parseArgs>;
    try {
        parsed = parseArgs({
            args: [...argv],
            allowPositionals: false,
            options: {
                help: { type: 'boolean', short: 'h', default: false },
                'write-reference': { type: 'string' },
                reference: { type: 'string' },
                capture: { type: 'string' },
                'capture-end': { type: 'string' },
                'drift-seconds': { type: 'string' },
                'sample-rate': { type: 'string' },
                'reported-latency-samples': { type: 'string' },
                'reported-latency-ms': { type: 'string' },
                'max-offset-ms': { type: 'string' },
                'max-drift-ms': { type: 'string' },
                device: { type: 'string' },
                'allow-bluetooth': { type: 'boolean', default: false },
                json: { type: 'string' },
            },
        });
    } catch (error) {
        throw new HarnessError(`${describeError(error)}\n${LOOPBACK_USAGE}`);
    }

    const values = parsed.values;
    const reference = typeof values.reference === 'string' ? values.reference : null;
    const capture = typeof values.capture === 'string' ? values.capture : null;
    const captureEnd = typeof values['capture-end'] === 'string' ? values['capture-end'] : null;

    if ((reference === null) !== (capture === null)) {
        throw new HarnessError(`--reference and --capture must be provided together.\n${LOOPBACK_USAGE}`);
    }
    if (captureEnd !== null && capture === null) {
        throw new HarnessError(`--capture-end requires --capture and --reference.\n${LOOPBACK_USAGE}`);
    }

    const reportedLatencySamples = parseOptionalNonNegativeNumber(
        typeof values['reported-latency-samples'] === 'string' ? values['reported-latency-samples'] : undefined,
        '--reported-latency-samples'
    );
    const reportedLatencyMs = parseOptionalNonNegativeNumber(
        typeof values['reported-latency-ms'] === 'string' ? values['reported-latency-ms'] : undefined,
        '--reported-latency-ms'
    );
    if (reportedLatencySamples !== null && reportedLatencyMs !== null) {
        throw new HarnessError('Specify only one of --reported-latency-samples or --reported-latency-ms.');
    }

    return {
        help: values.help === true,
        writeReference: typeof values['write-reference'] === 'string' ? values['write-reference'] : null,
        reference,
        capture,
        captureEnd,
        driftSeconds: parseNonNegativeNumber(
            typeof values['drift-seconds'] === 'string' ? values['drift-seconds'] : undefined,
            '--drift-seconds',
            0
        ),
        sampleRate: parsePositiveNumber(
            typeof values['sample-rate'] === 'string' ? values['sample-rate'] : undefined,
            '--sample-rate',
            DEFAULT_SWEEP_SAMPLE_RATE
        ),
        reportedLatencySamples,
        reportedLatencyMs,
        maxOffsetMs: parsePositiveNumber(
            typeof values['max-offset-ms'] === 'string' ? values['max-offset-ms'] : undefined,
            '--max-offset-ms',
            REAL_LOOPBACK_MAX_OFFSET_MS
        ),
        maxDriftMs: parsePositiveNumber(
            typeof values['max-drift-ms'] === 'string' ? values['max-drift-ms'] : undefined,
            '--max-drift-ms',
            REAL_LOOPBACK_MAX_DRIFT_MS
        ),
        device: typeof values.device === 'string' ? values.device : null,
        allowBluetooth: values['allow-bluetooth'] === true,
        jsonPath: typeof values.json === 'string' ? values.json : null,
    };
}

function resolveReportedSamples(args: ListenLoopbackArgs, sampleRate: number): number {
    if (args.reportedLatencySamples !== null) {
        return Math.round(args.reportedLatencySamples);
    }
    if (args.reportedLatencyMs !== null) {
        return Math.round((args.reportedLatencyMs / 1000) * sampleRate);
    }
    return 0;
}

function loadMonoWav(path: string): { samples: Float32Array; sampleRate: number } {
    try {
        const bytes = readFileSync(path);
        const wav = readWav(bytes);
        return { samples: mixToMono(wav.channels, wav.length), sampleRate: wav.sampleRate };
    } catch (error) {
        throw new HarnessError(`Cannot load WAV ${path}: ${describeError(error)}`);
    }
}

function writeJsonReport(
    jsonPath: string,
    passes: readonly LoopbackPassMeasurement[],
    drift: LoopbackDriftMeasurement | null
): void {
    const safePath = assertOutsideCheckout(jsonPath);
    mkdirSync(dirname(safePath), { recursive: true });
    writeFileSync(safePath, `${JSON.stringify({ passes, drift }, null, 2)}\n`);
}

function runOfflineWavAnalysis(
    args: ListenLoopbackArgs,
    referencePath: string,
    capturePath: string
): {
    passes: LoopbackPassMeasurement[];
    drift: LoopbackDriftMeasurement | null;
} {
    const referenceWav = loadMonoWav(referencePath);
    const startWav = loadMonoWav(capturePath);
    if (startWav.sampleRate !== referenceWav.sampleRate) {
        throw new HarnessError(
            `Sample rate mismatch: reference=${referenceWav.sampleRate} Hz, capture=${startWav.sampleRate} Hz.`
        );
    }
    const sampleRate = referenceWav.sampleRate;
    const reportedLatencySamples = resolveReportedSamples(args, sampleRate);
    const startPass = measureLoopbackPass({
        label: 'start',
        reference: referenceWav.samples,
        capture: startWav.samples,
        sampleRate,
        reportedLatencySamples,
        maxOffsetMs: args.maxOffsetMs,
    });
    const passes: LoopbackPassMeasurement[] = [startPass];
    let drift: LoopbackDriftMeasurement | null = null;
    if (args.captureEnd !== null) {
        const endWav = loadMonoWav(args.captureEnd);
        if (endWav.sampleRate !== sampleRate) {
            throw new HarnessError(
                `Sample rate mismatch: reference=${sampleRate} Hz, capture-end=${endWav.sampleRate} Hz.`
            );
        }
        const endPass = measureLoopbackPass({
            label: 'end',
            reference: referenceWav.samples,
            capture: endWav.samples,
            sampleRate,
            reportedLatencySamples,
            maxOffsetMs: args.maxOffsetMs,
        });
        passes.push(endPass);
        drift = measureLoopbackDrift({
            startPass,
            endPass,
            elapsedSeconds: args.driftSeconds,
            sampleRate,
            maxDriftMs: args.maxDriftMs,
        });
    }
    return { passes, drift };
}

async function runLiveHardwareLoopback(
    args: ListenLoopbackArgs,
    deps: Required<ListenLoopbackDependencies>
): Promise<{ passes: LoopbackPassMeasurement[]; drift: LoopbackDriftMeasurement | null }> {
    const { backend, sleep } = deps;
    if (args.device !== null) {
        const btCheck = checkBluetoothDevice(args.device, args.allowBluetooth);
        if (!btCheck.ok) {
            throw new HarnessError(btCheck.reason);
        }
    } else {
        const defaults = await backend.readDefaultDevices();
        for (const name of [defaults.input, defaults.output]) {
            const btCheck = checkBluetoothDevice(name, args.allowBluetooth);
            if (!btCheck.ok) {
                throw new HarnessError(btCheck.reason);
            }
        }
    }

    const sampleRate = args.sampleRate;
    const ambient = await backend.recordAmbient({
        sampleRate,
        durationSeconds: 0.25,
        device: args.device ?? undefined,
    });
    const probe = generateSafetyProbe(sampleRate);
    const probeCapture = await backend.playAndRecord({
        playbackSamples: probe.samples,
        sampleRate,
        captureDurationSeconds: probe.samples.length / sampleRate + 0.15,
        device: args.device ?? undefined,
    });
    const safety = evaluateInputSafety(ambient, probeCapture, sampleRate, probe.burstDurationSeconds);
    if (!safety.ok) {
        throw new HarnessError(safety.reason);
    }

    const sweep = generateLoopbackSweep({ sampleRate });
    const captureDurationSeconds = sweep.length / sampleRate + 0.2;
    const reportedLatencySamples = resolveReportedSamples(args, sampleRate);
    const startCapture = await backend.playAndRecord({
        playbackSamples: sweep,
        sampleRate,
        captureDurationSeconds,
        device: args.device ?? undefined,
    });
    const startPass = measureLoopbackPass({
        label: 'start',
        reference: sweep,
        capture: startCapture,
        sampleRate,
        reportedLatencySamples,
        maxOffsetMs: args.maxOffsetMs,
    });
    const passes: LoopbackPassMeasurement[] = [startPass];
    let drift: LoopbackDriftMeasurement | null = null;

    if (args.driftSeconds > 0) {
        await sleep(args.driftSeconds * 1000);
        const endCapture = await backend.playAndRecord({
            playbackSamples: sweep,
            sampleRate,
            captureDurationSeconds,
            device: args.device ?? undefined,
        });
        const endPass = measureLoopbackPass({
            label: 'end',
            reference: sweep,
            capture: endCapture,
            sampleRate,
            reportedLatencySamples,
            maxOffsetMs: args.maxOffsetMs,
        });
        passes.push(endPass);
        drift = measureLoopbackDrift({
            startPass,
            endPass,
            elapsedSeconds: args.driftSeconds,
            sampleRate,
            maxDriftMs: args.maxDriftMs,
        });
    }
    return { passes, drift };
}

export async function runListenLoopback(
    argv: readonly string[],
    deps: ListenLoopbackDependencies = {}
): Promise<0 | 1 | 2> {
    const resolvedDeps: Required<ListenLoopbackDependencies> = {
        backend: deps.backend ?? createLiveLoopbackAudioBackend(),
        sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
        log: deps.log ?? ((line) => console.log(line)),
        errorLog: deps.errorLog ?? ((line) => console.error(line)),
    };

    try {
        const args = parseListenLoopbackArgs(argv);
        if (args.help) {
            resolvedDeps.log(LOOPBACK_USAGE);
            return 0;
        }
        if (args.writeReference !== null) {
            const safeOut = assertOutsideCheckout(args.writeReference);
            const sweep = generateLoopbackSweep({ sampleRate: args.sampleRate });
            mkdirSync(dirname(safeOut), { recursive: true });
            writeFileSync(safeOut, writeWav({ sampleRate: args.sampleRate, channels: [sweep], format: 'float32' }));
            resolvedDeps.log(`Wrote loopback reference WAV (${args.sampleRate} Hz, ${sweep.length} frames) to ${safeOut}`);
            return 0;
        }

        let result: { passes: LoopbackPassMeasurement[]; drift: LoopbackDriftMeasurement | null };
        if (args.reference !== null && args.capture !== null) {
            result = runOfflineWavAnalysis(args, args.reference, args.capture);
        } else {
            result = await runLiveHardwareLoopback(args, resolvedDeps);
        }
        const { passes, drift } = result;

        resolvedDeps.log(formatLoopbackSummaryTable(passes, drift));
        if (args.jsonPath !== null) {
            writeJsonReport(args.jsonPath, passes, drift);
        }
        const allPassed = passes.every((pass) => pass.pass) && (drift === null || drift.pass);
        return allPassed ? 0 : 1;
    } catch (error) {
        resolvedDeps.errorLog(describeError(error));
        return 2;
    }
}
