// @vitest-environment node

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

const CLI = resolve('scripts/verifyDesktopReleaseAssets.ts');
const VERSION = '0.12.3';
const REVISION = 'a'.repeat(40);
const OTHER_REVISION = 'b'.repeat(40);
const MANIFEST = 'desktop-release-assets.json';
const RELEASE_ASSET_LIMIT = 2_147_483_648;
const STREAM_STARTED = 'test observer: candidate stream started';
const PINNED_SOURCE_ERROR = 'runtime provenance does not match pinned source';
const LEGAL_FILES_ERROR = 'runtime legal provenance does not match pinned source';
const OBSERVATION_ERROR = 'packaged runtime version observation';
const INVALID_FILE_ERROR = 'malformed runtime provenance file observation';
const roots: string[] = [];

const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');

type FixtureAsset = { format: string; platform: string; arch: string; name: string; sha256: string; size: number };
type RuntimeFile = { path: string; sha256: string };
type RuntimeProvenance = { electronRevision: string; ffmpegRevision: string; files: RuntimeFile[] };
type RuntimeObservation = {
    node: string;
    electron: string;
    channel: string;
    artifactSha256: string;
    head: string;
    platform: string;
    arch: string;
    launchMethod: string;
};
type FixtureReceipt = {
    head: string;
    launchMethod: string;
    runtimeProvenance?: RuntimeProvenance;
    runtimeObservation?: RuntimeObservation;
};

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

const FIXTURE_FFMPEG_PATHS = {
    darwin: 'Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib',
    win32: 'ffmpeg.dll',
    linux: 'libffmpeg.so',
};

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
    return { root, manifest, writeManifest, dmg, zip, nsis, assets };
}

function run(root: string, version = VERSION, revision = REVISION, preload?: string, strict = false, cwd?: string) {
    const nodeArgs = preload === undefined ? [] : ['--import', preload];
    const args = [...nodeArgs, CLI];
    if (strict) {
        args.push('--strict');
    }
    args.push(root, version, revision);
    return spawnSync(process.execPath, args, { encoding: 'utf8', cwd });
}

function assemble(root: string, revision = REVISION, strict = false, cwd?: string) {
    const args = [CLI];
    if (strict) {
        args.push('--strict');
    }
    args.push('--print-manifest', root, VERSION, revision);
    return spawnSync(process.execPath, args, { encoding: 'utf8', cwd });
}

