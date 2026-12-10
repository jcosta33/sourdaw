import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, rm } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { PACKAGED_RUNTIME_VERSION_FIELD } from '../electron/packagedRuntimeVersion.ts';

import {
    MAX_JSON_BYTES,
    checkCandidateFiles,
    checkReleaseAssetLimit,
    hashChunks,
    readCandidateFile,
} from './desktopReleaseFile.ts';
import {
    MACOS_ELECTRON_FFMPEG_PATH,
    MACOS_MINIMUM_SYSTEM_VERSION,
    type ElectronReleaseTarget,
} from './electronRuntimeContract.ts';
import { formatSemanticVersion, parseSemanticVersion } from './releaseVersion.ts';
import { parseJsonWithUniqueKeys } from './strictJson.ts';

const MANIFEST = 'desktop-release-assets.json';
const SOURCE_REVISION = /^[0-9a-f]{40}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const RUNTIME_VERSION = new RegExp(`^${PACKAGED_RUNTIME_VERSION_FIELD}$`, 'u');
const RENDERER_URL = 'app://sourdaw/';
const FFMPEG_PATHS = {
    darwin: MACOS_ELECTRON_FFMPEG_PATH,
    win32: 'ffmpeg.dll',
    linux: 'libffmpeg.so',
} as const;

const TARGETS = [
    {
        format: 'dmg',
        platform: 'darwin',
        arch: 'arm64',
        assetName: (version: string) => `Sourdaw-${version}-arm64.dmg`,
        launchMethod: 'mount read-only and launch Sourdaw.app',
    },
    {
        format: 'zip',
        platform: 'darwin',
        arch: 'arm64',
        assetName: (version: string) => `Sourdaw-${version}-arm64-mac.zip`,
        launchMethod: 'extract with ditto and launch Sourdaw.app',
    },
    {
        format: 'nsis',
        platform: 'win32',
        arch: 'x64',
        assetName: (version: string) => `Sourdaw Setup ${version}.exe`,
        launchMethod: 'NSIS silent per-user install and launch Sourdaw.exe',
    },
    {
        format: 'appimage',
        platform: 'linux',
        arch: 'x64',
        assetName: (version: string) => `Sourdaw-${version}.AppImage`,
        launchMethod: 'AppImage --appimage-extract, then AppRun under Xvfb in CI',
    },
] as const satisfies readonly (Pick<ElectronReleaseTarget, 'platform' | 'arch'> & {
    format: string;
    assetName: (version: string) => string;
    launchMethod: string;
})[];

type DesktopTarget = (typeof TARGETS)[number];
type DesktopAsset = { target: DesktopTarget; name: string; size: number; sha256: string };

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(message: string): never {
    throw new Error(message);
}

async function readJson(root: string, name: string): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of readCandidateFile(root, name)) {
        chunks.push(chunk);
        size += chunk.length;
    }
    if (size > MAX_JSON_BYTES) {
        fail(`${name}: exceeds ${MAX_JSON_BYTES} bytes`);
    }
    const source = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
    return parseJsonWithUniqueKeys<unknown>(source, name);
}

function readAsset(value: unknown, version: string): DesktopAsset {
    if (!isRecord(value) || Object.keys(value).length !== 6) {
        fail('manifest asset must contain format, platform, arch, name, size, and sha256');
    }
    const { format, platform, arch, name, size, sha256 } = value;
    const target = TARGETS.find((entry) => entry.format === format);
    if (target === undefined) {
        fail('manifest has an unsupported desktop format');
    }
    if (platform !== target.platform || arch !== target.arch) {
        fail(`${target.format} asset must target ${target.platform}/${target.arch}`);
    }
    const expectedName = target.assetName(version);
    if (name !== expectedName) {
        fail(`${target.format} asset name must be ${expectedName}`);
    }
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1) {
        fail(`${name}: manifest size must be a positive safe integer`);
    }
    checkReleaseAssetLimit(name, size);
    if (typeof sha256 !== 'string' || !SHA256.test(sha256)) {
        fail(`${name}: manifest SHA-256 must be 64 lowercase hexadecimal characters`);
    }
    return { target, name, size, sha256 };
}

