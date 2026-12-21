import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { applicableResults } from '../checkExpectations';
import { assertOutsideCheckout } from '../runListen';
import { parseScenario } from '../scenario';

import { analyzeCaptures } from './analysisStage';
import { stopLaunchedApp, type TreeStop } from './appProcessTree';
import { openTemplateFixture } from './appStartup';
import { BLACKHOLE_DEVICE, setDefaultOutput, snapshotDevices, type DeviceSnapshot } from './audioDevices';
import { collectBuildInputs, laneRoot, type BuildInput } from './buildInputs';
import { installEmergencyHandlers, settleOutput, type EmergencyState } from './deviceSession';
import { describeError, HarnessError } from './harnessError';
import { createRuntimeScope, launchApp, quitApp, type AppSession } from './launchApp';
import { acquireLock, LIVE_CAPTURE_LOCK } from './lockFile';
import { watchOutput, type OutputWatch } from './outputGuard';
import {
    diffSnapshots,
    listScopeFiles,
    realLocations,
    snapshotLocations,
    summarizeLocation,
    type LocationListing,
} from './registryVerification';
import { runDirectoryPath } from './runDirectory';
import { createRunProgress } from './runProgress';
import { createRunRecord, recordStep, writeRunRecord, type RunProgress, type RunRecord } from './runRecord';
import { executeSteps } from './stepRunner';
import { renderSummary } from './summary';
import { createTripHandler, describeTreeStop } from './watchdogTrip';

import type { ExpectationResult } from '../checkExpectations';
import type { Scenario } from '../scenarioTypes';
import type { RunContext } from './runContext';

/** Scratch for Chromium and the app's TMPDIR: on the SSD volume, never the internal disk. */
export const SCRATCH_TMP = '/Volumes/Development/.agents/artifacts/sourdaw/listening/8545/tmp';

export type ScenarioOutcome = {
    scenarioId: string;
    runDir: string | null;
    exitCode: 0 | 1 | 2;
    failure: string | null;
    /** The output was left on BlackHole because the app tree was not confirmed gone; later scenarios must not run. */
    outputHeld: boolean;
};

type LoadedScenario = { scenario: Scenario; sha256: string };

function loadScenarioFile(path: string): LoadedScenario {
    let text: string;
    try {
        text = readFileSync(path, 'utf8');
    } catch (error) {
        throw new HarnessError(`Cannot read scenario ${path}: ${describeError(error)}`);
    }
    let json: unknown;
    try {
        json = JSON.parse(text);
    } catch (error) {
        throw new HarnessError(`Scenario ${path} is not JSON: ${describeError(error)}`);
    }
    const parsed = parseScenario(json);
    if (!parsed.ok) {
        throw new HarnessError(`Invalid scenario ${path}:\n${parsed.errors.map((line) => `  ${line}`).join('\n')}`);
    }
    return { scenario: parsed.scenario, sha256: createHash('sha256').update(text).digest('hex') };
}

/** Refuses what the runner cannot honour, before anything is launched. */
export function assertSupported(scenario: Scenario): void {
    if (scenario.engine !== undefined) {
        throw new HarnessError('engine settings are declared but not yet supported by the runner');
    }
}

