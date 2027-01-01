import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { platform } from 'node:os';
import { parse } from 'node:path';

import { profiles, resolveDefaultMaxRssBytes } from '../resourceGuardBudgets.ts';
import { createProcessTreeState, processSignalErrno, type ProcessTreeHost } from '../resourceGuardProcessTree.ts';
import { createGuardStorage, diskStorageFailure, resolveGuardStorageRoot } from '../resourceGuardStorage.ts';

import {
    retainedStorageDiagnostic,
    type GuardedCommandInput,
    type GuardedCommandResult,
    type GuardEvidenceState,
    type GuardStorage,
    type ResourceSession,
} from './contracts.ts';
import { defaultStoragePorts, processStartedAt, processTreeHost } from './process-census.ts';
import {
    availableMemoryBytes,
    boundedEnvironment,
    defaultMemoryReserveBytes,
    defaultOutputLimitBytes,
    minimumCommandBudgetBytes,
    resolveDiskReserveBytes,
} from './resource-bounds.ts';
import {
    createSignalFailureState,
    monitorGuardedCommand,
    type GuardChildCompletion,
    type GuardSignalFailureState,
} from './run-monitor.ts';
import { earlyGuardedResult, guardCleanupEvidence, OutputTail, rethrowWithRetainedStorage } from './run-result.ts';
import { enterResourceSession, releaseResourceSession } from './session-admission.ts';

type GuardRunConfig = {
    input: GuardedCommandInput;
    cwd: string;
    sourceEnv: NodeJS.ProcessEnv;
    diskReserveBytes: number;
    timeoutMs: number;
    output: OutputTail;
    memoryReserveBytes: number;
    readAvailableMemory: () => number | undefined;
    maxRssBytes: number;
    processToken: string;
    baseProcessHost: ProcessTreeHost;
    diskPaths: string[];
};

function resolveGuardRunConfig(input: GuardedCommandInput): GuardRunConfig {
    const profile = profiles[input.profile];
    const cwd = input.cwd ?? process.cwd();
    const sourceEnv = input.env ?? process.env;
    const diskReserveBytes = resolveDiskReserveBytes(input.diskReserveBytes, sourceEnv);
    const timeoutMs = input.timeoutMs ?? profile.timeoutMs;
    let output: OutputTail;
    if (input.showOutput === true) {
        output = new OutputTail();
    } else {
        output = new OutputTail(input.outputLimitBytes ?? defaultOutputLimitBytes);
    }
    const memoryReserveBytes = input.memoryReserveBytes ?? defaultMemoryReserveBytes;
    const readAvailableMemory = input.memorySampler ?? (() => input.availableMemoryBytes ?? availableMemoryBytes());
    const maxRssBytes =
        input.maxRssBytes ??
        resolveDefaultMaxRssBytes({ profile: input.profile, command: input.command, args: input.args });
    const systemVolume = platform() === 'win32' ? parse(process.env.SystemRoot ?? process.execPath).root : '/';
    return {
        input,
        cwd,
        sourceEnv,
        diskReserveBytes,
        timeoutMs,
        output,
        memoryReserveBytes,
        readAvailableMemory,
        maxRssBytes,
        processToken: randomUUID(),
        baseProcessHost: input.processHost ?? processTreeHost,
        diskPaths: [systemVolume],
    };
}

function hasRecheckedCapacity(config: GuardRunConfig): boolean {
    const recheckedAvailableBytes = config.readAvailableMemory();
    return (
        recheckedAvailableBytes !== undefined &&
        recheckedAvailableBytes >= config.memoryReserveBytes + config.maxRssBytes
    );
}

async function admitGuardSession(config: GuardRunConfig): Promise<ResourceSession> {
    let recheckWaitReported = false;
    for (;;) {
        const candidate = await enterResourceSession({
            root: config.input.admissionRoot,
            command: [config.input.command, ...config.input.args].join(' '),
            requiredRssBytes: config.maxRssBytes,
            memorySampler: config.readAvailableMemory,
            memoryReserveBytes: config.memoryReserveBytes,
            waitIntervalMs: config.input.admissionWaitIntervalMs,
            onWait: (message) => console.error(message),
            processToken: config.processToken,
            orphanTimeoutMs: config.timeoutMs,
            confirmAdmission: () => hasRecheckedCapacity(config),
        });
        if (candidate.owned || hasRecheckedCapacity(config)) {
            return candidate;
        }
        if (!recheckWaitReported) {
            console.error('waiting for validation capacity: memory changed during admission');
            recheckWaitReported = true;
        }
        await new Promise((resolve) => setTimeout(resolve, config.input.admissionWaitIntervalMs ?? 1_000));
    }
}

function checkGuardStart(config: GuardRunConfig, session: ResourceSession): GuardedCommandResult | undefined {
    let availableBytes: number | undefined;
    try {
        availableBytes = config.readAvailableMemory();
    } catch (error) {
        releaseResourceSession(session);
        throw error;
    }
    let permittedRssBytes = 0;
    if (availableBytes !== undefined) {
        permittedRssBytes = availableBytes - config.memoryReserveBytes;
    }
    let requiredBudgetBytes = minimumCommandBudgetBytes;
    if (session.owned) {
        requiredBudgetBytes = config.maxRssBytes;
    }
    if (availableBytes === undefined || permittedRssBytes < requiredBudgetBytes) {
        releaseResourceSession(session);
        let message = `available memory leaves less than ${Math.ceil(requiredBudgetBytes / 1024 ** 2)} MiB after the system reserve`;
        if (availableBytes === undefined) {
            message = 'available memory could not be measured';
        }
        const result = earlyGuardedResult(config.maxRssBytes, 'pressure', message);
        if (availableBytes !== undefined) {
            result.refusedBeforeStart = true;
        }
        return result;
    }
    if (config.baseProcessHost.processTable() === undefined) {
        releaseResourceSession(session);
        return {
            ...earlyGuardedResult(config.maxRssBytes, 'monitor', 'process memory monitoring is unavailable'),
            monitorStop: { source: 'admission-process-table' },
        };
    }
    return undefined;
}

