import { constants as osConstants } from 'node:os';
import { basename } from 'node:path';

import { captureProcessGroupOfPid, captureProcessGroupSnapshot } from '../processSnapshot.ts';
import {
    boundedProcessTreeObservation,
    processSignalErrno,
    sampleProcessTree,
    terminateProcessTree,
    waitForProcessTreeExit,
    type ProcessTreeHost,
    type ProcessTreeObservation,
    type ProcessTreeState,
} from '../resourceGuardProcessTree.ts';
import { diskStorageFailure } from '../resourceGuardStorage.ts';

import {
    MAX_CONSECUTIVE_PROCESS_SAMPLER_FAILURES,
    retainedStorageDiagnostic,
    type GuardedCommandInput,
    type GuardedCommandResult,
    type GuardEvidenceState,
    type GuardStorage,
    type GuardTerminationDiagnostic,
    type GroupSnapshot,
    type ResourceSession,
} from './contracts.ts';
import { processStartedAt, processTreeHost, type ProcessMetadata } from './process-census.ts';
import { defaultSampleIntervalMs, hostPressureSampleIntervalMs } from './resource-bounds.ts';
import { guardCleanupEvidence, type OutputTail, rethrowWithRetainedStorage } from './run-result.ts';
import { publishTrackedProcesses, releaseResourceSession, setSessionProcessIdentity } from './session-admission.ts';

import type { GuardMonitorStop } from '../guardFailureReceipt.ts';
import type { ChildProcess } from 'node:child_process';

export type GuardChildCompletion = {
    code: number | null;
    signal: NodeJS.Signals | null;
};

export type GuardSignalFailure = {
    pid: number;
    signal: Parameters<typeof process.kill>[1];
    errno: string;
};

export type GuardSignalFailureState = {
    failures: GuardSignalFailure[];
    count: number;
};

export function createSignalFailureState(): GuardSignalFailureState {
    return { failures: [], count: 0 };
}

export type GuardMonitorContext = {
    input: GuardedCommandInput;
    child: ChildProcess;
    childCompletion: Promise<GuardChildCompletion>;
    commandProcessHost: ProcessTreeHost;
    tree: ProcessTreeState;
    signalFailures: GuardSignalFailureState;
    processToken: string;
    session: ResourceSession;
    storage: GuardStorage;
    evidenceState: GuardEvidenceState;
    output: OutputTail;
    maxRssBytes: number;
    memoryReserveBytes: number;
    timeoutMs: number;
    readAvailableMemory: () => number | undefined;
    diskPaths: string[];
    diskReserveBytes: number;
    startedAt: number;
};

type MonitorState = {
    treeObservation: ProcessTreeObservation | undefined;
    blockingTreeObservation: ProcessTreeObservation | undefined;
    storageRemoved: boolean;
    treeExitProved: boolean;
    peakRssBytes: number;
    reason: GuardedCommandResult['reason'];
    monitorStop: GuardMonitorStop | undefined;
    interruptedSignal: NodeJS.Signals | undefined;
    childStartedAt: string | undefined;
    stopProcessGroup: GroupSnapshot | undefined;
    cleanupProcessGroup: GroupSnapshot | undefined;
    forceKillTimer: NodeJS.Timeout | undefined;
    processSamplerFailures: number;
    publishFailures: number;
    hostSamplerFailures: number;
    lastHostPressureSample: number;
};

function createMonitorState(): MonitorState {
    return {
        treeObservation: undefined,
        blockingTreeObservation: undefined,
        storageRemoved: false,
        treeExitProved: false,
        peakRssBytes: 0,
        reason: undefined,
        monitorStop: undefined,
        interruptedSignal: undefined,
        childStartedAt: undefined,
        stopProcessGroup: undefined,
        cleanupProcessGroup: undefined,
        forceKillTimer: undefined,
        processSamplerFailures: 0,
        publishFailures: 0,
        hostSamplerFailures: 0,
        lastHostPressureSample: 0,
    };
}

/*
 * The completion promise is awaited below, where its rejection still fails the run. This
 * observer only prevents Node from reporting an unhandled rejection before that await.
 */
function deferChildFailure(): undefined {
    return undefined;
}

async function waitForTreeExit(context: GuardMonitorContext, state: MonitorState, timeout: number): Promise<boolean> {
    if (context.child.pid === undefined) {
        return true;
    }
    return waitForProcessTreeExit(
        context.child.pid,
        context.tree,
        context.processToken,
        timeout,
        context.commandProcessHost,
        (observation) => {
            state.treeObservation = observation;
            if (observation.blockedBy !== 'none') {
                state.blockingTreeObservation = observation;
            }
        }
    );
}

