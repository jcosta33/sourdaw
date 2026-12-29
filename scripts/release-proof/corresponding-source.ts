import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { createCorrespondingSourceProof } from '../releaseProofSource.ts';

import { validateArchivePaths } from './archive-model.ts';
import {
    assertClean,
    createGitArchive,
    gitFile,
    gitRevision,
    verifyGitCheckout,
} from './assembly-git.ts';
import { prepareAtomicDirectoryPublisher } from './atomic-publication.ts';
import { listFiles, readJsonForValidation } from './candidate-inspection.ts';
import {
    candidateSnapshotBudget,
    readBoundedFile,
    releaseProofFileReader,
    snapshotCandidateFile,
} from './candidate-snapshots.ts';
import { RELEASE_PROOF_ARCHIVE_LIMITS, RELEASE_PROOF_TYPE_LIMITS } from './contracts.ts';
import { directoryIdentity, sameDirectoryIdentity } from './directory-identity.ts';
import { publishValidatedDirectory, validateDirectorySnapshot } from './directory-snapshots.ts';
import { commitTree } from './manifest-validation.ts';
import { sha256Bytes, sha256File, writeJson } from './primitives.ts';
import {
    assertOwnedPathCleanup,
    removeOwnedPath,
    throwAfterOwnedPathCleanup,
} from './publication-safety.ts';

function openCorrespondingSourceCandidate(candidate: string, snapshots: string, fileReader = releaseProofFileReader) {
    const budget = candidateSnapshotBudget(fileReader);
    return {
        readArchive: (path: string) =>
            snapshotCandidateFile(
                candidate,
                join(candidate, path),
                snapshots,
                RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes,
                budget,
                fileReader
            ),
        readFile: (path: string, limit: number, label: string) =>
            readBoundedFile(candidate, join(candidate, path), limit, label, fileReader, budget),
        readJson: (path: string, errors: string[]) =>
            readJsonForValidation(candidate, join(candidate, path), path, errors, fileReader, budget),
        listFiles: (errors: string[]) => listFiles(candidate, 'corresponding source candidate', errors),
    };
}

async function publishCorrespondingSourceCandidate(
    output: string,
    assemble: (candidate: string) => () => Promise<string[]>
): Promise<void> {
    if (existsSync(output)) {
        throw new Error('assembly output must not already exist');
    }
    const publisher = prepareAtomicDirectoryPublisher();
    try {
        mkdirSync(dirname(output), { recursive: true });
        const candidate = mkdtempSync(join(dirname(output), `.${basename(output)}.source-`));
        const identity = directoryIdentity(candidate);
        try {
            const validate = assemble(candidate);
            const snapshot = validateDirectorySnapshot(candidate);
            const errors = await validate();
            if (errors.length > 0) {
                throw new Error(errors.join('\n'));
            }
            publishValidatedDirectory(publisher, snapshot, output);
        } catch (error) {
            throwAfterOwnedPathCleanup(
                error,
                removeOwnedPath(candidate, identity),
                'corresponding source assembly candidate'
            );
        }
    } finally {
        publisher.dispose();
    }
}

export const { assembleCorrespondingSourceProof, validateCorrespondingSourceProof } = createCorrespondingSourceProof({
    typeLimits: RELEASE_PROOF_TYPE_LIMITS,
    archiveLimits: RELEASE_PROOF_ARCHIVE_LIMITS,
    assertClean,
    assertOwnedPathCleanup,
    commitTree,
    createGitArchive,
    directoryIdentity,
    gitFile,
    gitRevision,
    openCandidate: openCorrespondingSourceCandidate,
    publishCandidate: publishCorrespondingSourceCandidate,
    removeOwnedPath,
    sameDirectoryIdentity,
    sha256Bytes,
    sha256File,
    validateArchivePaths,
    verifyGitCheckout,
    writeJson,
});
