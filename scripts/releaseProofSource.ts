import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { ELECTRON_RUNTIME_CONTRACT, type ElectronRuntimeContract } from './electronRuntimeContract.ts';
import {
    type ArchiveEntry,
    gitObjectHasher,
    readGitTreeObjectsPack,
    TREE_OBJECTS_PACK_MAX_BYTES,
    verifySourceArchiveAgainstTrees,
} from './releaseProofGitTree.ts';
import {
    LGPL_SOURCE_RECIPES,
    type LgplSourceCheckouts,
    type LgplSourcePins,
    lgplArchiveSpecs,
    parseLgplSourcePins,
    SOURCES_JSON_PATH,
} from './releaseProofLgplSource.ts';
import { readGzipTar } from './releaseProofTar.ts';
import { parseJsonWithUniqueKeys } from './strictJson.ts';

import type { ReadEntry } from 'tar';

export type { LgplSourceCheckouts } from './releaseProofLgplSource.ts';

const SOURCE_PROOF_FILE = 'corresponding-source-proof.json';
const SOURCE_PROOF_BUILD_INPUTS_DIR = 'build-inputs/electron';
const RUNTIME_SOURCE_PIN = 'public/legal/ELECTRON-SOURCES.json';

export const ELECTRON_FFMPEG_BUILD_INPUTS = [
    '.github/actions/build-electron/action.yml',
    'DEPS',
    'build/args/all.gn',
    'build/args/release.gn',
    'patches/config.json',
    'patches/ffmpeg/.patches',
    'patches/ffmpeg/link_with_loader_path.patch',
] as const;

const FFMPEG_PATCH_DIR = 'patches/ffmpeg';
const FFMPEG_PATCH_ORDER = `${FFMPEG_PATCH_DIR}/.patches`;
const FFMPEG_PATCH_CONFIG = 'patches/config.json';
const FFMPEG_CHECKOUT_PATH = 'src/third_party/ffmpeg';
const ELECTRON_X64_FFMPEG_BUILD_INPUTS = [
    ...ELECTRON_FFMPEG_BUILD_INPUTS.filter((path) => !path.endsWith('.patch')),
    '.github/workflows/pipeline-segment-electron-build.yml',
    'BUILD.gn',
    'build/pgo_profiles/linux-x64.pgo.txt',
    'build/pgo_profiles/v8-builtins.pgo.txt',
    'build/pgo_profiles/win-x64.pgo.txt',
    'patches/chromium/build_resolve_pgo_profiles_from_electron_state_files.patch',
    'script/apply_all_patches.py',
    'script/lib/git.py',
    'script/lib/patches.py',
    'script/pgo/download-profiles.py',
    'script/sysroots.json',
    'script/zip_manifests/dist_zip.linux.x64.manifest',
    'script/zip_manifests/dist_zip.win.x64.manifest',
] as const;

const ELECTRON_X64_BUILD = {
    configure: 'e init -f --root=. --out=Default release --import release --target-cpu x64',
    build: 'e build --target electron:release_build',
    distribution: 'src/out/Default/dist.zip',
};

const FFMPEG_X64_RECIPES = {
    'win32-x64': {
        host: 'Windows x64',
        shell: 'PowerShell',
        prerequisites: 'Electron Build Tools, Visual Studio and the Windows SDK',
        beforeSync: ['$env:DEPOT_TOOLS_WIN_TOOLCHAIN = "0"'],
        profiles: 'python3 src/electron/script/pgo/download-profiles.py --targets win-x64,v8-builtins',
        ...ELECTRON_X64_BUILD,
        distributionManifest: 'script/zip_manifests/dist_zip.win.x64.manifest',
        library: 'ffmpeg.dll',
    },
    'linux-x64': {
        host: 'Linux x64',
        shell: 'sh',
        prerequisites: 'Electron Build Tools and Linux host build dependencies',
        beforeSync: [],
        sysroot: 'Pinned by script/sysroots.json and installed by the gclient sync hooks',
        profiles: 'python3 src/electron/script/pgo/download-profiles.py --targets linux-x64,v8-builtins',
        ...ELECTRON_X64_BUILD,
        distributionManifest: 'script/zip_manifests/dist_zip.linux.x64.manifest',
        library: 'libffmpeg.so',
        packaging: 'The official Electron distribution target strips libffmpeg.so',
    },
};

