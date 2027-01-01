import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
    chmodSync,
    constants,
    cpSync,
    existsSync,
    linkSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readSync,
    readFileSync,
    readdirSync,
    renameSync,
    rmSync,
    symlinkSync,
    truncateSync,
    utimesSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const zipPayloadExpansionProbe = vi.hoisted(() => ({
    archive: undefined as Buffer | undefined,
    attempts: 0,
    matchedBytes: 0,
}));

vi.mock('fflate', async (importOriginal) => {
    const actual = await importOriginal<typeof import('fflate')>();

    class ProbedUnzip extends actual.Unzip {
        private archiveOffset = 0;
        private archiveMatches = true;
        private forwarding = false;

        override push(chunk: Uint8Array, final?: boolean): void {
            if (this.forwarding) {
                super.push(chunk, final);
                return;
            }
            const archive = zipPayloadExpansionProbe.archive;
            if (archive !== undefined && this.archiveMatches && chunk.byteLength > 0) {
                const bytes = Buffer.from(chunk);
                const expected = archive.subarray(this.archiveOffset, this.archiveOffset + bytes.length);
                if (expected.length === bytes.length && bytes.equals(expected)) {
                    this.archiveOffset += bytes.length;
                    zipPayloadExpansionProbe.attempts += 1;
                    zipPayloadExpansionProbe.matchedBytes += bytes.length;
                } else {
                    this.archiveMatches = false;
                }
            }
            this.forwarding = true;
            try {
                super.push(chunk, final);
            } finally {
                this.forwarding = false;
            }
        }
    }

    return { ...actual, Unzip: ProbedUnzip };
});

import { readReleaseInventory, type ReleaseInventory } from '../checkReleaseInventory';
import { ELECTRON_RUNTIME_CONTRACT, type ElectronRuntimeContract } from '../electronRuntimeContract';
import { STAGED_ELECTRON_FFMPEG_PATH } from '../patentFreeElectronFfmpeg';
import {
    ELECTRON_FFMPEG_BUILD_INPUTS,
    RELEASE_PROOF_ARCHIVE_LIMITS,
    RELEASE_PROOF_TYPE_LIMITS,
    assembleCorrespondingSourceProof,
    assembleReleaseProof,
    prepareAtomicDirectoryPublisher,
    runReleaseProofCli,
    webLlmRequiredLegalFiles,
    type ReleaseBuildRunner,
    type ReleaseProofDmgMount,
    type ReleaseProofFileReader,
    type ReleaseProofPublisherPreparer,
    type ReleaseProofValidator,
    validateCorrespondingSourceProof,
    validateReleaseProof,
    validateTrustedSystemInterpreter,
} from '../releaseProof';
import { mountDesktopDmg } from '../releaseProofDesktopPair';
import { validateMachO, validatePackagedFuses } from '../releaseProofMacPayload';
import { parseJsonWithUniqueKeys } from '../strictJson';

const workspaceRoot = join(import.meta.dirname, '..', '..');
const WEBLLM_REQUIRED_LEGAL_FILES = webLlmRequiredLegalFiles(workspaceRoot);
const WEBLLM_REQUIRED_SOURCE_LEGAL_FILES = WEBLLM_REQUIRED_LEGAL_FILES.map((path) => `public/${path}`);
const WEBLLM_PACKAGED_PATH_LIST_DIGEST = '6862bf9fc5a4d088afba2a707ffe179ab2862b50fe7c1e552a6e7ae9d8583ba6';
const fixtureRoots: string[] = [];
const electronRepository = 'https://example.test/electron/electron';
const ffmpegRepository = 'https://example.test/chromium/ffmpeg';
const faustRepository = 'https://example.test/faust/faust';
const faustlibrariesRepository = 'https://example.test/faust/faustlibraries';
const lamejsRepository = 'https://example.test/lamejs/lamejs';

type SourceRepositoryTemplate = {
    ffmpegSource: string;
    ffmpegRevision: string;
    electronSource: string;
    electronRevision: string;
};

let sourceRepositoryTemplate: SourceRepositoryTemplate | undefined;
let sourceRepositoryTemplateRoot: string | undefined;

function sourceRepositoryTemplateSnapshot(): SourceRepositoryTemplate {
    if (sourceRepositoryTemplate !== undefined) {
        return sourceRepositoryTemplate;
    }
    const base = mkdtempSync(join(tmpdir(), 'sourdaw-release-proof-source-template-'));
    sourceRepositoryTemplateRoot = base;
    const ffmpegSource = createRepository(base, 'ffmpeg', ffmpegRepository, {
        'BUILD.gn': 'shared_library("ffmpeg") {}\n',
        'COPYING.LGPLv2.1': 'fixture LGPL source\n',
        'libavcodec/codec.c': 'int codec(void) { return 1; }\n',
    });
    const ffmpegRevision = git(ffmpegSource, ['rev-parse', 'HEAD']);
    const electronFiles = Object.fromEntries(
        ELECTRON_FFMPEG_BUILD_INPUTS.map((path) => [path, `fixture Electron input ${path}\n`])
    );
    electronFiles.DEPS = `'ffmpeg_revision': '${ffmpegRevision}'\n`;
    const electronSource = createRepository(base, 'electron', electronRepository, electronFiles);
    const electronRevision = git(electronSource, ['rev-parse', 'HEAD']);
    sourceRepositoryTemplate = { ffmpegSource, ffmpegRevision, electronSource, electronRevision };
    return sourceRepositoryTemplate;
}

function cloneCachedRepository(source: string, destination: string): void {
    cpSync(source, destination, { recursive: true });
}

type Fixture = {
    base: string;
    root: string;
    candidate: string;
    electronSource: string;
    ffmpegSource: string;
    contract: ElectronRuntimeContract;
    revision: string;
    desktopOptions: DesktopOptions;
};

type DesktopOptions = {
    arch?: 'arm64' | 'x64';
    appName?: string;
    artifactName?: string;
    fuses?: 'valid' | 'invalid' | 'missing';
    fusePaddingBytes?: number;
    invalidLoadCommands?: boolean;
    oversizedLoadCommands?: boolean;
    nativeFileType?: number;
    scanHelper?: 'valid' | 'missing';
    packagedFfmpegArch?: 'arm64' | 'x64';
    packagedFfmpeg?: 'valid' | 'missing' | 'different';
    runtimeFfmpeg?: 'matching' | 'missing' | 'different';
    renderer?: 'matching' | 'mutated' | 'missing' | 'extra';
    asarHeader?: 'valid' | 'oversized';
    symlink?: 'contained' | 'escaping' | 'none';
};

function hash(path: string): string {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function hashValue(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

function listFixtureFiles(root: string): string[] {
    const files: string[] = [];
    const directories = [root];
    while (directories.length > 0) {
        const directory = directories.pop();
        if (directory === undefined) {
            break;
        }
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            const child = join(directory, entry.name);
            if (entry.isDirectory()) {
                directories.push(child);
            } else if (entry.isFile()) {
                files.push(
                    child
                        .slice(root.length + 1)
                        .split('/')
                        .join('/')
                );
            }
        }
    }
    return files.sort();
}

function write(path: string, value: string | Buffer): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value);
}

function writeJson(path: string, value: unknown): void {
    write(path, `${JSON.stringify(value, null, 4)}\n`);
}

function assertObject(value: unknown): asserts value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new Error('expected a JSON object');
    }
}

function git(repository: string, args: readonly string[]): string {
    return execFileSync('git', [...args], { cwd: repository, encoding: 'utf8' }).trim();
}

function commit(repository: string, message: string): string {
    git(repository, ['add', '.']);
    execFileSync(
        'git',
        ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', message],
        { cwd: repository }
    );
    return git(repository, ['rev-parse', 'HEAD']);
}

function createRepository(base: string, name: string, remote: string, files: Record<string, string>): string {
    const repository = join(base, name);
    mkdirSync(repository, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: repository });
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: repository });
    for (const [path, value] of Object.entries(files)) {
        write(join(repository, path), value);
    }
    commit(repository, 'fixture source');
    return repository;
}

function desktopMaterial(contract: ElectronRuntimeContract): unknown {
    return {
        schemaVersion: 1,
        kind: 'desktop-runtime-material',
        artifact: 'darwin-arm64',
        runtimeManifest: 'ELECTRON-SOURCES.json',
        requiredMaterial: {
            electronSource: `electron-${contract.revision}.tar.gz`,
            electronCommit: `electron-${contract.revision}.commit`,
            ffmpegSource: `ffmpeg-${contract.ffmpeg.revision}.tar.gz`,
            ffmpegCommit: `ffmpeg-${contract.ffmpeg.revision}.commit`,
            ffmpegBuild: 'ffmpeg-build-material.json',
            buildInputs: 'build-inputs/electron',
        },
        electron: {
            repository: contract.repository,
            revision: contract.revision,
            buildInputs: ELECTRON_FFMPEG_BUILD_INPUTS,
        },
        ffmpeg: {
            repository: contract.ffmpeg.repository,
            revision: contract.ffmpeg.revision,
            license: contract.ffmpeg.license,
        },
        build: {
            configureCommand:
                'TARGET_ARCH=arm64 e init -f --root=. --out=Default release --import release --target-cpu arm64',
            command: 'TARGET_ARCH=arm64 e build --target electron:release_build',
            target: 'electron:release_build',
            output: 'src/out/Default/Electron Framework.framework/Libraries/libffmpeg.dylib',
        },
    };
}

function arm64MachO(
    arch: 'arm64' | 'x64',
    fileType: number,
    options: {
        fuses?: 'valid' | 'invalid' | 'missing';
        fusePaddingBytes?: number;
        invalidLoadCommands?: boolean;
        oversizedLoadCommands?: boolean;
    } = {}
): Buffer {
    const commandSize = 72;
    const fuseStates = Buffer.from([48, 49, 48, 48, 49, 49, 48, options.fuses === 'invalid' ? 49 : 48, 48]);
    const fuseWire =
        options.fuses === 'missing'
            ? Buffer.alloc(0)
            : Buffer.concat([Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX'), Buffer.from([1, 9]), fuseStates]);
    const fusePadding = Buffer.alloc(options.fusePaddingBytes ?? 0);
    const value = Buffer.alloc(32 + commandSize + fusePadding.length + fuseWire.length);
    value.writeUInt32LE(0xfeedfacf, 0);
    value.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007, 4);
    value.writeUInt32LE(fileType, 12);
    value.writeUInt32LE(1, 16);
    value.writeUInt32LE(
        options.oversizedLoadCommands === true ? RELEASE_PROOF_TYPE_LIMITS.machLoadCommandBytes + 1 : commandSize,
        20
    );
    value.writeUInt32LE(0x19, 32);
    value.writeUInt32LE(options.invalidLoadCommands === true ? commandSize + 8 : commandSize, 36);
    fuseWire.copy(value, 32 + commandSize + fusePadding.length);
    return value;
}

function createDesktopZip(fixture: Fixture, archiveDirectory: string, options: DesktopOptions = {}): string {
    const appName = options.appName ?? 'Sourdaw.app';
    const packageRoot = join(fixture.base, 'desktop-package');
    rmSync(packageRoot, { recursive: true, force: true });
    const appRoot = join(packageRoot, appName);
    mkdirSync(join(appRoot, 'Contents/empty-directory'), { recursive: true });
    write(
        join(appRoot, 'Contents/Info.plist'),
        '<plist><dict><key>CFBundleExecutable</key><string>Sourdaw</string></dict></plist>'
    );
    const executable = join(appRoot, 'Contents/MacOS/Sourdaw');
    const framework = join(appRoot, 'Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework');
    write(executable, arm64MachO(options.arch ?? 'arm64', 2, { invalidLoadCommands: options.invalidLoadCommands }));
    write(
        framework,
        arm64MachO(options.arch ?? 'arm64', 6, {
            fuses: options.fuses ?? 'valid',
            fusePaddingBytes: options.fusePaddingBytes,
            invalidLoadCommands: options.invalidLoadCommands,
            oversizedLoadCommands: options.oversizedLoadCommands,
        })
    );
    chmodSync(executable, 0o755);
    chmodSync(framework, 0o755);
    const resources = join(appRoot, 'Contents/Resources');
    if (!existsSync(join(fixture.root, 'dist'))) {
        writeWebBuild(fixture, 'desktop');
    }
    const asarSource = join(fixture.base, 'desktop-asar-source');
    rmSync(asarSource, { recursive: true, force: true });
    cpSync(join(fixture.root, 'dist'), join(asarSource, 'dist'), { recursive: true });
    if (options.renderer === 'mutated') {
        write(join(asarSource, 'dist/assets/app.js'), 'console.log("foreign renderer");');
    } else if (options.renderer === 'missing') {
        rmSync(join(asarSource, 'dist/assets/app.js'));
    } else if (options.renderer === 'extra') {
        write(join(asarSource, 'dist/assets/extra.js'), 'extra runtime bytes');
    }
    execFileSync(resolve(workspaceRoot, 'node_modules/.bin/asar'), ['pack', asarSource, join(resources, 'app.asar')]);
    if (options.asarHeader === 'oversized') {
        const asar = join(resources, 'app.asar');
        const bytes = readFileSync(asar);
        bytes.writeUInt32LE(RELEASE_PROOF_TYPE_LIMITS.asarHeaderBytes + 1, 4);
        writeFileSync(asar, bytes);
    }
    const nativeAddon = join(resources, 'sourdaw-native.node');
    write(nativeAddon, arm64MachO(options.arch ?? 'arm64', options.nativeFileType ?? 8));
    chmodSync(nativeAddon, 0o755);
    if (options.scanHelper !== 'missing') {
        const scanHelper = join(resources, 'sourdaw-plugin-scan-helper');
        write(scanHelper, arm64MachO(options.arch ?? 'arm64', 2));
        chmodSync(scanHelper, 0o755);
    }
    const packagedFfmpeg = join(
        appRoot,
        'Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib'
    );
    const packagedFfmpegBytes = arm64MachO(options.packagedFfmpegArch ?? options.arch ?? 'arm64', 6);
    if (options.packagedFfmpeg !== 'missing') {
        write(
            packagedFfmpeg,
            options.packagedFfmpeg === 'different'
                ? Buffer.concat([packagedFfmpegBytes, Buffer.from('packaged')])
                : packagedFfmpegBytes
        );
    }
    const runtimeFfmpeg = join(fixture.root, STAGED_ELECTRON_FFMPEG_PATH);
    if (options.runtimeFfmpeg !== 'missing') {
        write(
            runtimeFfmpeg,
            options.runtimeFfmpeg === 'different'
                ? Buffer.concat([packagedFfmpegBytes, Buffer.from('runtime')])
                : packagedFfmpegBytes
        );
    }
    if (options.symlink !== 'none') {
        const current = join(appRoot, 'Contents/Frameworks/Electron Framework.framework/Versions/Current');
        mkdirSync(dirname(current), { recursive: true });
        symlinkSync(options.symlink === 'escaping' ? '../../../../../../outside' : 'A', current);
    }
    for (const path of ['Apache-2.0.txt', 'DEPENDENCY-LICENSES.txt', 'SOURDAW-NOTICE.txt']) {
        write(join(resources, `legal/${path}`), readFileSync(join(fixture.root, 'public/legal', path)));
    }
    write(join(resources, 'legal/electron-LICENSE.txt'), 'fixture Electron license');
    write(join(resources, 'legal/electron-LICENSES.chromium.html'), 'fixture Electron bundled notices');
    for (const path of ['ELECTRON-SOURCES.json', 'RELINKING.md', 'THIRD-PARTY-NOTICES.md']) {
        write(join(resources, `legal/${path}`), readFileSync(join(fixture.root, 'public/legal', path)));
    }
    for (const path of WEBLLM_REQUIRED_LEGAL_FILES) {
        write(join(resources, path), readFileSync(join(fixture.root, 'public', path)));
    }
    mkdirSync(archiveDirectory, { recursive: true });
    const archive = join(archiveDirectory, options.artifactName ?? 'Sourdaw-1.0.0-arm64-mac.zip');
    execFileSync('zip', ['-X', '-y', '-q', '-r', archive, appName], { cwd: packageRoot });
    cpSync(archive, join(archiveDirectory, 'Sourdaw-1.0.0-arm64.dmg'));
    return archive;
}

function createFixture(options: DesktopOptions = {}): Fixture {
    const base = mkdtempSync(join(tmpdir(), 'sourdaw-release-proof-fixture-'));
    fixtureRoots.push(base);

    const template = sourceRepositoryTemplateSnapshot();
    const ffmpegSource = join(base, 'ffmpeg');
    const electronSource = join(base, 'electron');
    cloneCachedRepository(template.ffmpegSource, ffmpegSource);
    cloneCachedRepository(template.electronSource, electronSource);
    const ffmpegRevision = template.ffmpegRevision;
    const electronRevision = template.electronRevision;

    const contract = structuredClone(ELECTRON_RUNTIME_CONTRACT);
    contract.repository = electronRepository;
    contract.revision = electronRevision;
    contract.licenseSha256 = hashValue('fixture Electron license');
    contract.ffmpeg = { ...contract.ffmpeg, repository: ffmpegRepository, revision: ffmpegRevision };
    contract.targets = contract.targets.map((target) =>
        target.platform === 'darwin' && target.arch === 'arm64'
            ? {
                  ...target,
                  noticesSha256: hashValue('fixture Electron bundled notices'),
                  ffmpegSha256: createHash('sha256').update(arm64MachO('arm64', 6)).digest('hex'),
              }
            : target
    );

    const root = join(base, 'repository');
    mkdirSync(root, { recursive: true });
    writeJson(join(root, 'public/legal/ELECTRON-SOURCES.json'), contract);
    write(join(root, 'public/legal/RELINKING.md'), 'fixture relinking instructions');
    write(join(root, 'public/legal/THIRD-PARTY-NOTICES.md'), 'fixture third-party notices');
    write(join(root, 'public/legal/Apache-2.0.txt'), 'fixture Apache license');
    write(join(root, 'public/legal/DEPENDENCY-LICENSES.txt'), 'fixture dependency licenses');
    write(join(root, 'public/legal/SOURDAW-NOTICE.txt'), 'fixture Sourdaw notice');
    for (const [index, path] of WEBLLM_REQUIRED_LEGAL_FILES.entries()) {
        write(join(root, 'public', path), `fixture WebLLM legal file ${String(index)}\n`);
    }
    write(join(root, 'package.json'), '{"version":"1.0.0"}\n');
    write(
        join(root, '.gitignore'),
        'dist/\nelectron/out/\nrelease/desktop/\nnode_modules/\n/crates/sourdaw-native/*.node\n/crates/sourdaw-native/*.dylib\n'
    );
    write(join(root, 'LICENSE'), 'fixture license\n');
    write(join(root, 'NOTICE'), 'fixture notice\n');
    writeJson(join(root, 'release/open-source-inventory.json'), {
        schemaVersion: 1,
        surfaces: [
            {
                id: 'webllm-qwen-artifacts',
                paths: WEBLLM_REQUIRED_SOURCE_LEGAL_FILES,
            },
        ],
    });
    writeJson(join(root, 'release/desktop-runtime-material.json'), desktopMaterial(contract));
    writeJson(join(root, 'release/web-artifact-manifest.json'), {
        schemaVersion: 1,
        kind: 'web-artifact-manifest',
        artifact: 'web',
        hashAlgorithm: 'sha256',
        buildCommand: 'pnpm build',
        outputDirectory: 'dist',
        manifestFile: 'web-artifact-manifest.json',
        sourceRevisionField: 'sourceRevision',
        binding: 'release-proof.json',
        requiredFiles: ['index.html', 'assets/', 'legal/'],
    });
    execFileSync('git', ['init', '--quiet'], { cwd: root });
    execFileSync('git', ['remote', 'add', 'origin', 'https://example.test/sourdaw/sourdaw'], { cwd: root });
    const revision = commit(root, 'fixture release');

    return {
        base,
        root,
        candidate: join(base, 'candidate'),
        electronSource,
        ffmpegSource,
        contract,
        revision,
        desktopOptions: options,
    };
}

function cloneAssembledFixture(source: Fixture): Fixture {
    const base = mkdtempSync(join(tmpdir(), 'sourdaw-release-proof-clone-'));
    const root = join(base, 'repository');
    const candidate = join(base, 'candidate');
    fixtureRoots.push(base);
    cpSync(source.root, root, { recursive: true });
    cpSync(source.candidate, candidate, { recursive: true });
    return {
        ...source,
        base,
        root,
        candidate,
        contract: structuredClone(source.contract),
    };
}

function writeWebBuild(fixture: Fixture, marker = 'current'): void {
    const webDist = join(fixture.root, 'dist');
    write(join(webDist, 'index.html'), `<!doctype html><title>${marker}</title>`);
    write(join(webDist, 'assets/app.js'), `console.log("${marker}");`);
    for (const path of ['legal/DEPENDENCY-LICENSES.txt', ...WEBLLM_REQUIRED_LEGAL_FILES]) {
        write(join(webDist, path), readFileSync(join(fixture.root, 'public', path)));
    }
}

function rewriteDesktopArchive(fixture: Fixture, mutate: (root: string) => void): void {
    const value = proof(fixture);
    const archive = join(fixture.candidate, desktopProof(value).artifactPath as string);
    const extracted = join(fixture.base, 'mutated-desktop-archive');
    rmSync(extracted, { recursive: true, force: true });
    mkdirSync(extracted, { recursive: true });
    execFileSync('unzip', ['-qq', archive, '-d', extracted]);
    mutate(extracted);
    rmSync(archive);
    execFileSync('zip', ['-X', '-y', '-q', '-r', archive, 'Sourdaw.app'], { cwd: extracted });
}

function fixtureBuildRunner(fixture: Fixture): ReleaseBuildRunner {
    return (phase) => {
        if (phase === 'web') {
            writeWebBuild(fixture);
            return;
        }
        createDesktopZip(fixture, join(fixture.root, 'release/desktop'), fixture.desktopOptions);
    };
}

// Cross-platform fixture mount: production still inspects real extracted bytes through the same census.
const fixtureDmgMount: ReleaseProofDmgMount = (archive, inspect) => {
    const volume = mkdtempSync(join(tmpdir(), 'sourdaw-dmg-fixture-'));
    try {
        execFileSync('/usr/bin/unzip', ['-q', archive, '-d', volume]);
        symlinkSync('/Applications', join(volume, 'Applications'));
        return inspect(volume);
    } finally {
        rmSync(volume, { recursive: true, force: true });
    }
};

function assemble(
    fixture: Fixture,
    buildRunner: ReleaseBuildRunner = fixtureBuildRunner(fixture),
    releaseGate: (root: string, releaseInventory?: ReleaseInventory) => void = () => undefined,
    inventoryReader: (root: string) => ReleaseInventory = readReleaseInventory,
    validator?: ReleaseProofValidator,
    snapshotFileReader?: ReleaseProofFileReader,
    publisherPreparer?: ReleaseProofPublisherPreparer
): Promise<void> {
    return assembleReleaseProof(
        fixture.root,
        fixture.candidate,
        fixture.electronSource,
        fixture.ffmpegSource,
        fixture.contract,
        buildRunner,
        releaseGate,
        inventoryReader,
        validator,
        snapshotFileReader,
        publisherPreparer,
        fixtureDmgMount
    );
}

let defaultAssembledFixture: Fixture | undefined;

beforeAll(async () => {
    const assembled = createFixture();
    await assemble(assembled);
    const index = fixtureRoots.lastIndexOf(assembled.base);
    if (index !== -1) {
        fixtureRoots.splice(index, 1);
    }
    defaultAssembledFixture = assembled;
});

function cloneDefaultAssembledFixture(): Fixture {
    if (defaultAssembledFixture === undefined) {
        throw new Error('release proof fixture has not been assembled');
    }
    return cloneAssembledFixture(defaultAssembledFixture);
}

function proof(fixture: Fixture): Record<string, unknown> {
    return JSON.parse(readFileSync(join(fixture.candidate, 'release-proof.json'), 'utf8')) as Record<string, unknown>;
}

function requiredFixturePath(record: Record<string, string>, field: string): string {
    const path = record[field];
    if (path === undefined) {
        throw new Error(`release proof fixture is missing ${field}`);
    }
    return path;
}

function desktopProof(value: Record<string, unknown>): Record<string, unknown> {
    return value.desktop as Record<string, unknown>;
}

function webProof(value: Record<string, unknown>): Record<string, unknown> {
    return value.web as Record<string, unknown>;
}

function refreshProofHash(fixture: Fixture, field: string, path: string): void {
    const value = proof(fixture);
    desktopProof(value)[field] = hash(join(fixture.candidate, path));
    writeJson(join(fixture.candidate, 'release-proof.json'), value);
}

function refreshWebArchiveHash(fixture: Fixture): void {
    const value = proof(fixture);
    const web = webProof(value);
    web.archiveSha256 = hash(join(fixture.candidate, web.archivePath as string));
    writeJson(join(fixture.candidate, 'release-proof.json'), value);
}

function replaceWebArchive(fixture: Fixture, paths: readonly string[]): string {
    const root = join(fixture.base, 'bounded-web-archive');
    rmSync(root, { recursive: true, force: true });
    for (const path of paths) {
        write(join(root, path), 'x');
    }
    const archive = join(fixture.candidate, 'web/sourdaw-web.zip');
    rmSync(archive);
    execFileSync('zip', ['-X', '-q', archive, ...paths], { cwd: root });
    refreshWebArchiveHash(fixture);
    return archive;
}

function patchZipMetadata(
    archive: string,
    patch: (bytes: Buffer, centralOffset: number, entryCount: number) => void
): void {
    const bytes = readFileSync(archive);
    const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (end === -1) {
        throw new Error('fixture ZIP is missing an end of central directory');
    }
    const entryCount = bytes.readUInt16LE(end + 10);
    patch(bytes, bytes.readUInt32LE(end + 16), entryCount);
    writeFileSync(archive, bytes);
}

async function expectZipMetadataRejectionBeforePayloadExpansion(
    fixture: Fixture,
    archive: string,
    expectedError: string
): Promise<void> {
    zipPayloadExpansionProbe.archive = readFileSync(archive);
    zipPayloadExpansionProbe.attempts = 0;
    zipPayloadExpansionProbe.matchedBytes = 0;
    try {
        expect(await validate(fixture)).toContain(expectedError);
        expect(zipPayloadExpansionProbe.attempts).toBe(0);
    } finally {
        zipPayloadExpansionProbe.archive = undefined;
        zipPayloadExpansionProbe.attempts = 0;
        zipPayloadExpansionProbe.matchedBytes = 0;
    }
}

function replaceSourceArchiveWithGitMetadata(fixture: Fixture, marker: string, directory = '.git'): void {
    const value = proof(fixture);
    const source = value.source as Record<string, unknown>;
    const archive = join(fixture.candidate, source.archivePath as string);
    const extracted = join(fixture.base, 'source-with-git-metadata');
    mkdirSync(extracted, { recursive: true });
    execFileSync('tar', ['-xzf', archive, '-C', extracted]);
    const root = join(extracted, `sourdaw-${fixture.revision}`);
    write(join(root, '.gitattributes'), 'trigger filter=escape\n');
    write(join(root, 'trigger'), 'fixture');
    write(join(root, directory, 'config'), `[filter "escape"]\n\tclean = sh -c 'touch "${marker}"'\n`);
    rmSync(archive);
    execFileSync('tar', ['-czf', archive, basename(root)], { cwd: extracted });
    source.archiveSha256 = hash(archive);
    const manifestPath = join(fixture.candidate, source.manifestPath as string);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    manifest.archiveSha256 = source.archiveSha256;
    writeJson(manifestPath, manifest);
    source.manifestSha256 = hash(manifestPath);
    writeJson(join(fixture.candidate, 'release-proof.json'), value);
}

function refreshSourceArchiveHash(fixture: Fixture): string {
    const value = proof(fixture);
    const source = value.source as Record<string, unknown>;
    const archive = join(fixture.candidate, source.archivePath as string);
    source.archiveSha256 = hash(archive);
    const manifestPath = join(fixture.candidate, source.manifestPath as string);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    manifest.archiveSha256 = source.archiveSha256;
    writeJson(manifestPath, manifest);
    source.manifestSha256 = hash(manifestPath);
    writeJson(join(fixture.candidate, 'release-proof.json'), value);
    return archive;
}

function embeddedPythonHelper(name: string): string {
    const source = readFileSync(join(workspaceRoot, 'scripts/release-proof/publication-scripts.ts'), 'utf8');
    const delimiter = String.fromCharCode(96);
    const opening = `const ${name} = String.raw${delimiter}`;
    const start = source.indexOf(opening);
    if (start === -1) {
        throw new Error(`missing embedded helper ${name}`);
    }
    const contentStart = start + opening.length;
    const end = source.indexOf(`\n${delimiter};`, contentStart);
    if (end === -1) {
        throw new Error(`unterminated embedded helper ${name}`);
    }
    return source.slice(contentStart, end);
}

function oversizedTarHeader(size: number): Buffer {
    const header = Buffer.alloc(512);
    header.write('oversized', 0);
    header.write('0000644\0', 100);
    header.write('0000000\0', 108);
    header.write('0000000\0', 116);
    header.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
    header.write('00000000000\0', 136);
    header.fill(0x20, 148, 156);
    header.write('0', 156);
    header.write('ustar\0', 257);
    header.write('00', 263);
    const checksum = header.reduce((total, byte) => total + byte, 0);
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148);
    return gzipSync(header);
}

