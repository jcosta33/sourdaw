import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { validateElectronRuntimeProvenance, validateElectronSourcesOnline } from '../checkElectronRuntimeProvenance';

import type { ElectronRuntimeContract } from '../electronRuntimeContract';

const roots: string[] = [];

function digest(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

function write(root: string, path: string, value: string): void {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, value);
}

function noticeText(contract: ElectronRuntimeContract): string {
    return [
        contract.version,
        contract.license,
        contract.revision,
        contract.chromium.version,
        contract.chromium.revision,
        contract.node.version,
        contract.node.revision,
        contract.ffmpeg.revision,
        contract.ffmpeg.license,
        'electron-LICENSE.txt',
        'electron-LICENSES.chromium.html',
        'ELECTRON-SOURCES.json',
    ].join(' ');
}

function upstreamFetch(
    contract: ElectronRuntimeContract,
    checksumResponse?: () => Response,
    deps?: { electron?: string; chromium?: string }
): typeof fetch {
    return async (input) => {
        let url: string;
        if (typeof input === 'string') {
            url = input;
        } else if (input instanceof URL) {
            url = input.href;
        } else {
            url = input.url;
        }
        if (url.startsWith('https://registry.npmjs.org/electron/')) {
            return Response.json({ dist: { integrity: contract.integrity } });
        }
        if (url.endsWith('/SHASUMS256.txt')) {
            return (
                checksumResponse?.() ??
                new Response(
                    contract.targets
                        .flatMap((target) => [
                            `${target.sha256} *${target.archive}`,
                            `${target.ffmpegArchiveSha256} *${target.ffmpegArchive}`,
                        ])
                        .join('\n')
                )
            );
        }
        if (url.includes('raw.githubusercontent.com/electron/electron')) {
            return new Response(
                deps?.electron ??
                    `vars = {\n  'chromium_version':\n    '${contract.chromium.version}',\n  'node_version':\n    '${contract.node.version}',\n  'squirrel.mac_version': 'unrelated',\n  'android_sdk_build-tools_version': 'unrelated',\n}\n`
            );
        }
        if (url.includes('/electron/electron/git/ref/tags/')) {
            return Response.json({
                object: {
                    sha: 'electron-tag',
                    type: 'tag',
                    url: 'https://api.github.com/repos/electron/electron/git/tags/electron-tag',
                },
            });
        }
        if (url.endsWith('/git/tags/electron-tag')) {
            return Response.json({ object: { sha: contract.revision } });
        }
        if (url.includes('/nodejs/node/git/ref/tags/')) {
            return Response.json({
                object: {
                    sha: 'node-tag',
                    type: 'tag',
                    url: 'https://api.github.com/repos/nodejs/node/git/tags/node-tag',
                },
            });
        }
        if (url.endsWith('/git/tags/node-tag')) {
            return Response.json({ object: { sha: contract.node.revision } });
        }
        if (url.includes('/chromium/src/+/') && url.endsWith('/DEPS?format=TEXT')) {
            return new Response(
                Buffer.from(
                    deps?.chromium ?? `vars = {\n  'ffmpeg_revision': '${contract.ffmpeg.revision}',\n}\n`
                ).toString('base64')
            );
        }
        if (url.includes('/chromium/third_party/ffmpeg/+/')) {
            return new Response(`)]}'\n${JSON.stringify({ commit: contract.ffmpeg.revision })}`);
        }
        if (url.startsWith('https://chromium.googlesource.com/chromium/src/+/refs/tags/')) {
            return new Response(`)]}'\n${JSON.stringify({ commit: contract.chromium.revision })}`);
        }
        return new Response('missing fixture', { status: 404 });
    };
}

