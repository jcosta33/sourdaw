import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { ExpectationResult } from '../checkExpectations';
import type { TreeStop } from './appProcessTree';
import type { DeviceSnapshot } from './audioDevices';
import type { BuildInput } from './buildInputs';
import type { EngineObservation } from './engineProbe';
import type { QuitReport } from './launchApp';
import type { RecoveredRestore } from './pendingRecovery';
import type { LocationSummary, ScopeFile } from './registryVerification';

export const RUN_SCHEMA = 'sourdaw.listening-run/v1';

export type StepRecord = {
    index: number;
    kind: string;
    description: string;
    startedAt: string;
    /** Null while the step runs; a run.json written mid-step shows which step was in flight. */
    finishedAt: string | null;
    durationMs: number;
    detail: unknown;
    error: string | null;
};

/** Receives each step's start and end, and free-form notes from long steps, as they happen. */
export type RunProgress = {
    step: (entry: StepRecord, phase: 'start' | 'end') => void;
    note: (line: string) => void;
};

export type CaptureRecord = {
    id: string;
    kind: 'export' | 'loopback';
    path: string;
    sha256: string;
    bytes: number;
    detail: unknown;
};

export type AnalysisRecord = {
    captureId: string;
    directory: string;
    exitCode: number | null;
    results: ExpectationResult[];
    error: string | null;
    reference: string | null;
};

export type RoutingCheck = {
    label: string;
    at: string;
    defaultOutput: string;
    engineTitle: string | null;
    appDefaultOutputLabel: string | null;
};

export type RunRecord = {
    schema: typeof RUN_SCHEMA;
    scenarioId: string;
    scenarioPath: string;
    scenarioSha256: string;
    laneHead: string;
    startedAt: string;
    finishedAt: string | null;
    exitCode: 0 | 1 | 2 | null;
    failure: string | null;
    buildInputs: BuildInput[];
    lock: { path: string; tookOverStale: unknown };
    /** The pending-restore record this run writes before holding the output on BlackHole (#8651). */
    restorePath: string;
    /** What this run did about the record a killed run left behind; null when there was none. */
    recoveredRestore: RecoveredRestore | null;
    devices: { before: DeviceSnapshot | null; during: DeviceSnapshot | null; after: DeviceSnapshot | null };
    deviceRestore: { ok: boolean; readBack: string | null; error: string | null } | null;
    /**
     * True only when a hold read back BlackHole: the end-of-run settle or an emergency cleanup held
     * the output because app processes were not confirmed gone, or a refused start found or left it
     * held. `assembleLiveRun` presets it true until the settle overwrites it. A restore that fails
     * after a confirmed stop leaves it false: the record stays (`deviceRestore.ok` is false) and the
     * batch may go on. A failed hold leaves it false too, with the tree unconfirmed.
     */
    outputHeld: boolean;
    /** Recovery or preparation refused the run before anything was launched; `failure` holds the refusal. */
    refusedAtStart: boolean;
    /** The refusal was an output already on BlackHole with no record: set the real device by hand. */
    refusedNoRecord: boolean;
    /** The end-of-run stop of the launched app's whole process tree; null when no app was launched. */
    appTree: TreeStop | null;
    routingChecks: RoutingCheck[];
    /** The engine the status bar named while each loopback capture played, by capture id. */
    engines: Record<string, EngineObservation>;
    runtimeScope: string | null;
    droppedEnv: string[];
    registry: {
        before: LocationSummary[];
        after: LocationSummary[];
        /** At most 20 changed relative paths; `problemCount` is the total. */
        problems: string[];
        problemCount: number;
        /** Set when the proof could not be made (for example past the entry cap). */
        error: string | null;
        scopeFiles: ScopeFile[];
    } | null;
    /** Set when the output watchdog tripped: the kill, the restore and the observed device. */
    watchdog: {
        trippedAt: string;
        observedOutput: string;
        expectedOutput: string;
        /** The stop of the app's process tree; null when no app had been launched. */
        tree: TreeStop | null;
        /** True when the tree was not confirmed gone, so the output went to BlackHole, not the snapshot. */
        outputHeld: boolean;
        restore: { ok: boolean; readBack: string | null; error: string | null };
        /** The default input read right after the restore; the runner never changes it. */
        inputReadBack: string | null;
        inputError: string | null;
        message: string;
    } | null;
    appQuit: QuitReport | null;
    calibration: unknown;
    steps: StepRecord[];
    captures: CaptureRecord[];
    analyses: AnalysisRecord[];
};

