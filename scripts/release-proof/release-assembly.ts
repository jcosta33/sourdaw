import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { checkReleaseInventory, readReleaseInventory, type ReleaseInventory } from '../checkReleaseInventory.ts';
import { ELECTRON_RUNTIME_CONTRACT, type ElectronRuntimeContract } from '../electronRuntimeContract.ts';
import {
    DesktopDmgCleanupError,
    assertDesktopPairTree,
    mountDesktopDmg,
    snapshotDesktopPair,
    type ReleaseProofDmgMount,
} from '../releaseProofDesktopPair.ts';
import { ELECTRON_FFMPEG_BUILD_INPUTS } from '../releaseProofSource.ts';

import {
    assertBuildState,
    assertClean,
    clearDesktopBuildOutputs,
    clearWebBuildOutputs,
    copyDirectory,
    createDeterministicWebArchive,
    createGitArchive,
    gitFile,
    gitRevision,
    runProjectBuild,
    verifyGitCheckout,
} from './assembly-git.ts';
import { prepareAtomicDirectoryPublisher } from './atomic-publication.ts';
import { expectedDesktopArtifactName, fileMap, rendererFileMap } from './candidate-inspection.ts';
import { releaseProofFileReader, sha256ContainedRegularFile } from './candidate-snapshots.ts';
import { validateReleaseProof } from './candidate-validation.ts';
import {
    DESKTOP_ASAR,
    DESKTOP_EXECUTABLE,
    DESKTOP_FFMPEG,
    DESKTOP_FRAMEWORK_EXECUTABLE,
    DESKTOP_NATIVE_ADDON,
    DESKTOP_RESOURCE_ROOT,
    DESKTOP_SCAN_HELPER,
    ELECTRON_BUILD_COMMAND,
    ELECTRON_BUILD_TARGET,
    ELECTRON_CONFIGURE_COMMAND,
    ELECTRON_RUNTIME_FFMPEG,
    FFMPEG_OUTPUT,
    PROOF_FILE,
    SCHEMA_VERSION,
    type DirectoryIdentity,
    type GitIdentity,
    type ReleaseBuildRunner,
    type ReleaseGateRunner,
    type ReleaseInventoryReader,
    type ReleaseProofFileReader,
    type ReleaseProofOptions,
    type ReleaseProofPublisher,
    type ReleaseProofPublisherPreparer,
    type ReleaseProofValidator,
} from './contracts.ts';
import { desktopDmgTree, desktopSnapshot, requiredFuseClaims } from './desktop-runtime.ts';
import { directoryIdentity } from './directory-identity.ts';
import {
    assertDirectorySnapshotUnchanged,
    publishValidatedDirectory,
    snapshotCandidateTree,
    validateDirectorySnapshot,
    validatePublicationCandidate,
    type ValidatedDirectorySnapshot,
} from './directory-snapshots.ts';
import { sameValue, sha256File, writeJson } from './primitives.ts';
import { assertOwnedPathCleanup, removeOwnedPath } from './publication-safety.ts';

type AssemblyContext = {
    candidate: string;
    candidateIdentity: DirectoryIdentity;
    electronIdentity: GitIdentity;
    ffmpegIdentity: GitIdentity;
    releaseInventory: ReleaseInventory;
    revision: string;
    sourceIdentity: GitIdentity;
};

type AssemblyDirectories = {
    buildInputsDir: string;
    desktopDir: string;
    sourceDir: string;
    webContents: string;
    webDir: string;
};

type WebArtifacts = {
    webArchive: string;
    webManifest: string;
};

type DesktopArtifacts = {
    artifactName: string;
    contentsManifest: string;
    desktopArtifactOut: string;
    dmgName: string;
    dmgOut: string;
    runtimeManifest: string;
};

type SourceArtifacts = {
    sourceArchive: string;
    sourceCommit: string;
    sourceManifest: string;
};

