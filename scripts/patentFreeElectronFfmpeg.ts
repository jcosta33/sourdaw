/**
 * Replaces Electron's bundled library with Electron's official non-proprietary build (no AAC or H.264
 * software decoders) during extraction, before bundle renaming, fuse flipping, and code signing.
 */
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import { unzipSync } from 'fflate';

import {
    ELECTRON_RUNTIME_CONTRACT,
    MACOS_ELECTRON_FFMPEG_PATH,
    electronReleaseTarget,
    type ElectronReleaseTarget,
    type ElectronRuntimeContract,
} from './electronRuntimeContract.ts';

export const MAX_FFMPEG_ARCHIVE_BYTES = 32 * 1024 * 1024;
export const FFMPEG_DOWNLOAD_TIMEOUT_MS = 60_000;

/** Repository-relative cache directory for the verified non-proprietary macOS library. */
export const PATENT_FREE_FFMPEG_CACHE_DIR = 'node_modules/.cache/sourdaw-electron-ffmpeg';
export const STAGED_ELECTRON_FFMPEG_PATH = `${PATENT_FREE_FFMPEG_CACHE_DIR}/libffmpeg.dylib`;

export type ElectronFfmpegExtractContext = {
    readonly appOutDir: string;
    readonly electronPlatformName: string;
    readonly arch: number;
};

export type ElectronFfmpegPackContext = ElectronFfmpegExtractContext & {
    readonly packager: {
        readonly appInfo: {
            readonly productFilename: string;
        };
    };
};

export type ReplaceElectronFfmpegOptions = {
    readonly fetcher?: typeof fetch;
    readonly cacheDir?: string;
    readonly timeoutMs?: number;
};

export type ReplaceExtractedElectronFfmpeg = (
    context: ElectronFfmpegExtractContext,
    contract: ElectronRuntimeContract
) => Promise<void>;

function sha256Hex(bytes: Uint8Array): string {
    return createHash('sha256').update(bytes).digest('hex');
}

export function ffmpegMemberFileName(platform: string): string {
    switch (platform) {
        case 'darwin':
            return 'libffmpeg.dylib';
        case 'linux':
            return 'libffmpeg.so';
        case 'win32':
            return 'ffmpeg.dll';
        default:
            throw new Error(`Unsupported Electron platform for FFmpeg replacement: ${platform}`);
    }
}

/** Path during extraction, after unpack/legal cleanup and before the macOS bundle rename. */
export function extractedElectronFfmpegPath(context: ElectronFfmpegExtractContext): string {
    if (context.electronPlatformName === 'darwin' || context.electronPlatformName === 'mas') {
        return join(context.appOutDir, 'Electron.app', MACOS_ELECTRON_FFMPEG_PATH);
    }
    if (context.electronPlatformName === 'win32') {
        return join(context.appOutDir, 'ffmpeg.dll');
    }
    if (context.electronPlatformName === 'linux') {
        return join(context.appOutDir, 'libffmpeg.so');
    }
    throw new Error(`Unsupported Electron platform for FFmpeg replacement: ${context.electronPlatformName}`);
}

export function stagedElectronFfmpegPath(root: string = process.cwd()): string {
    return resolve(root, ...STAGED_ELECTRON_FFMPEG_PATH.split('/'));
}

export function ffmpegArchiveCachePath(cacheDir: string, ffmpegArchive: string): string {
    if (
        ffmpegArchive === '' ||
        basename(ffmpegArchive) !== ffmpegArchive ||
        ffmpegArchive === '.' ||
        ffmpegArchive === '..'
    ) {
        throw new Error(`Invalid Electron FFmpeg archive file name: ${ffmpegArchive}`);
    }
    return join(cacheDir, ffmpegArchive);
}

function writeFileAtomic(path: string, bytes: Uint8Array): void {
    mkdirSync(dirname(path), { recursive: true });
    const temporary = join(dirname(path), `.${basename(path)}.${String(process.pid)}.${randomUUID()}.tmp`);
    try {
        writeFileSync(temporary, bytes);
        renameSync(temporary, path);
    } finally {
        if (existsSync(temporary)) {
            rmSync(temporary, { force: true });
        }
    }
}

/**
 * Verify archive pin, single-member zip layout, and member pin. Nothing unverified is returned.
 */
