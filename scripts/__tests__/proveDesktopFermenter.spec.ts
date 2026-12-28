// @vitest-environment node
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    renameSync,
    rmSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { type Page } from 'playwright';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';

import { runGrandBouleBufferComparison } from '../compareDesktopGrandBouleBuffer.ts';
import { type EditorFamilyDrive } from '../desktopEditorFamilyEvidence.ts';
import { driveDesktopEditorWorkspace, runWorkspaceGroups } from '../desktopEditorWorkspaceDrive.ts';
import {
    pausePreservesProgress,
    nativePauseClassification,
    renderedPlayheadBeat,
    freshWorkspaceObservations,
    type EditorWorkspaceDrive,
    type WorkspaceObservation,
    WORKSPACE_STAGES,
} from '../desktopEditorWorkspaceEvidence.ts';
import { heldReadingsMatch } from '../desktopEditorWorkspacePlayhead.ts';
import { scaleStep } from '../desktopEditorWorkspaceScale.ts';
import * as editorSession from '../desktopFermenterDrive.ts';
import { FermenterDriveError, FERMENTER_OBSERVATIONS, type FermenterDrive } from '../desktopFermenterEvidence.ts';
import {
    CaptureReadError,
    freshAuditionObservations,
    measureEarlyPreview,
    measurePreviewCoverage,
    measureReferencePhase,
    measureSignalWindow,
    type AuditionObservations,
} from '../desktopGrandBouleAuditionEvidence.ts';
import { type captureReferencePair } from '../desktopGrandBouleReferenceTap.ts';
import { readPayloadIdentity } from '../desktopLatencyRecord.ts';
import { runGrandBouleReferenceWitness } from '../diagnoseDesktopGrandBouleReference.ts';
import {
    captureBuildReceipt,
    runEditorWorkspaceProof,
    runEditorFamilyProof,
    runProof,
    runGrandBouleAuditionProof,
    runCrumbsSamplerProof,
    writeFinalJson,
} from '../proveDesktopFermenter.ts';

const tempDirs: string[] = [];

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe('bound Crumbs sampler record', () => {
    it('retains capture unavailability after a normal teardown', async () => {
        const { options, env } = fixture();
        const record = await runCrumbsSamplerProof(
            options,
            { ...env, GITHUB_EVENT_NAME: 'schedule', GITHUB_REF: 'refs/heads/main' },
            {
                hostSupported: true,
                async drive(_binary, observations) {
                    observations.unavailable = 'capture-continuity-lost';
                    observations.quits.push({ code: 0, signal: null, forced: false });
                },
            }
        );
        expect(record).toMatchObject({
            verdict: 'not-run',
            failureCode: 'capture-unavailable',
            observations: { unavailable: 'capture-continuity-lost' },
        });
    });
    it('fails an observed crash even when capture was unavailable', async () => {
        const { options, env } = fixture();
        const record = await runCrumbsSamplerProof(
            options,
            { ...env, GITHUB_EVENT_NAME: 'schedule', GITHUB_REF: 'refs/heads/main' },
            {
                hostSupported: true,
                async drive(_binary, observations) {
                    observations.unavailable = 'capture-clock-or-input-unavailable';
                    observations.quits.push({ code: null, signal: 'SIGSEGV', forced: false });
                },
            }
        );
        expect(record).toMatchObject({ verdict: 'failed', failureCode: 'crumbs-observations-incomplete' });
    });
    it('fails when teardown throws even if capture was already unavailable', async () => {
        const { options, env } = fixture();
        const record = await runCrumbsSamplerProof(
            options,
            { ...env, GITHUB_EVENT_NAME: 'schedule', GITHUB_REF: 'refs/heads/main' },
            {
                hostSupported: true,
                async drive(_binary, observations) {
                    observations.unavailable = 'capture-clock-or-input-unavailable';
                    throw new Error('packaged process exit timed out');
                },
            }
        );
        expect(record).toMatchObject({ verdict: 'failed', failureCode: 'driver-failed' });
    });
    it('rejects partial observations after admitting the matching package', async () => {
        const { options, env } = fixture();
        const record = await runCrumbsSamplerProof(
            options,
            { ...env, GITHUB_EVENT_NAME: 'schedule', GITHUB_REF: 'refs/heads/main' },
            { hostSupported: true, drive: async () => {} }
        );
        expect(record).toMatchObject({
            verdict: 'failed',
            failureCode: 'crumbs-observations-incomplete',
            scope: 'packaged-crumbs-sampler',
        });
    });
    it('rejects a foreign run before driving the package', async () => {
        const { options, env } = fixture();
        const drive = vi.fn();
        const record = await runCrumbsSamplerProof(
            options,
            { ...env, GITHUB_RUN_ATTEMPT: '3' },
            { hostSupported: true, drive }
        );
        expect(record.failureCode).toBe('build-receipt-run-mismatch');
        expect(drive).not.toHaveBeenCalled();
    });
    it('does not drive on a non-scheduled branch', async () => {
        const { options, env } = fixture();
        const drive = vi.fn();
        const record = await runCrumbsSamplerProof(
            options,
            { ...env, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' },
            { hostSupported: true, drive }
        );
        expect(record).toMatchObject({ verdict: 'not-run', failureCode: 'crumbs-not-scheduled-main' });
        expect(drive).not.toHaveBeenCalled();
    });
});

const completeDrive: FermenterDrive = async (_binary, report) => {
    for (const observation of FERMENTER_OBSERVATIONS) {
        report(observation);
    }
};

const FAMILY = [
    'Fermenter',
    'Toaster',
    'Levain',
    'Crumbs',
    'Grand Boule',
    'Dutch Oven',
    'Gluten',
    'Bacteria',
    'Grinder',
    'Proof',
    'Scoring',
    'Yeast',
    'Crust',
];

const completeFamilyDrive: EditorFamilyDrive = async (_binary, observations) => {
    for (const [index, row] of observations.devices.entries()) {
        row.instanceId = `device-${index}`;
        row.phase = 'focus-returned';
    }
    observations.lifecycle = {
        firstInstanceId: 'device-9',
        secondInstanceId: 'proof-replacement',
        selectionClosed: true,
        originalReopened: true,
        phase: 'closed',
    };
    observations.appQuit = true;
};

function fixture(attempt = '2') {
    const directory = mkdtempSync(join(tmpdir(), 'sourdaw-fermenter-spec-'));
    tempDirs.push(directory);
    const git = (args: string[]): string =>
        execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
            cwd: directory,
            encoding: 'utf8',
        }).trim();
    git(['init', '--quiet']);
    const tracked = join(directory, 'source.txt');
    writeFileSync(tracked, 'source');
    git(['add', 'source.txt']);
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture']);
    const app = join(directory, 'Sourdaw.app');
    const binary = join(app, 'Contents/MacOS/Sourdaw');
    const addon = join(app, 'Contents/Resources/sourdaw-native.node');
    const scanner = join(app, 'Contents/Resources/sourdaw-plugin-scan-helper');
    const asar = join(app, 'Contents/Resources/app.asar');
    for (const file of [binary, addon, scanner, asar]) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, 'fixture executable or payload', { mode: 0o700 });
    }
    const options = { checkout: directory, app, receipt: join(directory, 'producer.json') };
    const env = {
        GITHUB_SHA: git(['rev-parse', 'HEAD']),
        GITHUB_RUN_ID: '12345678',
        GITHUB_RUN_ATTEMPT: attempt,
        FERMENTER_CAPTURE_OUTCOME: 'success',
    };
    const receipt = captureBuildReceipt(options, env, true);
    return { options, receipt, env, tracked, app, binary, addon, scanner, asar };
}