function fixture(targets?: ElectronRuntimeContract['targets']): { root: string; contract: ElectronRuntimeContract } {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-electron-provenance-'));
    roots.push(root);
    const contract: ElectronRuntimeContract = {
        schemaVersion: 1,
        package: 'electron',
        version: '1.2.3',
        specifier: '1.2.3',
        integrity: 'sha512-test',
        license: 'MIT',
        repository: 'https://github.com/electron/electron',
        revision: 'a'.repeat(40),
        licenseSha256: digest('license'),
        chromium: {
            version: '4.5.6',
            repository: 'https://chromium.googlesource.com/chromium/src',
            revision: 'b'.repeat(40),
        },
        node: {
            version: 'v7.8.9',
            repository: 'https://github.com/nodejs/node',
            revision: 'c'.repeat(40),
        },
        ffmpeg: {
            repository: 'https://chromium.googlesource.com/chromium/third_party/ffmpeg',
            revision: 'e'.repeat(40),
            license: 'LGPL-2.1-or-later',
        },
        targets: targets ?? [
            {
                platform: 'darwin',
                arch: 'arm64',
                archive: 'electron-v1.2.3-darwin-arm64.zip',
                sha256: digest('archive'),
                ffmpegArchive: 'ffmpeg-v1.2.3-darwin-arm64.zip',
                ffmpegArchiveSha256: digest('ffmpeg-archive'),
                ffmpegSha256: digest('ffmpeg-member'),
                noticesSha256: digest('notices'),
            },
        ],
    };

    write(root, 'package.json', JSON.stringify({ devDependencies: { electron: '1.2.3' } }));
    write(
        root,
        'pnpm-lock.yaml',
        `importers:\n\n  .:\n    devDependencies:\n      electron:\n        specifier: 1.2.3\n        version: 1.2.3\n\npackages:\n\n  electron@1.2.3:\n    resolution: {integrity: sha512-test}\n`
    );
    write(root, 'node_modules/electron/package.json', JSON.stringify({ version: '1.2.3', license: 'MIT' }));
    write(root, 'node_modules/electron/LICENSE', 'license');
    write(
        root,
        'node_modules/electron/checksums.json',
        JSON.stringify(
            Object.fromEntries(
                contract.targets.flatMap((target) => [
                    [target.archive, target.sha256],
                    [target.ffmpegArchive, target.ffmpegArchiveSha256],
                ])
            )
        )
    );
    write(root, 'public/legal/ELECTRON-SOURCES.json', JSON.stringify(contract));
    write(root, 'public/legal/THIRD-PARTY-NOTICES.md', noticeText(contract));
    write(
        root,
        'public/legal/RELINKING.md',
        `${contract.ffmpeg.revision} libffmpeg.dylib libffmpeg.so ffmpeg.dll Desktop releases must also include required to rebuild the shipped Electron FFmpeg library`
    );
    write(
        root,
        'electron-builder.yml',
        'afterExtract: ./scripts/flipElectronFuses.ts\nafterPack: ./scripts/flipElectronFuses.ts\n'
    );
    return { root, contract };
}

