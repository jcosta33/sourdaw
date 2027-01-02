import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type SleepInhibitorHandle = {
    active: boolean;
    warning: string | null;
    stop: () => void;
};

export type SpawnedSleepProcess = {
    kill: () => boolean | void;
    unref?: () => void;
    on?: (event: 'error', listener: (error: Error) => void) => unknown;
};

export type SleepInhibitorSpawn = (
    command: string,
    args: readonly string[],
    options: { stdio: 'ignore' }
) => SpawnedSleepProcess;

export type StartSleepInhibitorOptions = {
    enabled?: boolean;
    platform?: NodeJS.Platform;
    pid?: number;
    spawnProcess?: SleepInhibitorSpawn;
};

export type TempSoakWorkspace = {
    dir: string;
    projectPath: string;
    cleanup: () => void;
};

function isEsrchError(error: unknown): boolean {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ESRCH';
}

export function startSleepInhibitor(options: StartSleepInhibitorOptions = {}): SleepInhibitorHandle {
    if (options.enabled === false) {
        return { active: false, warning: null, stop: () => undefined };
    }

    const targetPlatform = options.platform ?? process.platform;
    if (targetPlatform !== 'darwin') {
        return {
            active: false,
            warning: [
                `Host sleep prevention is not automatic on ${targetPlatform};`,
                'disable system sleep before running a multi-hour soak.',
            ].join(' '),
            stop: () => undefined,
        };
    }

    const pid = options.pid ?? process.pid;
    const spawnProcess: SleepInhibitorSpawn = options.spawnProcess ?? spawn;
    try {
        const child = spawnProcess('caffeinate', ['-i', '-w', String(pid)], {
            stdio: 'ignore',
        });
        let stopped = false;
        child.on?.('error', () => {
            stopped = true;
        });
        child.unref?.();
        return {
            active: true,
            warning: null,
            stop: () => {
                if (stopped) {
                    return;
                }
                stopped = true;
                try {
                    child.kill();
                } catch (error) {
                    if (!isEsrchError(error)) {
                        throw error;
                    }
                }
            },
        };
    } catch {
        return {
            active: false,
            warning: 'Failed to launch caffeinate; disable system sleep before running a multi-hour soak.',
            stop: () => undefined,
        };
    }
}

export function createTempSoakWorkspace(baseTmpDir?: string): TempSoakWorkspace {
    const dir = mkdtempSync(join(baseTmpDir ?? tmpdir(), 'sourdaw-soak-'));
    const projectPath = join(dir, 'soak-session.sdaw');
    let cleaned = false;
    return {
        dir,
        projectPath,
        cleanup: () => {
            if (cleaned) {
                return;
            }
            cleaned = true;
            rmSync(dir, { recursive: true, force: true });
        },
    };
}
