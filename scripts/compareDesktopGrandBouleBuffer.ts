import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import {
    freshAuditionObservations,
    MAX_RECEIVER_TRACE_EVENTS,
    type AuditionObservations,
} from './desktopGrandBouleAuditionEvidence.ts';
import { traceRecord } from './desktopGrandBouleUpstreamTrace.ts';
import {
    APP_PATH,
    FermenterProofError,
    observeAudition,
    readStableRegularFile,
    runBoundObservation,
    writeFinalJson,
    type AuditionPorts,
    type BoundRecord,
    type BuildReceipt,
    type Options,
    type RunIdentity,
} from './proveDesktopFermenter.ts';

const MAX_AUDITION_BYTES = 1024 * 1024;
const COMPARISON_SAMPLE_RATE = 48000;
const BASELINE_BUFFER_FRAMES = 128;
const CANDIDATE_BUFFER_FRAMES = 512;

type BufferFailure = 'reference-continuity-invalid' | 'receiver-integrity-invalid';
type BufferBaseline = {
    sha256: string;
    observations: Record<string, unknown>;
    failure: BufferFailure | null;
};
type BufferComparison = {
    schemaVersion: 1;
    scope: 'packaged-grand-boule-buffer-comparison';
    baselineSha256: string | null;
    requestedFrames: typeof CANDIDATE_BUFFER_FRAMES;
    requestedReceiverSink: 'none';
    sampleRate: typeof COMPARISON_SAMPLE_RATE;
    diagnostic: 'inconclusive' | 'improved-in-this-pair' | 'failure-reproduced';
    audition: BoundRecord & { observations: AuditionObservations };
};

function matchesRun(row: Record<string, unknown> | null, run: RunIdentity): boolean {
    return row?.sourceSha === run.sourceSha && row.runId === run.runId && row.runAttempt === run.runAttempt;
}

function readBufferBaseline(path: string, build: BuildReceipt): BufferBaseline {
    try {
        const bytes = readStableRegularFile(path, { maxBytes: MAX_AUDITION_BYTES });
        const row = traceRecord(JSON.parse(bytes.toString('utf8')));
        const rowBuild = traceRecord(row?.build);
        const observations = traceRecord(row?.observations);
        if (
            row?.schemaVersion !== 1 ||
            row.scope !== 'packaged-grand-boule-output-audition' ||
            !matchesRun(traceRecord(row.expected), build) ||
            !matchesRun(rowBuild, build) ||
            rowBuild?.schemaVersion !== 1 ||
            rowBuild.payloadSha256 !== build.payloadSha256 ||
            rowBuild.executableSha256 !== build.executableSha256 ||
            observations?.appQuit !== true
        ) {
            throw new Error('invalid audition baseline');
        }
        const code = row.failureCode;
        const failure =
            row.verdict === 'failed' &&
            (code === 'reference-continuity-invalid' || code === 'receiver-integrity-invalid')
                ? code
                : null;
        return { sha256: createHash('sha256').update(bytes).digest('hex'), observations, failure };
    } catch {
        throw new FermenterProofError('buffer-comparison-baseline-invalid');
    }
}

function measuredArmBuffer(row: unknown, kind: string, frames: number): boolean {
    const arm = traceRecord(row);
    const upstream = traceRecord(arm?.upstream);
    const sizes = upstream?.captureBlockSizes;
    if (
        arm?.kind !== kind ||
        arm.status !== 'complete' ||
        arm.reason !== null ||
        upstream?.status !== 'complete' ||
        upstream.captureBlockSizesOmitted !== 0 ||
        !Array.isArray(sizes) ||
        sizes.length !== 1
    ) {
        return false;
    }
    const size = traceRecord(sizes[0]);
    return size?.frames === frames && validCallbackTotal(size.callbacks, upstream.captureCallbacks, arm.events);
}

function validCallbackTotal(histogramCount: unknown, captureCount: unknown, traceEvents: unknown): boolean {
    return (
        histogramCount === captureCount &&
        typeof captureCount === 'number' &&
        Number.isSafeInteger(captureCount) &&
        captureCount > 0 &&
        typeof traceEvents === 'number' &&
        Number.isSafeInteger(traceEvents) &&
        traceEvents >= captureCount &&
        traceEvents <= MAX_RECEIVER_TRACE_EVENTS
    );
}

