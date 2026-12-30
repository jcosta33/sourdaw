import { type ReleaseInventory } from '../checkReleaseInventory.ts';
import {
    MACOS_ELECTRON_FFMPEG_PATH,
    MACOS_ELECTRON_FRAMEWORK_VERSION_PATH,
    type ElectronRuntimeContract,
} from '../electronRuntimeContract.ts';
import { STAGED_ELECTRON_FFMPEG_PATH } from '../patentFreeElectronFfmpeg.ts';

export const SCHEMA_VERSION = 2;
export const PROOF_FILE = 'release-proof.json';
export const DESKTOP_APP_ROOT = 'Sourdaw.app';
export const DESKTOP_RESOURCE_ROOT = `${DESKTOP_APP_ROOT}/Contents/Resources`;
export const DESKTOP_EXECUTABLE = `${DESKTOP_APP_ROOT}/Contents/MacOS/Sourdaw`;
export const DESKTOP_FRAMEWORK_EXECUTABLE = `${DESKTOP_APP_ROOT}/${MACOS_ELECTRON_FRAMEWORK_VERSION_PATH}/Electron Framework`;
export const DESKTOP_FFMPEG = `${DESKTOP_APP_ROOT}/${MACOS_ELECTRON_FFMPEG_PATH}`;
export const DESKTOP_NATIVE_ADDON = `${DESKTOP_RESOURCE_ROOT}/sourdaw-native.node`;
export const DESKTOP_SCAN_HELPER = `${DESKTOP_RESOURCE_ROOT}/sourdaw-plugin-scan-helper`;
export const DESKTOP_ASAR = `${DESKTOP_RESOURCE_ROOT}/app.asar`;
export const ELECTRON_RUNTIME_FFMPEG: string = STAGED_ELECTRON_FFMPEG_PATH;
export const FUSE_SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX');
export const MACH_HEADER_64_SIZE = 32;
export const CPU_TYPE_ARM64 = 0x0100000c;
export const MH_EXECUTE = 0x2;
export const MH_DYLIB = 0x6;
export const MH_BUNDLE = 0x8;
export const SOURCE_REQUIRED_PATHS = [
    'package.json',
    'LICENSE',
    'NOTICE',
    'release/open-source-inventory.json',
    'public/legal/ELECTRON-SOURCES.json',
    'release/desktop-runtime-material.json',
] as const;
export const DESKTOP_REQUIRED_FILES = [
    'legal/Apache-2.0.txt',
    'legal/DEPENDENCY-LICENSES.txt',
    'legal/SOURDAW-NOTICE.txt',
    'legal/electron-LICENSE.txt',
    'legal/electron-LICENSES.chromium.html',
    'legal/ELECTRON-SOURCES.json',
    'legal/RELINKING.md',
    'legal/THIRD-PARTY-NOTICES.md',
] as const;
export const WEB_REQUIRED_FILES = [
    'legal/Apache-2.0.txt',
    'legal/DEPENDENCY-LICENSES.txt',
    'legal/THIRD-PARTY-NOTICES.md',
] as const;
export const WEBLLM_SURFACE_ID = 'webllm-qwen-artifacts';
export const PUBLIC_LEGAL_PREFIX = 'public/legal/';
export const PACKAGED_LEGAL_PREFIX = 'legal/';

export const ELECTRON_CONFIGURE_COMMAND =
    'TARGET_ARCH=arm64 e init -f --root=. --out=Default release --import release --target-cpu arm64';
export const ELECTRON_BUILD_COMMAND = 'TARGET_ARCH=arm64 e build --target electron:release_build';
export const ELECTRON_BUILD_TARGET = 'electron:release_build';
export const FFMPEG_OUTPUT = 'src/out/Default/Electron Framework.framework/Libraries/libffmpeg.dylib';
export const HASH_CHUNK_BYTES = 1024 * 1024;

export const RELEASE_PROOF_TYPE_LIMITS = {
    jsonBytes: 8 * 1024 * 1024,
    commitObjectBytes: 1024 * 1024,
    machLoadCommandBytes: 16 * 1024 * 1024,
    fuseWireBytes: 64 * 1024,
    asarHeaderBytes: 16 * 1024 * 1024,
    asarRendererEntryBytes: 64 * 1024 * 1024,
    buildInputBytes: 4 * 1024 * 1024,
} as const;

