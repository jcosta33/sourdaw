import { closeSync, existsSync, lstatSync, mkdtempSync, openSync, readSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { extractFile, listPackage, statFile } from '@electron/asar';
import { FuseV1Options, type FuseState } from '@electron/fuses';

import { type ElectronRuntimeContract } from '../electronRuntimeContract.ts';
import { findFuseMismatches, REQUIRED_FUSES } from '../flipElectronFuses.ts';
import { desktopFfmpegDigests } from '../macosFfmpegProvenance.ts';

import { archiveLimitError, readZipBuffer, validateArchivePaths } from './archive-model.ts';
import { fileMap, listFiles } from './candidate-inspection.ts';
import { readBoundedFile } from './candidate-snapshots.ts';
import {
    CPU_TYPE_ARM64,
    DESKTOP_APP_ROOT,
    DESKTOP_ASAR,
    DESKTOP_EXECUTABLE,
    DESKTOP_FFMPEG,
    DESKTOP_FRAMEWORK_EXECUTABLE,
    DESKTOP_NATIVE_ADDON,
    DESKTOP_SCAN_HELPER,
    ELECTRON_RUNTIME_FFMPEG,
    FUSE_SENTINEL,
    HASH_CHUNK_BYTES,
    MACH_HEADER_64_SIZE,
    MH_BUNDLE,
    MH_DYLIB,
    MH_EXECUTE,
    RELEASE_PROOF_ARCHIVE_LIMITS,
    RELEASE_PROOF_TYPE_LIMITS,
} from './contracts.ts';
import { directoryIdentity } from './directory-identity.ts';
import { sha256Bytes, sha256File } from './primitives.ts';
import { assertOwnedPathCleanup, removeOwnedPath } from './publication-safety.ts';
import { zipEntries } from './zip-directory.ts';
import { materializeZipLinks, streamZipArchive, validateZipLinks } from './zip-stream.ts';

function hasNoErrors(errors: readonly string[]): boolean {
    return errors.length === 0;
}

function validateExtractedPackage(root: string, errors: string[]): void {
    listFiles(root, 'desktop extracted package', errors, true);
}

function machOHeaderError(bytes: Buffer, expectedFileType: number): string | undefined {
    if (bytes.length < MACH_HEADER_64_SIZE || bytes.readUInt32LE(0) !== 0xfeedfacf) {
        return 'header is not a thin 64-bit little-endian Mach-O';
    }
    if (bytes.readUInt32LE(4) !== CPU_TYPE_ARM64) {
        return 'CPU type is not arm64';
    }
    if (bytes.readUInt32LE(12) !== expectedFileType) {
        return `file type is not ${String(expectedFileType)}`;
    }
    return undefined;
}

function machOLoadCommandError(bytes: Buffer): string | undefined {
    const commandCount = bytes.readUInt32LE(16);
    const commandBytes = bytes.readUInt32LE(20);
    const commandEnd = MACH_HEADER_64_SIZE + commandBytes;
    if (commandCount === 0 || commandBytes === 0 || commandEnd > bytes.length) {
        return 'load-command table is empty or truncated';
    }
    let offset = MACH_HEADER_64_SIZE;
    for (let index = 0; index < commandCount; index += 1) {
        if (offset + 8 > commandEnd) {
            return 'load-command header is truncated';
        }
        const command = bytes.readUInt32LE(offset);
        const commandSize = bytes.readUInt32LE(offset + 4);
        if (command === 0 || commandSize < 8 || commandSize % 8 !== 0 || offset + commandSize > commandEnd) {
            return 'load-command table is malformed';
        }
        offset += commandSize;
    }
    return offset === commandEnd ? undefined : 'load-command byte count does not match the header';
}

function machOError(path: string, expectedFileType: number): string | undefined {
    if (!existsSync(path) || !lstatSync(path).isFile()) {
        return 'file is missing';
    }
    const descriptor = openSync(path, 'r');
    let bytes: Buffer;
    try {
        const header = readZipBuffer(descriptor, MACH_HEADER_64_SIZE, 0);
        if (header === undefined || header.readUInt32LE(0) !== 0xfeedfacf) {
            return 'header is not a thin 64-bit little-endian Mach-O';
        }
        const commandBytes = header.readUInt32LE(20);
        if (commandBytes > RELEASE_PROOF_TYPE_LIMITS.machLoadCommandBytes) {
            return 'load-command table exceeds the read limit';
        }
        bytes = readZipBuffer(descriptor, MACH_HEADER_64_SIZE + commandBytes, 0) ?? Buffer.alloc(0);
    } finally {
        closeSync(descriptor);
    }
    const headerError = machOHeaderError(bytes, expectedFileType);
    return headerError ?? machOLoadCommandError(bytes);
}

function validateMachO(path: string, expectedFileType: number, label: string, errors: string[]): void {
    const error = machOError(path, expectedFileType);
    if (error !== undefined) {
        errors.push(`${label} is not a valid thin arm64 Mach-O ${String(expectedFileType)}: ${error}`);
    }
}

function validatePackagedFuses(path: string, errors: string[]): void {
    if (!existsSync(path) || !lstatSync(path).isFile()) {
        errors.push('desktop Electron framework fuse wire is missing');
        return;
    }
    const descriptor = openSync(path, 'r');
    const sentinels: number[] = [];
    try {
        const size = statSync(path).size;
        let position = 0;
        let carry = Buffer.alloc(0);
        while (position < size && sentinels.length < 2) {
            const chunk = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, size - position));
            const bytesRead = readSync(descriptor, chunk, 0, chunk.length, position);
            if (bytesRead === 0) {
                break;
            }
            const data = Buffer.concat([carry, chunk.subarray(0, bytesRead)]);
            let offset = data.indexOf(FUSE_SENTINEL);
            while (offset !== -1) {
                sentinels.push(position - carry.length + offset);
                offset = data.indexOf(FUSE_SENTINEL, offset + 1);
            }
            carry = data.subarray(Math.max(0, data.length - FUSE_SENTINEL.length + 1));
            position += bytesRead;
        }
        const [sentinel] = sentinels;
        if (sentinel === undefined || sentinels.length !== 1) {
            errors.push('desktop Electron framework must contain exactly one fuse wire');
            return;
        }
        const header = sentinel + FUSE_SENTINEL.length;
        const prefix = readZipBuffer(descriptor, 2, header);
        if (prefix === undefined || prefix[0] !== 1) {
            errors.push('desktop Electron framework fuse wire version is invalid');
            return;
        }
        const length = prefix[1] ?? 0;
        if (length === 0 || length > RELEASE_PROOF_TYPE_LIMITS.fuseWireBytes) {
            errors.push('desktop Electron framework fuse wire is truncated');
            return;
        }
        const states = readZipBuffer(descriptor, length, header + 2);
        if (states === undefined) {
            errors.push('desktop Electron framework fuse wire is truncated');
            return;
        }
        const wire: Partial<Record<FuseV1Options, FuseState>> = {};
        for (let index = 0; index < states.length; index += 1) {
            wire[index as FuseV1Options] = states[index];
        }
        const mismatches = findFuseMismatches(wire);
        if (mismatches.length > 0) {
            errors.push(`desktop Electron REQUIRED_FUSES mismatch: ${mismatches.join('; ')}`);
        }
    } finally {
        closeSync(descriptor);
    }
}