type BuildMaterialArtifacts = {
    buildManifest: string;
    electronArchive: string;
    electronCommit: string;
    ffmpegArchive: string;
    ffmpegCommit: string;
};

type AssemblyArtifacts = {
    desktop: DesktopArtifacts;
    material: BuildMaterialArtifacts;
    source: SourceArtifacts;
    web: WebArtifacts;
};

type StagingOptions = ReleaseProofOptions & {
    releaseInventory: ReleaseInventory;
    runtimeContract: ElectronRuntimeContract;
};

function prepareAssemblyContext(
    root: string,
    output: string,
    electronSource: string,
    ffmpegSource: string,
    runtimeContract: ElectronRuntimeContract,
    inventoryReader: ReleaseInventoryReader
): AssemblyContext {
    assertClean(root);
    const revision = gitRevision(root);
    const releaseInventory = inventoryReader(root);
    const sourceIdentity = verifyGitCheckout(
        root,
        execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8' }).trim(),
        revision,
        'Sourdaw'
    );
    const electronIdentity = verifyGitCheckout(
        electronSource,
        runtimeContract.repository,
        runtimeContract.revision,
        'Electron source'
    );
    const ffmpegIdentity = verifyGitCheckout(
        ffmpegSource,
        runtimeContract.ffmpeg.repository,
        runtimeContract.ffmpeg.revision,
        'FFmpeg source'
    );
    if (existsSync(output)) {
        throw new Error('assembly output must not already exist');
    }
    mkdirSync(dirname(output), { recursive: true });
    const candidate = mkdtempSync(join(dirname(output), `.${basename(output)}.tmp-`));
    return {
        candidate,
        candidateIdentity: directoryIdentity(candidate),
        electronIdentity,
        ffmpegIdentity,
        releaseInventory,
        revision,
        sourceIdentity,
    };
}

function createCandidateDirectories(candidate: string): AssemblyDirectories {
    const sourceDir = join(candidate, 'source');
    const webDir = join(candidate, 'web');
    const webContents = join(webDir, 'contents');
    const desktopDir = join(candidate, 'desktop');
    const buildInputsDir = join(desktopDir, 'build-inputs/electron');
    mkdirSync(sourceDir, { recursive: true });
    mkdirSync(webContents, { recursive: true });
    mkdirSync(buildInputsDir, { recursive: true });
    return { buildInputsDir, desktopDir, sourceDir, webContents, webDir };
}

function buildWebArtifacts(
    root: string,
    revision: string,
    directories: AssemblyDirectories,
    buildRunner: ReleaseBuildRunner
): WebArtifacts {
    clearWebBuildOutputs(root);
    buildRunner('web', root);
    assertBuildState(root, revision);
    const webDist = resolve(root, 'dist');
    if (!existsSync(webDist) || !lstatSync(webDist).isDirectory()) {
        throw new Error('web build produced no dist directory');
    }
    const webBuildFiles = fileMap(webDist);
    copyDirectory(webDist, directories.webContents);
    if (!sameValue(fileMap(directories.webContents), webBuildFiles)) {
        throw new Error('copied web contents do not match the exact web build dist');
    }
    const webManifest = join(directories.webContents, 'web-artifact-manifest.json');
    writeJson(webManifest, {
        schemaVersion: SCHEMA_VERSION,
        artifact: 'web',
        sourceRevision: revision,
        buildCommand: 'pnpm build',
        files: fileMap(directories.webContents),
    });
    const webArchive = join(directories.webDir, 'sourdaw-web.zip');
    createDeterministicWebArchive(directories.webContents, webArchive);
    return { webArchive, webManifest };
}

