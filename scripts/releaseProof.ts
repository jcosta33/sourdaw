#!/usr/bin/env node

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ELECTRON_RUNTIME_CONTRACT, type ElectronRuntimeContract } from './electronRuntimeContract.ts';
import { runReleaseProofCliWithRoot } from './release-proof/cli.ts';

export {
    RELEASE_PROOF_ARCHIVE_LIMITS,
    RELEASE_PROOF_TYPE_LIMITS,
    type ReleaseBuildPhase,
    type ReleaseBuildRunner,
    type ReleaseGateRunner,
    type ReleaseInventoryReader,
    type ReleaseProofFileReader,
    type ReleaseProofOptions,
    type ReleaseProofOwnedEntry,
    type ReleaseProofPublicationFile,
    type ReleaseProofPublicationIdentity,
    type ReleaseProofPublicationRequest,
    type ReleaseProofPublishedTree,
    type ReleaseProofPublisher,
    type ReleaseProofPublisherPreparer,
    type ReleaseProofPublisherRunner,
    type ReleaseProofValidator,
} from './release-proof/contracts.ts';
export { prepareAtomicDirectoryPublisher } from './release-proof/atomic-publication.ts';
export { webLlmRequiredLegalFiles } from './release-proof/candidate-inspection.ts';
export { validateReleaseProof } from './release-proof/candidate-validation.ts';
export {
    assembleCorrespondingSourceProof,
    validateCorrespondingSourceProof,
} from './release-proof/corresponding-source.ts';
export { validateTrustedSystemInterpreter } from './release-proof/publication-safety.ts';
export { assembleReleaseProof } from './release-proof/release-assembly.ts';
export type { ReleaseProofDmgMount } from './releaseProofDesktopPair.ts';
export { ELECTRON_FFMPEG_BUILD_INPUTS } from './releaseProofSource.ts';

export async function runReleaseProofCli(
    args: readonly string[],
    root = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
    runtimeContract: ElectronRuntimeContract = ELECTRON_RUNTIME_CONTRACT,
    options: { fetcher?: typeof fetch } = {}
): Promise<string> {
    return runReleaseProofCliWithRoot(args, root, runtimeContract, options);
}

const entry = process.argv[1];
if (entry !== undefined && fileURLToPath(import.meta.url) === resolve(entry)) {
    try {
        process.stdout.write(await runReleaseProofCli(process.argv.slice(2)));
    } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    }
}
