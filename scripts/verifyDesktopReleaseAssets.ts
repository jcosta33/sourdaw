import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { MACOS_MINIMUM_SYSTEM_VERSION, type ElectronReleaseTarget } from './electronRuntimeContract.ts';
import { formatSemanticVersion, parseSemanticVersion } from './releaseVersion.ts';
import { parseJsonWithUniqueKeys } from './strictJson.ts';

const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = constants;

const MANIFEST = 'desktop-release-assets.json';
const MAX_JSON_BYTES = 16 * 1024;
const GITHUB_RELEASE_ASSET_LIMIT_BYTES = 2 * 1024 ** 3;
const SOURCE_REVISION = /^[0-9a-f]{40}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const RENDERER_URL = 'app://sourdaw/';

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

function checkReleaseAssetLimit(name: string, size: number | bigint): void {
    if (size >= GITHUB_RELEASE_ASSET_LIMIT_BYTES) {
        fail(`${name}: GitHub release assets must be smaller than 2 GiB`);
    }
}

async function* readCandidateFile(root: string, name: string, expectedAssetSize?: number): AsyncGenerator<Buffer> {
    const path = join(root, name);
    const file = await open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
        const metadata = await file.stat({ bigint: true });
        if (!metadata.isFile()) {
            fail(`${name}: expected a regular file`);
        }
        if (O_NOFOLLOW === 0) {
            const entry = await lstat(path, { bigint: true });
            if (!entry.isFile() || entry.dev !== metadata.dev || entry.ino !== metadata.ino) {
                fail(`${name}: expected a regular file`);
            }
        }
        if (expectedAssetSize === undefined) {
            if (metadata.size > MAX_JSON_BYTES) {
                fail(`${name}: exceeds ${MAX_JSON_BYTES} bytes`);
            }
        } else {
            checkReleaseAssetLimit(name, metadata.size);
            if (metadata.size !== BigInt(expectedAssetSize)) {
                fail(`${name}: size does not match the manifest`);
            }
        }
        // The inclusive end allows one extra byte to detect growth after stat.
        const end = expectedAssetSize ?? MAX_JSON_BYTES;
        const stream: AsyncIterable<unknown> = file.createReadStream({ start: 0, end, autoClose: false });
        for await (const chunk of stream) {
            if (!Buffer.isBuffer(chunk)) {
                fail(`${name}: expected binary input`);
            }
            yield chunk;
        }
    } finally {
        await file.close();
    }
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

async function checkCandidateFiles(root: string, names: readonly string[]): Promise<void> {
    if (new Set(names.map((name) => name.toLowerCase())).size !== names.length) {
        fail('candidate filenames must be unique ignoring case');
    }
    const expected = new Set(names);
    const entries = await readdir(root, { withFileTypes: true });
    for (const entry of entries) {
        if (!expected.delete(entry.name)) {
            fail(`unexpected entry ${entry.name}`);
        }
        if (!entry.isFile()) {
            fail(`${entry.name}: expected a regular file`);
        }
    }
    if (expected.size > 0) {
        fail(`missing candidate file ${Array.from(expected).sort().join(', ')}`);
    }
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

function checkReceipt(receipt: unknown, asset: DesktopAsset, revision: string): void {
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
}

async function hashAsset(root: string, name: string, expectedSize: number): Promise<string> {
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of readCandidateFile(root, name, expectedSize)) {
        size += chunk.length;
        hash.update(chunk);
    }
    if (size !== expectedSize) {
        fail(`${name}: size does not match the manifest`);
    }
    return hash.digest('hex');
}

async function printManifest(root: string, version: string, revision: string): Promise<void> {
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
        checkReceipt(receipt, { target, name, size, sha256 }, revision);
        assets.push({ format: target.format, platform: target.platform, arch: target.arch, name, size, sha256 });
    }
    const manifest = { schemaVersion: 1, version, sourceRevision: revision, assets };
    process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
}

async function main(args: readonly string[]): Promise<void> {
    const usage =
        'Usage: node scripts/verifyDesktopReleaseAssets.ts [--print-manifest] <candidate-directory> <X.Y.Z> <40-hex-sha>';
    if (args.length === 1 && args[0] === '--help') {
        process.stdout.write(`${usage}\n`);
        return;
    }
    const assemble = args[0] === '--print-manifest';
    const positional = assemble ? args.slice(1) : args;
    const [root, version, revision] = positional;
    if (positional.length !== 3 || root === undefined || version === undefined || revision === undefined) {
        fail(usage);
    }
    if (formatSemanticVersion(parseSemanticVersion(version, 'Expected version')) !== version) {
        fail('Expected version must be a plain X.Y.Z version with representable components');
    }
    if (!SOURCE_REVISION.test(revision)) {
        fail('Expected revision must be a full lowercase Git SHA');
    }
    if (!(await lstat(root)).isDirectory()) {
        fail('expected a regular candidate directory');
    }
    if (assemble) {
        await printManifest(root, version, revision);
        return;
    }
    const assets = readManifest(await readJson(root, MANIFEST), version, revision);
    await checkCandidateFiles(root, [MANIFEST, ...packageAndReceiptNames(assets)]);
    for (const asset of assets) {
        const receipt = await readJson(root, `${asset.target.format}.json`);
        checkReceipt(receipt, asset, revision);
        if ((await hashAsset(root, asset.name, asset.size)) !== asset.sha256) {
            fail(`${asset.name}: SHA-256 does not match the manifest`);
        }
    }
    process.stdout.write(`Verified four desktop asset digests and smoke receipts for ${version} at ${revision}\n`);
}

if (import.meta.main) {
    try {
        await main(process.argv.slice(2));
    } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    }
}
