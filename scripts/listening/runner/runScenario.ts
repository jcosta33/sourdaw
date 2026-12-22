import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { applicableResults } from '../checkExpectations';
import { assertOutsideCheckout } from '../runListen';
import { parseScenario } from '../scenario';

import { analyzeCaptures } from './analysisStage';
import { openTemplateFixture } from './appStartup';
import { BLACKHOLE_DEVICE, snapshotDevices } from './audioDevices';
import { collectBuildInputs, laneRoot, type BuildInput } from './buildInputs';
import { describeError, HarnessError } from './harnessError';
import { appMainScript, createRuntimeScope, launchApp, quitApp, type AppSession } from './launchApp';
import { assembleLiveRun, launchInOrder, type LaunchHooks, type LiveRun } from './liveRunAssembly';
import { createLiveWiring, type LiveWiring } from './liveSessionWiring';
import { acquireLock, LIVE_CAPTURE_LOCK, type HeldLock } from './lockFile';
import { watchOutput, type OutputWatch } from './outputGuard';
import { LIVE_CAPTURE_RESTORE, RESTORE_COMMAND } from './pendingRestore';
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
import {
    createRunRecord,
    outputOutcomeOf,
    outputStopOf,
    recordStep,
    writeRunRecord,
    type OutputStop,
    type RunProgress,
    type RunRecord,
} from './runRecord';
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
    /**
     * Later scenarios must not run: the output was left on BlackHole (app tree not confirmed gone, a
     * refused start that found it held, or a preset not yet cleared by a restore), or it may be
     * audible (a failed hold, or a refusal that attempted none). Equals `outputStop !== null`. A
     * restore that fails after a confirmed stop is not one of these: the tree is gone, so the batch goes on.
     */
    outputHeld: boolean;
    /** Which of those cases it was, so the batch tells the user the right next step; null when it need not stop. */
    outputStop: OutputStop | null;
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
    /** The pending-restore record, the emergency handlers and the settle's effect on them. */
    wiring: LiveWiring;
    /** Set as soon as the app exists, so a failing step can still quit it. */
    app: AppSession | null;
};

