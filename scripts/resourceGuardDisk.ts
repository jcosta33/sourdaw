import { lstatSync, realpathSync, statSync, statfsSync } from 'node:fs';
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

type StorageRootEntry = { device: bigint; directory: boolean };

export type StorageRootFilesystem = {
    device: (path: string) => bigint;
    entry: (path: string) => StorageRootEntry | undefined;
    home: () => string;
    realpath: (path: string) => string;
};

function storageRootEntry(path: string): StorageRootEntry | undefined {
    const metadata = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (metadata === undefined) {
        return undefined;
    }
    return { device: metadata.dev, directory: metadata.isDirectory() };
}

const hostStorageRootFilesystem: StorageRootFilesystem = {
    device: (path) => statSync(path, { bigint: true }).dev,
    entry: storageRootEntry,
    home: homedir,
    realpath: (path) => realpathSync(path),
};

function mountPoint(path: string, volume: bigint, device: (path: string) => bigint): string {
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

// Every artifact consumer uses this layout and stays outside the primary checkout.
function artifactWorkspaceRootIfOutsideCheckout(
    primary: string,
    artifactsRoot: string,
    filesystem: StorageRootFilesystem
): string | undefined {
    const canonicalPrimary = filesystem.realpath(primary);
    const canonicalArtifactsRoot = filesystem.realpath(artifactsRoot);
    const workspace = join(canonicalArtifactsRoot, '.agents', 'artifacts', 'sourdaw');
    return isWithin(workspace, canonicalPrimary) ? undefined : workspace;
}

function verifyStorageAncestors(
    storage: string,
    primary: string,
    primaryDevice: bigint,
    filesystem: StorageRootFilesystem
): void {
    let nearest: { path: string; device: bigint } | undefined;
    for (let path = storage; ; path = dirname(path)) {
        const entry = filesystem.entry(path);
        if (entry !== undefined) {
            if (!entry.directory) {
                throw new Error(`guard storage requires a real directory: ${path}`);
            }
            if (filesystem.entry(join(path, '.git')) !== undefined) {
                throw new Error(`guard storage would land inside the checkout ${path}`);
            }
            nearest ??= { path, device: entry.device };
        }
        if (path === dirname(path)) {
            break;
        }
    }
    if (nearest === undefined) {
        throw new Error(`guard storage has no existing ancestor: ${storage}`);
    }
    if (nearest.device !== primaryDevice) {
        throw new Error(`guard storage ancestor ${nearest.path} is on a different volume than the checkout ${primary}`);
    }
}

export function artifactStorageRootIfOutsideCheckout(
    primary: string,
    artifactsRoot: string,
    leaf: string,
    filesystem: StorageRootFilesystem = hostStorageRootFilesystem
): string | undefined {
    const workspace = artifactWorkspaceRootIfOutsideCheckout(primary, artifactsRoot, filesystem);
    if (workspace === undefined) {
        return undefined;
    }
    const storage = join(workspace, leaf);
    verifyStorageAncestors(storage, primary, filesystem.device(primary), filesystem);
    return storage;
}

// Keeping storage outside the checkout removes it from checkout-scoped editor and indexer activity.
// That root is the home directory when home shares the drive, otherwise the drive's mount point.
export function artifactStorageRootFor(
    primary: string,
    leaf: string,
    filesystem: StorageRootFilesystem = hostStorageRootFilesystem
): string {
    const home = filesystem.realpath(filesystem.home());
    const primaryDevice = filesystem.device(primary);
    const sharesHomeDrive = filesystem.device(home) === primaryDevice;
    const artifactsRoot = sharesHomeDrive ? home : mountPoint(primary, primaryDevice, filesystem.device);
    const storage = artifactStorageRootIfOutsideCheckout(primary, artifactsRoot, leaf, filesystem);
    if (storage === undefined) {
        throw new Error(
            `guard storage would land inside the checkout ${primary}: its artifacts root ${artifactsRoot} must lie outside every checkout`
        );
    }
    return storage;
}

export function guardStorageRootFor(
    primary: string,
    filesystem: StorageRootFilesystem = hostStorageRootFilesystem
): string {
    return artifactStorageRootFor(primary, 'guard-storage', filesystem);
}
