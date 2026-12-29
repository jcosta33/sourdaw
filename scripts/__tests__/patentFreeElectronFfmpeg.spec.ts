import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { zipSync } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';

import {
    ELECTRON_RUNTIME_CONTRACT,
    MACOS_ELECTRON_FFMPEG_PATH,
    type ElectronReleaseTarget,
    type ElectronRuntimeContract,
} from '../electronRuntimeContract';
import { afterExtract, afterPack, createAfterExtract, type AfterPackContext } from '../flipElectronFuses';
import {
    MAX_FFMPEG_ARCHIVE_BYTES,
    PATENT_FREE_FFMPEG_CACHE_DIR,
    STAGED_ELECTRON_FFMPEG_PATH,
    extractVerifiedFfmpegMember,
    extractedElectronFfmpegPath,
    ffmpegArchiveCachePath,
    ffmpegMemberFileName,
    replaceExtractedElectronFfmpeg,
    stagedElectronFfmpegPath,
    type ReplaceExtractedElectronFfmpeg,
} from '../patentFreeElectronFfmpeg';

const roots: string[] = [];

function sha256(bytes: Uint8Array | string): string {
    return createHash('sha256').update(bytes).digest('hex');
}

function tempRoot(): string {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-patent-free-ffmpeg-'));
    roots.push(root);
    return root;
}

function findTarget(contract: ElectronRuntimeContract, platform: string, arch: string): ElectronReleaseTarget {
    const target = contract.targets.find((entry) => entry.platform === platform && entry.arch === arch);
    if (target === undefined) {
        throw new Error(`test contract missing ${platform}/${arch} target`);
    }
    return target;
}

function makeContext(root: string, platform: string, arch: number): AfterPackContext {
    return {
        appOutDir: join(root, 'out'),
        electronPlatformName: platform,
        arch,
        packager: { appInfo: { productFilename: 'Sourdaw' } },
    };
}

function pinnedContractFor(
    platform: ElectronReleaseTarget['platform'],
    arch: ElectronReleaseTarget['arch'],
    memberBytes: Uint8Array,
    entries?: Record<string, Uint8Array>
): { contract: ElectronRuntimeContract; archiveBytes: Uint8Array; target: ElectronReleaseTarget } {
    const archiveBytes = zipSync(entries ?? { [ffmpegMemberFileName(platform)]: memberBytes });
    const contract: ElectronRuntimeContract = {
        ...ELECTRON_RUNTIME_CONTRACT,
        targets: ELECTRON_RUNTIME_CONTRACT.targets.map((target) =>
            target.platform === platform && target.arch === arch
                ? {
                      ...target,
                      ffmpegArchiveSha256: sha256(archiveBytes),
                      ffmpegSha256: sha256(memberBytes),
                  }
                : target
        ),
    };
    return { contract, archiveBytes, target: findTarget(contract, platform, arch) };
}

function zipFetcher(archiveBytes: Uint8Array): {
    fetcher: typeof fetch;
    urls: string[];
    headers: unknown[];
} {
    const urls: string[] = [];
    const headers: unknown[] = [];
    const fetcher: typeof fetch = (input, init) => {
        urls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        headers.push(init?.headers);
        return Promise.resolve(new Response(new Uint8Array(archiveBytes), { status: 200 }));
    };
    return { fetcher, urls, headers };
}

function seedExistingTarget(context: AfterPackContext, contents: string): string {
    const destination = extractedElectronFfmpegPath(context);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, contents);
    return destination;
}