function readManifest(value: unknown, version: string, revision: string): DesktopAsset[] {
    if (!isRecord(value) || Object.keys(value).length !== 4 || value.schemaVersion !== 1) {
        fail('expected a desktop asset manifest with schemaVersion 1');
    }
    if (value.version !== version) {
        fail('manifest version does not match the expected version');
    }
    if (value.sourceRevision !== revision) {
        fail('manifest revision does not match the expected revision');
    }
    if (!Array.isArray(value.assets) || value.assets.length !== TARGETS.length) {
        fail('manifest must describe all four desktop formats');
    }
    const assets = value.assets.map((asset: unknown) => readAsset(asset, version));
    const formats = new Set<string>();
    for (const { target } of assets) {
        if (formats.has(target.format)) {
            fail(`manifest repeats the ${target.format} format`);
        }
        formats.add(target.format);
    }
    return assets;
}

function packageAndReceiptNames(assets: readonly Pick<DesktopAsset, 'name' | 'target'>[]): string[] {
    return assets.flatMap(({ name, target }) => [name, `${target.format}.json`]);
}

function checkSmokeObservations(
    receipt: Record<string, unknown>,
    platform: DesktopTarget['platform'],
    label: string
): void {
    const { plugin } = receipt;
    if (
        receipt.renderer !== 'launch-screen' ||
        receipt.rendererUrlPrefix !== RENDERER_URL ||
        receipt.sample !== `${RENDERER_URL}samples/levain/bassoon/PSBassoon_A1_v1_1.wav` ||
        receipt.nativeIpc !== 'is_scan_path_authorized returned true' ||
        !isRecord(plugin) ||
        plugin.descriptorId !== 'com.sourdaw.harness-tone' ||
        plugin.format !== 'clap' ||
        plugin.matchesInstalledFixture !== true
    ) {
        fail(`${label}: basic smoke observations are incomplete`);
    }
    if (platform === 'darwin' && receipt.minimumSystemVersion !== MACOS_MINIMUM_SYSTEM_VERSION) {
        fail(`${label}: smoke receipt must report minimumSystemVersion ${MACOS_MINIMUM_SYSTEM_VERSION}`);
    }
}

type RuntimeContract = {
    electronVersion: string;
    nodeVersion: string;
    revision: string;
    ffmpeg: { revision: string };
    licenseSha256: string;
    targets: { platform: string; arch: string; noticesSha256: string }[];
};

function readRuntimeContract(source: string): RuntimeContract {
    const value = parseJsonWithUniqueKeys<unknown>(source, 'pinned Electron runtime contract');
    if (!isRecord(value) || !isRecord(value.node) || !isRecord(value.ffmpeg) || !Array.isArray(value.targets)) {
        fail('strict provenance: invalid pinned runtime contract');
    }
    const targets = value.targets.map((entry) => {
        if (
            !isRecord(entry) ||
            typeof entry.platform !== 'string' ||
            typeof entry.arch !== 'string' ||
            typeof entry.noticesSha256 !== 'string'
        ) {
            fail('strict provenance: invalid pinned runtime target');
        }
        return { platform: entry.platform, arch: entry.arch, noticesSha256: entry.noticesSha256 };
    });
    const nodeVersion = typeof value.node.version === 'string' ? value.node.version.replace(/^v/u, '') : '';
    if (
        typeof value.version !== 'string' ||
        !RUNTIME_VERSION.test(value.version) ||
        !RUNTIME_VERSION.test(nodeVersion)
    ) {
        fail('strict provenance: invalid pinned Node or Electron version');
    }
    if (
        typeof value.revision !== 'string' ||
        typeof value.ffmpeg.revision !== 'string' ||
        typeof value.licenseSha256 !== 'string'
    ) {
        fail('strict provenance: invalid pinned runtime revisions and digests');
    }
    return {
        electronVersion: value.version,
        nodeVersion,
        revision: value.revision,
        ffmpeg: { revision: value.ffmpeg.revision },
        licenseSha256: value.licenseSha256,
        targets,
    };
}

function checkRuntimeObservation(
    value: unknown,
    asset: DesktopAsset,
    revision: string,
    expected: RuntimeContract,
    label: string
): void {
    if (
        !isRecord(value) ||
        Object.keys(value).length !== 8 ||
        value.channel !== 'stdout' ||
        typeof value.node !== 'string' ||
        !RUNTIME_VERSION.test(value.node) ||
        typeof value.electron !== 'string' ||
        !RUNTIME_VERSION.test(value.electron)
    ) {
        fail(`${label}: expected exactly one valid packaged runtime version observation from stdout`);
    }
    if (
        value.artifactSha256 !== asset.sha256 ||
        value.head !== revision ||
        value.platform !== asset.target.platform ||
        value.arch !== asset.target.arch ||
        value.launchMethod !== asset.target.launchMethod
    ) {
        fail(`${label}: packaged runtime version observation has the wrong artifact or launch binding`);
    }
    if (value.node !== expected.nodeVersion || value.electron !== expected.electronVersion) {
        fail(
            `${label}: packaged runtime version observation does not match pinned Node ${expected.nodeVersion} and Electron ${expected.electronVersion}`
        );
    }
}

