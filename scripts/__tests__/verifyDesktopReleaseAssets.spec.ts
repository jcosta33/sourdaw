// @vitest-environment node

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    renameSync,
    rmSync,
    symlinkSync,
    truncateSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

const CLI = resolve('scripts/verifyDesktopReleaseAssets.ts');
const VERSION = '0.12.3';
const REVISION = 'a'.repeat(40);
const OTHER_REVISION = 'b'.repeat(40);
const MANIFEST = 'desktop-release-assets.json';
const RELEASE_ASSET_LIMIT = 2_147_483_648;
const STREAM_STARTED = 'test observer: candidate stream started';
const roots: string[] = [];

type FixtureAsset = { format: string; platform: string; arch: string; name: string; sha256: string; size: number };

const PACKAGES = [
    {
        format: 'dmg',
        platform: 'darwin',
        arch: 'arm64',
        name: `Sourdaw-${VERSION}-arm64.dmg`,
        launchMethod: 'mount read-only and launch Sourdaw.app',
    },
    {
        format: 'zip',
        platform: 'darwin',
        arch: 'arm64',
        name: `Sourdaw-${VERSION}-arm64-mac.zip`,
        launchMethod: 'extract with ditto and launch Sourdaw.app',
    },
    {
        format: 'nsis',
        platform: 'win32',
        arch: 'x64',
        name: `Sourdaw Setup ${VERSION}.exe`,
        launchMethod: 'NSIS silent per-user install and launch Sourdaw.exe',
    },
    {
        format: 'appimage',
        platform: 'linux',
        arch: 'x64',
        name: `Sourdaw-${VERSION}.AppImage`,
        launchMethod: 'AppImage --appimage-extract, then AppRun under Xvfb in CI',
    },
] as const;

function fixture(assetName: (name: string) => string = (name) => name) {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-release-assets-'));
    roots.push(root);
    const assets = PACKAGES.map(({ name: defaultName, format, platform, arch, launchMethod }) => {
        const bytes = Buffer.from(format);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const name = assetName(defaultName);
        writeFileSync(join(root, name), bytes);
        return {
            asset: { name, format, platform, arch, sha256, size: bytes.length },
            receipt: {
                head: REVISION,
                platform,
                arch,
                format,
                launchMethod,
                status: 'passed',
                minimumSystemVersion: platform === 'darwin' ? '13.0' : undefined,
                artifact: { name, sha256 },
                renderer: 'launch-screen',
                rendererUrlPrefix: 'app://sourdaw/',
                sample: 'app://sourdaw/samples/levain/bassoon/PSBassoon_A1_v1_1.wav',
                nativeIpc: 'is_scan_path_authorized returned true',
                plugin: { descriptorId: 'com.sourdaw.harness-tone', format: 'clap', matchesInstalledFixture: true },
            },
        };
    });
    const [dmg, zip, nsis, appimage] = assets;
    if (dmg === undefined || zip === undefined || nsis === undefined || appimage === undefined) {
        throw new Error('The fixture needs all four formats');
    }
    const manifest: { schemaVersion: number; version: string; sourceRevision: string; assets: FixtureAsset[] } = {
        schemaVersion: 1,
        version: VERSION,
        sourceRevision: REVISION,
        assets: assets.map(({ asset }) => asset),
    };
    const writeManifest = () => writeFileSync(join(root, MANIFEST), JSON.stringify(manifest));
    writeManifest();
    for (const { receipt } of assets) {
        writeFileSync(join(root, `${receipt.format}.json`), JSON.stringify(receipt));
    }
    return { root, manifest, writeManifest, dmg, zip, nsis };
}

function run(root: string, version = VERSION, revision = REVISION, preload?: string, strict = false) {
    const nodeArgs = preload === undefined ? [] : ['--import', preload];
    return spawnSync(process.execPath, [...nodeArgs, CLI, ...(strict ? ['--strict'] : []), root, version, revision], {
        encoding: 'utf8',
    });
}

function assemble(root: string, revision = REVISION) {
    return spawnSync(process.execPath, [CLI, '--print-manifest', root, VERSION, revision], { encoding: 'utf8' });
}

