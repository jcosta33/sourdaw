import { type ElectronRuntimeContract } from '../electronRuntimeContract.ts';
import { ELECTRON_FFMPEG_BUILD_INPUTS } from '../releaseProofSource.ts';

import { readJsonForValidation, stringMap, verifyFileMap } from './candidate-inspection.ts';
import { readCommitObject } from './candidate-snapshots.ts';
import {
    ELECTRON_BUILD_COMMAND,
    ELECTRON_BUILD_TARGET,
    ELECTRON_CONFIGURE_COMMAND,
    FFMPEG_OUTPUT,
    SCHEMA_VERSION,
    type CandidateSnapshotBudget,
    type JsonRecord,
    type ReleaseProofFileReader,
    type VerifiedCandidateFile,
} from './contracts.ts';
import { archiveFileBytes, commitTree, validateGitArchive } from './manifest-validation.ts';
import { isRecord, sameValue, sha256Bytes } from './primitives.ts';

export function expectedDesktopMaterial(runtimeContract: ElectronRuntimeContract): JsonRecord {
    return {
        schemaVersion: 1,
        kind: 'desktop-runtime-material',
        artifact: 'darwin-arm64',
        runtimeManifest: 'ELECTRON-SOURCES.json',
        requiredMaterial: {
            electronSource: `electron-${runtimeContract.revision}.tar.gz`,
            electronCommit: `electron-${runtimeContract.revision}.commit`,
            ffmpegSource: `ffmpeg-${runtimeContract.ffmpeg.revision}.tar.gz`,
            ffmpegCommit: `ffmpeg-${runtimeContract.ffmpeg.revision}.commit`,
            ffmpegBuild: 'ffmpeg-build-material.json',
            buildInputs: 'build-inputs/electron',
        },
        electron: {
            repository: runtimeContract.repository,
            revision: runtimeContract.revision,
            buildInputs: ELECTRON_FFMPEG_BUILD_INPUTS,
        },
        ffmpeg: {
            repository: runtimeContract.ffmpeg.repository,
            revision: runtimeContract.ffmpeg.revision,
            license: runtimeContract.ffmpeg.license,
        },
        build: {
            configureCommand: ELECTRON_CONFIGURE_COMMAND,
            command: ELECTRON_BUILD_COMMAND,
            target: ELECTRON_BUILD_TARGET,
            output: FFMPEG_OUTPUT,
        },
    };
}

type BuildMaterialPaths = {
    electronArchive?: VerifiedCandidateFile;
    electronCommit?: VerifiedCandidateFile;
    ffmpegArchive?: VerifiedCandidateFile;
    ffmpegCommit?: VerifiedCandidateFile;
    buildManifest?: VerifiedCandidateFile;
    buildInputs?: string;
};