type Identity = { dev: bigint; ino: bigint };
type Cleanup = { state: 'absent' | 'removed' } | { state: 'preserved'; path: string };
type ArchiveLimits = { entries: number; pathDepth: number; entryBytes: number; expandedBytes: number };
type TypeLimits = { jsonBytes: number; commitObjectBytes: number; buildInputBytes: number };
type SourceCandidateReader = {
    readArchive: (path: string) => { snapshotPath: string; digest: string } | undefined;
    readFile: (path: string, limit: number, label: string) => Buffer;
    readJson: (path: string, errors: string[]) => Record<string, unknown> | undefined;
    listFiles: (errors: string[]) => string[];
};
type CandidateIO<Reader> = {
    openCandidate: (candidate: string, snapshots: string, reader?: Reader) => SourceCandidateReader;
    directoryIdentity: (path: string) => Identity;
    sameDirectoryIdentity: (left: Identity, right: Identity) => boolean;
    removeOwnedPath: (path: string, identity: Identity) => Cleanup;
    assertOwnedPathCleanup: (result: Cleanup, label: string) => void;
};
type GitIO = {
    gitRevision: (root: string) => string;
    assertClean: (root: string, label: string) => void;
    verifyGitCheckout: (
        checkout: string,
        repository: string,
        revision: string,
        label: string
    ) => { tree: string; commitObject: Buffer };
    createGitArchive: (checkout: string, revision: string, prefix: string, output: string) => void;
    gitFile: (checkout: string, revision: string, path: string) => Buffer;
    commitTree: (commit: Buffer, revision: string, label: string, errors: string[]) => string | undefined;
    validateArchivePaths: (
        entries: readonly ArchiveEntry[],
        label: string,
        errors: string[],
        rejectGitMetadata: boolean
    ) => void;
};
type SourceProofIO<Reader> = CandidateIO<Reader> &
    SourceArchiveIO &
    GitIO & {
        publishCandidate: (output: string, assemble: (candidate: string) => () => Promise<string[]>) => Promise<void>;
        sha256File: (path: string) => string;
        writeJson: (path: string, value: unknown) => void;
    };
type CheckOptions<Reader> = {
    root: string;
    candidate: string;
    expectedRevision: string;
    runtimeContract?: ElectronRuntimeContract;
    fileReader?: Reader;
};
type SourceArchiveCapture = {
    entries: ArchiveEntry[];
    blobs: Map<string, Buffer>;
    files: Map<string, Buffer>;
    retain: (path: string) => boolean;
    remainingBytes: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const GIT_ARCHIVE_TYPES: ReadonlyMap<ReadEntry['type'], ArchiveEntry['type']> = new Map([
    ['File', 'file'],
    ['Directory', 'directory'],
    ['SymbolicLink', 'symlink'],
]);

function gitArchiveEntryType(entry: ReadEntry): ArchiveEntry['type'] {
    const type = GIT_ARCHIVE_TYPES.get(entry.type);
    if (type === undefined) {
        throw new Error(`unsupported TAR entry metadata: ${entry.type}`);
    }
    return type;
}

function sourceEntryPath(entry: ReadEntry): string {
    const path = entry.type === 'Directory' ? entry.path.replace(/\/$/u, '') : entry.path;
    if (/[\0\uFFFD]/u.test(path) || path.split('/').some((segment) => segment === '' || segment === '.')) {
        throw new Error('archive contains a non-canonical Git path');
    }
    return path;
}

function hashSourceSymlink(entry: ReadEntry): Buffer {
    const target = entry.linkpath;
    if (target === undefined || target === '' || /[\0\uFFFD]/u.test(target)) {
        throw new Error('invalid Git archive symbolic link');
    }
    // A symlink target is a Git blob. The verifier never creates or follows the link.
    const bytes = Buffer.from(target);
    return gitObjectHasher('blob', bytes.length).update(bytes).digest();
}

async function captureSourceFile(entry: ReadEntry, path: string, capture: SourceArchiveCapture, limits: TypeLimits) {
    const retained = capture.retain(path);
    if (retained && (entry.size > limits.buildInputBytes || entry.size > capture.remainingBytes)) {
        throw new Error('release archive limit exceeded: retained Git evidence exceeds the byte limit');
    }
    const blob = gitObjectHasher('blob', entry.size);
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of entry.body) {
        bytes += chunk.length;
        if (bytes > entry.size) {
            throw new Error('TAR entry expanded bytes do not match its header');
        }
        blob.update(chunk);
        if (retained) {
            chunks.push(Buffer.from(chunk));
        }
    }
    if (bytes !== entry.size) {
        throw new Error('TAR entry expanded bytes do not match its header');
    }
    capture.blobs.set(path, blob.digest());
    if (retained) {
        capture.remainingBytes -= bytes;
        capture.files.set(path, Buffer.concat(chunks, bytes));
    }
}