export function extractVerifiedFfmpegMember(archiveBytes: Uint8Array, target: ElectronReleaseTarget): Uint8Array {
    if (archiveBytes.byteLength > MAX_FFMPEG_ARCHIVE_BYTES || sha256Hex(archiveBytes) !== target.ffmpegArchiveSha256) {
        throw new Error(`${target.ffmpegArchive} SHA-256 does not match pinned provenance`);
    }
    let entries: Record<string, Uint8Array>;
    try {
        entries = unzipSync(archiveBytes);
    } catch (error) {
        throw new Error(`${target.ffmpegArchive} is not a readable zip archive`, { cause: error });
    }
    const expectedMember = ffmpegMemberFileName(target.platform);
    const fileNames = Object.keys(entries).filter((name) => !name.endsWith('/'));
    if (fileNames.length !== 1 || fileNames[0] !== expectedMember) {
        throw new Error(
            `${target.ffmpegArchive} must contain exactly one member named ${expectedMember}, got ${JSON.stringify(fileNames)}`
        );
    }
    const member = entries[expectedMember];
    if (member === undefined || sha256Hex(member) !== target.ffmpegSha256) {
        throw new Error(`${expectedMember} SHA-256 does not match pinned Electron FFmpeg provenance`);
    }
    return member;
}

async function cancelResponseBody(response: Response): Promise<void> {
    try {
        await response.body?.cancel();
    } catch (error) {
        // The request already failed; a failed stream cancellation must not mask that error.
        void error;
    }
}

async function downloadFfmpegArchive(url: string, fetcher: typeof fetch, timeoutMs: number): Promise<Buffer> {
    const response = await fetcher(url, {
        method: 'GET',
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { Accept: 'application/zip, application/octet-stream' },
    });
    if (!response.ok) {
        await cancelResponseBody(response);
        throw new Error(`Electron FFmpeg archive download failed (${String(response.status)}): ${url}`);
    }
    const contentLength = response.headers.get('content-length');
    if (contentLength !== null) {
        const declared = Number(contentLength);
        if (!Number.isFinite(declared) || declared < 0 || declared > MAX_FFMPEG_ARCHIVE_BYTES) {
            await cancelResponseBody(response);
            throw new Error(`Electron FFmpeg archive exceeds ${String(MAX_FFMPEG_ARCHIVE_BYTES)} byte size limit`);
        }
    }
    if (response.body === null) {
        throw new Error(`Electron FFmpeg archive response has no body: ${url}`);
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) {
                break;
            }
            received += value.byteLength;
            if (received > MAX_FFMPEG_ARCHIVE_BYTES) {
                await reader.cancel('Electron FFmpeg archive exceeds size limit');
                throw new Error(`Electron FFmpeg archive exceeds ${String(MAX_FFMPEG_ARCHIVE_BYTES)} byte size limit`);
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    return Buffer.concat(chunks, received);
}

async function verifiedArchiveBytes(
    target: ElectronReleaseTarget,
    version: string,
    cacheDir: string,
    fetcher: typeof fetch,
    timeoutMs: number
): Promise<Buffer> {
    const archivePath = ffmpegArchiveCachePath(cacheDir, target.ffmpegArchive);
    if (existsSync(archivePath)) {
        const stats = statSync(archivePath);
        if (stats.isFile() && stats.size <= MAX_FFMPEG_ARCHIVE_BYTES) {
            const cached = readFileSync(archivePath);
            if (sha256Hex(cached) === target.ffmpegArchiveSha256) {
                return cached;
            }
        }
    }
    const url = `https://github.com/electron/electron/releases/download/v${version}/${target.ffmpegArchive}`;
    const downloaded = await downloadFfmpegArchive(url, fetcher, timeoutMs);
    if (sha256Hex(downloaded) !== target.ffmpegArchiveSha256) {
        throw new Error(`${target.ffmpegArchive} SHA-256 does not match pinned provenance`);
    }
    writeFileAtomic(archivePath, downloaded);
    return downloaded;
}

export async function replaceExtractedElectronFfmpeg(
    context: ElectronFfmpegExtractContext,
    contract: ElectronRuntimeContract = ELECTRON_RUNTIME_CONTRACT,
    options: ReplaceElectronFfmpegOptions = {}
): Promise<void> {
    const target = electronReleaseTarget(context.electronPlatformName, context.arch, contract);
    if (target === undefined) {
        throw new Error(
            `Electron FFmpeg contract has no ${context.electronPlatformName}/${String(context.arch)} target`
        );
    }
    const destination = extractedElectronFfmpegPath(context);
    if (!existsSync(destination) || !statSync(destination).isFile()) {
        throw new Error(`Extracted Electron FFmpeg target is missing or not a regular file: ${destination}`);
    }
    const cacheDir = options.cacheDir ?? resolve(process.cwd(), PATENT_FREE_FFMPEG_CACHE_DIR);
    const fetcher = options.fetcher ?? fetch;
    const timeoutMs = options.timeoutMs ?? FFMPEG_DOWNLOAD_TIMEOUT_MS;
    const archiveBytes = await verifiedArchiveBytes(target, contract.version, cacheDir, fetcher, timeoutMs);
    const member = extractVerifiedFfmpegMember(archiveBytes, target);

    writeFileAtomic(destination, member);
    if (process.platform !== 'win32') {
        chmodSync(destination, 0o755);
    }

    // Only the darwin target refreshes the shared macOS reference so cross-packing another target cannot clobber it.
    if (target.platform === 'darwin') {
        writeFileAtomic(join(cacheDir, basename(STAGED_ELECTRON_FFMPEG_PATH)), member);
    }
}

function packagedElectronFfmpegPath(context: ElectronFfmpegPackContext): string {
    if (context.electronPlatformName === 'darwin' || context.electronPlatformName === 'mas') {
        return join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, MACOS_ELECTRON_FFMPEG_PATH);
    }
    if (context.electronPlatformName === 'win32') {
        return join(context.appOutDir, 'ffmpeg.dll');
    }
    if (context.electronPlatformName === 'linux') {
        return join(context.appOutDir, 'libffmpeg.so');
    }
    throw new Error(`Unsupported Electron platform for packaged FFmpeg check: ${context.electronPlatformName}`);
}

