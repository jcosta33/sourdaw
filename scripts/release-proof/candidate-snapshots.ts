import { createHash } from 'node:crypto';
import {
    closeSync,
    constants,
    fstatSync,
    lstatSync,
    openSync,
    readSync,
    realpathSync,
    statSync,
    writeSync,
    type BigIntStats,
} from 'node:fs';
import { join } from 'node:path';

import { parseJsonWithUniqueKeys } from '../strictJson.ts';

import {
    FileReadLimitError,
    HASH_CHUNK_BYTES,
    RELEASE_PROOF_ARCHIVE_LIMITS,
    RELEASE_PROOF_TYPE_LIMITS,
    type CandidateSnapshotBudget,
    type ReleaseProofFileReader,
} from './contracts.ts';
import { isContained } from './paths.ts';

export const releaseProofFileReader: ReleaseProofFileReader = {
    open: (path, flags) => openSync(path, flags),
    noFollowFlag: () => Reflect.get(constants, 'O_NOFOLLOW'),
    read: (descriptor, buffer, offset, length, position) => readSync(descriptor, buffer, offset, length, position),
};

export function candidateSnapshotBudget(fileReader: ReleaseProofFileReader): CandidateSnapshotBudget {
    const requested = fileReader.snapshotByteLimit;
    let limit = RELEASE_PROOF_ARCHIVE_LIMITS.expandedBytes;
    if (requested !== undefined && Number.isSafeInteger(requested)) {
        limit = Math.max(0, Math.min(requested, RELEASE_PROOF_ARCHIVE_LIMITS.expandedBytes));
    }
    return { limit, remaining: limit };
}

function sameFileIdentity(left: BigIntStats, right: BigIntStats): boolean {
    return left.dev === right.dev && left.ino === right.ino;
}

function sameRegularFileSnapshot(left: BigIntStats, right: BigIntStats): boolean {
    return (
        sameFileIdentity(left, right) &&
        left.nlink === right.nlink &&
        left.size === right.size &&
        left.mtimeNs === right.mtimeNs &&
        left.ctimeNs === right.ctimeNs
    );
}

function pathMatchesOpenedRegularFile(rootRealPath: string, path: string, opened: BigIntStats): boolean {
    if (!opened.isFile() || opened.nlink !== 1n) {
        return false;
    }
    const pathMetadata = lstatSync(path, { bigint: true });
    if (!pathMetadata.isFile() || !sameRegularFileSnapshot(pathMetadata, opened)) {
        return false;
    }
    const realPath = realpathSync(path);
    if (!isContained(rootRealPath, realPath)) {
        return false;
    }
    const resolved = statSync(realPath, { bigint: true });
    return resolved.isFile() && sameRegularFileSnapshot(resolved, opened);
}

export function withContainedRegularFile<Result>(
    root: string,
    path: string,
    maxBytes: number,
    consume: (descriptor: number) => Result,
    fileReader: ReleaseProofFileReader = releaseProofFileReader
): Result | undefined {
    let descriptor: number | undefined;
    try {
        const noFollowFlag = fileReader.noFollowFlag?.();
        if (typeof noFollowFlag !== 'number' || noFollowFlag === 0) {
            return undefined;
        }
        const rootRealPath = realpathSync(root);
        const beforeOpen = lstatSync(path, { bigint: true });
        if (!beforeOpen.isFile() || beforeOpen.nlink !== 1n) {
            return undefined;
        }
        if (beforeOpen.size > BigInt(maxBytes)) {
            throw new FileReadLimitError('file');
        }
        descriptor = (fileReader.open ?? openSync)(path, constants.O_RDONLY | noFollowFlag);
        const opened = fstatSync(descriptor, { bigint: true });
        if (opened.size > BigInt(maxBytes)) {
            throw new FileReadLimitError('file');
        }
        if (!sameRegularFileSnapshot(beforeOpen, opened) || !pathMatchesOpenedRegularFile(rootRealPath, path, opened)) {
            return undefined;
        }
        const result = consume(descriptor);
        const closed = fstatSync(descriptor, { bigint: true });
        if (closed.size > BigInt(maxBytes)) {
            throw new FileReadLimitError('file');
        }
        if (!sameRegularFileSnapshot(opened, closed) || !pathMatchesOpenedRegularFile(rootRealPath, path, closed)) {
            return undefined;
        }
        return result;
    } catch (error) {
        if (error instanceof FileReadLimitError) {
            throw error;
        }
        return undefined;
    } finally {
        if (descriptor !== undefined) {
            closeSync(descriptor);
        }
    }
}

