// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, expect, it } from 'vitest';

const cli = resolve('scripts/assembleDesktopLegalNotices.ts');
const roots: string[] = [];
const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const version = '0.12.3';
const targets = [
    {
        format: 'dmg',
        platform: 'darwin',
        arch: 'arm64',
        name: `Sourdaw-${version}-arm64.dmg`,
        launchMethod: 'mount read-only and launch Sourdaw.app',
    },
    {
        format: 'zip',
        platform: 'darwin',
        arch: 'arm64',
        name: `Sourdaw-${version}-arm64-mac.zip`,
        launchMethod: 'extract with ditto and launch Sourdaw.app',
    },
    {
        format: 'nsis',
        platform: 'win32',
        arch: 'x64',
        name: `Sourdaw Setup ${version}.exe`,
        launchMethod: 'NSIS silent per-user install and launch Sourdaw.exe',
    },
    {
        format: 'appimage',
        platform: 'linux',
        arch: 'x64',
        name: `Sourdaw-${version}.AppImage`,
        launchMethod: 'AppImage --appimage-extract, then AppRun under Xvfb in CI',
    },
] as const;
function fixture(formats = ['dmg', 'appimage']) {
    const root = mkdtempSync(join(tmpdir(), 'legal-assembly-'));
    roots.push(root);
    const checkout = join(root, 'source');
    const candidate = join(root, 'candidate');
    const exports = join(root, 'exports');
    mkdirSync(join(checkout, 'public/legal'), { recursive: true });
    mkdirSync(candidate);
    mkdirSync(exports);
    const notices = {
        darwin: Buffer.from('mac notice\n'),
        win32: Buffer.from('windows notice\r\n'),
        linux: Buffer.from('linux notice\n'.repeat(200_000)),
    };
    const license = Buffer.from('electron license\n');
    const contract = {
        version: '45.6.1',
        node: { version: 'v24.23.0' },
        revision: 'c'.repeat(40),
        ffmpeg: { revision: 'f'.repeat(40) },
        licenseSha256: hash(license),
        targets: targets
            .filter((t) => t.format !== 'zip')
            .map((t) => ({ platform: t.platform, arch: t.arch, noticesSha256: hash(notices[t.platform]) })),
    };
    const contractBytes = Buffer.from(JSON.stringify(contract));
    writeFileSync(join(checkout, 'public/legal/ELECTRON-SOURCES.json'), contractBytes);
    writeFileSync(join(checkout, 'public/legal/file.bin'), Buffer.from([0, 255, 1]));
    const git = (args: string[]) => {
        const r = spawnSync('git', args, {
            cwd: checkout,
            encoding: 'utf8',
            env: { PATH: process.env.PATH, HOME: checkout, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull },
        });
        if (r.status !== 0) {
            throw new Error(r.stderr);
        }
        return r.stdout.trim();
    };
    git(['init', '-q']);
    git(['config', 'user.name', 'Fixture']);
    git(['config', 'user.email', 'fixture@example.invalid']);
    git(['add', 'public/legal']);
    git(['commit', '-qm', 'fixture']);
    const head = git(['rev-parse', 'HEAD']);
    const assets = targets.map((t) => {
        const bytes = Buffer.from(t.format);
        const sha256 = hash(bytes);
        writeFileSync(join(candidate, t.name), bytes);
        const prefix = t.platform === 'darwin' ? 'Contents/Resources/legal/' : 'resources/legal/';
        const legalBytes: [string, Buffer][] = [
            ['ELECTRON-SOURCES.json', contractBytes],
            ['file.bin', Buffer.from([0, 255, 1])],
            ['electron-LICENSE.txt', license],
            ['electron-LICENSES.chromium.html', notices[t.platform]],
        ];
        const files = legalBytes.map(([name, data]) => ({
            path: prefix + name,
            sha256: hash(data),
            data: Buffer.from(data).toString('base64'),
        }));
        const ffmpegPaths = {
            darwin: 'Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib',
            win32: 'ffmpeg.dll',
            linux: 'libffmpeg.so',
        };
        const ffmpeg = ffmpegPaths[t.platform];
        const artifact = { name: t.name, sha256 };
        const receipt = {
            ...t,
            head,
            status: 'passed',
            minimumSystemVersion: t.platform === 'darwin' ? '13.0' : undefined,
            artifact,
            renderer: 'launch-screen',
            rendererUrlPrefix: 'app://sourdaw/',
            sample: 'app://sourdaw/samples/levain/bassoon/PSBassoon_A1_v1_1.wav',
            nativeIpc: 'is_scan_path_authorized returned true',
            plugin: { descriptorId: 'com.sourdaw.harness-tone', format: 'clap', matchesInstalledFixture: true },
            runtimeObservation: {
                node: '24.23.0',
                electron: '45.6.1',
                channel: 'stdout',
                artifactSha256: sha256,
                head,
                platform: t.platform,
                arch: t.arch,
                launchMethod: t.launchMethod,
            },
            runtimeProvenance: {
                electronRevision: contract.revision,
                ffmpegRevision: contract.ffmpeg.revision,
                files: [
                    ...files.map(({ path, sha256: digest }) => ({ path, sha256: digest })),
                    { path: ffmpeg, sha256: '5'.repeat(64) },
                ],
            },
        };
        writeFileSync(join(candidate, `${t.format}.json`), JSON.stringify(receipt));
        const payload = { version: 1, head, format: t.format, platform: t.platform, arch: t.arch, artifact, files };
        return { ...t, size: bytes.length, sha256, payload, receipt };
    });
    writeFileSync(
        join(candidate, 'desktop-release-assets.json'),
        JSON.stringify({
            schemaVersion: 1,
            version,
            sourceRevision: head,
            assets: assets.map(({ format, platform, arch, name, size, sha256 }) => ({
                format,
                platform,
                arch,
                name,
                size,
                sha256,
            })),
        })
    );
    const selected = assets.filter((asset) => formats.includes(asset.format));
    const writeExports = () => {
        for (const asset of selected) {
            writeFileSync(join(exports, `legal-${asset.format}-${asset.sha256}.json`), JSON.stringify(asset.payload));
        }
    };
    writeExports();
    const run = (output: string, selectedFormats = formats) =>
        spawnSync(process.execPath, [cli, candidate, version, head, exports, output, ...selectedFormats], {
            cwd: checkout,
            encoding: 'utf8',
        });
    return { root, checkout, candidate, exports, selected, run, writeExports, notices };
}
afterEach(() => {
    for (const root of roots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});
it('assembles selected package variants deterministically and binds the bundle digest', () => {
    const f = fixture();
    const first = join(f.root, 'one.json');
    const second = join(f.root, 'two.json');
    const result = f.run(first);
    expect(result.status, result.stderr).toBe(0);
    expect(f.run(second, ['appimage', 'dmg']).status).toBe(0);
    expect(readFileSync(first)).toEqual(readFileSync(second));
    const output = JSON.parse(readFileSync(first, 'utf8'));
    expect(output.identity.bundleSha256).toBe(hash(JSON.stringify(output.bundle)));
    for (const asset of f.selected) {
        const block = output.bundle.packages.find((p: { format: string }) => p.format === asset.format);
        expect(
            Buffer.from(
                block.files.find((p: { path: string }) => p.path.endsWith('electron-LICENSES.chromium.html')).data,
                'base64'
            )
        ).toEqual(f.notices[asset.platform]);
    }
});
it('rejects forged content without output', () => {
    const f = fixture();
    const file = f.selected[0]!.payload.files[0]!;
    file.data = Buffer.from('forged').toString('base64');
    file.sha256 = hash('forged');
    f.writeExports();
    const output = join(f.root, 'bad.json');
    expect(f.run(output).status).toBe(1);
    expect(existsSync(output)).toBe(false);
});
it.each(['missing', 'extra', 'duplicate', 'foreign', 'base64', 'path', 'receipt', 'package'])(
    'rejects %s without publishing a replacement',
    (mutation) => {
        const f = fixture();
        const asset = f.selected[0]!;
        const output = join(f.root, 'result.json');
        const exportPath = join(f.exports, `legal-${asset.format}-${asset.sha256}.json`);
        switch (mutation) {
            case 'missing':
                rmSync(exportPath);
                break;
            case 'extra':
                writeFileSync(join(f.exports, 'extra.json'), '{}');
                break;
            case 'duplicate':
                asset.payload.files.push(asset.payload.files[0]!);
                f.writeExports();
                break;
            case 'foreign':
                asset.payload.head = 'a'.repeat(40);
                f.writeExports();
                break;
            case 'base64':
                asset.payload.files[0]!.data += '=';
                f.writeExports();
                break;
            case 'path':
                asset.payload.files[0]!.path = `../${asset.payload.files[0]!.path}`;
                f.writeExports();
                break;
            case 'receipt':
                asset.receipt.runtimeProvenance.files[0]!.sha256 = hash('forged');
                writeFileSync(join(f.candidate, `${asset.format}.json`), JSON.stringify(asset.receipt));
                break;
            case 'package':
                writeFileSync(join(f.candidate, asset.name), 'DMG');
                break;
        }
        const result = f.run(output);
        expect(result.status, result.stderr).toBe(1);
        expect(existsSync(output)).toBe(false);
    }
);

it('preserves an existing output', () => {
    const f = fixture();
    const output = join(f.root, 'existing.json');
    writeFileSync(output, 'existing');
    expect(f.run(output).status).toBe(1);
    expect(readFileSync(output, 'utf8')).toBe('existing');
});

it('stages the exact combined bundle with the selected packages and checksum', () => {
    const f = fixture(['nsis', 'appimage']);
    const bundle = join(f.root, 'combined.json');
    expect(f.run(bundle).status).toBe(0);
    const selection = join(f.root, 'selection.json');
    writeFileSync(
        selection,
        JSON.stringify({
            schemaVersion: 1,
            packageRoot: f.candidate,
            legalRoot: f.root,
            attachments: [
                ...f.selected.map((asset) => ({ kind: 'package', path: asset.name, name: asset.name })),
                { kind: 'legal-bundle', path: 'combined.json', name: 'notices.json' },
            ],
        })
    );
    const stager = resolve('scripts/stageDesktopReleaseAttachments.ts');
    const result = spawnSync(
        process.execPath,
        [stager, selection, f.root, version, f.selected[0]!.payload.head, '--checksums'],
        { cwd: f.checkout, encoding: 'utf8' }
    );
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(readFileSync(join(report.stagingPath, 'notices.json'))).toEqual(readFileSync(bundle));
    const rows = readFileSync(join(report.stagingPath, 'SHA256SUMS'), 'utf8')
        .split('\n')
        .filter((row) => row.endsWith(' *notices.json'));
    expect(rows).toEqual([`${hash(readFileSync(bundle))} *notices.json`]);
});

it.each([
    'set',
    'legal',
    'missing',
    'extra',
    'package',
    'revision',
    'wrapper',
    'trailing',
    'receipt',
    'none',
    'multiple',
])('rejects a %s forgery without staging', (mutation) => {
    const f = fixture(['nsis', 'appimage']);
    const bundle = join(f.root, 'combined.json');
    expect(f.run(bundle).status).toBe(0);
    const value = JSON.parse(readFileSync(bundle, 'utf8'));
    const attachments = f.selected.map((asset) => ({ kind: 'package', path: asset.name, name: asset.name }));
    if (mutation === 'set') {
        attachments.pop();
    }
    if (mutation === 'none') {
        attachments.splice(0);
    }
    if (mutation === 'legal') {
        value.bundle.packages[0].files[0].data = Buffer.from('forged').toString('base64');
        value.bundle.packages[0].files[0].sha256 = hash('forged');
    }
    if (mutation === 'missing') {
        value.bundle.packages[0].files.pop();
    }
    if (mutation === 'extra') {
        value.bundle.packages[0].files.push(value.bundle.packages[0].files[0]);
    }
    if (mutation === 'package') {
        value.bundle.packages[0].artifact.sha256 = 'a'.repeat(64);
    }
    if (mutation === 'receipt') {
        f.selected[0]!.receipt.runtimeProvenance.files[0]!.sha256 = hash('forged');
        writeFileSync(join(f.candidate, `${f.selected[0]!.format}.json`), JSON.stringify(f.selected[0]!.receipt));
    }
    if (mutation === 'revision') {
        value.bundle.sourceRevision = 'a'.repeat(40);
    }
    if (mutation === 'wrapper') {
        value.identity.releaseVersion = '9.9.9';
    }
    value.identity.bundleSha256 = hash(JSON.stringify(value.bundle));
    writeFileSync(bundle, JSON.stringify(value) + (mutation === 'trailing' ? '\n ' : '\n'));
    const selection = join(f.root, 'selection.json');
    const bundleAttachments = [{ kind: 'legal-bundle', path: 'combined.json', name: 'notices.json' }];
    if (mutation === 'multiple') {
        bundleAttachments.push({ kind: 'legal-bundle', path: 'combined.json', name: 'other.json' });
    }
    writeFileSync(
        selection,
        JSON.stringify({
            schemaVersion: 1,
            packageRoot: f.candidate,
            legalRoot: f.root,
            attachments: [...attachments, ...bundleAttachments],
        })
    );
    const result = spawnSync(
        process.execPath,
        [resolve('scripts/stageDesktopReleaseAttachments.ts'), selection, f.root, version, f.selected[0]!.payload.head],
        { cwd: f.checkout, encoding: 'utf8' }
    );
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toBe('');
    expect(readdirSync(f.root).filter((name) => name.startsWith('desktop-release-'))).toEqual([]);
});
