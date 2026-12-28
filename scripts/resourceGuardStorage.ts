import { randomUUID } from 'node:crypto';
import {
    closeSync,
    constants,
    fstatSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    readdirSync,
    realpathSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { resolvePrimaryRoot } from './githubAppIdentity.ts';
import { guardStorageRootFor } from './resourceGuardDisk.ts';

export const DEFAULT_DISK_RESERVE_BYTES = 5 * 1024 ** 3;
export const DISK_RESERVE_ENV = 'SOURDAW_GUARD_DISK_RESERVE_MIB';

const guardStorageTokenPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type StorageProcessIdentity = { pid: number; startedAt: string; startTicks?: number };

export type StorageOwner = {
    version: 1;
    token: string;
    directoryIdentity: string;
    owner: StorageProcessIdentity;
    phase: 'ready' | 'spawning' | 'running';
    child?: StorageProcessIdentity;
    tracked: StorageProcessIdentity[];
};

export type StorageRecoveryPorts = {
    identityState: (identity: StorageProcessIdentity) => 'alive' | 'dead' | 'unknown';
    sessionState?: (
        owner: StorageOwner,
        tempDirectory: string,
        currentTempDirectory?: string
    ) => 'alive' | 'dead' | 'unknown';
    localReleaseAllowed?: (owner: StorageOwner, tempDirectory: string, currentTempDirectory?: string) => boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOptionalStartTicks(value: unknown): value is number | undefined {
    return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}

function parseIdentity(value: unknown): StorageProcessIdentity | undefined {
    if (
        !isRecord(value) ||
        typeof value.pid !== 'number' ||
        !Number.isInteger(value.pid) ||
        value.pid <= 0 ||
        value.pid > 2 ** 31 - 1 ||
        typeof value.startedAt !== 'string' ||
        value.startedAt.trim() !== value.startedAt ||
        value.startedAt.length === 0 ||
        value.startedAt.length > 200 ||
        !isOptionalStartTicks(value.startTicks)
    ) {
        return undefined;
    }
    return { pid: value.pid, startedAt: value.startedAt, startTicks: value.startTicks };
}

function parseOwner(value: unknown, token: string): StorageOwner | undefined {
    if (
        !isRecord(value) ||
        value.version !== 1 ||
        value.token !== token ||
        typeof value.directoryIdentity !== 'string' ||
        !/^\d+:\d+$/.test(value.directoryIdentity) ||
        (value.phase !== 'ready' && value.phase !== 'spawning' && value.phase !== 'running') ||
        !Array.isArray(value.tracked) ||
        value.tracked.length > 8192
    ) {
        return undefined;
    }
    const owner = parseIdentity(value.owner);
    const child = value.child === undefined ? undefined : parseIdentity(value.child);
    const tracked = value.tracked.map(parseIdentity);
    if (
        owner === undefined ||
        (value.child !== undefined && child === undefined) ||
        (value.phase === 'running' && child === undefined) ||
        tracked.some((identity) => identity === undefined)
    ) {
        return undefined;
    }
    const parsed: StorageOwner = {
        version: 1,
        token,
        directoryIdentity: value.directoryIdentity,
        owner,
        phase: value.phase,
        tracked: tracked.filter((identity): identity is StorageProcessIdentity => identity !== undefined),
    };
    if (child !== undefined) {
        parsed.child = child;
    }
    return parsed;
}

function directoryIdentity(path: string): string {
    const metadata = lstatSync(path, { bigint: true });
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
        throw new Error(`guard storage must be a real directory: ${path}`);
    }
    return `${metadata.dev}:${metadata.ino}`;
}

function ensureStorageRoot(root: string): void {
    let ancestor = resolve(root);
    const missing: string[] = [];
    while (true) {
        try {
            directoryIdentity(ancestor);
            break;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                throw error;
            }
            missing.push(ancestor);
            ancestor = dirname(ancestor);
        }
    }
    while (ancestor !== dirname(ancestor)) {
        ancestor = dirname(ancestor);
        directoryIdentity(ancestor);
    }
    for (const path of missing.reverse()) {
        try {
            mkdirSync(path, { mode: 0o700 });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                throw error;
            }
        }
        directoryIdentity(path);
    }
}

export function resolveGuardStorageRoot(cwd: string): string {
    let primary: string;
    try {
        primary = resolvePrimaryRoot(undefined, cwd);
    } catch (error) {
        if (!(error instanceof Error) || !error.message.includes('not a git repository')) {
            throw error;
        }
        primary = realpathSync(cwd);
    }
    return guardStorageRootFor(primary);
}