function assembleStrict(root: string, revision: string) {
    return spawnSync(process.execPath, [CLI, '--print-manifest', '--strict', root, VERSION, revision], {
        encoding: 'utf8',
    });
}

function expectFailure(result: ReturnType<typeof run>, message: string): void {
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.stdout).toBe('');
}

function expectRefusal(root: string, message: string, version = VERSION, revision = REVISION): void {
    expectFailure(run(root, version, revision), message);
}

function observeCandidateStream(candidatePath: string): string {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-release-stream-observer-'));
    roots.push(root);
    const preload = join(root, 'observe.mjs');
    writeFileSync(
        preload,
        `
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';

const open = fs.open;
fs.open = async (path, ...options) => {
    const file = await open(path, ...options);
    if (path === ${JSON.stringify(candidatePath)}) {
        file.createReadStream = () => { throw new Error(${JSON.stringify(STREAM_STARTED)}); };
    }
    return file;
};
syncBuiltinESMExports();
`
    );
    return preload;
}

afterEach(() => {
    for (const root of roots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});

describe('desktop release asset manifest assembly', () => {
    it('requires installed runtime provenance in strict manifest printing', () => {
        const { root } = fixture();
        rmSync(join(root, MANIFEST));
        const revision = '1e64779544ecb505ffec745d66168ad7270a4e34';
        for (const item of PACKAGES) {
            const receiptPath = join(root, `${item.format}.json`);
            const receipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as { head: string };
            receipt.head = revision;
            writeFileSync(receiptPath, JSON.stringify(receipt));
        }

        const result = assembleStrict(root, revision);

        expectFailure(result, 'dmg.json: runtime provenance does not match pinned source');
    });
    it('prints a manifest derived from four packages that the verifier accepts', () => {
        const { root, manifest } = fixture();
        rmSync(join(root, MANIFEST));

        const result = assemble(root);

        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual(manifest);
        writeFileSync(join(root, MANIFEST), result.stdout, { flag: 'wx' });
        expect(run(root).status).toBe(0);
    });

    it('emits no manifest when package bytes disagree with the smoke receipt', () => {
        const { root, dmg } = fixture();
        rmSync(join(root, MANIFEST));
        writeFileSync(join(root, dmg.asset.name), 'DMG');

        expectFailure(assemble(root), 'dmg.json: artifact identity');
    });

    it('emits no manifest when the smoke receipts belong to another source revision', () => {
        const { root } = fixture();
        rmSync(join(root, MANIFEST));

        expectFailure(assemble(root, OTHER_REVISION), 'dmg.json: smoke receipt has the wrong source revision');
    });

    it('refuses a directory that already contains a manifest', () => {
        const { root } = fixture();

        expectFailure(assemble(root), `unexpected entry ${MANIFEST}`);
    });
});

describe('desktop release asset verification CLI', () => {
    it('requires installed runtime provenance in strict verification while retaining legacy invocation', () => {
        const { root, manifest, writeManifest } = fixture();
        const legacy = run(root);
        expect(legacy.status, legacy.stderr).toBe(0);
        const revision = '1e64779544ecb505ffec745d66168ad7270a4e34';
        manifest.sourceRevision = revision;
        writeManifest();
        for (const item of PACKAGES) {
            const receiptPath = join(root, `${item.format}.json`);
            const receipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as { head: string };
            receipt.head = revision;
            writeFileSync(receiptPath, JSON.stringify(receipt));
        }

        const result = run(root, VERSION, revision, undefined, true);

        expectFailure(result, 'dmg.json: runtime provenance does not match pinned source');
    });
    it('checks real bytes and smoke receipts for all four formats', () => {
        const { root } = fixture();
        const result = run(root);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain(
            `Verified four desktop asset digests and smoke receipts for ${VERSION} at ${REVISION}`
        );
    });

    it('refuses an altered asset of the same size', () => {
        const { root, dmg } = fixture();
        writeFileSync(join(root, dmg.asset.name), 'DMG');
        expectRefusal(root, `${dmg.asset.name}: SHA-256 does not match the manifest`);
    });

    it('refuses a size that differs from the manifest before streaming', () => {
        const { root, dmg } = fixture();
        const path = join(root, dmg.asset.name);
        const preload = observeCandidateStream(path);
        expectFailure(run(root, VERSION, REVISION, preload), STREAM_STARTED);
        writeFileSync(path, 'longer');
        expectFailure(run(root, VERSION, REVISION, preload), `${dmg.asset.name}: size does not match the manifest`);
    });

    it('requires package sizes below the GitHub release asset ceiling', () => {
        const { root, manifest, writeManifest, dmg } = fixture();
        manifest.assets[0] = { ...dmg.asset, size: RELEASE_ASSET_LIMIT - 1 };
        writeManifest();
        expectRefusal(root, `${dmg.asset.name}: size does not match the manifest`);
        manifest.assets[0] = { ...dmg.asset, size: RELEASE_ASSET_LIMIT };
        writeManifest();
        expectRefusal(root, `${dmg.asset.name}: GitHub release assets must be smaller than 2 GiB`);
    });

    it.runIf(process.platform !== 'win32')('refuses an actual package at the release ceiling before streaming', () => {
        const { root, manifest, writeManifest, dmg } = fixture();
        const path = join(root, dmg.asset.name);
        const preload = observeCandidateStream(path);
        truncateSync(path, RELEASE_ASSET_LIMIT);
        manifest.assets[0] = { ...dmg.asset, size: RELEASE_ASSET_LIMIT - 1 };
        writeManifest();
        expectFailure(
            run(root, VERSION, REVISION, preload),
            `${dmg.asset.name}: GitHub release assets must be smaller than 2 GiB`
        );
    });

    it('binds the manifest to the independently supplied version and revision', () => {
        const { root } = fixture();
        expectRefusal(root, 'manifest version does not match', '0.12.4');
        expectRefusal(root, 'manifest revision does not match', VERSION, OTHER_REVISION);
    });

    it.each(PACKAGES)('refuses a hash-matching $format asset named for the wrong version', ({ name, format }) => {
        const { root } = fixture((filename) => (filename === name ? filename.replace(VERSION, '0.12.2') : filename));
        expectRefusal(root, `${format} asset name must be ${name}`);
    });

    it('refuses duplicate JSON keys, even when both values agree', () => {
        const { root, manifest, dmg } = fixture();
        const source = JSON.stringify(manifest).replace(
            `"version":"${VERSION}"`,
            `"version":"${VERSION}","version":"${VERSION}"`
        );
        writeFileSync(join(root, MANIFEST), source);
        expectRefusal(root, `${MANIFEST}: duplicate key`);
        writeFileSync(join(root, MANIFEST), JSON.stringify(manifest));
        const receipt = JSON.stringify(dmg.receipt).replace('"status":"passed"', '"status":"passed","status":"passed"');
        writeFileSync(join(root, 'dmg.json'), receipt);
        expectRefusal(root, 'dmg.json: duplicate key');
    });

    it('refuses oversized manifests and receipts before streaming', () => {
        const { root, manifest, dmg } = fixture();
        const padding = ' '.repeat(64 * 1024);
        const manifestPath = join(root, MANIFEST);
        const manifestPreload = observeCandidateStream(manifestPath);
        expectFailure(run(root, VERSION, REVISION, manifestPreload), STREAM_STARTED);
        writeFileSync(manifestPath, JSON.stringify(manifest) + padding);
        expectFailure(run(root, VERSION, REVISION, manifestPreload), `${MANIFEST}: exceeds`);
        writeFileSync(manifestPath, JSON.stringify(manifest));

        const receiptPath = join(root, 'dmg.json');
        const receiptPreload = observeCandidateStream(receiptPath);
        expectFailure(run(root, VERSION, REVISION, receiptPreload), STREAM_STARTED);
        writeFileSync(receiptPath, JSON.stringify(dmg.receipt) + padding);
        expectFailure(run(root, VERSION, REVISION, receiptPreload), 'dmg.json: exceeds');
    });

    it('refuses repeated or missing formats', () => {
        const { root, manifest, writeManifest, dmg } = fixture();
        manifest.assets.splice(1, 1, dmg.asset);
        writeManifest();
        expectRefusal(root, 'manifest repeats the dmg format');
        manifest.assets.pop();
        writeManifest();
        expectRefusal(root, 'manifest must describe all four desktop formats');
    });

    it('refuses a format with the wrong platform architecture', () => {
        const { root, manifest, writeManifest, nsis } = fixture();
        manifest.assets[2] = { ...nsis.asset, arch: 'arm64' };
        writeManifest();
        expectRefusal(root, 'nsis asset must target win32/x64');
    });

    it('refuses a non-flat artifact path or unexpected entry', () => {
        const { root, manifest, writeManifest, dmg } = fixture();
        manifest.assets[0] = { ...dmg.asset, name: `../${dmg.asset.name}` };
        writeManifest();
        expectRefusal(root, `dmg asset name must be ${dmg.asset.name}`);
        manifest.assets[0] = dmg.asset;
        writeManifest();
        mkdirSync(join(root, 'nested'));
        expectRefusal(root, 'unexpected entry nested');
    });

    it('requires every file under its exact name', () => {
        const { root } = fixture();
        renameSync(join(root, 'dmg.json'), join(root, 'DmG.json'));
        expectRefusal(root, 'unexpected entry DmG.json');
        rmSync(join(root, 'DmG.json'));
        expectRefusal(root, 'missing candidate file dmg.json');
    });

    it.runIf(process.platform !== 'win32')('refuses symlinks to files with matching bytes', () => {
        const { root, dmg } = fixture();
        const external = mkdtempSync(join(tmpdir(), 'sourdaw-release-external-'));
        roots.push(external);
        writeFileSync(join(external, dmg.asset.name), 'dmg');
        rmSync(join(root, dmg.asset.name));
        symlinkSync(join(external, dmg.asset.name), join(root, dmg.asset.name));
        expectRefusal(root, `${dmg.asset.name}: expected a regular file`);
    });

    it('refuses a stale, swapped, or failed smoke receipt', () => {
        const { root, dmg, zip } = fixture();
        const path = join(root, 'dmg.json');
        writeFileSync(path, JSON.stringify({ ...dmg.receipt, head: OTHER_REVISION }));
        expectRefusal(root, 'dmg.json: smoke receipt has the wrong source revision');
        writeFileSync(path, JSON.stringify(zip.receipt));
        expectRefusal(root, 'dmg.json: smoke receipt has the wrong format, platform, architecture, or launch method');
        writeFileSync(path, JSON.stringify({ ...dmg.receipt, status: 'failed', minimumSystemVersion: undefined }));
        expectRefusal(root, 'dmg.json: smoke did not pass');
    });

    it.each([
        { format: 'dmg', minimumSystemVersion: undefined, evidence: 'missing' },
        { format: 'zip', minimumSystemVersion: undefined, evidence: 'missing' },
        { format: 'dmg', minimumSystemVersion: '11.0', evidence: 'stale' },
        { format: 'zip', minimumSystemVersion: '11.0', evidence: 'stale' },
        { format: 'dmg', minimumSystemVersion: '13.0.0', evidence: 'noncanonical' },
        { format: 'zip', minimumSystemVersion: '13.0.0', evidence: 'noncanonical' },
    ] as const)(
        'refuses a successful $format smoke receipt with $evidence macOS minimum version evidence',
        ({ format, minimumSystemVersion }) => {
            const candidate = fixture();
            const { root } = candidate;
            const { receipt } = candidate[format];
            writeFileSync(join(root, `${format}.json`), JSON.stringify({ ...receipt, minimumSystemVersion }));
            expectRefusal(root, `${format}.json: smoke receipt must report minimumSystemVersion 13.0`);
        }
    );

    it('refuses an asset or basic smoke observation missing from the receipt', () => {
        const { root, dmg, zip } = fixture();
        const path = join(root, 'dmg.json');
        writeFileSync(path, JSON.stringify({ ...dmg.receipt, artifact: zip.receipt.artifact }));
        expectRefusal(root, 'dmg.json: artifact identity does not match the manifest');
        writeFileSync(path, JSON.stringify({ ...dmg.receipt, plugin: undefined }));
        expectRefusal(root, 'dmg.json: basic smoke observations are incomplete');
    });
});
