import { spawn, type ChildProcess } from 'node:child_process';

import {
    loadValidatedContext,
    nativePorts,
    type UnitIsolationContext,
    type UnitIsolationPorts,
} from './unitShardContext.ts';
import {
    droppedCommandArgs,
    finalizeUnitPhase,
    listIsolatedAccountProcesses,
    readIsolatedVitestProgress,
    sweepIsolatedAccount,
} from './unitShardExecution.ts';

export type MonitoredUnitIsolationPorts = UnitIsolationPorts & {
    spawn?: (file: string, args: string[], options: { cwd: string; stdio: 'inherit' | 'pipe' }) => ChildProcess;
    now?: () => number;
    setInterval?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
    clearInterval?: (timer: ReturnType<typeof setInterval>) => void;
    onSignal?: (signal: 'SIGINT' | 'SIGTERM', listener: () => void) => () => void;
    stallTimeoutMs?: number;
    stallPollMs?: number;
    killGraceMs?: number;
};

export const DEFAULT_STALL_TIMEOUT_MS = 600_000;
export const DEFAULT_STALL_POLL_MS = 30_000;
export const DEFAULT_KILL_GRACE_MS = 5_000;
export const POST_KILL_WAIT_MS = 2_000;

type ResolvedMonitorOptions = {
    now: () => number;
    spawnChild: NonNullable<MonitoredUnitIsolationPorts['spawn']>;
    scheduleInterval: NonNullable<MonitoredUnitIsolationPorts['setInterval']>;
    cancelInterval: NonNullable<MonitoredUnitIsolationPorts['clearInterval']>;
    subscribeSignal: NonNullable<MonitoredUnitIsolationPorts['onSignal']>;
    isShardPhase: boolean;
    stallTimeoutMs: number;
    stallPollMs: number;
    killGraceMs: number;
};

type StallMonitorParams = {
    ports: UnitIsolationPorts;
    context: UnitIsolationContext;
    monitor: ResolvedMonitorOptions;
    isActive: () => boolean;
    onStall: (reason: string) => void;
};

export function dumpIsolatedDiagnostics(
    ports: UnitIsolationPorts,
    context: UnitIsolationContext,
    phase: string,
    shard: string | undefined,
    reason: string
): void {
    console.error(
        `unit isolation diagnostic (${reason}) phase=${phase}${shard === undefined ? '' : ` shard=${shard}`} uid=${context.uid}`
    );
    const processes = listIsolatedAccountProcesses(ports, context);
    if (processes === undefined) {
        console.error(`active uid=${context.uid} processes: unavailable`);
    } else if (processes.length === 0) {
        console.error(`active uid=${context.uid} processes: (none)`);
    } else {
        console.error(`active uid=${context.uid} processes:`);
        for (const proc of processes) {
            console.error(
                `  pid=${proc.pid} ppid=${proc.ppid} elapsed=${proc.elapsed} state=${proc.state} cmd=${proc.command}`
            );
        }
    }
    const progress = readIsolatedVitestProgress(ports, context);
    if (progress === undefined) {
        console.error('vitest progress: unavailable');
        return;
    }
    console.error(`vitest progress dir: ${progress.progressDir}`);
    console.error(
        `vitest modules-in-flight: ${progress.inFlightModules.length === 0 ? '(none)' : progress.inFlightModules.join(', ')}`
    );
    console.error(
        `vitest module-ended: ${progress.lastCompletedFile ?? '(none)'}${progress.lastCompletedAt ? ` (${progress.lastCompletedAt})` : ''}`
    );
    console.error(
        `vitest case-ready: ${progress.activeCase ?? '(none)'}${progress.activeCaseAt ? ` (${progress.activeCaseAt})` : ''}`
    );
    if (progress.runEndDetail !== undefined || progress.runEndAt !== undefined) {
        console.error(
            `vitest run-end: ${progress.runEndDetail ?? ''}${progress.runEndAt ? ` (${progress.runEndAt})` : ''}`
        );
    }
}

export async function stopChildHandle(child: ChildProcess, graceMs: number): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) {
        return;
    }
    const exited = new Promise<true>((_resolve) => {
        child.once('exit', () => _resolve(true));
    });
    const waitWithin = async (ms: number): Promise<boolean> => {
        if (child.exitCode !== null || child.signalCode !== null) {
            return true;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timedOut = new Promise<false>((_resolve) => {
            timer = setTimeout(() => _resolve(false), ms);
        });
        try {
            return await Promise.race([exited, timedOut]);
        } finally {
            clearTimeout(timer);
        }
    };
    try {
        child.kill('SIGTERM');
    } catch (error) {
        console.error(
            `unit isolation failed to send SIGTERM: ${error instanceof Error ? error.message : String(error)}`
        );
        return;
    }
    if (!(await waitWithin(graceMs))) {
        try {
            child.kill('SIGKILL');
        } catch (error) {
            console.error(
                `unit isolation failed to send SIGKILL: ${error instanceof Error ? error.message : String(error)}`
            );
            return;
        }
        await waitWithin(POST_KILL_WAIT_MS);
    }
}

