import {
    closeSync,
    constants,
    fstatSync,
    ftruncateSync,
    lstatSync,
    openSync,
    readSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';

import { basename, isAbsolute, normalize } from 'node:path';

export const checkpointRequestLimit = 4 * 1024 * 1024;
export const checkpointResultLimit = 512 * 1024;

export function checkpointObserverFiles(partial: string) {
    if (
        !isAbsolute(partial) ||
        normalize(partial) !== partial ||
        !['before-partial.json', 'after-partial.json'].includes(basename(partial))
    ) {
        throw new Error('invalid checkpoint partial path');
    }
    return { request: partial + '.request', result: partial + '.result' };
}

export type CheckpointFileIdentity = { dev: number; ino: number };

export function createCheckpointFile(path: string, bytes: Buffer): CheckpointFileIdentity {
    const fd = openSync(path, 'wx', 0o600);
    let identity: CheckpointFileIdentity | null = null;
    let failure: unknown;
    try {
        const stat = fstatSync(fd);
        identity = { dev: stat.dev, ino: stat.ino };
        writeFileSync(fd, bytes);
    } catch (error) {
        failure = error;
    }
    try {
        closeSync(fd);
    } catch (error) {
        failure ??= error;
    }
    if (failure !== undefined || identity === null) {
        if (identity !== null) {
            removeCheckpointFile(path, identity);
        }
        throw failure ?? new Error('could not identify checkpoint file');
    }
    return identity;
}

export function readCheckpointFile(path: string, limit: number) {
    const link = lstatSync(path);
    if (!link.isFile() || link.isSymbolicLink() || link.size > limit) {
        throw new Error('invalid checkpoint file');
    }
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
        const before = fstatSync(fd);
        if (!before.isFile() || before.dev !== link.dev || before.ino !== link.ino || before.size > limit) {
            throw new Error('checkpoint file changed');
        }
        const bytes = Buffer.alloc(before.size);
        let offset = 0;
        while (offset < bytes.length) {
            const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
            if (count === 0) {
                throw new Error('checkpoint file was truncated');
            }
            offset += count;
        }
        const after = fstatSync(fd);
        const extra = Buffer.alloc(1);
        if (readSync(fd, extra, 0, 1, offset) !== 0 || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
            throw new Error('checkpoint file changed');
        }
        return bytes;
    } finally {
        closeSync(fd);
    }
}

export function decodeCheckpointFile(path: string, limit: number) {
    return new TextDecoder('utf-8', { fatal: true }).decode(readCheckpointFile(path, limit));
}

function writeOwnedCheckpointFile(path: string, text: string, requireEmpty: boolean) {
    const bytes = Buffer.from(text);
    if (bytes.length > checkpointResultLimit) {
        throw new Error('checkpoint result exceeds limit');
    }
    const link = lstatSync(path);
    if (
        !link.isFile() ||
        link.isSymbolicLink() ||
        link.size > checkpointResultLimit ||
        (requireEmpty && link.size !== 0)
    ) {
        throw new Error('checkpoint result is not an owned regular file');
    }
    const fd = openSync(path, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
    try {
        const stat = fstatSync(fd);
        if (
            !stat.isFile() ||
            stat.size !== link.size ||
            stat.dev !== link.dev ||
            stat.ino !== link.ino
        ) {
            throw new Error('checkpoint result changed');
        }
        writeFileSync(fd, bytes);
        ftruncateSync(fd, bytes.length);
    } finally {
        closeSync(fd);
    }
}

export function writeCheckpointResult(path: string, text: string) {
    writeOwnedCheckpointFile(path, text, true);
}

export function writeCheckpointSnapshot(path: string, text: string) {
    writeOwnedCheckpointFile(path, text, false);
}

export function removeCheckpointFile(path: string, identity: CheckpointFileIdentity) {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.dev !== identity.dev || stat.ino !== identity.ino) {
        throw new Error('checkpoint file changed before removal');
    }
    unlinkSync(path);
}