async function readSourceArchive(archive: string, capture: SourceArchiveCapture, io: SourceArchiveIO): Promise<void> {
    const { archiveLimits: limits, typeLimits: types } = io;
    let expandedBytes = 0;
    await readGzipTar(archive, Math.min(types.jsonBytes, limits.entryBytes), async (entry) => {
        const type = gitArchiveEntryType(entry);
        const path = sourceEntryPath(entry);
        expandedBytes += entry.size;
        if (
            capture.entries.length >= limits.entries ||
            path.split('/').length > limits.pathDepth ||
            !Number.isSafeInteger(entry.size) ||
            entry.size < 0 ||
            entry.size > limits.entryBytes ||
            expandedBytes > limits.expandedBytes
        ) {
            throw new Error('release archive limit exceeded: corresponding source TAR entry bounds');
        }
        capture.entries.push({ path, type, expandedBytes: entry.size, mode: entry.mode ?? 0 });
        if (type === 'file') {
            await captureSourceFile(entry, path, capture, types);
            return;
        }
        if (entry.size > 0) {
            throw new Error('Git archive non-file entry contains a body');
        }
        if (type === 'symlink') {
            capture.blobs.set(path, hashSourceSymlink(entry));
        }
    });
}

type SourceProofArchive = ReturnType<typeof sourceArchive>;

type SourceProofArchiveClaim = ReturnType<typeof sourceProofArchivePaths> & {
    archiveSha256: string;
    commitSha256: string;
    revision: string;
    treeSha1: string;
};

function sourceArchive(prefix: string, label: string, revision: string, requiredFiles: readonly string[]) {
    return { prefix, label, revision, requiredFiles };
}

function sourdawSourceArchive(revision: string) {
    return sourceArchive('sourdaw', 'Sourdaw source', revision, [
        'package.json',
        RUNTIME_SOURCE_PIN,
        SOURCES_JSON_PATH,
    ]);
}

function sourceProofArchives(revision: string, runtime: ElectronRuntimeContract, pins: LgplSourcePins) {
    return {
        sourdaw: sourdawSourceArchive(revision),
        electron: sourceArchive('electron', 'Electron source', runtime.revision, ELECTRON_X64_FFMPEG_BUILD_INPUTS),
        ffmpeg: sourceArchive('ffmpeg', 'FFmpeg source', runtime.ffmpeg.revision, ['BUILD.gn', 'COPYING.LGPLv2.1']),
        ...lgplArchiveSpecs(pins),
    };
}

function sourceProofArchivePaths({ prefix, revision }: SourceProofArchive) {
    return {
        archivePath: `source/${prefix}-${revision}.tar.gz`,
        commitPath: `source/${prefix}-${revision}.commit`,
        treeObjectsPath: `source/${prefix}-${revision}.trees`,
    };
}

