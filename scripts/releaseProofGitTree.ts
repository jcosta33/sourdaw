import { createHash } from 'node:crypto';
import { posix } from 'node:path';

export type ArchiveEntry = {
    path: string;
    type: 'file' | 'directory' | 'symlink';
    expandedBytes: number;
    mode: number;
};

export function gitObjectHasher(type: 'blob' | 'tree', size: number) {
    return createHash('sha1').update(`${type} ${size}\0`);
}

function gitArchiveBlobMode(entry: ArchiveEntry): string {
    if (entry.type === 'symlink') {
        return '120000';
    }
    if ((entry.mode & 0o100) !== 0) {
        return '100755';
    }
    return '100644';
}

export function hashSourceArchiveTree(
    entries: readonly ArchiveEntry[],
    blobs: ReadonlyMap<string, Buffer>,
    prefix: string
): string {
    const directories = new Map<string, ArchiveEntry[]>();
    for (const entry of entries) {
        if (entry.type === 'directory') {
            directories.set(entry.path, []);
        }
    }
    for (const entry of entries) {
        if (entry.path === prefix) {
            continue;
        }
        const directory = directories.get(posix.dirname(entry.path));
        if (directory === undefined) {
            throw new Error('archive member has no directory parent');
        }
        directory.push(entry);
    }
    const hashDirectory = (path: string): Buffer => {
        const children = directories.get(path);
        if (children === undefined || children.length === 0) {
            throw new Error('archive contains a missing or empty Git tree');
        }
        const items = children.map((entry) => {
            const name = posix.basename(entry.path);
            const directory = entry.type === 'directory';
            const digest = directory ? hashDirectory(entry.path) : blobs.get(entry.path);
            if (digest === undefined) {
                throw new Error('archive entry has no Git blob');
            }
            const mode = directory ? '40000' : gitArchiveBlobMode(entry);
            // Git compares tree names as if a slash follows the basename.
            const sortKey = Buffer.from(directory ? `${name}/` : name);
            return { sortKey, header: Buffer.from(`${mode} ${name}\0`), digest };
        });
        items.sort((left, right) => Buffer.compare(left.sortKey, right.sortKey));
        const parts = items.flatMap(({ header, digest }) => [header, digest]);
        const value = Buffer.concat(parts);
        return gitObjectHasher('tree', value.length).update(value).digest();
    };
    return hashDirectory(prefix).toString('hex');
}
