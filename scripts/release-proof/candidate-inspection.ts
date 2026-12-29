import { existsSync, lstatSync, readdirSync } from 'node:fs';
import {
    isAbsolute,
    join,
    posix,
    relative,
    resolve,
    sep,
} from 'node:path';

import { readReleaseInventory, type ReleaseInventory } from '../checkReleaseInventory.ts';

import {
    readJson,
    releaseProofFileReader,
    sha256CandidateFile,
    sha256ContainedRegularFile,
    snapshotCandidateFile,
} from './candidate-snapshots.ts';
import {
    FileReadLimitError,
    PACKAGED_LEGAL_PREFIX,
    PUBLIC_LEGAL_PREFIX,
    RELEASE_PROOF_ARCHIVE_LIMITS,
    WEBLLM_SURFACE_ID,
    type CandidateSnapshotBudget,
    type JsonRecord,
    type ReleaseProofFileReader,
    type VerifiedCandidateFile,
} from './contracts.ts';
import { candidatePath, containedRealPath, safeRelativePath } from './paths.ts';
import { isRecord, sameValue, sha256File } from './primitives.ts';

export function expectedDesktopArtifactName(root: string): string {
    const value = readJson(root, resolve(root, 'package.json'));
    const version = isRecord(value) ? value.version : undefined;
    if (typeof version !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z.+-]*$/u.test(version)) {
        throw new Error('project package version cannot identify the desktop artifact');
    }
    return `Sourdaw-${version}-arm64-mac.zip`;
}

export function requiredRecord(
    record: JsonRecord,
    key: string,
    label: string,
    errors: string[]
): JsonRecord | undefined {
    const value = record[key];
    if (!isRecord(value)) {
        errors.push(`${label}.${key} must be an object`);
        return undefined;
    }
    return value;
}

export function verifyFileHash(
    root: string,
    pathValue: unknown,
    hashValue: unknown,
    label: string,
    maxBytes: number,
    errors: string[],
    snapshotRoot: string,
    budget: CandidateSnapshotBudget,
    fileReader: ReleaseProofFileReader
): VerifiedCandidateFile | undefined {
    const path = candidatePath(root, pathValue, `${label}.path`, errors);
    const hash = typeof hashValue === 'string' && /^[0-9a-f]{64}$/u.test(hashValue) ? hashValue : undefined;
    if (hash === undefined) {
        errors.push(`${label}.sha256 must be a lowercase SHA-256 digest`);
    }
    if (path === undefined || hash === undefined) {
        return undefined;
    }
    if (!existsSync(path)) {
        errors.push(`${label}: file is missing`);
        return undefined;
    }
    let snapshot: { digest: string; snapshotPath: string } | undefined;
    try {
        snapshot = snapshotCandidateFile(root, path, snapshotRoot, maxBytes, budget, fileReader);
    } catch (error) {
        if (error instanceof FileReadLimitError) {
            errors.push(
                error.kind === 'aggregate'
                    ? `${label}: cumulative candidate snapshot byte limit exceeded (${String(budget.limit)} bytes)`
                    : `${label}: file exceeds the candidate file-size limit`
            );
            return undefined;
        }
        throw error;
    }
    if (snapshot === undefined) {
        errors.push(`${label}: file is missing or unsafe`);
        return undefined;
    }
    if (snapshot.digest !== hash) {
        errors.push(`${label}: digest mismatch`);
    }
    return { candidatePath: path, digest: snapshot.digest, snapshotPath: snapshot.snapshotPath };
}

export function listFiles(root: string, label: string, errors: string[], allowContainedLinks = false): string[] {
    if (!existsSync(root) || !lstatSync(root).isDirectory()) {
        errors.push(`${label}: directory is missing`);
        return [];
    }
    const files: string[] = [];
    const directories = [root];
    let entryCount = 0;
    let aggregateBytes = 0;
    while (directories.length > 0) {
        const directory = directories.pop();
        if (directory === undefined) {
            break;
        }
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            const child = join(directory, entry.name);
            const childPath = relative(root, child).split(sep).join('/');
            entryCount += 1;
            if (entryCount > RELEASE_PROOF_ARCHIVE_LIMITS.entries) {
                errors.push(`${label}: traversal exceeds the entry count limit`);
                return files.sort();
            }
            if (childPath.split('/').length > RELEASE_PROOF_ARCHIVE_LIMITS.pathDepth) {
                errors.push(`${label}: traversal contains a path exceeding the depth limit (${childPath})`);
                continue;
            }
            const metadata = lstatSync(child);
            if (metadata.isSymbolicLink()) {
                if (!allowContainedLinks) {
                    errors.push(`${label}: symbolic links are forbidden (${childPath})`);
                } else {
                    containedRealPath(root, child, `${label} symbolic link ${childPath}`, errors);
                }
            } else if (metadata.isDirectory()) {
                directories.push(child);
            } else if (metadata.isFile()) {
                if (metadata.size > RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes) {
                    errors.push(`${label}: file exceeds the candidate file-size limit (${childPath})`);
                    continue;
                }
                aggregateBytes += metadata.size;
                if (aggregateBytes > RELEASE_PROOF_ARCHIVE_LIMITS.expandedBytes) {
                    errors.push(`${label}: traversal exceeds the aggregate byte limit`);
                    return files.sort();
                }
                if (containedRealPath(root, child, `${label} file ${childPath}`, errors) !== undefined) {
                    files.push(childPath);
                }
            } else {
                errors.push(`${label}: unsupported entry ${childPath}`);
            }
        }
    }
    return files.sort();
}