function validateRuntimeProvenance(
    value: unknown,
    expected: Awaited<ReturnType<typeof expectedRuntime>>,
    ffmpegPath: string,
    label: string
): void {
    if (
        !isRecord(value) ||
        value.electronRevision !== expected.contract.revision ||
        value.ffmpegRevision !== expected.contract.ffmpeg.revision ||
        !Array.isArray(value.files)
    ) {
        fail(`${label}: runtime provenance does not match pinned source`);
    }
    const expectedFiles = new Map(expected.files);
    let observedFfmpeg = false;
    for (const file of value.files) {
        if (
            !isRecord(file) ||
            typeof file.path !== 'string' ||
            typeof file.sha256 !== 'string' ||
            !SHA256.test(file.sha256)
        ) {
            fail(`${label}: malformed runtime provenance file observation`);
        }
        if (file.path === ffmpegPath) {
            if (observedFfmpeg) {
                fail(`${label}: duplicate FFmpeg observation`);
            }
            observedFfmpeg = true;
            continue;
        }
        if (expectedFiles.get(file.path) !== file.sha256) {
            fail(`${label}: runtime legal provenance does not match pinned source`);
        }
        expectedFiles.delete(file.path);
    }
    if (!observedFfmpeg || expectedFiles.size > 0) {
        fail(`${label}: runtime legal provenance does not match pinned source`);
    }
}

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
    return execFileSync('git', args, {
        cwd,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 8 * 1024 * 1024,
    });
}

function gitBytes(cwd: string, args: string[], env: NodeJS.ProcessEnv): Buffer {
    return execFileSync('git', args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 8 * 1024 * 1024,
    });
}

function assertSupportedLegalAttributes(attributes: string): void {
    const fields = attributes.split('\0');
    const allowed = new Map([
        ['filter', new Set(['unspecified', 'unset'])],
        ['ident', new Set(['unspecified', 'unset'])],
        ['working-tree-encoding', new Set(['unspecified', 'unset'])],
        ['text', new Set(['unspecified', 'unset', 'auto'])],
        ['eol', new Set(['unspecified', 'unset'])],
        ['crlf', new Set(['unspecified', 'unset'])],
    ]);
    for (let index = 1; index < fields.length; index += 3) {
        const attribute = fields[index];
        const value = fields[index + 1];
        if (!allowed.get(attribute ?? '')?.has(value ?? '')) {
            fail(`strict provenance: unsupported ${String(attribute)} legal checkout transform`);
        }
    }
}

function legalTreePaths(tree: Buffer): string[] {
    return new TextDecoder('utf-8', { fatal: true })
        .decode(tree)
        .split('\0')
        .filter(Boolean)
        .map((row) => {
            const match = /^(100644|100755) blob [0-9a-f]{40}\tpublic\/legal\/(.+)$/u.exec(row);
            if (!match) {
                fail('strict provenance: unsupported legal tree entry');
            }
            return match[2]!;
        });
}

function legalFileBytes(
    path: string,
    revision: string,
    platform: string,
    root: string,
    env: NodeJS.ProcessEnv
): Buffer {
    const object = `${revision}:public/legal/${path}`;
    let args: string[];
    if (platform === 'win32') {
        args = [
            `--attr-source=${revision}`,
            '-c',
            `core.attributesFile=${join(root, 'no-attributes')}`,
            '-c',
            'core.autocrlf=true',
            'cat-file',
            '--filters',
            object,
        ];
    } else {
        args = ['cat-file', 'blob', object];
    }
    return gitBytes(root, args, env);
}

