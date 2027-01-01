import { basename, resolve } from 'node:path';

import { type ReleaseInventory } from '../checkReleaseInventory.ts';
import { type ElectronRuntimeContract } from '../electronRuntimeContract.ts';
import {
    DesktopDmgCleanupError,
    assertDesktopPairTree,
    type ReleaseProofDmgMount,
} from '../releaseProofDesktopPair.ts';

import {
    expectedDesktopArtifactName,
    readJsonForValidation,
    requiredRecord,
    verifyFileHash,
} from './candidate-inspection.ts';
import {
    RELEASE_PROOF_ARCHIVE_LIMITS,
    RELEASE_PROOF_TYPE_LIMITS,
    type CandidateSnapshotBudget,
    type JsonRecord,
    type ReleaseProofFileReader,
    type VerifiedCandidateFile,
} from './contracts.ts';
import { validateDesktopArchiveContents } from './desktop-contents.ts';
import { expectedDesktopMaterial, validateBuildMaterial } from './desktop-material.ts';
import { desktopDmgTree, desktopSnapshot, type DesktopSnapshot } from './desktop-runtime.ts';
import { candidatePath } from './paths.ts';
import { sameValue } from './primitives.ts';

type VerifiedDesktopFiles = {
    artifactPath?: VerifiedCandidateFile;
    dmgPath?: VerifiedCandidateFile;
    contentsManifestPath?: VerifiedCandidateFile;
    runtimeManifestPath?: VerifiedCandidateFile;
    electronArchive?: VerifiedCandidateFile;
    electronCommit?: VerifiedCandidateFile;
    ffmpegArchive?: VerifiedCandidateFile;
    ffmpegCommit?: VerifiedCandidateFile;
    buildManifest?: VerifiedCandidateFile;
    buildInputs?: string;
};

type DesktopFileVerification = {
    candidate: string;
    errors: string[];
    fileReader: ReleaseProofFileReader;
    snapshotBudget: CandidateSnapshotBudget;
    snapshotRoot: string;
};

function validateDesktopCanonicalPaths(
    desktop: JsonRecord,
    runtimeContract: ElectronRuntimeContract,
    expectedArtifactName: string | undefined,
    errors: string[]
): boolean {
    const expectedDmg = expectedArtifactName?.replace('-arm64-mac.zip', '-arm64.dmg');
    const canonicalPaths = [
        [desktop.dmgPath, expectedDmg === undefined ? undefined : `desktop/${expectedDmg}`],
        [desktop.artifactPath, expectedArtifactName === undefined ? undefined : `desktop/${expectedArtifactName}`],
        [desktop.contentsManifestPath, 'desktop/desktop-contents-manifest.json'],
        [desktop.runtimeManifestPath, 'desktop/ELECTRON-SOURCES.json'],
        [desktop.electronSourcePath, `desktop/electron-${runtimeContract.revision}.tar.gz`],
        [desktop.electronCommitPath, `desktop/electron-${runtimeContract.revision}.commit`],
        [desktop.ffmpegSourcePath, `desktop/ffmpeg-${runtimeContract.ffmpeg.revision}.tar.gz`],
        [desktop.ffmpegCommitPath, `desktop/ffmpeg-${runtimeContract.ffmpeg.revision}.commit`],
        [desktop.ffmpegBuildPath, 'desktop/ffmpeg-build-material.json'],
        [desktop.buildInputsPath, 'desktop/build-inputs/electron'],
    ] as const;
    let hasCanonicalPathError = false;
    for (const [actual, expected] of canonicalPaths) {
        if (expected !== undefined && actual !== expected) {
            errors.push(`desktop material path must be ${expected}`);
            hasCanonicalPathError = true;
        }
    }
    return !hasCanonicalPathError;
}

function readOptionalDesktopJson(
    snapshotRoot: string,
    path: VerifiedCandidateFile | undefined,
    label: string,
    errors: string[]
): JsonRecord | undefined {
    if (path === undefined) {
        return undefined;
    }
    return readJsonForValidation(snapshotRoot, path.snapshotPath, label, errors);
}