function sourceProofBuildInputs(read: (path: string) => Buffer) {
    const config = parseJsonWithUniqueKeys(read(FFMPEG_PATCH_CONFIG).toString('utf8'), FFMPEG_PATCH_CONFIG);
    const patchDir = `src/electron/${FFMPEG_PATCH_DIR}`;
    if (!Array.isArray(config)) {
        throw new TypeError('pinned Electron patch configuration must be an array');
    }
    const mappings = config.filter(
        (item: unknown) => isRecord(item) && (item.repo === FFMPEG_CHECKOUT_PATH || item.patch_dir === patchDir)
    );
    if (!isDeepStrictEqual(mappings, [{ patch_dir: patchDir, repo: FFMPEG_CHECKOUT_PATH }])) {
        throw new Error('pinned Electron patch configuration does not select the expected FFmpeg repository');
    }
    const order = read(FFMPEG_PATCH_ORDER).toString('utf8');
    const names = order.replace(/\r?\n$/u, '').split(/\r?\n/u);
    if (
        new Set(names).size !== names.length ||
        names.some((name) => !/^[A-Za-z0-9][A-Za-z0-9._-]*\.patch$/u.test(name))
    ) {
        throw new Error('pinned Electron FFmpeg patch series contains an invalid or duplicate patch name');
    }
    const patches = names.map((name) => `${FFMPEG_PATCH_DIR}/${name}`);
    const paths = [...ELECTRON_X64_FFMPEG_BUILD_INPUTS, ...patches].sort();
    const files = new Map(paths.map((path) => [path, read(path)]));
    return { patches, files };
}

function sourceProofManifest(
    runtime: ElectronRuntimeContract,
    sources: Record<keyof ReturnType<typeof sourceProofArchives>, SourceProofArchiveClaim>,
    inputs: ReturnType<typeof sourceProofBuildInputs>,
    sha256Bytes: (bytes: Buffer) => string
) {
    const buildInputs = Array.from(inputs.files, ([path, bytes]) => [path, sha256Bytes(bytes)] as const);
    return {
        schemaVersion: 1,
        artifact: 'electron-ffmpeg-corresponding-source',
        sourceRevision: sources.sourdaw.revision,
        electron: { version: runtime.version, repository: runtime.repository, revision: runtime.revision },
        chromium: runtime.chromium,
        ffmpeg: runtime.ffmpeg,
        sources,
        buildInputs: Object.fromEntries(buildInputs),
        ffmpegPatches: inputs.patches,
        checkout: [
            `gclient config --name src/electron --unmanaged ${runtime.repository}`,
            `git clone --no-checkout ${runtime.repository} src/electron`,
            `git -C src/electron checkout --detach ${runtime.revision}`,
            'gclient sync --with_branch_heads --with_tags',
        ],
        recipes: FFMPEG_X64_RECIPES,
        lgplRecipes: LGPL_SOURCE_RECIPES,
    };
}

type SourceArchiveIO = Pick<GitIO, 'commitTree' | 'validateArchivePaths'> & {
    typeLimits: TypeLimits;
    archiveLimits: ArchiveLimits;
    sha256Bytes: (bytes: Buffer) => string;
};