export function sha256ContainedRegularFile(
    root: string,
    path: string,
    maxBytes = RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes,
    fileReader: ReleaseProofFileReader = releaseProofFileReader
): string | undefined {
    return withContainedRegularFile(
        root,
        path,
        maxBytes,
        (descriptor) =>
            digestCandidateDescriptor(descriptor, maxBytes, { limit: maxBytes, remaining: maxBytes }, fileReader),
        fileReader
    );
}

export function digestCandidateDescriptor(
    descriptor: number,
    maxBytes: number,
    budget: CandidateSnapshotBudget,
    fileReader: ReleaseProofFileReader,
    consume: (bytes: Buffer) => void = () => undefined
): string {
    let observedSize = fstatSync(descriptor).size;
    if (observedSize > maxBytes) {
        throw new FileReadLimitError('file');
    }
    if (observedSize > budget.remaining) {
        throw new FileReadLimitError('aggregate');
    }
    const hash = createHash('sha256');
    const chunk = Buffer.alloc(HASH_CHUNK_BYTES);
    let position = 0;
    while (true) {
        if (position >= observedSize) {
            observedSize = fstatSync(descriptor).size;
            if (observedSize > maxBytes) {
                throw new FileReadLimitError('file');
            }
            if (observedSize - position > budget.remaining) {
                throw new FileReadLimitError('aggregate');
            }
            if (position === observedSize) {
                return hash.digest('hex');
            }
            if (position > observedSize) {
                throw new Error('candidate descriptor changed while reading');
            }
        }
        const readLength = Math.min(chunk.length, observedSize - position, maxBytes - position, budget.remaining);
        const bytesRead = (fileReader.read ?? readSync)(descriptor, chunk, 0, readLength, position);
        if (!Number.isInteger(bytesRead) || bytesRead < 0 || bytesRead > readLength) {
            throw new FileReadLimitError('file');
        }
        if (bytesRead === 0) {
            const finalSize = fstatSync(descriptor).size;
            if (finalSize > maxBytes) {
                throw new FileReadLimitError('file');
            }
            if (finalSize - position > budget.remaining) {
                throw new FileReadLimitError('aggregate');
            }
            if (finalSize !== position) {
                throw new Error('candidate descriptor reported EOF before all bytes were consumed');
            }
            return hash.digest('hex');
        }
        const bytes = chunk.subarray(0, bytesRead);
        hash.update(bytes);
        consume(bytes);
        position += bytesRead;
        budget.remaining -= bytesRead;
    }
}

export function sha256CandidateFile(
    root: string,
    path: string,
    budget: CandidateSnapshotBudget,
    fileReader: ReleaseProofFileReader
): string | undefined {
    return withContainedRegularFile(
        root,
        path,
        RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes,
        (descriptor) =>
            digestCandidateDescriptor(descriptor, RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes, budget, fileReader),
        fileReader
    );
}

