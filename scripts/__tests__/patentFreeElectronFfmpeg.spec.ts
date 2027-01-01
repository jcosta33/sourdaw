import { createHash } from 'node:crypto';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { zipSync } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';

import {
    ELECTRON_RUNTIME_CONTRACT,
    type ElectronReleaseTarget,
    type ElectronRuntimeContract,
} from '../electronRuntimeContract';
import { afterExtract, afterPack, createAfterExtract, type AfterPackContext } from '../flipElectronFuses';
import {
    MAX_FFMPEG_ARCHIVE_BYTES,
    PATENT_FREE_FFMPEG_CACHE_DIR,
    STAGED_ELECTRON_FFMPEG_PATH,
    ensureStagedElectronFfmpeg,
    extractVerifiedFfmpegMember,
    extractedElectronFfmpegPath,
    ffmpegArchiveCachePath,
    ffmpegMemberFileName,
    replaceExtractedElectronFfmpeg,
    stagedElectronFfmpegPath,
    verifyPackagedElectronFfmpeg,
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

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJsonRecord(path: string): Record<string, unknown> {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(parsed)) {
        throw new Error(`Expected JSON object in ${path}`);
    }
    return parsed;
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

function literalLibraryPath(appOutDir: string, platform: string): string {
    if (platform === 'darwin') {
        return join(
            appOutDir,
            'Electron.app',
            'Contents',
            'Frameworks',
            'Electron Framework.framework',
            'Versions',
            'A',
            'Libraries',
            'libffmpeg.dylib'
        );
    }
    if (platform === 'win32') {
        return join(appOutDir, 'ffmpeg.dll');
    }
    if (platform === 'linux') {
        return join(appOutDir, 'libffmpeg.so');
    }
    throw new Error(`unexpected test platform ${platform}`);
}

function seedTargetFile(destination: string, contents: string): void {
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, contents);
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
    if (typeof input === 'string') {
        return input;
    }
    if (input instanceof URL) {
        return input.href;
    }
    return input.url;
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
        targets: ELECTRON_RUNTIME_CONTRACT.targets.map((target) => {
            if (target.platform !== platform || target.arch !== arch) {
                return target;
            }
            return {
                ...target,
                ffmpegArchiveSha256: sha256(archiveBytes),
                ffmpegSha256: sha256(memberBytes),
            };
        }),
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
        urls.push(requestUrl(input));
        headers.push(init?.headers);
        return Promise.resolve(new Response(new Uint8Array(archiveBytes), { status: 200 }));
    };
    return { fetcher, urls, headers };
}

function archiveUrl(contract: ElectronRuntimeContract, target: ElectronReleaseTarget): string {
    return `https://github.com/electron/electron/releases/download/v${contract.version}/${target.ffmpegArchive}`;
}

