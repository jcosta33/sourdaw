import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { analyzeCaptures } from '../listening/runner/analysisStage.ts';
import { stopLaunchedApp } from '../listening/runner/appProcessTree.ts';
import { setDefaultOutput } from '../listening/runner/audioDevices.ts';
import { launchApp, quitApp, type AppSession } from '../listening/runner/launchApp.ts';
import { createLiveWiring, type LiveWiring } from '../listening/runner/liveSessionWiring.ts';
import { acquireLock, LockRefusal } from '../listening/runner/lockFile.ts';
import { watchOutput } from '../listening/runner/outputGuard.ts';
import { LIVE_CAPTURE_RESTORE, readPendingRestore } from '../listening/runner/pendingRestore.ts';
import { realLocations } from '../listening/runner/registryVerification.ts';
import { runScenarioFile } from '../listening/runner/runScenario.ts';
import { executeSteps } from '../listening/runner/stepRunner.ts';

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
    setDefaultOutput: vi.fn(),
    readDefaultDevice: vi.fn(() => 'BlackHole 2ch'),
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
const RESTORED = { ok: true, readBack: 'Built-in Speakers', error: null };

function readRunRecord(runDir: string): RunRecord {
    return JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'));
}

/** What the launch double resolves to once it has reported its pid. */
function launchedSession(scopeRoot: string): Promise<AppSession> {
    // The session holds live handles; a circular one could not be written to the run record.
    const handle: Record<string, unknown> = {};
    handle.self = handle;
    const session = { app: handle, page: handle, pid: 4242, scopeRoot, droppedEnv: [] };
    return Promise.resolve(session as unknown as AppSession);
}

