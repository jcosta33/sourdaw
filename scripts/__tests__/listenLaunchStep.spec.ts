import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { launchApp, quitApp, type AppSession } from '../listening/runner/launchApp.ts';
import { createLiveWiring, type LiveWiring } from '../listening/runner/liveSessionWiring.ts';
import { acquireLock } from '../listening/runner/lockFile.ts';
import { runScenarioFile } from '../listening/runner/runScenario.ts';

import type { RunRecord } from '../listening/runner/runRecord.ts';

// Every host seam `runScenarioFile` reaches is mocked in its defining module. The wiring is a
// double too, so the real pending-restore record path it is handed is never opened.
vi.mock('../listening/runner/liveSessionWiring.ts', () => ({ createLiveWiring: vi.fn() }));
vi.mock('../listening/runner/launchApp.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../listening/runner/launchApp.ts')>()),
    launchApp: vi.fn(),
    quitApp: vi.fn(),
}));
vi.mock('../listening/runner/lockFile.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../listening/runner/lockFile.ts')>()),
    acquireLock: vi.fn(),
}));
vi.mock('../listening/runner/audioDevices.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../listening/runner/audioDevices.ts')>()),
    snapshotDevices: vi.fn(() => ({ output: 'BlackHole 2ch', input: 'Built-in Microphone' })),
}));
vi.mock('../listening/runner/registryVerification.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../listening/runner/registryVerification.ts')>()),
    realLocations: vi.fn(() => []),
    snapshotLocations: vi.fn(() => []),
}));
vi.mock('../listening/runner/outputGuard.ts', () => ({
    watchOutput: vi.fn(() => ({ assertHeld: () => undefined, stop: () => undefined })),
}));
vi.mock('../listening/runner/appProcessTree.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../listening/runner/appProcessTree.ts')>()),
    stopLaunchedApp: vi.fn(() => ({ root: 4242, members: [4242], survivors: [], confirmed: true, error: null })),
}));
vi.mock('../listening/runner/buildInputs.ts', () => ({
    laneRoot: vi.fn(() => process.cwd()),
    collectBuildInputs: vi.fn(() => []),
}));
vi.mock('../listening/runner/appStartup.ts', () => ({ openTemplateFixture: vi.fn() }));
vi.mock('../listening/runner/stepRunner.ts', () => ({ executeSteps: vi.fn() }));
vi.mock('../listening/runner/analysisStage.ts', () => ({ analyzeCaptures: vi.fn() }));

const SCENARIO = resolve('scripts/listening/scenarios/concrete-pulse-loop-seam.json');

describe('the launch step of a live run (#8651)', () => {
    const state = { out: '' };

    beforeEach(() => {
        state.out = mkdtempSync(join(tmpdir(), 'listen-launch-step-'));
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.resetAllMocks();
        rmSync(state.out, { recursive: true, force: true });
    });

    it('marks the launch as started before the app launch begins and records only the pid', async () => {
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const emergency: LiveWiring['emergency'] = {
            snapshot: { output: 'Built-in Speakers', input: 'Built-in Microphone' },
            appPid: null,
            launchStarted: false,
            lock: null,
        };
        vi.mocked(createLiveWiring).mockReturnValue({
            emergency,
            removeHandlers: () => undefined,
            arm: () => undefined,
            onAppPid: (pid) => {
                emergency.appPid = pid;
            },
            settle: () => undefined,
        });
        vi.mocked(acquireLock).mockReturnValue({ path: 'lock', tookOverStale: null, release: () => undefined });
        const startedAtLaunch: boolean[] = [];
        vi.mocked(launchApp).mockImplementation((_lane, scopeRoot, _tmpdir, onSpawned) => {
            startedAtLaunch.push(emergency.launchStarted);
            onSpawned(4242);
            // The session holds live handles; a circular one could not be written to run.json.
            const handle: Record<string, unknown> = {};
            handle.self = handle;
            const session = { app: handle, page: handle, pid: 4242, scopeRoot, droppedEnv: [] };
            return Promise.resolve(session as unknown as AppSession);
        });
        vi.mocked(quitApp).mockResolvedValue({ closedGracefully: true, exited: true, killed: false, error: null });

        const outcome = await runScenarioFile(SCENARIO, state.out);

        expect(startedAtLaunch).toEqual([true]);
        const written: RunRecord = JSON.parse(readFileSync(join(outcome.runDir ?? '', 'run.json'), 'utf8'));
        expect(written.steps[0]).toMatchObject({ kind: 'launch', error: null });
        expect(written.steps[0]?.detail).toEqual({ pid: 4242 });
    });
});