afterEach(() => {
    for (const root of roots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});

describe('Electron non-proprietary FFmpeg contract', () => {
    it('matches ELECTRON-SOURCES.json and pins the non-proprietary archives', () => {
        const repoRoot = join(import.meta.dirname, '..', '..');
        const manifestPath = join(repoRoot, 'public', 'legal', 'ELECTRON-SOURCES.json');
        const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
        const projectPackage = readJsonRecord(join(repoRoot, 'package.json'));
        const electronPackage = readJsonRecord(join(repoRoot, 'node_modules', 'electron', 'package.json'));
        const electronChecksums = readJsonRecord(join(repoRoot, 'node_modules', 'electron', 'checksums.json'));

        const installedElectronVersion = electronPackage.version;
        expect(installedElectronVersion).toMatch(/^\d+\.\d+\.\d+$/);
        if (typeof installedElectronVersion !== 'string') {
            throw new TypeError('Installed Electron package.json is missing version');
        }
        const devDependencies = projectPackage.devDependencies;
        if (!isRecord(devDependencies)) {
            throw new Error('package.json is missing devDependencies');
        }
        expect(devDependencies.electron).toBe(installedElectronVersion);
        expect(ELECTRON_RUNTIME_CONTRACT.version).toBe(installedElectronVersion);
        expect(ELECTRON_RUNTIME_CONTRACT.specifier).toBe(installedElectronVersion);
        expect(manifest).toEqual(ELECTRON_RUNTIME_CONTRACT);
        expect(JSON.stringify(manifest)).toBe(JSON.stringify(ELECTRON_RUNTIME_CONTRACT));
        expect(ELECTRON_RUNTIME_CONTRACT.targets).toHaveLength(4);

        const expected = [
            {
                platform: 'darwin',
                arch: 'arm64',
                ffmpegArchiveSha256: '28f248207ee3eb984be9ea1a435ab6c59cb2fe461faad4d1f9326facf3d76a5a',
                ffmpegSha256: '9968fca06aed6753ce2f6079c01d9455e80e63afe900377bd82b4990f79b57f6',
                member: 'libffmpeg.dylib',
            },
            {
                platform: 'linux',
                arch: 'arm64',
                ffmpegArchiveSha256: '9fc39b70e8f6573914fe3c4a06f1fb57b53fa8c6ce1867c88478aebaa7073df3',
                ffmpegSha256: 'bf0532599fcc7c6a75ab79a01c93473c5cc757f12c05b7dc3ca72f6b3e27e755',
                member: 'libffmpeg.so',
            },
            {
                platform: 'linux',
                arch: 'x64',
                ffmpegArchiveSha256: 'd3eaad314a5516f3e8c3a24c208cf9859ac8742dae56aad351d793b9fe2c6dd6',
                ffmpegSha256: 'ff6693d83c30fc1e2bc791abf4750f4b4ae832be75430bd09468649381ed6eae',
                member: 'libffmpeg.so',
            },
            {
                platform: 'win32',
                arch: 'x64',
                ffmpegArchiveSha256: 'c6eb904d882aa9bcf561947b23b31176904285629ce8cb6dcf49c564b099ea8a',
                ffmpegSha256: '3b86b373764a06ad7ce62519714e9b79c26fdd6ccfa945d3b4aab562e354d513',
                member: 'ffmpeg.dll',
            },
        ] as const;

        for (const pin of expected) {
            const target = findTarget(ELECTRON_RUNTIME_CONTRACT, pin.platform, pin.arch);
            const expectedArchive = `ffmpeg-v${installedElectronVersion}-${pin.platform}-${pin.arch}.zip`;
            expect(target.ffmpegArchive).toBe(expectedArchive);
            expect(target.ffmpegArchiveSha256).toBe(pin.ffmpegArchiveSha256);
            expect(electronChecksums[expectedArchive]).toBe(pin.ffmpegArchiveSha256);
            expect(target.ffmpegSha256).toBe(pin.ffmpegSha256);
            expect(target.ffmpegSha256).not.toBe('0459c34824d9b04804b1ca3917244eaf6f1892127b40942a8bf4836e68ac6180');
            expect(ffmpegMemberFileName(target.platform)).toBe(pin.member);
        }
    });

    it('exports one repository-relative staged cache path for releaseProof', () => {
        const expectedStaged = join('/checkout', 'node_modules/.cache/sourdaw-electron-ffmpeg/libffmpeg.dylib');
        expect(STAGED_ELECTRON_FFMPEG_PATH).toBe('node_modules/.cache/sourdaw-electron-ffmpeg/libffmpeg.dylib');
        expect(PATENT_FREE_FFMPEG_CACHE_DIR).toBe('node_modules/.cache/sourdaw-electron-ffmpeg');
        expect(stagedElectronFfmpegPath('/checkout')).toBe(expectedStaged);
        expect(STAGED_ELECTRON_FFMPEG_PATH.startsWith('/')).toBe(false);
    });
});

describe('extractedElectronFfmpegPath', () => {
    it('resolves the literal darwin libffmpeg.dylib path inside Electron.app', () => {
        const context = makeContext(tempRoot(), 'darwin', 3);
        const expected = join(
            context.appOutDir,
            'Electron.app',
            'Contents',
            'Frameworks',
            'Electron Framework.framework',
            'Versions',
            'A',
            'Libraries',
            'libffmpeg.dylib'
        );
        expect(extractedElectronFfmpegPath(context)).toBe(expected);
    });

    it('resolves the literal win32 ffmpeg.dll path', () => {
        const context = makeContext(tempRoot(), 'win32', 1);
        expect(extractedElectronFfmpegPath(context)).toBe(join(context.appOutDir, 'ffmpeg.dll'));
    });

    it('resolves the literal linux libffmpeg.so path', () => {
        const context = makeContext(tempRoot(), 'linux', 1);
        expect(extractedElectronFfmpegPath(context)).toBe(join(context.appOutDir, 'libffmpeg.so'));
    });
});

describe('replaceExtractedElectronFfmpeg', () => {
    it.each([
        { platform: 'darwin' as const, arch: 'arm64' as const, archNumber: 3, stagesSharedDylib: true },
        { platform: 'win32' as const, arch: 'x64' as const, archNumber: 1, stagesSharedDylib: false },
        { platform: 'linux' as const, arch: 'x64' as const, archNumber: 1, stagesSharedDylib: false },
        { platform: 'linux' as const, arch: 'arm64' as const, archNumber: 3, stagesSharedDylib: false },
    ])('writes verified non-proprietary bytes to the $platform/$arch afterExtract path', async (entry) => {
        const memberBytes = Buffer.from(`non-proprietary ${entry.platform} ${entry.arch} ffmpeg`);
        const { contract, archiveBytes, target } = pinnedContractFor(entry.platform, entry.arch, memberBytes);
        const root = tempRoot();
        const cacheDir = join(root, PATENT_FREE_FFMPEG_CACHE_DIR);
        const context = makeContext(root, entry.platform, entry.archNumber);
        const destination = literalLibraryPath(context.appOutDir, entry.platform);
        seedTargetFile(destination, 'stock Electron libffmpeg with aac and h264');

        const { fetcher, urls, headers } = zipFetcher(archiveBytes);
        await replaceExtractedElectronFfmpeg(context, contract, { fetcher, cacheDir });

        expect(extractedElectronFfmpegPath(context)).toBe(destination);
        expect(readFileSync(destination).equals(memberBytes)).toBe(true);
        expect(urls).toEqual([archiveUrl(contract, target)]);
        expect(headers).toEqual([{ Accept: 'application/zip, application/octet-stream' }]);
        expect(existsSync(join(cacheDir, 'libffmpeg.dylib'))).toBe(entry.stagesSharedDylib);

        const offlineFetcher: typeof fetch = () => {
            throw new Error('unexpected network request on verified cache hit');
        };
        await replaceExtractedElectronFfmpeg(context, contract, { fetcher: offlineFetcher, cacheDir });
        expect(readFileSync(destination).equals(memberBytes)).toBe(true);
    });

    it('stages the verified darwin libffmpeg.dylib reference at the shared path', async () => {
        const memberBytes = Buffer.from('verified darwin non-proprietary dylib');
        const { contract, archiveBytes, target } = pinnedContractFor('darwin', 'arm64', memberBytes);
        const root = tempRoot();
        const cacheDir = join(root, PATENT_FREE_FFMPEG_CACHE_DIR);
        const context = makeContext(root, 'darwin', 3);
        const destination = literalLibraryPath(context.appOutDir, 'darwin');
        seedTargetFile(destination, 'stock dylib');

        await replaceExtractedElectronFfmpeg(context, contract, {
            fetcher: zipFetcher(archiveBytes).fetcher,
            cacheDir,
        });

        const staged = stagedElectronFfmpegPath(root);
        expect(staged).toBe(join(cacheDir, 'libffmpeg.dylib'));
        expect(readFileSync(staged).equals(memberBytes)).toBe(true);
        expect(sha256(readFileSync(staged))).toBe(target.ffmpegSha256);
    });

    it.skipIf(process.platform === 'win32')('sets mode 0o755 on the replaced target on POSIX', async () => {
        const { contract, archiveBytes } = pinnedContractFor('darwin', 'arm64', Buffer.from('dylib bytes'));
        const context = makeContext(tempRoot(), 'darwin', 3);
        const destination = literalLibraryPath(context.appOutDir, 'darwin');
        seedTargetFile(destination, 'stock dylib');

        await replaceExtractedElectronFfmpeg(context, contract, {
            fetcher: zipFetcher(archiveBytes).fetcher,
            cacheDir: tempRoot(),
        });

        expect(statSync(destination).mode & 0o777).toBe(0o755);
    });

    it.each(['win32', 'linux'] as const)(
        'does not overwrite a staged darwin dylib cache file during a %s pack',
        async (platform) => {
            const cacheDir = tempRoot();
            const staged = join(cacheDir, 'libffmpeg.dylib');
            writeFileSync(staged, 'darwin reference');
            const { contract, archiveBytes } = pinnedContractFor(platform, 'x64', Buffer.from('patent-free ffmpeg'));
            const context = makeContext(tempRoot(), platform, 1);
            seedTargetFile(literalLibraryPath(context.appOutDir, platform), 'stock library');

            await replaceExtractedElectronFfmpeg(context, contract, {
                fetcher: zipFetcher(archiveBytes).fetcher,
                cacheDir,
            });

            expect(readFileSync(staged, 'utf8')).toBe('darwin reference');
        }
    );

    it('re-fetches once and atomically replaces a cache file whose archive digest drifted', async () => {
        const memberBytes = Buffer.from('patent-free libffmpeg');
        const { contract, archiveBytes, target } = pinnedContractFor('linux', 'x64', memberBytes);
        const context = makeContext(tempRoot(), 'linux', 1);
        const cacheDir = tempRoot();
        const archiveCachePath = join(cacheDir, target.ffmpegArchive);
        const destination = literalLibraryPath(context.appOutDir, 'linux');
        seedTargetFile(destination, 'stock libffmpeg.so');
        writeFileSync(archiveCachePath, 'tampered cache bytes');

        const { fetcher, urls } = zipFetcher(archiveBytes);
        await replaceExtractedElectronFfmpeg(context, contract, { fetcher, cacheDir });

        expect(urls).toHaveLength(1);
        expect(readFileSync(archiveCachePath).equals(Buffer.from(archiveBytes))).toBe(true);
        expect(readFileSync(destination).equals(memberBytes)).toBe(true);
        expect(readdirSync(cacheDir).filter((name) => name.startsWith('.'))).toEqual([]);
    });

    it('rejects when the extracted target is missing without creating target dirs or staged cache', async () => {
        const { contract, archiveBytes, target } = pinnedContractFor('darwin', 'arm64', Buffer.from('dylib'));
        const context = makeContext(tempRoot(), 'darwin', 3);
        const cacheDir = tempRoot();
        const destination = literalLibraryPath(context.appOutDir, 'darwin');
        const { fetcher, urls } = zipFetcher(archiveBytes);

        await expect(replaceExtractedElectronFfmpeg(context, contract, { fetcher, cacheDir })).rejects.toThrow(
            `Extracted Electron FFmpeg target is missing or not a regular file: ${destination}`
        );

        expect(existsSync(destination)).toBe(false);
        expect(existsSync(context.appOutDir)).toBe(false);
        expect(existsSync(join(cacheDir, 'libffmpeg.dylib'))).toBe(false);
        expect(existsSync(ffmpegArchiveCachePath(cacheDir, target.ffmpegArchive))).toBe(false);
        expect(urls).toEqual([]);
    });

    it('rejects when the extracted target path is a directory rather than a regular file', async () => {
        const { contract, archiveBytes } = pinnedContractFor('linux', 'x64', Buffer.from('so'));
        const context = makeContext(tempRoot(), 'linux', 1);
        const cacheDir = tempRoot();
        const destination = literalLibraryPath(context.appOutDir, 'linux');
        mkdirSync(destination, { recursive: true });

        await expect(
            replaceExtractedElectronFfmpeg(context, contract, { fetcher: zipFetcher(archiveBytes).fetcher, cacheDir })
        ).rejects.toThrow('missing or not a regular file');

        expect(statSync(destination).isDirectory()).toBe(true);
        expect(existsSync(join(cacheDir, 'libffmpeg.dylib'))).toBe(false);
    });

    it('rejects an archive digest mismatch and never overwrites the pre-existing target or cache', async () => {
        const memberBytes = Buffer.from('patent-free libffmpeg');
        const { contract, target } = pinnedContractFor('darwin', 'arm64', memberBytes);
        const wrongArchive = zipSync({ 'libffmpeg.dylib': memberBytes, decoy: Buffer.from('extra') });
        const context = makeContext(tempRoot(), 'darwin', 3);
        const cacheDir = tempRoot();
        const destination = literalLibraryPath(context.appOutDir, 'darwin');
        seedTargetFile(destination, 'pre-existing stock dylib');

        await expect(
            replaceExtractedElectronFfmpeg(context, contract, { fetcher: zipFetcher(wrongArchive).fetcher, cacheDir })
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
        const destination = literalLibraryPath(context.appOutDir, 'win32');
        const cacheDir = tempRoot();
        seedTargetFile(destination, 'pre-existing ffmpeg.dll');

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
        const destination = literalLibraryPath(context.appOutDir, 'linux');
        seedTargetFile(destination, 'stock libffmpeg.so');

        await expect(
            replaceExtractedElectronFfmpeg(context, contract, {
                fetcher: zipFetcher(archiveBytes).fetcher,
                cacheDir: tempRoot(),
            })
        ).rejects.toThrow(`${target.ffmpegArchive} must contain exactly one member named libffmpeg.so`);
        expect(() => extractVerifiedFfmpegMember(archiveBytes, target)).toThrow(
            'must contain exactly one member named libffmpeg.so'
        );
        expect(readFileSync(destination, 'utf8')).toBe('stock libffmpeg.so');
    });

    it('refuses an oversized Content-Length header, cancels its body, and writes nothing', async () => {
        const { contract, target } = pinnedContractFor('linux', 'x64', Buffer.from('member'));
        const context = makeContext(tempRoot(), 'linux', 1);
        const destination = literalLibraryPath(context.appOutDir, 'linux');
        const cacheDir = tempRoot();
        let enqueued = false;
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                if (!enqueued) {
                    enqueued = true;
                    controller.enqueue(new Uint8Array([1]));
                }
            },
            cancel() {
                cancelled = true;
            },
        });
        seedTargetFile(destination, 'stock libffmpeg.so');
        const oversizedFetcher: typeof fetch = () =>
            Promise.resolve(
                new Response(body, {
                    status: 200,
                    headers: { 'content-length': String(MAX_FFMPEG_ARCHIVE_BYTES + 1) },
                })
            );

        await expect(
            replaceExtractedElectronFfmpeg(context, contract, { fetcher: oversizedFetcher, cacheDir })
        ).rejects.toThrow(`Electron FFmpeg archive exceeds ${String(MAX_FFMPEG_ARCHIVE_BYTES)} byte size limit`);

        expect(cancelled).toBe(true);
        expect(readFileSync(destination, 'utf8')).toBe('stock libffmpeg.so');
        expect(existsSync(ffmpegArchiveCachePath(cacheDir, target.ffmpegArchive))).toBe(false);
    });

    it('refuses a streamed archive exceeding 32 MiB without Content-Length and cancels the stream', async () => {
        const { contract, target } = pinnedContractFor('linux', 'x64', Buffer.from('member'));
        const context = makeContext(tempRoot(), 'linux', 1);
        const destination = literalLibraryPath(context.appOutDir, 'linux');
        const cacheDir = tempRoot();
        const chunk = new Uint8Array(16 * 1024 * 1024);
        let enqueued = 0;
        let cancelled = false;
        const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
                if (enqueued < 3) {
                    enqueued += 1;
                    controller.enqueue(chunk);
                }
            },
            cancel() {
                cancelled = true;
            },
        });
        seedTargetFile(destination, 'stock libffmpeg.so');
        const streamFetcher: typeof fetch = () => Promise.resolve(new Response(stream, { status: 200 }));

        await expect(
            replaceExtractedElectronFfmpeg(context, contract, { fetcher: streamFetcher, cacheDir })
        ).rejects.toThrow(`Electron FFmpeg archive exceeds ${String(MAX_FFMPEG_ARCHIVE_BYTES)} byte size limit`);

        expect(cancelled).toBe(true);
        expect(readFileSync(destination, 'utf8')).toBe('stock libffmpeg.so');
        expect(existsSync(ffmpegArchiveCachePath(cacheDir, target.ffmpegArchive))).toBe(false);
    });

    it('rejects an unsuccessful download response after cancelling its body', async () => {
        const { contract } = pinnedContractFor('linux', 'x64', Buffer.from('member'));
        const context = makeContext(tempRoot(), 'linux', 1);
        const destination = literalLibraryPath(context.appOutDir, 'linux');
        let enqueued = false;
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                if (!enqueued) {
                    enqueued = true;
                    controller.enqueue(new Uint8Array([1]));
                }
            },
            cancel() {
                cancelled = true;
            },
        });
        seedTargetFile(destination, 'stock libffmpeg.so');
        const failingFetcher: typeof fetch = () => Promise.resolve(new Response(body, { status: 404 }));

        await expect(
            replaceExtractedElectronFfmpeg(context, contract, { fetcher: failingFetcher, cacheDir: tempRoot() })
        ).rejects.toThrow('Electron FFmpeg archive download failed (404)');
        expect(cancelled).toBe(true);
        expect(readFileSync(destination, 'utf8')).toBe('stock libffmpeg.so');
    });

    it('aborts a stalled download on timeoutMs without touching the target or staged cache', async () => {
        const { contract } = pinnedContractFor('linux', 'x64', Buffer.from('member'));
        const context = makeContext(tempRoot(), 'linux', 1);
        const destination = literalLibraryPath(context.appOutDir, 'linux');
        const cacheDir = tempRoot();
        seedTargetFile(destination, 'stock libffmpeg.so');
        const stalledFetcher: typeof fetch = (_input, init) =>
            new Promise<Response>((_resolve, reject) => {
                const signal = init?.signal;
                if (signal === null || signal === undefined) {
                    throw new Error('expected an AbortSignal from download');
                }
                if (signal.aborted) {
                    reject(new Error('request aborted'));
                } else {
                    signal.addEventListener('abort', () => reject(new Error('request aborted')), { once: true });
                }
            });

        await expect(
            replaceExtractedElectronFfmpeg(context, contract, { fetcher: stalledFetcher, timeoutMs: 25, cacheDir })
        ).rejects.toThrow('request aborted');

        expect(readFileSync(destination, 'utf8')).toBe('stock libffmpeg.so');
        expect(existsSync(join(cacheDir, 'libffmpeg.dylib'))).toBe(false);
    });
});