function strictFixture() {
    const candidate = fixture();
    const checkout = mkdtempSync(join(tmpdir(), 'sourdaw-runtime-source-'));
    roots.push(checkout);
    const legal = join(checkout, 'public', 'legal');
    mkdirSync(legal, { recursive: true });
    const licenseSha256 = '2'.repeat(64);
    const contract = {
        version: '45.6.1',
        node: { version: 'v24.23.0' },
        revision: 'c'.repeat(40),
        licenseSha256,
        ffmpeg: { revision: 'f'.repeat(40) },
        targets: [
            { platform: 'darwin', arch: 'arm64', noticesSha256: '1'.repeat(64) },
            { platform: 'win32', arch: 'x64', noticesSha256: '3'.repeat(64) },
            { platform: 'linux', arch: 'x64', noticesSha256: '4'.repeat(64) },
        ],
    };
    const contractBytes = Buffer.from(`${JSON.stringify(contract, null, 2)}\n`);
    const windowsContractBytes = Buffer.from(contractBytes.toString('utf8').replaceAll('\n', '\r\n'));
    const lfBytes = Buffer.from('fixture legal line\n');
    const crlfBytes = Buffer.from('fixture legal line\r\n');
    const unmarkedBytes = Buffer.from([0, 254, 2, 127, 11]);
    writeFileSync(join(legal, 'ELECTRON-SOURCES.json'), contractBytes);
    writeFileSync(join(legal, 'fixture.txt'), lfBytes);
    writeFileSync(join(legal, 'preserved.txt'), Buffer.from('preserve these LF bytes\n'));
    writeFileSync(join(legal, 'unmarked.bin'), unmarkedBytes);
    writeFileSync(
        join(checkout, '.gitattributes'),
        'public/legal/fixture.txt text=auto\npublic/legal/preserved.txt -text\n'
    );
    const git = (args: string[]) => {
        const result = spawnSync('git', args, {
            cwd: checkout,
            encoding: 'utf8',
            env: {
                PATH: process.env.PATH,
                SystemRoot: process.env.SystemRoot,
                HOME: checkout,
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_CONFIG_GLOBAL: devNull,
            },
        });
        if (result.status !== 0) {
            throw new Error(result.stderr);
        }
        return result.stdout.trim();
    };
    git(['init', '-q']);
    git(['config', 'user.name', 'Fixture']);
    git(['config', 'user.email', 'fixture@example.invalid']);
    git(['add', '.gitattributes', 'public/legal']);
    git(['commit', '-qm', 'fixture source']);
    const revision = git(['rev-parse', 'HEAD']);
    const commitFile = (path: string, bytes: string | Buffer, message: string) => {
        writeFileSync(join(checkout, path), bytes);
        git(['add', path]);
        git(['commit', '-qm', message]);
        return git(['rev-parse', 'HEAD']);
    };
    const receipts: { format: string; receipt: FixtureReceipt & { runtimeObservation: RuntimeObservation } }[] = [];
    for (const item of PACKAGES) {
        const source = candidate.assets.find(({ asset }) => asset.format === item.format)?.receipt;
        if (!source) {
            throw new Error(`Missing ${item.format} fixture receipt`);
        }
        const receipt: typeof source & FixtureReceipt & { runtimeObservation: RuntimeObservation } = {
            ...source,
            head: revision,
            runtimeObservation: {
                node: '24.23.0',
                electron: '45.6.1',
                channel: 'stdout',
                artifactSha256: source.artifact.sha256,
                head: revision,
                platform: source.platform,
                arch: source.arch,
                launchMethod: source.launchMethod,
            },
        };
        const prefix = item.platform === 'darwin' ? 'Contents/Resources/legal/' : 'resources/legal/';
        const legalBytes = item.platform === 'win32' ? crlfBytes : lfBytes;
        const ffmpegPath = FIXTURE_FFMPEG_PATHS[item.platform];
        const notice = contract.targets.find(
            (target) => target.platform === item.platform && target.arch === item.arch
        );
        if (!notice) {
            throw new Error('Missing fixture target notice');
        }
        const sourceContract = item.platform === 'win32' ? windowsContractBytes : contractBytes;
        const installedFile = (name: string, bytes: Buffer | string) => ({
            path: `${prefix}${name}`,
            sha256: hash(bytes),
        });
        receipt.runtimeProvenance = {
            electronRevision: contract.revision,
            ffmpegRevision: contract.ffmpeg.revision,
            files: [
                installedFile('ELECTRON-SOURCES.json', sourceContract),
                installedFile('fixture.txt', legalBytes),
                installedFile('preserved.txt', 'preserve these LF bytes\n'),
                installedFile('unmarked.bin', unmarkedBytes),
                { path: `${prefix}electron-LICENSE.txt`, sha256: licenseSha256 },
                { path: `${prefix}electron-LICENSES.chromium.html`, sha256: notice.noticesSha256 },
                { path: ffmpegPath, sha256: '5'.repeat(64) },
            ],
        };
        receipts.push({ format: item.format, receipt });
        writeFileSync(join(candidate.root, `${item.format}.json`), JSON.stringify(receipt));
    }
    candidate.manifest.sourceRevision = revision;
    candidate.writeManifest();
    const rebindCandidate = (nextRevision: string) => {
        candidate.manifest.sourceRevision = nextRevision;
        candidate.writeManifest();
        for (const { format, receipt } of receipts) {
            receipt.head = nextRevision;
            receipt.runtimeObservation.head = nextRevision;
            writeFileSync(join(candidate.root, `${format}.json`), JSON.stringify(receipt));
        }
    };
    return { ...candidate, revision, checkout, contract, commitFile, rebindCandidate, receipts };
}

