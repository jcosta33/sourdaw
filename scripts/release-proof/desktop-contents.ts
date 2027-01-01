import { resolve } from 'node:path';

import { type ReleaseInventory } from '../checkReleaseInventory.ts';
import { type ElectronRuntimeContract } from '../electronRuntimeContract.ts';

import { stringMap, validateWebLlmLegalFiles } from './candidate-inspection.ts';
import { sha256ContainedRegularFile } from './candidate-snapshots.ts';
import {
    DESKTOP_ASAR,
    DESKTOP_EXECUTABLE,
    DESKTOP_FFMPEG,
    DESKTOP_FRAMEWORK_EXECUTABLE,
    DESKTOP_NATIVE_ADDON,
    DESKTOP_REQUIRED_FILES,
    DESKTOP_RESOURCE_ROOT,
    DESKTOP_SCAN_HELPER,
    ELECTRON_RUNTIME_FFMPEG,
    SCHEMA_VERSION,
    type JsonRecord,
} from './contracts.ts';
import { desktopSnapshot, requiredFuseClaims, type DesktopSnapshot } from './desktop-runtime.ts';
import { isRecord, sameValue } from './primitives.ts';

function validateDesktopManifestBinding(
    manifest: JsonRecord,
    artifactSha256: unknown,
    snapshot: DesktopSnapshot,
    errors: string[]
): void {
    if (
        manifest.schemaVersion !== SCHEMA_VERSION ||
        manifest.artifact !== 'desktop-contents' ||
        manifest.resourceRoot !== DESKTOP_RESOURCE_ROOT ||
        manifest.executablePath !== DESKTOP_EXECUTABLE ||
        manifest.frameworkExecutablePath !== DESKTOP_FRAMEWORK_EXECUTABLE ||
        manifest.nativeAddonPath !== DESKTOP_NATIVE_ADDON ||
        manifest.scanHelperPath !== DESKTOP_SCAN_HELPER ||
        manifest.asarPath !== DESKTOP_ASAR ||
        manifest.packagedFfmpegPath !== DESKTOP_FFMPEG ||
        manifest.packagedFfmpegSha256 !== snapshot.ffmpegSha256 ||
        manifest.archiveSha256 !== artifactSha256 ||
        snapshot.archiveSha256 !== artifactSha256
    ) {
        errors.push('desktop contents manifest is not bound to the exact macOS arm64 archive');
    }
}

function validateDesktopResourceCensus(
    files: Record<string, string>,
    snapshot: DesktopSnapshot,
    errors: string[]
): void {
    if (!sameValue(files, snapshot.files)) {
        errors.push('desktop archive resource census or digest does not match');
    }
    for (const required of DESKTOP_REQUIRED_FILES) {
        if (!Object.hasOwn(files, required)) {
            errors.push(`desktop archive resources are missing ${required}`);
        }
    }
    for (const required of ['app.asar', 'sourdaw-native.node', 'sourdaw-plugin-scan-helper']) {
        if (!Object.hasOwn(files, required)) {
            errors.push(`desktop archive resources are missing ${required}`);
        }
    }
}

function validateDesktopBuildReceipt(
    manifest: JsonRecord,
    snapshot: DesktopSnapshot,
    runtimeContract: ElectronRuntimeContract,
    errors: string[]
): void {
    const receipt = isRecord(manifest.buildReceipt) ? manifest.buildReceipt : undefined;
    const electron = receipt !== undefined && isRecord(receipt.electronRuntime) ? receipt.electronRuntime : undefined;
    const rendererFiles = stringMap(receipt?.rendererFiles, 'desktop build receipt.rendererFiles', errors);
    if (
        receipt?.command !== 'pnpm desktop:build' ||
        receipt.sourceRevision !== manifest.sourceRevision ||
        receipt.rendererOutput !== 'dist' ||
        !sameValue(receipt.fuses, requiredFuseClaims()) ||
        electron?.revision !== runtimeContract.revision ||
        electron.ffmpegPath !== ELECTRON_RUNTIME_FFMPEG ||
        electron.ffmpegSha256 !== snapshot.runtimeFfmpegSha256 ||
        !sameValue(rendererFiles, snapshot.rendererFiles)
    ) {
        errors.push('desktop build receipt does not match the packaged renderer and Electron runtime');
    }
}

function validateDesktopLegalFiles(
    root: string,
    releaseInventory: ReleaseInventory,
    snapshot: DesktopSnapshot,
    errors: string[]
): void {
    const sourceFiles = [
        ['legal/Apache-2.0.txt', 'public/legal/Apache-2.0.txt'],
        ['legal/DEPENDENCY-LICENSES.txt', 'public/legal/DEPENDENCY-LICENSES.txt'],
        ['legal/SOURDAW-NOTICE.txt', 'public/legal/SOURDAW-NOTICE.txt'],
        ['legal/RELINKING.md', 'public/legal/RELINKING.md'],
        ['legal/THIRD-PARTY-NOTICES.md', 'public/legal/THIRD-PARTY-NOTICES.md'],
    ] as const;
    for (const [packaged, source] of sourceFiles) {
        const sourcePath = resolve(root, ...source.split('/'));
        if (snapshot.files[packaged] !== sha256ContainedRegularFile(root, sourcePath)) {
            errors.push(`desktop legal file ${packaged} is missing or drifted`);
        }
    }
    validateWebLlmLegalFiles(root, releaseInventory, snapshot.files, 'desktop', errors);
}

function validateDesktopRuntimeFiles(
    root: string,
    runtimeContract: ElectronRuntimeContract,
    snapshot: DesktopSnapshot,
    errors: string[]
): void {
    const target = runtimeContract.targets.find((item) => item.platform === 'darwin' && item.arch === 'arm64');
    if (target === undefined) {
        errors.push('Electron runtime contract has no darwin arm64 target');
    } else {
        if (snapshot.files['legal/electron-LICENSE.txt'] !== runtimeContract.licenseSha256) {
            errors.push('desktop Electron license bytes are missing or drifted');
        }
        if (snapshot.files['legal/electron-LICENSES.chromium.html'] !== target.noticesSha256) {
            errors.push('desktop Electron bundled notices are missing or drifted');
        }
    }
    const runtimeManifest = resolve(root, 'public/legal/ELECTRON-SOURCES.json');
    if (snapshot.files['legal/ELECTRON-SOURCES.json'] !== sha256ContainedRegularFile(root, runtimeManifest)) {
        errors.push('desktop packaged runtime manifest does not match the pinned runtime contract');
    }
}

export function validateDesktopArchiveContents(
    root: string,
    artifact: string,
    artifactSha256: unknown,
    manifest: JsonRecord,
    runtimeContract: ElectronRuntimeContract,
    errors: string[],
    releaseInventory: ReleaseInventory
): void {
    let snapshot: DesktopSnapshot | undefined;
    try {
        snapshot = desktopSnapshot(artifact, root, runtimeContract);
    } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
        return;
    }
    validateDesktopManifestBinding(manifest, artifactSha256, snapshot, errors);
    const files = stringMap(manifest.files, 'desktop contents manifest.files', errors);
    validateDesktopResourceCensus(files, snapshot, errors);
    validateDesktopBuildReceipt(manifest, snapshot, runtimeContract, errors);
    validateDesktopLegalFiles(root, releaseInventory, snapshot, errors);
    validateDesktopRuntimeFiles(root, runtimeContract, snapshot, errors);
}