afterEach(() => {
    for (const root of roots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});

describe('Electron runtime provenance', () => {
    it.each(['PM-only resolution', 'conflicting PM integrity'])(
        'refuses %s instead of borrowing package-manager authority',
        (kind) => {
            const { root, contract } = fixture();
            const lock = readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8');
            const boundary = lock.indexOf('packages:');
            const packageRecords = lock.slice(boundary);
            let managerPackages = packageRecords;
            if (kind === 'conflicting PM integrity') {
                managerPackages = packageRecords.replace('sha512-test', 'sha512-foreign');
            }
            const manager = `importers:\n  .:\n    packageManagerDependencies:\n      pnpm: {specifier: 12.18.0, version: 12.18.0}\n${managerPackages}`;
            const app = kind === 'PM-only resolution' ? `${lock.slice(0, boundary)}packages: {}\n` : lock;
            write(root, 'pnpm-lock.yaml', `${manager}---\n${app}`);
            expect(validateElectronRuntimeProvenance(root, contract)).toContain('Electron lock resolution drifted');
        }
    );

    it('accepts the application resolution after the current package-manager lock document', () => {
        const { root, contract } = fixture();
        const lock = readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8');
        write(
            root,
            'pnpm-lock.yaml',
            `importers:\n  .:\n    configDependencies: {}\n    packageManagerDependencies:\n      pnpm: {specifier: 12.18.0, version: 12.18.0}\npackages:\n  pnpm@12.18.0:\n    resolution: {integrity: sha512-manager}\n---\n${lock}`
        );
        expect(validateElectronRuntimeProvenance(root, contract)).toEqual([]);
    });

    it('accepts exact package, source, release, and notice evidence', () => {
        const { root, contract } = fixture();
        expect(validateElectronRuntimeProvenance(root, contract)).toEqual([]);
    });

    it('rejects a self-authorized manifest change', () => {
        const { root, contract } = fixture();
        const manifest = JSON.parse(readFileSync(join(root, 'public/legal/ELECTRON-SOURCES.json'), 'utf8')) as {
            revision: string;
        };
        manifest.revision = 'd'.repeat(40);
        write(root, 'public/legal/ELECTRON-SOURCES.json', JSON.stringify(manifest));

        expect(validateElectronRuntimeProvenance(root, contract)).toContain('Electron source manifest drifted');
    });

    it('accepts a peer-qualified snapshot of the same Electron version', () => {
        const { root, contract } = fixture();
        write(
            root,
            'pnpm-lock.yaml',
            `importers:\n\n  .:\n    devDependencies:\n      electron:\n        specifier: 1.2.3\n        version: 1.2.3(supports-color@7.2.0)\n\npackages:\n\n  electron@1.2.3:\n    resolution: {integrity: sha512-test}\n`
        );

        expect(validateElectronRuntimeProvenance(root, contract)).toEqual([]);
    });

    it('rejects a peer-qualified snapshot of a different Electron version', () => {
        const { root, contract } = fixture();
        write(
            root,
            'pnpm-lock.yaml',
            `importers:\n\n  .:\n    devDependencies:\n      electron:\n        specifier: 1.2.3\n        version: 1.2.30(supports-color@7.2.0)\n\npackages:\n\n  electron@1.2.3:\n    resolution: {integrity: sha512-test}\n`
        );

        expect(validateElectronRuntimeProvenance(root, contract)).toContain('Electron lock resolution drifted');
    });

    it('rejects duplicate lockfile keys', () => {
        const { root, contract } = fixture();
        write(
            root,
            'pnpm-lock.yaml',
            `importers:\n  .:\n    devDependencies:\n      electron: {specifier: 1.2.3, version: 1.2.3}\n      electron: {specifier: 1.2.3, version: 1.2.3}\npackages:\n  electron@1.2.3:\n    resolution: {integrity: sha512-test}\n`
        );

        expect(validateElectronRuntimeProvenance(root, contract)).toContain('Electron lock resolution drifted');
    });

    it('rejects a release checksum found only in the manifest', () => {
        const { root, contract } = fixture();
        write(root, 'node_modules/electron/checksums.json', '{}');

        expect(validateElectronRuntimeProvenance(root, contract)).toContain(
            'electron-v1.2.3-darwin-arm64.zip: Electron release checksum drifted'
        );
    });

    it('rejects a missing local Electron FFmpeg release checksum', () => {
        const { root, contract } = fixture();
        write(
            root,
            'node_modules/electron/checksums.json',
            JSON.stringify({ 'electron-v1.2.3-darwin-arm64.zip': digest('archive') })
        );

        expect(validateElectronRuntimeProvenance(root, contract)).toEqual([
            'ffmpeg-v1.2.3-darwin-arm64.zip: Electron release checksum drifted',
        ]);
    });

    it('rejects missing user-visible runtime identities', () => {
        const { root, contract } = fixture();
        write(root, 'public/legal/THIRD-PARTY-NOTICES.md', 'Electron');

        expect(validateElectronRuntimeProvenance(root, contract)).toContain('Electron user notices drifted');
    });

    it('rejects a commented-out packaging hook', () => {
        const { root, contract } = fixture();
        write(root, 'electron-builder.yml', '# afterExtract: ./scripts/flipElectronFuses.ts\n');

        expect(validateElectronRuntimeProvenance(root, contract)).toContain(
            'Electron legal-file packaging hook drifted'
        );
    });

    it('rejects a commented-out final-package hook', () => {
        const { root, contract } = fixture();
        write(
            root,
            'electron-builder.yml',
            'afterExtract: ./scripts/flipElectronFuses.ts\n# afterPack: ./scripts/flipElectronFuses.ts\n'
        );

        expect(validateElectronRuntimeProvenance(root, contract)).toContain(
            'Electron final-package verification hook drifted'
        );
    });

    it('validates every source revision against its upstream tag', async () => {
        const { root, contract } = fixture();

        await expect(validateElectronSourcesOnline(root, contract, upstreamFetch(contract))).resolves.toEqual([]);
    });

    it.each(['chromium_version', 'node_version'])(
        'rejects unbound or ambiguous Electron %s declarations',
        async (key) => {
            const { root, contract } = fixture();
            const entries = {
                chromium_version: contract.chromium.version,
                node_version: contract.node.version,
            };
            const other = key === 'chromium_version' ? 'node_version' : 'chromium_version';
            const value = entries[key as keyof typeof entries];
            const validOther = `  '${other}': '${entries[other]}',`;
            const correct = `  '${key}': '${value}',`;
            const invalid = [
                `vars = {\n${validOther}\n}\n# ${value}`,
                `vars = {\n${validOther}\n  '${key}': 'wrong',\n}\n# ${value}`,
                `vars = {\n${validOther}\n${correct}\n${correct}\n}`,
                `vars = {\n${validOther}\n${correct}\n  '${key}': Var('other'),\n}`,
                `vars = {\n${validOther}\n${correct}\n  "${key}": 'wrong',\n}`,
                `vars = {\n${validOther}\n${correct}\n  **{'${key}': 'wrong'},\n}`,
                `vars = {\n${validOther}\n${correct}\n  '${key}' 'suffix': 'wrong',\n}`,
                `vars = {\n${validOther}\n${correct}\n} | {'${key}': 'wrong'}`,
                `message = """\nvars = {\n${correct}\n}\n"""\nvars = {\n${validOther}\n}`,

                `vars = {\n${validOther}\n  'nested': {\n    '${key}': '${value}',\n  },\n}`,
                `other = {\n${correct}\n}\nvars = {\n${validOther}\n}`,
            ];
            for (const electron of invalid) {
                await expect(
                    validateElectronSourcesOnline(root, contract, upstreamFetch(contract, undefined, { electron }))
                ).resolves.toContain('Electron bundled runtime versions drifted');
            }
        }
    );

    it('rejects unbound or ambiguous Chromium FFmpeg declarations', async () => {
        const { root, contract } = fixture();
        const value = contract.ffmpeg.revision;
        const correct = `  'ffmpeg_revision': '${value}',`;
        const invalid = [
            `vars = {\n}\n# 'ffmpeg_revision': '${value}'`,
            `vars = {\n  'ffmpeg_revision': 'wrong',\n}\n# 'ffmpeg_revision': '${value}'`,
            `vars = {\n${correct}\n${correct}\n}`,
            `vars = {\n${correct}\n  'ffmpeg_revision': Var('other'),\n}`,
            `vars = {\n  'nested': {\n    'ffmpeg_revision': '${value}',\n  },\n}`,
            `other = {\n${correct}\n}\nvars = {\n}`,
        ];
        for (const chromium of invalid) {
            await expect(
                validateElectronSourcesOnline(root, contract, upstreamFetch(contract, undefined, { chromium }))
            ).resolves.toContain('Chromium FFmpeg revision drifted');
        }
    });

    it.each(['\n', '\r\n'])('accepts complete binary checksum records with %j separators', async (separator) => {
        const platforms: Pick<ElectronRuntimeContract['targets'][number], 'platform' | 'arch'>[] = [
            { platform: 'darwin', arch: 'arm64' },
            { platform: 'darwin', arch: 'x64' },
            { platform: 'linux', arch: 'x64' },
            { platform: 'win32', arch: 'x64' },
        ];
        const { root, contract } = fixture(
            platforms.map(({ platform, arch }) => ({
                platform,
                arch,
                archive: `electron-v1.2.3-${platform}-${arch}.zip`,
                sha256: digest(`${platform}-${arch}`),
                ffmpegArchive: `ffmpeg-v1.2.3-${platform}-${arch}.zip`,
                ffmpegArchiveSha256: digest(`ffmpeg-${platform}-${arch}`),
                ffmpegSha256: digest(`ffmpeg-member-${platform}-${arch}`),
                noticesSha256: digest('notices'),
            }))
        );
        const rows = contract.targets.flatMap((target) => [
            `${target.sha256} *${target.archive}`,
            `${target.ffmpegArchiveSha256} *${target.ffmpegArchive}`,
        ]);
        rows.push(`${digest('unrelated')} *electron-v1.2.3-symbols.zip`);
        await expect(
            validateElectronSourcesOnline(
                root,
                contract,
                upstreamFetch(contract, () => new Response(rows.join(separator)))
            )
        ).resolves.toEqual([]);
    });

    it.each(['missing', 'suffix', 'prefix', 'incomplete'])('rejects %s exact archive records', async (kind) => {
        const { root, contract } = fixture();
        const target = contract.targets[0];
        if (target === undefined) {
            throw new Error('fixture target missing');
        }
        let row = '';
        if (kind === 'suffix') {
            row = `${target.sha256} *${target.archive}.backup`;
        } else if (kind === 'prefix') {
            row = `extra ${target.sha256} *${target.archive}`;
        } else if (kind === 'incomplete') {
            row = `${target.sha256.slice(1)} *${target.archive}`;
        }
        const shasums = `${row === '' ? '' : `${row}\n`}${target.ffmpegArchiveSha256} *${target.ffmpegArchive}`;
        await expect(
            validateElectronSourcesOnline(
                root,
                contract,
                upstreamFetch(contract, () => new Response(shasums))
            )
        ).resolves.toEqual([`${target.archive}: Electron release checksum record missing`]);
    });

    it('rejects a missing Electron FFmpeg archive checksum record online', async () => {
        const { root, contract } = fixture();
        const target = contract.targets[0];
        if (target === undefined) {
            throw new Error('fixture target missing');
        }
        await expect(
            validateElectronSourcesOnline(
                root,
                contract,
                upstreamFetch(contract, () => new Response(`${target.sha256} *${target.archive}`))
            )
        ).resolves.toEqual([`${target.ffmpegArchive}: Electron release checksum record missing`]);
    });

    it('rejects a disagreeing archive checksum', async () => {
        const { root, contract } = fixture();
        const rows = contract.targets.flatMap((target) => [
            `${digest('different archive')} *${target.archive}`,
            `${target.ffmpegArchiveSha256} *${target.ffmpegArchive}`,
        ]);
        await expect(
            validateElectronSourcesOnline(
                root,
                contract,
                upstreamFetch(contract, () => new Response(rows.join('\n')))
            )
        ).resolves.toEqual(['electron-v1.2.3-darwin-arm64.zip: Electron release checksum drifted']);
    });

    it('rejects a disagreeing Electron FFmpeg archive checksum online', async () => {
        const { root, contract } = fixture();
        const rows = contract.targets.flatMap((target) => [
            `${target.sha256} *${target.archive}`,
            `${digest('different ffmpeg archive')} *${target.ffmpegArchive}`,
        ]);
        await expect(
            validateElectronSourcesOnline(
                root,
                contract,
                upstreamFetch(contract, () => new Response(rows.join('\n')))
            )
        ).resolves.toEqual(['ffmpeg-v1.2.3-darwin-arm64.zip: Electron release checksum drifted']);
    });

    it.each(['identical', 'different'])('rejects duplicate target records with %s digests', async (kind) => {
        const { root, contract } = fixture();
        const rows = contract.targets.flatMap((target) => [
            `${target.sha256} *${target.archive}`,
            `${kind === 'identical' ? target.sha256 : digest('different archive')} *${target.archive}`,
            `${target.ffmpegArchiveSha256} *${target.ffmpegArchive}`,
        ]);
        await expect(
            validateElectronSourcesOnline(
                root,
                contract,
                upstreamFetch(contract, () => new Response(rows.join('\n')))
            )
        ).resolves.toEqual(['electron-v1.2.3-darwin-arm64.zip: Electron release checksum records duplicated (2)']);
    });

    it('rejects an unsuccessful checksum response even with matching rows', async () => {
        const { root, contract } = fixture();
        const rows = contract.targets.map((target) => `${target.sha256} *${target.archive}`);
        await expect(
            validateElectronSourcesOnline(
                root,
                contract,
                upstreamFetch(contract, () => new Response(rows.join('\n'), { status: 503 }))
            )
        ).resolves.toEqual(['Electron release checksums drifted']);
    });

    it('rejects coordinated local revision tampering', async () => {
        const { root, contract } = fixture();
        const altered = { ...contract, revision: 'd'.repeat(40) };
        write(root, 'public/legal/ELECTRON-SOURCES.json', JSON.stringify(altered));
        write(root, 'public/legal/THIRD-PARTY-NOTICES.md', noticeText(altered));

        await expect(validateElectronSourcesOnline(root, altered, upstreamFetch(contract))).resolves.toContain(
            'Electron source revision drifted'
        );
    });
});