async function buildExpectedRuntime(revision: string, platform: string, arch: string) {
    const cwd = process.cwd();
    const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TMPDIR: process.env.TMPDIR,
        GIT_CONFIG_GLOBAL: devNull,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_ATTR_NOSYSTEM: '1',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_NO_LAZY_FETCH: '1',
    };
    const sourceObjects = git(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'objects'], env).trim();
    if (!isAbsolute(sourceObjects)) {
        fail('strict provenance: trusted Git object path is not absolute');
    }
    const temp = await mkdtemp(join(tmpdir(), 'desktop-provenance-'));
    try {
        const bare = join(temp, 'repo.git');
        git(temp, ['init', '--bare', '--template=', bare], env);
        const isolated = { ...env, GIT_DIR: bare, GIT_OBJECT_DIRECTORY: sourceObjects };
        const resolved = git(temp, ['rev-parse', `${revision}^{commit}`], isolated).trim();
        if (resolved !== revision) {
            fail('strict provenance: expected revision must name an exact Git commit');
        }
        const source = git(temp, ['show', `${revision}:public/legal/ELECTRON-SOURCES.json`], isolated);
        const contract = readRuntimeContract(source);
        const matchingTargets = contract.targets.filter((item) => item.platform === platform && item.arch === arch);
        const target = matchingTargets[0];
        if (
            matchingTargets.length !== 1 ||
            !/^[0-9a-f]{40}$/u.test(contract.revision) ||
            !/^[0-9a-f]{40}$/u.test(contract.ffmpeg.revision) ||
            !SHA256.test(contract.licenseSha256) ||
            !target ||
            !SHA256.test(target.noticesSha256)
        ) {
            fail('strict provenance: invalid pinned runtime contract');
        }
        const prefix = platform === 'darwin' ? 'Contents/Resources/legal/' : 'resources/legal/';
        const paths = legalTreePaths(
            gitBytes(temp, ['ls-tree', '-rz', '--full-tree', revision, 'public/legal'], isolated)
        );
        const result = new Map<string, string>();
        for (const path of paths) {
            const attrs = git(
                temp,
                [
                    '-c',
                    `core.attributesFile=${join(temp, 'no-attributes')}`,
                    'check-attr',
                    '--source',
                    revision,
                    '-z',
                    'filter',
                    'ident',
                    'working-tree-encoding',
                    'eol',
                    'text',
                    'crlf',
                    '--',
                    `public/legal/${path}`,
                ],
                isolated
            );
            assertSupportedLegalAttributes(attrs);
            result.set(
                prefix + path,
                createHash('sha256')
                    .update(legalFileBytes(path, revision, platform, temp, isolated))
                    .digest('hex')
            );
        }
        const licensePath = `${prefix}electron-LICENSE.txt`;
        const noticesPath = `${prefix}electron-LICENSES.chromium.html`;
        if (result.has(licensePath) || result.has(noticesPath)) {
            fail('strict provenance: legal tree collides with reserved Electron notices');
        }
        result.set(licensePath, contract.licenseSha256);
        result.set(noticesPath, target.noticesSha256);
        return { contract, files: result };
    } finally {
        await rm(temp, { recursive: true, force: true });
    }
}

const runtimeExpectations = new Map<string, ReturnType<typeof buildExpectedRuntime>>();

function expectedRuntime(revision: string, platform: string, arch: string) {
    const key = `${revision}:${platform}:${arch}`;
    let expectation = runtimeExpectations.get(key);
    if (expectation === undefined) {
        expectation = buildExpectedRuntime(revision, platform, arch);
        runtimeExpectations.set(key, expectation);
    }
    return expectation;
}

async function checkReceipt(receipt: unknown, asset: DesktopAsset, revision: string, strict = false) {
    const { target, name, sha256 } = asset;
    const label = `${target.format}.json`;
    if (!isRecord(receipt) || receipt.status !== 'passed') {
        fail(`${label}: smoke did not pass`);
    }
    if (receipt.head !== revision) {
        fail(`${label}: smoke receipt has the wrong source revision`);
    }
    if (
        receipt.format !== target.format ||
        receipt.platform !== target.platform ||
        receipt.arch !== target.arch ||
        receipt.launchMethod !== target.launchMethod
    ) {
        fail(`${label}: smoke receipt has the wrong format, platform, architecture, or launch method`);
    }
    const { artifact } = receipt;
    if (!isRecord(artifact) || artifact.name !== name || artifact.sha256 !== sha256) {
        fail(`${label}: artifact identity does not match the manifest`);
    }
    checkSmokeObservations(receipt, target.platform, label);
    if (strict) {
        const expected = await expectedRuntime(revision, target.platform, target.arch);
        checkRuntimeObservation(receipt.runtimeObservation, asset, revision, expected.contract, label);
        validateRuntimeProvenance(receipt.runtimeProvenance, expected, FFMPEG_PATHS[target.platform], label);
        return expected.files;
    }
}

