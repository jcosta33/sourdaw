import { randomUUID } from 'node:crypto';
import {
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import {
    resolveAdmissionRoot,
    type DefaultAdmissionRootPorts,
} from '../resourceGuardAdmissionRoot.ts';
import { isSameProcess } from '../resourceGuardProcessTree.ts';
import {
    isFileSystemError,
    isRecord,
    type LockOwner,
    type ResourceLock,
} from './contracts.ts';
import { processStartedAt, processTreeHost } from './process-census.ts';

const lockName = 'sourdaw-validation.lock';

function resourceLockPath(root: string): string {
    return join(root, lockName);
}

function parseLockOwner(text: string): LockOwner {
    const value: unknown = JSON.parse(text);
    if (
        !isRecord(value) ||
        typeof value.token !== 'string' ||
        typeof value.pid !== 'number' ||
        typeof value.cwd !== 'string' ||
        typeof value.command !== 'string' ||
        typeof value.startedAt !== 'string' ||
        typeof value.processStartedAt !== 'string'
    ) {
        throw new Error('validation lock owner is malformed');
    }
    return {
        token: value.token,
        pid: value.pid,
        cwd: value.cwd,
        command: value.command,
        startedAt: value.startedAt,
        processStartedAt: value.processStartedAt,
    };
}

function readOwner(path: string): LockOwner {
    return parseLockOwner(readFileSync(join(path, 'owner.json'), 'utf8'));
}

export class RecoveryContention extends Error {}

function withReaper<Result>(path: string, action: () => Result): Result {
    const reaperPath = `${path}.reaper`;
    try {
        mkdirSync(reaperPath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new RecoveryContention(`validation lock recovery is busy at ${reaperPath}`, { cause: error });
        }
        throw error;
    }
    try {
        return action();
    } finally {
        rmSync(reaperPath, { recursive: true, force: true });
    }
}

function createLockCandidate(
    path: string,
    command: string | undefined
): { token: string; candidatePath: string } {
    const token = randomUUID();
    const candidatePath = `${path}.candidate-${token}`;
    const currentProcessStart = processStartedAt(process.pid);
    if (currentProcessStart === undefined) {
        throw new Error('cannot identify the current process for validation admission');
    }
    const owner: LockOwner = {
        token,
        pid: process.pid,
        cwd: process.cwd(),
        command: command ?? process.argv.join(' '),
        startedAt: new Date().toISOString(),
        processStartedAt: currentProcessStart,
    };
    mkdirSync(candidatePath);
    writeFileSync(join(candidatePath, 'owner.json'), `${JSON.stringify(owner, null, 2)}\n`, 'utf8');
    return { token, candidatePath };
}

export function isCurrentProcess(owner: LockOwner): boolean {
    return isSameProcess(owner.pid, owner.processStartedAt, processTreeHost);
}

export function acquireResourceLock(
    input: { root?: string; command?: string; admissionRootPorts?: DefaultAdmissionRootPorts } = {}
): ResourceLock {
    const root = resolveAdmissionRoot(input.root, process.env, input.admissionRootPorts);
    const path = resourceLockPath(root);
    const { token, candidatePath } = createLockCandidate(path, input.command);

    let published = false;
    while (!published) {
        try {
            renameSync(candidatePath, path);
            published = true;
            continue;
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'EEXIST' && code !== 'ENOTEMPTY') {
                rmSync(candidatePath, { recursive: true, force: true });
                throw error;
            }
        }

        let current: LockOwner;
        try {
            current = readOwner(path);
        } catch (error) {
            if (isFileSystemError(error, 'ENOENT')) {
                continue;
            }
            try {
                withReaper(path, () => {
                    try {
                        readOwner(path);
                        return;
                    } catch (recheckError) {
                        if (isFileSystemError(recheckError, 'ENOENT')) {
                            return;
                        }
                    }
                    const corruptPath = `${path}.corrupt-${randomUUID()}`;
                    renameSync(path, corruptPath);
                    rmSync(corruptPath, { recursive: true, force: true });
                });
                continue;
            } catch (recoveryError) {
                rmSync(candidatePath, { recursive: true, force: true });
                if (recoveryError instanceof RecoveryContention) {
                    throw recoveryError;
                }
                throw new Error(`validation lock at ${path} is unreadable and cannot be quarantined`, {
                    cause: recoveryError,
                });
            }
        }
        if (isCurrentProcess(current)) {
            rmSync(candidatePath, { recursive: true, force: true });
            throw new Error(
                `validation is busy: pid ${current.pid} running ${current.command} since ${current.startedAt} from ${current.cwd}`
            );
        }

        try {
            withReaper(path, () => {
                const rechecked = readOwner(path);
                if (rechecked.token !== current.token || isCurrentProcess(rechecked)) {
                    return;
                }
                const stalePath = `${path}.stale-${randomUUID()}`;
                renameSync(path, stalePath);
                rmSync(stalePath, { recursive: true, force: true });
            });
        } catch (error) {
            if (!isFileSystemError(error, 'ENOENT')) {
                rmSync(candidatePath, { recursive: true, force: true });
                throw error;
            }
        }
    }

    return {
        path,
        token,
        release: () => {
            try {
                if (readOwner(path).token === token) {
                    rmSync(path, { recursive: true, force: true });
                }
            } catch (error) {
                // Never remove ownership that cannot be proved.
                if (isFileSystemError(error, 'ENOENT')) {
                    return;
                }
            }
        },
    };
}