describe('ensureStagedElectronFfmpeg', () => {
    it('fetches and stages verified darwin libffmpeg.dylib on a fresh checkout without a build', async () => {
        const memberBytes = Buffer.from('fresh-checkout non-proprietary libffmpeg');
        const { contract, archiveBytes, target } = pinnedContractFor('darwin', 'arm64', memberBytes);
        const root = tempRoot();
        const { fetcher, urls } = zipFetcher(archiveBytes);

        const stagedPath = await ensureStagedElectronFfmpeg(contract, { fetcher }, root);

        expect(stagedPath).toBe(stagedElectronFfmpegPath(root));
        expect(stagedPath).toBe(join(root, STAGED_ELECTRON_FFMPEG_PATH));
        expect(readFileSync(stagedPath).equals(memberBytes)).toBe(true);
        expect(sha256(readFileSync(stagedPath))).toBe(target.ffmpegSha256);
        expect(urls).toEqual([archiveUrl(contract, target)]);
    });

    it('reuses a verified staged libffmpeg.dylib on a second call with zero network', async () => {
        const memberBytes = Buffer.from('cached staged libffmpeg');
        const { contract, archiveBytes } = pinnedContractFor('darwin', 'arm64', memberBytes);
        const cacheDir = tempRoot();
        const { fetcher, urls } = zipFetcher(archiveBytes);
        const firstPath = await ensureStagedElectronFfmpeg(contract, { fetcher, cacheDir });
        const offlineFetcher: typeof fetch = () => {
            throw new Error('network must not be used when staged dylib already matches pin');
        };

        const secondPath = await ensureStagedElectronFfmpeg(contract, { fetcher: offlineFetcher, cacheDir });

        expect(secondPath).toBe(firstPath);
        expect(readFileSync(secondPath).equals(memberBytes)).toBe(true);
        expect(urls).toHaveLength(1);
    });

    it('rejects a bad download when staged cache drifted and never replaces staged bytes with bad data', async () => {
        const memberBytes = Buffer.from('expected member bytes');
        const { contract, target } = pinnedContractFor('darwin', 'arm64', memberBytes);
        const wrongArchive = zipSync({ 'libffmpeg.dylib': memberBytes, extra: Buffer.from('tamper') });
        const cacheDir = tempRoot();
        const stagedPath = join(cacheDir, 'libffmpeg.dylib');
        writeFileSync(stagedPath, 'prior unverified staged bytes');

        await expect(
            ensureStagedElectronFfmpeg(contract, { fetcher: zipFetcher(wrongArchive).fetcher, cacheDir })
        ).rejects.toThrow(`${target.ffmpegArchive} SHA-256 does not match pinned provenance`);

        expect(readFileSync(stagedPath, 'utf8')).toBe('prior unverified staged bytes');
    });
});