async function hashAsset(root: string, name: string, expectedSize: number): Promise<string> {
    const { size, sha256 } = await hashChunks(readCandidateFile(root, name, expectedSize));
    if (size !== expectedSize) {
        fail(`${name}: size does not match the manifest`);
    }
    return sha256;
}

async function validateInputs(root: string, version: string, revision: string): Promise<void> {
    if (formatSemanticVersion(parseSemanticVersion(version, 'Expected version')) !== version) {
        fail('Expected version must be a plain X.Y.Z version with representable components');
    }
    if (!SOURCE_REVISION.test(revision)) {
        fail('Expected revision must be a full lowercase Git SHA');
    }
    if (!(await lstat(root)).isDirectory()) {
        fail('expected a regular candidate directory');
    }
}

export async function verifyManifestAssets(
    root: string,
    version: string,
    revision: string,
    options: { strict: boolean; formats?: readonly string[] }
) {
    await validateInputs(root, version, revision);
    const assets = readManifest(await readJson(root, MANIFEST), version, revision);
    const selected =
        options.formats === undefined
            ? assets
            : assets.filter((asset) => options.formats!.includes(asset.target.format));
    if (selected.length === 0 || (options.formats !== undefined && selected.length !== options.formats.length)) {
        fail('expected unique supported desktop formats');
    }
    await checkCandidateFiles(
        root,
        [MANIFEST, ...packageAndReceiptNames(selected)],
        [MANIFEST, ...packageAndReceiptNames(assets)]
    );
    const verified = [];
    for (const asset of selected) {
        const legalFiles = await checkReceipt(
            await readJson(root, `${asset.target.format}.json`),
            asset,
            revision,
            options.strict
        );
        if ((await hashAsset(root, asset.name, asset.size)) !== asset.sha256) {
            fail(`${asset.name}: SHA-256 does not match the manifest`);
        }
        verified.push({ ...asset, legalFiles });
    }
    return verified;
}

async function printManifest(root: string, version: string, revision: string, strict: boolean): Promise<void> {
    const packages = TARGETS.map((target) => ({ target, name: target.assetName(version) }));
    await checkCandidateFiles(root, packageAndReceiptNames(packages));
    const assets = [];
    for (const { target, name } of packages) {
        const metadata = await lstat(join(root, name));
        const { size } = metadata;
        checkReleaseAssetLimit(name, size);
        if (size === 0) {
            fail(`${name}: package must be nonempty`);
        }
        const sha256 = await hashAsset(root, name, size);
        const receipt = await readJson(root, `${target.format}.json`);
        const asset = { target, name, size, sha256 };
        await checkReceipt(receipt, asset, revision, strict);
        assets.push({ format: target.format, platform: target.platform, arch: target.arch, name, size, sha256 });
    }
    const manifest = { schemaVersion: 1, version, sourceRevision: revision, assets };
    process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
}

async function main(args: readonly string[]): Promise<void> {
    const usage =
        'Usage: node scripts/verifyDesktopReleaseAssets.ts [--strict] [--print-manifest] <candidate-directory> <X.Y.Z> <40-hex-sha> (strict source inputs come from this checkout)';
    if (args.length === 1 && args[0] === '--help') {
        process.stdout.write(`${usage}\n`);
        return;
    }
    let index = 0;
    let assemble = false;
    let strict = false;
    while (args[index] === '--strict' || args[index] === '--print-manifest') {
        const flag = args[index];
        if (flag === '--strict' && !strict) {
            strict = true;
        } else if (flag === '--print-manifest' && !assemble) {
            assemble = true;
        } else {
            fail(usage);
        }
        index += 1;
    }
    const positional = args.slice(index);
    const [root, version, revision] = positional;
    if (positional.length !== 3 || root === undefined || version === undefined || revision === undefined) {
        fail(usage);
    }
    if (assemble) {
        await validateInputs(root, version, revision);
        await printManifest(root, version, revision, strict);
        return;
    }
    await verifyManifestAssets(root, version, revision, { strict });
    process.stdout.write(
        `Verified four desktop asset digests and smoke receipts for ${version} at ${revision}${strict ? ', including installed runtime provenance and observed Node and Electron versions' : ''}\n`
    );
}

if (import.meta.main) {
    try {
        await main(process.argv.slice(2));
    } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    }
}