async function cleanupStorage(context: GuardMonitorContext, state: MonitorState): Promise<boolean> {
    if (state.storageRemoved) {
        return true;
    }
    state.treeExitProved = await waitForTreeExit(context, state, 2_000);
    const removed = await context.storage.release(state.treeExitProved).catch(() => false);
    if (state.treeExitProved) {
        releaseResourceSession(context.session);
    }
    state.storageRemoved = removed;
    return removed;
}

function snapshotGroup(context: GuardMonitorContext, pid: number | undefined): GroupSnapshot {
    if (pid === undefined) {
        return { status: 'unavailable' };
    }
    try {
        return (context.input.processSnapshot ?? captureProcessGroupSnapshot)(pid);
    } catch {
        return { status: 'unavailable' };
    }
}

type StopControls = {
    terminateTree: (signal: NodeJS.Signals) => void;
    stop: (reason: NonNullable<GuardedCommandResult['reason']>, monitorDiagnostic?: GuardMonitorStop) => void;
};

type StopDiagnosticWriteOutcome = 'written' | 'not-written';

function writeStopDiagnostic(diagnostic: string): StopDiagnosticWriteOutcome {
    try {
        process.stderr.write(diagnostic);
        return 'written';
    } catch {
        return 'not-written';
    }
}

function createStopControls(context: GuardMonitorContext, state: MonitorState): StopControls {
    const terminateTree = (signal: NodeJS.Signals) => {
        if (context.child.pid !== undefined) {
            terminateProcessTree(
                context.child.pid,
                signal,
                context.tree,
                context.processToken,
                context.commandProcessHost
            );
        }
    };
    const stop = (nextReason: NonNullable<GuardedCommandResult['reason']>, monitorDiagnostic?: GuardMonitorStop) => {
        const childPid = context.child.pid;
        if (state.reason !== undefined || childPid === undefined) {
            return;
        }
        state.reason = nextReason;
        if (nextReason === 'monitor') {
            state.monitorStop = monitorDiagnostic;
        }
        const stopMonotonicNs = process.hrtime.bigint().toString();
        state.stopProcessGroup = snapshotGroup(context, childPid);
        const diagnostic = `guard stop diagnostic: ${JSON.stringify({
            reason: nextReason,
            monotonicNs: stopMonotonicNs,
            command: basename(context.input.command).slice(0, 256),
            argumentCount: context.input.args.length,
            parentPid: process.pid,
            childPid,
            processGroup: state.stopProcessGroup,
        })}\n`;
        context.output.append(Buffer.from(diagnostic));
        writeStopDiagnostic(diagnostic);
        terminateTree('SIGTERM');
        state.forceKillTimer = setTimeout(() => terminateTree('SIGKILL'), 5_000);
    };
    return { terminateTree, stop };
}

function installSignalHandlers(context: GuardMonitorContext, state: MonitorState, controls: StopControls): () => void {
    const onSigint = () => onInterrupt('SIGINT');
    const onSigterm = () => onInterrupt('SIGTERM');
    function onInterrupt(signal: NodeJS.Signals): void {
        if (state.interruptedSignal !== undefined && context.child.pid !== undefined) {
            controls.terminateTree('SIGKILL');
            return;
        }
        state.interruptedSignal = signal;
        controls.stop('signal');
    }
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
    return () => {
        process.removeListener('SIGINT', onSigint);
        process.removeListener('SIGTERM', onSigterm);
        if (state.forceKillTimer !== undefined) {
            clearTimeout(state.forceKillTimer);
        }
    };
}

async function publishChildIdentity(
    context: GuardMonitorContext,
    state: MonitorState,
    detachListeners: () => void
): Promise<void> {
    if (context.child.pid === undefined) {
        return;
    }
    const childPid = context.child.pid;
    state.childStartedAt = processStartedAt(childPid);
    if (state.childStartedAt !== undefined) {
        context.tree.identities.set(childPid, state.childStartedAt);
    }
    let publicationTarget = 'capacity reservation';
    try {
        setSessionProcessIdentity(context.session, context.processToken, childPid);
        publicationTarget = 'guard storage';
        context.storage.recordProcesses(
            state.childStartedAt === undefined ? undefined : { pid: childPid, startedAt: state.childStartedAt },
            context.tree.identities
        );
    } catch (error) {
        terminateProcessTree(childPid, 'SIGKILL', context.tree, context.processToken, processTreeHost);
        const cleaned = await cleanupStorage(context, state);
        detachListeners();
        const code = processSignalErrno(error);
        const errno = Object.hasOwn(osConstants.errno, code) ? code : 'unknown';
        throw new Error(
            `validation process identity could not be published (${publicationTarget}, ${errno})${cleaned ? '' : retainedStorageDiagnostic}`,
            { cause: error }
        );
    }
}

