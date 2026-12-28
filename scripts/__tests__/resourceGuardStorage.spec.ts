import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
    availableDiskBytes,
    createGuardStorage,
    DEFAULT_DISK_RESERVE_BYTES,
    diskStorageFailure,
    readStorageOwner,
    recoverGuardStorage,
    resolveGuardStorageRoot,
    type StorageProcessIdentity,
    type StorageRecoveryPorts,
} from '../resourceGuardStorage.ts';

const GIB = 1024 ** 3;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
    tempDirs.push(dir);
    return dir;
}

function deadPorts(): StorageRecoveryPorts {
    return {
        identityState: () => 'dead',
        sessionState: () => 'dead',
    };
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir !== undefined) {
            rmSync(dir, { recursive: true, force: true });
        }
    }
});

describe('resourceGuardStorage lifecycle and evidence', () => {
    it('creates isolated storage, writes owner.json, tracks phases, and removes on release(true)', async () => {
        const root = join(makeTempDir('rgs-lifecycle-'), 'storage');
        const token = randomUUID();
        const owner: StorageProcessIdentity = { pid: process.pid, startedAt: 'Mon Jan  1 00:00:00 2026' };

        const storage = createGuardStorage({
            root,
            token,
            owner,
            ports: deadPorts(),
        });

        expect(existsSync(storage.tempDirectory)).toBe(true);
        expect(existsSync(join(storage.tempDirectory, 'package.json'))).toBe(true);
        expect(storage.evidence()).toMatchObject({
            removed: false,
            owner: {
                version: 1,
                token,
                owner,
                phase: 'ready',
                tracked: [],
            },
        });

        storage.markSpawning();
        expect(readStorageOwner(storage.payloadPath(), token)?.phase).toBe('spawning');

        const child: StorageProcessIdentity = { pid: process.pid + 1, startedAt: 'Mon Jan  1 00:00:01 2026' };
        storage.recordProcesses(child, new Map([[child.pid, child.startedAt]]));
        const recorded = readStorageOwner(storage.payloadPath(), token);
        expect(recorded?.phase).toBe('running');
        expect(recorded?.child).toEqual(child);
        expect(recorded?.tracked).toEqual([child]);

        expect(await storage.release(false)).toBe(false);
        expect(existsSync(storage.payloadPath())).toBe(true);
        expect(storage.evidence().removed).toBe(false);

        expect(await storage.release(true)).toBe(true);
        expect(existsSync(storage.payloadPath())).toBe(false);
        expect(storage.evidence().removed).toBe(true);
    });

    it('drops undefined-start tracked identities before writing the storage owner', () => {
        const root = join(makeTempDir('rgs-undefined-start-'), 'storage');
        const token = randomUUID();
        const storage = createGuardStorage({
            root,
            token,
            owner: { pid: process.pid, startedAt: 'Mon Jan  1 00:00:00 2026' },
            ports: deadPorts(),
        });
        storage.recordProcesses(
            undefined,
            new Map<number, string | undefined>([
                [200, 'Mon Jan  1 00:00:00 2026'],
                [201, undefined],
            ])
        );

        expect(readStorageOwner(storage.payloadPath(), token)?.tracked).toEqual([
            { pid: 200, startedAt: 'Mon Jan  1 00:00:00 2026' },
        ]);
    });

    it('retains storage on release(true) when localReleaseAllowed or sessionState denies release', async () => {
        const root = join(makeTempDir('rgs-deny-'), 'storage');
        const token = randomUUID();
        const owner: StorageProcessIdentity = { pid: process.pid, startedAt: 'Mon Jan  1 00:00:00 2026' };

        const storage = createGuardStorage({
            root,
            token,
            owner,
            ports: {
                identityState: () => 'dead',
                sessionState: () => 'alive',
            },
        });

        expect(await storage.release(true)).toBe(false);
        expect(existsSync(storage.payloadPath())).toBe(true);
        expect(storage.evidence().removed).toBe(false);

        const localDenied = createGuardStorage({
            root,
            token: randomUUID(),
            owner,
            ports: {
                identityState: () => 'dead',
                sessionState: () => 'dead',
                localReleaseAllowed: () => false,
            },
        });
        expect(await localDenied.release(true)).toBe(false);
        expect(existsSync(localDenied.payloadPath())).toBe(true);
        expect(localDenied.evidence().removed).toBe(false);
    });

    it('rejects symlinked storage roots and symlinked owner.json', () => {
        const base = makeTempDir('rgs-symlink-');
        const realRoot = join(base, 'real');
        const linkRoot = join(base, 'link');
        mkdirSync(realRoot, { recursive: true });
        symlinkSync(realRoot, linkRoot);

        expect(() =>
            createGuardStorage({
                root: linkRoot,
                token: randomUUID(),
                owner: { pid: process.pid, startedAt: 'Mon Jan  1 00:00:00 2026' },
                ports: deadPorts(),
            })
        ).toThrow('guard storage must be a real directory');

        const token = randomUUID();
        const dir = join(realRoot, token);
        mkdirSync(join(dir, 'tmp'), { recursive: true });
        const outside = join(base, 'outside.json');
        writeFileSync(outside, '{}', 'utf8');
        symlinkSync(outside, join(dir, 'owner.json'));

        expect(readStorageOwner(dir, token)).toBeUndefined();
    });
});

