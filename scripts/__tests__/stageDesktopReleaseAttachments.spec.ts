// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    realpathSync,
    rmSync,
    symlinkSync,
    truncateSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

import { afterEach, expect, it } from 'vitest';

import { parseJsonWithUniqueKeys } from '../strictJson.ts';

const cli = resolve('scripts/stageDesktopReleaseAttachments.ts');
const version = '2.5.7';
const revision = '1'.repeat(40);
const otherRevision = '2'.repeat(40);
const packageName = 'Sourdaw Setup 2.5.7.exe';
const archivePath = `source/sourdaw-${revision}.tar.gz`;
const evidencePath = 'source/source-manifest.json';
const contentsPath = 'desktop/desktop-contents-manifest.json';
const noticePath = 'legal/SOURDAW-NOTICE.txt';
const packageBytes = 'selected package';
const archiveBytes = 'selected source archive';
const noticeBytes = 'selected notices, including licenses';
const sourceCommitSha256 = digest('selected revision commit object');
const desktopArchiveSha256 = digest('separately admitted macOS ZIP');
const evidenceBytes = JSON.stringify({
    schemaVersion: 2,
    artifact: 'source',
    sourceRevision: revision,
    commitSha1: revision,
    commitObjectSha256: sourceCommitSha256,
    archiveSha256: digest(archiveBytes),
});
const roots: string[] = [];

function digest(bytes: string): string {
    return createHash('sha256').update(bytes).digest('hex');
}

function write(path: string, contents: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
}

function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'stage-desktop-release-'));
    roots.push(root);
    const parent = join(root, 'stages');
    mkdirSync(parent);
    const packageRoot = join(root, 'packages');
    const proofRoot = join(root, 'proof');
    const legalRoot = join(root, 'materials');
    const selectionPath = join(root, 'selection.json');
    const selection = {
        schemaVersion: 1,
        packageRoot: 'packages',
        proofRoot: 'proof',
        legalRoot: 'materials',
        attachments: [
            { kind: 'package', path: packageName, name: packageName },
            { kind: 'source', path: archivePath, name: 'Sourdaw-source.tar.gz' },
            { kind: 'legal', path: noticePath, name: 'NOTICE.txt' },
            { kind: 'evidence', path: evidencePath, name: 'source-evidence.json' },
        ],
    };
    const contents = JSON.stringify({
        schemaVersion: 2,
        artifact: 'desktop-contents',
        appTree: [{ path: 'Contents', kind: 'directory' }],
        sourceRevision: revision,
        archiveSha256: desktopArchiveSha256,
        dmgSha256: digest('unselected DMG'),
        files: { [noticePath]: digest(noticeBytes) },
    });
    const manifest = {
        schemaVersion: 1,
        version,
        sourceRevision: revision,
        assets: [
            {
                format: 'nsis',
                platform: 'win32',
                arch: 'x64',
                name: packageName,
                size: Buffer.byteLength(packageBytes),
                sha256: digest(packageBytes),
            },
            {
                format: 'dmg',
                platform: 'darwin',
                arch: 'arm64',
                name: 'Sourdaw-2.5.7-arm64.dmg',
                size: 25,
                sha256: digest('unselected DMG'),
            },
            {
                format: 'zip',
                platform: 'darwin',
                arch: 'arm64',
                name: 'Sourdaw-2.5.7-arm64-mac.zip',
                size: 35,
                sha256: desktopArchiveSha256,
            },
            {
                format: 'appimage',
                platform: 'linux',
                arch: 'x64',
                name: 'Sourdaw-2.5.7.AppImage',
                size: 45,
                sha256: digest('unselected AppImage'),
            },
        ],
    };
    const proof = {
        schemaVersion: 2,
        sourceRevision: revision,
        source: {
            archivePath,
            archiveSha256: digest(archiveBytes),
            commitSha256: sourceCommitSha256,
            manifestPath: evidencePath,
            manifestSha256: digest(evidenceBytes),
        },
        desktop: {
            artifactPath: `desktop/Sourdaw-${version}-arm64-mac.zip`,
            artifactSha256: desktopArchiveSha256,
            dmgPath: `desktop/Sourdaw-${version}-arm64.dmg`,
            dmgSha256: digest('unselected DMG'),
            contentsManifestPath: contentsPath,
            contentsManifestSha256: digest(contents),
        },
    };
    const manifestPath = join(packageRoot, 'desktop-release-assets.json');
    const proofPath = join(proofRoot, 'release-proof.json');
    write(manifestPath, JSON.stringify(manifest));
    write(proofPath, JSON.stringify(proof));
    write(join(proofRoot, contentsPath), contents);
    write(join(proofRoot, archivePath), archiveBytes);
    write(join(proofRoot, evidencePath), evidenceBytes);
    write(join(proofRoot, 'private-notes.txt'), 'unselected private evidence');
    write(join(packageRoot, packageName), packageBytes);
    write(join(legalRoot, noticePath), noticeBytes);
    write(selectionPath, JSON.stringify(selection));

    return {
        root,
        parent,
        packageRoot,
        proofRoot,
        legalRoot,
        selectionPath,
        selection,
        manifest,
        manifestPath,
    };
}