/** Verifies the replaced library's exact member digest after packing and before code signing. */
export async function verifyPackagedElectronFfmpeg(
    context: ElectronFfmpegPackContext,
    contract: ElectronRuntimeContract = ELECTRON_RUNTIME_CONTRACT
): Promise<void> {
    const target = electronReleaseTarget(context.electronPlatformName, context.arch, contract);
    if (target === undefined) {
        throw new Error(
            `Electron FFmpeg contract has no ${context.electronPlatformName}/${String(context.arch)} target`
        );
    }
    const packaged = packagedElectronFfmpegPath(context);
    if (!existsSync(packaged)) {
        throw new Error(`Packaged Electron FFmpeg is missing: ${packaged}`);
    }
    const metadata = await stat(packaged);
    if (!metadata.isFile() || metadata.size === 0) {
        throw new Error(`Packaged Electron FFmpeg is not a nonempty regular file: ${packaged}`);
    }
    const bytes = await readFile(packaged);
    if (sha256Hex(bytes) !== target.ffmpegSha256) {
        throw new Error(
            `Packaged Electron FFmpeg does not match the pinned non-proprietary member digest: ${packaged}`
        );
    }
}

/** Stages the verified darwin/arm64 non-proprietary library into the shared cache and returns its absolute path. */
export async function ensureStagedElectronFfmpeg(
    contract: ElectronRuntimeContract = ELECTRON_RUNTIME_CONTRACT,
    options: ReplaceElectronFfmpegOptions = {},
    root: string = process.cwd()
): Promise<string> {
    const target = contract.targets.find((entry) => entry.platform === 'darwin' && entry.arch === 'arm64');
    if (target === undefined) {
        throw new Error('Electron runtime contract has no darwin/arm64 target for staged FFmpeg');
    }
    const cacheDir = options.cacheDir ?? resolve(root, PATENT_FREE_FFMPEG_CACHE_DIR);
    const stagedPath = join(cacheDir, basename(STAGED_ELECTRON_FFMPEG_PATH));
    if (existsSync(stagedPath) && statSync(stagedPath).isFile()) {
        const cached = readFileSync(stagedPath);
        if (sha256Hex(cached) === target.ffmpegSha256) {
            return stagedPath;
        }
    }
    const fetcher = options.fetcher ?? fetch;
    const timeoutMs = options.timeoutMs ?? FFMPEG_DOWNLOAD_TIMEOUT_MS;
    const archiveBytes = await verifiedArchiveBytes(target, contract.version, cacheDir, fetcher, timeoutMs);
    const member = extractVerifiedFfmpegMember(archiveBytes, target);
    writeFileAtomic(stagedPath, member);
    return stagedPath;
}