describe('verifyPackagedElectronFfmpeg', () => {
    it('accepts verified bytes at the literal darwin packaged bundle path', async () => {
        const memberBytes = Buffer.from('verified darwin packaged ffmpeg');
        const { contract } = pinnedContractFor('darwin', 'arm64', memberBytes);
        const context = makeContext(tempRoot(), 'darwin', 3);
        const packaged = join(
            context.appOutDir,
            'Sourdaw.app',
            'Contents',
            'Frameworks',
            'Electron Framework.framework',
            'Versions',
            'A',
            'Libraries',
            'libffmpeg.dylib'
        );
        seedTargetFile(packaged, memberBytes.toString('utf8'));

        await expect(verifyPackagedElectronFfmpeg(context, contract)).resolves.toBeUndefined();
        expect(readFileSync(packaged).equals(memberBytes)).toBe(true);
    });

    it.each(['win32', 'linux'] as const)('accepts verified bytes on %s packaged root', async (platform) => {
        const memberBytes = Buffer.from(`verified ${platform} packaged ffmpeg`);
        const { contract } = pinnedContractFor(platform, 'x64', memberBytes);
        const context = makeContext(tempRoot(), platform, 1);
        const name = platform === 'win32' ? 'ffmpeg.dll' : 'libffmpeg.so';
        seedTargetFile(join(context.appOutDir, name), memberBytes.toString('utf8'));

        await expect(verifyPackagedElectronFfmpeg(context, contract)).resolves.toBeUndefined();
    });

    it('rejects packaged bytes that differ from the pinned non-proprietary digest', async () => {
        const { contract } = pinnedContractFor('darwin', 'arm64', Buffer.from('expected member'));
        const context = makeContext(tempRoot(), 'darwin', 3);
        const packaged = join(
            context.appOutDir,
            'Sourdaw.app',
            'Contents',
            'Frameworks',
            'Electron Framework.framework',
            'Versions',
            'A',
            'Libraries',
            'libffmpeg.dylib'
        );
        seedTargetFile(packaged, 'stock proprietary bytes');

        await expect(verifyPackagedElectronFfmpeg(context, contract)).rejects.toThrow(
            'Packaged Electron FFmpeg does not match the pinned non-proprietary member digest'
        );
    });

    it('rejects a missing packaged library before signing', async () => {
        const { contract } = pinnedContractFor('linux', 'x64', Buffer.from('expected member'));
        const context = makeContext(tempRoot(), 'linux', 1);
        await expect(verifyPackagedElectronFfmpeg(context, contract)).rejects.toThrow(
            'Packaged Electron FFmpeg is missing'
        );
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