async function inspectSourceProofArchive(
    io: SourceArchiveIO,
    source: SourceProofArchive,
    read: SourceCandidateReader,
    retain: (path: string) => boolean = () => false
) {
    const paths = sourceProofArchivePaths(source);
    const archive = read.readArchive(paths.archivePath);
    if (archive === undefined) {
        throw new Error(`${source.label} archive is missing or unsafe`);
    }
    const commit = read.readFile(paths.commitPath, io.typeLimits.commitObjectBytes, `${source.label} commit object`);
    const prefix = `${source.prefix}-${source.revision}`;
    const capture: SourceArchiveCapture = {
        entries: [],
        blobs: new Map(),
        files: new Map(),
        retain: (path) => path.startsWith(`${prefix}/`) && retain(path.slice(prefix.length + 1)),
        remainingBytes: io.typeLimits.jsonBytes,
    };
    await readSourceArchive(archive.snapshotPath, capture, io);
    const errors: string[] = [];
    const { entries } = capture;
    io.validateArchivePaths(entries, `${source.label} archive`, errors, true);
    if (entries.some((entry) => entry.path !== prefix && !entry.path.startsWith(`${prefix}/`))) {
        errors.push(`${source.label} archive is not revision-rooted`);
    }
    for (const required of source.requiredFiles) {
        if (!entries.some((entry) => entry.type === 'file' && entry.path === `${prefix}/${required}`)) {
            errors.push(`${source.label} archive is missing ${required}`);
        }
    }
    const treeSha1 = io.commitTree(commit, source.revision, source.label, errors);
    if (treeSha1 === undefined || errors.length > 0) {
        throw new Error(errors.join('\n'));
    }
    const treesMatch = verifySourceArchiveAgainstTrees({
        rootTreeSha1: treeSha1,
        pack: read.readFile(paths.treeObjectsPath, TREE_OBJECTS_PACK_MAX_BYTES, `${source.label} tree objects pack`),
        entries,
        blobs: capture.blobs,
        prefix,
    });
    if (!treesMatch) {
        throw new Error(`${source.label} archive contents do not match the pinned commit tree`);
    }
    return {
        claim: {
            ...paths,
            revision: source.revision,
            treeSha1,
            archiveSha256: archive.digest,
            commitSha256: io.sha256Bytes(commit),
        },
        read: (path: string) => {
            const bytes = capture.files.get(`${prefix}/${path}`);
            if (bytes === undefined) {
                throw new Error(`${source.label} verified tree is missing the regular file ${path}`);
            }
            return bytes;
        },
    };
}

function verifySourceRuntimePin(read: (path: string) => Buffer, contract: ElectronRuntimeContract): void {
    const runtimePin = parseJsonWithUniqueKeys(read(RUNTIME_SOURCE_PIN).toString('utf8'), RUNTIME_SOURCE_PIN);
    const packageJson = parseJsonWithUniqueKeys(read('package.json').toString('utf8'), 'package.json');
    if (
        !isDeepStrictEqual(runtimePin, contract) ||
        !isRecord(packageJson) ||
        !isRecord(packageJson.devDependencies) ||
        packageJson.devDependencies.electron !== contract.specifier
    ) {
        throw new Error('Sourdaw source runtime pin does not match the trusted Electron contract');
    }
}

