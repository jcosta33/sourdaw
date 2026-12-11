import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { driveDesktopGrandBouleAudition } from './desktopGrandBouleAuditionDrive.ts';
import { freshAuditionObservations } from './desktopGrandBouleAuditionEvidence.ts';
import { captureReferencePair, compileReferenceTap } from './desktopGrandBouleReferenceTap.ts';
import { traceRecord } from './desktopGrandBouleUpstreamTrace.ts';
import {
    APP_PATH,
    readStableRegularFile,
    runBoundObservation,
    writeFinalJson,
    type BoundRecord,
    type BuildReceipt,
    type Options,
} from './proveDesktopFermenter.ts';

export function canonicalReferenceFailureDigest(bytes: Buffer, build: BuildReceipt): string | null {
    const canonical = traceRecord(JSON.parse(bytes.toString('utf8')));
    const signed = traceRecord(canonical?.build);
    const expected = traceRecord(canonical?.expected);
    if (
        canonical?.schemaVersion !== 1 ||
        canonical.scope !== 'packaged-grand-boule-output-audition' ||
        canonical.verdict !== 'failed' ||
        canonical.failureCode !== 'reference-continuity-invalid' ||
        signed?.schemaVersion !== 1 ||
        signed.payloadSha256 !== build.payloadSha256 ||
        signed.executableSha256 !== build.executableSha256
    ) {
        return null;
    }
    for (const key of ['sourceSha', 'runId', 'runAttempt'] as const) {
        if (signed[key] !== build[key] || expected?.[key] !== build[key]) {
            return null;
        }
    }
    return createHash('sha256').update(bytes).digest('hex');
}

type ReferencePairCapture = Awaited<ReturnType<typeof captureReferencePair>>;

type ReferenceWitnessRecord = Omit<BoundRecord, 'verdict'> & {
    scope: 'packaged-grand-boule-reference-witness';
    canonicalSha256: string | null;
    unavailable: string | null;
    witness: ReferencePairCapture | null;
    observations: ReturnType<typeof freshAuditionObservations>;
};

export async function runGrandBouleReferenceWitness(
    options: Options,
    canonical: string,
    env: NodeJS.ProcessEnv,
    ports: {
        hostSupported: boolean;
        compile: typeof compileReferenceTap;
        drive: typeof driveDesktopGrandBouleAudition;
    }
): Promise<ReferenceWitnessRecord> {
    const observations = freshAuditionObservations();
    let witness: ReferencePairCapture | null = null;
    let unavailable: string | null = null;
    let canonicalSha256: string | null = null;
    const bound = await runBoundObservation(options, env, ports.hostSupported, async (binary, build) => {
        if (
            env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
            env.GITHUB_EVENT_NAME !== 'schedule' ||
            env.GITHUB_REF !== 'refs/heads/main' ||
            build.runAttempt !== '1'
        ) {
            unavailable = 'reference-witness-not-scheduled-hosted-main';
            return;
        }
        try {
            canonicalSha256 = canonicalReferenceFailureDigest(
                readStableRegularFile(canonical, { maxBytes: 1024 * 1024 }),
                build
            );
        } catch {
            unavailable = 'canonical-record-invalid';
            return;
        }
        if (!canonicalSha256) {
            unavailable = 'canonical-reference-failure-unavailable';
            return;
        }
        const directory = mkdtempSync(join(tmpdir(), 'sourdaw-reference-witness-'));
        try {
            const helper = ports.compile(options.checkout, directory);
            if (!helper) {
                unavailable = 'helper-build';
                return;
            }
            await ports.drive(binary, observations, undefined, async (page, observe) => {
                witness = await captureReferencePair(page, binary, helper, directory, observe);
            });
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });
    return {
        schemaVersion: 1,
        scope: 'packaged-grand-boule-reference-witness',
        expected: bound.expected,
        build: bound.build,
        failureCode: bound.failureCode,
        canonicalSha256,
        unavailable,
        witness: bound.verdict === 'proven' ? witness : null,
        observations,
    };
}

async function main() {
    const {
        values: { receipt, canonical, json },
    } = parseArgs({
        options: {
            receipt: { type: 'string' },
            canonical: { type: 'string' },
            json: { type: 'string' },
        },
    });
    if (!receipt || !canonical || !json || [receipt, canonical].some((path) => resolve(path) === resolve(json))) {
        throw new TypeError('Expected --receipt PATH --canonical PATH --json NEW_PATH');
    }

    const checkout = process.cwd();
    const options = { checkout, app: join(checkout, APP_PATH), receipt };
    const report = await runGrandBouleReferenceWitness(options, canonical, process.env, {
        hostSupported: process.platform === 'darwin' && process.arch === 'arm64',
        compile: compileReferenceTap,
        drive: driveDesktopGrandBouleAudition,
    });
    writeFinalJson(json, report);
}

if (import.meta.main) {
    try {
        await main();
    } catch {
        process.stderr.write('Grand Boule reference witness command unavailable.\n');
        process.exitCode = 2;
    }
}