export function snapshotCandidateFile(
    root: string,
    path: string,
    snapshotRoot: string,
    maxBytes: number,
    budget: CandidateSnapshotBudget,
    fileReader: ReleaseProofFileReader
): { digest: string; snapshotPath: string } | undefined {
    const snapshotPath = join(snapshotRoot, `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
    return withContainedRegularFile(
        root,
        path,
        maxBytes,
        (descriptor) => {
            const output = openSync(snapshotPath, 'wx');
            try {
                const digest = digestCandidateDescriptor(descriptor, maxBytes, budget, fileReader, (bytes) =>
                    writeSync(output, bytes)
                );
                return { digest, snapshotPath };
            } finally {
                closeSync(output);
            }
        },
        fileReader
    );
}

function assertBoundedReadSize(
    descriptor: number,
    maxBytes: number,
    budget: CandidateSnapshotBudget | undefined,
    position: number
): void {
    const observedSize = fstatSync(descriptor).size;
    if (observedSize > maxBytes) {
        throw new FileReadLimitError('file');
    }
    if (budget !== undefined && Math.max(0, observedSize - position) > budget.remaining) {
        throw new FileReadLimitError('aggregate');
    }
}

function assertStableReadEnd(
    descriptor: number,
    maxBytes: number,
    budget: CandidateSnapshotBudget | undefined,
    position: number,
    label: string
): void {
    const finalSize = fstatSync(descriptor).size;
    if (finalSize > maxBytes) {
        throw new FileReadLimitError('file');
    }
    if (budget !== undefined && Math.max(0, finalSize - position) > budget.remaining) {
        throw new FileReadLimitError('aggregate');
    }
    if (finalSize !== position) {
        throw new Error(`${label} changed while reading`);
    }
}

export function readBoundedFile(
    root: string,
    path: string,
    maxBytes: number,
    label: string,
    fileReader: ReleaseProofFileReader = releaseProofFileReader,
    budget?: CandidateSnapshotBudget
): Buffer {
    let value: Buffer | undefined;
    try {
        value = withContainedRegularFile(
            root,
            path,
            maxBytes,
            (descriptor) => {
                const chunks: Buffer[] = [];
                const chunk = Buffer.alloc(Math.max(1, Math.min(HASH_CHUNK_BYTES, maxBytes)));
                let position = 0;
                while (true) {
                    assertBoundedReadSize(descriptor, maxBytes, budget, position);
                    const remainingFileBytes = maxBytes - position;
                    const remainingBudgetBytes = budget?.remaining ?? remainingFileBytes;
                    const readLength = Math.min(chunk.length, remainingFileBytes, remainingBudgetBytes);
                    if (readLength === 0) {
                        const bytesRead = (fileReader.read ?? readSync)(descriptor, chunk, 0, 1, position);
                        if (!Number.isInteger(bytesRead) || bytesRead < 0 || bytesRead > 1) {
                            throw new Error(`${label} changed while reading`);
                        }
                        if (bytesRead > 0) {
                            throw new FileReadLimitError(remainingFileBytes === 0 ? 'file' : 'aggregate');
                        }
                        assertStableReadEnd(descriptor, maxBytes, budget, position, label);
                        break;
                    }
                    const bytesRead = (fileReader.read ?? readSync)(descriptor, chunk, 0, readLength, position);
                    if (!Number.isInteger(bytesRead) || bytesRead < 0 || bytesRead > readLength) {
                        throw new Error(`${label} changed while reading`);
                    }
                    if (bytesRead === 0) {
                        assertStableReadEnd(descriptor, maxBytes, budget, position, label);
                        break;
                    }
                    chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
                    position += bytesRead;
                    if (budget !== undefined) {
                        budget.remaining -= bytesRead;
                    }
                }
                return Buffer.concat(chunks, position);
            },
            fileReader
        );
    } catch (error) {
        if (error instanceof FileReadLimitError) {
            throw new TypeError(
                error.kind === 'aggregate' && budget !== undefined
                    ? `${label} exceeds the cumulative candidate snapshot byte limit (${String(budget.limit)} bytes)`
                    : `${label} exceeds the ${String(maxBytes)}-byte read limit`,
                { cause: error }
            );
        }
        throw error;
    }
    if (value === undefined) {
        throw new Error(`${label} cannot be read safely within the ${String(maxBytes)}-byte read limit`);
    }
    return value;
}

export function readJson(
    root: string,
    path: string,
    fileReader: ReleaseProofFileReader = releaseProofFileReader,
    budget?: CandidateSnapshotBudget
): unknown {
    return parseJsonWithUniqueKeys(
        readBoundedFile(root, path, RELEASE_PROOF_TYPE_LIMITS.jsonBytes, 'JSON document', fileReader, budget).toString(
            'utf8'
        ),
        path
    );
}

export function readCommitObject(root: string, path: string, label: string, errors: string[]): Buffer | undefined {
    try {
        return readBoundedFile(root, path, RELEASE_PROOF_TYPE_LIMITS.commitObjectBytes, `${label} commit object`);
    } catch (error) {
        errors.push(error instanceof Error ? error.message : `${label} commit object cannot be read`);
        return undefined;
    }
}