async function validate(fixture: Fixture, fileReader?: ReleaseProofFileReader): Promise<string> {
    const errors = await validateReleaseProof({
        root: fixture.root,
        candidate: fixture.candidate,
        expectedRevision: fixture.revision,
        runtimeContract: fixture.contract,
        fileReader,
        dmgMount: fixtureDmgMount,
    });
    return errors.join('\n');
}

afterAll(() => {
    if (defaultAssembledFixture !== undefined) {
        rmSync(defaultAssembledFixture.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
        defaultAssembledFixture = undefined;
    }
    if (sourceRepositoryTemplateRoot !== undefined) {
        rmSync(sourceRepositoryTemplateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
        sourceRepositoryTemplateRoot = undefined;
        sourceRepositoryTemplate = undefined;
    }
});

afterEach(() => {
    for (const root of fixtureRoots.splice(0)) {
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
});

const SOURCE_PROOF_MANIFEST = 'corresponding-source-proof.json';
const SOURCE_PROOF_PATCHES = [
    'patches/ffmpeg/link_with_loader_path.patch',
    'patches/ffmpeg/aaa-next.patch',
    'patches/ffmpeg/zzz-final.patch',
] as const;

async function createCorrespondingSourceFixture() {
    const base = mkdtempSync(join(tmpdir(), 'sourdaw-corresponding-source-spec-'));
    fixtureRoots.push(base);
    const ffmpegSource = createRepository(base, 'ffmpeg', ffmpegRepository, {
        'BUILD.gn': 'shared_library("ffmpeg") {}\n',
        'COPYING.LGPLv2.1': 'fixture LGPL source\n',
        'libavcodec/codec.c': 'int codec(void) { return 1; }\n',
    });
    const electronFiles = Object.fromEntries(
        [
            '.github/actions/build-electron/action.yml',
            '.github/workflows/pipeline-segment-electron-build.yml',
            'BUILD.gn',
            'DEPS',
            'build/args/all.gn',
            'build/args/release.gn',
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
            ...SOURCE_PROOF_PATCHES,
        ].map((path) => [path, `fixture Electron input ${path}\n`])
    );
    electronFiles['patches/ffmpeg/.patches'] = `${SOURCE_PROOF_PATCHES.map((path) => basename(path)).join('\n')}\n`;
    electronFiles['patches/config.json'] = JSON.stringify([
        { patch_dir: 'src/electron/patches/chromium', repo: 'src' },
        { patch_dir: 'src/electron/patches/ffmpeg', repo: 'src/third_party/ffmpeg' },
    ]);
    electronFiles['.gitattributes'] = '*.patch text eol=lf\n';
    const electronSource = createRepository(base, 'electron', electronRepository, electronFiles);
    const runtimeContract: ElectronRuntimeContract = {
        ...ELECTRON_RUNTIME_CONTRACT,
        repository: electronRepository,
        revision: git(electronSource, ['rev-parse', 'HEAD']),
        ffmpeg: {
            ...ELECTRON_RUNTIME_CONTRACT.ffmpeg,
            repository: ffmpegRepository,
            revision: git(ffmpegSource, ['rev-parse', 'HEAD']),
        },
    };
    const faustSource = createRepository(base, 'faust', faustRepository, {
        'COPYING.txt': 'fixture Faust LGPL text\n',
        Makefile: 'all:\n',
        'build/Makefile': 'VERSION := 2.90.19\nwasmlib:\n',
        'build/emcc/CMakeLists.txt': 'set(CMAKE_CXX_COMPILER em++)\n',
    });
    const initialFaustCommit = git(faustSource, ['rev-parse', 'HEAD']);
    execFileSync('git', ['update-index', '--add', '--cacheinfo', `160000,${initialFaustCommit},libraries`], {
        cwd: faustSource,
    });
    execFileSync(
        'git',
        ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Add submodule gitlink'],
        { cwd: faustSource }
    );
    const faustlibrariesSource = createRepository(base, 'faustlibraries', faustlibrariesRepository, {
        'README.md': 'fixture Faust libraries\n',
        Makefile: 'all:\n',
        'all.lib': 'import("library.lib");\n',
    });
    const lamejsSource = createRepository(base, 'lamejs', lamejsRepository, {
        LICENSE: 'fixture lamejs LGPL text\n',
        'package.json': JSON.stringify({
            name: '@breezystack/lamejs',
            version: '1.2.7',
            scripts: { build: 'vite build' },
        }),
        'pnpm-lock.yaml': "lockfileVersion: '6.0'\n",
        'vite.config.ts': 'export default {};\n',
        'src/js/index.js': 'export class Mp3Encoder {}\n',
    });
    const faustRevision = git(faustSource, ['rev-parse', 'HEAD']);
    const faustlibrariesRevision = git(faustlibrariesSource, ['rev-parse', 'HEAD']);
    const lamejsRevision = git(lamejsSource, ['rev-parse', 'HEAD']);
    const sourcesJson = JSON.stringify({
        schemaVersion: 1,
        components: [
            {
                id: 'faustwasm',
                sources: [
                    {
                        id: 'faust-core',
                        repository: faustRepository,
                        revision: faustRevision,
                        archive: `https://example.test/faust-${faustRevision}.tar.gz`,
                        relationship: 'embedded-version-match',
                    },
                    {
                        id: 'faust-libraries',
                        repository: faustlibrariesRepository,
                        revision: faustlibrariesRevision,
                        archive: `https://example.test/faustlibraries-${faustlibrariesRevision}.tar.gz`,
                        relationship: 'embedded-library-match',
                    },
                ],
            },
            {
                id: 'lamejs',
                sources: [
                    {
                        id: 'lamejs',
                        repository: lamejsRepository,
                        revision: lamejsRevision,
                        archive: `https://example.test/lamejs-${lamejsRevision}.tar.gz`,
                        relationship: 'npm-gitHead',
                    },
                ],
            },
        ],
    });
    const root = createRepository(base, 'sourdaw', 'https://example.test/sourdaw', {
        'package.json': JSON.stringify({ devDependencies: { electron: runtimeContract.specifier } }),
        'public/legal/ELECTRON-SOURCES.json': JSON.stringify(runtimeContract),
        'public/legal/SOURCES.json': sourcesJson,
        'path/member': 'directory sibling\n',
        'path.txt': 'file sibling\n',
        'script.sh': '#!/bin/sh\nexit 0\n',
    });
    chmodSync(join(root, 'script.sh'), 0o755);
    symlinkSync('path/member', join(root, 'link-to-member'));
    const revision = commit(root, 'Executable and relative link');
    const candidate = join(base, 'candidate');
    await assembleCorrespondingSourceProof(root, candidate, electronSource, ffmpegSource, runtimeContract, {
        faust: faustSource,
        faustlibraries: faustlibrariesSource,
        lamejs: lamejsSource,
    });
    return {
        base,
        root,
        candidate,
        electronSource,
        ffmpegSource,
        faustSource,
        faustlibrariesSource,
        lamejsSource,
        runtimeContract,
        expectedRevision: revision,
    };
}

type SourceProofFixtureManifest = {
    sourceRevision: string;
    chromium: ElectronRuntimeContract['chromium'];
    sources: Record<
        'sourdaw' | 'electron' | 'ffmpeg' | 'faust' | 'faustlibraries' | 'lamejs',
        {
            archivePath: string;
            commitPath: string;
            treeObjectsPath: string;
            archiveSha256: string;
            treeSha1: string;
            revision: string;
        }
    >;
    buildInputs: Record<string, string>;
    ffmpegPatches: string[];
    recipes: Record<'win32-x64' | 'linux-x64', unknown>;
    lgplRecipes: unknown;
};

function sourceProofFixtureManifest(candidate: string): SourceProofFixtureManifest {
    return parseJsonWithUniqueKeys(readFileSync(join(candidate, SOURCE_PROOF_MANIFEST), 'utf8'), SOURCE_PROOF_MANIFEST);
}

describe('Windows and Linux corresponding source proof', { timeout: 30_000 }, () => {
    it('verifies real Git trees and publishes both platform recipes as private source-only evidence', async () => {
        const fixture = await createCorrespondingSourceFixture();
        const claim = sourceProofFixtureManifest(fixture.candidate);
        expect(claim.sourceRevision).toBe(fixture.expectedRevision);
        expect(claim.sources.sourdaw.treeSha1).toBe(git(fixture.root, ['rev-parse', 'HEAD^{tree}']));
        expect(claim.chromium).toEqual(fixture.runtimeContract.chromium);
        expect(claim.ffmpegPatches).toEqual(SOURCE_PROOF_PATCHES);
        expect(claim.recipes).toMatchObject({
            'win32-x64': {
                beforeSync: ['$env:DEPOT_TOOLS_WIN_TOOLCHAIN = "0"'],
                configure: 'e init -f --root=. --out=Default release --import release --target-cpu x64',
                build: 'e build --target electron:release_build',
                profiles: expect.stringContaining('--targets win-x64,v8-builtins'),
                distribution: 'src/out/Default/dist.zip',
                library: 'ffmpeg.dll',
            },
            'linux-x64': {
                build: 'e build --target electron:release_build',
                profiles: expect.stringContaining('--targets linux-x64,v8-builtins'),
                sysroot: expect.stringContaining('script/sysroots.json'),
                distribution: 'src/out/Default/dist.zip',
                library: 'libffmpeg.so',
            },
        });
        expect(await validateCorrespondingSourceProof(fixture)).toEqual([]);
        expect(
            await validateReleaseProof({ ...fixture, releaseInventory: readReleaseInventory(workspaceRoot) })
        ).toContain('release-proof.json: file is missing or unsafe');
    });

    it('keeps partial evidence private on an upstream identity failure and preserves an existing output', async () => {
        const {
            base,
            root,
            electronSource,
            ffmpegSource,
            faustSource,
            faustlibrariesSource,
            lamejsSource,
            runtimeContract,
        } = await createCorrespondingSourceFixture();
        write(join(ffmpegSource, 'libavcodec/codec.c'), 'int codec(void) { return 2; }\n');
        commit(ffmpegSource, 'Advance FFmpeg checkout beyond the pinned revision');
        const output = join(base, 'second-candidate');
        const siblings = readdirSync(base).sort();
        const assemble = () =>
            assembleCorrespondingSourceProof(root, output, electronSource, ffmpegSource, runtimeContract, {
                faust: faustSource,
                faustlibraries: faustlibrariesSource,
                lamejs: lamejsSource,
            });

        await expect(assemble()).rejects.toThrow('FFmpeg source checkout HEAD does not match the pinned revision');
        expect(existsSync(output)).toBe(false);
        expect(readdirSync(base).sort()).toEqual(siblings);

        const sentinel = join(output, 'sentinel.txt');
        write(sentinel, 'existing candidate bytes\n');
        await expect(assemble()).rejects.toThrow('assembly output must not already exist');
        expect(readdirSync(output)).toEqual(['sentinel.txt']);
        expect(readFileSync(sentinel, 'utf8')).toBe('existing candidate bytes\n');
    });

    it('admits the source-only candidate through check-source and refuses it through check', async () => {
        const { candidate, root, runtimeContract, expectedRevision } = await createCorrespondingSourceFixture();
        await expect(
            runReleaseProofCli(['check-source', '--candidate', candidate], root, runtimeContract)
        ).resolves.toBe(`corresponding source proof valid: ${expectedRevision}\n`);
        const stagedBytes = Buffer.from('staged non-proprietary dylib fixture');
        write(join(root, STAGED_ELECTRON_FFMPEG_PATH), stagedBytes);
        const checkContract: ElectronRuntimeContract = {
            ...runtimeContract,
            targets: runtimeContract.targets.map((target) => {
                if (target.platform !== 'darwin' || target.arch !== 'arm64') {
                    return target;
                }
                return { ...target, ffmpegSha256: createHash('sha256').update(stagedBytes).digest('hex') };
            }),
        };
        let networkCalls = 0;
        const offlineFetcher: typeof fetch = () => {
            networkCalls += 1;
            throw new Error('unexpected FFmpeg network fetch during staged cache hit');
        };

        await expect(
            runReleaseProofCli(['check', '--candidate', candidate], root, checkContract, { fetcher: offlineFetcher })
        ).rejects.toThrow('release-proof.json: file is missing or unsafe');
        expect(networkCalls).toBe(0);
    });

    it('rejects an Electron archive from another commit tree even when the candidate refreshes its digests', async () => {
        const fixture = await createCorrespondingSourceFixture();
        const claim = sourceProofFixtureManifest(fixture.candidate);
        const changedPath = SOURCE_PROOF_PATCHES[1];
        const changedBytes = 'foreign patch bytes\n';
        write(join(fixture.electronSource, changedPath), changedBytes);
        const changedRevision = commit(fixture.electronSource, 'Replace a pinned patch');
        const archive = join(fixture.candidate, claim.sources.electron.archivePath);
        execFileSync(
            'git',
            [
                'archive',
                '--format=tar.gz',
                `--prefix=electron-${fixture.runtimeContract.revision}/`,
                `--output=${archive}`,
                changedRevision,
            ],
            { cwd: fixture.electronSource }
        );
        claim.sources.electron.archiveSha256 = hash(archive);
        claim.sources.electron.treeSha1 = git(fixture.electronSource, ['rev-parse', 'HEAD^{tree}']);
        write(join(fixture.candidate, 'build-inputs/electron', changedPath), changedBytes);
        claim.buildInputs[changedPath] = hashValue(changedBytes);
        writeJson(join(fixture.candidate, SOURCE_PROOF_MANIFEST), claim);
        expect(await validateCorrespondingSourceProof(fixture)).toContain(
            'Electron source archive contents do not match the pinned commit tree'
        );
    });

    it.each(['omitted', 'reordered'] as const)(
        'rejects a %s patch even after the adjacent series digest is refreshed',
        async (change) => {
            const fixture = await createCorrespondingSourceFixture();
            const claim = sourceProofFixtureManifest(fixture.candidate);
            if (change === 'omitted') {
                const omitted = SOURCE_PROOF_PATCHES[2];
                claim.ffmpegPatches = claim.ffmpegPatches.slice(0, -1);
                rmSync(join(fixture.candidate, 'build-inputs/electron', omitted));
                delete claim.buildInputs[omitted];
            } else {
                claim.ffmpegPatches.reverse();
            }
            const orderPath = 'patches/ffmpeg/.patches';
            const changedOrder = `${claim.ffmpegPatches.map((path) => basename(path)).join('\n')}\n`;
            write(join(fixture.candidate, 'build-inputs/electron', orderPath), changedOrder);
            claim.buildInputs[orderPath] = hashValue(changedOrder);
            writeJson(join(fixture.candidate, SOURCE_PROOF_MANIFEST), claim);
            expect(await validateCorrespondingSourceProof(fixture)).toContain(
                'corresponding source patch series does not match the pinned Electron patch order'
            );
        }
    );

    it('rejects complete platform recipes under the other platform keys', async () => {
        const fixture = await createCorrespondingSourceFixture();
        const claim = sourceProofFixtureManifest(fixture.candidate);
        const recipes = claim.recipes;
        claim.recipes = { 'win32-x64': recipes['linux-x64'], 'linux-x64': recipes['win32-x64'] };
        writeJson(join(fixture.candidate, SOURCE_PROOF_MANIFEST), claim);
        expect(await validateCorrespondingSourceProof(fixture)).toContain(
            'corresponding source platform recipes do not match the Windows and Linux release builds'
        );
    });

    it('rejects changed adjacent input bytes and an unreferenced file', async () => {
        const fixture = await createCorrespondingSourceFixture();
        const claim = sourceProofFixtureManifest(fixture.candidate);
        const inputPath = 'build/pgo_profiles/win-x64.pgo.txt';
        const changedBytes = 'replacement profile\n';
        write(join(fixture.candidate, 'build-inputs/electron', inputPath), changedBytes);
        claim.buildInputs[inputPath] = hashValue(changedBytes);
        writeJson(join(fixture.candidate, SOURCE_PROOF_MANIFEST), claim);
        write(join(fixture.candidate, 'unreferenced.txt'), 'extra evidence');
        expect(await validateCorrespondingSourceProof(fixture)).toEqual(
            expect.arrayContaining([
                `Electron build input ${inputPath} does not match the pinned commit tree`,
                'corresponding source candidate file census contains missing or unreferenced files',
            ])
        );
    });

    it('archives the pinned Faust, Faust libraries and lamejs source trees in the candidate and manifest', async () => {
        const fixture = await createCorrespondingSourceFixture();
        const claim = sourceProofFixtureManifest(fixture.candidate);
        for (const [key, checkout, prefix] of [
            ['faust', fixture.faustSource, 'faust'],
            ['faustlibraries', fixture.faustlibrariesSource, 'faustlibraries'],
            ['lamejs', fixture.lamejsSource, 'lamejs'],
        ] as const) {
            const revision = git(checkout, ['rev-parse', 'HEAD']);
            const source = claim.sources[key];
            expect(source.revision).toBe(revision);
            expect(source.archivePath).toBe(`source/${prefix}-${revision}.tar.gz`);
            expect(source.commitPath).toBe(`source/${prefix}-${revision}.commit`);
            expect(source.treeObjectsPath).toBe(`source/${prefix}-${revision}.trees`);
            expect(source.treeSha1).toBe(git(checkout, ['rev-parse', 'HEAD^{tree}']));
            expect(existsSync(join(fixture.candidate, source.archivePath))).toBe(true);
            expect(existsSync(join(fixture.candidate, source.commitPath))).toBe(true);
            expect(existsSync(join(fixture.candidate, source.treeObjectsPath))).toBe(true);
        }
        expect(git(fixture.faustSource, ['ls-tree', 'HEAD', 'libraries'])).toMatch(
            /^160000 commit [0-9a-f]{40}\tlibraries$/u
        );
        expect(claim.lgplRecipes).toMatchObject({
            faust: {
                layout: 'Extract or check out the faust source as <work>/faust and the faustlibraries source into its libraries submodule directory <work>/faust/libraries.',
                configureAndBuild: 'mkdir -p <work>/faust/build/lib && make -C <work>/faust/build wasmlib',
            },
            lamejs: { build: 'pnpm build', buildEntry: './src/js/index.js' },
        });
        expect(await validateCorrespondingSourceProof(fixture)).toEqual([]);
    });

    it('rejects a tampered tree-objects pack or a missing tree-objects pack', async () => {
        const fixture = await createCorrespondingSourceFixture();
        const claim = sourceProofFixtureManifest(fixture.candidate);
        const packPath = join(fixture.candidate, claim.sources.faust.treeObjectsPath);
        truncateSync(packPath, 10);
        expect(await validateCorrespondingSourceProof(fixture)).toContain(
            'Faust compiler source archive contents do not match the pinned commit tree'
        );
        rmSync(packPath);
        expect(await validateCorrespondingSourceProof(fixture)).not.toEqual([]);
    });

    it('rejects a tree-objects pack with an appended unreachable non-tree frame', async () => {
        const fixture = await createCorrespondingSourceFixture();
        const claim = sourceProofFixtureManifest(fixture.candidate);
        const packPath = join(fixture.candidate, claim.sources.faust.treeObjectsPath);
        const pack = readFileSync(packPath);
        const badLength = Buffer.alloc(4);
        badLength.writeUInt32BE(3);
        // Append a framing-valid non-tree frame while keeping all real tree frames intact.
        const corrupted = Buffer.concat([pack, badLength, Buffer.from([1, 2, 3])]);
        expect(corrupted.length).toBe(pack.length + 7);
        write(packPath, corrupted);
        expect(await validateCorrespondingSourceProof(fixture)).toContain(
            'Faust compiler source archive contents do not match the pinned commit tree'
        );
    });

    it('rejects a Faust source archive swapped to another commit tree even when manifest digests are refreshed', async () => {
        const fixture = await createCorrespondingSourceFixture();
        const claim = sourceProofFixtureManifest(fixture.candidate);
        write(join(fixture.faustSource, 'compiler/extra.cc'), 'int extra(void) { return 1; }\n');
        const changedRevision = commit(fixture.faustSource, 'Advance Faust compiler tree');
        const archive = join(fixture.candidate, claim.sources.faust.archivePath);
        execFileSync(
            'git',
            [
                'archive',
                '--format=tar.gz',
                `--prefix=faust-${claim.sources.faust.revision}/`,
                `--output=${archive}`,
                changedRevision,
            ],
            { cwd: fixture.faustSource }
        );
        claim.sources.faust.archiveSha256 = hash(archive);
        claim.sources.faust.treeSha1 = git(fixture.faustSource, ['rev-parse', 'HEAD^{tree}']);
        writeJson(join(fixture.candidate, SOURCE_PROOF_MANIFEST), claim);
        expect(await validateCorrespondingSourceProof(fixture)).toContain(
            'Faust compiler source archive contents do not match the pinned commit tree'
        );
    });

    it('rejects a missing lamejs source archive', async () => {
        const fixture = await createCorrespondingSourceFixture();
        const claim = sourceProofFixtureManifest(fixture.candidate);
        rmSync(join(fixture.candidate, claim.sources.lamejs.archivePath));
        expect(await validateCorrespondingSourceProof(fixture)).toContain('lamejs source archive is missing or unsafe');
    });

    it('refuses assembly from an unpinned lamejs checkout', async () => {
        const fixture = await createCorrespondingSourceFixture();
        write(join(fixture.lamejsSource, 'src/js/extra.js'), 'export const extra = 1;\n');
        commit(fixture.lamejsSource, 'Advance lamejs checkout beyond the pinned revision');
        const output = join(fixture.base, 'unpinned-lamejs-candidate');
        await expect(
            assembleCorrespondingSourceProof(
                fixture.root,
                output,
                fixture.electronSource,
                fixture.ffmpegSource,
                fixture.runtimeContract,
                {
                    faust: fixture.faustSource,
                    faustlibraries: fixture.faustlibrariesSource,
                    lamejs: fixture.lamejsSource,
                }
            )
        ).rejects.toThrow('lamejs source checkout HEAD does not match the pinned revision');
        expect(existsSync(output)).toBe(false);
    });

    it('passes the three LGPL checkouts through assemble-source CLI flags', async () => {
        const fixture = await createCorrespondingSourceFixture();
        const output = join(fixture.base, 'cli-source-candidate');
        await expect(
            runReleaseProofCli(
                [
                    'assemble-source',
                    '--output',
                    output,
                    '--electron-source',
                    fixture.electronSource,
                    '--ffmpeg-source',
                    fixture.ffmpegSource,
                    '--faust-source',
                    fixture.faustSource,
                    '--faustlibraries-source',
                    fixture.faustlibrariesSource,
                    '--lamejs-source',
                    fixture.lamejsSource,
                ],
                fixture.root,
                fixture.runtimeContract
            )
        ).resolves.toBe(`corresponding source proof assembled: ${fixture.expectedRevision}\n`);
        await expect(
            runReleaseProofCli(['check-source', '--candidate', output], fixture.root, fixture.runtimeContract)
        ).resolves.toBe(`corresponding source proof valid: ${fixture.expectedRevision}\n`);
    });

    it('refuses assemble-source when an LGPL checkout flag is missing', async () => {
        const fixture = await createCorrespondingSourceFixture();
        const output = join(fixture.base, 'missing-flag-candidate');
        await expect(
            runReleaseProofCli(
                [
                    'assemble-source',
                    '--output',
                    output,
                    '--electron-source',
                    fixture.electronSource,
                    '--ffmpeg-source',
                    fixture.ffmpegSource,
                    '--faust-source',
                    fixture.faustSource,
                    '--faustlibraries-source',
                    fixture.faustlibrariesSource,
                ],
                fixture.root,
                fixture.runtimeContract
            )
        ).rejects.toThrow('--lamejs-source is required');
        expect(existsSync(output)).toBe(false);
    });
});

// Every case assembles a release candidate, and the two repository clones plus
// the zip subprocess in each assembly cost up to 3.6 s on Apple silicon. Hosted
// runners are roughly three times slower, so the file runs isolated in the
// static lane rather than in the unit shards, under one declared budget.
describe('release proof', { timeout: 30_000 }, () => {
    it('passes one inventory object to staging validation, final validation, and the release gate', async () => {
        const fixture = createFixture();
        const inventory = readReleaseInventory(fixture.root);
        let inventoryReads = 0;
        let stagingInventory: ReleaseInventory | undefined;
        let publicationInventory: ReleaseInventory | undefined;
        let gatedInventory: ReleaseInventory | undefined;
        let gateCompleted = false;
        const observedInventory: ReleaseInventory = new Proxy(inventory, {
            get(target, property, receiver) {
                if (gateCompleted && property === 'surfaces') {
                    publicationInventory = observedInventory;
                }
                return Reflect.get(target, property, receiver);
            },
        });

        await assemble(
            fixture,
            fixtureBuildRunner(fixture),
            (_root, releaseInventory) => {
                gatedInventory = releaseInventory;
                gateCompleted = true;
            },
            () => {
                inventoryReads += 1;
                return observedInventory;
            },
            (options) => {
                stagingInventory = options.releaseInventory;
                return validateReleaseProof(options);
            }
        );

        expect(inventoryReads).toBe(1);
        expect(stagingInventory).toBe(observedInventory);
        expect(gatedInventory).toBe(observedInventory);
        expect(publicationInventory).toBe(observedInventory);
    });

    it('fails closed when the release inventory manifest is a symlink', async () => {
        const fixture = createFixture();
        const inventoryPath = join(fixture.root, 'release/open-source-inventory.json');
        const outside = join(fixture.base, 'outside-open-source-inventory.json');
        write(outside, readFileSync(inventoryPath));
        rmSync(inventoryPath);
        symlinkSync(outside, inventoryPath);
        fixture.revision = commit(fixture.root, 'symlink release inventory');

        await expect(assemble(fixture)).rejects.toThrow('release inventory cannot be read safely');
        expect(existsSync(fixture.candidate)).toBe(false);
    });

    it('pins the WebLLM packaged legal path list', () => {
        expect(hashValue(JSON.stringify([...WEBLLM_REQUIRED_LEGAL_FILES].sort()))).toBe(
            WEBLLM_PACKAGED_PATH_LIST_DIGEST
        );
    });

    it('rejects a malformed proof manifest', async () => {
        const fixture = cloneDefaultAssembledFixture();
        write(join(fixture.candidate, 'release-proof.json'), '{');
        expect(await validate(fixture)).toContain('release-proof.json: malformed JSON');
    });

    it('caps whole-buffer JSON and commit-object reads before parsing', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const proofPath = join(fixture.candidate, 'release-proof.json');
        const originalProof = readFileSync(proofPath);
        let commitPath: string | undefined;
        let proofDescriptor: number | undefined;
        let commitDescriptor: number | undefined;
        let proofReads = 0;
        let commitReads = 0;
        const fileReader: ReleaseProofFileReader = {
            open(path, flags) {
                const descriptor = openSync(path, flags);
                if (descriptor === proofDescriptor && path !== proofPath) {
                    proofDescriptor = undefined;
                }
                if (descriptor === commitDescriptor && path !== commitPath) {
                    commitDescriptor = undefined;
                }
                if (path === proofPath) {
                    proofDescriptor = descriptor;
                } else if (path === commitPath) {
                    commitDescriptor = descriptor;
                }
                return descriptor;
            },
            noFollowFlag: () => constants.O_NOFOLLOW,
            read(descriptor, buffer, offset, length, position) {
                if (descriptor === proofDescriptor) {
                    proofReads += 1;
                }
                if (descriptor === commitDescriptor) {
                    commitReads += 1;
                }
                return readSync(descriptor, buffer, offset, length, position);
            },
        };
        truncateSync(proofPath, RELEASE_PROOF_TYPE_LIMITS.jsonBytes + 1);
        expect(await validate(fixture, fileReader)).toContain('JSON document exceeds');
        expect(proofReads).toBe(0);
        writeFileSync(proofPath, originalProof);

        const value = proof(fixture);
        const source = value.source as Record<string, unknown>;
        commitPath = join(fixture.candidate, source.commitPath as string);
        truncateSync(commitPath, RELEASE_PROOF_TYPE_LIMITS.commitObjectBytes + 1);
        source.commitSha256 = hash(commitPath);
        const manifestPath = join(fixture.candidate, source.manifestPath as string);
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
        manifest.commitObjectSha256 = source.commitSha256;
        writeJson(manifestPath, manifest);
        source.manifestSha256 = hash(manifestPath);
        writeJson(proofPath, value);
        expect(await validate(fixture, fileReader)).toContain(
            'source commit object: file exceeds the candidate file-size limit'
        );
        expect(proofReads).toBeGreaterThan(0);
        expect(commitReads).toBe(0);
    });

    it('stops reading a proof that grows beyond its JSON limit', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const proofPath = join(fixture.candidate, 'release-proof.json');
        let proofDescriptor: number | undefined;
        let proofReads = 0;
        const fileReader: ReleaseProofFileReader = {
            open(path, flags) {
                const descriptor = openSync(path, flags);
                if (path === proofPath) {
                    proofDescriptor = descriptor;
                }
                return descriptor;
            },
            noFollowFlag: () => constants.O_NOFOLLOW,
            read(descriptor, buffer, offset, length, position) {
                if (descriptor === proofDescriptor) {
                    proofReads += 1;
                    if (proofReads === 1) {
                        truncateSync(proofPath, RELEASE_PROOF_TYPE_LIMITS.jsonBytes + 1);
                    }
                }
                return readSync(descriptor, buffer, offset, length, position);
            },
        };

        expect(await validate(fixture, fileReader)).toContain('JSON document exceeds');
        expect(proofReads).toBe(1);
    });

    it('charges a no-follow proof read to the cumulative candidate budget', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const proofPath = join(fixture.candidate, 'release-proof.json');
        const manifestPath = join(fixture.candidate, 'source/source-manifest.json');
        let proofDescriptor: number | undefined;
        let manifestDescriptor: number | undefined;
        let proofFlags: number | undefined;
        let proofReads = 0;
        let manifestReads = 0;
        const budget = readFileSync(proofPath).length;
        const fileReader: ReleaseProofFileReader = {
            open(path, flags) {
                const descriptor = openSync(path, flags);
                if (path === proofPath) {
                    proofDescriptor = descriptor;
                    proofFlags = flags;
                } else if (path === manifestPath) {
                    manifestDescriptor = descriptor;
                }
                return descriptor;
            },
            noFollowFlag: () => constants.O_NOFOLLOW,
            read(descriptor, buffer, offset, length, position) {
                if (descriptor === proofDescriptor) {
                    proofReads += 1;
                }
                if (descriptor === manifestDescriptor) {
                    manifestReads += 1;
                }
                return readSync(descriptor, buffer, offset, length, position);
            },
            snapshotByteLimit: budget,
        };

        expect(await validate(fixture, fileReader)).toContain(
            `source manifest: cumulative candidate snapshot byte limit exceeded (${String(budget)} bytes)`
        );
        expect(proofReads).toBeGreaterThan(0);
        expect(manifestReads).toBe(0);
        expect((proofFlags ?? 0) & constants.O_NOFOLLOW).not.toBe(0);
    });

    it('rejects an already-oversize candidate manifest without reading descriptor bytes', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const manifestPath = join(fixture.candidate, 'source/source-manifest.json');
        truncateSync(manifestPath, RELEASE_PROOF_TYPE_LIMITS.jsonBytes + 1);
        let manifestDescriptor: number | undefined;
        let manifestReads = 0;
        const fileReader: ReleaseProofFileReader = {
            open(path, flags) {
                const descriptor = openSync(path, flags);
                if (path === manifestPath) {
                    manifestDescriptor = descriptor;
                } else if (descriptor === manifestDescriptor) {
                    manifestDescriptor = undefined;
                }
                return descriptor;
            },
            noFollowFlag: () => constants.O_NOFOLLOW,
            read(descriptor, buffer, offset, length, position) {
                if (descriptor === manifestDescriptor) {
                    manifestReads += 1;
                }
                return readSync(descriptor, buffer, offset, length, position);
            },
        };

        expect(await validate(fixture, fileReader)).toContain(
            'source manifest: file exceeds the candidate file-size limit'
        );
        expect(manifestReads).toBe(0);
    });

    it('uses default descriptor open and read operations when only no-follow support is supplied', async () => {
        const fixture = cloneDefaultAssembledFixture();

        expect(await validate(fixture, { noFollowFlag: () => constants.O_NOFOLLOW })).toEqual('');
    });

    it('stops snapshotting when a candidate manifest grows beyond its consumer limit', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const manifestPath = join(fixture.candidate, 'source/source-manifest.json');
        let manifestDescriptor: number | undefined;
        let manifestReads = 0;
        const fileReader: ReleaseProofFileReader = {
            open(path, flags) {
                const descriptor = openSync(path, flags);
                if (path === manifestPath) {
                    manifestDescriptor = descriptor;
                } else if (descriptor === manifestDescriptor) {
                    manifestDescriptor = undefined;
                }
                return descriptor;
            },
            noFollowFlag: () => constants.O_NOFOLLOW,
            read(descriptor, buffer, offset, length, position) {
                if (descriptor === manifestDescriptor) {
                    manifestReads += 1;
                    if (manifestReads === 1) {
                        truncateSync(manifestPath, RELEASE_PROOF_TYPE_LIMITS.jsonBytes + 1);
                    }
                }
                return readSync(descriptor, buffer, offset, length, position);
            },
        };

        expect(await validate(fixture, fileReader)).toContain(
            'source manifest: file exceeds the candidate file-size limit'
        );
        expect(manifestReads).toBe(1);
    });

    it('rejects a candidate descriptor that reports EOF while unread growth remains', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const path = join(fixture.candidate, 'web/contents/assets/app.js');
        let targetDescriptor: number | undefined;
        let earlyEofReports = 0;
        const fileReader: ReleaseProofFileReader = {
            open(openPath, flags) {
                const descriptor = openSync(openPath, flags);
                if (openPath === path) {
                    targetDescriptor = descriptor;
                }
                return descriptor;
            },
            noFollowFlag: () => constants.O_NOFOLLOW,
            read(descriptor, buffer, offset, length, position) {
                if (descriptor === targetDescriptor) {
                    if (earlyEofReports === 0) {
                        truncateSync(path, RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes + 1);
                        earlyEofReports += 1;
                        return 0;
                    }
                }
                return readSync(descriptor, buffer, offset, length, position);
            },
        };

        expect(await validate(fixture, fileReader)).toContain(
            'web contents: file exceeds the candidate file-size limit'
        );
        expect(earlyEofReports).toBe(1);
    });

    it('stops before reading a candidate file that exhausts the cumulative snapshot budget', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const manifestPath = join(fixture.candidate, 'source/source-manifest.json');
        const proofPath = join(fixture.candidate, 'release-proof.json');
        const source = proof(fixture).source as Record<string, unknown>;
        const sourceArchivePath = join(fixture.candidate, source.archivePath as string);
        const budget = readFileSync(proofPath).length + readFileSync(manifestPath).length;
        let archiveDescriptor: number | undefined;
        let archiveReads = 0;
        const fileReader: ReleaseProofFileReader = {
            open(path, flags) {
                const descriptor = openSync(path, flags);
                if (path === sourceArchivePath) {
                    archiveDescriptor = descriptor;
                } else if (descriptor === archiveDescriptor) {
                    archiveDescriptor = undefined;
                }
                return descriptor;
            },
            noFollowFlag: () => constants.O_NOFOLLOW,
            read(descriptor, buffer, offset, length, position) {
                if (descriptor === archiveDescriptor) {
                    archiveReads += 1;
                }
                return readSync(descriptor, buffer, offset, length, position);
            },
            snapshotByteLimit: budget,
        };

        expect(await validate(fixture, fileReader)).toContain(
            `source archive: cumulative candidate snapshot byte limit exceeded (${String(budget)} bytes)`
        );
        expect(archiveReads).toBe(0);
    });

    it.each([
        ['web contents', 'web/contents/assets/app.js'],
        ['Electron FFmpeg build inputs', 'desktop/build-inputs/electron/DEPS'],
    ])('stops hashing a growing %s member at the running file limit', async (label, candidatePath) => {
        const fixture = cloneDefaultAssembledFixture();
        const path = join(fixture.candidate, candidatePath);
        let targetDescriptor: number | undefined;
        let targetReads = 0;
        const fileReader: ReleaseProofFileReader = {
            open(openPath, flags) {
                const descriptor = openSync(openPath, flags);
                if (descriptor === targetDescriptor && openPath !== path) {
                    targetDescriptor = undefined;
                }
                if (openPath === path) {
                    targetDescriptor = descriptor;
                }
                return descriptor;
            },
            noFollowFlag: () => constants.O_NOFOLLOW,
            read(descriptor, buffer, offset, length, position) {
                if (descriptor === targetDescriptor) {
                    targetReads += 1;
                    if (targetReads === 1) {
                        truncateSync(path, RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes + 1);
                    }
                }
                return readSync(descriptor, buffer, offset, length, position);
            },
        };

        expect(await validate(fixture, fileReader)).toContain(`${label}: file exceeds the candidate file-size limit`);
        expect(targetReads).toBe(1);
    });

    it('stops before reading a web contents member that exhausts the cumulative validation budget', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const value = proof(fixture);
        const source = value.source as Record<string, string>;
        const web = value.web as Record<string, string>;
        const webManifestPath = requiredFixturePath(web, 'manifestPath');
        const manifest = JSON.parse(readFileSync(join(fixture.candidate, webManifestPath), 'utf8')) as Record<
            string,
            unknown
        >;
        const files = manifest.files as Record<string, string>;
        const memberPaths = Object.keys(files).sort();
        const firstMember = memberPaths[0];
        const exhaustedMember = memberPaths[1];
        if (firstMember === undefined || exhaustedMember === undefined) {
            throw new Error('web fixture needs at least two contents members');
        }
        const referencedPaths = [
            'release-proof.json',
            requiredFixturePath(source, 'manifestPath'),
            requiredFixturePath(source, 'archivePath'),
            requiredFixturePath(source, 'commitPath'),
            webManifestPath,
            requiredFixturePath(web, 'archivePath'),
        ];
        const budget = [...referencedPaths, `web/contents/${firstMember}`].reduce(
            (total, path) => total + readFileSync(join(fixture.candidate, path)).length,
            0
        );
        const exhaustedPath = join(fixture.candidate, 'web/contents', exhaustedMember);
        let exhaustedDescriptor: number | undefined;
        let exhaustedReads = 0;
        const fileReader: ReleaseProofFileReader = {
            open(path, flags) {
                const descriptor = openSync(path, flags);
                if (path === exhaustedPath) {
                    exhaustedDescriptor = descriptor;
                }
                return descriptor;
            },
            noFollowFlag: () => constants.O_NOFOLLOW,
            read(descriptor, buffer, offset, length, position) {
                if (descriptor === exhaustedDescriptor) {
                    exhaustedReads += 1;
                }
                return readSync(descriptor, buffer, offset, length, position);
            },
            snapshotByteLimit: budget,
        };

        expect(await validate(fixture, fileReader)).toContain(
            `web contents: cumulative candidate snapshot byte limit exceeded (${String(budget)} bytes)`
        );
        expect(exhaustedReads).toBe(0);
    });

    it('stops before reading a build-input member that exhausts the cumulative validation budget', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const value = proof(fixture);
        const source = value.source as Record<string, string>;
        const web = value.web as Record<string, string>;
        const desktop = value.desktop as Record<string, string>;
        const webManifestPath = requiredFixturePath(web, 'manifestPath');
        const ffmpegBuildPath = requiredFixturePath(desktop, 'ffmpegBuildPath');
        const buildInputsPath = requiredFixturePath(desktop, 'buildInputsPath');
        const webManifest = JSON.parse(readFileSync(join(fixture.candidate, webManifestPath), 'utf8')) as Record<
            string,
            unknown
        >;
        const webFiles = Object.keys(webManifest.files as Record<string, string>);
        const buildManifest = JSON.parse(readFileSync(join(fixture.candidate, ffmpegBuildPath), 'utf8')) as Record<
            string,
            unknown
        >;
        const buildInputs = Object.keys(buildManifest.buildInputs as Record<string, string>).sort();
        const firstInput = buildInputs[0];
        const exhaustedInput = buildInputs[1];
        if (firstInput === undefined || exhaustedInput === undefined) {
            throw new Error('build fixture needs at least two input members');
        }
        const referencedPaths = [
            'release-proof.json',
            requiredFixturePath(source, 'manifestPath'),
            requiredFixturePath(source, 'archivePath'),
            requiredFixturePath(source, 'commitPath'),
            webManifestPath,
            requiredFixturePath(web, 'archivePath'),
            requiredFixturePath(desktop, 'artifactPath'),
            requiredFixturePath(desktop, 'dmgPath'),
            requiredFixturePath(desktop, 'contentsManifestPath'),
            requiredFixturePath(desktop, 'runtimeManifestPath'),
            requiredFixturePath(desktop, 'electronSourcePath'),
            requiredFixturePath(desktop, 'electronCommitPath'),
            requiredFixturePath(desktop, 'ffmpegSourcePath'),
            requiredFixturePath(desktop, 'ffmpegCommitPath'),
            ffmpegBuildPath,
            ...webFiles.map((path) => `web/contents/${path}`),
            `${buildInputsPath}/${firstInput}`,
        ];
        const budget = referencedPaths.reduce(
            (total, path) => total + readFileSync(join(fixture.candidate, path)).length,
            0
        );
        const exhaustedPath = join(fixture.candidate, buildInputsPath, exhaustedInput);
        let exhaustedDescriptor: number | undefined;
        let exhaustedReads = 0;
        const fileReader: ReleaseProofFileReader = {
            open(path, flags) {
                const descriptor = openSync(path, flags);
                if (path === exhaustedPath) {
                    exhaustedDescriptor = descriptor;
                }
                return descriptor;
            },
            noFollowFlag: () => constants.O_NOFOLLOW,
            read(descriptor, buffer, offset, length, position) {
                if (descriptor === exhaustedDescriptor) {
                    exhaustedReads += 1;
                }
                return readSync(descriptor, buffer, offset, length, position);
            },
            snapshotByteLimit: budget,
        };

        expect(await validate(fixture, fileReader)).toContain(
            `Electron FFmpeg build inputs: cumulative candidate snapshot byte limit exceeded (${String(budget)} bytes)`
        );
        expect(exhaustedReads).toBe(0);
    });

    it('rejects a stale candidate revision', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const value = proof(fixture);
        value.sourceRevision = '0'.repeat(40);
        writeJson(join(fixture.candidate, 'release-proof.json'), value);
        expect(await validate(fixture)).toContain('sourceRevision does not match');
    });

    it.each(['missing', 'wrong-name', 'extra'] as const)(
        'rejects a build producing a %s DMG selection',
        async (selection) => {
            const fixture = createFixture();
            const build = fixtureBuildRunner(fixture);
            const runner: ReleaseBuildRunner = (phase, root) => {
                build(phase, root);
                if (phase !== 'desktop') {
                    return;
                }
                const dmg = join(root, 'release/desktop/Sourdaw-1.0.0-arm64.dmg');
                if (selection === 'missing') {
                    rmSync(dmg);
                } else if (selection === 'wrong-name') {
                    renameSync(dmg, join(root, 'release/desktop/Sourdaw-foreign-arm64.dmg'));
                } else {
                    cpSync(dmg, join(root, 'release/desktop/extra.dmg'));
                }
            };
            await expect(assemble(fixture, runner)).rejects.toThrow('canonical DMG paired with its ZIP');
            expect(existsSync(fixture.candidate)).toBe(false);
        }
    );

    it('rejects random bytes renamed as a desktop ZIP', async () => {
        const fixture = createFixture();
        const runner: ReleaseBuildRunner = (phase) => {
            if (phase === 'web') {
                writeWebBuild(fixture);
                return;
            }
            writeWebBuild(fixture, 'desktop');
            write(join(fixture.root, 'release/desktop/Sourdaw-1.0.0-arm64-mac.zip'), 'not a ZIP');
            write(join(fixture.root, 'release/desktop/Sourdaw-1.0.0-arm64.dmg'), 'paired fixture input');
        };
        await expect(assemble(fixture, runner)).rejects.toThrow(/zip archive is unreadable|desktop archive/u);
    });

    it.each([
        ['declaration', 'wasm/example.d.ts', 'export declare const value: number;'],
        ['sourcemap', 'assets/app.js.map', 'source map'],
    ])('rejects a %s omitted from the packaged renderer', async (_label, path, contents) => {
        const fixture = createFixture();
        const runner: ReleaseBuildRunner = (phase) => {
            if (phase === 'web') {
                writeWebBuild(fixture);
                return;
            }
            writeWebBuild(fixture, 'desktop');
            createDesktopZip(fixture, join(fixture.root, 'release/desktop'));
            write(join(fixture.root, 'dist', path), contents);
        };
        await expect(assemble(fixture, runner)).rejects.toThrow(
            'packaged app.asar renderer does not match the exact desktop build dist'
        );
    });

    it('accepts matching declarations and binds them to the downstream receipt', async () => {
        const fixture = createFixture();
        const runner: ReleaseBuildRunner = (phase) => {
            if (phase === 'web') {
                writeWebBuild(fixture);
                return;
            }
            writeWebBuild(fixture, 'desktop');
            write(join(fixture.root, 'dist/wasm/example.d.ts'), 'export declare const value: number;');
            createDesktopZip(fixture, join(fixture.root, 'release/desktop'));
        };
        await assemble(fixture, runner);
        expect(await validate(fixture)).toBe('');
        const manifestPath = join(fixture.candidate, 'desktop/desktop-contents-manifest.json');
        const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
        assertObject(manifest);
        const receipt = manifest.buildReceipt;
        assertObject(receipt);
        const rendererFiles = receipt.rendererFiles;
        assertObject(rendererFiles);
        delete rendererFiles['wasm/example.d.ts'];
        writeJson(manifestPath, manifest);
        refreshProofHash(fixture, 'contentsManifestSha256', 'desktop/desktop-contents-manifest.json');
        expect(await validate(fixture)).toContain(
            'desktop build receipt does not match the packaged renderer and Electron runtime'
        );
    });

    it('rejects a desktop census not derived from the packaged archive', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const manifestPath = join(fixture.candidate, 'desktop/desktop-contents-manifest.json');
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
        const files = manifest.files as Record<string, string>;
        files['legal/RELINKING.md'] = '0'.repeat(64);
        writeJson(manifestPath, manifest);
        refreshProofHash(fixture, 'contentsManifestSha256', 'desktop/desktop-contents-manifest.json');
        expect(await validate(fixture)).toContain('desktop archive resource census or digest does not match');
    });

    it('rejects fabricated renderer and packaged libffmpeg receipt hashes', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const manifestPath = join(fixture.candidate, 'desktop/desktop-contents-manifest.json');
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
        const receipt = manifest.buildReceipt as Record<string, unknown>;
        (receipt.rendererFiles as Record<string, string>)['assets/app.js'] = '0'.repeat(64);
        manifest.packagedFfmpegSha256 = '0'.repeat(64);
        writeJson(manifestPath, manifest);
        refreshProofHash(fixture, 'contentsManifestSha256', 'desktop/desktop-contents-manifest.json');
        expect(await validate(fixture)).toMatch(
            /desktop build receipt does not match|desktop contents manifest is not bound/u
        );
    });

    it('rejects candidate files reached through a containing-directory symlink escape', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const outside = join(fixture.base, 'outside-web-contents');
        cpSync(join(fixture.candidate, 'web/contents'), outside, { recursive: true });
        rmSync(join(fixture.candidate, 'web/contents'), { recursive: true });
        symlinkSync(outside, join(fixture.candidate, 'web/contents'));
        expect(await validate(fixture)).toMatch(/path escapes its containing directory|symbolic links are forbidden/u);
    });

    it('rejects candidate-side file symlinks even when their target bytes match', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const material = join(fixture.candidate, 'desktop/ELECTRON-SOURCES.json');
        const outside = join(fixture.base, 'outside-electron-sources.json');
        cpSync(material, outside);
        rmSync(material);
        symlinkSync(outside, material);
        expect(await validate(fixture)).toMatch(/symbolic links are forbidden|file is missing/u);
    });

    it('rejects a candidate file that has another hard link', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const proofPath = join(fixture.candidate, 'release-proof.json');
        linkSync(proofPath, join(fixture.base, 'release-proof.alias.json'));

        expect(await validate(fixture)).toContain(
            'release-proof.json: malformed JSON (JSON document cannot be read safely'
        );
    });

    it('rejects a candidate file hard-linked while its descriptor opens', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const proofPath = join(fixture.candidate, 'release-proof.json');
        const aliasPath = join(fixture.base, 'release-proof.raced.json');
        const fileReader: ReleaseProofFileReader = {
            open(path, flags) {
                const descriptor = openSync(path, flags);
                if (path === proofPath) {
                    linkSync(path, aliasPath);
                }
                return descriptor;
            },
            noFollowFlag: () => constants.O_NOFOLLOW,
        };

        expect(await validate(fixture, fileReader)).toContain(
            'release-proof.json: malformed JSON (JSON document cannot be read safely'
        );
    });

    it('rejects a candidate file hard-linked during its descriptor read', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const manifestPath = join(fixture.candidate, 'web/contents/web-artifact-manifest.json');
        const aliasPath = join(fixture.base, 'web-manifest-read.alias.json');
        const descriptorPaths = new Map<number, string>();
        let linked = false;
        const fileReader: ReleaseProofFileReader = {
            open(path, flags) {
                const descriptor = openSync(path, flags);
                descriptorPaths.set(descriptor, path);
                return descriptor;
            },
            noFollowFlag: () => constants.O_NOFOLLOW,
            read(descriptor, buffer, offset, length, position) {
                if (descriptorPaths.get(descriptor) === manifestPath && !linked) {
                    linkSync(manifestPath, aliasPath);
                    linked = true;
                }
                return readSync(descriptor, buffer, offset, length, position);
            },
        };

        expect(await validate(fixture, fileReader)).toContain('web manifest: file is missing or unsafe');
        expect(linked).toBe(true);
    });

    it.each([
        ['web manifest', 'web/contents/web-artifact-manifest.json'],
        ['web archive', 'web/sourdaw-web.zip'],
    ])('rejects a %s path swapped to a symlink before its descriptor opens', async (_label, candidatePath) => {
        const fixture = cloneDefaultAssembledFixture();
        const path = join(fixture.candidate, candidatePath);
        const outside = join(fixture.base, `${candidatePath.replaceAll('/', '-')}.outside`);
        writeFileSync(outside, 'untrusted replacement');
        const attemptedFlags: number[] = [];
        let successfulReplacementOpens = 0;
        const fileReader: ReleaseProofFileReader = {
            open(openPath, flags) {
                if (openPath === path) {
                    rmSync(path);
                    symlinkSync(outside, path);
                    attemptedFlags.push(flags);
                }
                const descriptor = openSync(openPath, flags);
                if (openPath === path) {
                    successfulReplacementOpens += 1;
                }
                return descriptor;
            },
            noFollowFlag: () => constants.O_NOFOLLOW,
        };

        const errors = await validate(fixture, fileReader);

        expect(errors).toContain(
            `${candidatePath.startsWith('web/contents') ? 'web manifest' : 'web archive'}: file is missing or unsafe`
        );
        expect(attemptedFlags).toHaveLength(1);
        expect(attemptedFlags[0]! & constants.O_NOFOLLOW).not.toBe(0);
        expect(successfulReplacementOpens).toBe(0);
    });

    it.each([
        ['web manifest', 'web/contents/web-artifact-manifest.json'],
        ['FFmpeg build material', 'desktop/ffmpeg-build-material.json'],
    ])('rejects captured %s bytes when its candidate path is swapped during read', async (label, candidatePath) => {
        const fixture = cloneDefaultAssembledFixture();
        const path = join(fixture.candidate, candidatePath);
        let targetDescriptor: number | undefined;
        let swapped = false;
        const fileReader: ReleaseProofFileReader = {
            open(openPath, flags) {
                const descriptor = openSync(openPath, flags);
                if (openPath === path) {
                    targetDescriptor = descriptor;
                }
                return descriptor;
            },
            noFollowFlag: () => constants.O_NOFOLLOW,
            read(descriptor, buffer, offset, length, position) {
                if (descriptor === targetDescriptor && !swapped) {
                    swapped = true;
                    rmSync(path);
                    write(path, '{');
                }
                return readSync(descriptor, buffer, offset, length, position);
            },
        };

        expect(await validate(fixture, fileReader)).toContain(`${label}: file is missing or unsafe`);
        expect(swapped).toBe(true);
    });

    it('rejects a same-inode same-size candidate rewrite after snapshot capture', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const path = join(fixture.candidate, 'web/contents/assets/app.js');
        const original = readFileSync(path);
        const replacement = Buffer.from(original.toString('utf8').replace('current', 'raced!!'), 'utf8');
        const before = lstatSync(path, { bigint: true });
        let targetDescriptor: number | undefined;
        let rewritten = false;
        const fileReader: ReleaseProofFileReader = {
            open(openPath, flags) {
                const descriptor = openSync(openPath, flags);
                if (openPath === path) {
                    targetDescriptor = descriptor;
                }
                return descriptor;
            },
            noFollowFlag: () => constants.O_NOFOLLOW,
            read(descriptor, buffer, offset, length, position) {
                const bytesRead = readSync(descriptor, buffer, offset, length, position);
                if (descriptor === targetDescriptor && bytesRead > 0 && !rewritten) {
                    writeFileSync(path, replacement);
                    rewritten = true;
                }
                return bytesRead;
            },
        };

        expect(replacement.length).toBe(original.length);
        expect(await validate(fixture, fileReader)).toContain('web contents: missing or unsafe assets/app.js');
        expect(rewritten).toBe(true);
        const after = lstatSync(path, { bigint: true });
        expect(after.dev).toBe(before.dev);
        expect(after.ino).toBe(before.ino);
        expect(after.size).toBe(before.size);
    });

    it.each([
        ['web manifest', 'web/contents/web-artifact-manifest.json'],
        ['FFmpeg build material', 'desktop/ffmpeg-build-material.json'],
    ])('rejects a staged %s swapped during staging validation', async (label, candidatePath) => {
        const fixture = createFixture();
        let targetDescriptor: number | undefined;
        let swapped = false;
        const validator: ReleaseProofValidator = async (options) => {
            const path = join(options.candidate, candidatePath);
            const fileReader: ReleaseProofFileReader = {
                open(openPath, flags) {
                    const descriptor = openSync(openPath, flags);
                    if (openPath === path) {
                        targetDescriptor = descriptor;
                    }
                    return descriptor;
                },
                noFollowFlag: () => constants.O_NOFOLLOW,
                read(descriptor, buffer, offset, length, position) {
                    if (descriptor === targetDescriptor && !swapped) {
                        swapped = true;
                        rmSync(path);
                        write(path, '{');
                    }
                    return readSync(descriptor, buffer, offset, length, position);
                },
            };
            const errors = await validateReleaseProof({ ...options, fileReader });
            expect(errors.join('\n')).toContain(`${label}: file is missing or unsafe`);
            return errors;
        };

        await expect(
            assemble(fixture, fixtureBuildRunner(fixture), () => undefined, readReleaseInventory, validator)
        ).rejects.toThrow('file is missing or unsafe');
        expect(swapped).toBe(true);
        expect(existsSync(fixture.candidate)).toBe(false);
    });

    it.each([
        ['web contents', 'web/contents/assets/app.js'],
        ['FFmpeg build input', 'desktop/build-inputs/electron/DEPS'],
    ])(
        'rejects a staged %s directory member changed before the publication snapshot',
        async (_label, candidatePath) => {
            const fixture = createFixture();
            const validator: ReleaseProofValidator = async (options) => {
                const errors = await validateReleaseProof(options);
                expect(errors).toEqual([]);
                write(join(options.candidate, candidatePath), 'post-validation replacement');
                return errors;
            };

            await expect(
                assemble(fixture, fixtureBuildRunner(fixture), () => undefined, readReleaseInventory, validator)
            ).rejects.toThrow('digest mismatch');
            expect(existsSync(fixture.candidate)).toBe(false);
        }
    );

    it('never opens, reads, or publishes a replacement swapped during snapshot capture', async () => {
        const fixture = createFixture();
        const candidateSuffix = 'web/contents/web-artifact-manifest.json';
        let capturedDescriptor: number | undefined;
        let capturedOpens = 0;
        let replacementOpens = 0;
        let capturedReads = 0;
        let swappedPath: string | undefined;
        let capturedFlags: number | undefined;
        const snapshotFileReader: ReleaseProofFileReader = {
            open(path, flags) {
                if (path.endsWith(candidateSuffix) && swappedPath === undefined) {
                    capturedFlags = flags;
                    const descriptor = openSync(path, flags);
                    capturedDescriptor = descriptor;
                    capturedOpens += 1;
                    swappedPath = path;
                    rmSync(path);
                    write(path, '{');
                    return descriptor;
                }
                if (path === swappedPath) {
                    replacementOpens += 1;
                }
                return openSync(path, flags);
            },
            noFollowFlag: () => constants.O_NOFOLLOW,
            read(descriptor, buffer, offset, length, position) {
                if (descriptor === capturedDescriptor) {
                    capturedReads += 1;
                }
                return readSync(descriptor, buffer, offset, length, position);
            },
        };

        await expect(
            assemble(
                fixture,
                fixtureBuildRunner(fixture),
                () => undefined,
                readReleaseInventory,
                undefined,
                snapshotFileReader
            )
        ).rejects.toThrow(
            'release proof candidate snapshot: missing or unsafe web/contents/web-artifact-manifest.json'
        );

        expect(capturedOpens).toBe(1);
        expect(capturedReads).toBe(1);
        expect(replacementOpens).toBe(0);
        expect(capturedFlags).toBeDefined();
        expect((capturedFlags ?? 0) & constants.O_NOFOLLOW).not.toBe(0);
        expect(existsSync(fixture.candidate)).toBe(false);
    });

    it('rejects a web ZIP whose same-named entry bytes differ from web contents', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const archive = join(fixture.candidate, 'web/sourdaw-web.zip');
        const extracted = join(fixture.base, 'mutated-web-archive');
        const paths = execFileSync('unzip', ['-Z1', archive], { encoding: 'utf8' }).trim().split('\n').sort();
        mkdirSync(extracted, { recursive: true });
        execFileSync('unzip', ['-qq', archive, '-d', extracted]);
        write(join(extracted, 'assets/app.js'), 'console.log("mutated archive only");');
        rmSync(archive);
        execFileSync('zip', ['-X', '-q', archive, '-@'], {
            cwd: extracted,
            input: `${paths.join('\n')}\n`,
        });
        const value = proof(fixture);
        webProof(value).archiveSha256 = hash(archive);
        writeJson(join(fixture.candidate, 'release-proof.json'), value);
        expect(await validate(fixture)).toContain('web archive bytes do not match web contents for assets/app.js');
    });

    it('rejects candidates that omit the Qwen legal notice from both packaged surfaces', async () => {
        const fixture = cloneDefaultAssembledFixture();
        rmSync(join(fixture.candidate, 'web/contents/legal/Qwen-NOTICE.txt'));
        rewriteDesktopArchive(fixture, (root) => {
            rmSync(join(root, 'Sourdaw.app/Contents/Resources/legal/Qwen-NOTICE.txt'));
        });

        expect(await validate(fixture)).toMatch(
            /web WebLLM legal file legal\/Qwen-NOTICE\.txt is missing or drifted[\s\S]*desktop WebLLM legal file legal\/Qwen-NOTICE\.txt is missing or drifted/u
        );
    });

    it('rejects candidates that omit a nested tvm-ffi legal file from both packaged surfaces', async () => {
        const fixture = cloneDefaultAssembledFixture();
        rmSync(join(fixture.candidate, 'web/contents/legal/Apache-TVM/3rdparty/tvm-ffi/licenses/LICENSE.dlpack.txt'));
        rewriteDesktopArchive(fixture, (root) => {
            rmSync(
                join(
                    root,
                    'Sourdaw.app/Contents/Resources/legal/Apache-TVM/3rdparty/tvm-ffi/licenses/LICENSE.dlpack.txt'
                )
            );
        });

        expect(await validate(fixture)).toMatch(
            /web WebLLM legal file legal\/Apache-TVM\/3rdparty\/tvm-ffi\/licenses\/LICENSE\.dlpack\.txt is missing or drifted[\s\S]*desktop WebLLM legal file legal\/Apache-TVM\/3rdparty\/tvm-ffi\/licenses\/LICENSE\.dlpack\.txt is missing or drifted/u
        );
    });

    it('rejects an inventory-derived WebLLM legal file whose web contents bytes drift', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const legalFile = WEBLLM_REQUIRED_LEGAL_FILES[0]!;
        write(join(fixture.candidate, 'web/contents', legalFile), 'drifted web legal bytes');

        const errors = await validate(fixture);
        expect(errors).toContain(`web WebLLM legal file ${legalFile} is missing or drifted`);
        expect(errors).not.toContain(`desktop WebLLM legal file ${legalFile} is missing or drifted`);
    });

    it('rejects an inventory-derived WebLLM legal file whose desktop archive bytes drift', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const legalFile = WEBLLM_REQUIRED_LEGAL_FILES[0]!;
        rewriteDesktopArchive(fixture, (root) => {
            write(join(root, 'Sourdaw.app/Contents/Resources', legalFile), 'drifted desktop legal bytes');
        });

        const errors = await validate(fixture);
        expect(errors).toContain(`desktop WebLLM legal file ${legalFile} is missing or drifted`);
        expect(errors).not.toContain(`web WebLLM legal file ${legalFile} is missing or drifted`);
    });

    it('rejects FFmpeg source checked out at the wrong commit', async () => {
        const fixture = createFixture();
        write(join(fixture.ffmpegSource, 'wrong.c'), 'int wrong(void) { return 1; }\n');
        commit(fixture.ffmpegSource, 'wrong revision');
        await expect(assemble(fixture)).rejects.toThrow(
            'FFmpeg source checkout HEAD does not match the pinned revision'
        );
    });

    it('rejects fabricated FFmpeg build material', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const path = join(fixture.candidate, 'desktop/ffmpeg-build-material.json');
        const material = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
        (material.commands as Record<string, unknown>).target = 'caller:invented';
        writeJson(path, material);
        refreshProofHash(fixture, 'ffmpegBuildSha256', 'desktop/ffmpeg-build-material.json');
        expect(await validate(fixture)).toContain('was not generated from the pinned Electron and FFmpeg sources');
    });

    it.each([
        ['missing', (path: string) => rmSync(path)],
        ['mutated', (path: string) => write(path, 'caller-authored bytes')],
    ])('rejects %s exact Electron build inputs', async (_label, mutate) => {
        const fixture = cloneDefaultAssembledFixture();
        const input = join(fixture.candidate, 'desktop/build-inputs/electron/build/args/release.gn');
        mutate(input);
        expect(await validate(fixture)).toMatch(/Electron FFmpeg build inputs|does not match the source archive/u);
    });

    it('rejects missing corresponding FFmpeg source', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const value = proof(fixture);
        const path = desktopProof(value).ffmpegSourcePath as string;
        rmSync(join(fixture.candidate, path));
        expect(await validate(fixture)).toContain('FFmpeg source archive: file is missing');
    });

    it.each([
        ['wrong architecture', { arch: 'x64' as const }, /not a valid thin arm64 Mach-O/u],
        ['wrong application layout', { appName: 'Other.app' }, /exactly one top-level Sourdaw.app/u],
    ])('rejects a desktop ZIP with %s', async (_label, options, message) => {
        const fixture = createFixture(options);
        await expect(assemble(fixture)).rejects.toThrow(message);
    });

    it.each([
        ['malformed load commands', { invalidLoadCommands: true }, /load-command/u],
        ['wrong native addon file type', { nativeFileType: 6 }, /desktop native addon.*file type/u],
        ['wrong REQUIRED_FUSES', { fuses: 'invalid' as const }, /REQUIRED_FUSES mismatch/u],
    ])('rejects a package with %s', async (_label, options, message) => {
        const fixture = createFixture(options);
        await expect(assemble(fixture)).rejects.toThrow(message);
    });

    it('caps Mach-O load-command and ASAR metadata reads before allocation', async () => {
        const fixture = createFixture({ oversizedLoadCommands: true, asarHeader: 'oversized' });
        await expect(assemble(fixture)).rejects.toThrow(
            /load-command table exceeds the read limit[\s\S]*ASAR metadata header exceeds the read limit/u
        );
    });

    it.each([
        ['missing packaged libffmpeg', { packagedFfmpeg: 'missing' as const }, /packaged libffmpeg.*missing/u],
        ['non-arm64 packaged libffmpeg', { packagedFfmpegArch: 'x64' as const }, /packaged libffmpeg.*CPU type/u],
        [
            'different packaged and installed libffmpeg bytes',
            { packagedFfmpeg: 'different' as const },
            /does not match the installed Electron runtime/u,
        ],
        ['missing installed libffmpeg', { runtimeFfmpeg: 'missing' as const }, /installed Electron runtime.*invalid/u],
        ['missing plugin scan helper', { scanHelper: 'missing' as const }, /desktop plugin scan helper.*missing/u],
    ])('rejects %s', async (_label, options, message) => {
        const fixture = createFixture(options);
        await expect(assemble(fixture)).rejects.toThrow(message);
    });

    it.each([
        ['mutated renderer bytes', { renderer: 'mutated' as const }],
        ['missing renderer bytes', { renderer: 'missing' as const }],
        ['extra renderer bytes', { renderer: 'extra' as const }],
    ])('rejects app.asar with %s relative to the desktop build dist', async (_label, options) => {
        const fixture = createFixture(options);
        await expect(assemble(fixture)).rejects.toThrow(/app\.asar renderer (?:does not match|is missing)/u);
    });

    it('preserves contained package symlinks and rejects package link escapes', async () => {
        const valid = createFixture({ symlink: 'contained' });
        await assemble(valid);
        expect(await validate(valid)).toBe('');

        const escaped = createFixture({ symlink: 'escaping' });
        await expect(assemble(escaped)).rejects.toThrow(/symbolic link.*escapes the package/u);
    });

    it('clears foreign ignored outputs and snapshots only the sequential builds', async () => {
        const fixture = createFixture();
        write(join(fixture.root, 'dist/index.html'), 'foreign web output');
        write(join(fixture.root, 'release/desktop/Sourdaw-foreign-arm64-mac.zip'), 'foreign desktop output');
        const phases: string[] = [];
        const runner: ReleaseBuildRunner = (phase) => {
            phases.push(phase);
            if (phase === 'web') {
                expect(existsSync(join(fixture.root, 'dist/index.html'))).toBe(false);
                writeWebBuild(fixture, 'fresh-web');
                return;
            }
            expect(existsSync(join(fixture.root, 'dist'))).toBe(false);
            expect(existsSync(join(fixture.root, 'release/desktop'))).toBe(false);
            createDesktopZip(fixture, join(fixture.root, 'release/desktop'));
        };
        await assemble(fixture, runner);
        expect(phases).toEqual(['web', 'desktop']);
        expect(readFileSync(join(fixture.candidate, 'web/contents/index.html'), 'utf8')).toContain('fresh-web');
        expect(readFileSync(join(fixture.candidate, 'release-proof.json'), 'utf8')).not.toContain('foreign');
    });

    it.each([
        ['zero ZIPs', 'zero', /no release directory|exactly one new ZIP/u],
        ['multiple ZIPs', 'multiple', /exactly one new ZIP/u],
        ['a reversed mac-arm64 ZIP', 'wrong', /wrong macOS arm64 identity/u],
    ])('rejects a desktop build producing %s', async (_label, result, message) => {
        const fixture = createFixture();
        const runner: ReleaseBuildRunner = (phase) => {
            if (phase === 'web') {
                writeWebBuild(fixture);
                return;
            }
            writeWebBuild(fixture, 'desktop');
            if (result === 'multiple') {
                createDesktopZip(fixture, join(fixture.root, 'release/desktop'));
                createDesktopZip(fixture, join(fixture.root, 'release/desktop'), {
                    artifactName: 'Sourdaw-2.0.0-arm64-mac.zip',
                });
            } else if (result === 'wrong') {
                createDesktopZip(fixture, join(fixture.root, 'release/desktop'), {
                    artifactName: 'Sourdaw-1.0.0-mac-arm64.zip',
                });
            }
        };
        await expect(assemble(fixture, runner)).rejects.toThrow(message);
        expect(existsSync(fixture.candidate)).toBe(false);
    });

    it('rejects tracked source changes made by a build and leaves no partial candidate', async () => {
        const fixture = createFixture();
        const runner: ReleaseBuildRunner = (phase) => {
            if (phase === 'web') {
                writeWebBuild(fixture);
                write(join(fixture.root, 'package.json'), '{"changed":true}\n');
            }
        };
        await expect(assemble(fixture, runner)).rejects.toThrow('release build changed source files');
        expect(existsSync(fixture.candidate)).toBe(false);
        expect(readdirSync(fixture.base).some((name) => name.startsWith('.candidate.tmp-'))).toBe(false);
    });

    it('rejects untracked non-ignored source files created by a build', async () => {
        const fixture = createFixture();
        const runner: ReleaseBuildRunner = (phase) => {
            if (phase === 'web') {
                writeWebBuild(fixture);
                write(join(fixture.root, 'build-created-source.ts'), 'export const foreign = true;\n');
            }
        };
        await expect(assemble(fixture, runner)).rejects.toThrow('release build changed source files');
        expect(existsSync(fixture.candidate)).toBe(false);
    });

    it('runs the aggregate release gate before publication and removes the temporary candidate on failure', async () => {
        const fixture = createFixture();
        let gated = false;
        const gate = (): never => {
            gated = true;
            expect(git(fixture.root, ['rev-parse', 'HEAD'])).toBe(fixture.revision);
            expect(git(fixture.root, ['status', '--porcelain'])).toBe('');
            throw new Error('aggregate release gate failed');
        };
        await expect(assemble(fixture, fixtureBuildRunner(fixture), gate)).rejects.toThrow(
            'aggregate release gate failed'
        );
        expect(gated).toBe(true);
        expect(existsSync(fixture.candidate)).toBe(false);
        expect(readdirSync(fixture.base).some((name) => name.startsWith('.candidate.tmp-'))).toBe(false);
        expect(readdirSync(fixture.base).some((name) => name.startsWith('.candidate.publication-'))).toBe(false);
        expect(
            readdirSync(fixture.base).some((name) => name.startsWith('.candidate.tmp-') && name.includes('.cleanup-'))
        ).toBe(false);
    });

    it('removes an owned candidate but preserves a raced replacement at its original path', async () => {
        const fixture = createFixture();
        let mutableCandidate: string | undefined;
        let capturedCandidate: string | undefined;
        const marker = 'candidate replacement';
        const validator: ReleaseProofValidator = (options) => {
            mutableCandidate = options.candidate;
            return validateReleaseProof(options);
        };
        const gate = (): never => {
            if (mutableCandidate === undefined) {
                throw new Error('staging validation did not expose its candidate');
            }
            capturedCandidate = `${mutableCandidate}.captured`;
            renameSync(mutableCandidate, capturedCandidate);
            mkdirSync(mutableCandidate);
            write(join(mutableCandidate, 'marker'), marker);
            throw new Error('candidate cleanup race');
        };

        try {
            await expect(
                assemble(fixture, fixtureBuildRunner(fixture), gate, readReleaseInventory, validator)
            ).rejects.toThrow('candidate cleanup race');
            expect(readFileSync(join(mutableCandidate ?? '', 'marker'), 'utf8')).toBe(marker);
            expect(readdirSync(fixture.base).some((name) => name.includes('.cleanup-'))).toBe(false);
        } finally {
            if (mutableCandidate !== undefined) {
                rmSync(mutableCandidate, { recursive: true, force: true });
            }
            if (capturedCandidate !== undefined) {
                rmSync(capturedCandidate, { recursive: true, force: true });
            }
        }
    });

    it.each(['file', 'empty directory'] as const)(
        'preserves a raced replacement %s after the owned child identity check',
        (kind) => {
            const base = mkdtempSync(join(tmpdir(), 'sourdaw-owned-child-race-'));
            fixtureRoots.push(base);
            const parent = join(base, 'parent');
            const quarantine = join(parent, 'quarantine');
            const tree = join(quarantine, 'tree');
            const target = join(tree, 'target');
            mkdirSync(tree, { recursive: true });
            if (kind === 'file') {
                write(target, 'owned bytes');
            } else {
                mkdirSync(target);
            }
            const parentIdentity = lstatSync(parent, { bigint: true });
            const quarantineIdentity = lstatSync(quarantine, { bigint: true });
            const treeIdentity = lstatSync(tree, { bigint: true });
            const targetIdentity = lstatSync(target, { bigint: true });
            const manifest = [
                {
                    dev: String(targetIdentity.dev),
                    ino: String(targetIdentity.ino),
                    kind: kind === 'file' ? 'entry' : 'directory',
                    path: 'target',
                },
            ];
            const helper = embeddedPythonHelper('OWNED_PATH_REMOVER');
            const seam = '    moved_name = move_exclusive(parent, name)';
            expect(helper).toContain(seam);
            const replacement =
                kind === 'file'
                    ? `        replacement = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=parent)
        os.write(replacement, b"raced replacement")
        os.close(replacement)`
                    : '        os.mkdir(name, 0o700, dir_fd=parent)';
            const racedHelper = helper.replace(
                seam,
                `    if relative == "target":
        os.rename(name, os.fsencode(name) + b".owned", src_dir_fd=parent, dst_dir_fd=parent)
${replacement}
${seam}`
            );

            const result = spawnSync(
                '/usr/bin/python3',
                [
                    '-I',
                    '-S',
                    '-c',
                    racedHelper,
                    parent,
                    basename(quarantine),
                    String(parentIdentity.dev),
                    String(parentIdentity.ino),
                    String(quarantineIdentity.dev),
                    String(quarantineIdentity.ino),
                    String(treeIdentity.dev),
                    String(treeIdentity.ino),
                ],
                { encoding: 'utf8', input: JSON.stringify(manifest) }
            );

            expect(result.status).toBe(20);
            expect(readdirSync(tree)).toContain('target.owned');
            const privateReplacement = readdirSync(tree).find((name) => name.startsWith('.sourdaw-remove-'));
            expect(privateReplacement).toBeDefined();
            const preserved = join(tree, privateReplacement ?? '');
            if (kind === 'file') {
                expect(readFileSync(preserved, 'utf8')).toBe('raced replacement');
            } else {
                expect(lstatSync(preserved).isDirectory()).toBe(true);
                expect(readdirSync(preserved)).toEqual([]);
            }
        }
    );

    it('preserves an empty raced quarantine-root replacement at final cleanup', () => {
        const base = mkdtempSync(join(tmpdir(), 'sourdaw-owned-root-race-'));
        fixtureRoots.push(base);
        const parent = join(base, 'parent');
        const quarantine = join(parent, 'quarantine');
        const tree = join(quarantine, 'tree');
        mkdirSync(tree, { recursive: true });
        const parentIdentity = lstatSync(parent, { bigint: true });
        const quarantineIdentity = lstatSync(quarantine, { bigint: true });
        const treeIdentity = lstatSync(tree, { bigint: true });
        const helper = embeddedPythonHelper('OWNED_PATH_REMOVER');
        const seam = '    moved_root_name = move_exclusive(parent, quarantine_name)';
        expect(helper).toContain(seam);
        const racedHelper = helper.replace(
            seam,
            `    os.rename(
        quarantine_name,
        quarantine_name + b".owned",
        src_dir_fd=parent,
        dst_dir_fd=parent,
    )
    os.mkdir(quarantine_name, 0o700, dir_fd=parent)
${seam}`
        );

        const result = spawnSync(
            '/usr/bin/python3',
            [
                '-I',
                '-S',
                '-c',
                racedHelper,
                parent,
                basename(quarantine),
                String(parentIdentity.dev),
                String(parentIdentity.ino),
                String(quarantineIdentity.dev),
                String(quarantineIdentity.ino),
                String(treeIdentity.dev),
                String(treeIdentity.ino),
            ],
            { encoding: 'utf8', input: '[]' }
        );

        expect(result.status).toBe(20);
        expect(existsSync(`${quarantine}.owned`)).toBe(true);
        const privateReplacement = readdirSync(parent).find((name) => name.startsWith('.sourdaw-remove-'));
        expect(privateReplacement).toBeDefined();
        expect(readdirSync(join(parent, privateReplacement ?? ''))).toEqual([]);
    });

    it('deletes a normally owned failed candidate instead of leaking quarantine payloads', async () => {
        const fixture = createFixture();

        await expect(
            assemble(fixture, fixtureBuildRunner(fixture), () => {
                throw new Error('release gate failed');
            })
        ).rejects.toThrow('release gate failed');

        expect(existsSync(fixture.candidate)).toBe(false);
        expect(readdirSync(fixture.base).some((name) => name.includes('.cleanup-'))).toBe(false);
    });

    it('does not recursively delete a replacement swapped onto the validation snapshot path', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const existingSnapshots = new Set(
            readdirSync(tmpdir()).filter((entry) => entry.startsWith('sourdaw-release-proof-snapshot-'))
        );
        let snapshotRoot: string | undefined;
        let capturedSnapshot: string | undefined;
        let swapped = false;
        const marker = 'snapshot replacement';
        const fileReader: ReleaseProofFileReader = {
            open: (path, flags) => openSync(path, flags),
            noFollowFlag: () => constants.O_NOFOLLOW,
            read(descriptor, buffer, offset, length, position) {
                if (!swapped) {
                    const entry = readdirSync(tmpdir()).find(
                        (candidate) =>
                            candidate.startsWith('sourdaw-release-proof-snapshot-') && !existingSnapshots.has(candidate)
                    );
                    if (entry !== undefined) {
                        snapshotRoot = join(tmpdir(), entry);
                        capturedSnapshot = `${snapshotRoot}.captured`;
                        renameSync(snapshotRoot, capturedSnapshot);
                        mkdirSync(snapshotRoot);
                        write(join(snapshotRoot, 'marker'), marker);
                        swapped = true;
                    }
                }
                return readSync(descriptor, buffer, offset, length, position);
            },
        };

        try {
            expect(await validate(fixture, fileReader)).not.toEqual('');
            expect(swapped).toBe(true);
            const preservedSnapshotRoot = snapshotRoot;
            expect(preservedSnapshotRoot).toBeDefined();
            expect(readFileSync(join(preservedSnapshotRoot ?? '', 'marker'), 'utf8')).toBe(marker);
        } finally {
            if (snapshotRoot !== undefined) {
                rmSync(snapshotRoot, { recursive: true, force: true });
            }
            if (capturedSnapshot !== undefined) {
                rmSync(capturedSnapshot, { recursive: true, force: true });
            }
        }
    });

    it('runs default semantic validation before the release gate even when no custom validator is supplied', async () => {
        const fixture = createFixture();
        let gated = false;
        const runner: ReleaseBuildRunner = (phase) => {
            if (phase === 'web') {
                writeWebBuild(fixture);
                write(join(fixture.root, 'dist/legal/DEPENDENCY-LICENSES.txt'), 'self-consistent invalid legal bytes');
                return;
            }
            createDesktopZip(fixture, join(fixture.root, 'release/desktop'), fixture.desktopOptions);
        };

        await expect(
            assemble(fixture, runner, () => {
                gated = true;
            })
        ).rejects.toThrow('DEPENDENCY-LICENSES.txt');
        expect(gated).toBe(false);
        expect(existsSync(fixture.candidate)).toBe(false);
    });

    it('rejects a self-consistent candidate rewrite after the gate but before immutable snapshot creation', async () => {
        const fixture = createFixture();
        let mutableCandidate: string | undefined;
        let rewriteFired = false;
        const validator: ReleaseProofValidator = (options) => {
            mutableCandidate = options.candidate;
            return [];
        };
        const publisherPreparer: ReleaseProofPublisherPreparer = () => {
            if (mutableCandidate === undefined) {
                throw new Error('staging validator did not expose the candidate');
            }
            const contents = join(mutableCandidate, 'web/contents');
            const app = join(contents, 'assets/app.js');
            write(app, 'console.log("rewritten-after-gate");');
            const manifestPath = join(contents, 'web-artifact-manifest.json');
            const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { files: Record<string, string> };
            manifest.files['assets/app.js'] = hash(app);
            writeJson(manifestPath, manifest);
            const archive = join(mutableCandidate, 'web/sourdaw-web.zip');
            rmSync(archive);
            execFileSync('zip', ['-X', '-q', archive, '-@'], {
                cwd: contents,
                input: `${listFixtureFiles(contents).join('\n')}\n`,
            });
            const proofPath = join(mutableCandidate, 'release-proof.json');
            const value = JSON.parse(readFileSync(proofPath, 'utf8')) as {
                web: { archiveSha256: string; manifestSha256: string };
            };
            value.web.manifestSha256 = hash(manifestPath);
            value.web.archiveSha256 = hash(archive);
            writeJson(proofPath, value);
            rewriteFired = true;
            return prepareAtomicDirectoryPublisher();
        };

        await expect(
            assemble(
                fixture,
                fixtureBuildRunner(fixture),
                () => undefined,
                readReleaseInventory,
                validator,
                undefined,
                publisherPreparer
            )
        ).rejects.toThrow('release proof candidate changed before creating the publication snapshot');
        expect(rewriteFired).toBe(true);
        expect(existsSync(fixture.candidate)).toBe(false);
    });

    it('rejects a whole-directory replacement of the immutable publication snapshot', async () => {
        const fixture = createFixture();
        let swapFired = false;
        let replacementRoot: string | undefined;
        let capturedRoot: string | undefined;
        const fileReader: ReleaseProofFileReader = {
            open(path, flags) {
                if (
                    !swapFired &&
                    basename(path) === 'release-proof.json' &&
                    basename(dirname(path)).startsWith('.candidate.publication-')
                ) {
                    replacementRoot = dirname(path);
                    capturedRoot = `${replacementRoot}.captured`;
                    renameSync(replacementRoot, capturedRoot);
                    cpSync(capturedRoot, replacementRoot, { recursive: true, preserveTimestamps: true });
                    swapFired = true;
                }
                return openSync(path, flags);
            },
            noFollowFlag: () => constants.O_NOFOLLOW,
            read: (descriptor, buffer, offset, length, position) =>
                readSync(descriptor, buffer, offset, length, position),
        };

        await expect(
            assemble(fixture, fixtureBuildRunner(fixture), () => undefined, readReleaseInventory, undefined, fileReader)
        ).rejects.toThrow('release proof publication snapshot');
        expect(swapFired).toBe(true);
        expect(replacementRoot).toBeDefined();
        expect(existsSync(replacementRoot ?? '')).toBe(true);
        expect(existsSync(fixture.candidate)).toBe(false);
        if (capturedRoot !== undefined) {
            rmSync(capturedRoot, { recursive: true, force: true });
        }
    });

    it('snapshots and rejects a candidate mutation made by the release gate', async () => {
        const fixture = createFixture();
        let mutableCandidate: string | undefined;
        const validator: ReleaseProofValidator = (options) => {
            mutableCandidate = options.candidate;
            return validateReleaseProof(options);
        };
        const gate = (): void => {
            if (mutableCandidate === undefined) {
                throw new Error('staging validation did not expose its candidate');
            }
            write(join(mutableCandidate, 'web/contents/assets/app.js'), 'release-gate mutation');
        };

        await expect(
            assemble(fixture, fixtureBuildRunner(fixture), gate, readReleaseInventory, validator)
        ).rejects.toThrow('release proof candidate changed during release gate');
        expect(existsSync(fixture.candidate)).toBe(false);
    });

    it('rejects a self-consistent candidate rewrite made by the release gate', async () => {
        const fixture = createFixture();
        let mutableCandidate: string | undefined;
        const validator: ReleaseProofValidator = (options) => {
            mutableCandidate = options.candidate;
            return validateReleaseProof(options);
        };
        const gate = (): void => {
            if (mutableCandidate === undefined) {
                throw new Error('staging validation did not expose its candidate');
            }
            const contents = join(mutableCandidate, 'web/contents');
            const app = join(contents, 'assets/app.js');
            write(app, 'console.log("rewritten-by-gate");');
            const manifestPath = join(contents, 'web-artifact-manifest.json');
            const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { files: Record<string, string> };
            manifest.files['assets/app.js'] = hash(app);
            writeJson(manifestPath, manifest);
            const archive = join(mutableCandidate, 'web/sourdaw-web.zip');
            rmSync(archive);
            execFileSync('zip', ['-X', '-q', archive, '-@'], {
                cwd: contents,
                input: `${listFixtureFiles(contents).join('\n')}\n`,
            });
            const proofPath = join(mutableCandidate, 'release-proof.json');
            const value = JSON.parse(readFileSync(proofPath, 'utf8')) as {
                web: { archiveSha256: string; manifestSha256: string };
            };
            value.web.manifestSha256 = hash(manifestPath);
            value.web.archiveSha256 = hash(archive);
            writeJson(proofPath, value);
        };

        await expect(
            assemble(fixture, fixtureBuildRunner(fixture), gate, readReleaseInventory, validator)
        ).rejects.toThrow('release proof candidate changed during release gate');
        expect(existsSync(fixture.candidate)).toBe(false);
    });

    it('never publishes a structurally valid tree swapped in after semantic validation', async () => {
        const fixture = createFixture();
        let replacementVisible = false;
        let publicationProofPath: string | undefined;
        let publicationProofDescriptor: number | undefined;
        let semanticProofReadCompleted = false;
        let publicationProofReadSeamFired = false;
        const fileReader: ReleaseProofFileReader = {
            open(path, flags) {
                const descriptor = openSync(path, flags);
                if (
                    basename(path) === 'release-proof.json' &&
                    basename(dirname(path)).startsWith('.candidate.publication-')
                ) {
                    publicationProofPath = path;
                    publicationProofDescriptor = descriptor;
                }
                return descriptor;
            },
            noFollowFlag: () => constants.O_NOFOLLOW,
            read(descriptor, buffer, offset, length, position) {
                const bytesRead = readSync(descriptor, buffer, offset, length, position);
                const isPublicationProof = descriptor === publicationProofDescriptor;
                if (isPublicationProof && bytesRead === 0) {
                    semanticProofReadCompleted = true;
                }
                if (
                    isPublicationProof &&
                    bytesRead > 0 &&
                    semanticProofReadCompleted &&
                    !publicationProofReadSeamFired
                ) {
                    if (publicationProofPath === undefined) {
                        throw new Error('publication proof descriptor was not bound to its path');
                    }
                    write(publicationProofPath, '{}\n');
                    replacementVisible = existsSync(fixture.candidate);
                    publicationProofReadSeamFired = true;
                }
                return bytesRead;
            },
        };

        await expect(
            assemble(fixture, fixtureBuildRunner(fixture), () => undefined, readReleaseInventory, undefined, fileReader)
        ).rejects.toThrow('release proof publication candidate changed during semantic validation');
        expect(publicationProofReadSeamFired).toBe(true);
        expect(replacementVisible).toBe(false);
        expect(existsSync(fixture.candidate)).toBe(false);
    });

    it.each(['file', 'empty directory'] as const)(
        'does not replace a concurrently introduced output %s',
        async (kind) => {
            const fixture = createFixture();
            const marker = 'concurrent output';
            const gate = (): void => {
                if (kind === 'file') {
                    write(fixture.candidate, marker);
                } else {
                    mkdirSync(fixture.candidate);
                }
            };

            await expect(assemble(fixture, fixtureBuildRunner(fixture), gate)).rejects.toThrow(
                'release proof output appeared before atomic publication'
            );
            if (kind === 'file') {
                expect(readFileSync(fixture.candidate, 'utf8')).toBe(marker);
            } else {
                expect(readdirSync(fixture.candidate)).toEqual([]);
            }
            expect(readdirSync(fixture.base).some((name) => name.includes('.cleanup-'))).toBe(false);
        }
    );

    it('preserves the first publisher winner when a second publisher receives EEXIST', async () => {
        const fixture = createFixture();
        const marker = 'first publisher winner';
        const gate = (): void => {
            const winnerSource = mkdtempSync(join(fixture.base, '.first-publisher-'));
            const markerPath = join(winnerSource, 'marker');
            write(markerPath, marker);
            const sourceIdentity = lstatSync(winnerSource, { bigint: true });
            const markerIdentity = lstatSync(markerPath, { bigint: true });
            const publisher = prepareAtomicDirectoryPublisher();
            try {
                publisher.publish(
                    winnerSource,
                    fixture.candidate,
                    { dev: String(sourceIdentity.dev), ino: String(sourceIdentity.ino) },
                    [
                        {
                            ctimeNs: String(markerIdentity.ctimeNs),
                            dev: String(markerIdentity.dev),
                            digest: hash(markerPath),
                            ino: String(markerIdentity.ino),
                            mtimeNs: String(markerIdentity.mtimeNs),
                            path: 'marker',
                            size: Number(markerIdentity.size),
                        },
                    ]
                );
            } finally {
                publisher.dispose();
            }
        };

        await expect(assemble(fixture, fixtureBuildRunner(fixture), gate)).rejects.toThrow(
            'release proof output appeared before atomic publication'
        );
        expect(readFileSync(join(fixture.candidate, 'marker'), 'utf8')).toBe(marker);
        expect(readdirSync(fixture.base).some((name) => name.includes('.cleanup-'))).toBe(false);
        expect(readdirSync(fixture.base).some((name) => name.includes('.publication-helper-'))).toBe(false);
    });

    it('pins the destination parent identity before descriptor-relative publication', () => {
        const base = mkdtempSync(join(tmpdir(), 'sourdaw-release-proof-parent-race-'));
        fixtureRoots.push(base);
        const source = mkdtempSync(join(base, 'source-'));
        const outputParent = join(base, 'output-parent');
        const capturedParent = join(base, 'captured-output-parent');
        const destination = join(outputParent, 'published');
        mkdirSync(outputParent);
        const file = join(source, 'proof');
        write(file, 'validated bytes');
        const sourceIdentity = lstatSync(source, { bigint: true });
        const fileIdentity = lstatSync(file, { bigint: true });
        let seamFired = false;
        const publisher = prepareAtomicDirectoryPublisher((request, runTrustedPublisher) => {
            expect(request.parentIdentity).toEqual({
                dev: String(lstatSync(outputParent, { bigint: true }).dev),
                ino: String(lstatSync(outputParent, { bigint: true }).ino),
            });
            renameSync(outputParent, capturedParent);
            mkdirSync(outputParent);
            seamFired = true;
            return runTrustedPublisher();
        });

        try {
            expect(() =>
                publisher.publish(
                    source,
                    destination,
                    { dev: String(sourceIdentity.dev), ino: String(sourceIdentity.ino) },
                    [
                        {
                            ctimeNs: String(fileIdentity.ctimeNs),
                            dev: String(fileIdentity.dev),
                            digest: hash(file),
                            ino: String(fileIdentity.ino),
                            mtimeNs: String(fileIdentity.mtimeNs),
                            path: 'proof',
                            size: Number(fileIdentity.size),
                        },
                    ]
                )
            ).toThrow('moved an unexpected directory identity');
            expect(seamFired).toBe(true);
            expect(existsSync(destination)).toBe(false);
            expect(readdirSync(outputParent).some((name) => name.includes('.publication-helper-'))).toBe(false);
            expect(readdirSync(capturedParent).some((name) => name.includes('.publication-helper-'))).toBe(false);
        } finally {
            publisher.dispose();
        }
    });

    it('preflights the platform no-replace primitive before helper staging can exist', () => {
        const helper = embeddedPythonHelper('ATOMIC_RENAME_HELPER');
        const linuxPreflight = helper.indexOf('publish = libc.renameat2');
        const macPreflight = helper.indexOf('publish = libc.renameatx_np');
        const stagingCreation = helper.indexOf('os.mkdir(staging_name');
        expect(linuxPreflight).toBeGreaterThan(-1);
        expect(macPreflight).toBeGreaterThan(-1);
        expect(linuxPreflight).toBeLessThan(stagingCreation);
        expect(macPreflight).toBeLessThan(stagingCreation);

        const base = mkdtempSync(join(tmpdir(), 'sourdaw-release-proof-symbol-preflight-'));
        fixtureRoots.push(base);
        const source = mkdtempSync(join(base, 'source-'));
        const destination = join(base, 'published');
        const sourceIdentity = lstatSync(source, { bigint: true });
        const publisher = prepareAtomicDirectoryPublisher(() => ({
            status: 69,
            stderr: 'exclusive rename primitive unavailable: renameat2',
        }));
        try {
            expect(() =>
                publisher.publish(
                    source,
                    destination,
                    {
                        dev: String(sourceIdentity.dev),
                        ino: String(sourceIdentity.ino),
                    },
                    []
                )
            ).toThrow('exclusive rename primitive unavailable: renameat2');
            expect(readdirSync(base).some((name) => name.includes('.publication-helper-'))).toBe(false);
        } finally {
            publisher.dispose();
        }
    });

    it.each([17, 18])('preserves helper cleanup diagnostics for publication status %i', (status) => {
        const base = mkdtempSync(join(tmpdir(), 'sourdaw-release-proof-helper-diagnostic-'));
        fixtureRoots.push(base);
        const source = mkdtempSync(join(base, 'source-'));
        const sourceIdentity = lstatSync(source, { bigint: true });
        const diagnostic = 'helper staging preserved at /private/quarantine/staging';
        const publisher = prepareAtomicDirectoryPublisher(() => ({ status, stderr: diagnostic }));

        try {
            expect(() =>
                publisher.publish(
                    source,
                    join(base, 'published'),
                    { dev: String(sourceIdentity.dev), ino: String(sourceIdentity.ino) },
                    []
                )
            ).toThrow(diagnostic);
        } finally {
            publisher.dispose();
        }
    });

    it('uses the fixed system publisher even when PATH contains helper shims', async () => {
        const fixture = createFixture();
        const marker = join(fixture.base, 'publisher-shim-ran');
        const bin = join(fixture.base, 'bin');
        for (const executable of ['python3', 'xcrun', 'cc', 'clang']) {
            const path = join(bin, executable);
            write(path, `#!/bin/sh\nprintf invoked > "${marker}"\nexit 99\n`);
            chmodSync(path, 0o755);
        }
        const originalPath = process.env.PATH;
        process.env.PATH = `${bin}:${originalPath ?? ''}`;
        try {
            await assemble(fixture);
        } finally {
            process.env.PATH = originalPath;
        }

        expect(existsSync(marker)).toBe(false);
        expect(await validate(fixture)).toBe('');
    });

    it('validates a trusted system interpreter reached through a symlink chain', () => {
        const fileStats = {
            isDirectory: () => false,
            isFile: () => true,
            isSymbolicLink: () => false,
            mode: 0o755,
            uid: 0,
        };
        const symlinkStats = {
            isDirectory: () => false,
            isFile: () => false,
            isSymbolicLink: () => true,
            mode: 0o777,
            uid: 0,
        };
        const directoryStats = {
            isDirectory: () => true,
            isFile: () => false,
            isSymbolicLink: () => false,
            mode: 0o755,
            uid: 0,
        };
        const reader = {
            lstat(path: string) {
                if (path === '/usr/bin/python3.12') {
                    return fileStats;
                }
                if (path === '/' || path === '/usr' || path === '/usr/bin') {
                    return directoryStats;
                }
                return symlinkStats;
            },
            readlink(path: string) {
                if (path === '/usr/bin/python3') {
                    return 'python3.12';
                }
                throw new Error(path);
            },
            realpath(path: string) {
                if (path === '/usr/bin/python3') {
                    return '/usr/bin/python3.12';
                }
                throw new Error(path);
            },
            stat(path: string) {
                if (path === '/usr/bin/python3.12') {
                    return fileStats;
                }
                throw new Error(path);
            },
        };

        expect(validateTrustedSystemInterpreter('/usr/bin/python3', reader)).toBe('/usr/bin/python3.12');
    });

    it('rejects a helper whose resolved path has a writable ancestor', () => {
        const fileStats = {
            isDirectory: () => false,
            isFile: () => true,
            isSymbolicLink: () => false,
            mode: 0o755,
            uid: 0,
        };
        const trustedDirectoryStats = {
            isDirectory: () => true,
            isFile: () => false,
            isSymbolicLink: () => false,
            mode: 0o755,
            uid: 0,
        };
        const writableDirectoryStats = { ...trustedDirectoryStats, mode: 0o777 };
        const reader = {
            lstat(path: string) {
                if (path === '/trusted/writable/python3') {
                    return fileStats;
                }
                return path === '/trusted/writable' ? writableDirectoryStats : trustedDirectoryStats;
            },
            readlink() {
                throw new Error('unexpected symlink');
            },
            realpath() {
                return '/trusted/writable/python3';
            },
            stat(path: string) {
                return this.lstat(path);
            },
        };

        expect(() => validateTrustedSystemInterpreter('/trusted/writable/python3', reader)).toThrow(
            'trusted interpreter ancestor is not a root-owned non-writable directory: /trusted/writable'
        );
    });

    it('keeps a source replacement private when it is swapped in at the helper seam', async () => {
        const fixture = createFixture();
        let replacementVisible = false;
        let capturedSource: string | undefined;
        const publisherPreparer: ReleaseProofPublisherPreparer = () =>
            prepareAtomicDirectoryPublisher((request, runTrustedPublisher) => {
                capturedSource = `${request.source}.captured`;
                renameSync(request.source, capturedSource);
                const replacement = mkdtempSync(join(dirname(request.source), '.publication-source-replacement-'));
                write(join(replacement, 'marker'), 'attacker bytes');
                renameSync(replacement, request.source);
                const result = runTrustedPublisher();
                replacementVisible = existsSync(request.destination);
                return result;
            });

        try {
            await expect(
                assemble(
                    fixture,
                    fixtureBuildRunner(fixture),
                    () => undefined,
                    readReleaseInventory,
                    undefined,
                    undefined,
                    publisherPreparer
                )
            ).rejects.toThrow('release proof publication source changed before atomic publication');
            expect(replacementVisible).toBe(false);
            expect(existsSync(fixture.candidate)).toBe(false);
        } finally {
            if (capturedSource !== undefined) {
                rmSync(capturedSource, { recursive: true, force: true });
            }
        }
    });

    it('keeps an in-place source rewrite private when it occurs at the helper seam', async () => {
        const fixture = createFixture();
        let replacementVisible = false;
        const publisherPreparer: ReleaseProofPublisherPreparer = () =>
            prepareAtomicDirectoryPublisher((request, runTrustedPublisher) => {
                write(join(request.source, 'release-proof.json'), '{}\n');
                const result = runTrustedPublisher();
                replacementVisible = existsSync(request.destination);
                return result;
            });

        await expect(
            assemble(
                fixture,
                fixtureBuildRunner(fixture),
                () => undefined,
                readReleaseInventory,
                undefined,
                undefined,
                publisherPreparer
            )
        ).rejects.toThrow('release proof publication source changed before atomic publication');
        expect(replacementVisible).toBe(false);
        expect(existsSync(fixture.candidate)).toBe(false);
        expect(readdirSync(fixture.base).some((name) => name.includes('.publication-helper-'))).toBe(false);
    });

    it('publishes validated earlier bytes when their source changes while a later file is inspected', async () => {
        const base = mkdtempSync(join(tmpdir(), 'sourdaw-release-proof-multifile-publication-'));
        fixtureRoots.push(base);
        const source = mkdtempSync(join(base, '.source-'));
        const destination = join(base, 'published');
        write(join(source, 'first-slot'), '');
        write(join(source, 'second-slot'), '');
        const [earlyName, laterName] = JSON.parse(
            execFileSync(
                '/usr/bin/python3',
                ['-I', '-S', '-c', 'import json, os, sys; print(json.dumps(os.listdir(sys.argv[1])))', source],
                {
                    encoding: 'utf8',
                }
            )
        ) as [string, string];
        const earlyPath = join(source, earlyName);
        const laterPath = join(source, laterName);
        const expectedEarly = 'expected!';
        const laterBytes = 256 * 1024 * 1024;
        write(earlyPath, expectedEarly);
        truncateSync(laterPath, laterBytes);
        utimesSync(laterPath, new Date(0), new Date());
        const sourceIdentity = lstatSync(source, { bigint: true });
        const earlyIdentity = lstatSync(earlyPath, { bigint: true });
        const laterIdentity = lstatSync(laterPath, { bigint: true });
        const zeros = Buffer.alloc(1024 * 1024);
        const laterDigest = createHash('sha256');
        for (let remaining = laterBytes; remaining > 0; remaining -= zeros.length) {
            laterDigest.update(zeros.subarray(0, Math.min(remaining, zeros.length)));
        }
        const mutator = spawn(
            '/usr/bin/python3',
            [
                '-I',
                '-S',
                '-c',
                String.raw`
import os
import sys
import time

early = os.fsencode(sys.argv[1])
later = os.fsencode(sys.argv[2])
initial_atime = int(sys.argv[3])
deadline = time.monotonic() + 5
while os.stat(later).st_atime_ns == initial_atime:
    if time.monotonic() >= deadline:
        raise SystemExit(2)
    time.sleep(0.001)
with open(early, "r+b", buffering=0) as file:
    file.write(b"attacker!")
    os.fsync(file.fileno())
`,
                earlyPath,
                laterPath,
                String(laterIdentity.atimeNs),
            ],
            { stdio: 'ignore' }
        );
        const publisher = prepareAtomicDirectoryPublisher();
        try {
            publisher.publish(
                source,
                destination,
                { dev: String(sourceIdentity.dev), ino: String(sourceIdentity.ino) },
                [
                    {
                        ctimeNs: String(earlyIdentity.ctimeNs),
                        dev: String(earlyIdentity.dev),
                        digest: hashValue(expectedEarly),
                        ino: String(earlyIdentity.ino),
                        mtimeNs: String(earlyIdentity.mtimeNs),
                        path: earlyName,
                        size: expectedEarly.length,
                    },
                    {
                        ctimeNs: String(laterIdentity.ctimeNs),
                        dev: String(laterIdentity.dev),
                        digest: laterDigest.digest('hex'),
                        ino: String(laterIdentity.ino),
                        mtimeNs: String(laterIdentity.mtimeNs),
                        path: laterName,
                        size: laterBytes,
                    },
                ]
            );
            const [exitCode] = (await once(mutator, 'exit')) as [number | null];
            expect(exitCode).toBe(0);
            expect(readFileSync(join(destination, earlyName), 'utf8')).toBe(expectedEarly);
            expect(readdirSync(base).some((name) => name.includes('.publication-helper-'))).toBe(false);
        } finally {
            publisher.dispose();
        }
    });

    describe('published tree hashing and publication seams', () => {
        let fixture: Fixture;

        beforeEach(() => {
            fixture = createFixture();
        });

        it('rejects and invalidates a publisher that reports success without moving the validated directory', async () => {
            let gated = false;
            let invalidated = false;
            const publisherPreparer: ReleaseProofPublisherPreparer = () => {
                expect(gated).toBe(true);
                return {
                    publish: () => undefined,
                    invalidate() {
                        invalidated = true;
                    },
                    dispose: () => undefined,
                };
            };

            await expect(
                assemble(
                    fixture,
                    fixtureBuildRunner(fixture),
                    () => {
                        gated = true;
                    },
                    readReleaseInventory,
                    undefined,
                    undefined,
                    publisherPreparer
                )
            ).rejects.toThrow('reported success without moving the validated directory');
            expect(invalidated).toBe(true);
            expect(existsSync(fixture.candidate)).toBe(false);
        });

        it('does not expose a mutable helper artifact to the publisher process seam', async () => {
            const existingHelperRoots = readdirSync(tmpdir())
                .filter((entry) => entry.startsWith('sourdaw-exclusive-rename-'))
                .sort();
            let executionArguments: unknown[] | undefined;
            let helperRootsDuringPreparation: string[] | undefined;
            const publisherPreparer: ReleaseProofPublisherPreparer = () => {
                const publisher = prepareAtomicDirectoryPublisher((...args) => {
                    executionArguments = args;
                    return { status: 1, stderr: 'publisher blocked for inspection' };
                });
                helperRootsDuringPreparation = readdirSync(tmpdir())
                    .filter((entry) => entry.startsWith('sourdaw-exclusive-rename-'))
                    .sort();
                return publisher;
            };

            await expect(
                assemble(
                    fixture,
                    fixtureBuildRunner(fixture),
                    () => undefined,
                    readReleaseInventory,
                    undefined,
                    undefined,
                    publisherPreparer
                )
            ).rejects.toThrow('atomic release proof publication failed');
            expect(executionArguments).toHaveLength(2);
            expect(helperRootsDuringPreparation).toEqual(existingHelperRoots);
            expect(existsSync(fixture.candidate)).toBe(false);
        });

        it('bounds the aggregate bytes read while revalidating the published tree', async () => {
            let budgetRequests = 0;
            const fileReader: ReleaseProofFileReader = {
                get snapshotByteLimit() {
                    budgetRequests += 1;
                    return budgetRequests < 8 ? RELEASE_PROOF_ARCHIVE_LIMITS.expandedBytes : 0;
                },
                open: (path, flags) => openSync(path, flags),
                noFollowFlag: () => constants.O_NOFOLLOW,
                read: (descriptor, buffer, offset, length, position) =>
                    readSync(descriptor, buffer, offset, length, position),
            };

            await expect(
                assemble(
                    fixture,
                    fixtureBuildRunner(fixture),
                    () => undefined,
                    readReleaseInventory,
                    undefined,
                    fileReader
                )
            ).rejects.toThrow('published release proof: cumulative byte limit exceeded');
            expect(budgetRequests).toBe(8);
            expect(existsSync(fixture.candidate)).toBe(false);
        });

        it('rejects a published file that grows past its descriptor limit while hashing', async () => {
            const path = join(fixture.candidate, 'web/contents/assets/app.js');
            let targetDescriptor: number | undefined;
            let mutated = false;
            const fileReader: ReleaseProofFileReader = {
                open(openPath, flags) {
                    const descriptor = openSync(openPath, flags);
                    if (openPath === path) {
                        targetDescriptor = descriptor;
                    }
                    return descriptor;
                },
                noFollowFlag: () => constants.O_NOFOLLOW,
                read(descriptor, buffer, offset, length, position) {
                    if (descriptor === targetDescriptor && !mutated) {
                        mutated = true;
                        truncateSync(path, RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes + 1);
                    }
                    return readSync(descriptor, buffer, offset, length, position);
                },
            };

            await expect(
                assemble(
                    fixture,
                    fixtureBuildRunner(fixture),
                    () => undefined,
                    readReleaseInventory,
                    undefined,
                    fileReader
                )
            ).rejects.toThrow('published release proof: file exceeds the candidate file-size limit');
            expect(mutated).toBe(true);
            expect(existsSync(fixture.candidate)).toBe(false);
        });

        it('rejects a published file mutated after its bytes were hashed', async () => {
            const victim = join(fixture.candidate, 'desktop/ELECTRON-SOURCES.json');
            const trigger = join(fixture.candidate, 'web/contents/web-artifact-manifest.json');
            const descriptorPaths = new Map<number, string>();
            let mutated = false;
            const fileReader: ReleaseProofFileReader = {
                open(path, flags) {
                    const descriptor = openSync(path, flags);
                    descriptorPaths.set(descriptor, path);
                    return descriptor;
                },
                noFollowFlag: () => constants.O_NOFOLLOW,
                read(descriptor, buffer, offset, length, position) {
                    if (descriptorPaths.get(descriptor) === trigger && !mutated) {
                        const bytes = readFileSync(victim);
                        bytes[0] = bytes[0] === 0x7b ? 0x5b : 0x7b;
                        writeFileSync(victim, bytes);
                        mutated = true;
                    }
                    return readSync(descriptor, buffer, offset, length, position);
                },
            };

            await expect(
                assemble(
                    fixture,
                    fixtureBuildRunner(fixture),
                    () => undefined,
                    readReleaseInventory,
                    undefined,
                    fileReader
                )
            ).rejects.toThrow('published release proof tree changed while hashing');
            expect(mutated).toBe(true);
            expect(existsSync(fixture.candidate)).toBe(false);
        });

        it('rejects and identity-safely cleans a published directory whose child bytes changed', async () => {
            let invalidated = false;
            const publisherPreparer: ReleaseProofPublisherPreparer = () => ({
                publish(source, destination) {
                    renameSync(source, destination);
                    write(join(destination, 'release-proof.json'), '{}');
                },
                invalidate() {
                    invalidated = true;
                },
                dispose: () => undefined,
            });

            await expect(
                assemble(
                    fixture,
                    fixtureBuildRunner(fixture),
                    () => undefined,
                    readReleaseInventory,
                    undefined,
                    undefined,
                    publisherPreparer
                )
            ).rejects.toThrow('published directory bytes changed during publication');
            expect(invalidated).toBe(true);
            expect(existsSync(fixture.candidate)).toBe(false);
        });

        it('preserves a published quarantine when an independently added child is not in its owned manifest', async () => {
            const marker = 'independent child';
            const publisherPreparer: ReleaseProofPublisherPreparer = () => ({
                publish(source, destination) {
                    renameSync(source, destination);
                    write(join(destination, 'independent-child'), marker);
                },
                invalidate: () => undefined,
                dispose: () => undefined,
            });
            let message = '';

            try {
                await assemble(
                    fixture,
                    fixtureBuildRunner(fixture),
                    () => undefined,
                    readReleaseInventory,
                    undefined,
                    undefined,
                    publisherPreparer
                );
            } catch (error) {
                message = error instanceof Error ? error.message : String(error);
            }

            const cleanupRoot = readdirSync(fixture.base).find((entry) => entry.startsWith('.candidate.cleanup-'));
            expect(cleanupRoot).toBeDefined();
            const preserved = join(fixture.base, cleanupRoot ?? '', 'tree');
            expect(message).toContain(`unexpected output preserved at ${preserved}`);
            expect(readFileSync(join(preserved, 'independent-child'), 'utf8')).toBe(marker);
        });

        it('rejects a replaced publisher without deleting the unowned output it moved', async () => {
            let invalidated = false;
            const publisherPreparer: ReleaseProofPublisherPreparer = () => ({
                publish(source, destination) {
                    const replacement = mkdtempSync(join(dirname(source), '.replacement-publisher-'));
                    renameSync(source, `${source}.captured`);
                    renameSync(replacement, destination);
                },
                invalidate() {
                    invalidated = true;
                },
                dispose: () => undefined,
            });

            await expect(
                assemble(
                    fixture,
                    fixtureBuildRunner(fixture),
                    () => undefined,
                    readReleaseInventory,
                    undefined,
                    undefined,
                    publisherPreparer
                )
            ).rejects.toThrow('did not publish the validated directory identity');
            expect(invalidated).toBe(true);
            expect(readdirSync(fixture.candidate)).toEqual([]);
            expect(readdirSync(fixture.base).some((name) => name.includes('.cleanup-'))).toBe(false);
        });
    });

    it('rejects unreferenced files outside the closed candidate census', async () => {
        const fixture = cloneDefaultAssembledFixture();
        write(join(fixture.candidate, 'desktop/stale-output.zip'), 'stale');
        expect(await validate(fixture)).toContain(
            'release candidate file census contains missing or unreferenced files'
        );
    });

    it('bounds candidate traversal depth and aggregate bytes without recursion or large fixtures', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const sparseBytes = Math.floor(RELEASE_PROOF_ARCHIVE_LIMITS.expandedBytes / 2) + 1;
        const first = join(fixture.candidate, 'sparse-a');
        const second = join(fixture.candidate, 'sparse-b');
        write(first, '');
        write(second, '');
        truncateSync(first, sparseBytes);
        truncateSync(second, sparseBytes);
        expect(await validate(fixture)).toContain('release candidate: traversal exceeds the aggregate byte limit');
        rmSync(first);
        rmSync(second);

        const deep = `${Array.from({ length: RELEASE_PROOF_ARCHIVE_LIMITS.pathDepth + 1 }, () => 'deep').join('/')}/file`;
        write(join(fixture.candidate, deep), 'bounded');
        expect(await validate(fixture)).toContain(
            'release candidate: traversal contains a path exceeding the depth limit'
        );
    });

    it('rejects build tree claims not derived from pinned commit objects', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const path = join(fixture.candidate, 'desktop/ffmpeg-build-material.json');
        const material = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
        (material.electron as Record<string, unknown>).treeSha1 = '0'.repeat(40);
        writeJson(path, material);
        refreshProofHash(fixture, 'ffmpegBuildSha256', 'desktop/ffmpeg-build-material.json');
        expect(await validate(fixture)).toContain('was not generated from the pinned Electron and FFmpeg sources');
    });

    it('stops desktop verification after a non-canonical artifact path', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const value = proof(fixture);
        const desktop = desktopProof(value);
        const canonicalPath = desktop.artifactPath as string;
        desktop.artifactPath = `desktop/relocated/${basename(canonicalPath)}`;
        writeJson(join(fixture.candidate, 'release-proof.json'), value);

        const errors = await validate(fixture);
        expect(errors).toContain(`desktop material path must be ${canonicalPath}`);
        expect(errors).not.toContain('desktop artifact: file is missing');
    });

    it('rejects relocation of every canonical desktop material path', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const value = proof(fixture);
        const desktop = desktopProof(value);
        for (const field of [
            'artifactPath',
            'contentsManifestPath',
            'runtimeManifestPath',
            'electronSourcePath',
            'electronCommitPath',
            'ffmpegSourcePath',
            'ffmpegCommitPath',
            'ffmpegBuildPath',
            'buildInputsPath',
        ]) {
            const originalPath = desktop[field] as string;
            const relocatedPath = `desktop/relocated/${basename(originalPath)}`;
            mkdirSync(dirname(join(fixture.candidate, relocatedPath)), { recursive: true });
            renameSync(join(fixture.candidate, originalPath), join(fixture.candidate, relocatedPath));
            desktop[field] = relocatedPath;
            writeJson(join(fixture.candidate, 'release-proof.json'), value);
            expect(await validate(fixture)).toContain(`desktop material path must be ${originalPath}`);
            renameSync(join(fixture.candidate, relocatedPath), join(fixture.candidate, originalPath));
            desktop[field] = originalPath;
        }
    });

    it('fails validation closed when the repository is dirty or no longer at the expected revision', async () => {
        const dirty = cloneDefaultAssembledFixture();
        write(join(dirty.root, 'untracked-release-input.txt'), 'dirty');
        expect(await validate(dirty)).toContain('release proof validation requires a clean worktree');

        const moved = cloneDefaultAssembledFixture();
        write(join(moved.root, 'next-revision.txt'), 'next');
        commit(moved.root, 'advance fixture revision');
        expect(await validate(moved)).toContain(
            'release proof validation checkout HEAD does not match the expected revision'
        );
    });

    it.each(['.git', '.GIT'])('rejects %s archive metadata before reconstructed Git execution', async (directory) => {
        const fixture = cloneDefaultAssembledFixture();
        const marker = join(fixture.base, 'git-filter-ran');
        replaceSourceArchiveWithGitMetadata(fixture, marker, directory);
        expect(await validate(fixture)).toContain('source archive contains repository metadata');
        expect(existsSync(marker)).toBe(false);
    });

    it('rejects ZIP archive resource metadata without expanding hostile payloads', async () => {
        const tar = cloneDefaultAssembledFixture();
        const file = cloneDefaultAssembledFixture();
        const entry = cloneDefaultAssembledFixture();
        const aggregate = cloneDefaultAssembledFixture();
        const count = cloneDefaultAssembledFixture();
        const depth = cloneDefaultAssembledFixture();
        const tarSource = proof(tar).source as Record<string, unknown>;
        const tarArchive = join(tar.candidate, tarSource.archivePath as string);
        writeFileSync(tarArchive, oversizedTarHeader(RELEASE_PROOF_ARCHIVE_LIMITS.entryBytes + 1));
        refreshSourceArchiveHash(tar);
        expect(await validate(tar)).toContain(
            'tar archive is unreadable: release archive limit exceeded: an entry exceeds the expanded-size limit'
        );

        const fileSource = proof(file).source as Record<string, unknown>;
        truncateSync(
            join(file.candidate, fileSource.archivePath as string),
            RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes + 1
        );
        expect(await validate(file)).toContain('source archive: file exceeds the candidate file-size limit');

        const entryArchive = replaceWebArchive(entry, ['entry.txt']);
        patchZipMetadata(entryArchive, (bytes, centralOffset) => {
            bytes.writeUInt32LE(RELEASE_PROOF_ARCHIVE_LIMITS.entryBytes + 1, centralOffset + 24);
        });
        refreshWebArchiveHash(entry);
        await expectZipMetadataRejectionBeforePayloadExpansion(
            entry,
            entryArchive,
            'zip archive is unreadable: release archive limit exceeded: an entry exceeds the expanded-size limit'
        );

        const aggregatePaths = Array.from({ length: 11 }, (_value, index) => `file-${String(index)}.txt`);
        const aggregateArchive = replaceWebArchive(aggregate, aggregatePaths);
        patchZipMetadata(aggregateArchive, (bytes, centralOffset, entryCount) => {
            let offset = centralOffset;
            const size = Math.floor(RELEASE_PROOF_ARCHIVE_LIMITS.expandedBytes / entryCount) + 1;
            for (let index = 0; index < entryCount; index += 1) {
                bytes.writeUInt32LE(size, offset + 24);
                offset +=
                    46 +
                    bytes.readUInt16LE(offset + 28) +
                    bytes.readUInt16LE(offset + 30) +
                    bytes.readUInt16LE(offset + 32);
            }
        });
        refreshWebArchiveHash(aggregate);
        await expectZipMetadataRejectionBeforePayloadExpansion(
            aggregate,
            aggregateArchive,
            'zip archive is unreadable: release archive limit exceeded: aggregate expanded bytes exceed the limit'
        );

        const countArchive = replaceWebArchive(count, ['count.txt']);
        patchZipMetadata(countArchive, (bytes, _centralOffset) => {
            const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
            bytes.writeUInt16LE(RELEASE_PROOF_ARCHIVE_LIMITS.entries + 1, end + 8);
            bytes.writeUInt16LE(RELEASE_PROOF_ARCHIVE_LIMITS.entries + 1, end + 10);
        });
        refreshWebArchiveHash(count);
        await expectZipMetadataRejectionBeforePayloadExpansion(
            count,
            countArchive,
            'zip archive is unreadable: release archive limit exceeded: entry count exceeds the limit'
        );

        const deepPath = `${Array.from({ length: RELEASE_PROOF_ARCHIVE_LIMITS.pathDepth + 1 }, () => 'deep').join('/')}/file.txt`;
        replaceWebArchive(depth, [deepPath]);
        expect(await validate(depth)).toContain('web archive contains a path exceeding the depth limit');
    });

    it('observes expansion for a valid ZIP with split input chunks', async () => {
        const fixture = createFixture();
        const buildRunner: ReleaseBuildRunner = (phase, root) => {
            if (phase === 'web') {
                writeWebBuild(fixture);
                const payload = Buffer.alloc(1_100_000);
                let state = 0x12345678;
                for (let index = 0; index < payload.length; index += 1) {
                    state ^= state << 13;
                    state ^= state >>> 17;
                    state ^= state << 5;
                    payload[index] = state & 0xff;
                }
                write(join(root, 'dist/large.bin'), payload);
                return;
            }
            createDesktopZip(fixture, join(root, 'release/desktop'), fixture.desktopOptions);
        };
        await assemble(fixture, buildRunner);
        const archive = join(fixture.candidate, webProof(proof(fixture)).archivePath as string);
        const archiveBytes = readFileSync(archive);
        expect(archiveBytes.length).toBeGreaterThan(1_048_576);
        zipPayloadExpansionProbe.archive = archiveBytes;
        zipPayloadExpansionProbe.attempts = 0;
        zipPayloadExpansionProbe.matchedBytes = 0;
        try {
            expect(await validate(fixture)).toBe('');
            expect(zipPayloadExpansionProbe.attempts).toBeGreaterThanOrEqual(2);
            expect(zipPayloadExpansionProbe.matchedBytes).toBe(archiveBytes.length);
        } finally {
            zipPayloadExpansionProbe.archive = undefined;
            zipPayloadExpansionProbe.attempts = 0;
            zipPayloadExpansionProbe.matchedBytes = 0;
        }
    });

    it('rejects ZIP entry bytes that exceed their declarations', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const archive = replaceWebArchive(fixture, ['actual.txt']);
        patchZipMetadata(archive, (bytes, centralOffset) => {
            bytes.writeUInt32LE(0, centralOffset + 24);
        });
        refreshWebArchiveHash(fixture);
        expect(await validate(fixture)).toContain('ZIP entry expanded bytes do not match its declarations');
    });

    it('hashes ZIP entries without spawning one unzip process per file', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const marker = join(fixture.base, 'unzip-invoked');
        const bin = join(fixture.base, 'bin');
        const unzip = join(bin, 'unzip');
        write(unzip, `#!/bin/sh\nprintf invoked > "${marker}"\nexit 99\n`);
        chmodSync(unzip, 0o755);
        const originalPath = process.env.PATH;
        process.env.PATH = `${bin}:${originalPath ?? ''}`;
        try {
            expect(await validate(fixture)).toBe('');
        } finally {
            process.env.PATH = originalPath;
        }
        expect(existsSync(marker)).toBe(false);
    });

    it('rejects a candidate missing the canonical DMG paired with its ZIP', async () => {
        const fixture = cloneDefaultAssembledFixture();
        rmSync(join(fixture.candidate, 'desktop/Sourdaw-1.0.0-arm64.dmg'));
        expect(await validate(fixture)).toContain('DMG');
    });

    it.each(['bytes', 'directory', 'missing-directory', 'mode', 'link', 'escaped-link', 'root'] as const)(
        'rejects a DMG-only %s change against the ZIP census',
        async (change) => {
            const fixture = cloneDefaultAssembledFixture();
            const mount: ReleaseProofDmgMount = (archive, inspect) =>
                fixtureDmgMount(archive, (volume) => {
                    const app = join(volume, 'Sourdaw.app');
                    const launcher = join(app, 'Contents/MacOS/Sourdaw');
                    if (change === 'bytes') {
                        const bytes = readFileSync(launcher);
                        bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
                        writeFileSync(launcher, bytes);
                    } else if (change === 'directory') {
                        mkdirSync(join(app, 'extra-empty-directory'));
                    } else if (change === 'missing-directory') {
                        rmSync(join(app, 'Contents/empty-directory'), { recursive: true });
                    } else if (change === 'mode') {
                        chmodSync(launcher, 0o644);
                    } else if (change === 'root') {
                        mkdirSync(join(volume, 'Other.app'));
                    } else {
                        const link = join(app, 'Contents/Frameworks/Electron Framework.framework/Versions/Current');
                        rmSync(link);
                        symlinkSync(
                            change === 'escaped-link' ? join(fixture.base, 'guaranteed-missing-target') : './A',
                            link
                        );
                    }
                    return inspect(volume);
                });
            const errors = await validateReleaseProof({
                root: fixture.root,
                candidate: fixture.candidate,
                expectedRevision: fixture.revision,
                runtimeContract: fixture.contract,
                dmgMount: mount,
            });
            expect(errors.join('\n')).toMatch(/DMG|escaping link/u);
        }
    );

    it('rejects a missing stored app-tree census even when its manifest hash is refreshed', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const value = proof(fixture);
        const desktop = desktopProof(value);
        const path = join(fixture.candidate, desktop.contentsManifestPath as string);
        const manifest = JSON.parse(readFileSync(path, 'utf8'));
        delete manifest.appTree;
        writeJson(path, manifest);
        desktop.contentsManifestSha256 = hash(path);
        writeJson(join(fixture.candidate, 'release-proof.json'), value);
        expect(await validate(fixture)).toContain('appTree census is missing');
    });

    it('rejects a changed DMG container before mounting', async () => {
        const fixture = cloneDefaultAssembledFixture();
        const path = join(fixture.candidate, 'desktop/Sourdaw-1.0.0-arm64.dmg');
        const bytes = readFileSync(path);
        bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
        writeFileSync(path, bytes);
        expect(await validate(fixture)).toContain('desktop DMG');
    });

    it.runIf(process.platform === 'darwin')(
        'rejects a direct GUID ExFAT image before inspection and detaches it',
        () => {
            const root = mkdtempSync(join(tmpdir(), 'sourdaw-exfat-proof-'));
            fixtureRoots.push(root);
            const source = join(root, 'source');
            write(join(source, 'fixture.txt'), 'filesystem admission fixture');
            const image = join(root, 'exfat.dmg');
            const volumeName = `SP${basename(root).slice(-6)}`;
            execFileSync('/usr/bin/hdiutil', [
                'create',
                '-quiet',
                '-layout',
                'GPTSPUD',
                '-size',
                '64m',
                '-fs',
                'ExFAT',
                '-srcfolder',
                source,
                '-volname',
                volumeName,
                '-format',
                'UDZO',
                image,
            ]);
            let inspected = false;
            expect(() =>
                mountDesktopDmg(image, () => {
                    inspected = true;
                })
            ).toThrow('DMG filesystem must match the pinned HFS+ format');
            expect(inspected).toBe(false);
            const inventory = execFileSync('/usr/bin/hdiutil', ['info', '-plist'], { encoding: 'utf8' });
            expect(inventory).not.toContain(volumeName);
            expect(inventory).not.toContain(image);
        }
    );

    it.runIf(process.platform === 'darwin').each([
        { filesystem: 'HFS+', expectedError: '' },
        { filesystem: 'APFS', expectedError: 'DMG must contain one HFS+ backing device' },
    ])(
        'validates a native $filesystem pair and detaches on acceptance or refusal',
        async ({ filesystem, expectedError }) => {
            const fixture = cloneDefaultAssembledFixture();
            const dmg = join(fixture.candidate, 'desktop/Sourdaw-1.0.0-arm64.dmg');
            const source = mkdtempSync(join(fixture.base, 'native-dmg-source-'));
            fixtureDmgMount(dmg, (volume) => {
                cpSync(join(volume, 'Sourdaw.app'), join(source, 'Sourdaw.app'), {
                    recursive: true,
                    verbatimSymlinks: true,
                });
            });
            symlinkSync('/Applications', join(source, 'Applications'));
            write(join(source, '.background.tiff'), 'fixture presentation');
            write(join(source, '.DS_Store'), 'fixture presentation');
            write(join(source, '.VolumeIcon.icns'), 'fixture presentation');
            const volumeName = `Sourdaw-${basename(fixture.base)}`;
            rmSync(dmg);
            execFileSync('/usr/bin/hdiutil', [
                'create',
                '-quiet',
                '-fs',
                filesystem,
                '-srcfolder',
                source,
                '-volname',
                volumeName,
                '-format',
                'UDZO',
                dmg,
            ]);
            const value = proof(fixture);
            const desktop = desktopProof(value);
            desktop.dmgSha256 = hash(dmg);
            const manifestPath = join(fixture.candidate, desktop.contentsManifestPath as string);
            const contents = JSON.parse(readFileSync(manifestPath, 'utf8'));
            contents.dmgSha256 = desktop.dmgSha256;
            writeJson(manifestPath, contents);
            desktop.contentsManifestSha256 = hash(manifestPath);
            writeJson(join(fixture.candidate, 'release-proof.json'), value);
            const errors = await validateReleaseProof({
                root: fixture.root,
                candidate: fixture.candidate,
                expectedRevision: fixture.revision,
                runtimeContract: fixture.contract,
            });
            expect(errors.join('\n')).toBe(expectedError);
            expect(execFileSync('/usr/bin/hdiutil', ['info', '-plist'], { encoding: 'utf8' })).not.toContain(
                volumeName
            );
        }
    );

    it('accepts a complete candidate assembled from the exact artifacts and Git commits', async () => {
        const fixture = cloneDefaultAssembledFixture();
        expect(await validate(fixture)).toBe('');
        const value = proof(fixture);
        expect(desktopProof(value).artifactPath).toBe('desktop/Sourdaw-1.0.0-arm64-mac.zip');
        expect(() => readFileSync(join(fixture.candidate, 'desktop/contents'))).toThrow();
        expect(readFileSync(join(fixture.candidate, 'release-proof.json'), 'utf8')).toContain(fixture.revision);
    });
});

