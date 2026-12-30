import { existsSync, fstatSync, lstatSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { prepareAtomicDirectoryPublisher } from './atomic-publication.ts';
import { listFiles } from './candidate-inspection.ts';
import {
    candidateSnapshotBudget,
    digestCandidateDescriptor,
    releaseProofFileReader,
    withContainedRegularFile,
} from './candidate-snapshots.ts';
import { validateReleaseProof } from './candidate-validation.ts';
import {
    FileReadLimitError,
    RELEASE_PROOF_ARCHIVE_LIMITS,
    type DirectoryIdentity,
    type ReleaseProofFileReader,
    type ReleaseProofOptions,
    type ReleaseProofOwnedEntry,
    type ReleaseProofPublicationFile,
    type ReleaseProofPublisher,
} from './contracts.ts';
import { directoryIdentity, internalDirectoryIdentity, sameDirectoryIdentity } from './directory-identity.ts';
import { sameValue } from './primitives.ts';
import { assertOwnedPathCleanup, ownedPathEntries, removeOwnedPath } from './publication-safety.ts';

type DirectoryByteEntry = ReleaseProofPublicationFile;

export type ValidatedDirectorySnapshot = {
    bytes: DirectoryByteEntry[];
    entries: ReleaseProofOwnedEntry[];
    identity: DirectoryIdentity;
    path: string;
};

function sameDirectoryBytes(left: readonly DirectoryByteEntry[], right: readonly DirectoryByteEntry[]): boolean {
    const bytes = (
        entries: readonly DirectoryByteEntry[]
    ): Array<Pick<DirectoryByteEntry, 'digest' | 'path' | 'size'>> =>
        entries.map(({ digest, path, size }) => ({ digest, path, size }));
    return sameValue(bytes(left), bytes(right));
}

function sameDirectoryEntryShape(
    left: readonly ReleaseProofOwnedEntry[],
    right: readonly ReleaseProofOwnedEntry[]
): boolean {
    const shape = (entries: readonly ReleaseProofOwnedEntry[]): Array<Pick<ReleaseProofOwnedEntry, 'kind' | 'path'>> =>
        entries.map(({ kind, path }) => ({ kind, path }));
    return sameValue(shape(left), shape(right));
}

function directoryByteIdentity(
    directory: string,
    fileReader: ReleaseProofFileReader = releaseProofFileReader,
    label = 'published release proof'
): DirectoryByteEntry[] {
    const errors: string[] = [];
    const paths = listFiles(directory, label, errors);
    const budget = candidateSnapshotBudget(fileReader);
    const identity: DirectoryByteEntry[] = [];
    for (const path of paths) {
        const absolute = resolve(directory, ...path.split('/'));
        try {
            const entry = withContainedRegularFile(
                directory,
                absolute,
                RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes,
                (descriptor) => {
                    const opened = fstatSync(descriptor, { bigint: true });
                    const digest = digestCandidateDescriptor(
                        descriptor,
                        RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes,
                        budget,
                        fileReader
                    );
                    const closed = fstatSync(descriptor, { bigint: true });
                    const finalPath = lstatSync(absolute);
                    const finalIdentity = lstatSync(absolute, { bigint: true });
                    if (
                        closed.dev !== opened.dev ||
                        closed.ino !== opened.ino ||
                        closed.nlink !== 1n ||
                        finalIdentity.dev !== opened.dev ||
                        finalIdentity.ino !== opened.ino ||
                        finalIdentity.nlink !== 1n ||
                        BigInt(finalPath.size) !== closed.size
                    ) {
                        throw new Error(`${label} tree changed while hashing`);
                    }
                    return {
                        ctimeNs: String(finalIdentity.ctimeNs),
                        dev: String(finalIdentity.dev),
                        digest,
                        ino: String(finalIdentity.ino),
                        mtimeNs: String(finalIdentity.mtimeNs),
                        path,
                        size: finalPath.size,
                    };
                },
                fileReader
            );
            if (entry === undefined) {
                errors.push(`${label}: missing or unsafe ${path}`);
            } else {
                identity.push(entry);
            }
        } catch (error) {
            if (error instanceof FileReadLimitError) {
                throw new TypeError(
                    error.kind === 'aggregate'
                        ? `${label}: cumulative byte limit exceeded`
                        : `${label}: file exceeds the candidate file-size limit`,
                    { cause: error }
                );
            }
            throw error;
        }
    }
    const finalPaths = listFiles(directory, label, errors);
    if (!sameValue(paths, finalPaths)) {
        errors.push(`${label} tree changed while hashing`);
    }
    for (const entry of identity) {
        try {
            const finalPath = lstatSync(resolve(directory, ...entry.path.split('/')));
            const finalIdentity = lstatSync(resolve(directory, ...entry.path.split('/')), { bigint: true });
            if (
                String(finalIdentity.dev) !== entry.dev ||
                String(finalIdentity.ino) !== entry.ino ||
                finalIdentity.nlink !== 1n ||
                finalPath.size !== entry.size ||
                String(finalIdentity.mtimeNs) !== entry.mtimeNs ||
                String(finalIdentity.ctimeNs) !== entry.ctimeNs
            ) {
                errors.push(`${label} tree changed while hashing`);
                break;
            }
        } catch {
            errors.push(`${label} tree changed while hashing`);
            break;
        }
    }
    if (errors.length > 0) {
        throw new Error(errors.join('\n'));
    }
    return identity;
}

export function validateDirectorySnapshot(
    source: string,
    fileReader: ReleaseProofFileReader = releaseProofFileReader,
    label = 'published release proof'
): ValidatedDirectorySnapshot {
    const sourceMetadata = lstatSync(source);
    if (!sourceMetadata.isDirectory()) {
        throw new Error('release proof publication source is not a directory');
    }
    const sourceIdentity = directoryIdentity(source);
    const entriesBefore = ownedPathEntries(source);
    const sourceBytes = directoryByteIdentity(source, fileReader, label);
    const entriesAfter = ownedPathEntries(source);
    if (!sameDirectoryIdentity(directoryIdentity(source), sourceIdentity) || !sameValue(entriesAfter, entriesBefore)) {
        throw new Error('release proof publication source changed while validating');
    }
    return { bytes: sourceBytes, entries: entriesAfter, identity: sourceIdentity, path: source };
}

export function publishValidatedDirectory(
    publisher: ReleaseProofPublisher,
    semanticSource: ValidatedDirectorySnapshot,
    destination: string,
    fileReader: ReleaseProofFileReader = releaseProofFileReader
): void {
    let validatedSource: ValidatedDirectorySnapshot;
    try {
        validatedSource = validateDirectorySnapshot(semanticSource.path, fileReader);
        if (
            !sameDirectoryIdentity(validatedSource.identity, semanticSource.identity) ||
            !sameValue(validatedSource.bytes, semanticSource.bytes) ||
            !sameValue(validatedSource.entries, semanticSource.entries)
        ) {
            throw new Error('release proof publication candidate changed during semantic validation');
        }
    } catch (error) {
        publisher.invalidate();
        throw error;
    }
    let published = false;
    let publishedSnapshot: { entries: readonly ReleaseProofOwnedEntry[]; identity: DirectoryIdentity } | undefined;
    try {
        const publication = publisher.publish(
            validatedSource.path,
            destination,
            {
                dev: String(validatedSource.identity.dev),
                ino: String(validatedSource.identity.ino),
            },
            validatedSource.bytes,
            validatedSource.entries
        );
        published = true;
        if (publication === undefined && existsSync(validatedSource.path)) {
            throw new Error('atomic release proof publisher reported success without moving the validated directory');
        }
        if (publication === undefined) {
            publishedSnapshot = { entries: validatedSource.entries, identity: validatedSource.identity };
        } else {
            publishedSnapshot = {
                entries: publication.entries,
                identity: internalDirectoryIdentity(publication.identity),
            };
        }
        const destinationMetadata = lstatSync(destination);
        const destinationIdentity = directoryIdentity(destination);
        if (
            !destinationMetadata.isDirectory() ||
            !sameDirectoryIdentity(destinationIdentity, publishedSnapshot.identity)
        ) {
            throw new Error('atomic release proof publisher did not publish the validated directory identity');
        }
        const destinationBytes = directoryByteIdentity(destination, fileReader);
        if (!sameDirectoryBytes(destinationBytes, validatedSource.bytes)) {
            throw new Error('published directory bytes changed during publication');
        }
        const destinationEntries = ownedPathEntries(destination);
        if (!sameValue(destinationEntries, publishedSnapshot.entries)) {
            throw new Error('published directory identity manifest changed during publication');
        }
        if (publication !== undefined) {
            assertOwnedPathCleanup(
                removeOwnedPath(
                    validatedSource.path,
                    validatedSource.identity,
                    dirname(validatedSource.path),
                    validatedSource.entries
                ),
                'release proof publication source'
            );
        }
    } catch (error) {
        try {
            if (published) {
                const cleanup = removeOwnedPath(
                    destination,
                    publishedSnapshot?.identity,
                    dirname(destination),
                    publishedSnapshot?.entries
                );
                if (cleanup.state === 'preserved') {
                    throw new Error(
                        `${error instanceof Error ? error.message : String(error)}; unexpected output preserved at ${cleanup.path}`,
                        { cause: error }
                    );
                }
            }
        } finally {
            publisher.invalidate();
        }
        throw error;
    }
}

export function assertDirectorySnapshotUnchanged(
    path: string,
    expected: ValidatedDirectorySnapshot,
    fileReader: ReleaseProofFileReader,
    label = 'published release proof'
): void {
    let actual: ValidatedDirectorySnapshot;
    try {
        actual = validateDirectorySnapshot(path, fileReader, label);
    } catch {
        throw new Error('release proof candidate changed during release gate');
    }
    if (
        !sameDirectoryIdentity(actual.identity, expected.identity) ||
        !sameValue(actual.bytes, expected.bytes) ||
        !sameValue(actual.entries, expected.entries)
    ) {
        throw new Error('release proof candidate changed during release gate');
    }
}

export async function validatePublicationCandidate(
    options: ReleaseProofOptions,
    fileReader: ReleaseProofFileReader,
    expectedIdentity: DirectoryIdentity,
    expectedSource: ValidatedDirectorySnapshot
): Promise<ValidatedDirectorySnapshot> {
    const before = validateDirectorySnapshot(options.candidate, fileReader, 'release proof publication candidate');
    if (
        !sameDirectoryIdentity(before.identity, expectedIdentity) ||
        !sameDirectoryBytes(before.bytes, expectedSource.bytes) ||
        !sameDirectoryEntryShape(before.entries, expectedSource.entries)
    ) {
        throw new Error('release proof publication snapshot differs from the pre-gate validated candidate');
    }
    const errors = await validateReleaseProof({ ...options, fileReader });
    let after: ValidatedDirectorySnapshot;
    try {
        after = validateDirectorySnapshot(options.candidate, fileReader, 'release proof publication candidate');
    } catch {
        throw new Error('release proof publication candidate changed during semantic validation');
    }
    if (
        !sameDirectoryIdentity(after.identity, before.identity) ||
        !sameValue(after.bytes, before.bytes) ||
        !sameValue(after.entries, before.entries)
    ) {
        throw new Error('release proof publication candidate changed during semantic validation');
    }
    if (errors.length > 0) {
        throw new Error(errors.join('\n'));
    }
    return after;
}

export function snapshotCandidateTree(
    candidate: string,
    snapshot: string,
    expectedSource: ValidatedDirectorySnapshot,
    bindSnapshotIdentity: (identity: DirectoryIdentity) => void,
    fileReader: ReleaseProofFileReader = releaseProofFileReader
): ValidatedDirectorySnapshot {
    const label = 'release proof candidate snapshot';
    const currentSource = validateDirectorySnapshot(candidate, fileReader, label);
    if (
        !sameDirectoryIdentity(currentSource.identity, expectedSource.identity) ||
        !sameValue(currentSource.bytes, expectedSource.bytes) ||
        !sameValue(currentSource.entries, expectedSource.entries)
    ) {
        throw new Error('release proof candidate changed before creating the publication snapshot');
    }
    const snapshotPublisher = prepareAtomicDirectoryPublisher();
    try {
        const publication = snapshotPublisher.publish(
            candidate,
            snapshot,
            { dev: String(expectedSource.identity.dev), ino: String(expectedSource.identity.ino) },
            expectedSource.bytes,
            expectedSource.entries
        );
        if (publication === undefined) {
            throw new Error('release proof snapshot publisher returned no identity receipt');
        }
        const snapshotIdentity = internalDirectoryIdentity(publication.identity);
        bindSnapshotIdentity(snapshotIdentity);
        const copied = validateDirectorySnapshot(snapshot, fileReader, 'release proof publication snapshot');
        if (
            !sameDirectoryIdentity(copied.identity, snapshotIdentity) ||
            !sameDirectoryBytes(copied.bytes, expectedSource.bytes) ||
            !sameDirectoryEntryShape(copied.entries, expectedSource.entries) ||
            !sameValue(copied.entries, publication.entries)
        ) {
            throw new Error('release proof publication snapshot differs from the pre-gate validated candidate');
        }
        return copied;
    } finally {
        snapshotPublisher.dispose();
    }
}