function verifyDesktopManifestFiles(
    context: DesktopFileVerification,
    desktop: JsonRecord,
    expectedArtifactName: string | undefined
): Pick<VerifiedDesktopFiles, 'artifactPath' | 'dmgPath' | 'contentsManifestPath' | 'runtimeManifestPath'> {
    const artifactPath = verifyFileHash(
        context.candidate,
        desktop.artifactPath,
        desktop.artifactSha256,
        'desktop artifact',
        RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes,
        context.errors,
        context.snapshotRoot,
        context.snapshotBudget,
        context.fileReader
    );
    if (artifactPath !== undefined && basename(artifactPath.candidatePath) !== expectedArtifactName) {
        context.errors.push('desktop artifact must preserve the exact Sourdaw version-arm64-mac ZIP filename');
    }
    const dmgPath = verifyFileHash(
        context.candidate,
        desktop.dmgPath,
        desktop.dmgSha256,
        'desktop DMG',
        RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes,
        context.errors,
        context.snapshotRoot,
        context.snapshotBudget,
        context.fileReader
    );
    const contentsManifestPath = verifyFileHash(
        context.candidate,
        desktop.contentsManifestPath,
        desktop.contentsManifestSha256,
        'desktop contents manifest',
        RELEASE_PROOF_TYPE_LIMITS.jsonBytes,
        context.errors,
        context.snapshotRoot,
        context.snapshotBudget,
        context.fileReader
    );
    const runtimeManifestPath = verifyFileHash(
        context.candidate,
        desktop.runtimeManifestPath,
        desktop.runtimeManifestSha256,
        'desktop runtime manifest',
        RELEASE_PROOF_TYPE_LIMITS.jsonBytes,
        context.errors,
        context.snapshotRoot,
        context.snapshotBudget,
        context.fileReader
    );
    return { artifactPath, dmgPath, contentsManifestPath, runtimeManifestPath };
}

function verifyDesktopSourceFiles(
    context: DesktopFileVerification,
    desktop: JsonRecord
): Pick<VerifiedDesktopFiles, 'electronArchive' | 'electronCommit' | 'ffmpegArchive' | 'ffmpegCommit'> {
    const electronArchive = verifyFileHash(
        context.candidate,
        desktop.electronSourcePath,
        desktop.electronSourceSha256,
        'Electron source archive',
        RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes,
        context.errors,
        context.snapshotRoot,
        context.snapshotBudget,
        context.fileReader
    );
    const electronCommit = verifyFileHash(
        context.candidate,
        desktop.electronCommitPath,
        desktop.electronCommitSha256,
        'Electron commit object',
        RELEASE_PROOF_TYPE_LIMITS.commitObjectBytes,
        context.errors,
        context.snapshotRoot,
        context.snapshotBudget,
        context.fileReader
    );
    const ffmpegArchive = verifyFileHash(
        context.candidate,
        desktop.ffmpegSourcePath,
        desktop.ffmpegSourceSha256,
        'FFmpeg source archive',
        RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes,
        context.errors,
        context.snapshotRoot,
        context.snapshotBudget,
        context.fileReader
    );
    const ffmpegCommit = verifyFileHash(
        context.candidate,
        desktop.ffmpegCommitPath,
        desktop.ffmpegCommitSha256,
        'FFmpeg commit object',
        RELEASE_PROOF_TYPE_LIMITS.commitObjectBytes,
        context.errors,
        context.snapshotRoot,
        context.snapshotBudget,
        context.fileReader
    );
    return { electronArchive, electronCommit, ffmpegArchive, ffmpegCommit };
}

function verifyDesktopBuildFiles(
    context: DesktopFileVerification,
    desktop: JsonRecord
): Pick<VerifiedDesktopFiles, 'buildManifest' | 'buildInputs'> {
    const buildManifest = verifyFileHash(
        context.candidate,
        desktop.ffmpegBuildPath,
        desktop.ffmpegBuildSha256,
        'FFmpeg build material',
        RELEASE_PROOF_TYPE_LIMITS.jsonBytes,
        context.errors,
        context.snapshotRoot,
        context.snapshotBudget,
        context.fileReader
    );
    const buildInputs = candidatePath(
        context.candidate,
        desktop.buildInputsPath,
        'desktop.buildInputsPath',
        context.errors
    );
    return { buildManifest, buildInputs };
}

function verifyDesktopFiles(
    candidate: string,
    desktop: JsonRecord,
    expectedArtifactName: string | undefined,
    errors: string[],
    snapshotRoot: string,
    snapshotBudget: CandidateSnapshotBudget,
    fileReader: ReleaseProofFileReader
): VerifiedDesktopFiles {
    const context = { candidate, errors, fileReader, snapshotBudget, snapshotRoot };
    return {
        ...verifyDesktopManifestFiles(context, desktop, expectedArtifactName),
        ...verifyDesktopSourceFiles(context, desktop),
        ...verifyDesktopBuildFiles(context, desktop),
    };
}