afterEach(() => {
    for (const root of roots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});

describe('Electron non-proprietary FFmpeg contract', () => {
    it('matches ELECTRON-SOURCES.json in JSON serialization and pins the non-proprietary archives', () => {
        const manifestPath = join(import.meta.dirname, '..', '..', 'public', 'legal', 'ELECTRON-SOURCES.json');
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ElectronRuntimeContract;
        expect(JSON.stringify(manifest)).toBe(JSON.stringify(ELECTRON_RUNTIME_CONTRACT));
        expect(ELECTRON_RUNTIME_CONTRACT.targets).toHaveLength(4);

        const expected = [
            {
                platform: 'darwin',
                arch: 'arm64',
                ffmpegArchive: 'ffmpeg-v45.8.2-darwin-arm64.zip',
                ffmpegArchiveSha256: '82ad36e0e33d49ca1b8e24f018d0feb74f642c1f8c2f1d3d119a344d2fc1d40c',
                ffmpegSha256: '987be5c7e8cb6dc3ec4913f1078b85b5b91d04e53ebce392a9c7a01c3c56d028',
                member: 'libffmpeg.dylib',
            },
            {
                platform: 'linux',
                arch: 'arm64',
                ffmpegArchive: 'ffmpeg-v45.8.2-linux-arm64.zip',
                ffmpegArchiveSha256: 'e91052de32e4795e85b4c9578f6cc1e306303204b58078c1b72644bce84a5dfa',
                ffmpegSha256: '07637ea54da4e356d0b7a77885f956d6017b21388516be81459d44225f1731c2',
                member: 'libffmpeg.so',
            },
            {
                platform: 'linux',
                arch: 'x64',
                ffmpegArchive: 'ffmpeg-v45.8.2-linux-x64.zip',
                ffmpegArchiveSha256: '65ff7234ca4d1e75eac7b188fb02c055b5b502b05b6c5ee4a7b4da250471de17',
                ffmpegSha256: '3e3c1777b268e76a7433e778f0a0e9668e468f70368f5efc0f64266d1f1d587c',
                member: 'libffmpeg.so',
            },
            {
                platform: 'win32',
                arch: 'x64',
                ffmpegArchive: 'ffmpeg-v45.8.2-win32-x64.zip',
                ffmpegArchiveSha256: '4b751554d9d914290c8292622df5997cfa8fd5055b63d1704b601bcf051418f1',
                ffmpegSha256: '22996d33741bc8eeea2417d739d22b73fe810647303c14b5843196268c8ba4d7',
                member: 'ffmpeg.dll',
            },
        ] as const;

        for (const pin of expected) {
            const target = findTarget(ELECTRON_RUNTIME_CONTRACT, pin.platform, pin.arch);
            expect(target.ffmpegArchive).toBe(pin.ffmpegArchive);
            expect(target.ffmpegArchiveSha256).toBe(pin.ffmpegArchiveSha256);
            expect(target.ffmpegSha256).toBe(pin.ffmpegSha256);
            expect(target.ffmpegSha256).not.toBe('0459c34824d9b04804b1ca3917244eaf6f1892127b40942a8bf4836e68ac6180');
            expect(ffmpegMemberFileName(target.platform)).toBe(pin.member);
        }
    });

    it('exports one repository-relative staged cache path for releaseProof', () => {
        expect(STAGED_ELECTRON_FFMPEG_PATH).toBe('node_modules/.cache/sourdaw-electron-ffmpeg/libffmpeg.dylib');
        expect(PATENT_FREE_FFMPEG_CACHE_DIR).toBe('node_modules/.cache/sourdaw-electron-ffmpeg');
        expect(stagedElectronFfmpegPath('/checkout')).toBe(
            join('/checkout', 'node_modules/.cache/sourdaw-electron-ffmpeg/libffmpeg.dylib')
        );
        expect(STAGED_ELECTRON_FFMPEG_PATH.startsWith('/')).toBe(false);
    });
});

describe('replaceExtractedElectronFfmpeg', () => {
    it.each([
        { platform: 'darwin' as const, arch: 'arm64' as const, archNumber: 3 },
        { platform: 'win32' as const, arch: 'x64' as const, archNumber: 1 },
        { platform: 'linux' as const, arch: 'x64' as const, archNumber: 1 },
        { platform: 'linux' as const, arch: 'arm64' as const, archNumber: 3 },
    ])('writes verified non-proprietary bytes to the $platform/$arch afterExtract path', async (entry) => {
        const memberBytes = Buffer.from(`non-proprietary ${entry.platform} ${entry.arch} ffmpeg`);
        const { contract, archiveBytes, target } = pinnedContractFor(entry.platform, entry.arch, memberBytes);
        const root = tempRoot();
        const cacheDir = join(root, PATENT_FREE_FFMPEG_CACHE_DIR);
        const context = makeContext(root, entry.platform, entry.archNumber);
        const destination = seedExistingTarget(context, 'stock Electron libffmpeg with aac and h264');

        const { fetcher, urls, headers } = zipFetcher(archiveBytes);
        await replaceExtractedElectronFfmpeg(context, contract, { fetcher, cacheDir });

        expect(readFileSync(destination).equals(memberBytes)).toBe(true);
        if (process.platform !== 'win32') {
            expect(statSync(destination).mode & 0o777).toBe(0o755);
        }
        expect(urls).toEqual([
            `https://github.com/electron/electron/releases/download/v${contract.version}/${target.ffmpegArchive}`,
        ]);
        expect(headers).toEqual([{ Accept: 'application/zip, application/octet-stream' }]);

        if (entry.platform === 'darwin') {
            expect(destination).toBe(join(context.appOutDir, 'Electron.app', MACOS_ELECTRON_FFMPEG_PATH));
            expect(readFileSync(stagedElectronFfmpegPath(root)).equals(memberBytes)).toBe(true);
        } else {
            expect(existsSync(join(cacheDir, 'libffmpeg.dylib'))).toBe(false);
        }

        const offlineFetcher: typeof fetch = () => {
            throw new Error('unexpected network request on verified cache hit');
        };
        await replaceExtractedElectronFfmpeg(context, contract, { fetcher: offlineFetcher, cacheDir });
        expect(readFileSync(destination).equals(memberBytes)).toBe(true);
    });

    it('does not overwrite a staged darwin dylib cache file during a Windows or Linux pack', async () => {
        const cacheDir = tempRoot();
        const staged = join(cacheDir, 'libffmpeg.dylib');
        writeFileSync(staged, 'darwin reference');
        const { contract, archiveBytes } = pinnedContractFor('win32', 'x64', Buffer.from('patent-free ffmpeg.dll'));

        await replaceExtractedElectronFfmpeg(makeContext(tempRoot(), 'win32', 1), contract, {
            fetcher: zipFetcher(archiveBytes).fetcher,
            cacheDir,
        });

        expect(readFileSync(staged, 'utf8')).toBe('darwin reference');
    });

    it('re-fetches once and atomically replaces a cache file whose archive digest drifted', async () => {
        const memberBytes = Buffer.from('patent-free libffmpeg');
        const { contract, archiveBytes, target } = pinnedContractFor('linux', 'x64', memberBytes);
        const context = makeContext(tempRoot(), 'linux', 1);
        const cacheDir = tempRoot();
        const archiveCachePath = join(cacheDir, target.ffmpegArchive);
        writeFileSync(archiveCachePath, 'tampered cache bytes');

        const { fetcher, urls } = zipFetcher(archiveBytes);
        await replaceExtractedElectronFfmpeg(context, contract, { fetcher, cacheDir });

        expect(urls).toHaveLength(1);
        expect(readFileSync(archiveCachePath).equals(Buffer.from(archiveBytes))).toBe(true);
        expect(readFileSync(extractedElectronFfmpegPath(context)).equals(memberBytes)).toBe(true);
    });

    it('rejects an archive digest mismatch and never overwrites the pre-existing target or cache', async () => {
        const memberBytes = Buffer.from('patent-free libffmpeg');
        const { contract, target } = pinnedContractFor('darwin', 'arm64', memberBytes);
        const wrongArchive = zipSync({ 'libffmpeg.dylib': memberBytes, decoy: Buffer.from('extra') });
        const context = makeContext(tempRoot(), 'darwin', 3);
        const cacheDir = tempRoot();
        const destination = seedExistingTarget(context, 'pre-existing stock dylib');

        await expect(
            replaceExtractedElectronFfmpeg(context, contract, {
                fetcher: zipFetcher(wrongArchive).fetcher,
                cacheDir,
            })
        ).rejects.toThrow(`${target.ffmpegArchive} SHA-256 does not match pinned provenance`);

        expect(readFileSync(destination, 'utf8')).toBe('pre-existing stock dylib');
        expect(existsSync(ffmpegArchiveCachePath(cacheDir, target.ffmpegArchive))).toBe(false);
        expect(existsSync(join(cacheDir, 'libffmpeg.dylib'))).toBe(false);
    });

    it('rejects a member digest mismatch and never overwrites the pre-existing target', async () => {
        const { contract } = pinnedContractFor('win32', 'x64', Buffer.from('expected member'));
        const archiveBytes = zipSync({ 'ffmpeg.dll': Buffer.from('unlicensed decoder build') });
        const mismatchingContract: ElectronRuntimeContract = {
            ...contract,
            targets: contract.targets.map((target) =>
                target.platform === 'win32' ? { ...target, ffmpegArchiveSha256: sha256(archiveBytes) } : target
            ),
        };
        const context = makeContext(tempRoot(), 'win32', 1);
        const destination = seedExistingTarget(context, 'pre-existing ffmpeg.dll');
        const cacheDir = tempRoot();

        await expect(
            replaceExtractedElectronFfmpeg(context, mismatchingContract, {
                fetcher: zipFetcher(archiveBytes).fetcher,
                cacheDir,
            })
        ).rejects.toThrow('ffmpeg.dll SHA-256 does not match pinned Electron FFmpeg provenance');

        expect(readFileSync(destination, 'utf8')).toBe('pre-existing ffmpeg.dll');
        expect(existsSync(join(cacheDir, 'libffmpeg.dylib'))).toBe(false);
    });

    it.each([
        { label: 'an extra entry', entries: { 'libffmpeg.so': 'new', 'extra.txt': 'extra' } },
        { label: 'the wrong member name', entries: { 'libffmpeg-other.so': 'new' } },
        { label: 'a nested member path', entries: { 'lib/libffmpeg.so': 'new' } },
        { label: 'no members', entries: {} },
    ])('rejects a zip archive with $label without touching the target', async ({ entries }) => {
        const memberBytes = Buffer.from('new');
        const encoded: Record<string, Uint8Array> = Object.fromEntries(
            Object.entries(entries).map(([name, value]) => [name, Buffer.from(value)])
        );
        const { contract, archiveBytes, target } = pinnedContractFor('linux', 'x64', memberBytes, encoded);
        const context = makeContext(tempRoot(), 'linux', 1);
        const destination = seedExistingTarget(context, 'stock libffmpeg.so');

        await expect(
            replaceExtractedElectronFfmpeg(context, contract, {
                fetcher: zipFetcher(archiveBytes).fetcher,
                cacheDir: tempRoot(),
            })
        ).rejects.toThrow(`${target.ffmpegArchive} must contain exactly one member named libffmpeg.so`);
        expect(() => extractVerifiedFfmpegMember(archiveBytes, target)).toThrow(
            `must contain exactly one member named libffmpeg.so`
        );
        expect(readFileSync(destination, 'utf8')).toBe('stock libffmpeg.so');
    });

    it('refuses an oversized archive declared by Content-Length before writing anything', async () => {
        const { contract, target } = pinnedContractFor('linux', 'x64', Buffer.from('member'));
        const context = makeContext(tempRoot(), 'linux', 1);
        const destination = seedExistingTarget(context, 'stock libffmpeg.so');
        const cacheDir = tempRoot();
        const oversizedFetcher: typeof fetch = () =>
            Promise.resolve(
                new Response('tiny body', {
                    status: 200,
                    headers: { 'content-length': String(MAX_FFMPEG_ARCHIVE_BYTES + 1) },
                })
            );

        await expect(
            replaceExtractedElectronFfmpeg(context, contract, { fetcher: oversizedFetcher, cacheDir })
        ).rejects.toThrow(`Electron FFmpeg archive exceeds ${String(MAX_FFMPEG_ARCHIVE_BYTES)} byte size limit`);

        expect(readFileSync(destination, 'utf8')).toBe('stock libffmpeg.so');
        expect(existsSync(ffmpegArchiveCachePath(cacheDir, target.ffmpegArchive))).toBe(false);
    });

    it('rejects an unsuccessful download response', async () => {
        const { contract } = pinnedContractFor('linux', 'x64', Buffer.from('member'));
        const context = makeContext(tempRoot(), 'linux', 1);
        const destination = seedExistingTarget(context, 'stock libffmpeg.so');
        const failingFetcher: typeof fetch = () => Promise.resolve(new Response('not found', { status: 404 }));

        await expect(
            replaceExtractedElectronFfmpeg(context, contract, { fetcher: failingFetcher, cacheDir: tempRoot() })
        ).rejects.toThrow('Electron FFmpeg archive download failed (404)');
        expect(readFileSync(destination, 'utf8')).toBe('stock libffmpeg.so');
    });
});

describe('afterExtract hook wiring', () => {
    it('keeps named hook exports and stages legal files before replacing FFmpeg', async () => {
        expect(afterExtract).toBeTypeOf('function');
        expect(afterPack).toBeTypeOf('function');

        const context = makeContext(tempRoot(), 'darwin', 3);
        const resources = join(context.appOutDir, 'Electron.app', 'Contents', 'Resources');
        mkdirSync(resources, { recursive: true });
        writeFileSync(join(resources, 'LICENSE.electron.txt'), 'fixture license');
        writeFileSync(join(resources, 'LICENSES.chromium.html'), 'fixture notices');

        const contract: ElectronRuntimeContract = {
            ...ELECTRON_RUNTIME_CONTRACT,
            licenseSha256: sha256('fixture license'),
            targets: ELECTRON_RUNTIME_CONTRACT.targets.map((target) => ({
                ...target,
                noticesSha256: sha256('fixture notices'),
            })),
        };
        const observedOrder: string[] = [];
        const replaceFfmpeg: ReplaceExtractedElectronFfmpeg = (receivedContext, receivedContract) => {
            expect(receivedContext).toBe(context);
            expect(receivedContract).toBe(contract);
            observedOrder.push(readFileSync(join(resources, 'legal/electron-LICENSE.txt'), 'utf8'));
            return Promise.resolve();
        };

        await createAfterExtract(contract, replaceFfmpeg)(context);

        expect(observedOrder).toEqual(['fixture license']);
        expect(readFileSync(join(resources, 'legal/electron-LICENSES.chromium.html'), 'utf8')).toBe('fixture notices');
    });
});
