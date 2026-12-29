import { execFileSync } from 'node:child_process';
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    writeFileSync,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { type ReleaseInventory } from '../checkReleaseInventory.ts';

import { archiveHasPath, validateArchivePaths, type ZipArchiveRead } from './archive-model.ts';
import { extractTarArchive, tarEntries } from './archive-tar.ts';
import {
    readJsonForValidation,
    requiredRecord,
    stringMap,
    validateWebLlmLegalFiles,
    verifyFileHash,
    verifyFileMap,
} from './candidate-inspection.ts';
import { readCommitObject, sha256ContainedRegularFile } from './candidate-snapshots.ts';
import {
    PROOF_FILE,
    RELEASE_PROOF_ARCHIVE_LIMITS,
    RELEASE_PROOF_TYPE_LIMITS,
    SCHEMA_VERSION,
    SOURCE_REQUIRED_PATHS,
    WEB_REQUIRED_FILES,
    type CandidateSnapshotBudget,
    type JsonRecord,
    type ReleaseProofFileReader,
    type VerifiedCandidateFile,
} from './contracts.ts';
import { directoryIdentity } from './directory-identity.ts';
import { candidatePath, containedRealPath } from './paths.ts';
import { gitObjectId, sameValue } from './primitives.ts';
import { assertOwnedPathCleanup, removeOwnedPath } from './publication-safety.ts';
import { zipEntries } from './zip-directory.ts';
import { streamZipArchive, validateZipLinks } from './zip-stream.ts';

export function commitTree(
    commitObject: Buffer,
    expectedRevision: string,
    label: string,
    errors: string[]
): string | undefined {
    if (gitObjectId('commit', commitObject) !== expectedRevision) {
        errors.push(`${label} commit object does not match the pinned revision`);
        return undefined;
    }
    const match = /^tree ([0-9a-f]{40})$/mu.exec(commitObject.toString('utf8'));
    if (match === null) {
        errors.push(`${label} commit object has no tree`);
        return undefined;
    }
    return match[1];
}