/**
 * Why a finished run must stop the batch, or null when it need not:
 * - `held`: the output reads BlackHole, silent; run `pnpm listen:restore` once the app is gone;
 * - `not-confirmed-held`: a failed hold, or a refusal that attempted none, so it may be audible;
 * - `manual-reset`: the output already read BlackHole with no record; only the user can fix it.
 */
export type OutputStop = 'held' | 'not-confirmed-held' | 'manual-reset';

export function outputStopOf(record: RunRecord): OutputStop | null {
    if (record.refusedAtStart && record.refusedNoRecord) {
        return 'manual-reset';
    }
    if (record.outputHeld) {
        return 'held';
    }
    if (record.refusedAtStart || (record.appTree !== null && !record.appTree.confirmed)) {
        return 'not-confirmed-held';
    }
    return null;
}

/**
 * The full classification that `summary.md` and the `run.json` failure text state: an
 * `OutputStop`, or `restore-failed` (the tree is gone but the restore did not read back, so the
 * record stays and the batch may go on), or `restored`. The batch headline is driven only by the
 * stop subset (`outputStopOf`); the other two print no headline.
 */
export type OutputOutcome = OutputStop | 'restore-failed' | 'restored';

export function outputOutcomeOf(record: RunRecord): OutputOutcome {
    const stop = outputStopOf(record);
    if (stop !== null) {
        return stop;
    }
    return record.deviceRestore !== null && !record.deviceRestore.ok ? 'restore-failed' : 'restored';
}

export function createRunRecord(initial: {
    scenarioId: string;
    scenarioPath: string;
    scenarioSha256: string;
    laneHead: string;
    buildInputs: BuildInput[];
    lockPath: string;
    restorePath: string;
}): RunRecord {
    return {
        schema: RUN_SCHEMA,
        scenarioId: initial.scenarioId,
        scenarioPath: initial.scenarioPath,
        scenarioSha256: initial.scenarioSha256,
        laneHead: initial.laneHead,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        exitCode: null,
        failure: null,
        buildInputs: initial.buildInputs,
        lock: { path: initial.lockPath, tookOverStale: null },
        restorePath: initial.restorePath,
        recoveredRestore: null,
        devices: { before: null, during: null, after: null },
        deviceRestore: null,
        outputHeld: false,
        refusedAtStart: false,
        refusedNoRecord: false,
        appTree: null,
        routingChecks: [],
        engines: {},
        runtimeScope: null,
        droppedEnv: [],
        registry: null,
        watchdog: null,
        appQuit: null,
        calibration: null,
        steps: [],
        captures: [],
        analyses: [],
    };
}

export function writeRunRecord(runDir: string, record: RunRecord): void {
    writeFileSync(join(runDir, 'run.json'), `${JSON.stringify(record, null, 2)}\n`);
}

/** Times one step, records it (including a failure), reports its start and end, and rethrows. */
export async function recordStep<Result>(
    record: RunRecord,
    progress: RunProgress,
    kind: string,
    description: string,
    run: () => Promise<Result>
): Promise<Result> {
    const startedAt = new Date();
    const entry: StepRecord = {
        index: record.steps.length,
        kind,
        description,
        startedAt: startedAt.toISOString(),
        finishedAt: null,
        durationMs: 0,
        detail: null,
        error: null,
    };
    record.steps.push(entry);
    try {
        progress.step(entry, 'start');
    } catch (error) {
        const failedAt = new Date();
        entry.finishedAt = failedAt.toISOString();
        entry.durationMs = failedAt.getTime() - startedAt.getTime();
        entry.error = error instanceof Error ? error.message : String(error);
        throw error;
    }
    // Promise.resolve().then also turns a synchronous throw from `run` into a rejection.
    const outcome = await Promise.resolve()
        .then(run)
        .then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error })
        );
    const finishedAt = new Date();
    entry.finishedAt = finishedAt.toISOString();
    entry.durationMs = finishedAt.getTime() - startedAt.getTime();
    if (outcome.ok) {
        entry.detail = outcome.value;
    } else {
        entry.error = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
    }
    let endProgressFailure: { error: unknown } | null = null;
    try {
        progress.step(entry, 'end');
    } catch (error) {
        endProgressFailure = { error };
    }
    if (!outcome.ok) {
        throw outcome.error;
    }
    if (endProgressFailure !== null) {
        throw endProgressFailure.error;
    }
    return outcome.value;
}