describe('a live run through runScenarioFile (#8651)', () => {
    const state: { out: string; runDir: string; emergency: LiveWiring['emergency'] } = {
        out: '',
        runDir: '',
        emergency: {
            snapshot: { output: '', input: '' },
            appPid: null,
            launchStarted: false,
            known: new Map(),
            lock: null,
        },
    };

    beforeEach(() => {
        state.out = mkdtempSync(join(tmpdir(), 'listen-run-scenario-'));
        const emergency: LiveWiring['emergency'] = {
            snapshot: { output: 'Built-in Speakers', input: 'Built-in Microphone' },
            appPid: null,
            launchStarted: false,
            known: new Map(),
            lock: null,
        };
        state.emergency = emergency;
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        vi.mocked(createLiveWiring).mockImplementation(({ record, runDir }) => {
            state.runDir = runDir;
            return {
                emergency,
                removeHandlers: () => undefined,
                saveSurvivors: () => undefined,
                arm: () => undefined,
                onAppPid: (pid) => {
                    emergency.appPid = pid;
                },
                settle: () => {
                    record.deviceRestore = RESTORED;
                    record.outputHeld = false;
                },
            };
        });
        vi.mocked(acquireLock).mockReturnValue({ path: 'lock', tookOverStale: null, release: () => undefined });
        vi.mocked(launchApp).mockImplementation((_lane, scopeRoot, _tmpdir, onSpawned) => {
            onSpawned(4242);
            return launchedSession(scopeRoot);
        });
        vi.mocked(quitApp).mockResolvedValue({ closedGracefully: true, exited: true, killed: false, error: null });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.resetAllMocks();
        rmSync(state.out, { recursive: true, force: true });
    });

    it('records the launch step before the app launch begins, marked as started, and keeps only the pid', async () => {
        const startedAtLaunch: boolean[] = [];
        const onDiskAtLaunch: RunRecord['steps'][number][] = [];
        vi.mocked(launchApp).mockImplementation((_lane, scopeRoot, _tmpdir, onSpawned) => {
            startedAtLaunch.push(state.emergency.launchStarted);
            onDiskAtLaunch.push(...readRunRecord(state.runDir).steps);
            onSpawned(4242);
            return launchedSession(scopeRoot);
        });

        const outcome = await runScenarioFile(SCENARIO, state.out);

        expect(startedAtLaunch).toEqual([true]);
        expect(onDiskAtLaunch[0]).toMatchObject({ kind: 'launch', finishedAt: null });
        const written = readRunRecord(outcome.runDir ?? '');
        expect(written.steps[0]).toMatchObject({ kind: 'launch', error: null });
        expect(written.steps[0]?.detail).toEqual({ pid: 4242 });
    });

    it('saves the survivors of an unconfirmed watchdog trip in the pending-restore record (#8965)', async () => {
        const restorePath = join(state.out, 'restore.json');
        const { createLiveWiring: realWiring } = await vi.importActual<
            typeof import('../listening/runner/liveSessionWiring.ts')
        >('../listening/runner/liveSessionWiring.ts');
        // The real wiring over fakes, its record in the temp directory.
        vi.mocked(createLiveWiring).mockImplementation((init) =>
            realWiring(
                { ...init, restorePath },
                {
                    prepare: () => ({ output: 'Built-in Speakers', input: 'Built-in Microphone' }),
                    install: () => () => undefined,
                    switchOutput: (name) => name,
                    restore: () => RESTORED,
                    hold: () => ({ ok: true, readBack: 'BlackHole 2ch', error: null }),
                    log: () => undefined,
                }
            )
        );
        vi.mocked(stopLaunchedApp).mockImplementationOnce((launched) => {
            launched.known.set(4243, 'Tue Dec 22 10:00:00 2026');
            return { root: 4242, members: [4242, 4243], survivors: [4243], confirmed: false, error: null };
        });
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const atTrip: unknown[] = [];
        vi.mocked(executeSteps).mockImplementation(() => {
            vi.mocked(watchOutput).mock.calls[0]?.[0]('Built-in Speakers');
            atTrip.push(readPendingRestore(restorePath));
            return Promise.resolve();
        });

        await runScenarioFile(SCENARIO, state.out);

        expect(atTrip).toEqual([
            expect.objectContaining({
                kind: 'pending',
                pending: expect.objectContaining({
                    survivors: [{ pid: 4243, start: 'Tue Dec 22 10:00:00 2026' }],
                }),
            }),
        ]);
    });

    it('hands the wiring the host record path and the lane main script, and arms it before the launch', async () => {
        const order: string[] = [];
        const wire = vi.mocked(createLiveWiring).getMockImplementation();
        vi.mocked(createLiveWiring).mockImplementation((init) => ({
            ...wire!(init),
            arm: () => {
                order.push('arm');
            },
        }));
        vi.mocked(launchApp).mockImplementation((_lane, scopeRoot, _tmpdir, onSpawned) => {
            order.push('launch');
            onSpawned(4242);
            return launchedSession(scopeRoot);
        });

        await runScenarioFile(SCENARIO, state.out);

        expect(order).toEqual(['arm', 'launch']);
        expect(createLiveWiring).toHaveBeenCalledWith(
            expect.objectContaining({
                restorePath: LIVE_CAPTURE_RESTORE,
                // `laneRoot` is doubled as the working directory.
                appMarker: join(process.cwd(), 'electron', 'out', 'main.js'),
            })
        );
    });

    it('has the settled output in run.json before analysis starts', async () => {
        const onDiskAtAnalysis: RunRecord[] = [];
        vi.mocked(analyzeCaptures).mockImplementation((runDir) => {
            onDiskAtAnalysis.push(readRunRecord(runDir));
        });

        await runScenarioFile(SCENARIO, state.out);

        expect(onDiskAtAnalysis).toHaveLength(1);
        expect(onDiskAtAnalysis[0]).toMatchObject({
            outputHeld: false,
            deviceRestore: RESTORED,
            appTree: { confirmed: true },
            finishedAt: null,
        });
    });

    it('still analyzes, and only reports it, when run.json cannot be written before analysis', async () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const wire = vi.mocked(createLiveWiring).getMockImplementation();
        vi.mocked(createLiveWiring).mockImplementation((init) => {
            const wiring = wire!(init);
            return {
                ...wiring,
                settle: (tree) => {
                    wiring.settle(tree);
                    // A directory in the record's place makes the write after the settle throw.
                    const path = join(init.runDir, 'run.json');
                    rmSync(path);
                    mkdirSync(path);
                },
            };
        });
        vi.mocked(analyzeCaptures).mockImplementation((runDir) => {
            rmSync(join(runDir, 'run.json'), { recursive: true });
        });

        const outcome = await runScenarioFile(SCENARIO, state.out);

        expect(analyzeCaptures).toHaveBeenCalledTimes(1);
        expect(outcome.failure).toBeNull();
        expect(errors).toHaveBeenCalledWith(expect.stringContaining(`run.json in ${state.runDir}: EISDIR`));
    });

    it('reports the drive failure when the quit note fails too', async () => {
        vi.mocked(executeSteps).mockImplementation(({ runDir }) => {
            // A directory in the log's place makes every later progress note throw.
            const log = join(runDir, 'progress.log');
            rmSync(log);
            mkdirSync(log);
            return Promise.reject(new Error('the export dialog never closed'));
        });

        const outcome = await runScenarioFile(SCENARIO, state.out);

        expect(outcome.failure).toBe('the export dialog never closed');
    });

    it('takes the lock before the wiring, which runs recovery and preparation, is created (#8669)', async () => {
        const order: string[] = [];
        const wire = vi.mocked(createLiveWiring).getMockImplementation();
        vi.mocked(createLiveWiring).mockImplementation((init) => {
            order.push('wiring');
            return wire!(init);
        });
        vi.mocked(acquireLock).mockImplementation(() => {
            order.push('lock');
            return { path: 'lock', tookOverStale: null, release: () => order.push('release') };
        });

        await runScenarioFile(SCENARIO, state.out);

        expect(order).toEqual(['lock', 'wiring', 'release']);
    });

    it('records a refused lock as the failure and starts, switches and launches nothing (#8669)', async () => {
        vi.mocked(acquireLock).mockImplementation(() => {
            throw new LockRefusal('live', 'Another process took over the lock first.');
        });

        const outcome = await runScenarioFile(SCENARIO, state.out);

        expect(outcome).toMatchObject({ exitCode: 2, failure: 'Another process took over the lock first.' });
        expect(readRunRecord(outcome.runDir ?? '').failure).toBe('Another process took over the lock first.');
        expect(createLiveWiring).not.toHaveBeenCalled();
        expect(setDefaultOutput).not.toHaveBeenCalled();
        expect(launchApp).not.toHaveBeenCalled();
    });

    it.each<[string, () => void]>([
        [
            'creating the session',
            () => {
                vi.mocked(createLiveWiring).mockImplementation(() => {
                    throw new Error('the start failed');
                });
            },
        ],
        [
            'starting the session',
            () => {
                vi.mocked(realLocations).mockImplementation(() => {
                    throw new Error('the start failed');
                });
            },
        ],
        [
            'arming the output',
            () => {
                const wire = vi.mocked(createLiveWiring).getMockImplementation();
                vi.mocked(createLiveWiring).mockImplementation((init) => ({
                    ...wire!(init),
                    arm: () => {
                        throw new Error('the start failed');
                    },
                }));
            },
        ],
    ])('releases the lock exactly once when %s throws (#8669)', async (_name, fail) => {
        const release = vi.fn();
        vi.mocked(acquireLock).mockReturnValue({ path: 'lock', tookOverStale: null, release });
        fail();

        const outcome = await runScenarioFile(SCENARIO, state.out);

        expect(outcome.failure).toBe('the start failed');
        expect(release).toHaveBeenCalledTimes(1);
        expect(launchApp).not.toHaveBeenCalled();
    });
});