describe('recoverGuardStorage', () => {
    it('reclaims dead-owner storage and retains storage with a live owner or live tracked process', () => {
        const root = join(makeTempDir('rgs-recover-'), 'storage');
        const deadToken = randomUUID();
        const liveOwnerToken = randomUUID();
        const liveChildToken = randomUUID();

        const recoveryPorts: StorageRecoveryPorts = {
            identityState: (id) => (id.pid === 2001 || id.pid === 3002 ? 'alive' : 'dead'),
            sessionState: () => 'dead',
        };
        const deadStorage = createGuardStorage({
            root,
            token: deadToken,
            owner: { pid: 1001, startedAt: 'dead-owner' },
            ports: recoveryPorts,
        });
        const liveOwnerStorage = createGuardStorage({
            root,
            token: liveOwnerToken,
            owner: { pid: 2001, startedAt: 'live-owner' },
            ports: recoveryPorts,
        });
        const liveChildStorage = createGuardStorage({
            root,
            token: liveChildToken,
            owner: { pid: 3001, startedAt: 'dead-supervisor' },
            ports: recoveryPorts,
        });
        liveChildStorage.recordProcesses({ pid: 3002, startedAt: 'live-child' }, new Map([[3002, 'live-child']]));

        recoverGuardStorage(root, recoveryPorts);

        expect(existsSync(deadStorage.payloadPath())).toBe(false);
        expect(existsSync(liveOwnerStorage.payloadPath())).toBe(true);
        expect(existsSync(liveChildStorage.payloadPath())).toBe(true);
    });
});

describe('resourceGuardStorage disk and root helpers', () => {
    it('resolves guard storage root for a non-git directory', () => {
        const dir = makeTempDir('rgs-root-');
        const resolved = resolveGuardStorageRoot(dir);
        expect(resolved).toContain('guard-storage');
    });

    it('reports available disk bytes and diskStorageFailure thresholds', () => {
        const free = availableDiskBytes(tmpdir());
        expect(typeof free).toBe('number');
        expect(free).toBeGreaterThan(0);

        expect(diskStorageFailure(['/'], DEFAULT_DISK_RESERVE_BYTES, () => 10 * GIB)).toBeUndefined();
        expect(diskStorageFailure(['/'], DEFAULT_DISK_RESERVE_BYTES, () => 1 * GIB)).toMatchObject({
            reason: 'pressure',
        });
        expect(diskStorageFailure(['/'], DEFAULT_DISK_RESERVE_BYTES, () => undefined)).toMatchObject({
            reason: 'monitor',
        });
    });
});