describe('packaged Fermenter proof', () => {
    it('matches the tracked checkout and the producer’s installed package bytes', async () => {
        const { options, env, app, binary } = fixture();
        const drive = vi.fn(completeDrive);
        const record = await runProof(options, env, { hostSupported: true, drive });
        expect(JSON.parse(readFileSync(options.receipt, 'utf8'))).toEqual({
            schemaVersion: 1,
            sourceSha: env.GITHUB_SHA,
            runId: env.GITHUB_RUN_ID,
            runAttempt: env.GITHUB_RUN_ATTEMPT,
            payloadSha256: readPayloadIdentity(app, 'darwin').sha256,
            executableSha256: createHash('sha256').update(readFileSync(binary)).digest('hex'),
        });
        expect(drive).toHaveBeenCalledExactlyOnceWith(
            expect.stringMatching(/\/Sourdaw\.app\/Contents\/MacOS\/Sourdaw$/u),
            expect.any(Function)
        );
        expect(record).toMatchObject({
            build: JSON.parse(readFileSync(options.receipt, 'utf8')),
            verdict: 'proven',
            failureCode: null,
            observations: [
                'project-ready',
                'dialog-open-and-focused',
                'transport-play-stop',
                'dialog-closed-and-opener-focused',
                'app-quit',
            ],
        });
    });

    it.each([{ sourceSha: 'c'.repeat(40) }, { runId: '76543210' }, { runAttempt: '1' }])(
        'rejects a producer receipt with foreign provenance %j before driving the app',
        async (change) => {
            const { options, env, receipt } = fixture();
            writeFileSync(options.receipt, JSON.stringify({ ...receipt, ...change }));
            const drive = vi.fn(completeDrive);
            expect(await runProof(options, env, { hostSupported: true, drive })).toMatchObject({
                verdict: 'not-run',
                failureCode: 'build-receipt-run-mismatch',
                build: null,
                observations: [],
            });
            expect(drive).not.toHaveBeenCalled();
        }
    );

    it('rejects a different expected checkout and a dirty producer checkout', async () => {
        const { options, env, tracked } = fixture();
        const drive = vi.fn(completeDrive);
        const invalidSha = { ...env, GITHUB_SHA: 'c'.repeat(40) };
        expect(await runProof(options, invalidSha, { hostSupported: true, drive })).toMatchObject({
            verdict: 'not-run',
            failureCode: 'checkout-sha-mismatch',
        });
        writeFileSync(tracked, 'dirty');
        expect(() => captureBuildReceipt(options, env, true)).toThrow('checkout-unavailable-or-dirty');
        expect(await runProof(options, env, { hostSupported: true, drive })).toMatchObject({
            verdict: 'not-run',
            failureCode: 'checkout-unavailable-or-dirty',
        });
        expect(drive).not.toHaveBeenCalled();
    });

    it('writes an unavailable proof as finalized JSON and returns exit 2 through the native Node entry point', () => {
        const { options, env } = fixture();
        const output = join(options.checkout, 'proof.json');
        const script = fileURLToPath(new URL('../proveDesktopFermenter.ts', import.meta.url));
        const run = spawnSync(process.execPath, [script, '--receipt', options.receipt, '--json', output], {
            cwd: options.checkout,
            env: { ...process.env, ...env, GITHUB_SHA: '' },
            encoding: 'utf8',
        });
        expect(run.status).toBe(2);
        expect(run.stdout).toContain('Fermenter packaged proof: not-run (invalid-run-identity).');
        expect(JSON.parse(readFileSync(output, 'utf8'))).toEqual({
            schemaVersion: 1,
            scope: 'one-packaged-fermenter-popup',
            expected: null,
            build: null,
            observations: [],
            verdict: 'not-run',
            failureCode: 'invalid-run-identity',
        });
    });

    it('requires successful capture in this job even if a matching file exists', async () => {
        const { options, env } = fixture();
        const drive = vi.fn(completeDrive);
        expect(
            await runProof(options, { ...env, FERMENTER_CAPTURE_OUTCOME: 'failure' }, { hostSupported: true, drive })
        ).toMatchObject({ verdict: 'not-run', failureCode: 'build-receipt-unavailable-or-invalid' });
        expect(drive).not.toHaveBeenCalled();
    });

    it('rejects an oversized receipt even if its JSON and provenance are valid', async () => {
        const { options, env, receipt } = fixture();
        writeFileSync(options.receipt, `${JSON.stringify(receipt)}${' '.repeat(1024)}`);
        const drive = vi.fn(completeDrive);
        expect(await runProof(options, env, { hostSupported: true, drive })).toMatchObject({
            verdict: 'not-run',
            failureCode: 'build-receipt-unavailable-or-invalid',
        });
        expect(drive).not.toHaveBeenCalled();
    });

    it('rejects a receipt symlink with matching bytes and provenance', async () => {
        const { options, env } = fixture();
        const regularReceipt = join(options.checkout, 'regular-receipt.json');
        renameSync(options.receipt, regularReceipt);
        symlinkSync(regularReceipt, options.receipt);
        const drive = vi.fn(completeDrive);
        expect(await runProof(options, env, { hostSupported: true, drive })).toMatchObject({
            verdict: 'not-run',
            failureCode: 'build-receipt-unavailable-or-invalid',
        });
        expect(drive).not.toHaveBeenCalled();
    });

    it('rejects a bundle executable with unchanged bytes and no execute permission', async () => {
        const { options, env, binary } = fixture();
        chmodSync(binary, 0o600);
        const drive = vi.fn(completeDrive);
        expect(await runProof(options, env, { hostSupported: true, drive })).toMatchObject({
            verdict: 'not-run',
            failureCode: 'bundle-unavailable-or-invalid',
        });
        expect(drive).not.toHaveBeenCalled();
    });

    it.each(['asar', 'addon', 'scanner', 'binary'] as const)(
        'rejects changed %s bytes before launch',
        async (component) => {
            const fixtureFiles = fixture();
            const { options, env } = fixtureFiles;
            writeFileSync(fixtureFiles[component], 'other bytes');
            const drive = vi.fn(completeDrive);
            expect(await runProof(options, env, { hostSupported: true, drive })).toMatchObject({
                verdict: 'not-run',
                failureCode: 'build-receipt-digest-mismatch',
            });
            expect(drive).not.toHaveBeenCalled();
        }
    );

    it('rejects a linked installed component even when it resolves to the original bytes', async () => {
        const { options, env, addon, scanner } = fixture();
        unlinkSync(scanner);
        symlinkSync(addon, scanner);
        const drive = vi.fn(completeDrive);
        expect(await runProof(options, env, { hostSupported: true, drive })).toMatchObject({
            verdict: 'not-run',
            failureCode: 'bundle-unavailable-or-invalid',
        });
        expect(drive).not.toHaveBeenCalled();
    });

    it('keeps partial observations when the next UI step fails', async () => {
        const { options, env } = fixture();
        const record = await runProof(options, env, {
            hostSupported: true,
            async drive(_binary, report) {
                report('project-ready');
                throw new FermenterDriveError('dialog-open-failed');
            },
        });
        expect(record).toMatchObject({
            verdict: 'failed',
            failureCode: 'dialog-open-failed',
            observations: ['project-ready'],
        });
    });

    it.each([0, 4])('rejects a driver that returns after %i observations', async (count) => {
        const { options, env } = fixture();
        const record = await runProof(options, env, {
            hostSupported: true,
            async drive(_binary, report) {
                for (const observation of FERMENTER_OBSERVATIONS.slice(0, count)) {
                    report(observation);
                }
            },
        });
        expect(record).toMatchObject({ verdict: 'failed', failureCode: 'observations-incomplete' });
    });

    it('rejects an unavailable launch without passing exception text into the record', async () => {
        const { options, env } = fixture();
        const error = new FermenterDriveError('launch-unavailable');
        error.message = 'unstructured runner diagnostic';
        const record = await runProof(options, env, { hostSupported: true, drive: async () => Promise.reject(error) });
        expect(record).toMatchObject({ verdict: 'not-run', failureCode: 'launch-unavailable', observations: [] });
        expect(JSON.stringify(record)).not.toContain(error.message);
    });

    it.each([
        ['addon', 'bundle-changed'],
        ['tracked', 'checkout-changed'],
    ] as const)('checks %s again after the driver settles', async (component, failureCode) => {
        const fixtureFiles = fixture();
        const { options, env } = fixtureFiles;
        const record = await runProof(options, env, {
            hostSupported: true,
            async drive(binary, report) {
                await completeDrive(binary, report);
                writeFileSync(fixtureFiles[component], 'changed during the proof');
            },
        });
        expect(record).toMatchObject({ verdict: 'failed', failureCode, observations: [...FERMENTER_OBSERVATIONS] });
    });
});