function buildDesktopArtifacts(
    root: string,
    revision: string,
    directories: AssemblyDirectories,
    runtimeContract: ElectronRuntimeContract,
    buildRunner: ReleaseBuildRunner,
    dmgMount: ReleaseProofDmgMount
): DesktopArtifacts {
    clearDesktopBuildOutputs(root);
    buildRunner('desktop', root);
    assertBuildState(root, revision);
    const desktopDist = resolve(root, 'dist');
    if (!existsSync(desktopDist) || !lstatSync(desktopDist).isDirectory()) {
        throw new Error('desktop build produced no renderer dist directory');
    }
    const rendererFiles = rendererFileMap(desktopDist);
    const { artifactName, desktopArtifactOut, dmgName, dmgOut } = snapshotDesktopPair(
        resolve(root, 'release/desktop'),
        directories.desktopDir,
        expectedDesktopArtifactName(root),
        sha256ContainedRegularFile
    );
    const desktop = desktopSnapshot(desktopArtifactOut, root, runtimeContract);
    assertDesktopPairTree(desktop.appTree, desktopDmgTree(dmgOut, dmgMount));
    if (!sameValue(desktop.rendererFiles, rendererFiles)) {
        throw new Error('packaged app.asar renderer does not match the exact desktop build dist');
    }
    const runtimeManifest = join(directories.desktopDir, 'ELECTRON-SOURCES.json');
    cpSync(resolve(root, 'public/legal/ELECTRON-SOURCES.json'), runtimeManifest);
    const contentsManifest = join(directories.desktopDir, 'desktop-contents-manifest.json');
    writeJson(contentsManifest, {
        schemaVersion: SCHEMA_VERSION,
        artifact: 'desktop-contents',
        sourceRevision: revision,
        archiveSha256: desktop.archiveSha256,
        dmgSha256: sha256File(dmgOut),
        appTree: desktop.appTree,
        resourceRoot: DESKTOP_RESOURCE_ROOT,
        executablePath: DESKTOP_EXECUTABLE,
        frameworkExecutablePath: DESKTOP_FRAMEWORK_EXECUTABLE,
        nativeAddonPath: DESKTOP_NATIVE_ADDON,
        scanHelperPath: DESKTOP_SCAN_HELPER,
        asarPath: DESKTOP_ASAR,
        packagedFfmpegPath: DESKTOP_FFMPEG,
        packagedFfmpegSha256: desktop.ffmpegSha256,
        buildReceipt: {
            command: 'pnpm desktop:build',
            sourceRevision: revision,
            rendererOutput: 'dist',
            rendererFiles,
            fuses: requiredFuseClaims(),
            electronRuntime: {
                revision: runtimeContract.revision,
                ffmpegPath: ELECTRON_RUNTIME_FFMPEG,
                ffmpegSha256: desktop.runtimeFfmpegSha256,
            },
        },
        files: desktop.files,
    });
    return { artifactName, contentsManifest, desktopArtifactOut, dmgName, dmgOut, runtimeManifest };
}

function createSourceArtifacts(
    root: string,
    revision: string,
    sourceDir: string,
    sourceIdentity: GitIdentity
): SourceArtifacts {
    const sourceArchive = join(sourceDir, `sourdaw-${revision}.tar.gz`);
    const sourceCommit = join(sourceDir, `sourdaw-${revision}.commit`);
    createGitArchive(root, revision, 'sourdaw', sourceArchive);
    writeFileSync(sourceCommit, sourceIdentity.commitObject);
    const sourceManifest = join(sourceDir, 'source-manifest.json');
    writeJson(sourceManifest, {
        schemaVersion: SCHEMA_VERSION,
        artifact: 'source',
        sourceRevision: revision,
        commitSha1: revision,
        treeSha1: sourceIdentity.tree,
        archiveSha256: sha256File(sourceArchive),
        commitObjectSha256: sha256File(sourceCommit),
    });
    return { sourceArchive, sourceCommit, sourceManifest };
}