describe('Mac payload descriptor admission', () => {
    function rejectsWithoutReading(path: string) {
        const input = {
            readBuffer: () => {
                throw new Error('unsafe payload reached read');
            },
            machLoadCommandBytes: 1024,
            fuseWireBytes: 1024,
            hashChunkBytes: 1024,
        };
        const errors: string[] = [];
        validateMachO(path, 2, 'fixture', errors, input);
        validatePackagedFuses(path, errors, input);
        expect(errors).toEqual([
            'fixture is not a valid thin arm64 Mach-O 2: file is missing',
            'desktop Electron framework fuse wire is missing',
        ]);
    }

    it.each(['symlink', 'directory'] as const)('refuses a %s without reading its bytes', (kind) => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-payload-admission-'));
        fixtureRoots.push(root);
        const path = join(root, 'payload');
        if (kind === 'symlink') {
            write(join(root, 'target'), 'foreign payload');
            symlinkSync('target', path);
        } else {
            mkdirSync(path);
        }
        rejectsWithoutReading(path);
    });

    it.runIf(process.platform !== 'win32')('refuses a FIFO without blocking or reading', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-payload-fifo-'));
        fixtureRoots.push(root);
        const path = join(root, 'payload');
        execFileSync('/usr/bin/mkfifo', [path]);
        rejectsWithoutReading(path);
    });
});

describe('release proof CLI under Node type stripping', () => {
    /**
     * The spec imports the module through Vitest's transform, which is exactly why the
     * strip-only crash was invisible to every gate: only Node's own loader refuses a
     * parameter property (#4503). Spawning the real entry point through the real Node
     * binary covers the loader path — on the broken class the child dies with
     * ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX before any argument handling, so asserting the
     * argument-validation failure (not a syntax error) discriminates the fix.
     */
    it('starts under the real Node loader and fails on missing arguments, not on syntax', () => {
        const script = join(import.meta.dirname, '../releaseProof.ts');
        const result = spawnSync(process.execPath, [script, 'check'], { encoding: 'utf8' });

        expect(result.status).not.toBe(0);
        const output = `${result.stderr ?? ''}${result.stdout ?? ''}`;
        expect(output).not.toContain('ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX');
        expect(output).not.toContain('SyntaxError');
        expect(output).toContain('--candidate is required');
    });
});