async function verifySourceCandidate(
    io: SourceArchiveIO,
    read: SourceCandidateReader,
    revision: string,
    runtime: ElectronRuntimeContract,
    proof: Record<string, unknown>,
    errors: string[]
): Promise<void> {
    const sourdawPaths = [RUNTIME_SOURCE_PIN, 'package.json', SOURCES_JSON_PATH];
    const sourdaw = await inspectSourceProofArchive(io, sourdawSourceArchive(revision), read, (path) =>
        sourdawPaths.includes(path)
    );
    verifySourceRuntimePin(sourdaw.read, runtime);
    const lgplPins = parseLgplSourcePins(sourdaw.read(SOURCES_JSON_PATH));
    const specs = sourceProofArchives(revision, runtime, lgplPins);
    const electron = await inspectSourceProofArchive(
        io,
        specs.electron,
        read,
        (path) =>
            ELECTRON_X64_FFMPEG_BUILD_INPUTS.some((input) => input === path) || path.startsWith(`${FFMPEG_PATCH_DIR}/`)
    );
    const ffmpeg = await inspectSourceProofArchive(io, specs.ffmpeg, read);
    const faust = await inspectSourceProofArchive(io, specs.faust, read);
    const faustlibraries = await inspectSourceProofArchive(io, specs.faustlibraries, read);
    const lamejs = await inspectSourceProofArchive(io, specs.lamejs, read);
    const sources = {
        sourdaw: sourdaw.claim,
        electron: electron.claim,
        ffmpeg: ffmpeg.claim,
        faust: faust.claim,
        faustlibraries: faustlibraries.claim,
        lamejs: lamejs.claim,
    };
    const inputs = sourceProofBuildInputs(electron.read);
    const expected = sourceProofManifest(runtime, sources, inputs, io.sha256Bytes);
    if (!isDeepStrictEqual(proof.ffmpegPatches, expected.ffmpegPatches)) {
        errors.push('corresponding source patch series does not match the pinned Electron patch order');
    }
    if (!isDeepStrictEqual(proof.recipes, expected.recipes)) {
        errors.push('corresponding source platform recipes do not match the Windows and Linux release builds');
    }
    if (!isDeepStrictEqual(proof.lgplRecipes, expected.lgplRecipes)) {
        errors.push('corresponding source LGPL recipes do not match the verified recipes');
    }
    if (!isDeepStrictEqual(proof, expected)) {
        errors.push('corresponding source manifest does not match the verified source and build inputs');
    }
    const archiveFiles = Object.values(sources).flatMap((source) => [
        source.archivePath,
        source.commitPath,
        source.treeObjectsPath,
    ]);
    const expectedFiles = [SOURCE_PROOF_FILE, ...archiveFiles];
    for (const [path, bytes] of inputs.files) {
        const relativePath = `${SOURCE_PROOF_BUILD_INPUTS_DIR}/${path}`;
        expectedFiles.push(relativePath);
        const copy = read.readFile(relativePath, io.typeLimits.buildInputBytes, `Electron build input ${path}`);
        if (!copy.equals(bytes)) {
            errors.push(`Electron build input ${path} does not match the pinned commit tree`);
        }
    }
    const files = read.listFiles(errors);
    if (!isDeepStrictEqual(files, expectedFiles.sort())) {
        errors.push('corresponding source candidate file census contains missing or unreferenced files');
    }
}

async function validateCorrespondingSourceProof<Reader>(
    io: CandidateIO<Reader> & SourceArchiveIO & Pick<GitIO, 'gitRevision' | 'assertClean'>,
    options: CheckOptions<Reader>
): Promise<string[]> {
    const { root, candidate, expectedRevision } = options;
    const runtime = options.runtimeContract ?? ELECTRON_RUNTIME_CONTRACT;
    const errors: string[] = [];
    try {
        if (!/^[0-9a-f]{40}$/u.test(expectedRevision) || io.gitRevision(root) !== expectedRevision) {
            throw new Error('corresponding source proof requires the exact Sourdaw checkout revision');
        }
        io.assertClean(root, 'corresponding source proof');
        if (!lstatSync(candidate).isDirectory()) {
            throw new Error('corresponding source candidate must be a directory');
        }
        const identity = io.directoryIdentity(candidate);
        const snapshots = mkdtempSync(join(tmpdir(), 'sourdaw-corresponding-source-snapshot-'));
        const snapshotIdentity = io.directoryIdentity(snapshots);
        try {
            const reader = io.openCandidate(candidate, snapshots, options.fileReader);
            const proof = reader.readJson(SOURCE_PROOF_FILE, errors);
            if (proof === undefined) {
                return errors;
            }
            await verifySourceCandidate(io, reader, expectedRevision, runtime, proof, errors);
            if (!io.sameDirectoryIdentity(io.directoryIdentity(candidate), identity)) {
                errors.push('corresponding source candidate directory changed during validation');
            }
            if (io.gitRevision(root) !== expectedRevision) {
                errors.push('Sourdaw checkout revision changed during corresponding source validation');
            }
            io.assertClean(root, 'corresponding source proof');
        } finally {
            io.assertOwnedPathCleanup(
                io.removeOwnedPath(snapshots, snapshotIdentity),
                'corresponding source proof snapshot'
            );
        }
    } catch (error) {
        if (error instanceof Error) {
            errors.push(error.message || 'corresponding source candidate exceeded a read limit');
        } else {
            errors.push(String(error));
        }
    }
    return errors;
}