function sampleHostPressure(context: GuardMonitorContext, state: MonitorState, stop: StopControls['stop']): void {
    const publishFail = !publishTrackedProcesses(context.session, context.tree);
    state.publishFailures = publishFail ? state.publishFailures + 1 : 0;
    if (state.publishFailures >= 3) {
        stop('monitor', { source: 'reservation-publication', failureStreak: state.publishFailures });
        return;
    }
    context.storage.recordProcesses(undefined, context.tree.identities);
    const diskFailure = diskStorageFailure(context.diskPaths, context.diskReserveBytes, context.input.diskSampler);
    if (diskFailure !== undefined) {
        context.output.append(Buffer.from(`\n${diskFailure.message}\n`));
        stop(diskFailure.reason, diskFailure.reason === 'monitor' ? { source: 'runtime-disk' } : undefined);
        return;
    }
    const currentAvailableBytes = context.readAvailableMemory();
    state.hostSamplerFailures = currentAvailableBytes === undefined ? state.hostSamplerFailures + 1 : 0;
    if (state.hostSamplerFailures >= 3) {
        stop('monitor', { source: 'host-memory', sharedHostFailureStreak: state.hostSamplerFailures });
    } else if (currentAvailableBytes !== undefined && currentAvailableBytes < context.memoryReserveBytes) {
        stop('pressure');
    }
}

function sampleProcess(context: GuardMonitorContext, state: MonitorState, stop: StopControls['stop']): void {
    if (context.child.pid === undefined) {
        return;
    }
    const rssBytes = sampleProcessTree(
        context.child.pid,
        context.tree,
        context.processToken,
        context.commandProcessHost
    );
    if (rssBytes === undefined) {
        state.processSamplerFailures += 1;
        if (state.processSamplerFailures >= MAX_CONSECUTIVE_PROCESS_SAMPLER_FAILURES) {
            stop('monitor', { source: 'runtime-process-tree', failureStreak: state.processSamplerFailures });
            return;
        }
    } else {
        state.processSamplerFailures = 0;
        state.peakRssBytes = Math.max(state.peakRssBytes, rssBytes);
        if (rssBytes > context.maxRssBytes) {
            stop('memory');
        }
    }
    const now = Date.now();
    if (now - state.lastHostPressureSample >= (context.input.hostSampleIntervalMs ?? hostPressureSampleIntervalMs)) {
        state.lastHostPressureSample = now;
        sampleHostPressure(context, state, stop);
    }
}

function sampleTick(context: GuardMonitorContext, state: MonitorState, stop: StopControls['stop']): void {
    try {
        sampleProcess(context, state, stop);
    } catch {
        state.hostSamplerFailures += 1;
        if (state.hostSamplerFailures >= 3) {
            stop('monitor', { source: 'interval-exception', sharedHostFailureStreak: state.hostSamplerFailures });
        }
    }
}

type SpawnedCompletion = { succeeded: true; result: GuardChildCompletion } | { succeeded: false; error: unknown };

async function completeSpawnedCommand(
    context: GuardMonitorContext,
    state: MonitorState,
    controls: StopControls,
    sampleTimer: NodeJS.Timeout,
    timeoutTimer: NodeJS.Timeout,
    detachListeners: () => void
): Promise<SpawnedCompletion> {
    try {
        const result = await context.childCompletion;
        if (
            context.child.pid !== undefined &&
            state.reason === undefined &&
            !(await waitForTreeExit(context, state, 500))
        ) {
            controls.terminateTree('SIGTERM');
            if (!(await waitForTreeExit(context, state, 1_000))) {
                controls.terminateTree('SIGKILL');
                if (!(await waitForTreeExit(context, state, 2_000))) {
                    context.output.append(
                        Buffer.from('\nprocess-tree exit could not be proved after forced cleanup\n')
                    );
                    state.reason = 'leak';
                }
            }
        }
        if (context.child.pid !== undefined && state.reason !== undefined) {
            await waitForTreeExit(context, state, 7_000);
        }
        await cleanupStorage(context, state);
        return { succeeded: true, result };
    } catch (error) {
        await cleanupStorage(context, state);
        return { succeeded: false, error };
    } finally {
        clearInterval(sampleTimer);
        clearTimeout(timeoutTimer);
        detachListeners();
        await cleanupStorage(context, state);
    }
}

function retainStorageEvidence(context: GuardMonitorContext, state: MonitorState): string | undefined {
    if (state.storageRemoved) {
        return undefined;
    }
    const census = context.evidenceState.verdict ?? 'unobserved';
    context.output.append(
        Buffer.from('\nguard storage retained: process-tree exit or storage ownership could not be proved\n')
    );
    state.reason ??= 'leak';
    return census;
}

type BlockingProcess = { status: 'unavailable' } | { status: 'available'; row: ProcessMetadata | undefined };