describe('packaged editor family proof', () => {
    it('binds the complete family and lifecycle to the existing build receipt', async () => {
        const { options, env, receipt, binary } = fixture();
        const drive = vi.fn(completeFamilyDrive);
        const record = await runEditorFamilyProof(options, env, { hostSupported: true, drive });
        expect(drive).toHaveBeenCalledExactlyOnceWith(binary, record.observations);
        expect(record).toMatchObject({
            scope: 'packaged-premium-editor-mount-and-lifecycle',
            build: receipt,
            verdict: 'proven',
            failureCode: null,
        });
        expect(record.observations.devices.map((row) => row.device)).toEqual(FAMILY);
        expect(record.observations.devices.find((row) => row.device === 'Crumbs')).toEqual({
            device: 'Crumbs',
            navigation: 'instrument',
            dialog: 'Sampler',
            editorControl: 'Ready',
            instanceId: 'device-3',
            phase: 'focus-returned',
            failure: null,
        });
    });

    it('keeps the missing sampler admission and later results without awarding family credit', async () => {
        const { options, env } = fixture();
        const record = await runEditorFamilyProof(options, env, {
            hostSupported: true,
            async drive(binary, observations) {
                await completeFamilyDrive(binary, observations);
                Object.assign(observations.devices[3]!, {
                    instanceId: null,
                    phase: 'not-attempted',
                    failure: 'card-unavailable',
                });
            },
        });
        expect(record).toMatchObject({ verdict: 'failed', failureCode: 'device-observations-incomplete' });
        expect(record.observations.devices.map((row) => row.device)).toEqual(FAMILY);
        expect(record.observations.devices[3]).toMatchObject({ device: 'Crumbs', failure: 'card-unavailable' });
        expect(record.observations.devices.at(-1)).toMatchObject({ device: 'Crust', phase: 'focus-returned' });
    });

    it('rejects a driver that closes the original Proof instance without replacing it', async () => {
        const { options, env } = fixture();
        const record = await runEditorFamilyProof(options, env, {
            hostSupported: true,
            async drive(binary, observations) {
                await completeFamilyDrive(binary, observations);
                observations.lifecycle!.secondInstanceId = observations.lifecycle!.firstInstanceId;
            },
        });
        expect(record).toMatchObject({ verdict: 'failed', failureCode: 'lifecycle-observation-incomplete' });
    });

    it('refuses a previous attempt before launching the family driver', async () => {
        const { options, env } = fixture();
        const drive = vi.fn(completeFamilyDrive);
        const record = await runEditorFamilyProof(
            options,
            { ...env, GITHUB_RUN_ATTEMPT: '3' },
            {
                hostSupported: true,
                drive,
            }
        );
        expect(drive).not.toHaveBeenCalled();
        expect(record).toMatchObject({
            verdict: 'not-run',
            failureCode: 'build-receipt-run-mismatch',
            build: null,
        });
        expect(record.observations.devices.map((row) => row.phase)).toEqual(FAMILY.map(() => 'not-attempted'));
    });

    it('invalidates a completed family observation if the runner changes the packaged payload', async () => {
        const { options, env, asar } = fixture();
        const record = await runEditorFamilyProof(options, env, {
            hostSupported: true,
            async drive(binary, observations) {
                await completeFamilyDrive(binary, observations);
                writeFileSync(asar, 'changed during the proof');
            },
        });
        expect(record).toMatchObject({ verdict: 'failed', failureCode: 'bundle-changed' });
        expect(record.observations.devices).toHaveLength(13);
    });

    it('writes the family record and returns exit 2 through its scheduled CLI mode', () => {
        const { options, env } = fixture();
        const output = join(options.checkout, 'family.json');
        const script = fileURLToPath(new URL('../proveDesktopFermenter.ts', import.meta.url));
        const run = spawnSync(process.execPath, [script, '--family', '--receipt', options.receipt, '--json', output], {
            cwd: options.checkout,
            env: { ...process.env, ...env, GITHUB_SHA: '' },
            encoding: 'utf8',
        });
        expect(run.status).toBe(2);
        expect(run.stdout).toContain('Premium editor family packaged proof: not-run (invalid-run-identity).');
        const record = JSON.parse(readFileSync(output, 'utf8'));
        expect(record).toMatchObject({
            scope: 'packaged-premium-editor-mount-and-lifecycle',
            verdict: 'not-run',
            failureCode: 'invalid-run-identity',
        });
        expect(record.observations.devices.map(({ device }: { device: string }) => device)).toEqual(FAMILY);
    });
});

const completeWorkspaceDrive: EditorWorkspaceDrive = async (_binary, observations) => {
    for (const row of observations.stages) {
        row.outcome = 'passed';
    }
    const row = observations.stages.find(({ stage }) => stage === 'timeline-transport');
    if (!row) {
        throw new Error('missing timeline');
    }
    row.timeline = {
        samples: {
            before: 0,
            sought: 7,
            advancing: 7.5,
            advanced: 8,
            pauseClick: 8,
            paused: 8.1,
            pauseHold: 2,
            stopped: 0,
            stopHold: 2,
        },
        pauseCapture: { trusted: true, ageMs: 30, clickTimeMs: 1000 },
        nativePause: {
            before: {
                issuedAtMs: 980,
                answeredAtMs: 990,
                running: true,
                playing: true,
                engineId: '1',
                batchesApplied: 3,
                playheadFrame: 100,
            },
            lastPlaying: {
                issuedAtMs: 1001,
                answeredAtMs: 1002,
                running: true,
                playing: true,
                engineId: '1',
                batchesApplied: 3,
                playheadFrame: 200,
            },
            parked: {
                issuedAtMs: 1010,
                answeredAtMs: 1011,
                running: true,
                playing: false,
                engineId: '1',
                batchesApplied: 5,
                playheadFrame: 200,
            },
            advanceFrom: null,
            advanceTo: null,
            failure: null,
        },
        trackBefore: 'track-1',
        trackAfter: 'track-1',
        deviceBefore: 'device-1',
        deviceAfter: 'device-1',
    };
    observations.appQuit = true;
};