type ArchiveWriter = Pick<GitIO, 'verifyGitCheckout' | 'createGitArchive'> & {
    sha256File: (path: string) => string;
    sha256Bytes: (bytes: Buffer) => string;
};

function writeSourceArchive(
    io: ArchiveWriter,
    source: SourceProofArchive,
    candidate: string,
    checkout: string,
    repository: string
): SourceProofArchiveClaim {
    const { tree, commitObject } = io.verifyGitCheckout(checkout, repository, source.revision, source.label);
    const paths = sourceProofArchivePaths(source);
    const archive = join(candidate, paths.archivePath);
    io.createGitArchive(checkout, source.revision, source.prefix, archive);
    writeFileSync(join(candidate, paths.commitPath), commitObject);
    writeFileSync(join(candidate, paths.treeObjectsPath), readGitTreeObjectsPack(checkout, source.revision));
    return {
        ...paths,
        revision: source.revision,
        treeSha1: tree,
        archiveSha256: io.sha256File(archive),
        commitSha256: io.sha256Bytes(commitObject),
    };
}

export function createCorrespondingSourceProof<Reader>(io: SourceProofIO<Reader>) {
    async function assembleCorrespondingSourceProof(
        root: string,
        output: string,
        electronSource: string,
        ffmpegSource: string,
        runtime: ElectronRuntimeContract = ELECTRON_RUNTIME_CONTRACT,
        lgplCheckouts: LgplSourceCheckouts
    ): Promise<void> {
        io.assertClean(root, 'corresponding source proof');
        const revision = io.gitRevision(root);
        if (!/^[0-9a-f]{40}$/u.test(revision)) {
            throw new Error('corresponding source proof requires a SHA-1 Sourdaw revision');
        }
        const lgplPins = parseLgplSourcePins(io.gitFile(root, revision, SOURCES_JSON_PATH));
        const specs = sourceProofArchives(revision, runtime, lgplPins);
        await io.publishCandidate(output, (candidate) => {
            const origin = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8' }).trim();
            mkdirSync(join(candidate, 'source'));
            const sources = {
                sourdaw: writeSourceArchive(io, specs.sourdaw, candidate, root, origin),
                electron: writeSourceArchive(io, specs.electron, candidate, electronSource, runtime.repository),
                ffmpeg: writeSourceArchive(io, specs.ffmpeg, candidate, ffmpegSource, runtime.ffmpeg.repository),
                faust: writeSourceArchive(io, specs.faust, candidate, lgplCheckouts.faust, lgplPins.faust.repository),
                faustlibraries: writeSourceArchive(
                    io,
                    specs.faustlibraries,
                    candidate,
                    lgplCheckouts.faustlibraries,
                    lgplPins.faustlibraries.repository
                ),
                lamejs: writeSourceArchive(
                    io,
                    specs.lamejs,
                    candidate,
                    lgplCheckouts.lamejs,
                    lgplPins.lamejs.repository
                ),
            };
            const inputs = sourceProofBuildInputs((path) => io.gitFile(electronSource, runtime.revision, path));
            for (const [path, bytes] of inputs.files) {
                const file = join(candidate, SOURCE_PROOF_BUILD_INPUTS_DIR, path);
                mkdirSync(dirname(file), { recursive: true });
                writeFileSync(file, bytes);
            }
            io.writeJson(
                join(candidate, SOURCE_PROOF_FILE),
                sourceProofManifest(runtime, sources, inputs, io.sha256Bytes)
            );
            return () =>
                validateCorrespondingSourceProof(io, {
                    root,
                    candidate,
                    expectedRevision: revision,
                    runtimeContract: runtime,
                });
        });
    }
    return {
        assembleCorrespondingSourceProof,
        validateCorrespondingSourceProof: (options: CheckOptions<Reader>) =>
            validateCorrespondingSourceProof(io, options),
    };
}