export type { LiveRun };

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
    const { emergency } = session.wiring;
    session.wiring.arm();
    record.devices.during = snapshotDevices();
    return watchOutput(
        createTripHandler({
            record,
            snapshot: emergency.snapshot,
            appPid: () => emergency.appPid,
            launchStarted: () => emergency.launchStarted,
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
    watch: OutputWatch,
    hooks: LaunchHooks
): Promise<void> {
    const scope = createRuntimeScope(join(runDir, 'app'));
    record.runtimeScope = scope;
    // The step records only the pid: the session holds Playwright handles that run.json cannot hold.
    await recordStep(record, progress, 'launch', 'launch the app', async () => {
        session.app = await launchInOrder(hooks, (onAppPid) => launchApp(lane, scope, SCRATCH_TMP, onAppPid));
        return { pid: session.wiring.emergency.appPid };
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

/** Quits the app when it got as far as a window; the tree stop that follows is in `assembleLiveRun`. */
async function quitSession(record: RunRecord, session: Session): Promise<void> {
    if (session.app !== null) {
        record.appQuit = await quitApp(session.app);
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

function startSession(lane: string, runDir: string, scenario: Scenario, record: RunRecord, lock: HeldLock): Session {
    const wiring = createLiveWiring({
        record,
        runDir,
        scenarioId: scenario.id,
        appMarker: appMainScript(lane),
        lock,
        restorePath: LIVE_CAPTURE_RESTORE,
    });
    return { wiring, app: null };
}

async function liveSession(
    lane: string,
    runDir: string,
    scenario: Scenario,
    record: RunRecord,
    progress: RunProgress
): Promise<void> {
    const lock = acquireLock(LIVE_CAPTURE_LOCK, scenario.id);
    record.lock.tookOverStale = lock.tookOverStale;
    let session: Session;
    try {
        session = startSession(lane, runDir, scenario, record, lock);
    } catch (error) {
        lock.release();
        throw error;
    }
    const registry: NonNullable<RunRecord['registry']> = {
        before: [],
        after: [],
        problems: [],
        problemCount: 0,
        error: null,
        scopeFiles: [],
    };
    record.registry = registry;
    const listed: { before: LocationListing[] | null; locations: readonly string[] } = { before: null, locations: [] };
    try {
        // Resolved and listed inside the try so that a throw (or a refusal past the entry cap) still
        // releases the lock and removes the handlers; the app is never launched when the real
        // locations cannot be proved.
        listed.locations = realLocations();
        listed.before = snapshotLocations(listed.locations);
        registry.before = listed.before.map(summarizeLocation);
        const failure = await runLive(
            assembleLiveRun({
                wiring: session.wiring,
                record,
                armWatch: () => armOutputWatch(record, session),
                // The original drive failure wins; the quit-note error is only the failure when the
                // drive succeeded. Both happen inside drive, which runLive guards, so neither can
                // skip the tree stop or the output settle.
                drive: async (watch, hooks) => {
                    let failure: { error: unknown } | null = null;
                    try {
                        await driveApp(lane, runDir, scenario, record, progress, session, watch, hooks);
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
                quit: () => quitSession(record, session),
            })
        );
        if (failure !== null) {
            record.failure = failure;
        }
        // The output is settled: a run killed during analysis must not leave run.json saying it is held.
        try {
            writeRunRecord(runDir, record);
        } catch (error) {
            // Not the run's failure: the analysis still runs, and the write that concludes the run decides.
            console.error(`Could not write the settled run.json in ${runDir}: ${describeError(error)}`);
        }
    } catch (error) {
        record.failure = describeError(error);
    } finally {
        // The lock and the signal handlers go in their own inner finally, so a throw while
        // cleaning up cannot leave the lock held or the handlers installed.
        try {
            record.devices.after = snapshotDevices();
            verifyRealLocations(registry, listed.locations, listed.before);
            if (record.runtimeScope !== null) {
                registry.scopeFiles = listScopeFiles(realpathSync(record.runtimeScope));
            }
        } finally {
            lock.release();
            session.wiring.removeHandlers();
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

/** The output was left held, or the app tree was not confirmed gone: sound could follow the output. */
function treeMayBeAlive(record: RunRecord): boolean {
    // A start refused with no hold read back leaves the output possibly audible: no later scenario may start.
    return outputStopOf(record) !== null;
}

/**
 * The end-of-run settle is the last word on the output: the failure text states its outcome (via
 * `outputOutcomeOf`, the classifier the batch headline and `summary.md` use), never the watchdog's
 * own precomputed claim, which a later restore or hold may have overturned. A tripped watchdog only
 * adds the neutral fact that it tripped. The watchdog's message stands alone only when no settle
 * result was recorded at all; `runScenario` always settles after a trip, so that is a guard, not a path.
 */
export function describeProblems(record: RunRecord): string | null {
    const trip = record.watchdog;
    if (trip === null) {
        return describeRunProblems(record);
    }
    if (record.deviceRestore === null && outputStopOf(record) === null) {
        return trip.message;
    }
    return `${describeSettledOutput(record)} The output watchdog tripped on "${trip.observedOutput}" during the run.`;
}

/** What the end-of-run settle did to the output, stated from the shared classifier. */
function describeSettledOutput(record: RunRecord): string {
    if (outputOutcomeOf(record) === 'restored') {
        return `The end-of-run settle restored the default output (read back "${String(record.deviceRestore?.readBack ?? null)}").`;
    }
    return asSentence(describeRunProblems(record) ?? `the default output was left on ${BLACKHOLE_DEVICE}`);
}

/** Another sentence follows, so this one must end in terminal punctuation. */
function asSentence(text: string): string {
    const trimmed = text.trimEnd();
    return /[.!?]$/u.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** The run's cause, plus a restore that did not read back, which no earlier cause may hide. */
function describeRunProblems(record: RunRecord): string | null {
    const cause = describeOtherProblems(record);
    if (outputOutcomeOf(record) !== 'restore-failed') {
        return cause;
    }
    const restore = `the default output was not restored; the pending-restore record stays, so run \`${RESTORE_COMMAND}\` or reset it by hand.`;
    if (cause === null) {
        return restore;
    }
    return `${asSentence(cause)} ${restore.charAt(0).toUpperCase()}${restore.slice(1)}`;
}

function describeOtherProblems(record: RunRecord): string | null {
    if (record.refusedAtStart && record.failure !== null) {
        // No app was launched; the refusal already says what was left behind and what to do.
        return record.failure;
    }
    if (treeMayBeAlive(record)) {
        if (outputStopOf(record) === 'not-confirmed-held') {
            // The settle ran and the hold did not read back BlackHole, so nothing is silencing the host.
            return `app processes were not confirmed gone and the hold on ${BLACKHOLE_DEVICE} FAILED (read back "${String(record.deviceRestore?.readBack ?? null)}"), so the default output may be audible: ${describeTreeStop(record.appTree)}. Mute it, and once they are gone run \`${RESTORE_COMMAND}\`.`;
        }
        return `app processes were not confirmed gone, so the default output was left on ${BLACKHOLE_DEVICE}: ${describeTreeStop(record.appTree)}. Once they are gone, run \`${RESTORE_COMMAND}\`; if that refuses, reset the output by hand.`;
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
        restorePath: LIVE_CAPTURE_RESTORE,
    });
    const progress = createRunProgress(runDir, record);
    const progressFailure = noteFailure(progress, `run directory ${runDir}`);
    try {
        await liveSession(lane, runDir, scenario, record, progress);
    } catch (error) {
        record.failure = describeError(error);
    }
    conclude(runDir, scenarioPath, scenario, record, progress, progressFailure);
    return outcomeOf(record, runDir);
}

/**
 * What the batch needs from a finished run. `outputHeld` stops the remaining scenarios: it is
 * true when the output was left on BlackHole, and also when the app tree may be alive with the
 * hold having failed, because the next scenario must not start while sound could follow it.
 */
export function outcomeOf(record: RunRecord, runDir: string | null): ScenarioOutcome {
    return {
        scenarioId: record.scenarioId,
        runDir,
        exitCode: record.exitCode ?? 2,
        failure: record.failure,
        outputHeld: treeMayBeAlive(record),
        outputStop: outputStopOf(record),
    };
}