function applyMutation(receipt: FixtureReceipt, mutation: string): void {
    switch (mutation) {
        case 'missing-provenance':
            delete receipt.runtimeProvenance;
            return;
        case 'alternate-launch':
            receipt.launchMethod = 'direct FUSE launch';
            return;
    }
    const provenance = receipt.runtimeProvenance;
    if (!provenance) {
        throw new Error('Missing fixture runtime provenance');
    }
    switch (mutation) {
        case 'electron-pin':
            provenance.electronRevision = 'a'.repeat(40);
            return;
        case 'ffmpeg-pin':
            provenance.ffmpegRevision = 'a'.repeat(40);
            return;
        case 'missing-file':
            provenance.files.splice(1, 1);
            return;
        case 'duplicate-file':
            provenance.files.push(provenance.files[0]!);
            return;
        case 'unexpected-file':
            provenance.files[0]!.path = 'resources/legal/unexpected';
            return;
        case 'missing-unexpected-digest':
            provenance.files[0]!.path = 'resources/legal/unexpected';
            Reflect.deleteProperty(provenance.files[0]!, 'sha256');
            return;
        case 'wrong-ffmpeg-path':
            provenance.files.at(-1)!.path = 'libffmpeg.so';
            return;
        case 'missing-ffmpeg':
            provenance.files.pop();
            return;
    }
    const row = new Map<string, [string | undefined, string | undefined, boolean]>([
        ['stale-license', ['electron-LICENSE.txt', '0'.repeat(64), false]],
        ['wrong-notice', ['electron-LICENSES.chromium.html', '4'.repeat(64), false]],
        ['raw-lf', ['fixture.txt', hash('fixture legal line\n'), false]],
        ['malformed-ffmpeg', [undefined, 'NOT-A-DIGEST', false]],
        ['duplicate-ffmpeg', [undefined, undefined, true]],
    ]).get(mutation);
    if (!row) {
        throw new Error(`Unknown fixture mutation ${mutation}`);
    }
    const [suffix, digest, duplicate] = row;
    let file: RuntimeFile | undefined;
    if (suffix === undefined) {
        file = provenance.files.at(-1);
    } else {
        file = provenance.files.find((entry) => entry.path.endsWith(suffix));
    }
    if (!file) {
        throw new Error('Missing fixture provenance file');
    }
    if (duplicate) {
        provenance.files.push(file);
    } else if (digest !== undefined) {
        file.sha256 = digest;
    }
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
    it('prints and verifies a strict receipt derived from a pinned source checkout', () => {
        const { root, manifest, revision, checkout } = strictFixture();
        rmSync(join(root, MANIFEST));
        const result = assemble(root, revision, true, checkout);
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual(manifest);
        writeFileSync(join(root, MANIFEST), result.stdout);
        expect(run(root, VERSION, revision, undefined, true, checkout).status).toBe(0);
    });

    it.each([
        ['missing', () => undefined],
        ['malformed Node version', (value) => ({ ...value, node: 'v24.23' })],
        ['duplicate', (value) => [value, { ...value, electron: '45.6.2' }]],
        ['identical duplicate', (value) => [value, value]],
        ['stderr decoy', (value) => ({ ...value, channel: 'stderr' })],
        ['wrong Electron version', (value) => ({ ...value, electron: '45.6.2' })],
        ['wrong Node version', (value) => ({ ...value, node: '24.23.1' })],
        ['wrong artifact digest', (value) => ({ ...value, artifactSha256: '1'.repeat(64) })],
        ['wrong revision', (value) => ({ ...value, head: OTHER_REVISION })],
        ['short revision', (value) => ({ ...value, head: value.head.slice(0, 12) })],
        ['wrong platform', (value) => ({ ...value, platform: 'win32' })],
        ['wrong architecture', (value) => ({ ...value, arch: 'x64' })],
        ['wrong launch method', (value) => ({ ...value, launchMethod: PACKAGES[1].launchMethod })],
    ] satisfies [string, (value: RuntimeObservation) => unknown][])(
        'rejects a runtime observation marked %s through both strict CLI routes',
        (_name, mutate) => {
            const { root, revision, checkout, receipts } = strictFixture();
            const dmg = receipts.find(({ format }) => format === 'dmg');
            if (dmg === undefined) {
                throw new Error('Missing DMG fixture receipt');
            }
            const receipt = { ...dmg.receipt, runtimeObservation: mutate(dmg.receipt.runtimeObservation) };
            writeFileSync(join(root, 'dmg.json'), JSON.stringify(receipt));
            expectFailure(run(root, VERSION, revision, undefined, true, checkout), OBSERVATION_ERROR);
            rmSync(join(root, MANIFEST));
            expectFailure(assemble(root, revision, true, checkout), OBSERVATION_ERROR);
        }
    );

    it('looks up version pins in the requested commit even when the source checkout has different pins', () => {
        const { root, revision, checkout, contract } = strictFixture();
        writeFileSync(
            join(checkout, 'public/legal/ELECTRON-SOURCES.json'),
            JSON.stringify({ ...contract, version: '45.6.2', node: { version: 'v24.23.1' } })
        );
        const result = run(root, VERSION, revision, undefined, true, checkout);
        expect(result.status, result.stderr).toBe(0);
    });

    it.each([
        ['missing', undefined],
        ['malformed', 'vv24.23.0'],
    ])('rejects a %s pinned Node version from the requested commit', (_name, nodeVersion) => {
        const { root, checkout, contract, commitFile, rebindCandidate } = strictFixture();
        const revision = commitFile(
            'public/legal/ELECTRON-SOURCES.json',
            JSON.stringify({ ...contract, node: { version: nodeVersion } }),
            'change pinned Node version'
        );
        rebindCandidate(revision);
        expectFailure(
            run(root, VERSION, revision, undefined, true, checkout),
            'invalid pinned Node or Electron version'
        );
        rmSync(join(root, MANIFEST));
        expectFailure(assemble(root, revision, true, checkout), 'invalid pinned Node or Electron version');
    });

    it('binds both strict CLI paths to the independently requested source revision', () => {
        const { root, checkout } = strictFixture();
        expectFailure(
            run(root, VERSION, OTHER_REVISION, undefined, true, checkout),
            'manifest revision does not match'
        );
        rmSync(join(root, MANIFEST));
        expectFailure(assemble(root, OTHER_REVISION, true, checkout), 'smoke receipt has the wrong source revision');
    });

    it('rejects stale runtime pins after rebinding receipts to a newer source revision', () => {
        const { root, checkout, contract, commitFile, rebindCandidate } = strictFixture();
        contract.revision = 'a'.repeat(40);
        const revision = commitFile(
            'public/legal/ELECTRON-SOURCES.json',
            `${JSON.stringify(contract, null, 2)}\n`,
            'change Electron pin'
        );
        rebindCandidate(revision);
        expectFailure(run(root, VERSION, revision, undefined, true, checkout), PINNED_SOURCE_ERROR);
        rmSync(join(root, MANIFEST));
        expectFailure(assemble(root, revision, true, checkout), PINNED_SOURCE_ERROR);
    });

    it('rejects legal transforms outside the supported trusted checkout policy', () => {
        const { root, checkout, commitFile, rebindCandidate } = strictFixture();
        const revision = commitFile(
            '.gitattributes',
            'public/legal/fixture.txt text=auto filter=external-filter\n',
            'add unsupported transform'
        );
        rebindCandidate(revision);
        expectFailure(
            run(root, VERSION, revision, undefined, true, checkout),
            'unsupported filter legal checkout transform'
        );
        rmSync(join(root, MANIFEST));
        expectFailure(assemble(root, revision, true, checkout), 'unsupported filter legal checkout transform');
    });

    it.each([
        ['wrong runtime revision pin', 'dmg', 'electron-pin', PINNED_SOURCE_ERROR],
        ['wrong FFmpeg revision pin', 'dmg', 'ffmpeg-pin', PINNED_SOURCE_ERROR],
        ['missing provenance', 'dmg', 'missing-provenance', PINNED_SOURCE_ERROR],
        ['missing legal path', 'dmg', 'missing-file', LEGAL_FILES_ERROR],
        ['duplicate legal path', 'dmg', 'duplicate-file', LEGAL_FILES_ERROR],
        ['unexpected path', 'dmg', 'unexpected-file', LEGAL_FILES_ERROR],
        ['unexpected path without digest', 'dmg', 'missing-unexpected-digest', INVALID_FILE_ERROR],
        ['stale Electron license', 'dmg', 'stale-license', LEGAL_FILES_ERROR],
        ['Windows uses Linux notices', 'nsis', 'wrong-notice', LEGAL_FILES_ERROR],
        ['Windows raw LF legal file', 'nsis', 'raw-lf', LEGAL_FILES_ERROR],
        ['malformed FFmpeg observation', 'dmg', 'malformed-ffmpeg', INVALID_FILE_ERROR],
        ['duplicate canonical FFmpeg path', 'dmg', 'duplicate-ffmpeg', 'duplicate FFmpeg observation'],
        ['wrong FFmpeg pathname', 'dmg', 'wrong-ffmpeg-path', LEGAL_FILES_ERROR],
        ['missing FFmpeg observation', 'dmg', 'missing-ffmpeg', LEGAL_FILES_ERROR],
        [
            'alternate AppImage launch',
            'appimage',
            'alternate-launch',
            'smoke receipt has the wrong format, platform, architecture, or launch method',
        ],
    ])('rejects %s through strict verification and manifest printing', (_name, format, mutation, message) => {
        const { root, revision, checkout, receipts } = strictFixture();
        const receipt = receipts.find((entry) => entry.format === format)?.receipt;
        if (!receipt) {
            throw new Error(`Missing ${format} fixture receipt`);
        }
        applyMutation(receipt, mutation);
        writeFileSync(join(root, `${format}.json`), JSON.stringify(receipt));
        expectFailure(run(root, VERSION, revision, undefined, true, checkout), `${format}.json: ${message}`);
        rmSync(join(root, MANIFEST));
        expectFailure(assemble(root, revision, true, checkout), `${format}.json: ${message}`);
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