function measuredBuffer(observations: Record<string, unknown>, frames: number): boolean {
    const { input, output, appQuit, quiet, trials, receiverIntegrity, operationFailure, unavailable } = observations;
    if (
        input !== 'BlackHole 2ch' ||
        output !== 'BlackHole 2ch' ||
        appQuit !== true ||
        operationFailure !== null ||
        unavailable !== null ||
        traceRecord(quiet)?.sampleRate !== COMPARISON_SAMPLE_RATE ||
        !Array.isArray(trials) ||
        trials.length !== 3 ||
        !Array.isArray(receiverIntegrity) ||
        receiverIntegrity.length !== 3
    ) {
        return false;
    }
    return ['held', 'release', 'close'].every((kind, index) => {
        const trial = traceRecord(trials[index]);
        return (
            trial?.kind === kind &&
            [trial.scheduled, trial.positive, trial.late].every(
                (window) => traceRecord(window)?.sampleRate === COMPARISON_SAMPLE_RATE
            ) &&
            measuredArmBuffer(receiverIntegrity[index], kind, frames)
        );
    });
}

function comparisonDiagnostic(
    baseline: BufferBaseline | undefined,
    audition: BoundRecord,
    observations: AuditionObservations
): BufferComparison['diagnostic'] {
    if (!baseline?.failure || !measuredBuffer(observations, CANDIDATE_BUFFER_FRAMES)) {
        return 'inconclusive';
    }
    if (audition.verdict === 'proven') {
        return 'improved-in-this-pair';
    }
    if (audition.failureCode === baseline.failure) {
        return 'failure-reproduced';
    }
    return 'inconclusive';
}

export async function runGrandBouleBufferComparison(
    options: Options & { baseline: string },
    env: NodeJS.ProcessEnv,
    ports: AuditionPorts
): Promise<BufferComparison> {
    const observations = freshAuditionObservations();
    let baseline: BufferBaseline | undefined;
    const record = await runBoundObservation(options, env, ports.hostSupported, async (binary, build) => {
        if (
            env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
            env.GITHUB_EVENT_NAME !== 'schedule' ||
            env.GITHUB_REF !== 'refs/heads/main' ||
            build.runAttempt !== '1'
        ) {
            throw new FermenterProofError('buffer-comparison-not-scheduled-hosted-main');
        }
        baseline = readBufferBaseline(options.baseline, build);
        if (!measuredBuffer(baseline.observations, BASELINE_BUFFER_FRAMES)) {
            throw new FermenterProofError('buffer-comparison-baseline-unmeasured');
        }
        await observeAudition(binary, observations, ports.drive);
    });
    const audition = { ...record, observations };
    if (
        record.failureCode === 'capture-unavailable' ||
        record.failureCode === 'buffer-comparison-not-scheduled-hosted-main' ||
        record.failureCode === 'buffer-comparison-baseline-invalid' ||
        record.failureCode === 'buffer-comparison-baseline-unmeasured'
    ) {
        audition.verdict = 'not-run';
    }
    return {
        schemaVersion: 1,
        scope: 'packaged-grand-boule-buffer-comparison',
        baselineSha256: baseline?.sha256 ?? null,
        requestedFrames: CANDIDATE_BUFFER_FRAMES,
        requestedReceiverSink: 'none',
        sampleRate: COMPARISON_SAMPLE_RATE,
        diagnostic: comparisonDiagnostic(baseline, audition, observations),
        audition,
    };
}

async function main(): Promise<void> {
    const {
        values: { baseline, receipt, json },
    } = parseArgs({
        options: {
            baseline: { type: 'string' },
            receipt: { type: 'string' },
            json: { type: 'string' },
        },
    });
    if (
        !baseline ||
        !receipt ||
        !json ||
        resolve(json) === resolve(baseline) ||
        lstatSync(json, { throwIfNoEntry: false })
    ) {
        throw new TypeError('Expected --baseline PATH --receipt PATH --json NEW_PATH');
    }
    const checkout = process.cwd();
    const options = { checkout, app: join(checkout, APP_PATH), receipt, baseline };
    const result = await runGrandBouleBufferComparison(options, process.env, {
        hostSupported: process.platform === 'darwin' && process.arch === 'arm64',
        async drive(binary, observations) {
            const { driveDesktopGrandBouleAudition } = await import('./desktopGrandBouleAuditionDrive.ts');
            await driveDesktopGrandBouleAudition(
                binary,
                observations,
                CANDIDATE_BUFFER_FRAMES / COMPARISON_SAMPLE_RATE
            );
        },
    });
    writeFinalJson(json, result);
    process.stdout.write(`Grand Boule buffer comparison: ${result.diagnostic}.\n`);
}

if (import.meta.main) {
    try {
        await main();
    } catch {
        process.stderr.write('Grand Boule buffer comparison command: not-run (command-failed).\n');
        process.exitCode = 2;
    }
}
