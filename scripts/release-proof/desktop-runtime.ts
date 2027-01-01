import { closeSync, existsSync, lstatSync, mkdtempSync, openSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { extractFile, listPackage, statFile } from '@electron/asar';
import { FuseV1Options } from '@electron/fuses';

import { type ElectronRuntimeContract } from '../electronRuntimeContract.ts';
import { REQUIRED_FUSES } from '../flipElectronFuses.ts';
import { desktopFfmpegDigests } from '../macosFfmpegProvenance.ts';
import {
    readDesktopAppTree,
    readDesktopDmgTree,
    type DesktopTreeEntry,
    type ReleaseProofDmgMount,
} from '../releaseProofDesktopPair.ts';
import { validateMachO, validatePackagedFuses } from '../releaseProofMacPayload.ts';

import { archiveLimitError, readZipBuffer, validateArchivePaths } from './archive-model.ts';
import { fileMap, listFiles } from './candidate-inspection.ts';
import {
    candidateSnapshotBudget,
    digestCandidateDescriptor,
    readBoundedFile,
    releaseProofFileReader,
    withContainedRegularFile,
} from './candidate-snapshots.ts';
import {
    DESKTOP_APP_ROOT,
    DESKTOP_ASAR,
    DESKTOP_EXECUTABLE,
    DESKTOP_FFMPEG,
    DESKTOP_FRAMEWORK_EXECUTABLE,
    DESKTOP_NATIVE_ADDON,
    DESKTOP_SCAN_HELPER,
    ELECTRON_RUNTIME_FFMPEG,
    HASH_CHUNK_BYTES,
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

const macPayloadInput = {
    readBuffer: readZipBuffer,
    machLoadCommandBytes: RELEASE_PROOF_TYPE_LIMITS.machLoadCommandBytes,
    fuseWireBytes: RELEASE_PROOF_TYPE_LIMITS.fuseWireBytes,
    hashChunkBytes: HASH_CHUNK_BYTES,
};

function hasNoErrors(errors: readonly string[]): boolean {
    return errors.length === 0;
}

function validateExtractedPackage(root: string, errors: string[]): void {
    listFiles(root, 'desktop extracted package', errors, true);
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

export function desktopAppTree(root: string): DesktopTreeEntry[] {
    const budget = candidateSnapshotBudget(releaseProofFileReader);
    return readDesktopAppTree(
        root,
        (path) =>
            withContainedRegularFile(root, path, RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes, (descriptor) =>
                digestCandidateDescriptor(
                    descriptor,
                    RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes,
                    budget,
                    releaseProofFileReader
                )
            ),
        RELEASE_PROOF_ARCHIVE_LIMITS
    );
}

export function desktopDmgTree(archive: string, mount: ReleaseProofDmgMount): DesktopTreeEntry[] {
    return readDesktopDmgTree(
        archive,
        mount,
        desktopAppTree,
        sha256File,
        RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes
    );
}

export type DesktopSnapshot = {
    appTree: DesktopTreeEntry[];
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
        validateMachO(executable, MH_EXECUTE, 'desktop application executable', errors, macPayloadInput);
        validateMachO(framework, MH_DYLIB, 'desktop Electron framework', errors, macPayloadInput);
        validateMachO(nativeAddon, MH_BUNDLE, 'desktop native addon', errors, macPayloadInput);
        validateMachO(scanHelper, MH_EXECUTE, 'desktop plugin scan helper', errors, macPayloadInput);
        validateMachO(ffmpeg, MH_DYLIB, 'desktop packaged libffmpeg.dylib', errors, macPayloadInput);
        validatePackagedFuses(framework, errors, macPayloadInput);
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
            appTree: desktopAppTree(appRoot),
            files: fileMap(resources),
            archiveSha256: sha256File(archive),
            rendererFiles,
            ...ffmpegDigests,
        };
    } finally {
        assertOwnedPathCleanup(removeOwnedPath(temporary, temporaryIdentity), 'desktop proof extraction directory');
    }
}