export const RELEASE_PROOF_ARCHIVE_LIMITS = {
    entries: 60_000,
    pathDepth: 64,
    entryBytes: 512 * 1024 * 1024,
    expandedBytes: 4 * 1024 * 1024 * 1024,
    candidateFileBytes: 4 * 1024 * 1024 * 1024,
} as const;

export type JsonRecord = Record<string, unknown>;

export class FileReadLimitError extends Error {
    // An explicit field, not a parameter property: Node runs this script with type
    // stripping only, which erases the type but cannot synthesise the field
    // assignment a parameter property implies (#4503).
    readonly kind: 'file' | 'aggregate';
    constructor(kind: 'file' | 'aggregate') {
        super();
        this.kind = kind;
    }
}

export type ReleaseProofOptions = {
    root: string;
    candidate: string;
    expectedRevision: string;
    runtimeContract?: ElectronRuntimeContract;
    releaseInventory?: ReleaseInventory;
    releaseInventoryReader?: ReleaseInventoryReader;
    fileReader?: ReleaseProofFileReader;
};

export type GitIdentity = {
    tree: string;
    commitObject: Buffer;
};

export type ReleaseBuildPhase = 'web' | 'desktop';
export type ReleaseBuildRunner = (phase: ReleaseBuildPhase, root: string) => void;
export type ReleaseGateRunner = (root: string, releaseInventory?: ReleaseInventory) => void;
export type ReleaseInventoryReader = (root: string) => ReleaseInventory;
export type ReleaseProofValidator = (options: ReleaseProofOptions) => string[] | Promise<string[]>;
export type ReleaseProofFileReader = {
    open?: (path: string, flags: number) => number;
    noFollowFlag?: () => unknown;
    read?: (descriptor: number, buffer: Buffer, offset: number, length: number, position: number) => number;
    snapshotByteLimit?: number;
};

export type VerifiedCandidateFile = {
    candidatePath: string;
    digest: string;
    snapshotPath: string;
};

export type CandidateSnapshotBudget = {
    limit: number;
    remaining: number;
};

export type ReleaseProofPublisher = {
    publish: (
        source: string,
        destination: string,
        identity: ReleaseProofPublicationIdentity,
        files: readonly ReleaseProofPublicationFile[],
        entries?: readonly ReleaseProofOwnedEntry[]
    ) => ReleaseProofPublishedTree | undefined;
    invalidate: () => void;
    dispose: () => void;
};

export type ReleaseProofPublisherPreparer = () => ReleaseProofPublisher;

export type ReleaseProofPublicationIdentity = {
    dev: string;
    ino: string;
};

export type ReleaseProofPublicationFile = {
    ctimeNs: string;
    dev: string;
    digest: string;
    ino: string;
    mtimeNs: string;
    path: string;
    size: number;
};

export type ReleaseProofPublicationRequest = {
    source: string;
    destination: string;
    identity: ReleaseProofPublicationIdentity;
    files: readonly ReleaseProofPublicationFile[];
    entries: readonly ReleaseProofOwnedEntry[];
    parentIdentity: ReleaseProofPublicationIdentity;
};

export type ReleaseProofOwnedEntry = {
    dev: string;
    ino: string;
    kind: 'directory' | 'entry';
    path: string;
};

export type ReleaseProofPublishedTree = {
    entries: readonly ReleaseProofOwnedEntry[];
    identity: ReleaseProofPublicationIdentity;
};

export type ReleaseProofPublicationReceipt = ReleaseProofPublishedTree & { path: string };

export type ReleaseProofPublisherResult = { status: number | null; error?: Error; stderr: string; stdout?: string };

export type ReleaseProofPublisherRunner = (
    request: ReleaseProofPublicationRequest,
    runTrustedPublisher: () => ReleaseProofPublisherResult
) => ReleaseProofPublisherResult;

export type DirectoryIdentity = {
    dev: bigint;
    ino: bigint;
};
