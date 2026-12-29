import { spawnSync } from 'node:child_process';
import { basename, dirname, join } from 'node:path';

import {
    type ReleaseProofPublicationRequest,
    type ReleaseProofPublishedTree,
    type ReleaseProofPublisher,
    type ReleaseProofPublisherResult,
    type ReleaseProofPublisherRunner,
} from './contracts.ts';
import { directoryIdentity, internalDirectoryIdentity } from './directory-identity.ts';
import {
    parsePublicationReceipt,
    removeOwnedPath,
    trustedAtomicRenameInterpreter,
} from './publication-safety.ts';
import { ATOMIC_RENAME_HELPER } from './publication-scripts.ts';

function runTrustedPublisher(
    interpreter: string,
    request: ReleaseProofPublicationRequest
): ReleaseProofPublisherResult {
    const result = spawnSync(
        interpreter,
        [
            '-I',
            '-S',
            '-c',
            ATOMIC_RENAME_HELPER,
            request.source,
            request.destination,
            request.identity.dev,
            request.identity.ino,
            request.parentIdentity.dev,
            request.parentIdentity.ino,
        ],
        {
            encoding: 'utf8',
            env: { PATH: '/usr/bin:/bin' },
            input: JSON.stringify({ entries: request.entries, files: request.files }),
        }
    );
    let stderr = result.stderr;
    const receipt = parsePublicationReceipt(result.stdout);
    const stagingPrefix = join(dirname(request.destination), `.${basename(request.destination)}.publication-helper-`);
    if (
        result.status !== 0 &&
        result.status !== 19 &&
        receipt.status === 'parsed' &&
        receipt.receipt.path.startsWith(stagingPrefix) &&
        dirname(receipt.receipt.path) === dirname(request.destination)
    ) {
        const parsedReceipt = receipt.receipt;
        try {
            const cleanup = removeOwnedPath(
                parsedReceipt.path,
                internalDirectoryIdentity(parsedReceipt.identity),
                dirname(parsedReceipt.path),
                parsedReceipt.entries
            );
            if (cleanup.state === 'preserved') {
                stderr += `helper staging preserved at ${cleanup.path}\n`;
            }
        } catch (error) {
            stderr += `${error instanceof Error ? error.message : String(error)}\n`;
        }
    }
    if (result.error === undefined) {
        return { status: result.status, stderr, stdout: result.stdout };
    }
    return { status: result.status, error: result.error, stderr, stdout: result.stdout };
}

function completeAtomicPublication(
    published: ReleaseProofPublisherResult,
    destination: string
): ReleaseProofPublishedTree {
    const diagnostic = published.stderr.trim();
    const diagnosticSuffix = diagnostic === '' ? '' : `: ${diagnostic}`;
    if (published.status === 17) {
        throw new Error(`release proof output appeared before atomic publication${diagnosticSuffix}`);
    }
    if (published.status === 18) {
        throw new Error(`release proof publication source changed before atomic publication${diagnosticSuffix}`);
    }
    if (published.status === 19) {
        throw new Error('atomic release proof publisher moved an unexpected directory identity');
    }
    if (published.status !== 0) {
        throw new Error(
            `atomic release proof publication failed: ${published.error?.message ?? published.stderr.trim()}`
        );
    }
    const receipt = parsePublicationReceipt(published.stdout);
    if (receipt.status !== 'parsed' || receipt.receipt.path !== destination) {
        throw new Error('atomic release proof publisher returned an invalid publication receipt');
    }
    return { entries: receipt.receipt.entries, identity: receipt.receipt.identity };
}

export function prepareAtomicDirectoryPublisher(runner?: ReleaseProofPublisherRunner): ReleaseProofPublisher {
    if (process.platform !== 'darwin' && process.platform !== 'linux') {
        throw new Error(`atomic release proof publication is unavailable on ${process.platform}`);
    }
    const interpreter = trustedAtomicRenameInterpreter();
    const publishRunner: ReleaseProofPublisherRunner =
        runner ?? ((_request, runTrustedPublisher) => runTrustedPublisher());
    let valid = true;
    const invalidate = (): void => {
        valid = false;
    };
    return {
        publish(source, destination, identity, files, entries = []) {
            if (!valid) {
                throw new Error('atomic release proof publisher is unavailable');
            }
            const parent = dirname(destination);
            const parentIdentity = directoryIdentity(parent);
            const request = {
                source,
                destination,
                identity,
                files,
                entries,
                parentIdentity: { dev: String(parentIdentity.dev), ino: String(parentIdentity.ino) },
            };
            const published = publishRunner(request, () => runTrustedPublisher(interpreter, request));
            return completeAtomicPublication(published, destination);
        },
        invalidate,
        dispose: invalidate,
    };
}