describe('packaged editor workspace proof', () => {
    it.each([
        [['Bars3.1.000', 'Bars3.1.000'], true],
        [['Bars2.4.240', 'Bars2.4.240'], false],
        [['Bars3.1.000', 'Bars3.1.001'], false],
        [['Bars3.1.000'], false],
    ] as const)('requires the expected beat throughout the hold window: %s', (values, expected) => {
        expect(heldReadingsMatch([...values], 8)).toBe(expected);
    });
    it('classifies prompt, late and overlapping native brackets from their bounds', async () => {
        const observations = freshWorkspaceObservations();
        await completeWorkspaceDrive('', observations);
        const timeline = observations.stages.find(({ stage }) => stage === 'timeline-transport')!.timeline!;
        const native = timeline.nativePause!;
        timeline.pauseCapture!.ageMs = 185;
        expect(nativePauseClassification(native, 1000)).toBe('prompt');
        native.parked!.answeredAtMs = 1125;
        expect(nativePauseClassification(native, 1000)).toBe('prompt');
        native.parked!.answeredAtMs = 1125.01;
        expect(nativePauseClassification(native, 1000)).toBe('inconclusive');
        native.parked!.answeredAtMs = 1130;
        expect(nativePauseClassification(native, 1000)).toBe('inconclusive');
        native.lastPlaying!.issuedAtMs = 1250;
        native.lastPlaying!.answeredAtMs = 1251;
        native.parked!.issuedAtMs = 1280;
        native.parked!.answeredAtMs = 1281;
        expect(nativePauseClassification(native, 1000)).toBe('inconclusive');
        native.advanceFrom = { ...native.lastPlaying!, playheadFrame: 100 };
        native.advanceTo = { ...native.lastPlaying!, issuedAtMs: 1260, answeredAtMs: 1261, playheadFrame: 100 };
        native.lastPlaying = structuredClone(native.advanceTo);
        expect(nativePauseClassification(native, 1000)).toBe('inconclusive');
        native.advanceTo.playheadFrame = 200;
        native.lastPlaying.playheadFrame = 200;
        expect(nativePauseClassification(native, 1000)).toBe('late');
        native.advanceFrom.issuedAtMs = 1125;
        native.advanceFrom.answeredAtMs = 1126;
        expect(nativePauseClassification(native, 1000)).toBe('inconclusive');
    });
    it('rejects passed stage flags when timeline evidence is missing', async () => {
        const { options, env } = fixture();
        const record = await runEditorWorkspaceProof(options, env, {
            hostSupported: true,
            async drive(binary, observations) {
                await completeWorkspaceDrive(binary, observations);
                const row = observations.stages.find(({ stage }) => stage === 'timeline-transport');
                if (!row) {
                    throw new Error('missing timeline');
                }
                delete row.timeline;
            },
        });
        expect(record.verdict).toBe('failed');
        expect(record.failureCode).toBe('workspace-observations-incomplete');
    });
    it.each([
        [
            'missing click capture',
            (timeline) => {
                delete timeline.pauseCapture;
            },
        ],
        [
            'untrusted click',
            (timeline) => {
                timeline.pauseCapture = { trusted: false, ageMs: 30, clickTimeMs: 1000 };
            },
        ],
        [
            'stale click readout',
            (timeline) => {
                timeline.pauseCapture = { trusted: true, ageMs: 125.01, clickTimeMs: 1000 };
            },
        ],
        [
            'missing click age',
            (timeline) => {
                timeline.pauseCapture = { trusted: true, ageMs: null, clickTimeMs: 1000 };
            },
        ],
        [
            'missing native bracket',
            (timeline) => {
                delete timeline.nativePause;
            },
        ],
        [
            'native zero engine',
            (timeline) => {
                timeline.nativePause!.before!.engineId = '0';
            },
        ],
        [
            'missing pre-click native roll',
            (timeline) => {
                timeline.nativePause!.before = null;
            },
        ],
        [
            'invalid native frame',
            (timeline) => {
                timeline.nativePause!.before!.playheadFrame = NaN;
            },
        ],
        [
            'overlapping serial polls',
            (timeline) => {
                timeline.nativePause!.lastPlaying!.issuedAtMs = 985;
            },
        ],
        [
            'different native engine',
            (timeline) => {
                timeline.nativePause!.parked!.engineId = '2';
            },
        ],
        [
            'native engine stopped',
            (timeline) => {
                timeline.nativePause!.parked!.running = false;
            },
        ],
        [
            'native batch did not advance',
            (timeline) => {
                timeline.nativePause!.parked!.batchesApplied = 3;
            },
        ],
        [
            'late native park',
            (timeline) => {
                timeline.nativePause!.lastPlaying!.issuedAtMs = 1250;
                timeline.nativePause!.lastPlaying!.answeredAtMs = 1251;
                timeline.nativePause!.parked!.issuedAtMs = 1260;
                timeline.nativePause!.parked!.answeredAtMs = 1261;
            },
        ],
        [
            'inconclusive native bracket',
            (timeline) => {
                timeline.nativePause!.parked!.answeredAtMs = 1130;
            },
        ],
        [
            'missing sample',
            (timeline) => {
                delete timeline.samples.advanced;
            },
        ],
        [
            'non-finite sample',
            (timeline) => {
                timeline.samples.before = NaN;
            },
        ],
        [
            'seek outside tolerance',
            (timeline) => {
                timeline.samples.sought = 7.03;
            },
        ],
        [
            'no seek',
            (timeline) => {
                timeline.samples.before = 7;
            },
        ],
        [
            'no first advance',
            (timeline) => {
                timeline.samples.advancing = 7.25;
            },
        ],
        [
            'no second advance',
            (timeline) => {
                timeline.samples.advanced = 7.75;
            },
        ],
        [
            'pause outside tolerance',
            (timeline) => {
                timeline.samples.paused = 8.3;
            },
        ],
        [
            'short pause hold',
            (timeline) => {
                timeline.samples.pauseHold = 1;
            },
        ],
        [
            'stop not zero',
            (timeline) => {
                timeline.samples.stopped = 1;
            },
        ],
        [
            'short stop hold',
            (timeline) => {
                timeline.samples.stopHold = 1;
            },
        ],
        [
            'changed track',
            (timeline) => {
                timeline.trackAfter = 'track-2';
            },
        ],
        [
            'changed device',
            (timeline) => {
                timeline.deviceAfter = 'device-2';
            },
        ],
        [
            'missing device',
            (timeline) => {
                delete timeline.deviceBefore;
            },
        ],
    ] satisfies [string, (timeline: NonNullable<WorkspaceObservation['timeline']>) => void][])(
        'rejects incomplete timeline evidence: %s',
        async (_name, change) => {
            const { options, env } = fixture();
            const record = await runEditorWorkspaceProof(options, env, {
                hostSupported: true,
                async drive(binary, observations) {
                    await completeWorkspaceDrive(binary, observations);
                    const timeline = observations.stages.find(({ stage }) => stage === 'timeline-transport')?.timeline;
                    if (!timeline) {
                        throw new Error('missing timeline');
                    }
                    change(timeline);
                },
            });
            expect(record).toMatchObject({ verdict: 'failed', failureCode: 'workspace-observations-incomplete' });
        }
    );
    it('keeps the first scale failure while admitting timeline in a fresh session', async () => {
        const visited: string[] = [];
        const observations = freshWorkspaceObservations();
        const scale = observations.stages.find(({ stage }) => stage === 'scale-refit')!;
        const timeline = observations.stages.find(({ stage }) => stage === 'timeline-transport')!;
        const result = await runWorkspaceGroups(
            async (name) => {
                visited.push(name);
                if (name === 'geometry') {
                    scale.outcome = 'failed';
                    await scaleStep(scale, 'close-click', async () => {
                        throw new Error('scale-refit');
                    });
                }
                if (name === 'timeline') {
                    timeline.outcome = 'passed';
                }
            },
            () => true
        );
        expect(visited).toEqual(['geometry', 'timeline', 'nested-escape', 'remove-instance']);
        expect(result).toBe(true);
        expect(scale).toMatchObject({
            outcome: 'failed',
            scaleSteps: [{ name: 'close-click', outcome: 'failed' }],
        });
        expect(timeline.outcome).toBe('passed');
    });
    it.each([
        ['BARS\n1\n.\n1\n.\n000', 0],
        ['Bars2.4.000', 7],
        ['Bars 3 . 2 . 240', 9.5],
        ['00:00:01.000', null],
        ['Bars1.5.000', null],
        ['Bars1.1.480', null],
        ['Bars0.1.000', null],
        ['Bars1.1.000garbage', null],
    ] as const)('reads the rendered musical display %s', (text, expected) => {
        expect(renderedPlayheadBeat(text)).toBe(expected);
    });

    it.each([
        { label: 'missing witness', clickReadout: null, paused: 8, verdict: 'failed' },
        { label: 'undefined witness', clickReadout: undefined, paused: 8, verdict: 'failed' },
        { label: 'malformed witness', clickReadout: 'unknown', paused: 8, verdict: 'failed' },
        { label: 'invalid tick witness', clickReadout: 'Bars3.1.480', paused: 8, verdict: 'failed' },
        { label: 'rewound click witness', clickReadout: 'Bars2.4.000', paused: 8, verdict: 'failed' },
        { label: 'reset to zero', clickReadout: 'Bars3.1.000', paused: 0, verdict: 'failed' },
        { label: 'rewind to seek', clickReadout: 'Bars3.1.000', paused: 7, verdict: 'failed' },
        { label: 'two-tick rewind', clickReadout: 'Bars3.1.000', paused: 8 - 2 / 480, verdict: 'failed' },
        { label: 'one-tick quantization', clickReadout: 'Bars3.1.000', paused: 8 - 1 / 480, verdict: 'proven' },
        { label: 'same displayed position', clickReadout: 'Bars3.1.000', paused: 8, verdict: 'proven' },
        { label: 'small forward jitter', clickReadout: 'BARS\n3\n.\n1\n.\n000', paused: 8.1, verdict: 'proven' },
        { label: 'quarter-beat cadence bound', clickReadout: 'Bars3.1.000', paused: 8.25, verdict: 'proven' },
        {
            label: 'one tick beyond cadence bound',
            clickReadout: 'Bars3.1.000',
            paused: 8 + 121 / 480,
            verdict: 'failed',
        },
        { label: 'forward jump eight to sixteen', clickReadout: 'Bars3.1.000', paused: 16, verdict: 'failed' },
        { label: 'advance before actual click', clickReadout: 'Bars3.2.000', paused: 9.1, verdict: 'proven' },
        {
            label: 'one-tick rewind from progressed click',
            clickReadout: 'Bars3.2.000',
            paused: 9 - 1 / 480,
            verdict: 'proven',
        },
        {
            label: 'two-tick rewind from progressed click',
            clickReadout: 'Bars3.2.000',
            paused: 9 - 2 / 480,
            verdict: 'failed',
        },
        {
            label: 'click two ticks behind latest advance with valid parking',
            clickReadout: 'Bars2.4.478',
            paused: 8,
            verdict: 'failed',
        },
        {
            label: 'cumulative one-tick rewinds exceed latest advance allowance',
            clickReadout: 'Bars2.4.479',
            paused: 8 - 2 / 480,
            verdict: 'failed',
        },
        { label: 'rewind from actual click', clickReadout: 'Bars3.2.000', paused: 8.25, verdict: 'failed' },
    ] as const)(
        'requires valid click-bound parking for $label before proof can be $verdict',
        async ({ clickReadout, paused, verdict }) => {
            const { options, env } = fixture();
            const record = await runEditorWorkspaceProof(options, env, {
                hostSupported: true,
                async drive(binary, observations) {
                    await completeWorkspaceDrive(binary, observations);
                    const row = observations.stages.find(({ stage }) => stage === 'timeline-transport');
                    if (!row) {
                        throw new Error('missing fixture stage');
                    }
                    row.outcome = 'failed';
                    row.values.push({ before: 0, sought: 7, advancing: 7.5, advanced: 8, paused });
                    if (!pausePreservesProgress(8, clickReadout, paused)) {
                        throw new Error('Pause did not park at its click position');
                    }
                    row.outcome = 'passed';
                },
            });
            expect(record.verdict).toBe(verdict);
            expect(record.failureCode).toBe(verdict === 'failed' ? 'driver-failed' : null);
            expect(record.observations.stages.find(({ stage }) => stage === 'timeline-transport')).toMatchObject({
                outcome: verdict === 'failed' ? 'failed' : 'passed',
                values: [{ before: 0, sought: 7, advancing: 7.5, advanced: 8, paused }],
            });
        }
    );

    it('reports launch-unavailable without teardown credit when all four isolated sessions refuse launch', async () => {
        const { options, env } = fixture();
        const launch = vi
            .spyOn(editorSession, 'launchEditorSession')
            .mockRejectedValue(new FermenterDriveError('launch-unavailable'));
        const quit = vi.spyOn(editorSession, 'quitEditorSession');
        try {
            const record = await runEditorWorkspaceProof(options, env, {
                hostSupported: true,
                drive: driveDesktopEditorWorkspace,
            });
            expect(launch).toHaveBeenCalledTimes(4);
            expect(quit).not.toHaveBeenCalled();
            expect(record).toMatchObject({
                verdict: 'not-run',
                failureCode: 'launch-unavailable',
                observations: { appQuit: false },
            });
            expect(record.observations.stages.filter(({ outcome }) => outcome === 'passed')).toEqual([]);
            expect(
                record.observations.stages.filter(({ outcome }) => outcome === 'failed').map(({ stage }) => stage)
            ).toEqual(['workspace-ready', 'timeline-transport', 'nested-escape', 'remove-instance']);
        } finally {
            launch.mockRestore();
            quit.mockRestore();
        }
    });

    it('refuses missing teardown even when every workspace observation passed', async () => {
        const { options, env } = fixture();
        const record = await runEditorWorkspaceProof(options, env, {
            hostSupported: true,
            async drive(binary, observations) {
                await completeWorkspaceDrive(binary, observations);
                observations.appQuit = false;
            },
        });
        expect(record).toMatchObject({ verdict: 'failed', failureCode: 'quit-failed' });
    });

    it('binds the separate complete workspace record to the frozen packaged build', async () => {
        const { options, env, receipt } = fixture();
        const record = await runEditorWorkspaceProof(options, env, {
            hostSupported: true,
            drive: completeWorkspaceDrive,
        });
        expect(record).toMatchObject({
            verdict: 'proven',
            failureCode: null,
            build: receipt,
            scope: 'packaged-premium-editor-workspace',
        });
        expect(record.observations.stages.map(({ stage, outcome }) => ({ stage, outcome }))).toEqual(
            WORKSPACE_STAGES.map((stage) => ({ stage, outcome: 'passed' }))
        );
    });

    it.each(['failed', 'not-reached'] as const)(
        'refuses a %s stage even after the driver returns normally',
        async (outcome) => {
            const { options, env } = fixture();
            const record = await runEditorWorkspaceProof(options, env, {
                hostSupported: true,
                async drive(binary, observations) {
                    await completeWorkspaceDrive(binary, observations);
                    const stage = observations.stages.find(({ stage }) => stage === 'title-drag');
                    if (!stage) {
                        throw new Error('missing fixture stage');
                    }
                    stage.outcome = outcome;
                },
            });
            expect(record.verdict).toBe('failed');
            expect(record.failureCode).toBe('workspace-observations-incomplete');
            expect(record.observations.stages[4]).toMatchObject({ stage: 'title-drag', outcome });
        }
    );

    it('retains passed, failed and unreached stages separately after an interrupted driver', async () => {
        const { options, env } = fixture();
        const record = await runEditorWorkspaceProof(options, env, {
            hostSupported: true,
            async drive(_binary, observations) {
                for (const row of observations.stages) {
                    if (row.stage === 'workspace-ready') {
                        row.outcome = 'passed';
                    }
                    if (row.stage === 'initial-placement') {
                        row.outcome = 'failed';
                    }
                }
                observations.appQuit = true;
                throw new Error('fixture observation failed');
            },
        });
        expect(record.verdict).toBe('failed');
        expect(record.failureCode).toBe('driver-failed');
        expect(record.observations.stages.map(({ outcome }) => outcome)).toEqual([
            'passed',
            'failed',
            ...WORKSPACE_STAGES.slice(2).map(() => 'not-reached'),
        ]);
    });

    it.each(['source', 'binary', 'payload'] as const)(
        'refuses post-observation %s drift after all stages pass',
        async (target) => {
            const { options, env, tracked, binary, asar } = fixture();
            const record = await runEditorWorkspaceProof(options, env, {
                hostSupported: true,
                async drive(executable, observations) {
                    await completeWorkspaceDrive(executable, observations);
                    const targets = { source: tracked, binary, payload: asar };
                    writeFileSync(targets[target], 'drifted fixture');
                },
            });
            expect(record.verdict).toBe('failed');
            expect(record.failureCode).toBe(target === 'source' ? 'checkout-changed' : 'bundle-changed');
        }
    );

    it('leaves every stage unreached when capture admission fails', async () => {
        const { options, env } = fixture();
        const drive = vi.fn(completeWorkspaceDrive);
        const record = await runEditorWorkspaceProof(
            options,
            { ...env, FERMENTER_CAPTURE_OUTCOME: 'failure' },
            { hostSupported: true, drive }
        );
        expect(record.verdict).toBe('not-run');
        expect(record.failureCode).toBe('build-receipt-unavailable-or-invalid');
        expect(drive).not.toHaveBeenCalled();
        expect(record.observations.stages.every(({ outcome }) => outcome === 'not-reached')).toBe(true);
    });

    it('writes only the workspace record for the workspace CLI mode on invalid admission', () => {
        const { options, env } = fixture();
        const output = join(options.checkout, 'workspace.json');
        const run = spawnSync(
            process.execPath,
            [
                fileURLToPath(new URL('../proveDesktopFermenter.ts', import.meta.url)),
                '--workspace',
                '--receipt',
                options.receipt,
                '--json',
                output,
            ],
            {
                cwd: options.checkout,
                env: { ...process.env, ...env, GITHUB_SHA: 'invalid' },
                encoding: 'utf8',
            }
        );
        expect(run.status).toBe(2);
        expect(run.stdout).toContain('Premium editor workspace packaged proof: not-run (invalid-run-identity).');
        const record = JSON.parse(readFileSync(output, 'utf8'));
        expect(record).toMatchObject({ verdict: 'not-run', scope: 'packaged-premium-editor-workspace' });
        expect(record.observations.stages).toHaveLength(WORKSPACE_STAGES.length);
    });
});