export async function validateGitArchive(
    archive: string,
    commitObject: Buffer,
    expectedRevision: string,
    prefixName: string,
    requiredPaths: readonly string[],
    label: string,
    errors: string[]
): Promise<void> {
    const errorCount = errors.length;
    const entries = await tarEntries(archive, errors);
    validateArchivePaths(entries, `${label} archive`, errors, true);
    const prefix = `${prefixName}-${expectedRevision}`;
    if (entries.some((entry) => entry.path !== prefix && !entry.path.startsWith(`${prefix}/`))) {
        errors.push(`${label} archive is not revision-rooted`);
    }
    for (const required of requiredPaths) {
        if (!entries.some((entry) => entry.path === `${prefix}/${required}`)) {
            errors.push(`${label} archive is missing ${required}`);
        }
    }
    const expectedTree = commitTree(commitObject, expectedRevision, label, errors);
    if (errors.length > errorCount || entries.length === 0 || expectedTree === undefined) {
        return;
    }

    const temporary = mkdtempSync(join(tmpdir(), 'sourdaw-release-tree-'));
    const temporaryIdentity = directoryIdentity(temporary);
    try {
        await extractTarArchive(archive, temporary);
        const sourceRoot = join(temporary, prefix);
        if (
            !existsSync(sourceRoot) ||
            !lstatSync(sourceRoot).isDirectory() ||
            containedRealPath(temporary, sourceRoot, `${label} archive root`, errors) === undefined
        ) {
            errors.push(`${label} archive root is missing or unsafe`);
            return;
        }
        const template = join(temporary, 'git-template');
        const gitWorkspace = join(temporary, 'git-workspace');
        const globalConfig = join(temporary, 'gitconfig');
        mkdirSync(template);
        mkdirSync(gitWorkspace);
        writeFileSync(globalConfig, '');
        const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
        const gitOptions = {
            cwd: temporary,
            env: { ...environment, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' },
            stdio: 'ignore' as const,
        };
        execFileSync('git', ['init', '--quiet', `--template=${template}`, gitWorkspace], gitOptions);
        const gitDirectory = join(gitWorkspace, '.git');
        const gitConfig = [
            `--git-dir=${gitDirectory}`,
            `--work-tree=${sourceRoot}`,
            '-c',
            `core.hooksPath=${devNull}`,
            '-c',
            'core.autocrlf=false',
            '-c',
            'core.bare=false',
        ];
        execFileSync('git', [...gitConfig, 'add', '-f', '--all'], gitOptions);
        const actualTree = execFileSync('git', [...gitConfig, 'write-tree'], {
            ...gitOptions,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        if (actualTree !== expectedTree) {
            errors.push(`${label} archive contents do not match the pinned commit tree`);
        }
    } catch {
        errors.push(`${label} archive tree could not be verified`);
    } finally {
        assertOwnedPathCleanup(removeOwnedPath(temporary, temporaryIdentity), 'Git archive verification directory');
    }
}

export type ArchivedFileRead =
    | { status: 'read'; bytes: Buffer }
    | { status: 'unavailable' };

export function archiveFileBytes(archive: string, prefix: string, path: string): ArchivedFileRead {
    try {
        return {
            bytes: execFileSync('tar', ['-xOzf', archive, `${prefix}/${path}`], {
                maxBuffer: RELEASE_PROOF_TYPE_LIMITS.buildInputBytes,
            }),
            status: 'read',
        };
    } catch {
        return { status: 'unavailable' };
    }
}

function readOptionalCommitObject(
    snapshotRoot: string,
    commitPath: VerifiedCandidateFile | undefined,
    label: string,
    errors: string[]
): Buffer | undefined {
    if (commitPath === undefined) {
        return undefined;
    }
    return readCommitObject(snapshotRoot, commitPath.snapshotPath, label, errors);
}

function commitTreeIfPresent(
    commitObject: Buffer | undefined,
    expectedRevision: string,
    label: string,
    errors: string[]
): string | undefined {
    if (commitObject === undefined) {
        return undefined;
    }
    return commitTree(commitObject, expectedRevision, label, errors);
}

export async function validateSourceManifest(
    candidate: string,
    proof: JsonRecord,
    expectedRevision: string,
    errors: string[],
    snapshotRoot: string,
    snapshotBudget: CandidateSnapshotBudget,
    fileReader: ReleaseProofFileReader
): Promise<void> {
    const source = requiredRecord(proof, 'source', 'release proof', errors);
    if (source === undefined) {
        return;
    }
    const manifestPath = verifyFileHash(
        candidate,
        source.manifestPath,
        source.manifestSha256,
        'source manifest',
        RELEASE_PROOF_TYPE_LIMITS.jsonBytes,
        errors,
        snapshotRoot,
        snapshotBudget,
        fileReader
    );
    const archive = verifyFileHash(
        candidate,
        source.archivePath,
        source.archiveSha256,
        'source archive',
        RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes,
        errors,
        snapshotRoot,
        snapshotBudget,
        fileReader
    );
    const commitPath = verifyFileHash(
        candidate,
        source.commitPath,
        source.commitSha256,
        'source commit object',
        RELEASE_PROOF_TYPE_LIMITS.commitObjectBytes,
        errors,
        snapshotRoot,
        snapshotBudget,
        fileReader
    );
    const commitObject = readOptionalCommitObject(snapshotRoot, commitPath, 'source', errors);
    if (archive !== undefined && commitObject !== undefined) {
        await validateGitArchive(
            archive.snapshotPath,
            commitObject,
            expectedRevision,
            'sourdaw',
            SOURCE_REQUIRED_PATHS,
            'source',
            errors
        );
    }
    if (manifestPath === undefined) {
        return;
    }
    const manifest = readJsonForValidation(snapshotRoot, manifestPath.snapshotPath, 'source manifest', errors);
    if (manifest === undefined) {
        return;
    }
    const tree = commitTreeIfPresent(commitObject, expectedRevision, 'source', errors);
    if (manifest.schemaVersion !== SCHEMA_VERSION || manifest.artifact !== 'source') {
        errors.push('source manifest identity drifted');
    }
    if (manifest.sourceRevision !== expectedRevision || manifest.commitSha1 !== expectedRevision) {
        errors.push('source manifest revision does not match candidate revision');
    }
    if (
        manifest.archiveSha256 !== source.archiveSha256 ||
        manifest.commitObjectSha256 !== source.commitSha256 ||
        (tree !== undefined && manifest.treeSha1 !== tree)
    ) {
        errors.push('source manifest provenance does not match release proof');
    }
}

function validateWebArchive(path: string, errors: string[]): ZipArchiveRead | undefined {
    const errorCount = errors.length;
    const entries = zipEntries(path, errors);
    validateArchivePaths(entries, 'web archive', errors);
    if (errors.length !== errorCount) {
        return undefined;
    }
    let archive: ZipArchiveRead;
    try {
        archive = streamZipArchive(path, entries, { hashFiles: true });
    } catch (error) {
        errors.push(
            error instanceof Error ? `zip archive is unreadable: ${error.message}` : 'zip archive is unreadable'
        );
        return undefined;
    }
    validateZipLinks(archive.entries, archive.linkTargets, 'web archive', false, errors);
    for (const required of ['index.html', 'web-artifact-manifest.json']) {
        if (!archiveHasPath(archive.entries, required)) {
            errors.push(`web archive is missing ${required}`);
        }
    }
    if (!archive.entries.some((entry) => entry.path.startsWith('assets/') || entry.path.includes('/assets/'))) {
        errors.push('web archive is missing assets');
    }
    return errors.length === errorCount ? archive : undefined;
}

function validateWebManifestIdentity(
    manifest: JsonRecord,
    expectedRevision: string,
    errors: string[]
): void {
    if (manifest.schemaVersion !== SCHEMA_VERSION || manifest.artifact !== 'web') {
        errors.push('web manifest identity drifted');
    }
    if (manifest.sourceRevision !== expectedRevision) {
        errors.push('web manifest revision does not match candidate revision');
    }
    if (manifest.buildCommand !== 'pnpm build') {
        errors.push('web manifest build command drifted');
    }
}

function verifyWebContents(
    root: string,
    contentsPath: string,
    files: Record<string, string>,
    releaseInventory: ReleaseInventory,
    errors: string[],
    snapshotBudget: CandidateSnapshotBudget,
    fileReader: ReleaseProofFileReader
): Record<string, string> {
    const verifiedFiles = verifyFileMap(contentsPath, files, 'web contents', errors, snapshotBudget, fileReader, [
        'web-artifact-manifest.json',
    ]);
    if (!Object.hasOwn(files, 'index.html') || !Object.keys(files).some((path) => path.startsWith('assets/'))) {
        errors.push('web contents is missing the required application entry or assets');
    }
    for (const required of WEB_REQUIRED_FILES) {
        if (!Object.hasOwn(files, required)) {
            errors.push(`web contents is missing ${required}`);
        }
        const sourcePath = resolve(root, 'public', required);
        const sourceDigest = sha256ContainedRegularFile(root, sourcePath);
        if (sourceDigest === undefined || sourceDigest !== verifiedFiles[required]) {
            errors.push(`web legal file ${required} is missing or drifted`);
        }
    }
    validateWebLlmLegalFiles(root, releaseInventory, verifiedFiles, 'web', errors);
    return verifiedFiles;
}

function validateWebArchiveFiles(
    archivePath: VerifiedCandidateFile | undefined,
    archive: ZipArchiveRead | undefined,
    manifestPath: VerifiedCandidateFile,
    files: Record<string, string>,
    verifiedFiles: Record<string, string>,
    errors: string[]
): void {
    if (archivePath === undefined || archive === undefined) {
        return;
    }
    const archiveFiles = archive.entries.map((entry) => entry.path).sort();
    const expectedFiles = ['web-artifact-manifest.json', ...Object.keys(files)].sort();
    if (!sameValue(archiveFiles, expectedFiles)) {
        errors.push('web archive file census does not match web contents');
    }
    for (const path of expectedFiles) {
        const archived = archive.hashes.get(path);
        const adjacentDigest = path === 'web-artifact-manifest.json' ? manifestPath.digest : verifiedFiles[path];
        if (archived === undefined || archived !== adjacentDigest) {
            errors.push(`web archive bytes do not match web contents for ${path}`);
        }
    }
}

function validateWebContract(root: string, errors: string[]): void {
    const contract = readJsonForValidation(
        root,
        resolve(root, 'release/web-artifact-manifest.json'),
        'web contract',
        errors
    );
    if (
        contract !== undefined &&
        !sameValue(contract, {
            schemaVersion: 1,
            kind: 'web-artifact-manifest',
            artifact: 'web',
            hashAlgorithm: 'sha256',
            buildCommand: 'pnpm build',
            outputDirectory: 'dist',
            manifestFile: 'web-artifact-manifest.json',
            sourceRevisionField: 'sourceRevision',
            binding: PROOF_FILE,
            requiredFiles: ['index.html', 'assets/', 'legal/'],
        })
    ) {
        errors.push('web contract drifted');
    }
}

export function validateWebManifest(
    root: string,
    candidate: string,
    proof: JsonRecord,
    expectedRevision: string,
    errors: string[],
    releaseInventory: ReleaseInventory,
    snapshotRoot: string,
    snapshotBudget: CandidateSnapshotBudget,
    fileReader: ReleaseProofFileReader
): Record<string, string> | undefined {
    const web = requiredRecord(proof, 'web', 'release proof', errors);
    if (web === undefined) {
        return undefined;
    }
    const manifestPath = verifyFileHash(
        candidate,
        web.manifestPath,
        web.manifestSha256,
        'web manifest',
        RELEASE_PROOF_TYPE_LIMITS.jsonBytes,
        errors,
        snapshotRoot,
        snapshotBudget,
        fileReader
    );
    const archivePath = verifyFileHash(
        candidate,
        web.archivePath,
        web.archiveSha256,
        'web archive',
        RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes,
        errors,
        snapshotRoot,
        snapshotBudget,
        fileReader
    );
    const contentsPath = candidatePath(candidate, web.contentsPath, 'web.contentsPath', errors);
    let archive: ZipArchiveRead | undefined;
    if (archivePath !== undefined) {
        archive = validateWebArchive(archivePath.snapshotPath, errors);
    }
    if (contentsPath === undefined || manifestPath === undefined) {
        return undefined;
    }
    const manifest = readJsonForValidation(snapshotRoot, manifestPath.snapshotPath, 'web manifest', errors);
    if (manifest === undefined) {
        return undefined;
    }
    validateWebManifestIdentity(manifest, expectedRevision, errors);
    const files = stringMap(manifest.files, 'web manifest.files', errors);
    const verifiedFiles = verifyWebContents(
        root,
        contentsPath,
        files,
        releaseInventory,
        errors,
        snapshotBudget,
        fileReader
    );
    validateWebArchiveFiles(archivePath, archive, manifestPath, files, verifiedFiles, errors);
    validateWebContract(root, errors);
    return files;
}