function laneHead(lane: string): string {
    return execFileSync('git', ['-C', lane, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

type Session = {
    emergency: EmergencyState;
    removeHandlers: () => void;
    /** Set as soon as the app exists, so a failing step can still quit it. */
    app: AppSession | null;
};

export type LiveRun = {
    /** Puts the default output on BlackHole and starts the output watch; runs before the app is launched. */
    armWatch: () => OutputWatch;
    /** Launches the app and runs the scenario with the watch armed. */
    drive: (watch: OutputWatch) => Promise<void>;
    /** Quits the app and stops its whole process tree; null when no launch was started. */
    stopApp: () => Promise<TreeStop | null>;
    /** Restores the default output, or holds it on BlackHole when the tree was not confirmed gone. */
    settle: (tree: TreeStop | null) => void;
};

/**
 * The one lifecycle of a live run, and the only place the output watch is disarmed. The watch
 * is armed before launch and stays armed through every step, Stop included (effect tails,
 * previews and UI sounds can play after Stop), through a failed launch, step or capture, and
 * through the quit. It is disarmed once, after the app tree is confirmed stopped (or when no
 * launch was started), and before the output is settled, so restoring the snapshot cannot
 * trip it. When the tree is not confirmed gone the watch stays armed and the output is held.
 * Returns the failure of the arm, launch or steps, if any.
 */
export async function runLive(run: LiveRun): Promise<string | null> {
    const armed: { watch: OutputWatch | null; failure: string | null } = { watch: null, failure: null };
    try {
        armed.watch = run.armWatch();
        await run.drive(armed.watch);
    } catch (error) {
        armed.failure = describeError(error);
    }
    const tree = await run.stopApp();
    if (tree === null || tree.confirmed) {
        armed.watch?.stop();
    }
    run.settle(tree);
    return armed.failure;
}

function armOutputWatch(record: RunRecord, session: Session): OutputWatch {
    const switched = setDefaultOutput(BLACKHOLE_DEVICE);
    if (switched !== BLACKHOLE_DEVICE) {
        throw new HarnessError(`Could not switch the default output to ${BLACKHOLE_DEVICE}; it reads "${switched}".`);
    }
    record.devices.during = snapshotDevices();
    return watchOutput(
        createTripHandler({
            record,
            snapshot: session.emergency.snapshot,
            appPid: () => session.emergency.appPid,
            launchStarted: () => session.emergency.launchStarted,
        })
    );
}

async function driveApp(
    lane: string,
    runDir: string,
    scenario: Scenario,
    record: RunRecord,
    progress: RunProgress,
    session: Session,
    watch: OutputWatch
): Promise<void> {
    const scope = createRuntimeScope(join(runDir, 'app'));
    record.runtimeScope = scope;
    // The step records only the pid: the session holds Playwright handles that run.json cannot hold.
    await recordStep(record, progress, 'launch', 'launch the app', async () => {
        session.emergency.launchStarted = true;
        session.app = await launchApp(lane, scope, SCRATCH_TMP, (pid) => {
            session.emergency.appPid = pid;
        });
        return { pid: session.emergency.appPid };
    });
    const { app } = session;
    if (app === null) {
        throw new HarnessError('The launch step finished without an app session.');
    }
    record.droppedEnv = app.droppedEnv;
    const context: RunContext = {
        lane,
        runDir,
        scenario,
        page: app.page,
        app: app.app,
        record,
        progress,
        state: { calibration: null, watch, loopBeats: null },
    };
    await recordStep(record, progress, 'fixture', `open ${scenario.fixture.template}`, () =>
        openTemplateFixture(app.page, scenario.fixture.template)
    );
    await executeSteps(context);
}

/**
 * Quits the app when it got as far as a window, then stops its whole process tree, which
 * also covers a launch that failed after the process was spawned. A started launch whose
 * pid was never learned yields an unconfirmed stop, so the output is held on BlackHole.
 * The pid is kept in the emergency state until the tree is confirmed gone.
 */
async function finishApp(record: RunRecord, session: Session): Promise<void> {
    if (session.app !== null) {
        try {
            record.appQuit = await quitApp(session.app);
        } catch (error) {
            record.failure ??= `Quitting the app failed: ${describeError(error)}`;
        }
    }
    record.appTree = stopLaunchedApp(session.emergency);
    if (record.appTree?.confirmed === true) {
        session.emergency.appPid = null;
        session.emergency.launchStarted = false;
    }
}

/** Lists the real locations again and records every difference; a listing that cannot be made is an error. */
function verifyRealLocations(
    registry: NonNullable<RunRecord['registry']>,
    locations: readonly string[],
    before: readonly LocationListing[] | null
): void {
    if (before === null) {
        registry.error = 'the real locations were not listed before the run';
        return;
    }
    try {
        const after = snapshotLocations(locations);
        registry.after = after.map(summarizeLocation);
        const diff = diffSnapshots(before, after);
        registry.problems = diff.changed;
        registry.problemCount = diff.total;
    } catch (error) {
        registry.error = describeError(error);
    }
}

async function liveSession(
    lane: string,
    runDir: string,
    scenario: Scenario,
    record: RunRecord,
    progress: RunProgress,
    snapshot: DeviceSnapshot
): Promise<void> {
    const lock = acquireLock(LIVE_CAPTURE_LOCK, scenario.id);
    record.lock.tookOverStale = lock.tookOverStale;
    const emergency: EmergencyState = { snapshot, appPid: null, launchStarted: false, lock };
    const session: Session = { emergency, removeHandlers: installEmergencyHandlers(emergency), app: null };
    const locations = realLocations();
    const registry: NonNullable<RunRecord['registry']> = {
        before: [],
        after: [],
        problems: [],
        problemCount: 0,
        error: null,
        scopeFiles: [],
    };
    record.registry = registry;
    const listed: { before: LocationListing[] | null } = { before: null };
    try {
        // Listed inside the try so that a refusal (past the entry cap) still releases the lock and
        // restores the output; the app is never launched when the real locations cannot be proved.
        listed.before = snapshotLocations(locations);
        registry.before = listed.before.map(summarizeLocation);
        // Held until the settle proves otherwise: a throw while stopping the app leaves the output on BlackHole.
        record.outputHeld = true;
        const failure = await runLive({
            armWatch: () => armOutputWatch(record, session),
            // The original drive failure wins; the quit-note error is only the failure when the
            // drive succeeded. Both happen inside drive, which runLive guards, so neither can
            // skip the tree stop or the output settle.
            drive: async (watch) => {
                let failure: { error: unknown } | null = null;
                try {
                    await driveApp(lane, runDir, scenario, record, progress, session, watch);
                } catch (error) {
                    failure = { error };
                }
                try {
                    progress.note('quitting the app and stopping its process tree');
                } catch (error) {
                    failure ??= { error };
                }
                if (failure !== null) {
                    throw failure.error;
                }
            },
            stopApp: async () => {
                await finishApp(record, session);
                return record.appTree;
            },
            settle: (tree) => {
                const settled = settleOutput(snapshot, tree);
                record.deviceRestore = settled.restore;
                record.outputHeld = settled.held;
            },
        });
        if (failure !== null) {
            record.failure = failure;
        }
    } catch (error) {
        record.failure = describeError(error);
    } finally {
        // The lock and the signal handlers go in their own inner finally, so a throw while
        // cleaning up cannot leave the lock held or the handlers installed.
        try {
            record.devices.after = snapshotDevices();
            verifyRealLocations(registry, locations, listed.before);
            if (record.runtimeScope !== null) {
                registry.scopeFiles = listScopeFiles(realpathSync(record.runtimeScope));
            }
        } finally {
            lock.release();
            session.removeHandlers();
        }
    }
}

/** 2 harness failure, 1 failed expectation, 0 everything passed. */
export function finalExitCode(record: RunRecord): 0 | 1 | 2 {
    const restoreFailed = record.deviceRestore !== null && !record.deviceRestore.ok;
    const registryChanged =
        record.registry !== null && (record.registry.problemCount > 0 || record.registry.error !== null);
    const analysisBroken = record.analyses.some((analysis) => analysis.error !== null);
    const appStillRunning = record.appQuit !== null && !record.appQuit.exited;
    const tripped = record.watchdog !== null;
    const treeAlive = record.outputHeld || (record.appTree !== null && !record.appTree.confirmed);
    if (
        record.failure !== null ||
        restoreFailed ||
        registryChanged ||
        analysisBroken ||
        appStillRunning ||
        tripped ||
        treeAlive
    ) {
        return 2;
    }
    const results = allResults(record);
    if (hasNoApplicableExpectations(results)) {
        return 1;
    }
    return results.some((result) => result.status === 'fail') ? 1 : 0;
}

function allResults(record: RunRecord): ExpectationResult[] {
    return record.analyses.flatMap((analysis) => analysis.results);
}

/** Expectations exist, yet each was not applicable: nothing was proved either way. */
function hasNoApplicableExpectations(results: readonly ExpectationResult[]): boolean {
    return results.length > 0 && applicableResults(results).length === 0;
}

function describeProblems(record: RunRecord): string | null {
    if (record.watchdog !== null) {
        return record.watchdog.message;
    }
    if (record.outputHeld || (record.appTree !== null && !record.appTree.confirmed)) {
        return `app processes were not confirmed gone, so the default output was left on ${BLACKHOLE_DEVICE}: ${describeTreeStop(record.appTree)}`;
    }
    if (record.appQuit !== null && !record.appQuit.exited) {
        return `the app process was not confirmed to have exited${record.appQuit.error === null ? '' : ` (${record.appQuit.error})`}`;
    }
    if (record.failure !== null) {
        return record.failure;
    }
    const { registry } = record;
    if (registry !== null && registry.error !== null) {
        return registry.error;
    }
    if (registry !== null && registry.problemCount > 0) {
        return `real application locations changed (${registry.problemCount}): ${registry.problems.join('; ')}`;
    }
    if (record.deviceRestore !== null && !record.deviceRestore.ok) {
        return 'the default output was not restored';
    }
    const broken = record.analyses.find((analysis) => analysis.error !== null);
    if (broken !== undefined) {
        return `analysis of "${broken.captureId}" failed: ${String(broken.error)}`;
    }
    return hasNoApplicableExpectations(allResults(record)) ? 'no applicable expectations' : null;
}

function noteFailure(progress: RunProgress, line: string): string | null {
    try {
        progress.note(line);
        return null;
    } catch (error) {
        return describeError(error);
    }
}

function conclude(
    runDir: string,
    scenarioPath: string,
    scenario: Scenario,
    record: RunRecord,
    progress: RunProgress,
    initialProgressFailure: string | null
): void {
    let progressFailure = initialProgressFailure;
    if (record.failure === null) {
        progressFailure ??= noteFailure(progress, `analyzing ${record.captures.length} capture(s)`);
        analyzeCaptures(runDir, scenarioPath, scenario, record);
        progressFailure ??= noteFailure(progress, 'analysis finished');
    }
    if (record.failure === null) {
        record.failure = progressFailure;
    }
    record.exitCode = finalExitCode(record);
    record.failure = describeProblems(record);
    record.finishedAt = new Date().toISOString();
    writeRunRecord(runDir, record);
    writeFileSync(join(runDir, 'summary.md'), renderSummary(record));
}

export async function runScenarioFile(scenarioPath: string, out: string): Promise<ScenarioOutcome> {
    const lane = laneRoot();
    const { scenario, sha256 } = loadScenarioFile(scenarioPath);
    assertSupported(scenario);
    const root = assertOutsideCheckout(out);
    const inputs: BuildInput[] = collectBuildInputs(lane);
    const runDir = runDirectoryPath(root, scenario.id, new Date());
    mkdirSync(runDir, { recursive: true });
    const record = createRunRecord({
        scenarioId: scenario.id,
        scenarioPath,
        scenarioSha256: sha256,
        laneHead: laneHead(lane),
        buildInputs: inputs,
        lockPath: LIVE_CAPTURE_LOCK,
    });
    const progress = createRunProgress(runDir, record);
    const progressFailure = noteFailure(progress, `run directory ${runDir}`);
    const snapshot = snapshotDevices();
    record.devices.before = snapshot;
    try {
        await liveSession(lane, runDir, scenario, record, progress, snapshot);
    } catch (error) {
        record.failure = describeError(error);
    }
    conclude(runDir, scenarioPath, scenario, record, progress, progressFailure);
    return {
        scenarioId: scenario.id,
        runDir,
        exitCode: record.exitCode ?? 2,
        failure: record.failure,
        outputHeld: record.outputHeld,
    };
}