describe('bound Grand Boule reference tap startup', () => {
    async function startWitness(script: string, canonicalFailure = 'reference-continuity-invalid') {
        const { options, receipt, env } = fixture('1');
        const canonical = join(options.checkout, 'canonical.json');
        const canonicalBytes = JSON.stringify({
            schemaVersion: 1,
            scope: 'packaged-grand-boule-output-audition',
            expected: { sourceSha: env.GITHUB_SHA, runId: env.GITHUB_RUN_ID, runAttempt: env.GITHUB_RUN_ATTEMPT },
            build: receipt,
            verdict: 'failed',
            failureCode: canonicalFailure,
        });
        writeFileSync(canonical, canonicalBytes);
        const observe = vi.fn(async () => {});
        const compile = vi.fn((_checkout: string, directory: string) => {
            const helper = join(directory, 'tap-fixture');
            writeFileSync(helper, `#!/usr/bin/env node\n${script}\n`, { mode: 0o700 });
            return helper;
        });
        const page = {
            context: () => ({
                browser: () => ({
                    newBrowserCDPSession: async () => ({
                        send: async () => ({ processInfo: [{ type: 'browser', id: process.pid }] }),
                        detach: async () => {},
                    }),
                }),
            }),
        } as unknown as Page;
        const report = await runGrandBouleReferenceWitness(
            options,
            canonical,
            {
                ...env,
                RUNNER_ENVIRONMENT: 'github-hosted',
                GITHUB_EVENT_NAME: 'schedule',
                GITHUB_REF: 'refs/heads/main',
            },
            {
                hostSupported: true,
                compile,
                async drive(_binary, observations, _latency, witness) {
                    if (!witness) {
                        throw new Error('missing paired-reference observer');
                    }
                    await witness(page, observe);
                    observations.appQuit = true;
                },
            }
        );
        const output = join(options.checkout, 'witness.json');
        writeFinalJson(output, report);
        return { report, receipt, canonicalBytes, observe, compile, written: readFileSync(output, 'utf8') };
    }

    it.each([
        [3, 'process-or-device-validation'],
        [4, 'process-tap-creation'],
        [7, 'aggregate-creation'],
        [8, 'io-proc-start'],
        [19, 'child-failure'],
    ])('retains pre-ready exit %i and its startup stage in the bound receipt', async (code, startupFailure) => {
        const { report, receipt, canonicalBytes, observe, written } = await startWitness(`process.exit(${code});`);
        expectTypeOf(report.witness).toEqualTypeOf<Awaited<ReturnType<typeof captureReferencePair>> | null>();
        expectTypeOf(report.canonicalSha256).toEqualTypeOf<string | null>();
        expectTypeOf(report.unavailable).toEqualTypeOf<string | null>();
        expect(JSON.parse(written)).toMatchObject({
            scope: 'packaged-grand-boule-reference-witness',
            build: receipt,
            failureCode: null,
            canonicalSha256: createHash('sha256').update(canonicalBytes).digest('hex'),
            witness: { state: 'unavailable', reason: 'tap-admission', startupFailure },
            observations: { appQuit: true },
        });
        expect(report).not.toHaveProperty('verdict');
        expect(observe).not.toHaveBeenCalled();
    });

    it.each([
        {
            name: 'process tap stalls',
            output: 'stage 1\\nstage 2\\n',
            stage: 'process-tap-creation',
            trace: [],
        },
        {
            name: 'receiver stalls',
            output: 'stage 1\\nstage 2\\nstage 3\\nstage 4\\nstage 5\\n',
            stage: 'receiver-io-proc-start',
            trace: [],
        },
        {
            name: 'create stalls',
            stage: 'source-io-proc-start',
            output: 'stage 1\\nstage 2\\nstage 3\\nstage 4\\ntrace source-create entered 10\\n',
            trace: [{ operation: 'source-create', phase: 'entered', elapsedMs: 10 }],
        },
        {
            name: 'start stalls after creation',
            stage: 'source-io-proc-start',
            output: 'stage 1\\nstage 2\\nstage 3\\nstage 4\\ntrace source-create entered 10\\ntrace source-create returned 11 0\\ntrace source-start entered 12\\n',
            trace: [
                { operation: 'source-create', phase: 'entered', elapsedMs: 10 },
                { operation: 'source-create', phase: 'returned', elapsedMs: 11, status: 0 },
                { operation: 'source-start', phase: 'entered', elapsedMs: 12 },
            ],
        },
        {
            name: 'cleanup stalls after source failure',
            stage: 'source-io-proc-start',
            output: 'stage 1\\nstage 2\\nstage 3\\nstage 4\\ntrace source-create entered 10\\ntrace source-create returned 11 -50\\ntrace aggregate-destroy entered 12\\n',
            trace: [
                { operation: 'source-create', phase: 'entered', elapsedMs: 10 },
                { operation: 'source-create', phase: 'returned', elapsedMs: 11, status: -50 },
                { operation: 'aggregate-destroy', phase: 'entered', elapsedMs: 12 },
            ],
        },
    ])(
        'freezes the pre-ready timeout when $name',
        async ({ output, stage, trace }) => {
            const { report, receipt, canonicalBytes, observe, written } = await startWitness(`
            const output = '${output}';
            process.stdout.write(output.slice(0, 7));
            setTimeout(() => {
                process.stdout.write(output.slice(7));
                process.stdout.write('trace source-start returned 13');
            }, 20);
            process.on('SIGTERM', () => {
                process.stdout.write(' 0\\nready\\n', () => process.exit(0));
            });
            setInterval(() => {}, 1000);
        `);
            expect(report.build).toEqual(receipt);
            expect(JSON.parse(written)).toMatchObject({
                build: receipt,
                canonicalSha256: createHash('sha256').update(canonicalBytes).digest('hex'),
                witness: {
                    state: 'unavailable',
                    reason: 'tap-admission',
                    startupFailure: 'timeout',
                    lastStartupStage: stage,
                    startupTrace: trace,
                },
            });
            expect(observe).not.toHaveBeenCalled();
        },
        25_000
    );

    it('retains source and cleanup statuses on a pre-ready exit and ignores malformed records', async () => {
        const { report, observe } = await startWitness(`
            process.stdout.write('stage 1\\nstage 2\\nstage 3\\nstage 4\\ntrace source-create entered 1\\ntrace source-create returned 2 0\\ntrace source-start entered 3\\ntrace source-start returned 4 -50\\ntrace source-destroy entered 5\\ntrace source-destroy returned 6 -7\\ntrace source-start entered 5 0\\ntrace source-start returned 6\\ntrace unknown returned 7 0\\nnot ready\\n');
            process.exitCode = 6;
        `);
        expect(report.witness).toEqual({
            state: 'unavailable',
            reason: 'tap-admission',
            startupFailure: 'child-failure',
            startupTrace: [
                { operation: 'source-create', phase: 'entered', elapsedMs: 1 },
                { operation: 'source-create', phase: 'returned', elapsedMs: 2, status: 0 },
                { operation: 'source-start', phase: 'entered', elapsedMs: 3 },
                { operation: 'source-start', phase: 'returned', elapsedMs: 4, status: -50 },
                { operation: 'source-destroy', phase: 'entered', elapsedMs: 5 },
                { operation: 'source-destroy', phase: 'returned', elapsedMs: 6, status: -7 },
            ],
        });
        expect(observe).not.toHaveBeenCalled();
    });

    it('starts observation after ready and preserves the existing abnormal-exit result', async () => {
        const { report, receipt, observe } = await startWitness(
            "process.stdout.write('stage 1\\nstage 2\\nstage 3\\nstage 4\\nstage 5\\nready\\n'); setInterval(() => {}, 1000);"
        );
        expect(report.build).toEqual(receipt);
        expect(report.witness).toEqual({ state: 'unavailable', reason: 'tap-exit' });
        expect(observe).toHaveBeenCalledExactlyOnceWith();
    });

    it('reads both capture files after a ready helper exits cleanly', async () => {
        const { report, receipt, observe } = await startWitness(`
            const { writeFileSync } = require('node:fs');
            process.on('SIGTERM', () => {
                writeFileSync(process.argv[4], 'fixture source');
                writeFileSync(process.argv[5], 'fixture input');
                process.exit(0);
            });
            process.stdout.write('ready\\n');
            setInterval(() => {}, 1000);
        `);
        expect(report.build).toEqual(receipt);
        expect(report.witness).toMatchObject({
            state: 'measured',
            pair: { status: 'inconclusive', reason: 'records-incomplete' },
        });
        expect(observe).toHaveBeenCalledExactlyOnceWith();
    });

    it('preserves canonical failure admission before compiling or starting a helper', async () => {
        const { report, receipt, compile, observe } = await startWitness('process.exit(3);', 'driver-failed');
        expect(report).toMatchObject({
            build: receipt,
            unavailable: 'canonical-reference-failure-unavailable',
            canonicalSha256: null,
            witness: null,
        });
        expect(compile).not.toHaveBeenCalled();
        expect(observe).not.toHaveBeenCalled();
    });
});