function appendCleanupDiagnostic(context: GuardMonitorContext, state: MonitorState): void {
    if (context.child.pid === undefined || state.treeExitProved) {
        return;
    }
    state.cleanupProcessGroup = snapshotGroup(context, context.child.pid);
    const blockingPid =
        state.blockingTreeObservation?.blockingTracked?.pid ??
        state.blockingTreeObservation?.sessionPid ??
        state.blockingTreeObservation?.ownedPid;
    let blockingProcess: BlockingProcess = { status: 'unavailable' };
    if (blockingPid !== undefined) {
        try {
            const snapshot = captureProcessGroupOfPid(blockingPid);
            if (snapshot.status === 'available') {
                blockingProcess = {
                    status: 'available',
                    row: snapshot.rows.find((row) => row.pid === blockingPid),
                };
            }
        } catch {
            blockingProcess = { status: 'unavailable' };
        }
    }
    context.output.append(
        Buffer.from(
            `\nguard cleanup diagnostic: ${JSON.stringify({
                treeExitProved: state.treeExitProved,
                lastObservation: boundedProcessTreeObservation(state.treeObservation),
                blockingObservation: boundedProcessTreeObservation(state.blockingTreeObservation),
                metadataAtReport: { processGroup: state.cleanupProcessGroup, blockingProcess },
                signalFailures: context.signalFailures.failures,
                signalFailuresTruncated: context.signalFailures.count > context.signalFailures.failures.length,
            })}\n`
        )
    );
}

function buildFinalResult(
    context: GuardMonitorContext,
    state: MonitorState,
    completion: GuardChildCompletion,
    census: string | undefined
): GuardedCommandResult {
    const tail = context.output.result();
    let processState: 'exited' | 'unknown' | 'not-started' = 'unknown';
    if (context.child.pid === undefined) {
        processState = 'not-started';
    } else if (state.treeExitProved) {
        processState = 'exited';
    }
    const guarded: GuardedCommandResult = {
        ...completion,
        signal: state.interruptedSignal ?? completion.signal,
        reason: state.reason,
        census,
        ...tail,
        peakRssBytes: state.peakRssBytes,
        maxRssBytes: context.maxRssBytes,
        durationMs: Date.now() - context.startedAt,
        cleanupEvidence: guardCleanupEvidence(context.storage, context.evidenceState.verdict, processState),
    };
    if (state.monitorStop !== undefined) {
        guarded.monitorStop = state.monitorStop;
    }
    const { code: childCode, signal: childSignal } = completion;
    if (state.reason !== undefined || childSignal !== null || childCode === null || childCode >= 128) {
        const termination: GuardTerminationDiagnostic = {
            childCode,
            childSignal,
            interruptedSignal: state.interruptedSignal ?? null,
            parentPid: process.pid,
            childPid: context.child.pid ?? null,
            processGroup:
                state.stopProcessGroup ?? state.cleanupProcessGroup ?? snapshotGroup(context, context.child.pid),
        };
        if (state.childStartedAt !== undefined) {
            termination.childStartedAt = state.childStartedAt;
        }
        guarded.termination = termination;
    }
    if (!state.storageRemoved || (context.child.pid !== undefined && !state.treeExitProved)) {
        guarded.cleanupUnproved = true;
    }
    return guarded;
}

export async function monitorGuardedCommand(context: GuardMonitorContext): Promise<GuardedCommandResult> {
    const state = createMonitorState();
    void context.childCompletion.catch(deferChildFailure);
    const controls = createStopControls(context, state);
    const detachListeners = installSignalHandlers(context, state, controls);
    await publishChildIdentity(context, state, detachListeners);
    context.child.stdout?.on('data', (chunk: Buffer) => context.output.append(chunk));
    context.child.stderr?.on('data', (chunk: Buffer) => context.output.append(chunk));

    try {
        sampleProcess(context, state, controls.stop);
    } catch (error) {
        controls.terminateTree('SIGKILL');
        const cleaned = await cleanupStorage(context, state);
        detachListeners();
        rethrowWithRetainedStorage(error, cleaned);
    }
    const sampleTimer = setInterval(
        () => sampleTick(context, state, controls.stop),
        context.input.sampleIntervalMs ?? defaultSampleIntervalMs
    );
    const timeoutTimer = setTimeout(() => controls.stop('timeout'), context.timeoutMs);

    const completion = await completeSpawnedCommand(
        context,
        state,
        controls,
        sampleTimer,
        timeoutTimer,
        detachListeners
    );
    if (!completion.succeeded) {
        rethrowWithRetainedStorage(completion.error, state.storageRemoved);
    }
    const census = retainStorageEvidence(context, state);
    appendCleanupDiagnostic(context, state);
    return buildFinalResult(context, state, completion.result, census);
}