export function readStorageOwner(path: string, token: string): StorageOwner | undefined {
    const identity = directoryIdentity(path);
    directoryIdentity(join(path, 'tmp'));
    const ownerMetadata = lstatSync(join(path, 'owner.json'));
    if (!ownerMetadata.isFile() || ownerMetadata.isSymbolicLink()) {
        return undefined;
    }
    const fd = openSync(join(path, 'owner.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const metadata = fstatSync(fd);
        if (!metadata.isFile() || metadata.size > 1024 ** 2) {
            return undefined;
        }
        const owner = parseOwner(JSON.parse(readFileSync(fd, 'utf8')), token);
        return owner?.directoryIdentity === identity ? owner : undefined;
    } finally {
        closeSync(fd);
    }
}

function writeStorageOwner(path: string, owner: StorageOwner): void {
    if (directoryIdentity(path) !== owner.directoryIdentity) {
        throw new Error('guard storage ownership changed');
    }
    const candidate = join(path, `owner-${randomUUID()}.candidate`);
    writeFileSync(candidate, `${JSON.stringify(owner)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(candidate, join(path, 'owner.json'));
}

function ownerProcessesDead(owner: StorageOwner, tempDirectory: string, ports: StorageRecoveryPorts): boolean {
    if (ports.identityState(owner.owner) !== 'dead') {
        return false;
    }
    if (owner.child !== undefined && ports.identityState(owner.child) !== 'dead') {
        return false;
    }
    for (const tracked of owner.tracked) {
        if (ports.identityState(tracked) !== 'dead') {
            return false;
        }
    }
    if (ports.sessionState !== undefined) {
        return ports.sessionState(owner, tempDirectory, tempDirectory) === 'dead';
    }
    return true;
}

export function recoverGuardStorage(
    root: string,
    ports: StorageRecoveryPorts,
    _reclaimer?: StorageProcessIdentity
): void {
    ensureStorageRoot(root);
    const tokens = readdirSync(root).filter((token) => guardStorageTokenPattern.test(token));
    for (const token of tokens) {
        const path = join(root, token);
        try {
            const owner = readStorageOwner(path, token);
            if (owner === undefined) {
                continue;
            }
            const tempDirectory = join(path, 'tmp');
            if (!ownerProcessesDead(owner, tempDirectory, ports)) {
                continue;
            }
            if (directoryIdentity(path) !== owner.directoryIdentity) {
                continue;
            }
            rmSync(path, { recursive: true, force: true });
        } catch {
            // Malformed records, raced paths, and symlinks grant no deletion.
        }
    }
}

export function createGuardStorage(input: {
    root: string;
    token: string;
    owner: StorageProcessIdentity;
    ports: StorageRecoveryPorts;
}): {
    tempDirectory: string;
    markSpawning: () => void;
    recordProcesses: (
        child: StorageProcessIdentity | undefined,
        tracked: ReadonlyMap<number, string | undefined>
    ) => void;
    release: (treeStopped: boolean) => Promise<boolean>;
    payloadPath: () => string;
    evidence: () => { owner: StorageOwner; removed: boolean };
} {
    if (!guardStorageTokenPattern.test(input.token) || parseIdentity(input.owner) === undefined) {
        throw new Error('guard storage requires a valid token and supervisor identity');
    }
    recoverGuardStorage(input.root, input.ports, input.owner);
    const path = join(input.root, input.token);
    mkdirSync(path, { mode: 0o700 });
    const tempDirectory = join(path, 'tmp');
    mkdirSync(tempDirectory, { mode: 0o700 });
    writeFileSync(join(tempDirectory, 'package.json'), '{}\n', { mode: 0o600, flag: 'wx' });
    let owner: StorageOwner = {
        version: 1,
        token: input.token,
        directoryIdentity: directoryIdentity(path),
        owner: input.owner,
        phase: 'ready',
        tracked: [],
    };
    writeStorageOwner(path, owner);
    let verifiedOwner: StorageOwner = owner;
    let observedRemoval = false;
    return {
        evidence: () => ({ owner: verifiedOwner, removed: observedRemoval }),
        tempDirectory,
        payloadPath: () => path,
        markSpawning: () => {
            owner = { ...owner, phase: 'spawning' };
            writeStorageOwner(path, owner);
            verifiedOwner = owner;
        },
        recordProcesses: (child, tracked) => {
            const nextOwner: StorageOwner = {
                ...owner,
                tracked: Array.from(tracked).flatMap(([pid, startedAt]) =>
                    startedAt === undefined ? [] : [{ pid, startedAt }]
                ),
            };
            if (child !== undefined) {
                nextOwner.child = child;
                nextOwner.phase = 'running';
            }
            owner = nextOwner;
            writeStorageOwner(path, owner);
            verifiedOwner = owner;
        },
        release: (treeStopped) => {
            if (!treeStopped) {
                return Promise.resolve(false);
            }
            return new Promise((resolve) => {
                let allowed = true;
                if (input.ports.localReleaseAllowed !== undefined) {
                    allowed = input.ports.localReleaseAllowed(owner, tempDirectory, tempDirectory);
                } else if (input.ports.sessionState !== undefined) {
                    allowed = input.ports.sessionState(owner, tempDirectory, tempDirectory) === 'dead';
                }
                if (!allowed) {
                    resolve(false);
                    return;
                }
                if (directoryIdentity(path) !== owner.directoryIdentity) {
                    resolve(false);
                    return;
                }
                rmSync(path, { recursive: true, force: true });
                observedRemoval = true;
                resolve(true);
            });
        },
    };
}

export { availableDiskBytes, diskStorageFailure } from './resourceGuardDisk.ts';