describe('bound Grand Boule audition record', () => {
    it.each([
        { unavailable: null, message: 'unexpected decoder failure' },
        { unavailable: 'capture-window-stale', message: 'unexpected decoder failure' },
        { unavailable: 'capture-window-stale', message: 'capture-window-stale' },
    ])(
        'keeps an unexpected admitted driver error failed with unavailable=$unavailable and message=$message',
        async ({ unavailable, message }) => {
            const { options, env } = fixture();
            const error = new Error(message, { cause: new Error('private observer detail') });
            const record = await runGrandBouleAuditionProof(options, env, {
                hostSupported: true,
                async drive(_binary, observations) {
                    observations.input = 'BlackHole 2ch';
                    observations.output = 'BlackHole 2ch';
                    observations.appQuit = true;
                    observations.unavailable = unavailable;
                    throw error;
                },
            });
            expect(record).toMatchObject({
                verdict: 'failed',
                failureCode: 'driver-failed',
                scope: 'packaged-grand-boule-output-audition',
                observations: { unavailable, quiet: null, trials: [], appQuit: true },
                build: { sourceSha: env.GITHUB_SHA, runId: env.GITHUB_RUN_ID, runAttempt: env.GITHUB_RUN_ATTEMPT },
            });
            expect(JSON.stringify(record)).not.toContain('unexpected decoder failure');
            expect(JSON.stringify(record)).not.toContain('private observer detail');
        }
    );

    const stalledPlayheadRead = {
        rawText: 'Bars1.1.000',
        textTruncated: false,
        parsedBeat: 0,
        sentNodeMs: 103,
        receivedNodeMs: 105,
        rendererMs: 128,
        documentTimelineMs: 127,
    };
    it.each([
        {
            operation: 'check-scheduled-a3',
            trial: 'held',
            error: 'assertion',
            signal: { measured: 0, threshold: 0.00001 },
        },
        {
            operation: 'advance-playhead',
            trial: 'held',
            error: 'assertion',
            signal: null,
            restartClock: 'advancing',
            playheadWait: {
                reads: 2,
                changeCount: 0,
                first: stalledPlayheadRead,
                last: {
                    ...stalledPlayheadRead,
                    sentNodeMs: 155,
                    receivedNodeMs: 157,
                    rendererMs: 180,
                    documentTimelineMs: 177,
                },
                changes: [],
            },
        },
    ] satisfies NonNullable<AuditionObservations['operationFailure']>[])(
        'retains $operation on an admitted failed report with the exact build binding',
        async (operationFailure) => {
            const { options, env, receipt } = fixture();
            const record = await runGrandBouleAuditionProof(options, env, {
                hostSupported: true,
                async drive(_binary, observations) {
                    observations.operationFailure = operationFailure;
                    observations.appQuit = true;
                    throw new Error('private driver detail');
                },
            });
            const json = JSON.stringify(record);
            expect(JSON.parse(json)).toMatchObject({
                verdict: 'failed',
                failureCode: 'driver-failed',
                scope: 'packaged-grand-boule-output-audition',
                observations: { operationFailure, unavailable: null, appQuit: true },
            });
            expect(record.build).toEqual(receipt);
            expect(json).not.toContain('private driver detail');
        }
    );
    it('keeps a typed thrown capture rejection as unavailable after teardown', async () => {
        const { options, env } = fixture();
        const record = await runGrandBouleAuditionProof(options, env, {
            hostSupported: true,
            async drive(_binary, observations) {
                observations.unavailable = 'capture-window-stale';
                observations.appQuit = true;
                throw new CaptureReadError('capture-window-stale');
            },
        });
        expect(record).toMatchObject({
            verdict: 'not-run',
            failureCode: 'capture-unavailable',
            observations: { unavailable: 'capture-window-stale', quiet: null, trials: [], appQuit: true },
        });
    });
    it('retains an unavailable capture with the admitted build and source identity', async () => {
        const { options, env } = fixture();
        const record = await runGrandBouleAuditionProof(options, env, {
            hostSupported: true,
            async drive(_binary, o) {
                o.unavailable = 'capture-window-stale';
                o.appQuit = true;
            },
        });
        expect(record).toMatchObject({
            verdict: 'not-run',
            failureCode: 'capture-unavailable',
            scope: 'packaged-grand-boule-output-audition',
            observations: { operationFailure: null, unavailable: 'capture-window-stale' },
            build: { sourceSha: env.GITHUB_SHA, runId: env.GITHUB_RUN_ID, runAttempt: env.GITHUB_RUN_ATTEMPT },
        });
    });
    it('refuses a foreign receipt without invoking the audition', async () => {
        const { options, env } = fixture();
        const drive = vi.fn();
        const record = await runGrandBouleAuditionProof(
            options,
            { ...env, GITHUB_RUN_ATTEMPT: '3' },
            { hostSupported: true, drive }
        );
        expect(record.failureCode).toBe('build-receipt-run-mismatch');
        expect(drive).not.toHaveBeenCalled();
    });
});