function createBuildMaterialArtifacts(
    electronSource: string,
    ffmpegSource: string,
    runtimeContract: ElectronRuntimeContract,
    directories: AssemblyDirectories,
    electronIdentity: GitIdentity,
    ffmpegIdentity: GitIdentity
): BuildMaterialArtifacts {
    const electronArchive = join(directories.desktopDir, `electron-${runtimeContract.revision}.tar.gz`);
    const electronCommit = join(directories.desktopDir, `electron-${runtimeContract.revision}.commit`);
    const ffmpegArchive = join(directories.desktopDir, `ffmpeg-${runtimeContract.ffmpeg.revision}.tar.gz`);
    const ffmpegCommit = join(directories.desktopDir, `ffmpeg-${runtimeContract.ffmpeg.revision}.commit`);
    createGitArchive(electronSource, runtimeContract.revision, 'electron', electronArchive);
    createGitArchive(ffmpegSource, runtimeContract.ffmpeg.revision, 'ffmpeg', ffmpegArchive);
    writeFileSync(electronCommit, electronIdentity.commitObject);
    writeFileSync(ffmpegCommit, ffmpegIdentity.commitObject);
    for (const path of ELECTRON_FFMPEG_BUILD_INPUTS) {
        const destination = join(directories.buildInputsDir, ...path.split('/'));
        mkdirSync(dirname(destination), { recursive: true });
        writeFileSync(destination, gitFile(electronSource, runtimeContract.revision, path));
    }
    const buildManifest = join(directories.desktopDir, 'ffmpeg-build-material.json');
    writeJson(buildManifest, {
        schemaVersion: SCHEMA_VERSION,
        artifact: 'electron-ffmpeg-build',
        platform: 'darwin',
        arch: 'arm64',
        electron: {
            repository: runtimeContract.repository,
            revision: runtimeContract.revision,
            treeSha1: electronIdentity.tree,
            sourceArchiveSha256: sha256File(electronArchive),
            commitObjectSha256: sha256File(electronCommit),
        },
        ffmpeg: {
            repository: runtimeContract.ffmpeg.repository,
            revision: runtimeContract.ffmpeg.revision,
            treeSha1: ffmpegIdentity.tree,
            sourceArchiveSha256: sha256File(ffmpegArchive),
            commitObjectSha256: sha256File(ffmpegCommit),
        },
        buildInputs: fileMap(directories.buildInputsDir),
        commands: {
            configure: ELECTRON_CONFIGURE_COMMAND,
            command: ELECTRON_BUILD_COMMAND,
            target: ELECTRON_BUILD_TARGET,
            output: FFMPEG_OUTPUT,
        },
    });
    return { buildManifest, electronArchive, electronCommit, ffmpegArchive, ffmpegCommit };
}

function writeReleaseProofDocument(
    candidate: string,
    revision: string,
    runtimeContract: ElectronRuntimeContract,
    artifacts: AssemblyArtifacts
): void {
    const { desktop, material, source, web } = artifacts;
    const proof = {
        schemaVersion: SCHEMA_VERSION,
        sourceRevision: revision,
        source: {
            archivePath: `source/sourdaw-${revision}.tar.gz`,
            archiveSha256: sha256File(source.sourceArchive),
            commitPath: `source/sourdaw-${revision}.commit`,
            commitSha256: sha256File(source.sourceCommit),
            manifestPath: 'source/source-manifest.json',
            manifestSha256: sha256File(source.sourceManifest),
        },
        web: {
            archivePath: 'web/sourdaw-web.zip',
            archiveSha256: sha256File(web.webArchive),
            contentsPath: 'web/contents',
            manifestPath: 'web/contents/web-artifact-manifest.json',
            manifestSha256: sha256File(web.webManifest),
        },
        desktop: {
            platform: 'darwin',
            arch: 'arm64',
            artifactPath: `desktop/${desktop.artifactName}`,
            artifactSha256: sha256File(desktop.desktopArtifactOut),
            dmgPath: `desktop/${desktop.dmgName}`,
            dmgSha256: sha256File(desktop.dmgOut),
            contentsManifestPath: 'desktop/desktop-contents-manifest.json',
            contentsManifestSha256: sha256File(desktop.contentsManifest),
            runtimeManifestPath: 'desktop/ELECTRON-SOURCES.json',
            runtimeManifestSha256: sha256File(desktop.runtimeManifest),
            electronSourcePath: `desktop/electron-${runtimeContract.revision}.tar.gz`,
            electronSourceSha256: sha256File(material.electronArchive),
            electronCommitPath: `desktop/electron-${runtimeContract.revision}.commit`,
            electronCommitSha256: sha256File(material.electronCommit),
            ffmpegSourcePath: `desktop/ffmpeg-${runtimeContract.ffmpeg.revision}.tar.gz`,
            ffmpegSourceSha256: sha256File(material.ffmpegArchive),
            ffmpegCommitPath: `desktop/ffmpeg-${runtimeContract.ffmpeg.revision}.commit`,
            ffmpegCommitSha256: sha256File(material.ffmpegCommit),
            ffmpegBuildPath: 'desktop/ffmpeg-build-material.json',
            ffmpegBuildSha256: sha256File(material.buildManifest),
            buildInputsPath: 'desktop/build-inputs/electron',
        },
    };
    writeJson(join(candidate, PROOF_FILE), proof);
}

