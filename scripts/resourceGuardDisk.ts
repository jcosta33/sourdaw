import { realpathSync, statSync, statfsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

export function availableDiskBytes(path: string): number | undefined {
    try {
        const stats = statfsSync(path, { bigint: true });
        const bytes = Number(stats.bavail * stats.bsize);
        return Number.isFinite(bytes) && bytes >= 0 ? bytes : undefined;
    } catch {
        return undefined;
    }
}

export function diskStorageFailure(
    paths: readonly string[],
    reserveBytes: number,
    sampler: (path: string) => number | undefined = availableDiskBytes
): { reason: 'monitor' | 'pressure'; message: string } | undefined {
    for (const path of new Set(paths)) {
        let available: number | undefined;
        try {
            available = sampler(path);
        } catch {
            available = undefined;
        }
        if (available === undefined || !Number.isFinite(available) || available < 0) {
            return { reason: 'monitor', message: `available disk space could not be measured: ${path}` };
        }
        if (available < reserveBytes) {
            return {
                reason: 'pressure',
                message: `available disk space below ${Math.ceil(reserveBytes / 1024 ** 2)} MiB reserve: ${path} (${Math.floor(available / 1024 ** 2)} MiB available); free space on the system volume by deleting only definite caches and junk produced by agent work (updater download caches, pnpm store prune, your own probe copies and scratch temp files), never anything a running process holds or anything you cannot identify as regenerable, report what you freed, and retry`,
            };
        }
    }
    return undefined;
}

export type StorageRootFilesystem = {
    device: (path: string) => bigint;
    home: () => string;
    realpath: (path: string) => string;
};

const hostStorageRootFilesystem: StorageRootFilesystem = {
    device: (path) => statSync(path, { bigint: true }).dev,
    home: homedir,
    realpath: (path) => realpathSync(path),
};

function mountPoint(path: string, device: (path: string) => bigint): string {
    const volume = device(path);
    let mount = path;
    while (mount !== dirname(mount) && device(dirname(mount)) === volume) {
        mount = dirname(mount);
    }
    return mount;
}

function isWithin(path: string, directory: string): boolean {
    const offset = relative(directory, path);
    return offset === '' || (offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
}

// Keeping storage outside the checkout removes it from checkout-scoped editor and indexer activity.
// That root is the home directory when home shares the drive, otherwise the drive's mount point.
export function guardStorageRootFor(
    primary: string,
    filesystem: StorageRootFilesystem = hostStorageRootFilesystem
): string {
    const home = filesystem.realpath(filesystem.home());
    const sharesHomeDrive = filesystem.device(home) === filesystem.device(primary);
    const artifactsRoot = sharesHomeDrive ? home : mountPoint(primary, filesystem.device);
    const storage = join(artifactsRoot, '.agents', 'artifacts', 'sourdaw', 'guard-storage');
    if (isWithin(storage, primary)) {
        throw new Error(
            `guard storage would land inside the checkout ${primary}: its artifacts root ${artifactsRoot} must lie outside every checkout`
        );
    }
    return storage;
}