const bufferArms = ['held', 'release', 'close'] as const;

function bufferObservation(frames: number): AuditionObservations {
    const sampleRate = 48000;
    const tone = (firstFrame: number, length: number, a3: number, c4: number) => ({
        firstFrame,
        endFrame: firstFrame + length,
        sampleRate,
        values: Array.from({ length }, (_, index) => {
            const time = (firstFrame + index) / sampleRate;
            return a3 * Math.sin(2 * Math.PI * 220 * time) + c4 * Math.sin(2 * Math.PI * 261.625565 * time);
        }),
    });
    return {
        ...freshAuditionObservations(),
        input: 'BlackHole 2ch',
        output: 'BlackHole 2ch',
        trackId: 'grand-boule-track',
        referenceTrackId: '220hz-track',
        deviceId: 'grand-boule',
        appQuit: true,
        quiet: measureSignalWindow(tone(0, 32768, 0, 0)),
        trials: bufferArms.map((kind) => {
            const actionFrame = 70144;
            const late = tone(69632, 98304, 0.02, kind === 'held' ? 0.002 : 0);
            return {
                kind,
                pressFrame: 32768,
                scheduled: measureSignalWindow(tone(0, 32768, 0.02, 0)),
                positive: measureSignalWindow(tone(36864, 32768, 0.02, 0.02)),
                late: measureSignalWindow(late),
                early: measureEarlyPreview(late, actionFrame),
                coverage: measurePreviewCoverage(late),
                referencePhase: measureReferencePhase(late),
                actionFrame,
                nativeCarrier: true,
                advancing: true,
            };
        }),
        receiverIntegrity: bufferArms.map((kind, index) => ({
            kind,
            status: 'complete',
            reason: null,
            events: 800,
            peakBufferUsage: 0.3,
            onData: 300,
            provideInput: 300,
            fifoFull: 0,
            underruns: 0,
            upstream: {
                status: 'complete',
                rendererClock: { pid: 1, tid: 2, rendererMs: index * 8000, traceUs: index * 8_000_000 },
                captureCallbacks: 100,
                captureBlockSizes: [{ frames, callbacks: 100 }],
                captureBlockSizesOmitted: 0,
                faultCount: 0,
                faults: [],
            },
        })),
    };
}