async function validateStagedCandidate(
    stagingOptions: StagingOptions,
    validator: ReleaseProofValidator,
    publicationFileReader: ReleaseProofFileReader,
    releaseGate: ReleaseGateRunner
): Promise<ValidatedDirectorySnapshot> {
    const defaultStagingErrors = await validateReleaseProof(stagingOptions);
    if (defaultStagingErrors.length > 0) {
        throw new Error(defaultStagingErrors.join('\n'));
    }
    if (validator !== validateReleaseProof) {
        const customStagingErrors = await validator(stagingOptions);
        if (customStagingErrors.length > 0) {
            throw new Error(customStagingErrors.join('\n'));
        }
    }
    assertBuildState(stagingOptions.root, stagingOptions.expectedRevision);
    const releaseGateCandidate = validateDirectorySnapshot(
        stagingOptions.candidate,
        publicationFileReader,
        'release proof candidate snapshot'
    );
    releaseGate(stagingOptions.root, stagingOptions.releaseInventory);
    assertBuildState(stagingOptions.root, stagingOptions.expectedRevision);
    assertDirectorySnapshotUnchanged(
        stagingOptions.candidate,
        releaseGateCandidate,
        publicationFileReader,
        'release proof candidate snapshot'
    );
    return releaseGateCandidate;
}

function reservePublicationCandidate(output: string): string {
    const publicationCandidate = mkdtempSync(join(dirname(output), `.${basename(output)}.publication-`));
    const publicationReservationIdentity = directoryIdentity(publicationCandidate);
    assertOwnedPathCleanup(
        removeOwnedPath(publicationCandidate, publicationReservationIdentity),
        'release proof publication path reservation'
    );
    return publicationCandidate;
}

function cleanupFailedAssembly(
    context: AssemblyContext,
    publicationCandidate: string | undefined,
    publicationCandidateIdentity: DirectoryIdentity | undefined,
    error: unknown
): never {
    const preserved: string[] = [];
    const candidateCleanup = removeOwnedPath(context.candidate, context.candidateIdentity);
    if (candidateCleanup.state === 'preserved') {
        preserved.push(candidateCleanup.path);
    }
    if (publicationCandidate !== undefined) {
        const publicationCleanup = removeOwnedPath(publicationCandidate, publicationCandidateIdentity);
        if (publicationCleanup.state === 'preserved') {
            preserved.push(publicationCleanup.path);
        }
    }
    if (preserved.length > 0) {
        throw new Error(
            `${error instanceof Error ? error.message : String(error)}; cleanup preserved replacements at ${preserved.join(', ')}`,
            { cause: error }
        );
    }
    throw error;
}