type GuardStorageSetup = {
    storage: GuardStorage;
    evidenceState: GuardEvidenceState;
};

function openGuardStorage(config: GuardRunConfig, session: ResourceSession): GuardStorageSetup {
    const storagePorts = defaultStoragePorts(config.input.storageHost);
    const evidenceState: GuardEvidenceState = { verdict: undefined };
    const baseSessionState = storagePorts.sessionState;
    if (baseSessionState !== undefined) {
        storagePorts.sessionState = (owner, tempDirectory, currentTempDirectory) => {
            const verdict = baseSessionState(owner, tempDirectory, currentTempDirectory);
            if (owner.token === config.processToken) {
                evidenceState.verdict = verdict;
            }
            return verdict;
        };
    }

    let storage: GuardStorage;
    try {
        const supervisorStart = processStartedAt(process.pid);
        if (supervisorStart === undefined) {
            throw new Error('cannot identify the current process for guard storage');
        }
        storage = (config.input.storageFactory ?? createGuardStorage)({
            root: config.input.storageRoot ?? resolveGuardStorageRoot(config.cwd),
            token: config.processToken,
            owner: { pid: process.pid, startedAt: supervisorStart },
            ports: storagePorts,
        });
    } catch (error) {
        releaseResourceSession(session);
        throw error;
    }
    return { storage, evidenceState };
}

async function releaseBeforeSpawn(storage: GuardStorage, session: ResourceSession): Promise<boolean> {
    const removed = await storage.release(true).catch(() => false);
    releaseResourceSession(session);
    return removed;
}

async function checkAdmissionDisk(
    config: GuardRunConfig,
    session: ResourceSession,
    storage: GuardStorage,
    evidenceState: GuardEvidenceState
): Promise<GuardedCommandResult | undefined> {
    const admissionDiskFailure = diskStorageFailure(
        config.diskPaths,
        config.diskReserveBytes,
        config.input.diskSampler
    );
    if (admissionDiskFailure === undefined) {
        return undefined;
    }
    const removed = await releaseBeforeSpawn(storage, session);
    const diskResult = earlyGuardedResult(
        config.maxRssBytes,
        admissionDiskFailure.reason,
        `${admissionDiskFailure.message}${removed ? '' : retainedStorageDiagnostic}`,
        guardCleanupEvidence(storage, evidenceState.verdict, 'not-started')
    );
    if (admissionDiskFailure.reason === 'pressure' && removed) {
        diskResult.refusedBeforeStart = true;
    }
    if (admissionDiskFailure.reason === 'monitor') {
        diskResult.monitorStop = { source: 'admission-disk' };
    }
    return diskResult;
}

function commandProcessHost(
    baseProcessHost: ProcessTreeHost,
    signalFailures: GuardSignalFailureState
): ProcessTreeHost {
    return {
        ...baseProcessHost,
        kill: (pid, signal) => {
            try {
                return baseProcessHost.kill(pid, signal);
            } catch (error) {
                const errno = processSignalErrno(error);
                if (signal !== 0 && errno !== 'ESRCH') {
                    signalFailures.count += 1;
                    if (signalFailures.failures.length < 16) {
                        signalFailures.failures.push({ pid, signal, errno });
                    }
                }
                throw error;
            }
        },
    };
}

export async function runGuardedCommand(input: GuardedCommandInput): Promise<GuardedCommandResult> {
    const config = resolveGuardRunConfig(input);
    const session = await admitGuardSession(config);
    const earlyResult = checkGuardStart(config, session);
    if (earlyResult !== undefined) {
        return earlyResult;
    }

    const storageSetup = openGuardStorage(config, session);
    const diskResult = await checkAdmissionDisk(config, session, storageSetup.storage, storageSetup.evidenceState);
    if (diskResult !== undefined) {
        return diskResult;
    }

    const startedAt = Date.now();
    const tree = createProcessTreeState();
    const signalFailures = createSignalFailureState();
    const processHost = commandProcessHost(config.baseProcessHost, signalFailures);
    let child: ReturnType<typeof spawn>;
    try {
        storageSetup.storage.markSpawning();
        child = spawn(input.command, input.args, {
            cwd: config.cwd,
            env: boundedEnvironment(
                session,
                config.sourceEnv,
                config.processToken,
                Math.floor(config.maxRssBytes / 1024 ** 2),
                storageSetup.storage.tempDirectory,
                config.diskReserveBytes
            ),
            detached: platform() !== 'win32',
            stdio: ['ignore', 'pipe', 'pipe'],
        });
    } catch (error) {
        rethrowWithRetainedStorage(error, await releaseBeforeSpawn(storageSetup.storage, session));
    }

    const childCompletion = new Promise<GuardChildCompletion>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => resolve({ code, signal }));
    });
    return monitorGuardedCommand({
        input,
        child,
        childCompletion,
        commandProcessHost: processHost,
        tree,
        signalFailures,
        processToken: config.processToken,
        session,
        storage: storageSetup.storage,
        evidenceState: storageSetup.evidenceState,
        output: config.output,
        maxRssBytes: config.maxRssBytes,
        memoryReserveBytes: config.memoryReserveBytes,
        timeoutMs: config.timeoutMs,
        readAvailableMemory: config.readAvailableMemory,
        diskPaths: config.diskPaths,
        diskReserveBytes: config.diskReserveBytes,
        startedAt,
    });
}
