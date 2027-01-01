import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';

import { licenceInputDigest } from '../dependencyLicenseInputProjection.ts';
import { LICENCE_PROJECTED_SNAPSHOT_PATHS } from '../releaseInventoryLicenceSnapshots.ts';

import {
    REQUIRED_SNAPSHOT_PATHS,
    RepositoryFileReadLimitError,
    type ExternalReference,
    type ReleaseInventory,
    type RepositorySnapshot,
    type RepositorySnapshotFileReader,
} from './contracts.ts';
import {
    isCanonicalPathAddress,
    pathAddressedSha256,
    pathEscapesRoot,
    readRepositoryRegularBuffer,
    readRepositoryRegularText,
    repositoryReadBudget,
    repositorySnapshotFileReader,
    sortedUnique,
} from './repository-read.ts';
import { containsMark, externalReferences, isMarkSource, isScannedSource, referenceKey } from './surfaces.ts';

function snapshotReferences(discoveredReferences: readonly ExternalReference[]): ExternalReference[] {
    return sortedUnique(discoveredReferences.map(referenceKey)).map((entry) => {
        const [file, value, templateSha256] = entry.split('\u0000');
        const reference: ExternalReference = { file: file ?? '', value: value ?? '' };
        if (templateSha256) {
            reference.templateSha256 = templateSha256;
        }
        return reference;
    });
}

function inventoryEntries<Entry>(entries: readonly Entry[] | undefined): readonly Entry[] {
    return entries ?? [];
}

export function loadRepositorySnapshot(
    root: string,
    inventory: Pick<ReleaseInventory, 'snapshots' | 'marks'> & Partial<Pick<ReleaseInventory, 'surfaces'>>,
    trackedFiles?: string[],
    readFile: RepositorySnapshotFileReader = repositorySnapshotFileReader
): RepositorySnapshot {
    const rootRealPath = realpathSync(root);
    const readBudget = repositoryReadBudget(readFile);
    const trackedFilesInWorktree =
        trackedFiles ??
        execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
            .split('\n')
            .filter(Boolean);
    const isSafeTrackedPath = (path: string): boolean =>
        isCanonicalPathAddress(path) &&
        trackedFilesInWorktree.includes(path) &&
        !pathEscapesRoot(rootRealPath, resolve(rootRealPath, path));
    const files = trackedFilesInWorktree.filter((path) => existsSync(resolve(root, path)));
    const contents = new Map<string, string>();
    const readText = (path: string): string | undefined => {
        const cached = contents.get(path);
        if (cached !== undefined) {
            return cached;
        }
        const value = readRepositoryRegularText(rootRealPath, resolve(root, path), readFile, readBudget);
        if (value !== undefined) {
            contents.set(path, value);
        }
        return value;
    };
    const scannedFiles = files.filter(isScannedSource);
    const markFiles = files.filter(isMarkSource);
    const discoveredReferences = scannedFiles.flatMap((path) => {
        const contents = readText(path);
        if (contents === undefined) {
            return [];
        }
        return externalReferences(path, contents).map((reference) => ({ file: path, ...reference }));
    });
    const snapshotPaths = sortedUnique([
        ...REQUIRED_SNAPSHOT_PATHS.filter(isSafeTrackedPath),
        ...inventoryEntries(inventory.snapshots)
            .map((entry) => entry.path)
            .filter(isSafeTrackedPath),
        ...(inventory.surfaces ?? []).flatMap((surface) =>
            surface.digests.flatMap((digest) => {
                const addressed = pathAddressedSha256(digest);
                return addressed === undefined || !isSafeTrackedPath(addressed.path) ? [] : [addressed.path];
            })
        ),
    ]);
    const fileDigests = Object.fromEntries(
        snapshotPaths.map((path) => {
            try {
                return [
                    path,
                    createHash('sha256')
                        .update(readRepositoryRegularBuffer(rootRealPath, resolve(root, path), readFile, readBudget))
                        .digest('hex'),
                ];
            } catch (error) {
                if (error instanceof RepositoryFileReadLimitError) {
                    throw error;
                }
                return [path, 'missing'];
            }
        })
    );
    const snapshotProjectionDigests = Object.fromEntries(
        LICENCE_PROJECTED_SNAPSHOT_PATHS.filter(isSafeTrackedPath).map((path) => {
            try {
                const bytes = readRepositoryRegularBuffer(rootRealPath, resolve(root, path), readFile, readBudget);
                return [path, licenceInputDigest(path, bytes).sha256];
            } catch (error) {
                if (error instanceof RepositoryFileReadLimitError) {
                    throw error;
                }
                return [path, 'missing'];
            }
        })
    );
    const markPaths = Object.fromEntries(
        inventoryEntries(inventory.marks).map((mark) => [
            mark.value,
            markFiles
                .filter((path) => {
                    const contents = readText(path);
                    return contents !== undefined && containsMark(contents, mark.value);
                })
                .sort(),
        ])
    );
    return {
        releaseFiles: files.sort(),
        externalReferences: snapshotReferences(discoveredReferences),
        fileDigests,
        snapshotProjectionDigests,
        markPaths,
    };
}