function buildAssemblyArtifacts(
    root: string,
    electronSource: string,
    ffmpegSource: string,
    context: AssemblyContext,
    runtimeContract: ElectronRuntimeContract,
    buildRunner: ReleaseBuildRunner,
    dmgMount: ReleaseProofDmgMount
): void {
    const directories = createCandidateDirectories(context.candidate);
    const web = buildWebArtifacts(root, context.revision, directories, buildRunner);
    const desktop = buildDesktopArtifacts(root, context.revision, directories, runtimeContract, buildRunner, dmgMount);
    const source = createSourceArtifacts(root, context.revision, directories.sourceDir, context.sourceIdentity);
    const material = createBuildMaterialArtifacts(
        electronSource,
        ffmpegSource,
        runtimeContract,
        directories,
        context.electronIdentity,
        context.ffmpegIdentity
    );
    writeReleaseProofDocument(context.candidate, context.revision, runtimeContract, {
        desktop,
        material,
        source,
        web,
    });
}

export async function assembleReleaseProof(
    root: string,
    output: string,
    electronSource: string,
    ffmpegSource: string,
    runtimeContract: ElectronRuntimeContract = ELECTRON_RUNTIME_CONTRACT,
    buildRunner: ReleaseBuildRunner = runProjectBuild,
    releaseGate: ReleaseGateRunner = (gateRoot, releaseInventory) =>
        checkReleaseInventory(gateRoot, undefined, releaseInventory),
    inventoryReader: ReleaseInventoryReader = readReleaseInventory,
    validator: ReleaseProofValidator = validateReleaseProof,
    publicationFileReader: ReleaseProofFileReader = releaseProofFileReader,
    publisherPreparer: ReleaseProofPublisherPreparer = prepareAtomicDirectoryPublisher,
    dmgMount: ReleaseProofDmgMount = mountDesktopDmg
): Promise<void> {
    const context = prepareAssemblyContext(
        root,
        output,
        electronSource,
        ffmpegSource,
        runtimeContract,
        inventoryReader
    );
    let publicationCandidate: string | undefined;
    let publicationCandidateIdentity: DirectoryIdentity | undefined;
    let publisher: ReleaseProofPublisher | undefined;
    try {
        buildAssemblyArtifacts(root, electronSource, ffmpegSource, context, runtimeContract, buildRunner, dmgMount);
        const stagingOptions: StagingOptions = {
            dmgMount,
            root,
            candidate: context.candidate,
            expectedRevision: context.revision,
            runtimeContract,
            releaseInventory: context.releaseInventory,
        };
        const releaseGateCandidate = await validateStagedCandidate(
            stagingOptions,
            validator,
            publicationFileReader,
            releaseGate
        );
        publisher = publisherPreparer();
        publicationCandidate = reservePublicationCandidate(output);
        snapshotCandidateTree(
            context.candidate,
            publicationCandidate,
            releaseGateCandidate,
            (identity) => {
                publicationCandidateIdentity = identity;
            },
            publicationFileReader
        );
        assertOwnedPathCleanup(
            removeOwnedPath(context.candidate, context.candidateIdentity),
            'release proof assembly candidate'
        );
        if (publicationCandidateIdentity === undefined) {
            throw new Error('release proof publication snapshot returned no bound directory identity');
        }
        const semanticCandidate = await validatePublicationCandidate(
            {
                root,
                candidate: publicationCandidate,
                dmgMount,
                expectedRevision: context.revision,
                runtimeContract,
                releaseInventory: context.releaseInventory,
            },
            publicationFileReader,
            publicationCandidateIdentity,
            releaseGateCandidate
        );
        publishValidatedDirectory(publisher, semanticCandidate, output, publicationFileReader);
    } catch (error) {
        if (error instanceof DesktopDmgCleanupError) {
            throw error;
        }
        cleanupFailedAssembly(context, publicationCandidate, publicationCandidateIdentity, error);
    } finally {
        publisher?.dispose();
    }
}