function readOptionalBuildCommit(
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

function optionalCommitTree(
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

function buildMaterialHeaderMatches(build: JsonRecord): boolean {
    return (
        build.schemaVersion === SCHEMA_VERSION &&
        build.artifact === 'electron-ffmpeg-build' &&
        build.platform === 'darwin' &&
        build.arch === 'arm64'
    );
}

function electronBuildMatches(
    build: JsonRecord,
    desktop: JsonRecord,
    runtimeContract: ElectronRuntimeContract,
    electronTree: string | undefined
): boolean {
    const electron = isRecord(build.electron) ? build.electron : undefined;
    return (
        electron?.repository === runtimeContract.repository &&
        electron.revision === runtimeContract.revision &&
        electron.treeSha1 === electronTree &&
        electron.sourceArchiveSha256 === desktop.electronSourceSha256 &&
        electron.commitObjectSha256 === desktop.electronCommitSha256
    );
}

function ffmpegBuildMatches(
    build: JsonRecord,
    desktop: JsonRecord,
    runtimeContract: ElectronRuntimeContract,
    ffmpegTree: string | undefined
): boolean {
    const ffmpeg = isRecord(build.ffmpeg) ? build.ffmpeg : undefined;
    return (
        ffmpeg?.repository === runtimeContract.ffmpeg.repository &&
        ffmpeg.revision === runtimeContract.ffmpeg.revision &&
        ffmpeg.treeSha1 === ffmpegTree &&
        ffmpeg.sourceArchiveSha256 === desktop.ffmpegSourceSha256 &&
        ffmpeg.commitObjectSha256 === desktop.ffmpegCommitSha256
    );
}

function buildMaterialCommandsMatch(build: JsonRecord): boolean {
    const commands = isRecord(build.commands) ? build.commands : undefined;
    return (
        commands?.configure === ELECTRON_CONFIGURE_COMMAND &&
        commands.command === ELECTRON_BUILD_COMMAND &&
        commands.target === ELECTRON_BUILD_TARGET &&
        commands.output === FFMPEG_OUTPUT
    );
}

function buildMaterialIdentityError(
    build: JsonRecord,
    desktop: JsonRecord,
    runtimeContract: ElectronRuntimeContract,
    trees: { electron: string | undefined; ffmpeg: string | undefined }
): string | undefined {
    if (
        !buildMaterialHeaderMatches(build) ||
        !electronBuildMatches(build, desktop, runtimeContract, trees.electron) ||
        !ffmpegBuildMatches(build, desktop, runtimeContract, trees.ffmpeg) ||
        !buildMaterialCommandsMatch(build)
    ) {
        return 'FFmpeg build material was not generated from the pinned Electron and FFmpeg sources';
    }
    return undefined;
}

function verifyArchivedBuildInputs(
    archive: VerifiedCandidateFile | undefined,
    runtimeContract: ElectronRuntimeContract,
    verifiedInputs: Record<string, string>,
    errors: string[]
): void {
    if (archive === undefined) {
        return;
    }
    const prefix = `electron-${runtimeContract.revision}`;
    for (const path of ELECTRON_FFMPEG_BUILD_INPUTS) {
        const archived = archiveFileBytes(archive.snapshotPath, prefix, path);
        if (archived.status !== 'read' || sha256Bytes(archived.bytes) !== verifiedInputs[path]) {
            errors.push(`Electron FFmpeg build input ${path} does not match the source archive`);
        }
    }
}

export async function validateBuildMaterial(
    snapshotRoot: string,
    desktop: JsonRecord,
    runtimeContract: ElectronRuntimeContract,
    paths: BuildMaterialPaths,
    errors: string[],
    snapshotBudget: CandidateSnapshotBudget,
    fileReader: ReleaseProofFileReader
): Promise<Record<string, string> | undefined> {
    const electronCommit = readOptionalBuildCommit(snapshotRoot, paths.electronCommit, 'Electron source', errors);
    const ffmpegCommit = readOptionalBuildCommit(snapshotRoot, paths.ffmpegCommit, 'FFmpeg source', errors);
    const electronTree = optionalCommitTree(
        electronCommit,
        runtimeContract.revision,
        'Electron source',
        errors
    );
    const ffmpegTree = optionalCommitTree(
        ffmpegCommit,
        runtimeContract.ffmpeg.revision,
        'FFmpeg source',
        errors
    );
    if (paths.electronArchive !== undefined && electronCommit !== undefined) {
        await validateGitArchive(
            paths.electronArchive.snapshotPath,
            electronCommit,
            runtimeContract.revision,
            'electron',
            ELECTRON_FFMPEG_BUILD_INPUTS,
            'Electron source',
            errors
        );
    }
    if (paths.ffmpegArchive !== undefined && ffmpegCommit !== undefined) {
        await validateGitArchive(
            paths.ffmpegArchive.snapshotPath,
            ffmpegCommit,
            runtimeContract.ffmpeg.revision,
            'ffmpeg',
            ['BUILD.gn', 'COPYING.LGPLv2.1'],
            'FFmpeg source',
            errors
        );
    }
    if (paths.buildManifest === undefined || paths.buildInputs === undefined) {
        return undefined;
    }
    const build = readJsonForValidation(
        snapshotRoot,
        paths.buildManifest.snapshotPath,
        'FFmpeg build material',
        errors
    );
    if (build === undefined) {
        return undefined;
    }
    const identityError = buildMaterialIdentityError(
        build,
        desktop,
        runtimeContract,
        { electron: electronTree, ffmpeg: ffmpegTree }
    );
    if (identityError !== undefined) {
        errors.push(identityError);
    }
    const inputs = stringMap(build.buildInputs, 'FFmpeg build material.buildInputs', errors);
    if (!sameValue(Object.keys(inputs).sort(), [...ELECTRON_FFMPEG_BUILD_INPUTS].sort())) {
        errors.push('FFmpeg build material exact input list drifted');
    }
    const verifiedInputs = verifyFileMap(
        paths.buildInputs,
        inputs,
        'Electron FFmpeg build inputs',
        errors,
        snapshotBudget,
        fileReader
    );
    verifyArchivedBuildInputs(paths.electronArchive, runtimeContract, verifiedInputs, errors);
    return inputs;
}