function validateDesktopRuntimeProvenance(
    root: string,
    snapshotRoot: string,
    runtimeManifestPath: VerifiedCandidateFile | undefined,
    runtimeContract: ElectronRuntimeContract,
    errors: string[]
): void {
    const expectedRuntime = readJsonForValidation(
        root,
        resolve(root, 'public/legal/ELECTRON-SOURCES.json'),
        'repository Electron manifest',
        errors
    );
    const actualRuntime = readOptionalDesktopJson(
        snapshotRoot,
        runtimeManifestPath,
        'desktop runtime manifest',
        errors
    );
    if (
        expectedRuntime !== undefined &&
        actualRuntime !== undefined &&
        (!sameValue(actualRuntime, expectedRuntime) || !sameValue(actualRuntime, runtimeContract))
    ) {
        errors.push('desktop runtime manifest does not match repository provenance');
    }
    const material = readJsonForValidation(
        root,
        resolve(root, 'release/desktop-runtime-material.json'),
        'desktop material contract',
        errors
    );
    if (material !== undefined && !sameValue(material, expectedDesktopMaterial(runtimeContract))) {
        errors.push('desktop material contract identity drifted');
    }
}

function validateDesktopManifestAndPair(
    root: string,
    desktop: JsonRecord,
    files: VerifiedDesktopFiles,
    manifest: JsonRecord,
    expectedRevision: string,
    runtimeContract: ElectronRuntimeContract,
    releaseInventory: ReleaseInventory,
    dmgMount: ReleaseProofDmgMount,
    errors: string[]
): void {
    if (manifest.sourceRevision !== expectedRevision) {
        errors.push('desktop contents manifest revision does not match candidate revision');
    }
    let snapshot: DesktopSnapshot | undefined;
    if (files.artifactPath !== undefined) {
        try {
            snapshot = desktopSnapshot(files.artifactPath.snapshotPath, root, runtimeContract);
        } catch (error) {
            errors.push(error instanceof Error ? error.message : String(error));
        }
    }
    if (files.dmgPath !== undefined && snapshot !== undefined) {
        try {
            if (manifest.dmgSha256 !== desktop.dmgSha256) {
                errors.push('DMG stored container identity does not match');
            }
            if (!Array.isArray(manifest.appTree)) {
                throw new TypeError('desktop pair appTree census is missing');
            }
            assertDesktopPairTree(
                snapshot.appTree,
                desktopDmgTree(files.dmgPath.snapshotPath, dmgMount),
                manifest.appTree
            );
        } catch (error) {
            if (error instanceof DesktopDmgCleanupError) {
                throw error;
            }
            errors.push(error instanceof Error ? error.message : String(error));
        }
    }
    if (files.artifactPath !== undefined && snapshot !== undefined) {
        validateDesktopArchiveContents(
            root,
            desktop.artifactSha256,
            manifest,
            runtimeContract,
            errors,
            releaseInventory,
            snapshot
        );
    }
}

export async function validateDesktop(
    root: string,
    candidate: string,
    proof: JsonRecord,
    expectedRevision: string,
    errors: string[],
    runtimeContract: ElectronRuntimeContract,
    releaseInventory: ReleaseInventory,
    snapshotRoot: string,
    snapshotBudget: CandidateSnapshotBudget,
    fileReader: ReleaseProofFileReader,
    dmgMount: ReleaseProofDmgMount
): Promise<Record<string, string> | undefined> {
    const desktop = requiredRecord(proof, 'desktop', 'release proof', errors);
    if (desktop === undefined) {
        return undefined;
    }
    if (desktop.platform !== 'darwin' || desktop.arch !== 'arm64') {
        errors.push('desktop proof must target darwin arm64');
    }
    let expectedArtifactName: string | undefined;
    try {
        expectedArtifactName = expectedDesktopArtifactName(root);
    } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
    }
    if (!validateDesktopCanonicalPaths(desktop, runtimeContract, expectedArtifactName, errors)) {
        return undefined;
    }
    const files = verifyDesktopFiles(
        candidate,
        desktop,
        expectedArtifactName,
        errors,
        snapshotRoot,
        snapshotBudget,
        fileReader
    );
    const manifest = readOptionalDesktopJson(
        snapshotRoot,
        files.contentsManifestPath,
        'desktop contents manifest',
        errors
    );
    if (manifest !== undefined) {
        validateDesktopManifestAndPair(
            root,
            desktop,
            files,
            manifest,
            expectedRevision,
            runtimeContract,
            releaseInventory,
            dmgMount,
            errors
        );
    }
    validateDesktopRuntimeProvenance(root, snapshotRoot, files.runtimeManifestPath, runtimeContract, errors);
    return await validateBuildMaterial(
        snapshotRoot,
        desktop,
        runtimeContract,
        {
            electronArchive: files.electronArchive,
            electronCommit: files.electronCommit,
            ffmpegArchive: files.ffmpegArchive,
            ffmpegCommit: files.ffmpegCommit,
            buildManifest: files.buildManifest,
            buildInputs: files.buildInputs,
        },
        errors,
        snapshotBudget,
        fileReader
    );
}