function validateAsarHeader(path: string): void {
    if (!existsSync(path) || !lstatSync(path).isFile()) {
        throw new Error('ASAR file is missing');
    }
    const descriptor = openSync(path, 'r');
    try {
        const prefix = readZipBuffer(descriptor, 8, 0);
        if (prefix === undefined) {
            throw new Error('ASAR metadata header is truncated');
        }
        const headerBytes = prefix.readUInt32LE(4);
        if (
            headerBytes === 0 ||
            headerBytes > RELEASE_PROOF_TYPE_LIMITS.asarHeaderBytes ||
            headerBytes + 8 > statSync(path).size
        ) {
            throw new Error('ASAR metadata header exceeds the read limit');
        }
    } finally {
        closeSync(descriptor);
    }
}

function asarRendererFiles(path: string, errors: string[]): Record<string, string> {
    const files: Record<string, string> = {};
    try {
        validateAsarHeader(path);
        const archivePaths = listPackage(path, { isPack: false });
        if (archivePaths.length > RELEASE_PROOF_ARCHIVE_LIMITS.entries) {
            throw archiveLimitError('ASAR metadata exceeds the entry count limit');
        }
        let aggregateBytes = 0;
        for (const archivePath of archivePaths) {
            const normalized = archivePath.replace(/^\//u, '');
            if (normalized.split('/').filter(Boolean).length > RELEASE_PROOF_ARCHIVE_LIMITS.pathDepth) {
                throw archiveLimitError('ASAR metadata contains a path exceeding the depth limit');
            }
            if (!normalized.startsWith('dist/')) {
                continue;
            }
            const metadata = statFile(path, normalized, false);
            if ('files' in metadata) {
                continue;
            }
            if ('link' in metadata || metadata.unpacked) {
                errors.push(`desktop app.asar renderer contains unsupported entry ${normalized}`);
                continue;
            }
            if (metadata.size > RELEASE_PROOF_TYPE_LIMITS.asarRendererEntryBytes) {
                throw archiveLimitError('an ASAR renderer entry exceeds the read limit');
            }
            aggregateBytes += metadata.size;
            if (aggregateBytes > RELEASE_PROOF_ARCHIVE_LIMITS.expandedBytes) {
                throw archiveLimitError('ASAR renderer bytes exceed the aggregate limit');
            }
            files[normalized.slice('dist/'.length)] = sha256Bytes(extractFile(path, normalized, false));
        }
    } catch (error) {
        errors.push(
            `desktop app.asar could not be inspected: ${error instanceof Error ? error.message : String(error)}`
        );
    }
    return Object.fromEntries(Object.entries(files).sort(([left], [right]) => left.localeCompare(right)));
}

export type DesktopSnapshot = {
    files: Record<string, string>;
    archiveSha256: string;
    rendererFiles: Record<string, string>;
    ffmpegSha256: string;
    runtimeFfmpegSha256: string;
};

export function requiredFuseClaims(): Record<string, boolean> {
    return Object.fromEntries(Array.from(REQUIRED_FUSES).map(([fuse, enabled]) => [FuseV1Options[fuse], enabled]));
}

export function desktopSnapshot(archive: string, root: string, contract: ElectronRuntimeContract): DesktopSnapshot {
    const errors: string[] = [];
    const entries = zipEntries(archive, errors);
    validateArchivePaths(entries, 'desktop archive', errors, true);
    if (entries.some((entry) => entry.path !== DESKTOP_APP_ROOT && !entry.path.startsWith(`${DESKTOP_APP_ROOT}/`))) {
        errors.push('desktop archive must contain exactly one top-level Sourdaw.app');
    }
    const temporary = mkdtempSync(join(tmpdir(), 'sourdaw-desktop-proof-'));
    const temporaryIdentity = directoryIdentity(temporary);
    try {
        if (hasNoErrors(errors)) {
            try {
                const extracted = streamZipArchive(archive, entries, {
                    destination: temporary,
                    rejectGitMetadata: true,
                });
                validateZipLinks(extracted.entries, extracted.linkTargets, 'desktop archive', true, errors);
                if (errors.length === 0) {
                    materializeZipLinks(temporary, extracted.linkTargets);
                    validateExtractedPackage(temporary, errors);
                }
            } catch (error) {
                errors.push(
                    error instanceof Error
                        ? `desktop archive extraction failed: ${error.message}`
                        : 'desktop archive extraction failed'
                );
            }
        }
        const appRoot = join(temporary, DESKTOP_APP_ROOT);
        const infoPlist = join(appRoot, 'Contents/Info.plist');
        const resources = join(appRoot, 'Contents/Resources');
        if (
            !existsSync(infoPlist) ||
            !lstatSync(infoPlist).isFile() ||
            !existsSync(resources) ||
            !lstatSync(resources).isDirectory()
        ) {
            errors.push('desktop archive has an invalid macOS application layout');
        }
        const executable = join(temporary, DESKTOP_EXECUTABLE);
        const framework = join(temporary, DESKTOP_FRAMEWORK_EXECUTABLE);
        const nativeAddon = join(temporary, DESKTOP_NATIVE_ADDON);
        const scanHelper = join(temporary, DESKTOP_SCAN_HELPER);
        const ffmpeg = join(temporary, DESKTOP_FFMPEG);
        validateMachO(executable, MH_EXECUTE, 'desktop application executable', errors);
        validateMachO(framework, MH_DYLIB, 'desktop Electron framework', errors);
        validateMachO(nativeAddon, MH_BUNDLE, 'desktop native addon', errors);
        validateMachO(scanHelper, MH_EXECUTE, 'desktop plugin scan helper', errors);
        validateMachO(ffmpeg, MH_DYLIB, 'desktop packaged libffmpeg.dylib', errors);
        validatePackagedFuses(framework, errors);
        const rendererFiles = asarRendererFiles(join(temporary, DESKTOP_ASAR), errors);
        if (
            !Object.hasOwn(rendererFiles, 'index.html') ||
            !Object.keys(rendererFiles).some((path) => path.startsWith('assets/'))
        ) {
            errors.push('desktop app.asar renderer is missing the application entry or assets');
        }
        if (errors.length > 0) {
            throw new Error(errors.join('\n'));
        }
        const ffmpegDigests = desktopFfmpegDigests(
            root,
            temporary,
            ffmpeg,
            contract,
            ELECTRON_RUNTIME_FFMPEG,
            readBoundedFile
        );
        return {
            files: fileMap(resources),
            archiveSha256: sha256File(archive),
            rendererFiles,
            ...ffmpegDigests,
        };
    } finally {
        assertOwnedPathCleanup(removeOwnedPath(temporary, temporaryIdentity), 'desktop proof extraction directory');
    }
}