async function comparisonFixture(attempt = '1') {
    const { options, env, tracked } = fixture(attempt);
    const scheduled = {
        ...env,
        RUNNER_ENVIRONMENT: 'github-hosted',
        GITHUB_EVENT_NAME: 'schedule',
        GITHUB_REF: 'refs/heads/main',
    };
    const baseline = join(options.checkout, 'canonical-audition.json');
    const observations = bufferObservation(128);
    observations.trials[1]!.referencePhase = null;
    const canonical = await runGrandBouleAuditionProof(options, env, {
        hostSupported: true,
        async drive(_binary, o) {
            Object.assign(o, observations);
        },
    });
    expect(canonical).toMatchObject({
        scope: 'packaged-grand-boule-output-audition',
        verdict: 'failed',
        failureCode: 'reference-continuity-invalid',
    });
    expect(canonical).not.toHaveProperty('requestedReceiverSink');
    writeFileSync(baseline, JSON.stringify(canonical));
    return { options: { ...options, baseline }, scheduled, canonical, tracked };
}

describe('scheduled BlackHole buffer comparison', () => {
    it('writes the standalone diagnostic on refused admission and refuses to write it at the baseline path', () => {
        const { options, env } = fixture();
        const script = fileURLToPath(new URL('../compareDesktopGrandBouleBuffer.ts', import.meta.url));
        const baseline = join(options.checkout, 'canonical-audition.json');
        const diagnostic = join(options.checkout, 'buffer-comparison.json');
        const run = (output: string) =>
            spawnSync(
                process.execPath,
                [script, '--baseline', baseline, '--receipt', options.receipt, '--json', output],
                {
                    cwd: options.checkout,
                    env: { ...process.env, ...env, GITHUB_SHA: 'invalid' },
                    encoding: 'utf8',
                }
            );

        expect(run(baseline).status).toBe(2);
        expect(() => readFileSync(baseline)).toThrow();

        const result = run(diagnostic);
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('Grand Boule buffer comparison: inconclusive.');
        const record: unknown = JSON.parse(readFileSync(diagnostic, 'utf8'));
        expect(record).toMatchObject({
            diagnostic: 'inconclusive',
            scope: 'packaged-grand-boule-buffer-comparison',
            requestedReceiverSink: 'none',
            audition: { verdict: 'not-run', failureCode: 'invalid-run-identity', build: null },
        });
        expect(record).not.toHaveProperty('verdict');
        expect(() => readFileSync(baseline)).toThrow();
    });

    it.each([
        ['self-hosted', 'schedule', 'refs/heads/main', '1'],
        ['github-hosted', 'workflow_dispatch', 'refs/heads/main', '1'],
        ['github-hosted', 'schedule', 'refs/heads/other', '1'],
        ['github-hosted', 'schedule', 'refs/heads/main', '2'],
    ])('refuses runner=%s event=%s ref=%s attempt=%s before launch', async (host, event, ref, attempt) => {
        const { options, scheduled } = await comparisonFixture(attempt);
        const drive = vi.fn();
        const result = await runGrandBouleBufferComparison(
            options,
            { ...scheduled, RUNNER_ENVIRONMENT: host, GITHUB_EVENT_NAME: event, GITHUB_REF: ref },
            { hostSupported: true, drive }
        );
        expect(result).toMatchObject({
            diagnostic: 'inconclusive',
            audition: { verdict: 'not-run', failureCode: 'buffer-comparison-not-scheduled-hosted-main' },
        });
        expect(drive).not.toHaveBeenCalled();
    });

    it.each(['scope', 'schema', 'expected-run', 'build-source', 'executable-digest', 'payload-digest', 'quit'])(
        'rejects a baseline with foreign %s before launch',
        async (kind) => {
            const { options, scheduled, canonical } = await comparisonFixture();
            const build = canonical.build!;
            const changes = {
                scope: { scope: 'packaged-grand-boule-buffer-comparison' },
                schema: { schemaVersion: 2 },
                'expected-run': { expected: { ...canonical.expected, runId: '4321' } },
                'build-source': { build: { ...build, sourceSha: 'a'.repeat(40) } },
                'executable-digest': { build: { ...build, executableSha256: 'a'.repeat(64) } },
                'payload-digest': { build: { ...build, payloadSha256: 'a'.repeat(64) } },
                quit: { observations: { ...canonical.observations, appQuit: false } },
            };
            writeFileSync(options.baseline, JSON.stringify({ ...canonical, ...changes[kind as keyof typeof changes] }));
            const drive = vi.fn();
            const result = await runGrandBouleBufferComparison(options, scheduled, { hostSupported: true, drive });
            expect(result).toMatchObject({
                diagnostic: 'inconclusive',
                baselineSha256: null,
                audition: { verdict: 'not-run', failureCode: 'buffer-comparison-baseline-invalid' },
            });
            expect(drive).not.toHaveBeenCalled();
        }
    );

    it('does not launch a second app when the canonical buffer measurement is incomplete', async () => {
        const { options, scheduled, canonical } = await comparisonFixture();
        canonical.observations.receiverIntegrity.pop();
        writeFileSync(options.baseline, JSON.stringify(canonical));
        const drive = vi.fn();
        const result = await runGrandBouleBufferComparison(options, scheduled, { hostSupported: true, drive });
        expect(result).toMatchObject({
            diagnostic: 'inconclusive',
            audition: { verdict: 'not-run', failureCode: 'buffer-comparison-baseline-unmeasured' },
        });
        expect(drive).not.toHaveBeenCalled();
    });

    it.each([
        { change: 'larger buffer', diagnostic: 'improved-in-this-pair', verdict: 'proven', code: null },
        { change: 'unchanged', diagnostic: 'inconclusive', verdict: 'proven', code: null },
        { change: '256 frames', diagnostic: 'inconclusive', verdict: 'proven', code: null },
        { change: 'mixed', diagnostic: 'inconclusive', verdict: 'proven', code: null },
        { change: 'omitted', diagnostic: 'inconclusive', verdict: 'proven', code: null },
        { change: 'wrong callback total', diagnostic: 'inconclusive', verdict: 'proven', code: null },
        {
            change: 'same failure',
            diagnostic: 'failure-reproduced',
            verdict: 'failed',
            code: 'reference-continuity-invalid',
        },
        {
            change: 'different failure',
            diagnostic: 'inconclusive',
            verdict: 'failed',
            code: 'receiver-integrity-invalid',
        },
        { change: 'changed checkout', diagnostic: 'inconclusive', verdict: 'failed', code: 'checkout-changed' },
    ])(
        'records $change as $diagnostic while retaining the strict B verdict',
        async ({ change, diagnostic, verdict, code }) => {
            const { options, scheduled, canonical, tracked } = await comparisonFixture();
            const bytes = readFileSync(options.baseline);
            const observations = bufferObservation(change === 'unchanged' ? 128 : 512);
            const trace = observations.receiverIntegrity[1]!.upstream!;
            if (change === '256 frames') {
                for (const arm of observations.receiverIntegrity) {
                    arm.upstream!.captureBlockSizes[0]!.frames = 256;
                }
            } else if (change === 'mixed') {
                trace.captureBlockSizes = [
                    { frames: 512, callbacks: 99 },
                    { frames: 128, callbacks: 1 },
                ];
            } else if (change === 'omitted') {
                trace.captureBlockSizesOmitted = 1;
            } else if (change === 'wrong callback total') {
                trace.captureBlockSizes[0]!.callbacks = 99;
            } else if (change === 'same failure') {
                observations.trials[1]!.referencePhase = null;
            } else if (change === 'different failure') {
                observations.receiverIntegrity[1]!.underruns = 1;
            }
            const drive = vi.fn(async (_binary: string, o: AuditionObservations) => {
                Object.assign(o, observations);
                if (change === 'changed checkout') {
                    writeFileSync(tracked, 'changed after drive');
                }
            });
            const result = await runGrandBouleBufferComparison(options, scheduled, { hostSupported: true, drive });
            expect(result).toMatchObject({
                scope: 'packaged-grand-boule-buffer-comparison',
                requestedFrames: 512,
                requestedReceiverSink: 'none',
                sampleRate: 48000,
                diagnostic,
                baselineSha256: createHash('sha256').update(bytes).digest('hex'),
                audition: { verdict, failureCode: code, build: canonical.build, observations },
            });
            expect(result).not.toHaveProperty('verdict');
            expect(drive).toHaveBeenCalledExactlyOnceWith(
                join(options.app, 'Contents/MacOS/Sourdaw'),
                expect.any(Object)
            );
            expect(readFileSync(options.baseline)).toEqual(bytes);
        }
    );
});