export function stringMap(value: unknown, label: string, errors: string[]): Record<string, string> {
    if (!isRecord(value)) {
        errors.push(`${label} must be an object`);
        return {};
    }
    const result: Record<string, string> = {};
    for (const [key, hash] of Object.entries(value)) {
        if (safeRelativePath(key, `${label} path`, errors) === undefined) {
            continue;
        }
        if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/u.test(hash)) {
            errors.push(`${label}.${key} must be a lowercase SHA-256 digest`);
        } else {
            result[key] = hash;
        }
    }
    return result;
}

function isConcreteInventoryFilePath(path: string): boolean {
    if (path.includes('\\') || path.includes('\0') || path.endsWith('/') || /[*?[\]{}]/u.test(path)) {
        return false;
    }
    const normalized = posix.normalize(path);
    return (
        !isAbsolute(path) &&
        normalized === path &&
        path !== '.' &&
        !path.startsWith('../') &&
        !path.includes('/../') &&
        !path.endsWith('/..')
    );
}

function webLlmRequiredLegalFilesFromInventory(inventory: ReleaseInventory): string[] {
    const surface = inventory.surfaces.find((entry) => entry.id === WEBLLM_SURFACE_ID);
    if (surface === undefined) {
        throw new Error(`release inventory is missing ${WEBLLM_SURFACE_ID} surface`);
    }
    const required = [
        ...new Set(
            surface.paths
                .filter((path) => path.startsWith(PUBLIC_LEGAL_PREFIX) && isConcreteInventoryFilePath(path))
                .map((path) => `${PACKAGED_LEGAL_PREFIX}${path.slice(PUBLIC_LEGAL_PREFIX.length)}`)
        ),
    ].sort();
    if (required.length === 0) {
        throw new Error(`release inventory ${WEBLLM_SURFACE_ID} surface declares no concrete public/legal files`);
    }
    return required;
}

export function webLlmRequiredLegalFiles(root: string): string[] {
    return webLlmRequiredLegalFilesFromInventory(readReleaseInventory(root));
}

export function validateWebLlmLegalFiles(
    root: string,
    inventory: ReleaseInventory,
    packagedFiles: Record<string, string>,
    label: string,
    errors: string[]
): void {
    let requiredFiles: string[];
    try {
        requiredFiles = webLlmRequiredLegalFilesFromInventory(inventory);
    } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
        return;
    }
    for (const required of requiredFiles) {
        const sourcePath = resolve(root, 'public', ...required.split('/'));
        const sourceDigest = sha256ContainedRegularFile(root, sourcePath);
        if (sourceDigest === undefined || packagedFiles[required] !== sourceDigest) {
            errors.push(`${label} WebLLM legal file ${required} is missing or drifted`);
        }
    }
}

export function verifyFileMap(
    directory: string,
    recorded: Record<string, string>,
    label: string,
    errors: string[],
    budget: CandidateSnapshotBudget,
    fileReader: ReleaseProofFileReader,
    excluded: readonly string[] = []
): Record<string, string> {
    const actual = listFiles(directory, label, errors).filter((path) => !excluded.includes(path));
    const recordedPaths = Object.keys(recorded).sort();
    const verified: Record<string, string> = {};
    if (!sameValue(actual, recordedPaths)) {
        errors.push(`${label}: file census mismatch`);
    }
    for (const path of recordedPaths) {
        const absolute = resolve(directory, ...path.split('/'));
        if (!existsSync(absolute)) {
            errors.push(`${label}: missing ${path}`);
            continue;
        }
        let actualHash: string | undefined;
        try {
            actualHash = sha256CandidateFile(directory, absolute, budget, fileReader);
        } catch (error) {
            if (error instanceof FileReadLimitError) {
                errors.push(
                    error.kind === 'aggregate'
                        ? `${label}: cumulative candidate snapshot byte limit exceeded (${String(budget.limit)} bytes)`
                        : `${label}: file exceeds the candidate file-size limit for ${path}`
                );
                continue;
            }
            throw error;
        }
        if (actualHash === undefined) {
            errors.push(`${label}: missing or unsafe ${path}`);
        } else {
            verified[path] = actualHash;
            if (actualHash !== recorded[path]) {
                errors.push(`${label}: digest mismatch for ${path}`);
            }
        }
    }
    return verified;
}

export function fileMap(directory: string): Record<string, string> {
    const errors: string[] = [];
    const result: Record<string, string> = {};
    for (const path of listFiles(directory, 'contents', errors)) {
        const absolute = resolve(directory, ...path.split('/'));
        result[path] = sha256File(absolute);
    }
    if (errors.length > 0) {
        throw new Error(errors.join('\n'));
    }
    return result;
}

export function rendererFileMap(directory: string): Record<string, string> {
    return Object.fromEntries(Object.entries(fileMap(directory)).sort(([left], [right]) => left.localeCompare(right)));
}

export function readJsonForValidation(
    root: string,
    path: string,
    label: string,
    errors: string[],
    fileReader: ReleaseProofFileReader = releaseProofFileReader,
    budget?: CandidateSnapshotBudget
): JsonRecord | undefined {
    try {
        const value = readJson(root, path, fileReader, budget);
        if (!isRecord(value)) {
            errors.push(`${label}: JSON root must be an object`);
            return undefined;
        }
        return value;
    } catch (error) {
        errors.push(`${label}: malformed JSON (${error instanceof Error ? error.message : String(error)})`);
        return undefined;
    }
}