function run(input: ReturnType<typeof fixture>, expected = { version, revision }, preload?: string, checksums = false) {
    const nodeArgs = preload === undefined ? [] : ['--import', preload];
    const args = [...nodeArgs, cli, input.selectionPath, input.parent, expected.version, expected.revision];
    if (checksums) {
        args.push('--checksums');
    }
    return spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 5000 });
}

function refuse(input: ReturnType<typeof fixture>, result: ReturnType<typeof run>, reason: string): void {
    expect(result.status, String(result.error ?? result.stderr)).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(reason);
    expect(readdirSync(input.parent)).toEqual([]);
}

afterEach(() => {
    for (const root of roots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});

function macPackageOnlyFixture(format: 'dmg' | 'zip') {
    const input = fixture();
    const name = format === 'dmg' ? `Sourdaw-${version}-arm64.dmg` : `Sourdaw-${version}-arm64-mac.zip`;
    const bytes = format === 'dmg' ? 'unselected DMG' : 'separately admitted macOS ZIP';
    write(join(input.packageRoot, name), bytes);
    const selection = parseJsonWithUniqueKeys<{
        proofRoot?: string;
        attachments: { kind: string; path: string; name: string }[];
    }>(readFileSync(input.selectionPath, 'utf8'), 'selection');
    selection.attachments = [{ kind: 'package', path: name, name }];
    write(input.selectionPath, JSON.stringify(selection));
    const manifest = parseJsonWithUniqueKeys<{ assets: { format: string; size: number; sha256: string }[] }>(
        readFileSync(input.manifestPath, 'utf8'),
        'packages'
    );
    const asset = manifest.assets.find((item) => item.format === format);
    if (asset === undefined) {
        throw new Error('fixture package format is missing');
    }
    asset.size = Buffer.byteLength(bytes);
    write(input.manifestPath, JSON.stringify(manifest));
    return { input, name, bytes, selection, manifest, asset };
}

it.each(['dmg', 'zip'] as const)('requires proofRoot for a package-only %s selection', (format) => {
    const { input, selection } = macPackageOnlyFixture(format);
    delete selection.proofRoot;
    write(input.selectionPath, JSON.stringify(selection));
    refuse(input, run(input), 'proofRoot');
});

it.each(['dmg', 'zip'] as const)('binds a package-only %s selection to matching pair bytes', (format) => {
    const { input } = macPackageOnlyFixture(format);
    const result = run(input);
    expect(result.status, result.stderr).toBe(0);
});

it.each(['dmg', 'zip'] as const)(
    'refuses a self-consistent package-only %s substitute against pair proof',
    (format) => {
        const { input, name, bytes, manifest, asset } = macPackageOnlyFixture(format);
        const substitute = bytes.toUpperCase();
        write(join(input.packageRoot, name), substitute);
        asset.sha256 = digest(substitute);
        write(input.manifestPath, JSON.stringify(manifest));
        refuse(input, run(input), 'package manifest does not match the desktop pair proof');
    }
);

it('accepts a non-Mac package-only selection without proofRoot', () => {
    const input = fixture();
    const selection = {
        schemaVersion: 1,
        packageRoot: 'packages',
        attachments: [{ kind: 'package', path: packageName, name: packageName }],
    };
    write(input.selectionPath, JSON.stringify(selection));
    const result = run(input);
    expect(result.status, result.stderr).toBe(0);
});

it.each(['dmg', 'zip'] as const)('binds selected %s bytes to the accompanying pair proof', (format) => {
    const input = fixture();
    const name = format === 'dmg' ? `Sourdaw-${version}-arm64.dmg` : `Sourdaw-${version}-arm64-mac.zip`;
    const bytes = format === 'dmg' ? 'unselected DMG' : 'separately admitted macOS ZIP';
    write(join(input.packageRoot, name), bytes);
    const selection = parseJsonWithUniqueKeys<{ attachments: { kind: string; path: string; name: string }[] }>(
        readFileSync(input.selectionPath, 'utf8'),
        'selection'
    );
    selection.attachments[0] = { kind: 'package', path: name, name };
    write(input.selectionPath, JSON.stringify(selection));
    const manifest = parseJsonWithUniqueKeys<{ assets: { format: string; size: number; sha256: string }[] }>(
        readFileSync(input.manifestPath, 'utf8'),
        'packages'
    );
    const asset = manifest.assets.find((item) => item.format === format);
    if (asset === undefined) {
        throw new Error('fixture package format is missing');
    }
    asset.size = Buffer.byteLength(bytes);
    write(input.manifestPath, JSON.stringify(manifest));
    expect(run(input).status).toBe(0);
    // Keep byte-count and package-manifest claims self-consistent; the independent pair must still reject it.
    write(join(input.packageRoot, name), bytes.toUpperCase());
    asset.sha256 = digest(bytes.toUpperCase());
    write(input.manifestPath, JSON.stringify(manifest));
    const result = run(input);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('package manifest does not match the desktop pair proof');
});

it('stages only the selected mixed set and reports the verified bytes and SHA-256', () => {
    const input = fixture();
    const result = run(input);
    expect(result.status, result.stderr).toBe(0);
    const receipt = parseJsonWithUniqueKeys<{ stagingPath: string; attachments: unknown }>(result.stdout, 'receipt');
    const stage = receipt.stagingPath;
    const expected = [
        [packageName, packageBytes],
        ['Sourdaw-source.tar.gz', archiveBytes],
        ['NOTICE.txt', noticeBytes],
        ['source-evidence.json', evidenceBytes],
    ] as const;
    expect(resolve(stage, '..', '..')).toBe(realpathSync(input.parent));
    expect(readdirSync(dirname(stage))).toEqual([basename(stage)]);
    expect(readdirSync(stage).sort()).toEqual(expected.map(([name]) => name).sort());
    expect(receipt).toEqual({
        schemaVersion: 1,
        stagingPath: stage,
        attachments: expected.map(([name, bytes]) => ({ name, size: Buffer.byteLength(bytes), sha256: digest(bytes) })),
    });
    for (const [name, bytes] of expected) {
        expect(readFileSync(join(stage, name), 'utf8')).toBe(bytes);
    }
});

it('adds deterministic checksums for the selected mixed set', () => {
    const input = fixture();
    const result = run(input, { version, revision }, undefined, true);
    expect(result.status, result.stderr).toBe(0);
    const receipt = parseJsonWithUniqueKeys<{ stagingPath: string; attachments: unknown[] }>(result.stdout, 'receipt');
    const entries = [
        [packageName, packageBytes],
        ['Sourdaw-source.tar.gz', archiveBytes],
        ['NOTICE.txt', noticeBytes],
        ['source-evidence.json', evidenceBytes],
    ] as const;
    const bytes = entries.map(([name, contents]) => `${digest(contents)} *${name}\n`).join('');
    expect(readFileSync(join(receipt.stagingPath, 'SHA256SUMS'), 'utf8')).toBe(bytes);
    expect(receipt.attachments).toEqual([
        ...entries.map(([name, contents]) => ({ name, size: Buffer.byteLength(contents), sha256: digest(contents) })),
        { name: 'SHA256SUMS', size: Buffer.byteLength(bytes), sha256: digest(bytes) },
    ]);
});

it('reserves the checksum name only when checksums are enabled', () => {
    const input = fixture();
    input.selection.attachments[3] = { kind: 'evidence', path: evidencePath, name: 'sha256sums' };
    write(input.selectionPath, JSON.stringify(input.selection));
    refuse(input, run(input, { version, revision }, undefined, true), 'duplicate attachment name');
    expect(run(input).status).toBe(0);
});

it('binds a selected Windows/Linux corresponding-source archive to the source-only producer record', () => {
    const input = fixture();
    const path = `source/electron-${otherRevision}.tar.gz`;
    const name = basename(path);
    const bytes = 'selected Electron corresponding source';
    const manifest = {
        schemaVersion: 1,
        artifact: 'electron-ffmpeg-corresponding-source',
        sourceRevision: revision,
        electron: { revision: otherRevision },
        sources: {
            electron: { revision: otherRevision, archivePath: path, archiveSha256: digest(bytes) },
        },
    };
    write(join(input.root, 'corresponding', path), bytes);
    write(join(input.root, 'corresponding', 'corresponding-source-proof.json'), JSON.stringify(manifest));
    write(
        input.selectionPath,
        JSON.stringify({
            schemaVersion: 1,
            correspondingSourceRoot: 'corresponding',
            attachments: [{ kind: 'corresponding-source', path, name }],
        })
    );

    const result = run(input);
    expect(result.status, result.stderr).toBe(0);
    const receipt = parseJsonWithUniqueKeys<{ stagingPath: string; attachments: unknown }>(result.stdout, 'receipt');
    expect(receipt.attachments).toEqual([{ name, size: Buffer.byteLength(bytes), sha256: digest(bytes) }]);
    expect(readFileSync(join(receipt.stagingPath, name), 'utf8')).toBe(bytes);
});

it('rejects an independently supplied version mismatch for a package', () => {
    const input = fixture();
    input.selection.attachments = input.selection.attachments.filter(({ kind }) => kind === 'package');
    write(input.selectionPath, JSON.stringify(input.selection));
    refuse(input, run(input, { version: '2.5.8', revision }), 'manifest version');
});

it('rejects a selected old-version installer named by an otherwise current package manifest', () => {
    const input = fixture();
    const name = 'Sourdaw Setup 1.0.0.exe';
    const assets = input.manifest.assets.map((asset) => (asset.format === 'nsis' ? { ...asset, name } : asset));
    write(input.manifestPath, JSON.stringify({ ...input.manifest, assets }));
    write(join(input.packageRoot, name), packageBytes);
    input.selection.attachments = [{ kind: 'package', path: name, name }];
    write(input.selectionPath, JSON.stringify(input.selection));

    refuse(input, run(input), `nsis asset name must be ${packageName}`);
});

it.each([
    ['nsis', { platform: 'linux' }, 'nsis asset must target win32/x64'],
    ['nsis', { arch: 'arm64' }, 'nsis asset must target win32/x64'],
    ['nsis', { format: 'msi' }, 'unsupported desktop format'],
    ['dmg', { name: 'Sourdaw-1.0.0-arm64.dmg' }, 'dmg asset name must be Sourdaw-2.5.7-arm64.dmg'],
])('rejects invalid %s package metadata %j', (format, replacement, reason) => {
    const input = fixture();
    const assets = input.manifest.assets.map((asset) =>
        asset.format === format ? { ...asset, ...replacement } : asset
    );
    write(input.manifestPath, JSON.stringify({ ...input.manifest, assets }));

    refuse(input, run(input), reason);
});

it('rejects a repeated target even when the selected installer is canonical', () => {
    const input = fixture();
    const zip = input.manifest.assets.find(({ format }) => format === 'zip');
    const assets = input.manifest.assets.map((asset) => (asset.format === 'dmg' ? zip : asset));
    write(input.manifestPath, JSON.stringify({ ...input.manifest, assets }));

    refuse(input, run(input), 'manifest repeats the zip format');
});

it('requires metadata for all four targets even when only one package is selected', () => {
    const input = fixture();
    const assets = input.manifest.assets.filter(({ format }) => format !== 'dmg');
    write(input.manifestPath, JSON.stringify({ ...input.manifest, assets }));

    refuse(input, run(input), 'manifest must describe all four desktop formats');
});

it('rejects an independently supplied version mismatch for desktop legal material', () => {
    const input = fixture();
    input.selection.attachments = input.selection.attachments.filter(({ kind }) => kind === 'legal');
    write(input.selectionPath, JSON.stringify(input.selection));
    refuse(input, run(input, { version: '2.5.8', revision }), 'desktop proof paths');
});

it('rejects a package whose actual size differs from its claim', () => {
    const input = fixture();
    write(join(input.packageRoot, packageName), `${packageBytes}extra`);
    refuse(input, run(input), `${packageName}: size does not match the manifest`);
});

it('rejects an independently supplied revision mismatch even when matching a modified package manifest', () => {
    const input = fixture();
    write(input.manifestPath, JSON.stringify({ ...input.manifest, sourceRevision: otherRevision }));
    refuse(input, run(input, { version, revision: otherRevision }), 'release-proof.json: source revision');
});

it('rejects a same-size modified package', () => {
    const input = fixture();
    write(join(input.packageRoot, packageName), packageBytes.toUpperCase());
    refuse(input, run(input), `${packageName}: SHA-256`);
});

it('rejects a modified contents manifest even when its altered digest agrees with the selected notice', () => {
    const input = fixture();
    const changed = noticeBytes.toUpperCase();
    write(join(input.legalRoot, noticePath), changed);
    write(
        join(input.proofRoot, contentsPath),
        JSON.stringify({
            schemaVersion: 2,
            artifact: 'desktop-contents',
            appTree: [{ path: 'Contents', kind: 'directory' }],
            sourceRevision: revision,
            archiveSha256: desktopArchiveSha256,
            dmgSha256: digest('unselected DMG'),
            files: { [noticePath]: digest(changed) },
        })
    );
    refuse(input, run(input), `${contentsPath}: SHA-256`);
});

it('rejects private proof files outside the producer attachment claims', () => {
    const input = fixture();
    input.selection.attachments[3] = { kind: 'evidence', path: 'private-notes.txt', name: 'public-evidence.txt' };
    write(input.selectionPath, JSON.stringify(input.selection));
    refuse(input, run(input), 'private-notes.txt: no matching');
});

it('rejects a missing selected file without staging', () => {
    const input = fixture();
    rmSync(join(input.proofRoot, archivePath));
    refuse(input, run(input), archivePath);
});

it('refuses the sparse 2 GiB input before streaming any attachment or allocating a staging directory', () => {
    const input = fixture();
    const preload = join(input.root, 'no-asset-stream.mjs');
    truncateSync(join(input.proofRoot, archivePath), 2 * 1024 ** 3);
    write(
        preload,
        `
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const { open, mkdtemp } = fs;
const mustNotRead = ${JSON.stringify([join(realpathSync(input.packageRoot), packageName), join(realpathSync(input.proofRoot), archivePath)])};
fs.open = async (path, ...args) => {
    const file = await open(path, ...args);
    if (mustNotRead.includes(path)) {
        file.createReadStream = () => { throw Error('asset stream started before preflight'); };
    }
    return file;
};
fs.mkdtemp = async (prefix, ...args) => {
    if (prefix.startsWith(${JSON.stringify(realpathSync(input.parent))})) {
        throw Error('stage allocated before preflight');
    }
    return mkdtemp(prefix, ...args);
};
syncBuiltinESMExports();
`
    );
    refuse(
        input,
        run(input, { version, revision }, preload),
        `${archivePath}: GitHub release assets must be smaller than 2 GiB`
    );
});

it.each([
    ['../source/source-manifest.json', 'evidence.json', 'unsafe input path'],
    [evidencePath, 'CON.txt', 'unsafe attachment name'],
    [evidencePath, 'notice.TXT', 'duplicate attachment name'],
])('rejects an unsafe or colliding attachment %s -> %s', (path, name, reason) => {
    const input = fixture();
    input.selection.attachments[3] = { kind: 'evidence', path, name };
    write(input.selectionPath, JSON.stringify(input.selection));
    refuse(input, run(input), reason);
});

it('rejects a symlinked directory along a selected path', () => {
    const input = fixture();
    rmSync(join(input.legalRoot, 'legal'), { recursive: true });
    const outside = join(input.root, 'outside');
    write(join(outside, basename(noticePath)), noticeBytes);
    symlinkSync(outside, join(input.legalRoot, 'legal'), 'dir');
    refuse(input, run(input), 'expected a regular input directory');
});

it('rejects duplicate manifest keys before admitting package bytes', () => {
    const input = fixture();
    write(input.manifestPath, `{"version":"7.8.9",${JSON.stringify(input.manifest).slice(1)}`);
    refuse(input, run(input), 'duplicate key');
});

it.each([
    ['missing', 'NOTICE.txt: missing attachment'],
    ['extra', 'unexpected attachment: "extra.txt"'],
    ['changed', 'NOTICE.txt: staged attachment differs from admitted input'],
    ['checksum', 'SHA256SUMS: staged attachment differs from admitted input'],
])('refuses a %s final entry after running the real attachment verifier', (mutation, reason) => {
    const input = fixture();
    const preload = join(input.root, 'mutate-stage.mjs');
    write(
        preload,
        `
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
const write = fs.writeFile;
fs.writeFile = async (path, ...args) => {
    await write(path, ...args);
    if (basename(path) !== 'attachment-plan.json') return;
    const stage = join(dirname(path), 'attachments');
    if (${JSON.stringify(mutation)} === 'missing') {
        await fs.rm(join(stage, 'NOTICE.txt'));
    } else if (${JSON.stringify(mutation)} === 'extra') {
        await write(join(stage, 'extra.txt'), 'unselected final entry');
    } else if (${JSON.stringify(mutation)} === 'checksum') {
        const path = join(stage, 'SHA256SUMS');
        const bytes = await fs.readFile(path);
        bytes[0] = bytes[0] === 48 ? 49 : 48;
        await write(path, bytes);
    } else {
        await write(join(stage, 'NOTICE.txt'), ${JSON.stringify(noticeBytes.toUpperCase())});
    }
};
syncBuiltinESMExports();
`
    );

    refuse(input, run(input, { version, revision }, preload, true), reason);
});