function resolveMonitorOptions(phase: string, ports: MonitoredUnitIsolationPorts): ResolvedMonitorOptions {
    const isShardPhase = phase === 'shard' || phase === 'coverage-shard';
    return {
        now: ports.now ?? (() => performance.now()),
        spawnChild:
            ports.spawn ?? ((file, args, options) => spawn(file, args, { cwd: options.cwd, stdio: options.stdio })),
        scheduleInterval: ports.setInterval ?? ((fn, ms) => setInterval(fn, ms)),
        cancelInterval: ports.clearInterval ?? ((timer) => clearInterval(timer)),
        subscribeSignal:
            ports.onSignal ??
            ((signal, listener) => {
                process.on(signal, listener);
                return () => {
                    process.off(signal, listener);
                };
            }),
        isShardPhase,
        stallTimeoutMs: ports.stallTimeoutMs ?? (isShardPhase ? DEFAULT_STALL_TIMEOUT_MS : 0),
        stallPollMs: ports.stallPollMs ?? DEFAULT_STALL_POLL_MS,
        killGraceMs: ports.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
    };
}

function startStallMonitor(params: StallMonitorParams): () => void {
    const { ports, context, monitor, isActive, onStall } = params;
    if (!monitor.isShardPhase || monitor.stallTimeoutMs <= 0 || monitor.stallPollMs <= 0) {
        return () => {};
    }
    let lastMarker: string | undefined;
    let lastChangeAt = monitor.now();
    const timer = monitor.scheduleInterval(() => {
        if (!isActive()) {
            return;
        }
        const progress = readIsolatedVitestProgress(ports, context);
        const currentNow = monitor.now();
        if (progress !== undefined) {
            const marker = `${progress.progressDir}:${progress.newestMtimeMs}`;
            if (marker !== lastMarker) {
                lastMarker = marker;
                lastChangeAt = currentNow;
                return;
            }
        }
        if (currentNow - lastChangeAt >= monitor.stallTimeoutMs) {
            onStall(`stalled for ${Math.round(monitor.stallTimeoutMs / 1000)} s without progress`);
        }
    }, monitor.stallPollMs);
    return () => {
        monitor.cancelInterval(timer);
    };
}

export async function launchMonitoredUnitPhase(
    path: string,
    phase: string,
    shard: string | undefined,
    ports: MonitoredUnitIsolationPorts = nativePorts()
): Promise<number> {
    const context = loadValidatedContext(path, ports);
    const monitor = resolveMonitorOptions(phase, ports);
    const start = monitor.now();
    const child = monitor.spawnChild('/usr/bin/sudo', droppedCommandArgs(context, phase, shard), {
        cwd: '/',
        stdio: 'inherit',
    });

    return await new Promise<number>((_resolve, reject) => {
        let settled = false;
        let aborting: Promise<void> | undefined;
        const unsubscribers: Array<() => void> = [];

        const cleanup = (): void => {
            while (unsubscribers.length > 0) {
                unsubscribers.pop()?.();
            }
        };

        const abortPhase = (reason: string): void => {
            if (settled || aborting !== undefined) {
                return;
            }
            cleanup();
            aborting = (async () => {
                try {
                    dumpIsolatedDiagnostics(ports, context, phase, shard, reason);
                    await stopChildHandle(child, monitor.killGraceMs);
                    sweepIsolatedAccount(ports, context);
                    settled = true;
                    _resolve(1);
                } catch (error) {
                    settled = true;
                    reject(error instanceof Error ? error : new Error(String(error)));
                }
            })();
        };

        for (const signal of ['SIGINT', 'SIGTERM'] as const) {
            unsubscribers.push(monitor.subscribeSignal(signal, () => abortPhase(`interrupted by ${signal}`)));
        }
        unsubscribers.push(
            startStallMonitor({
                ports,
                context,
                monitor,
                isActive: () => !settled && aborting === undefined,
                onStall: abortPhase,
            })
        );

        const finishNormal = (code: number): void => {
            if (settled || aborting !== undefined) {
                return;
            }
            settled = true;
            cleanup();
            try {
                _resolve(finalizeUnitPhase(ports, context, phase, shard, code, start, monitor.now()));
            } catch (error) {
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        };

        child.once('error', () => finishNormal(1));
        child.once('exit', (code) => finishNormal(code ?? 1));
    });
}
