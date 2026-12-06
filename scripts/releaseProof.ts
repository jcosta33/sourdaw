#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    chmodSync,
    closeSync,
    constants,
    cpSync,
    existsSync,
    fstatSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readSync,
    readdirSync,
    realpathSync,
    renameSync,
    rmdirSync,
    statSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
    writeSync,
    type BigIntStats,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { extractFile, listPackage, statFile } from '@electron/asar';
import { FuseV1Options, type FuseState } from '@electron/fuses';
import { Unzip, UnzipInflate } from 'fflate';

import { checkReleaseInventory, readReleaseInventory, type ReleaseInventory } from './checkReleaseInventory.ts';
import {
    ELECTRON_RUNTIME_CONTRACT,
    MACOS_ELECTRON_FFMPEG_PATH,
    MACOS_ELECTRON_FRAMEWORK_VERSION_PATH,
    type ElectronRuntimeContract,
} from './electronRuntimeContract.ts';
import { findFuseMismatches, REQUIRED_FUSES } from './flipElectronFuses.ts';
import { readGzipTar } from './releaseProofTar.ts';
import { parseJsonWithUniqueKeys } from './strictJson.ts';

const SCHEMA_VERSION = 2;
const PROOF_FILE = 'release-proof.json';
const SOURCE_PROOF_FILE = 'corresponding-source-proof.json';
const SOURCE_PROOF_BUILD_INPUTS_DIR = 'build-inputs/electron';
const RUNTIME_SOURCE_PIN = 'public/legal/ELECTRON-SOURCES.json';
const DESKTOP_APP_ROOT = 'Sourdaw.app';
const DESKTOP_RESOURCE_ROOT = `${DESKTOP_APP_ROOT}/Contents/Resources`;
const DESKTOP_EXECUTABLE = `${DESKTOP_APP_ROOT}/Contents/MacOS/Sourdaw`;
const DESKTOP_FRAMEWORK_EXECUTABLE = `${DESKTOP_APP_ROOT}/${MACOS_ELECTRON_FRAMEWORK_VERSION_PATH}/Electron Framework`;
const DESKTOP_FFMPEG = `${DESKTOP_APP_ROOT}/${MACOS_ELECTRON_FFMPEG_PATH}`;
const DESKTOP_NATIVE_ADDON = `${DESKTOP_RESOURCE_ROOT}/sourdaw-native.node`;
const DESKTOP_SCAN_HELPER = `${DESKTOP_RESOURCE_ROOT}/sourdaw-plugin-scan-helper`;
const DESKTOP_ASAR = `${DESKTOP_RESOURCE_ROOT}/app.asar`;
const ELECTRON_RUNTIME_FFMPEG = `node_modules/electron/dist/Electron.app/${MACOS_ELECTRON_FFMPEG_PATH}`;
const FUSE_SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX');
const MACH_HEADER_64_SIZE = 32;
const CPU_TYPE_ARM64 = 0x0100000c;
const MH_EXECUTE = 0x2;
const MH_DYLIB = 0x6;
const MH_BUNDLE = 0x8;
const SOURCE_REQUIRED_PATHS = [
    'package.json',
    'LICENSE',
    'NOTICE',
    'release/open-source-inventory.json',
    'public/legal/ELECTRON-SOURCES.json',
    'release/desktop-runtime-material.json',
] as const;
const DESKTOP_REQUIRED_FILES = [
    'legal/Apache-2.0.txt',
    'legal/DEPENDENCY-LICENSES.txt',
    'legal/SOURDAW-NOTICE.txt',
    'legal/electron-LICENSE.txt',
    'legal/electron-LICENSES.chromium.html',
    'legal/ELECTRON-SOURCES.json',
    'legal/RELINKING.md',
    'legal/THIRD-PARTY-NOTICES.md',
] as const;
const WEB_REQUIRED_FILES = [
    'legal/Apache-2.0.txt',
    'legal/DEPENDENCY-LICENSES.txt',
    'legal/THIRD-PARTY-NOTICES.md',
] as const;
const WEBLLM_SURFACE_ID = 'webllm-qwen-artifacts';
const PUBLIC_LEGAL_PREFIX = 'public/legal/';
const PACKAGED_LEGAL_PREFIX = 'legal/';

export const ELECTRON_FFMPEG_BUILD_INPUTS = [
    '.github/actions/build-electron/action.yml',
    'DEPS',
    'build/args/all.gn',
    'build/args/release.gn',
    'patches/config.json',
    'patches/ffmpeg/.patches',
    'patches/ffmpeg/link_with_loader_path.patch',
] as const;

const FFMPEG_PATCH_DIR = 'patches/ffmpeg';
const FFMPEG_PATCH_ORDER = `${FFMPEG_PATCH_DIR}/.patches`;
const FFMPEG_PATCH_CONFIG = 'patches/config.json';
const FFMPEG_CHECKOUT_PATH = 'src/third_party/ffmpeg';
const ELECTRON_X64_FFMPEG_BUILD_INPUTS = [
    ...ELECTRON_FFMPEG_BUILD_INPUTS.filter((path) => !path.endsWith('.patch')),
    '.github/workflows/pipeline-segment-electron-build.yml',
    'BUILD.gn',
    'build/pgo_profiles/linux-x64.pgo.txt',
    'build/pgo_profiles/v8-builtins.pgo.txt',
    'build/pgo_profiles/win-x64.pgo.txt',
    'patches/chromium/build_resolve_pgo_profiles_from_electron_state_files.patch',
    'script/apply_all_patches.py',
    'script/lib/git.py',
    'script/lib/patches.py',
    'script/pgo/download-profiles.py',
    'script/sysroots.json',
    'script/zip_manifests/dist_zip.linux.x64.manifest',
    'script/zip_manifests/dist_zip.win.x64.manifest',
] as const;

const ELECTRON_X64_BUILD = {
    configure: 'e init -f --root=. --out=Default release --import release --target-cpu x64',
    build: 'e build --target electron:release_build',
    distribution: 'src/out/Default/dist.zip',
};

const FFMPEG_X64_RECIPES = {
    'win32-x64': {
        host: 'Windows x64',
        shell: 'PowerShell',
        prerequisites: 'Electron Build Tools, Visual Studio and the Windows SDK',
        beforeSync: ['$env:DEPOT_TOOLS_WIN_TOOLCHAIN = "0"'],
        profiles: 'python3 src/electron/script/pgo/download-profiles.py --targets win-x64,v8-builtins',
        ...ELECTRON_X64_BUILD,
        distributionManifest: 'script/zip_manifests/dist_zip.win.x64.manifest',
        library: 'ffmpeg.dll',
    },
    'linux-x64': {
        host: 'Linux x64',
        shell: 'sh',
        prerequisites: 'Electron Build Tools and Linux host build dependencies',
        beforeSync: [],
        sysroot: 'Pinned by script/sysroots.json and installed by the gclient sync hooks',
        profiles: 'python3 src/electron/script/pgo/download-profiles.py --targets linux-x64,v8-builtins',
        ...ELECTRON_X64_BUILD,
        distributionManifest: 'script/zip_manifests/dist_zip.linux.x64.manifest',
        library: 'libffmpeg.so',
        packaging: 'The official Electron distribution target strips libffmpeg.so',
    },
};

const ELECTRON_CONFIGURE_COMMAND =
    'TARGET_ARCH=arm64 e init -f --root=. --out=Default release --import release --target-cpu arm64';
const ELECTRON_BUILD_COMMAND = 'TARGET_ARCH=arm64 e build --target electron:release_build';
const ELECTRON_BUILD_TARGET = 'electron:release_build';
const FFMPEG_OUTPUT = 'src/out/Default/Electron Framework.framework/Libraries/libffmpeg.dylib';
const HASH_CHUNK_BYTES = 1024 * 1024;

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

type JsonRecord = Record<string, unknown>;

class FileReadLimitError extends Error {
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

type GitIdentity = {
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

type VerifiedCandidateFile = {
    candidatePath: string;
    digest: string;
    snapshotPath: string;
};

type CandidateSnapshotBudget = {
    limit: number;
    remaining: number;
};

type CandidateCensusMaps = {
    buildInputs?: Record<string, string>;
    webFiles?: Record<string, string>;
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

type ReleaseProofPublicationReceipt = ReleaseProofPublishedTree & { path: string };

type ReleaseProofPublisherResult = { status: number | null; error?: Error; stderr: string; stdout?: string };

export type ReleaseProofPublisherRunner = (
    request: ReleaseProofPublicationRequest,
    runTrustedPublisher: () => ReleaseProofPublisherResult
) => ReleaseProofPublisherResult;

const releaseProofFileReader: ReleaseProofFileReader = {
    open: (path, flags) => openSync(path, flags),
    noFollowFlag: () => Reflect.get(constants, 'O_NOFOLLOW'),
    read: (descriptor, buffer, offset, length, position) => readSync(descriptor, buffer, offset, length, position),
};

const ATOMIC_RENAME_HELPER = String.raw`
import ctypes
import errno
import hashlib
import json
import os
import stat
import sys

source = os.fsencode(sys.argv[1])
destination = os.fsencode(sys.argv[2])
expected_dev = int(sys.argv[3])
expected_ino = int(sys.argv[4])
expected_parent_dev = int(sys.argv[5])
expected_parent_ino = int(sys.argv[6])
payload = json.load(sys.stdin)
expected_files = {entry["path"]: entry for entry in payload["files"]}
expected_entries = {entry["path"]: entry for entry in payload["entries"]}
directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
source_file_flags = os.O_RDONLY | os.O_NOFOLLOW
destination_file_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
destination_parent = os.path.dirname(destination) or b"."
destination_name = os.path.basename(destination)

if not destination_name or b"/" in destination_name:
    raise SystemExit(18)

expected_directories = set()
for path in expected_files:
    parts = path.split("/")
    if not parts or any(part in ("", ".", "..") for part in parts):
        raise SystemExit(18)
    for index in range(1, len(parts)):
        expected_directories.add("/".join(parts[:index]))
for path, entry in expected_entries.items():
    parts = path.split("/")
    if not parts or any(part in ("", ".", "..") for part in parts):
        raise SystemExit(18)
    if entry["kind"] == "directory":
        expected_directories.add(path)

def same_identity(metadata, expected):
    return str(metadata.st_dev) == expected["dev"] and str(metadata.st_ino) == expected["ino"]

def same_file(metadata, expected):
    return (
        stat.S_ISREG(metadata.st_mode)
        and metadata.st_nlink == 1
        and same_identity(metadata, expected)
        and metadata.st_size == expected["size"]
        and str(metadata.st_mtime_ns) == expected["mtimeNs"]
        and str(metadata.st_ctime_ns) == expected["ctimeNs"]
    )

observed_files = set()
observed_directories = set()
created_entries = {}
staging = None
staging_name = None
staging_descriptor = None
receipt_emitted = False

def owned_entry(path, metadata, kind):
    return {
        "dev": str(metadata.st_dev),
        "ino": str(metadata.st_ino),
        "kind": kind,
        "path": path,
    }

def emit_receipt(path, root_metadata):
    global receipt_emitted
    if receipt_emitted:
        return
    receipt_emitted = True
    json.dump(
        {
            "entries": sorted(created_entries.values(), key=lambda entry: entry["path"]),
            "identity": {"dev": str(root_metadata.st_dev), "ino": str(root_metadata.st_ino)},
            "path": os.fsdecode(path),
        },
        sys.stdout,
        separators=(",", ":"),
    )

def fail(code):
    if staging is not None:
        try:
            root_metadata = os.fstat(staging_descriptor) if staging_descriptor is not None else os.lstat(staging)
            emit_receipt(staging, root_metadata)
        except OSError:
            pass
    raise SystemExit(code)

def path_matches(path, expected_dev, expected_ino):
    try:
        metadata = os.lstat(path)
    except OSError:
        return False
    return metadata.st_dev == expected_dev and metadata.st_ino == expected_ino

libc = ctypes.CDLL(None, use_errno=True)
try:
    if sys.platform == "darwin":
        publish = libc.renameatx_np
        publish.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        publish.restype = ctypes.c_int
        exclusive_flag = 4
    elif sys.platform.startswith("linux"):
        publish = libc.renameat2
        publish.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        publish.restype = ctypes.c_int
        exclusive_flag = 1
    else:
        os.write(2, b"exclusive rename primitive unavailable on this platform\n")
        raise SystemExit(69)
except AttributeError as error:
    os.write(2, ("exclusive rename primitive unavailable: " + str(error) + "\n").encode())
    raise SystemExit(69)

def write_all(descriptor, chunk):
    remaining = memoryview(chunk)
    while remaining:
        written = os.write(descriptor, remaining)
        if written <= 0:
            fail(18)
        remaining = remaining[written:]

def copy_tree(source_directory, destination_directory, prefix=""):
    for name in os.listdir(source_directory):
        relative = name if prefix == "" else prefix + "/" + name
        before = os.stat(name, dir_fd=source_directory, follow_symlinks=False)
        if stat.S_ISDIR(before.st_mode):
            if relative not in expected_directories:
                fail(18)
            expected_directory = expected_entries.get(relative)
            if expected_directory is not None and not same_identity(before, expected_directory):
                fail(18)
            source_child = os.open(name, directory_flags, dir_fd=source_directory)
            os.mkdir(name, 0o700, dir_fd=destination_directory)
            destination_child = os.open(name, directory_flags, dir_fd=destination_directory)
            try:
                opened = os.fstat(source_child)
                if opened.st_dev != before.st_dev or opened.st_ino != before.st_ino:
                    fail(18)
                if expected_directory is not None and not same_identity(opened, expected_directory):
                    fail(18)
                created_entries[relative] = owned_entry(relative, os.fstat(destination_child), "directory")
                copy_tree(source_child, destination_child, relative)
                after = os.stat(name, dir_fd=source_directory, follow_symlinks=False)
                if after.st_dev != opened.st_dev or after.st_ino != opened.st_ino:
                    fail(18)
            finally:
                os.close(destination_child)
                os.close(source_child)
            observed_directories.add(relative)
            continue
        expected = expected_files.get(relative)
        if expected is None or not same_file(before, expected):
            fail(18)
        source_file = os.open(name, source_file_flags, dir_fd=source_directory)
        destination_file = os.open(name, destination_file_flags, 0o600, dir_fd=destination_directory)
        try:
            opened = os.fstat(source_file)
            if not same_file(opened, expected):
                fail(18)
            created_entries[relative] = owned_entry(relative, os.fstat(destination_file), "entry")
            digest = hashlib.sha256()
            consumed = 0
            while True:
                chunk = os.read(source_file, 1024 * 1024)
                if not chunk:
                    break
                consumed += len(chunk)
                if consumed > expected["size"]:
                    fail(18)
                digest.update(chunk)
                write_all(destination_file, chunk)
            after = os.fstat(source_file)
            if not same_file(after, expected) or consumed != expected["size"] or digest.hexdigest() != expected["digest"]:
                fail(18)
        finally:
            os.close(destination_file)
            os.close(source_file)
        final_path = os.stat(name, dir_fd=source_directory, follow_symlinks=False)
        if not same_file(final_path, expected):
            fail(18)
        observed_files.add(relative)

parent_descriptor = os.open(destination_parent, directory_flags)
source_descriptor = os.open(source, directory_flags)
try:
    parent_metadata = os.fstat(parent_descriptor)
    if (
        parent_metadata.st_dev != expected_parent_dev
        or parent_metadata.st_ino != expected_parent_ino
        or not path_matches(destination_parent, expected_parent_dev, expected_parent_ino)
    ):
        raise SystemExit(19)
    source_metadata = os.fstat(source_descriptor)
    if (
        source_metadata.st_dev != expected_dev
        or source_metadata.st_ino != expected_ino
        or not path_matches(source, expected_dev, expected_ino)
    ):
        raise SystemExit(18)
    for _ in range(128):
        staging_name = b"." + destination_name + b".publication-helper-" + os.urandom(16).hex().encode()
        try:
            os.mkdir(staging_name, 0o700, dir_fd=parent_descriptor)
            break
        except FileExistsError:
            continue
    else:
        raise OSError("could not allocate exclusive helper staging")
    staging = os.path.join(destination_parent, staging_name)
    staging_descriptor = os.open(staging_name, directory_flags, dir_fd=parent_descriptor)
    copy_tree(source_descriptor, staging_descriptor)
except SystemExit:
    raise
except BaseException as error:
    os.write(2, ("trusted publication snapshot: " + str(error) + "\n").encode())
    fail(1)
finally:
    os.close(source_descriptor)
if observed_files != set(expected_files) or observed_directories != expected_directories:
    fail(18)
if not path_matches(source, expected_dev, expected_ino):
    fail(18)
if not path_matches(destination_parent, expected_parent_dev, expected_parent_ino):
    fail(19)
staging_metadata = os.fstat(staging_descriptor)
os.close(staging_descriptor)
staging_descriptor = None
result = publish(parent_descriptor, staging_name, parent_descriptor, destination_name, exclusive_flag)
if result == 0:
    destination_metadata = os.stat(destination_name, dir_fd=parent_descriptor, follow_symlinks=False)
    if (
        destination_metadata.st_dev != staging_metadata.st_dev
        or destination_metadata.st_ino != staging_metadata.st_ino
        or not path_matches(destination_parent, expected_parent_dev, expected_parent_ino)
    ):
        emit_receipt(destination, destination_metadata)
        raise SystemExit(19)
    emit_receipt(destination, destination_metadata)
    os.close(parent_descriptor)
    raise SystemExit(0)
failure = ctypes.get_errno()
os.write(2, ("exclusive rename: " + os.strerror(failure) + "\n").encode())
emit_receipt(staging, staging_metadata)
os.close(parent_descriptor)
raise SystemExit(17 if failure == errno.EEXIST else 1)
`;

const ATOMIC_RENAME_INTERPRETER = '/usr/bin/python3';

const OWNED_PATH_REMOVER = String.raw`
import ctypes
import errno
import json
import os
import stat
import sys

quarantine_parent_path = os.fsencode(sys.argv[1])
quarantine_name = os.fsencode(sys.argv[2])
expected_parent_dev = int(sys.argv[3])
expected_parent_ino = int(sys.argv[4])
expected_root_dev = int(sys.argv[5])
expected_root_ino = int(sys.argv[6])
expected_payload_dev = int(sys.argv[7])
expected_payload_ino = int(sys.argv[8])
expected_entries = {entry["path"]: entry for entry in json.load(sys.stdin)}
directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
observed_entries = set()

def same_identity(metadata, expected_dev, expected_ino):
    return metadata.st_dev == expected_dev and metadata.st_ino == expected_ino

def entry_kind(metadata):
    return "directory" if stat.S_ISDIR(metadata.st_mode) else "entry"

def path_matches(path, expected_dev, expected_ino):
    try:
        metadata = os.lstat(path)
    except OSError:
        return False
    return same_identity(metadata, expected_dev, expected_ino)

libc = ctypes.CDLL(None, use_errno=True)
try:
    if sys.platform == "darwin":
        exclusive_rename = libc.renameatx_np
        exclusive_rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        exclusive_rename.restype = ctypes.c_int
        exclusive_flag = 4
    elif sys.platform.startswith("linux"):
        exclusive_rename = libc.renameat2
        exclusive_rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        exclusive_rename.restype = ctypes.c_int
        exclusive_flag = 1
    else:
        raise SystemExit(69)
except AttributeError:
    raise SystemExit(69)

def private_name():
    return b".sourdaw-remove-" + os.urandom(16).hex().encode()

def move_exclusive(parent, name):
    encoded_name = os.fsencode(name)
    for _ in range(128):
        moved_name = private_name()
        if exclusive_rename(parent, encoded_name, parent, moved_name, exclusive_flag) == 0:
            return moved_name
        failure = ctypes.get_errno()
        if failure != errno.EEXIST:
            raise SystemExit(20)
    raise SystemExit(20)

def inspect_directory(directory, prefix=""):
    for name in os.listdir(directory):
        relative = name if prefix == "" else prefix + "/" + name
        expected = expected_entries.get(relative)
        before = os.stat(name, dir_fd=directory, follow_symlinks=False)
        if (
            expected is None
            or not same_identity(before, int(expected["dev"]), int(expected["ino"]))
            or entry_kind(before) != expected["kind"]
        ):
            raise SystemExit(20)
        observed_entries.add(relative)
        if stat.S_ISDIR(before.st_mode):
            child = os.open(name, directory_flags, dir_fd=directory)
            try:
                opened = os.fstat(child)
                if not same_identity(opened, before.st_dev, before.st_ino):
                    raise SystemExit(20)
                inspect_directory(child, relative)
            finally:
                os.close(child)

def remove_entry(parent, name, relative, expected):
    before = os.stat(name, dir_fd=parent, follow_symlinks=False)
    expected_dev = int(expected["dev"])
    expected_ino = int(expected["ino"])
    expected_kind = expected["kind"]
    if not same_identity(before, expected_dev, expected_ino) or entry_kind(before) != expected_kind:
        raise SystemExit(20)
    if stat.S_ISDIR(before.st_mode):
        child = os.open(name, directory_flags, dir_fd=parent)
        try:
            opened = os.fstat(child)
            if not same_identity(opened, expected_dev, expected_ino):
                raise SystemExit(20)
            for child_name in os.listdir(child):
                child_relative = child_name if relative == "" else relative + "/" + child_name
                expected_child = expected_entries.get(child_relative)
                if expected_child is None:
                    raise SystemExit(20)
                remove_entry(child, child_name, child_relative, expected_child)
        finally:
            os.close(child)
    after = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if not same_identity(after, expected_dev, expected_ino) or entry_kind(after) != expected_kind:
        raise SystemExit(20)
    moved_name = move_exclusive(parent, name)
    moved = os.stat(moved_name, dir_fd=parent, follow_symlinks=False)
    if not same_identity(moved, expected_dev, expected_ino) or entry_kind(moved) != expected_kind:
        os.write(2, b"replacement preserved under private quarantine name\n")
        raise SystemExit(20)
    if expected_kind == "directory":
        os.rmdir(moved_name, dir_fd=parent)
    else:
        os.unlink(moved_name, dir_fd=parent)

parent = os.open(quarantine_parent_path, directory_flags)
root = os.open(quarantine_name, directory_flags, dir_fd=parent)
try:
    opened_parent = os.fstat(parent)
    opened_root = os.fstat(root)
    if (
        not same_identity(opened_parent, expected_parent_dev, expected_parent_ino)
        or not path_matches(quarantine_parent_path, expected_parent_dev, expected_parent_ino)
        or not same_identity(opened_root, expected_root_dev, expected_root_ino)
    ):
        raise SystemExit(20)
    payload = os.stat(b"tree", dir_fd=root, follow_symlinks=False)
    if not same_identity(payload, expected_payload_dev, expected_payload_ino):
        raise SystemExit(20)
    if stat.S_ISDIR(payload.st_mode):
        payload_descriptor = os.open(b"tree", directory_flags, dir_fd=root)
        try:
            inspect_directory(payload_descriptor)
        finally:
            os.close(payload_descriptor)
    if observed_entries != set(expected_entries):
        raise SystemExit(20)
    remove_entry(
        root,
        b"tree",
        "",
        {"dev": str(expected_payload_dev), "ino": str(expected_payload_ino), "kind": entry_kind(payload)},
    )
    if (
        not same_identity(os.fstat(root), expected_root_dev, expected_root_ino)
        or not path_matches(quarantine_parent_path, expected_parent_dev, expected_parent_ino)
    ):
        raise SystemExit(20)
    root_path_metadata = os.stat(quarantine_name, dir_fd=parent, follow_symlinks=False)
    if not same_identity(root_path_metadata, expected_root_dev, expected_root_ino):
        raise SystemExit(20)
    moved_root_name = move_exclusive(parent, quarantine_name)
    moved_root = os.stat(moved_root_name, dir_fd=parent, follow_symlinks=False)
    if not same_identity(moved_root, expected_root_dev, expected_root_ino):
        raise SystemExit(20)
    os.rmdir(moved_root_name, dir_fd=parent)
finally:
    os.close(root)
    os.close(parent)
`;

type TrustedSystemInterpreterStats = {
    isDirectory: () => boolean;
    isFile: () => boolean;
    isSymbolicLink: () => boolean;
    mode: number;
    uid: number;
};

type TrustedSystemInterpreterReader = {
    lstat: (path: string) => TrustedSystemInterpreterStats;
    realpath: (path: string) => string;
};

function isTrustedRootOwnedExecutable(stats: TrustedSystemInterpreterStats): boolean {
    return stats.isFile() && stats.uid === 0 && (stats.mode & 0o022) === 0;
}

function isTrustedRootOwnedDirectory(stats: TrustedSystemInterpreterStats): boolean {
    return stats.isDirectory() && !stats.isSymbolicLink() && stats.uid === 0 && (stats.mode & 0o022) === 0;
}

export function validateTrustedSystemInterpreter(
    interpreterPath = ATOMIC_RENAME_INTERPRETER,
    reader: TrustedSystemInterpreterReader = {
        lstat: (path) => lstatSync(path),
        realpath: (path) => realpathSync(path),
    }
): string {
    const realPath = reader.realpath(interpreterPath);
    if (!isAbsolute(realPath) || !isTrustedRootOwnedExecutable(reader.lstat(realPath))) {
        throw new Error('trusted interpreter real path is not a root-owned non-writable file');
    }
    let ancestor = dirname(realPath);
    while (true) {
        if (!isTrustedRootOwnedDirectory(reader.lstat(ancestor))) {
            throw new Error(`trusted interpreter ancestor is not a root-owned non-writable directory: ${ancestor}`);
        }
        const parent = dirname(ancestor);
        if (parent === ancestor) {
            break;
        }
        ancestor = parent;
    }
    return realPath;
}

function trustedAtomicRenameInterpreter(): string {
    try {
        return validateTrustedSystemInterpreter();
    } catch {
        throw new Error('atomic release proof publication has no trusted system helper');
    }
}

function publicationIdentity(value: unknown): value is ReleaseProofPublicationIdentity {
    return (
        isRecord(value) &&
        typeof value.dev === 'string' &&
        /^[0-9]+$/u.test(value.dev) &&
        typeof value.ino === 'string' &&
        /^[0-9]+$/u.test(value.ino)
    );
}

function ownedEntry(value: unknown): value is ReleaseProofOwnedEntry {
    return (
        isRecord(value) &&
        typeof value.dev === 'string' &&
        /^[0-9]+$/u.test(value.dev) &&
        typeof value.ino === 'string' &&
        /^[0-9]+$/u.test(value.ino) &&
        (value.kind === 'directory' || value.kind === 'entry') &&
        typeof value.path === 'string' &&
        value.path.length > 0 &&
        !value.path.includes('\\') &&
        !posix.isAbsolute(value.path) &&
        posix.normalize(value.path) === value.path &&
        !value.path.split('/').includes('..')
    );
}

function parsePublicationReceipt(value: string | undefined): ReleaseProofPublicationReceipt | undefined {
    if (value === undefined || value.length === 0) {
        return undefined;
    }
    try {
        const parsed: unknown = JSON.parse(value);
        if (
            !isRecord(parsed) ||
            typeof parsed.path !== 'string' ||
            !isAbsolute(parsed.path) ||
            !publicationIdentity(parsed.identity) ||
            !Array.isArray(parsed.entries) ||
            !parsed.entries.every(ownedEntry)
        ) {
            return undefined;
        }
        const entries = parsed.entries;
        if (new Set(entries.map((entry) => entry.path)).size !== entries.length) {
            return undefined;
        }
        return { entries, identity: parsed.identity, path: parsed.path };
    } catch {
        return undefined;
    }
}

function internalDirectoryIdentity(identity: ReleaseProofPublicationIdentity): DirectoryIdentity {
    return { dev: BigInt(identity.dev), ino: BigInt(identity.ino) };
}

export function prepareAtomicDirectoryPublisher(runner?: ReleaseProofPublisherRunner): ReleaseProofPublisher {
    if (process.platform !== 'darwin' && process.platform !== 'linux') {
        throw new Error(`atomic release proof publication is unavailable on ${process.platform}`);
    }
    const interpreter = trustedAtomicRenameInterpreter();
    const publishRunner: ReleaseProofPublisherRunner =
        runner ?? ((_request, runTrustedPublisher) => runTrustedPublisher());
    let valid = true;
    const invalidate = (): void => {
        valid = false;
    };
    return {
        publish(source, destination, identity, files, entries = []) {
            if (!valid) {
                throw new Error('atomic release proof publisher is unavailable');
            }
            const parent = dirname(destination);
            const parentIdentity = directoryIdentity(parent);
            const request = {
                source,
                destination,
                identity,
                files,
                entries,
                parentIdentity: { dev: String(parentIdentity.dev), ino: String(parentIdentity.ino) },
            };
            const published = publishRunner(request, () => {
                const result = spawnSync(
                    interpreter,
                    [
                        '-I',
                        '-S',
                        '-c',
                        ATOMIC_RENAME_HELPER,
                        source,
                        destination,
                        identity.dev,
                        identity.ino,
                        request.parentIdentity.dev,
                        request.parentIdentity.ino,
                    ],
                    {
                        encoding: 'utf8',
                        env: { PATH: '/usr/bin:/bin' },
                        input: JSON.stringify({ entries, files }),
                    }
                );
                let stderr = result.stderr;
                const receipt = parsePublicationReceipt(result.stdout);
                const stagingPrefix = join(dirname(destination), `.${basename(destination)}.publication-helper-`);
                if (
                    result.status !== 0 &&
                    result.status !== 19 &&
                    receipt !== undefined &&
                    receipt.path.startsWith(stagingPrefix) &&
                    dirname(receipt.path) === dirname(destination)
                ) {
                    try {
                        const cleanup = removeOwnedPath(
                            receipt.path,
                            internalDirectoryIdentity(receipt.identity),
                            dirname(receipt.path),
                            receipt.entries
                        );
                        if (cleanup.state === 'preserved') {
                            stderr += `helper staging preserved at ${cleanup.path}\n`;
                        }
                    } catch (error) {
                        stderr += `${error instanceof Error ? error.message : String(error)}\n`;
                    }
                }
                return {
                    status: result.status,
                    ...(result.error === undefined ? {} : { error: result.error }),
                    stderr,
                    stdout: result.stdout,
                };
            });
            const diagnostic = published.stderr.trim();
            const diagnosticSuffix = diagnostic === '' ? '' : `: ${diagnostic}`;
            if (published.status === 17) {
                throw new Error(`release proof output appeared before atomic publication${diagnosticSuffix}`);
            }
            if (published.status === 18) {
                throw new Error(
                    `release proof publication source changed before atomic publication${diagnosticSuffix}`
                );
            }
            if (published.status === 19) {
                throw new Error('atomic release proof publisher moved an unexpected directory identity');
            }
            if (published.status !== 0) {
                throw new Error(
                    `atomic release proof publication failed: ${published.error?.message ?? published.stderr.trim()}`
                );
            }
            const receipt = parsePublicationReceipt(published.stdout);
            if (receipt === undefined || receipt.path !== destination) {
                throw new Error('atomic release proof publisher returned an invalid publication receipt');
            }
            return { entries: receipt.entries, identity: receipt.identity };
        },
        invalidate,
        dispose: invalidate,
    };
}

type DirectoryIdentity = {
    dev: bigint;
    ino: bigint;
};

function directoryIdentity(path: string): DirectoryIdentity {
    const metadata = lstatSync(path, { bigint: true });
    return { dev: metadata.dev, ino: metadata.ino };
}

function sameDirectoryIdentity(left: DirectoryIdentity, right: DirectoryIdentity): boolean {
    return left.dev === right.dev && left.ino === right.ino;
}

function ownedPathEntries(root: string): ReleaseProofOwnedEntry[] {
    const rootMetadata = lstatSync(root, { bigint: true });
    if (!rootMetadata.isDirectory()) {
        return [];
    }
    const entries: ReleaseProofOwnedEntry[] = [];
    const directories = [{ absolute: root, relative: '' }];
    while (directories.length > 0) {
        const directory = directories.pop();
        if (directory === undefined) {
            break;
        }
        for (const child of readdirSync(directory.absolute, { withFileTypes: true })) {
            const absolute = join(directory.absolute, child.name);
            const path = directory.relative === '' ? child.name : `${directory.relative}/${child.name}`;
            const metadata = lstatSync(absolute, { bigint: true });
            const kind = metadata.isDirectory() ? 'directory' : 'entry';
            entries.push({ dev: String(metadata.dev), ino: String(metadata.ino), kind, path });
            if (entries.length > RELEASE_PROOF_ARCHIVE_LIMITS.entries) {
                throw new Error('owned cleanup manifest exceeds the entry count limit');
            }
            if (path.split('/').length > RELEASE_PROOF_ARCHIVE_LIMITS.pathDepth) {
                throw new Error('owned cleanup manifest exceeds the path depth limit');
            }
            if (kind === 'directory') {
                directories.push({ absolute, relative: path });
            }
        }
    }
    return entries.sort((left, right) => {
        if (left.path === right.path) {
            return 0;
        }
        return left.path < right.path ? -1 : 1;
    });
}

type OwnedPathCleanupResult = { state: 'absent' | 'removed' } | { state: 'preserved'; path: string };

function removeOwnedPath(
    path: string,
    expectedIdentity?: DirectoryIdentity,
    quarantineParent = dirname(path),
    expectedEntries?: readonly ReleaseProofOwnedEntry[]
): OwnedPathCleanupResult {
    let identity = expectedIdentity;
    let currentIdentity: DirectoryIdentity;
    try {
        currentIdentity = directoryIdentity(path);
    } catch {
        return { state: 'absent' };
    }
    if (identity === undefined) {
        identity = currentIdentity;
    } else if (!sameDirectoryIdentity(currentIdentity, identity)) {
        return { state: 'preserved', path };
    }
    let entries: readonly ReleaseProofOwnedEntry[];
    try {
        entries = expectedEntries ?? ownedPathEntries(path);
    } catch {
        return { state: 'preserved', path };
    }
    const quarantineParentIdentity = directoryIdentity(quarantineParent);
    const quarantineRoot = mkdtempSync(join(quarantineParent, `.${basename(path)}.cleanup-`));
    const quarantinePayload = join(quarantineRoot, 'tree');
    try {
        renameSync(path, quarantinePayload);
    } catch (error) {
        rmdirSync(quarantineRoot);
        let remaining: DirectoryIdentity;
        try {
            remaining = directoryIdentity(path);
        } catch {
            return { state: 'absent' };
        }
        if (!sameDirectoryIdentity(remaining, identity)) {
            return { state: 'preserved', path };
        }
        throw new Error(`owned path cleanup could not quarantine ${path}; preserved in place`, { cause: error });
    }
    const moved = directoryIdentity(quarantinePayload);
    if (!sameDirectoryIdentity(moved, identity)) {
        return { state: 'preserved', path: quarantinePayload };
    }
    const quarantineIdentity = directoryIdentity(quarantineRoot);
    let interpreter: string;
    try {
        interpreter = trustedAtomicRenameInterpreter();
    } catch (error) {
        throw new Error(`owned path cleanup has no trusted helper; preserved at ${quarantinePayload}`, {
            cause: error,
        });
    }
    const removed = spawnSync(
        interpreter,
        [
            '-I',
            '-S',
            '-c',
            OWNED_PATH_REMOVER,
            quarantineParent,
            basename(quarantineRoot),
            String(quarantineParentIdentity.dev),
            String(quarantineParentIdentity.ino),
            String(quarantineIdentity.dev),
            String(quarantineIdentity.ino),
            String(identity.dev),
            String(identity.ino),
        ],
        { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' }, input: JSON.stringify(entries) }
    );
    if (removed.status !== 0) {
        return { state: 'preserved', path: existsSync(quarantinePayload) ? quarantinePayload : quarantineRoot };
    }
    if (existsSync(quarantineRoot)) {
        return { state: 'preserved', path: quarantineRoot };
    }
    return { state: 'removed' };
}

function assertOwnedPathCleanup(result: OwnedPathCleanupResult, label: string): void {
    if (result.state === 'preserved') {
        throw new Error(`${label} was replaced during cleanup; preserved at ${result.path}`);
    }
}

function throwAfterOwnedPathCleanup(error: unknown, result: OwnedPathCleanupResult, label: string): never {
    if (result.state === 'preserved') {
        throw new Error(
            `${error instanceof Error ? error.message : String(error)}; ${label} replacement preserved at ${result.path}`,
            { cause: error }
        );
    }
    throw error;
}

type DirectoryByteEntry = ReleaseProofPublicationFile;

type ValidatedDirectorySnapshot = {
    bytes: DirectoryByteEntry[];
    entries: ReleaseProofOwnedEntry[];
    identity: DirectoryIdentity;
    path: string;
};

function sameDirectoryBytes(left: readonly DirectoryByteEntry[], right: readonly DirectoryByteEntry[]): boolean {
    const bytes = (
        entries: readonly DirectoryByteEntry[]
    ): Array<Pick<DirectoryByteEntry, 'digest' | 'path' | 'size'>> =>
        entries.map(({ digest, path, size }) => ({ digest, path, size }));
    return sameValue(bytes(left), bytes(right));
}

function sameDirectoryEntryShape(
    left: readonly ReleaseProofOwnedEntry[],
    right: readonly ReleaseProofOwnedEntry[]
): boolean {
    const shape = (entries: readonly ReleaseProofOwnedEntry[]): Array<Pick<ReleaseProofOwnedEntry, 'kind' | 'path'>> =>
        entries.map(({ kind, path }) => ({ kind, path }));
    return sameValue(shape(left), shape(right));
}

function directoryByteIdentity(
    directory: string,
    fileReader: ReleaseProofFileReader = releaseProofFileReader,
    label = 'published release proof'
): DirectoryByteEntry[] {
    const errors: string[] = [];
    const paths = listFiles(directory, label, errors);
    const budget = candidateSnapshotBudget(fileReader);
    const identity: DirectoryByteEntry[] = [];
    for (const path of paths) {
        const absolute = resolve(directory, ...path.split('/'));
        try {
            const entry = withContainedRegularFile(
                directory,
                absolute,
                RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes,
                (descriptor) => {
                    const opened = fstatSync(descriptor, { bigint: true });
                    const digest = digestCandidateDescriptor(
                        descriptor,
                        RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes,
                        budget,
                        fileReader
                    );
                    const closed = fstatSync(descriptor, { bigint: true });
                    const finalPath = lstatSync(absolute);
                    const finalIdentity = lstatSync(absolute, { bigint: true });
                    if (
                        closed.dev !== opened.dev ||
                        closed.ino !== opened.ino ||
                        closed.nlink !== 1n ||
                        finalIdentity.dev !== opened.dev ||
                        finalIdentity.ino !== opened.ino ||
                        finalIdentity.nlink !== 1n ||
                        BigInt(finalPath.size) !== closed.size
                    ) {
                        throw new Error(`${label} tree changed while hashing`);
                    }
                    return {
                        ctimeNs: String(finalIdentity.ctimeNs),
                        dev: String(finalIdentity.dev),
                        digest,
                        ino: String(finalIdentity.ino),
                        mtimeNs: String(finalIdentity.mtimeNs),
                        path,
                        size: finalPath.size,
                    };
                },
                fileReader
            );
            if (entry === undefined) {
                errors.push(`${label}: missing or unsafe ${path}`);
            } else {
                identity.push(entry);
            }
        } catch (error) {
            if (error instanceof FileReadLimitError) {
                throw new TypeError(
                    error.kind === 'aggregate'
                        ? `${label}: cumulative byte limit exceeded`
                        : `${label}: file exceeds the candidate file-size limit`,
                    { cause: error }
                );
            }
            throw error;
        }
    }
    const finalPaths = listFiles(directory, label, errors);
    if (!sameValue(paths, finalPaths)) {
        errors.push(`${label} tree changed while hashing`);
    }
    for (const entry of identity) {
        try {
            const finalPath = lstatSync(resolve(directory, ...entry.path.split('/')));
            const finalIdentity = lstatSync(resolve(directory, ...entry.path.split('/')), { bigint: true });
            if (
                String(finalIdentity.dev) !== entry.dev ||
                String(finalIdentity.ino) !== entry.ino ||
                finalIdentity.nlink !== 1n ||
                finalPath.size !== entry.size ||
                String(finalIdentity.mtimeNs) !== entry.mtimeNs ||
                String(finalIdentity.ctimeNs) !== entry.ctimeNs
            ) {
                errors.push(`${label} tree changed while hashing`);
                break;
            }
        } catch {
            errors.push(`${label} tree changed while hashing`);
            break;
        }
    }
    if (errors.length > 0) {
        throw new Error(errors.join('\n'));
    }
    return identity;
}

function validateDirectorySnapshot(
    source: string,
    fileReader: ReleaseProofFileReader = releaseProofFileReader,
    label = 'published release proof'
): ValidatedDirectorySnapshot {
    const sourceMetadata = lstatSync(source);
    if (!sourceMetadata.isDirectory()) {
        throw new Error('release proof publication source is not a directory');
    }
    const sourceIdentity = directoryIdentity(source);
    const entriesBefore = ownedPathEntries(source);
    const sourceBytes = directoryByteIdentity(source, fileReader, label);
    const entriesAfter = ownedPathEntries(source);
    if (!sameDirectoryIdentity(directoryIdentity(source), sourceIdentity) || !sameValue(entriesAfter, entriesBefore)) {
        throw new Error('release proof publication source changed while validating');
    }
    return { bytes: sourceBytes, entries: entriesAfter, identity: sourceIdentity, path: source };
}

function publishValidatedDirectory(
    publisher: ReleaseProofPublisher,
    semanticSource: ValidatedDirectorySnapshot,
    destination: string,
    fileReader: ReleaseProofFileReader = releaseProofFileReader
): void {
    let validatedSource: ValidatedDirectorySnapshot;
    try {
        validatedSource = validateDirectorySnapshot(semanticSource.path, fileReader);
        if (
            !sameDirectoryIdentity(validatedSource.identity, semanticSource.identity) ||
            !sameValue(validatedSource.bytes, semanticSource.bytes) ||
            !sameValue(validatedSource.entries, semanticSource.entries)
        ) {
            throw new Error('release proof publication candidate changed during semantic validation');
        }
    } catch (error) {
        publisher.invalidate();
        throw error;
    }
    let published = false;
    let publishedSnapshot: { entries: readonly ReleaseProofOwnedEntry[]; identity: DirectoryIdentity } | undefined;
    try {
        const publication = publisher.publish(
            validatedSource.path,
            destination,
            {
                dev: String(validatedSource.identity.dev),
                ino: String(validatedSource.identity.ino),
            },
            validatedSource.bytes,
            validatedSource.entries
        );
        published = true;
        if (publication === undefined && existsSync(validatedSource.path)) {
            throw new Error('atomic release proof publisher reported success without moving the validated directory');
        }
        publishedSnapshot =
            publication === undefined
                ? { entries: validatedSource.entries, identity: validatedSource.identity }
                : { entries: publication.entries, identity: internalDirectoryIdentity(publication.identity) };
        const destinationMetadata = lstatSync(destination);
        const destinationIdentity = directoryIdentity(destination);
        if (
            !destinationMetadata.isDirectory() ||
            !sameDirectoryIdentity(destinationIdentity, publishedSnapshot.identity)
        ) {
            throw new Error('atomic release proof publisher did not publish the validated directory identity');
        }
        const destinationBytes = directoryByteIdentity(destination, fileReader);
        if (!sameDirectoryBytes(destinationBytes, validatedSource.bytes)) {
            throw new Error('published directory bytes changed during publication');
        }
        const destinationEntries = ownedPathEntries(destination);
        if (!sameValue(destinationEntries, publishedSnapshot.entries)) {
            throw new Error('published directory identity manifest changed during publication');
        }
        if (publication !== undefined) {
            assertOwnedPathCleanup(
                removeOwnedPath(
                    validatedSource.path,
                    validatedSource.identity,
                    dirname(validatedSource.path),
                    validatedSource.entries
                ),
                'release proof publication source'
            );
        }
    } catch (error) {
        try {
            if (published) {
                const cleanup = removeOwnedPath(
                    destination,
                    publishedSnapshot?.identity,
                    dirname(destination),
                    publishedSnapshot?.entries
                );
                if (cleanup.state === 'preserved') {
                    throw new Error(
                        `${error instanceof Error ? error.message : String(error)}; unexpected output preserved at ${cleanup.path}`,
                        { cause: error }
                    );
                }
            }
        } finally {
            publisher.invalidate();
        }
        throw error;
    }
}

function assertDirectorySnapshotUnchanged(
    path: string,
    expected: ValidatedDirectorySnapshot,
    fileReader: ReleaseProofFileReader,
    label = 'published release proof'
): void {
    let actual: ValidatedDirectorySnapshot;
    try {
        actual = validateDirectorySnapshot(path, fileReader, label);
    } catch {
        throw new Error('release proof candidate changed during release gate');
    }
    if (
        !sameDirectoryIdentity(actual.identity, expected.identity) ||
        !sameValue(actual.bytes, expected.bytes) ||
        !sameValue(actual.entries, expected.entries)
    ) {
        throw new Error('release proof candidate changed during release gate');
    }
}

async function validatePublicationCandidate(
    options: ReleaseProofOptions,
    fileReader: ReleaseProofFileReader,
    expectedIdentity: DirectoryIdentity,
    expectedSource: ValidatedDirectorySnapshot
): Promise<ValidatedDirectorySnapshot> {
    const before = validateDirectorySnapshot(options.candidate, fileReader, 'release proof publication candidate');
    if (
        !sameDirectoryIdentity(before.identity, expectedIdentity) ||
        !sameDirectoryBytes(before.bytes, expectedSource.bytes) ||
        !sameDirectoryEntryShape(before.entries, expectedSource.entries)
    ) {
        throw new Error('release proof publication snapshot differs from the pre-gate validated candidate');
    }
    const errors = await validateReleaseProof({ ...options, fileReader });
    let after: ValidatedDirectorySnapshot;
    try {
        after = validateDirectorySnapshot(options.candidate, fileReader, 'release proof publication candidate');
    } catch {
        throw new Error('release proof publication candidate changed during semantic validation');
    }
    if (
        !sameDirectoryIdentity(after.identity, before.identity) ||
        !sameValue(after.bytes, before.bytes) ||
        !sameValue(after.entries, before.entries)
    ) {
        throw new Error('release proof publication candidate changed during semantic validation');
    }
    if (errors.length > 0) {
        throw new Error(errors.join('\n'));
    }
    return after;
}

function candidateSnapshotBudget(fileReader: ReleaseProofFileReader): CandidateSnapshotBudget {
    const requested = fileReader.snapshotByteLimit;
    const limit =
        requested === undefined || !Number.isSafeInteger(requested)
            ? RELEASE_PROOF_ARCHIVE_LIMITS.expandedBytes
            : Math.max(0, Math.min(requested, RELEASE_PROOF_ARCHIVE_LIMITS.expandedBytes));
    return { limit, remaining: limit };
}

function isRecord(value: unknown): value is JsonRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sameValue(left: unknown, right: unknown): boolean {
    return JSON.stringify(left) === JSON.stringify(right);
}

function sha256Bytes(value: Buffer): string {
    return createHash('sha256').update(value).digest('hex');
}

function sha256File(path: string): string {
    const descriptor = openSync(path, 'r');
    try {
        const hash = createHash('sha256');
        const chunk = Buffer.alloc(HASH_CHUNK_BYTES);
        let position = 0;
        let bytesRead: number;
        do {
            bytesRead = readSync(descriptor, chunk, 0, chunk.length, position);
            if (bytesRead > 0) {
                hash.update(chunk.subarray(0, bytesRead));
                position += bytesRead;
            }
        } while (bytesRead > 0);
        return hash.digest('hex');
    } finally {
        closeSync(descriptor);
    }
}

function sameFileIdentity(left: BigIntStats, right: BigIntStats): boolean {
    return left.dev === right.dev && left.ino === right.ino;
}

function sameRegularFileSnapshot(left: BigIntStats, right: BigIntStats): boolean {
    return (
        sameFileIdentity(left, right) &&
        left.nlink === right.nlink &&
        left.size === right.size &&
        left.mtimeNs === right.mtimeNs &&
        left.ctimeNs === right.ctimeNs
    );
}

function pathMatchesOpenedRegularFile(rootRealPath: string, path: string, opened: BigIntStats): boolean {
    if (!opened.isFile() || opened.nlink !== 1n) {
        return false;
    }
    const pathMetadata = lstatSync(path, { bigint: true });
    if (!pathMetadata.isFile() || !sameRegularFileSnapshot(pathMetadata, opened)) {
        return false;
    }
    const realPath = realpathSync(path);
    if (!isContained(rootRealPath, realPath)) {
        return false;
    }
    const resolved = statSync(realPath, { bigint: true });
    return resolved.isFile() && sameRegularFileSnapshot(resolved, opened);
}

function withContainedRegularFile<Result>(
    root: string,
    path: string,
    maxBytes: number,
    consume: (descriptor: number) => Result,
    fileReader: ReleaseProofFileReader = releaseProofFileReader
): Result | undefined {
    let descriptor: number | undefined;
    try {
        const noFollowFlag = fileReader.noFollowFlag?.();
        if (typeof noFollowFlag !== 'number' || noFollowFlag === 0) {
            return undefined;
        }
        const rootRealPath = realpathSync(root);
        const beforeOpen = lstatSync(path, { bigint: true });
        if (!beforeOpen.isFile() || beforeOpen.nlink !== 1n) {
            return undefined;
        }
        if (beforeOpen.size > BigInt(maxBytes)) {
            throw new FileReadLimitError('file');
        }
        descriptor = (fileReader.open ?? openSync)(path, constants.O_RDONLY | noFollowFlag);
        const opened = fstatSync(descriptor, { bigint: true });
        if (opened.size > BigInt(maxBytes)) {
            throw new FileReadLimitError('file');
        }
        if (!sameRegularFileSnapshot(beforeOpen, opened) || !pathMatchesOpenedRegularFile(rootRealPath, path, opened)) {
            return undefined;
        }
        const result = consume(descriptor);
        const closed = fstatSync(descriptor, { bigint: true });
        if (closed.size > BigInt(maxBytes)) {
            throw new FileReadLimitError('file');
        }
        if (!sameRegularFileSnapshot(opened, closed) || !pathMatchesOpenedRegularFile(rootRealPath, path, closed)) {
            return undefined;
        }
        return result;
    } catch (error) {
        if (error instanceof FileReadLimitError) {
            throw error;
        }
        return undefined;
    } finally {
        if (descriptor !== undefined) {
            closeSync(descriptor);
        }
    }
}

function sha256ContainedRegularFile(
    root: string,
    path: string,
    maxBytes = RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes,
    fileReader: ReleaseProofFileReader = releaseProofFileReader
): string | undefined {
    return withContainedRegularFile(
        root,
        path,
        maxBytes,
        (descriptor) =>
            digestCandidateDescriptor(descriptor, maxBytes, { limit: maxBytes, remaining: maxBytes }, fileReader),
        fileReader
    );
}

function digestCandidateDescriptor(
    descriptor: number,
    maxBytes: number,
    budget: CandidateSnapshotBudget,
    fileReader: ReleaseProofFileReader,
    consume: (bytes: Buffer) => void = () => undefined
): string {
    let observedSize = fstatSync(descriptor).size;
    if (observedSize > maxBytes) {
        throw new FileReadLimitError('file');
    }
    if (observedSize > budget.remaining) {
        throw new FileReadLimitError('aggregate');
    }
    const hash = createHash('sha256');
    const chunk = Buffer.alloc(HASH_CHUNK_BYTES);
    let position = 0;
    while (true) {
        if (position >= observedSize) {
            observedSize = fstatSync(descriptor).size;
            if (observedSize > maxBytes) {
                throw new FileReadLimitError('file');
            }
            if (observedSize - position > budget.remaining) {
                throw new FileReadLimitError('aggregate');
            }
            if (position === observedSize) {
                return hash.digest('hex');
            }
            if (position > observedSize) {
                throw new Error('candidate descriptor changed while reading');
            }
        }
        const readLength = Math.min(chunk.length, observedSize - position, maxBytes - position, budget.remaining);
        const bytesRead = (fileReader.read ?? readSync)(descriptor, chunk, 0, readLength, position);
        if (!Number.isInteger(bytesRead) || bytesRead < 0 || bytesRead > readLength) {
            throw new FileReadLimitError('file');
        }
        if (bytesRead === 0) {
            const finalSize = fstatSync(descriptor).size;
            if (finalSize > maxBytes) {
                throw new FileReadLimitError('file');
            }
            if (finalSize - position > budget.remaining) {
                throw new FileReadLimitError('aggregate');
            }
            if (finalSize !== position) {
                throw new Error('candidate descriptor reported EOF before all bytes were consumed');
            }
            return hash.digest('hex');
        }
        const bytes = chunk.subarray(0, bytesRead);
        hash.update(bytes);
        consume(bytes);
        position += bytesRead;
        budget.remaining -= bytesRead;
    }
}

function sha256CandidateFile(
    root: string,
    path: string,
    budget: CandidateSnapshotBudget,
    fileReader: ReleaseProofFileReader
): string | undefined {
    return withContainedRegularFile(
        root,
        path,
        RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes,
        (descriptor) =>
            digestCandidateDescriptor(descriptor, RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes, budget, fileReader),
        fileReader
    );
}

function snapshotCandidateFile(
    root: string,
    path: string,
    snapshotRoot: string,
    maxBytes: number,
    budget: CandidateSnapshotBudget,
    fileReader: ReleaseProofFileReader
): { digest: string; snapshotPath: string } | undefined {
    const snapshotPath = join(snapshotRoot, `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
    return withContainedRegularFile(
        root,
        path,
        maxBytes,
        (descriptor) => {
            const output = openSync(snapshotPath, 'wx');
            try {
                const digest = digestCandidateDescriptor(descriptor, maxBytes, budget, fileReader, (bytes) =>
                    writeSync(output, bytes)
                );
                return { digest, snapshotPath };
            } finally {
                closeSync(output);
            }
        },
        fileReader
    );
}

function gitObjectId(type: 'commit', value: Buffer): string {
    return gitObjectHasher(type, value.length).update(value).digest('hex');
}

function gitObjectHasher(type: 'blob' | 'commit' | 'tree', size: number) {
    return createHash('sha1').update(`${type} ${size}\0`);
}

function writeJson(path: string, value: unknown): void {
    writeFileSync(path, `${JSON.stringify(value, null, 4)}\n`);
}

function readBoundedFile(
    root: string,
    path: string,
    maxBytes: number,
    label: string,
    fileReader: ReleaseProofFileReader = releaseProofFileReader,
    budget?: CandidateSnapshotBudget
): Buffer {
    let value: Buffer | undefined;
    try {
        value = withContainedRegularFile(
            root,
            path,
            maxBytes,
            (descriptor) => {
                const chunks: Buffer[] = [];
                const chunk = Buffer.alloc(Math.max(1, Math.min(HASH_CHUNK_BYTES, maxBytes)));
                let position = 0;
                while (true) {
                    const observedSize = fstatSync(descriptor).size;
                    if (observedSize > maxBytes) {
                        throw new FileReadLimitError('file');
                    }
                    if (budget !== undefined && Math.max(0, observedSize - position) > budget.remaining) {
                        throw new FileReadLimitError('aggregate');
                    }
                    const remainingFileBytes = maxBytes - position;
                    const remainingBudgetBytes = budget?.remaining ?? remainingFileBytes;
                    const readLength = Math.min(chunk.length, remainingFileBytes, remainingBudgetBytes);
                    if (readLength === 0) {
                        const bytesRead = (fileReader.read ?? readSync)(descriptor, chunk, 0, 1, position);
                        if (!Number.isInteger(bytesRead) || bytesRead < 0 || bytesRead > 1) {
                            throw new Error(`${label} changed while reading`);
                        }
                        if (bytesRead > 0) {
                            throw new FileReadLimitError(remainingFileBytes === 0 ? 'file' : 'aggregate');
                        }
                        const finalSize = fstatSync(descriptor).size;
                        if (finalSize > maxBytes) {
                            throw new FileReadLimitError('file');
                        }
                        if (budget !== undefined && Math.max(0, finalSize - position) > budget.remaining) {
                            throw new FileReadLimitError('aggregate');
                        }
                        if (finalSize !== position) {
                            throw new Error(`${label} changed while reading`);
                        }
                        break;
                    }
                    const bytesRead = (fileReader.read ?? readSync)(descriptor, chunk, 0, readLength, position);
                    if (!Number.isInteger(bytesRead) || bytesRead < 0 || bytesRead > readLength) {
                        throw new Error(`${label} changed while reading`);
                    }
                    if (bytesRead === 0) {
                        const finalSize = fstatSync(descriptor).size;
                        if (finalSize > maxBytes) {
                            throw new FileReadLimitError('file');
                        }
                        if (budget !== undefined && Math.max(0, finalSize - position) > budget.remaining) {
                            throw new FileReadLimitError('aggregate');
                        }
                        if (finalSize !== position) {
                            throw new Error(`${label} changed while reading`);
                        }
                        break;
                    }
                    chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
                    position += bytesRead;
                    if (budget !== undefined) {
                        budget.remaining -= bytesRead;
                    }
                }
                return Buffer.concat(chunks, position);
            },
            fileReader
        );
    } catch (error) {
        if (error instanceof FileReadLimitError) {
            throw new TypeError(
                error.kind === 'aggregate' && budget !== undefined
                    ? `${label} exceeds the cumulative candidate snapshot byte limit (${String(budget.limit)} bytes)`
                    : `${label} exceeds the ${String(maxBytes)}-byte read limit`,
                { cause: error }
            );
        }
        throw error;
    }
    if (value === undefined) {
        throw new Error(`${label} cannot be read safely within the ${String(maxBytes)}-byte read limit`);
    }
    return value;
}

function readJson(
    root: string,
    path: string,
    fileReader: ReleaseProofFileReader = releaseProofFileReader,
    budget?: CandidateSnapshotBudget
): unknown {
    return parseJsonWithUniqueKeys(
        readBoundedFile(root, path, RELEASE_PROOF_TYPE_LIMITS.jsonBytes, 'JSON document', fileReader, budget).toString(
            'utf8'
        ),
        path
    );
}

function readCommitObject(root: string, path: string, label: string, errors: string[]): Buffer | undefined {
    try {
        return readBoundedFile(root, path, RELEASE_PROOF_TYPE_LIMITS.commitObjectBytes, `${label} commit object`);
    } catch (error) {
        errors.push(error instanceof Error ? error.message : `${label} commit object cannot be read`);
        return undefined;
    }
}

function expectedDesktopArtifactName(root: string): string {
    const value = readJson(root, resolve(root, 'package.json'));
    const version = isRecord(value) ? value.version : undefined;
    if (typeof version !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z.+-]*$/u.test(version)) {
        throw new Error('project package version cannot identify the desktop artifact');
    }
    return `Sourdaw-${version}-arm64-mac.zip`;
}

function requiredRecord(record: JsonRecord, key: string, label: string, errors: string[]): JsonRecord | undefined {
    const value = record[key];
    if (!isRecord(value)) {
        errors.push(`${label}.${key} must be an object`);
        return undefined;
    }
    return value;
}

function safeRelativePath(value: unknown, label: string, errors: string[]): string | undefined {
    if (typeof value !== 'string' || value.length === 0 || value.includes('\\') || value.includes('\0')) {
        errors.push(`${label} must be a non-empty POSIX relative path`);
        return undefined;
    }
    const normalized = posix.normalize(value);
    if (
        isAbsolute(value) ||
        normalized !== value ||
        value === '.' ||
        value.startsWith('../') ||
        value.includes('/../') ||
        value.endsWith('/..')
    ) {
        errors.push(`${label} must be a normalized relative path`);
        return undefined;
    }
    return value;
}

function candidatePath(root: string, value: unknown, label: string, errors: string[]): string | undefined {
    const path = safeRelativePath(value, label, errors);
    return path === undefined ? undefined : resolve(root, ...path.split('/'));
}

function isContained(root: string, path: string): boolean {
    const fromRoot = relative(root, path);
    return fromRoot === '' || (!fromRoot.startsWith(`..${sep}`) && fromRoot !== '..' && !isAbsolute(fromRoot));
}

function containedRealPath(root: string, path: string, label: string, errors: string[]): string | undefined {
    try {
        const realRoot = realpathSync(root);
        const realPath = realpathSync(path);
        if (!isContained(realRoot, realPath)) {
            errors.push(`${label}: path escapes its containing directory`);
            return undefined;
        }
        return realPath;
    } catch {
        errors.push(`${label}: path cannot be resolved`);
        return undefined;
    }
}

function verifyFileHash(
    root: string,
    pathValue: unknown,
    hashValue: unknown,
    label: string,
    maxBytes: number,
    errors: string[],
    snapshotRoot: string,
    budget: CandidateSnapshotBudget,
    fileReader: ReleaseProofFileReader
): VerifiedCandidateFile | undefined {
    const path = candidatePath(root, pathValue, `${label}.path`, errors);
    const hash = typeof hashValue === 'string' && /^[0-9a-f]{64}$/u.test(hashValue) ? hashValue : undefined;
    if (hash === undefined) {
        errors.push(`${label}.sha256 must be a lowercase SHA-256 digest`);
    }
    if (path === undefined || hash === undefined) {
        return undefined;
    }
    if (!existsSync(path)) {
        errors.push(`${label}: file is missing`);
        return undefined;
    }
    let snapshot: { digest: string; snapshotPath: string } | undefined;
    try {
        snapshot = snapshotCandidateFile(root, path, snapshotRoot, maxBytes, budget, fileReader);
    } catch (error) {
        if (error instanceof FileReadLimitError) {
            errors.push(
                error.kind === 'aggregate'
                    ? `${label}: cumulative candidate snapshot byte limit exceeded (${String(budget.limit)} bytes)`
                    : `${label}: file exceeds the candidate file-size limit`
            );
            return undefined;
        }
        throw error;
    }
    if (snapshot === undefined) {
        errors.push(`${label}: file is missing or unsafe`);
        return undefined;
    }
    if (snapshot.digest !== hash) {
        errors.push(`${label}: digest mismatch`);
    }
    return { candidatePath: path, digest: snapshot.digest, snapshotPath: snapshot.snapshotPath };
}

function listFiles(root: string, label: string, errors: string[], allowContainedLinks = false): string[] {
    if (!existsSync(root) || !lstatSync(root).isDirectory()) {
        errors.push(`${label}: directory is missing`);
        return [];
    }
    const files: string[] = [];
    const directories = [root];
    let entryCount = 0;
    let aggregateBytes = 0;
    while (directories.length > 0) {
        const directory = directories.pop();
        if (directory === undefined) {
            break;
        }
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            const child = join(directory, entry.name);
            const childPath = relative(root, child).split(sep).join('/');
            entryCount += 1;
            if (entryCount > RELEASE_PROOF_ARCHIVE_LIMITS.entries) {
                errors.push(`${label}: traversal exceeds the entry count limit`);
                return files.sort();
            }
            if (childPath.split('/').length > RELEASE_PROOF_ARCHIVE_LIMITS.pathDepth) {
                errors.push(`${label}: traversal contains a path exceeding the depth limit (${childPath})`);
                continue;
            }
            const metadata = lstatSync(child);
            if (metadata.isSymbolicLink()) {
                if (!allowContainedLinks) {
                    errors.push(`${label}: symbolic links are forbidden (${childPath})`);
                } else {
                    containedRealPath(root, child, `${label} symbolic link ${childPath}`, errors);
                }
            } else if (metadata.isDirectory()) {
                directories.push(child);
            } else if (metadata.isFile()) {
                if (metadata.size > RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes) {
                    errors.push(`${label}: file exceeds the candidate file-size limit (${childPath})`);
                    continue;
                }
                aggregateBytes += metadata.size;
                if (aggregateBytes > RELEASE_PROOF_ARCHIVE_LIMITS.expandedBytes) {
                    errors.push(`${label}: traversal exceeds the aggregate byte limit`);
                    return files.sort();
                }
                if (containedRealPath(root, child, `${label} file ${childPath}`, errors) !== undefined) {
                    files.push(childPath);
                }
            } else {
                errors.push(`${label}: unsupported entry ${childPath}`);
            }
        }
    }
    return files.sort();
}

function snapshotCandidateTree(
    candidate: string,
    snapshot: string,
    expectedSource: ValidatedDirectorySnapshot,
    bindSnapshotIdentity: (identity: DirectoryIdentity) => void,
    fileReader: ReleaseProofFileReader = releaseProofFileReader
): ValidatedDirectorySnapshot {
    const label = 'release proof candidate snapshot';
    const currentSource = validateDirectorySnapshot(candidate, fileReader, label);
    if (
        !sameDirectoryIdentity(currentSource.identity, expectedSource.identity) ||
        !sameValue(currentSource.bytes, expectedSource.bytes) ||
        !sameValue(currentSource.entries, expectedSource.entries)
    ) {
        throw new Error('release proof candidate changed before creating the publication snapshot');
    }
    const snapshotPublisher = prepareAtomicDirectoryPublisher();
    try {
        const publication = snapshotPublisher.publish(
            candidate,
            snapshot,
            { dev: String(expectedSource.identity.dev), ino: String(expectedSource.identity.ino) },
            expectedSource.bytes,
            expectedSource.entries
        );
        if (publication === undefined) {
            throw new Error('release proof snapshot publisher returned no identity receipt');
        }
        const snapshotIdentity = internalDirectoryIdentity(publication.identity);
        bindSnapshotIdentity(snapshotIdentity);
        const copied = validateDirectorySnapshot(snapshot, fileReader, 'release proof publication snapshot');
        if (
            !sameDirectoryIdentity(copied.identity, snapshotIdentity) ||
            !sameDirectoryBytes(copied.bytes, expectedSource.bytes) ||
            !sameDirectoryEntryShape(copied.entries, expectedSource.entries) ||
            !sameValue(copied.entries, publication.entries)
        ) {
            throw new Error('release proof publication snapshot differs from the pre-gate validated candidate');
        }
        return copied;
    } finally {
        snapshotPublisher.dispose();
    }
}

function stringMap(value: unknown, label: string, errors: string[]): Record<string, string> {
    if (!isRecord(value)) {
        errors.push(`${label} must be an object`);
        return {};
    }
    const result: Record<string, string> = {};
    for (const [key, hash] of Object.entries(value)) {
        if (safeRelativePath(key, `${label} path`, errors) === undefined) {
            continue;
        }
        if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/u.test(hash)) {
            errors.push(`${label}.${key} must be a lowercase SHA-256 digest`);
        } else {
            result[key] = hash;
        }
    }
    return result;
}

function isConcreteInventoryFilePath(path: string): boolean {
    if (path.includes('\\') || path.includes('\0') || path.endsWith('/') || /[*?[\]{}]/u.test(path)) {
        return false;
    }
    const normalized = posix.normalize(path);
    return (
        !isAbsolute(path) &&
        normalized === path &&
        path !== '.' &&
        !path.startsWith('../') &&
        !path.includes('/../') &&
        !path.endsWith('/..')
    );
}

function webLlmRequiredLegalFilesFromInventory(inventory: ReleaseInventory): string[] {
    const surface = inventory.surfaces.find((entry) => entry.id === WEBLLM_SURFACE_ID);
    if (surface === undefined) {
        throw new Error(`release inventory is missing ${WEBLLM_SURFACE_ID} surface`);
    }
    const required = [
        ...new Set(
            surface.paths
                .filter((path) => path.startsWith(PUBLIC_LEGAL_PREFIX) && isConcreteInventoryFilePath(path))
                .map((path) => `${PACKAGED_LEGAL_PREFIX}${path.slice(PUBLIC_LEGAL_PREFIX.length)}`)
        ),
    ].sort();
    if (required.length === 0) {
        throw new Error(`release inventory ${WEBLLM_SURFACE_ID} surface declares no concrete public/legal files`);
    }
    return required;
}

export function webLlmRequiredLegalFiles(root: string): string[] {
    return webLlmRequiredLegalFilesFromInventory(readReleaseInventory(root));
}

function validateWebLlmLegalFiles(
    root: string,
    inventory: ReleaseInventory,
    packagedFiles: Record<string, string>,
    label: string,
    errors: string[]
): void {
    let requiredFiles: string[];
    try {
        requiredFiles = webLlmRequiredLegalFilesFromInventory(inventory);
    } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
        return;
    }
    for (const required of requiredFiles) {
        const sourcePath = resolve(root, 'public', ...required.split('/'));
        const sourceDigest = sha256ContainedRegularFile(root, sourcePath);
        if (sourceDigest === undefined || packagedFiles[required] !== sourceDigest) {
            errors.push(`${label} WebLLM legal file ${required} is missing or drifted`);
        }
    }
}

function verifyFileMap(
    directory: string,
    recorded: Record<string, string>,
    label: string,
    errors: string[],
    budget: CandidateSnapshotBudget,
    fileReader: ReleaseProofFileReader,
    excluded: readonly string[] = []
): Record<string, string> {
    const actual = listFiles(directory, label, errors).filter((path) => !excluded.includes(path));
    const recordedPaths = Object.keys(recorded).sort();
    const verified: Record<string, string> = {};
    if (!sameValue(actual, recordedPaths)) {
        errors.push(`${label}: file census mismatch`);
    }
    for (const path of recordedPaths) {
        const absolute = resolve(directory, ...path.split('/'));
        if (!existsSync(absolute)) {
            errors.push(`${label}: missing ${path}`);
            continue;
        }
        let actualHash: string | undefined;
        try {
            actualHash = sha256CandidateFile(directory, absolute, budget, fileReader);
        } catch (error) {
            if (error instanceof FileReadLimitError) {
                errors.push(
                    error.kind === 'aggregate'
                        ? `${label}: cumulative candidate snapshot byte limit exceeded (${String(budget.limit)} bytes)`
                        : `${label}: file exceeds the candidate file-size limit for ${path}`
                );
                continue;
            }
            throw error;
        }
        if (actualHash === undefined) {
            errors.push(`${label}: missing or unsafe ${path}`);
        } else {
            verified[path] = actualHash;
            if (actualHash !== recorded[path]) {
                errors.push(`${label}: digest mismatch for ${path}`);
            }
        }
    }
    return verified;
}

function fileMap(directory: string): Record<string, string> {
    const errors: string[] = [];
    const result: Record<string, string> = {};
    for (const path of listFiles(directory, 'contents', errors)) {
        const absolute = resolve(directory, ...path.split('/'));
        result[path] = sha256File(absolute);
    }
    if (errors.length > 0) {
        throw new Error(errors.join('\n'));
    }
    return result;
}

function rendererFileMap(directory: string): Record<string, string> {
    return Object.fromEntries(
        Object.entries(fileMap(directory))
            .filter(([path]) => !path.endsWith('.map'))
            .sort(([left], [right]) => left.localeCompare(right))
    );
}

function readJsonForValidation(
    root: string,
    path: string,
    label: string,
    errors: string[],
    fileReader: ReleaseProofFileReader = releaseProofFileReader,
    budget?: CandidateSnapshotBudget
): JsonRecord | undefined {
    try {
        const value = readJson(root, path, fileReader, budget);
        if (!isRecord(value)) {
            errors.push(`${label}: JSON root must be an object`);
            return undefined;
        }
        return value;
    } catch (error) {
        errors.push(`${label}: malformed JSON (${error instanceof Error ? error.message : String(error)})`);
        return undefined;
    }
}

type ArchiveEntry = {
    path: string;
    type: 'file' | 'directory' | 'symlink';
    expandedBytes: number;
    mode: number;
};

type ArchiveLimits = {
    entries: number;
    pathDepth: number;
    entryBytes: number;
    expandedBytes: number;
    candidateFileBytes: number;
};

type ZipArchiveRead = {
    entries: ArchiveEntry[];
    hashes: Map<string, string>;
    linkTargets: Map<string, Buffer>;
};

type SourceArchiveCapture = {
    blobs: Map<string, Buffer>;
    files: Map<string, Buffer>;
    retain: (path: string) => boolean;
    remainingBytes: number;
};

function archiveLimitError(message: string): Error {
    return new Error(`release archive limit exceeded: ${message}`);
}

function validateArchiveEntryBounds(
    entries: readonly ArchiveEntry[],
    label: string,
    errors: string[],
    limits: ArchiveLimits = RELEASE_PROOF_ARCHIVE_LIMITS
): void {
    if (entries.length === 0) {
        errors.push(`${label} is empty`);
        return;
    }
    if (entries.length > limits.entries) {
        errors.push(`${label} exceeds the entry count limit`);
    }
    let total = 0;
    for (const entry of entries) {
        const depth = entry.path.split('/').filter(Boolean).length;
        if (depth > limits.pathDepth) {
            errors.push(`${label} contains a path exceeding the depth limit`);
        }
        if (entry.expandedBytes > limits.entryBytes) {
            errors.push(`${label} contains an entry exceeding the expanded-size limit`);
        }
        total += entry.expandedBytes;
        if (total > limits.expandedBytes) {
            errors.push(`${label} exceeds the aggregate expanded-size limit`);
            break;
        }
    }
}

function normalizedArchivePath(path: string): string {
    return path.replace(/^\.\//u, '').replace(/\/$/u, '');
}

function archivePathIsUnsafe(path: string): boolean {
    return path.startsWith('/') || path.includes('\\') || path.split('/').includes('..');
}

function archivePathContainsGitMetadata(path: string): boolean {
    return path.split('/').some((segment) => segment.toLowerCase() === '.git');
}

async function streamTarArchive(
    path: string,
    destination?: string,
    limits: ArchiveLimits = RELEASE_PROOF_ARCHIVE_LIMITS,
    source?: SourceArchiveCapture
): Promise<ArchiveEntry[]> {
    const entries: ArchiveEntry[] = [];
    let total = 0;
    const destinationIdentity = destination === undefined ? undefined : directoryIdentity(destination);
    try {
        await readGzipTar(path, Math.min(RELEASE_PROOF_TYPE_LIMITS.jsonBytes, limits.entryBytes), async (entry) => {
            let type: ArchiveEntry['type'];
            if (entry.type === 'File') {
                type = 'file';
            } else if (entry.type === 'Directory') {
                type = 'directory';
            } else if (entry.type === 'SymbolicLink' && source !== undefined) {
                type = 'symlink';
                const target = entry.linkpath;
                if (entry.size !== 0 || target === undefined || target === '' || /[\0\uFFFD]/u.test(target)) {
                    throw new Error('invalid Git archive symbolic link');
                }
                // Git records the link target as a blob. The verifier never creates or follows the link.
                const bytes = Buffer.from(target);
                source.blobs.set(
                    normalizedArchivePath(entry.path),
                    gitObjectHasher('blob', bytes.length).update(bytes).digest()
                );
            } else {
                throw new Error(`unsupported TAR entry metadata: ${entry.type}`);
            }
            const archivePath = normalizedArchivePath(entry.path);
            if (
                source !== undefined &&
                entry.path !== archivePath &&
                (type !== 'directory' || entry.path !== `${archivePath}/`)
            ) {
                throw new Error('archive contains a non-canonical Git path');
            }
            if (archivePath.split('/').filter(Boolean).length > limits.pathDepth) {
                throw archiveLimitError('a path exceeds the depth limit');
            }
            if (
                destination !== undefined &&
                (archivePathIsUnsafe(archivePath) || archivePathContainsGitMetadata(archivePath))
            ) {
                throw new Error('TAR entry path is unsafe for extraction');
            }
            if (entry.size > limits.entryBytes) {
                throw archiveLimitError('an entry exceeds the expanded-size limit');
            }
            entries.push({ path: archivePath, type, expandedBytes: entry.size, mode: entry.mode ?? 0 });
            if (entries.length > limits.entries) {
                throw archiveLimitError('entry count exceeds the limit');
            }
            const blob = source !== undefined && type === 'file' ? gitObjectHasher('blob', entry.size) : undefined;
            const retained = source !== undefined && type === 'file' && source.retain(archivePath) ? source : undefined;
            const retainedChunks: Buffer[] = [];
            if (retained !== undefined) {
                if (entry.size > RELEASE_PROOF_TYPE_LIMITS.buildInputBytes || entry.size > retained.remainingBytes) {
                    throw archiveLimitError('retained Git evidence exceeds the byte limit');
                }
                retained.remainingBytes -= entry.size;
            }
            let actualBytes = 0;
            let output: number | undefined;
            let outputPath: string | undefined;
            if (destination !== undefined && archivePath.length > 0) {
                outputPath = resolve(destination, ...archivePath.split('/'));
                if (!isContained(destination, outputPath)) {
                    throw new Error('TAR entry path escapes the extraction root');
                }
                if (type === 'directory') {
                    mkdirSync(outputPath, { recursive: true });
                } else {
                    mkdirSync(dirname(outputPath), { recursive: true });
                    output = openSync(outputPath, 'w', entry.mode ?? 0o644);
                }
            }
            try {
                for await (const chunk of entry.body) {
                    actualBytes += chunk.length;
                    total += chunk.length;
                    if (actualBytes > limits.entryBytes) {
                        throw archiveLimitError('an entry exceeds the actual expanded-size limit');
                    }
                    if (total > limits.expandedBytes) {
                        throw archiveLimitError('actual aggregate expanded bytes exceed the limit');
                    }
                    if (output !== undefined) {
                        writeSync(output, chunk);
                    }
                    blob?.update(chunk);
                    if (retained !== undefined) {
                        retainedChunks.push(Buffer.from(chunk));
                    }
                }
                if (actualBytes !== entry.size) {
                    throw new Error('TAR entry expanded bytes do not match its header');
                }
            } finally {
                if (output !== undefined) {
                    closeSync(output);
                }
            }
            if (type === 'file' && outputPath !== undefined) {
                chmodSync(outputPath, (entry.mode ?? 0o644) & 0o777);
            }
            if (blob !== undefined) {
                source?.blobs.set(archivePath, blob.digest());
            }
            retained?.files.set(archivePath, Buffer.concat(retainedChunks, actualBytes));
        });
        return entries.filter((entry) => entry.path.length > 0);
    } catch (error) {
        if (destination !== undefined) {
            throwAfterOwnedPathCleanup(
                error,
                removeOwnedPath(destination, destinationIdentity),
                'TAR extraction destination'
            );
        }
        throw error;
    }
}

async function tarEntries(path: string, errors: string[], source?: SourceArchiveCapture): Promise<ArchiveEntry[]> {
    try {
        return await streamTarArchive(path, undefined, RELEASE_PROOF_ARCHIVE_LIMITS, source);
    } catch (error) {
        errors.push(
            error instanceof Error ? `tar archive is unreadable: ${error.message}` : 'tar archive is unreadable'
        );
        return [];
    }
}

function readZipBuffer(descriptor: number, length: number, position: number): Buffer | undefined {
    const value = Buffer.alloc(length);
    return readSync(descriptor, value, 0, length, position) === length ? value : undefined;
}

function zipEntries(
    path: string,
    errors: string[],
    limits: ArchiveLimits = RELEASE_PROOF_ARCHIVE_LIMITS
): ArchiveEntry[] {
    let descriptor: number | undefined;
    try {
        const size = statSync(path).size;
        if (size > limits.candidateFileBytes) {
            errors.push('zip archive exceeds the candidate file-size limit');
            return [];
        }
        descriptor = openSync(path, 'r');
        const tailLength = Math.min(size, 65_557);
        const tail = readZipBuffer(descriptor, tailLength, size - tailLength);
        if (tail === undefined) {
            throw new Error('end of central directory is truncated');
        }
        let endOffset = -1;
        for (let offset = tail.length - 22; offset >= 0; offset -= 1) {
            if (tail.readUInt32LE(offset) === 0x06054b50) {
                endOffset = offset;
                break;
            }
        }
        if (endOffset === -1 || tail.readUInt16LE(endOffset + 20) !== tail.length - endOffset - 22) {
            throw new Error('end of central directory is invalid');
        }
        const disk = tail.readUInt16LE(endOffset + 4);
        const centralDisk = tail.readUInt16LE(endOffset + 6);
        const entriesOnDisk = tail.readUInt16LE(endOffset + 8);
        const entryCount = tail.readUInt16LE(endOffset + 10);
        const centralBytes = tail.readUInt32LE(endOffset + 12);
        const centralOffset = tail.readUInt32LE(endOffset + 16);
        if (
            disk !== 0 ||
            centralDisk !== 0 ||
            entriesOnDisk !== entryCount ||
            entryCount === 0xffff ||
            centralBytes === 0xffffffff ||
            centralOffset === 0xffffffff
        ) {
            throw new Error('ZIP64 and multi-disk metadata are unsupported');
        }
        if (entryCount > limits.entries) {
            throw archiveLimitError('entry count exceeds the limit');
        }
        if (
            centralBytes > limits.entries * 4096 ||
            centralOffset + centralBytes > size ||
            centralOffset + centralBytes > size - tailLength + endOffset
        ) {
            throw new Error('central directory is outside the archive bounds');
        }
        const entries: ArchiveEntry[] = [];
        let position = centralOffset;
        let total = 0;
        for (let index = 0; index < entryCount; index += 1) {
            const header = readZipBuffer(descriptor, 46, position);
            if (header === undefined || header.readUInt32LE(0) !== 0x02014b50) {
                throw new Error('central directory entry is truncated');
            }
            const flags = header.readUInt16LE(8);
            const method = header.readUInt16LE(10);
            const expandedBytes = header.readUInt32LE(24);
            const pathLength = header.readUInt16LE(28);
            const extraLength = header.readUInt16LE(30);
            const commentLength = header.readUInt16LE(32);
            const madeBy = header.readUInt16LE(4) >> 8;
            const attributes = header.readUInt32LE(38);
            const entryLength = 46 + pathLength + extraLength + commentLength;
            if (
                pathLength === 0 ||
                position + entryLength > centralOffset + centralBytes ||
                flags & 0x1 ||
                (method !== 0 && method !== 8) ||
                expandedBytes === 0xffffffff
            ) {
                throw new Error('unsupported ZIP entry metadata');
            }
            const bytes = readZipBuffer(descriptor, pathLength, position + 46);
            if (
                bytes === undefined ||
                bytes.includes(0) ||
                ((flags & 0x800) === 0 && bytes.some((value) => value > 0x7f))
            ) {
                throw new Error('unsupported ZIP entry filename metadata');
            }
            const rawPath = bytes.toString('utf8');
            const archivePath = rawPath.replace(/^\.\//u, '').replace(/\/$/u, '');
            const mode = attributes >>> 16;
            const modeType = mode & 0o170000;
            let type: ArchiveEntry['type'] | undefined;
            if (madeBy === 3 && modeType === 0o120000) {
                type = 'symlink';
            } else if (madeBy === 3 && modeType !== 0 && modeType !== 0o100000 && modeType !== 0o040000) {
                type = undefined;
            } else if (modeType === 0o040000 || rawPath.endsWith('/')) {
                type = 'directory';
            } else {
                type = 'file';
            }
            if (type === undefined) {
                throw new Error('unsupported ZIP entry metadata');
            }
            if (expandedBytes > limits.entryBytes) {
                throw archiveLimitError('an entry exceeds the expanded-size limit');
            }
            total += expandedBytes;
            if (total > limits.expandedBytes) {
                throw archiveLimitError('aggregate expanded bytes exceed the limit');
            }
            entries.push({ path: archivePath, type, expandedBytes, mode: mode & 0o777 });
            position += entryLength;
        }
        if (position !== centralOffset + centralBytes) {
            throw new Error('central directory contains trailing metadata');
        }
        return entries.filter((entry) => entry.path.length > 0);
    } catch (error) {
        errors.push(
            error instanceof Error ? `zip archive is unreadable: ${error.message}` : 'zip archive is unreadable'
        );
        return [];
    } finally {
        if (descriptor !== undefined) {
            closeSync(descriptor);
        }
    }
}

function streamZipArchive(
    archive: string,
    declaredEntries: readonly ArchiveEntry[],
    options: {
        destination?: string;
        hashFiles?: boolean;
        rejectGitMetadata?: boolean;
        limits?: ArchiveLimits;
    } = {}
): ZipArchiveRead {
    const limits = options.limits ?? RELEASE_PROOF_ARCHIVE_LIMITS;
    const declaredByPath = new Map(declaredEntries.map((entry) => [entry.path, entry]));
    const entries: ArchiveEntry[] = [];
    const hashes = new Map<string, string>();
    const linkTargets = new Map<string, Buffer>();
    const seen = new Set<string>();
    const outputs = new Set<number>();
    const destinationIdentity = options.destination === undefined ? undefined : directoryIdentity(options.destination);
    let aggregateBytes = 0;
    let failure: Error | undefined;
    try {
        const unzip = new Unzip((file) => {
            if (failure !== undefined) {
                file.terminate();
                return;
            }
            try {
                const path = normalizedArchivePath(file.name);
                const declared = declaredByPath.get(path);
                if (path.length === 0 || archivePathIsUnsafe(path)) {
                    throw new Error('ZIP local entry path is unsafe');
                }
                if (options.rejectGitMetadata === true && archivePathContainsGitMetadata(path)) {
                    throw new Error('ZIP local entry contains repository metadata');
                }
                if (path.split('/').length > limits.pathDepth) {
                    throw archiveLimitError('an actual path exceeds the depth limit');
                }
                if (declared === undefined || seen.has(path)) {
                    throw new Error('ZIP local entries do not match the central directory');
                }
                if ((file.name.endsWith('/') ? 'directory' : declared.type) !== declared.type) {
                    throw new Error('ZIP local entry type does not match the central directory');
                }
                seen.add(path);
                if (seen.size > limits.entries) {
                    throw archiveLimitError('actual entry count exceeds the limit');
                }
                const hash = options.hashFiles === true && declared.type === 'file' ? createHash('sha256') : undefined;
                const targetChunks: Buffer[] = [];
                let actualBytes = 0;
                let output: number | undefined;
                let outputPath: string | undefined;
                if (options.destination !== undefined) {
                    outputPath = resolve(options.destination, ...path.split('/'));
                    if (!isContained(options.destination, outputPath)) {
                        throw new Error('ZIP entry escapes the extraction root');
                    }
                    if (declared.type === 'directory') {
                        mkdirSync(outputPath, { recursive: true });
                    } else if (declared.type === 'file') {
                        mkdirSync(dirname(outputPath), { recursive: true });
                        output = openSync(outputPath, 'w', declared.mode === 0 ? 0o644 : declared.mode);
                        outputs.add(output);
                    }
                }
                file.ondata = (error, data, final) => {
                    if (failure !== undefined) {
                        return;
                    }
                    try {
                        if (error !== null) {
                            throw error;
                        }
                        actualBytes += data.length;
                        aggregateBytes += data.length;
                        if (actualBytes > limits.entryBytes) {
                            throw archiveLimitError('an entry exceeds the actual expanded-size limit');
                        }
                        if (aggregateBytes > limits.expandedBytes) {
                            throw archiveLimitError('actual aggregate expanded bytes exceed the limit');
                        }
                        if (declared.type === 'directory' && data.length > 0) {
                            throw new Error('ZIP directory entry contains data');
                        }
                        hash?.update(data);
                        if (declared.type === 'symlink' && data.length > 0) {
                            if (actualBytes > 8192) {
                                throw archiveLimitError('a symbolic link target exceeds the limit');
                            }
                            targetChunks.push(Buffer.from(data));
                        }
                        if (output !== undefined && data.length > 0) {
                            writeSync(output, data);
                        }
                        if (!final) {
                            return;
                        }
                        if (
                            actualBytes !== declared.expandedBytes ||
                            (file.originalSize !== undefined && actualBytes !== file.originalSize)
                        ) {
                            throw new Error('ZIP entry expanded bytes do not match its declarations');
                        }
                        if (output !== undefined) {
                            closeSync(output);
                            outputs.delete(output);
                            if (outputPath !== undefined) {
                                chmodSync(outputPath, declared.mode === 0 ? 0o644 : declared.mode);
                            }
                        }
                        entries.push({ ...declared, expandedBytes: actualBytes });
                        if (hash !== undefined) {
                            hashes.set(path, hash.digest('hex'));
                        }
                        if (declared.type === 'symlink') {
                            linkTargets.set(path, Buffer.concat(targetChunks, actualBytes));
                        }
                    } catch (error) {
                        failure = error instanceof Error ? error : new Error(String(error));
                        file.terminate();
                    }
                };
                file.start();
            } catch (error) {
                failure = error instanceof Error ? error : new Error(String(error));
                file.terminate();
            }
        });
        unzip.register(UnzipInflate);
        const descriptor = openSync(archive, 'r');
        try {
            const size = statSync(archive).size;
            let position = 0;
            while (position < size) {
                const chunk = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, size - position));
                const bytesRead = readSync(descriptor, chunk, 0, chunk.length, position);
                if (bytesRead === 0) {
                    throw new Error('ZIP archive is truncated');
                }
                unzip.push(chunk.subarray(0, bytesRead), position + bytesRead === size);
                if (failure !== undefined) {
                    throw failure;
                }
                position += bytesRead;
            }
        } finally {
            closeSync(descriptor);
        }
        if (failure !== undefined) {
            throw failure;
        }
        if (seen.size !== declaredEntries.length || entries.length !== declaredEntries.length) {
            throw new Error('ZIP local entries do not match the central directory');
        }
        return { entries, hashes, linkTargets };
    } catch (error) {
        if (options.destination !== undefined) {
            throwAfterOwnedPathCleanup(
                error,
                removeOwnedPath(options.destination, destinationIdentity),
                'ZIP extraction destination'
            );
        }
        throw error;
    } finally {
        for (const output of outputs) {
            closeSync(output);
        }
    }
}

function validateArchivePaths(
    entries: readonly ArchiveEntry[],
    label: string,
    errors: string[],
    rejectGitMetadata = false
): void {
    validateArchiveEntryBounds(entries, label, errors);
    const paths = entries.map((entry) => entry.path);
    if (paths.some(archivePathIsUnsafe)) {
        errors.push(`${label} contains an unsafe path`);
    }
    if (rejectGitMetadata && paths.some(archivePathContainsGitMetadata)) {
        errors.push(`${label} contains repository metadata`);
    }
    if (new Set(paths).size !== paths.length) {
        errors.push(`${label} contains duplicate paths`);
    }
}

function archiveHasPath(entries: readonly ArchiveEntry[], required: string): boolean {
    return entries.some((entry) => entry.path === required || entry.path.endsWith(`/${required}`));
}

function validateZipLinks(
    entries: readonly ArchiveEntry[],
    targets: ReadonlyMap<string, Buffer>,
    label: string,
    allowContainedLinks: boolean,
    errors: string[]
): void {
    const links = new Map<string, string>();
    for (const entry of entries) {
        if (entry.type !== 'symlink') {
            continue;
        }
        if (!allowContainedLinks) {
            errors.push(`${label} contains a symbolic link: ${entry.path}`);
            continue;
        }
        const targetBytes = targets.get(entry.path);
        const target = targetBytes?.toString('utf8');
        if (
            target === undefined ||
            target.length === 0 ||
            target.includes('\0') ||
            target.includes('\\') ||
            posix.isAbsolute(target)
        ) {
            errors.push(`${label} symbolic link ${entry.path} has an unsafe target`);
            continue;
        }
        const resolved = posix.normalize(posix.join(posix.dirname(entry.path), target));
        if (resolved === '..' || resolved.startsWith('../')) {
            errors.push(`${label} symbolic link ${entry.path} escapes the package`);
            continue;
        }
        links.set(entry.path, resolved);
    }
    for (const entry of links.keys()) {
        const visited = new Set<string>([entry]);
        let target = links.get(entry);
        while (target !== undefined && links.has(target)) {
            if (visited.has(target)) {
                errors.push(`${label} symbolic link ${entry} forms a cycle`);
                break;
            }
            visited.add(target);
            target = links.get(target);
        }
    }
}

function materializeZipLinks(destination: string, targets: ReadonlyMap<string, Buffer>): void {
    for (const [path, targetBytes] of targets) {
        const output = resolve(destination, ...path.split('/'));
        mkdirSync(dirname(output), { recursive: true });
        symlinkSync(targetBytes.toString('utf8'), output);
    }
}

async function extractTarArchive(path: string, destination: string): Promise<void> {
    try {
        await streamTarArchive(path, destination);
    } catch {
        throw new Error('tar archive extraction failed');
    }
}

function validateExtractedPackage(root: string, errors: string[]): void {
    listFiles(root, 'desktop extracted package', errors, true);
}

function commitTree(
    commitObject: Buffer,
    expectedRevision: string,
    label: string,
    errors: string[]
): string | undefined {
    if (gitObjectId('commit', commitObject) !== expectedRevision) {
        errors.push(`${label} commit object does not match the pinned revision`);
        return undefined;
    }
    const match = /^tree ([0-9a-f]{40})$/mu.exec(commitObject.toString('utf8'));
    if (match === null) {
        errors.push(`${label} commit object has no tree`);
        return undefined;
    }
    return match[1];
}

function hashSourceArchiveTree(
    entries: readonly ArchiveEntry[],
    blobs: ReadonlyMap<string, Buffer>,
    prefix: string
): string {
    const directories = new Map<string, ArchiveEntry[]>();
    for (const entry of entries) {
        if (
            /[\0\uFFFD]/u.test(entry.path) ||
            entry.path.split('/').some((segment) => segment === '' || segment === '.')
        ) {
            throw new Error('archive contains a non-canonical Git path');
        }
        if (entry.type === 'directory') {
            directories.set(entry.path, []);
        }
    }
    for (const entry of entries) {
        if (entry.path === prefix) {
            continue;
        }
        const directory = directories.get(posix.dirname(entry.path));
        if (directory === undefined) {
            throw new Error('archive member has no directory parent');
        }
        directory.push(entry);
    }
    const hashDirectory = (path: string): Buffer => {
        const children = directories.get(path);
        if (children === undefined || children.length === 0) {
            throw new Error('archive contains a missing or empty Git tree');
        }
        const items = children.map((entry) => {
            const name = posix.basename(entry.path);
            if (entry.type === 'directory') {
                // Git compares tree names as if a slash follows the basename.
                return {
                    sortKey: Buffer.from(`${name}/`),
                    header: Buffer.from(`40000 ${name}\0`),
                    digest: hashDirectory(entry.path),
                };
            }
            const digest = blobs.get(entry.path);
            if (digest === undefined) {
                throw new Error('archive entry has no Git blob');
            }
            const mode = entry.type === 'symlink' ? '120000' : (entry.mode & 0o100) === 0 ? '100644' : '100755';
            return { sortKey: Buffer.from(name), header: Buffer.from(`${mode} ${name}\0`), digest };
        });
        items.sort((left, right) => Buffer.compare(left.sortKey, right.sortKey));
        const value = Buffer.concat(items.flatMap(({ header, digest }) => [header, digest]));
        return gitObjectHasher('tree', value.length).update(value).digest();
    };
    return hashDirectory(prefix).toString('hex');
}

async function validateGitArchive(
    archive: string,
    commitObject: Buffer,
    expectedRevision: string,
    prefixName: string,
    requiredPaths: readonly string[],
    label: string,
    errors: string[],
    source?: SourceArchiveCapture
): Promise<string | undefined> {
    const errorCount = errors.length;
    const entries = await tarEntries(archive, errors, source);
    validateArchivePaths(entries, `${label} archive`, errors, true);
    const prefix = `${prefixName}-${expectedRevision}`;
    if (entries.some((entry) => entry.path !== prefix && !entry.path.startsWith(`${prefix}/`))) {
        errors.push(`${label} archive is not revision-rooted`);
    }
    for (const required of requiredPaths) {
        if (
            !entries.some(
                (entry) => entry.path === `${prefix}/${required}` && (source === undefined || entry.type === 'file')
            )
        ) {
            errors.push(`${label} archive is missing ${required}`);
        }
    }
    const expectedTree = commitTree(commitObject, expectedRevision, label, errors);
    if (errors.length > errorCount || entries.length === 0 || expectedTree === undefined) {
        return;
    }
    if (source !== undefined) {
        try {
            if (hashSourceArchiveTree(entries, source.blobs, prefix) === expectedTree) {
                return expectedTree;
            }
            errors.push(`${label} archive contents do not match the pinned commit tree`);
        } catch (error) {
            errors.push(
                `${label} archive tree could not be verified: ${error instanceof Error ? error.message : String(error)}`
            );
        }
        return undefined;
    }

    const temporary = mkdtempSync(join(tmpdir(), 'sourdaw-release-tree-'));
    const temporaryIdentity = directoryIdentity(temporary);
    try {
        await extractTarArchive(archive, temporary);
        const sourceRoot = join(temporary, prefix);
        if (
            !existsSync(sourceRoot) ||
            !lstatSync(sourceRoot).isDirectory() ||
            containedRealPath(temporary, sourceRoot, `${label} archive root`, errors) === undefined
        ) {
            errors.push(`${label} archive root is missing or unsafe`);
            return;
        }
        const template = join(temporary, 'git-template');
        const gitWorkspace = join(temporary, 'git-workspace');
        const globalConfig = join(temporary, 'gitconfig');
        mkdirSync(template);
        mkdirSync(gitWorkspace);
        writeFileSync(globalConfig, '');
        const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
        const gitOptions = {
            cwd: temporary,
            env: { ...environment, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' },
            stdio: 'ignore' as const,
        };
        execFileSync('git', ['init', '--quiet', `--template=${template}`, gitWorkspace], gitOptions);
        const gitDirectory = join(gitWorkspace, '.git');
        const gitConfig = [
            `--git-dir=${gitDirectory}`,
            `--work-tree=${sourceRoot}`,
            '-c',
            `core.hooksPath=${devNull}`,
            '-c',
            'core.autocrlf=false',
            '-c',
            'core.bare=false',
        ];
        execFileSync('git', [...gitConfig, 'add', '-f', '--all'], gitOptions);
        const actualTree = execFileSync('git', [...gitConfig, 'write-tree'], {
            ...gitOptions,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        if (actualTree !== expectedTree) {
            errors.push(`${label} archive contents do not match the pinned commit tree`);
        }
    } catch {
        errors.push(`${label} archive tree could not be verified`);
    } finally {
        assertOwnedPathCleanup(removeOwnedPath(temporary, temporaryIdentity), 'Git archive verification directory');
    }
}

function archiveFileBytes(archive: string, prefix: string, path: string): Buffer | undefined {
    try {
        return execFileSync('tar', ['-xOzf', archive, `${prefix}/${path}`], {
            maxBuffer: RELEASE_PROOF_TYPE_LIMITS.buildInputBytes,
        });
    } catch {
        return undefined;
    }
}

async function validateSourceManifest(
    candidate: string,
    proof: JsonRecord,
    expectedRevision: string,
    errors: string[],
    snapshotRoot: string,
    snapshotBudget: CandidateSnapshotBudget,
    fileReader: ReleaseProofFileReader
): Promise<void> {
    const source = requiredRecord(proof, 'source', 'release proof', errors);
    if (source === undefined) {
        return;
    }
    const manifestPath = verifyFileHash(
        candidate,
        source.manifestPath,
        source.manifestSha256,
        'source manifest',
        RELEASE_PROOF_TYPE_LIMITS.jsonBytes,
        errors,
        snapshotRoot,
        snapshotBudget,
        fileReader
    );
    const archive = verifyFileHash(
        candidate,
        source.archivePath,
        source.archiveSha256,
        'source archive',
        RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes,
        errors,
        snapshotRoot,
        snapshotBudget,
        fileReader
    );
    const commitPath = verifyFileHash(
        candidate,
        source.commitPath,
        source.commitSha256,
        'source commit object',
        RELEASE_PROOF_TYPE_LIMITS.commitObjectBytes,
        errors,
        snapshotRoot,
        snapshotBudget,
        fileReader
    );
    const commitObject =
        commitPath === undefined
            ? undefined
            : readCommitObject(snapshotRoot, commitPath.snapshotPath, 'source', errors);
    if (archive !== undefined && commitObject !== undefined) {
        await validateGitArchive(
            archive.snapshotPath,
            commitObject,
            expectedRevision,
            'sourdaw',
            SOURCE_REQUIRED_PATHS,
            'source',
            errors
        );
    }
    if (manifestPath === undefined) {
        return;
    }
    const manifest = readJsonForValidation(snapshotRoot, manifestPath.snapshotPath, 'source manifest', errors);
    if (manifest === undefined) {
        return;
    }
    const tree = commitObject === undefined ? undefined : commitTree(commitObject, expectedRevision, 'source', errors);
    if (manifest.schemaVersion !== SCHEMA_VERSION || manifest.artifact !== 'source') {
        errors.push('source manifest identity drifted');
    }
    if (manifest.sourceRevision !== expectedRevision || manifest.commitSha1 !== expectedRevision) {
        errors.push('source manifest revision does not match candidate revision');
    }
    if (
        manifest.archiveSha256 !== source.archiveSha256 ||
        manifest.commitObjectSha256 !== source.commitSha256 ||
        (tree !== undefined && manifest.treeSha1 !== tree)
    ) {
        errors.push('source manifest provenance does not match release proof');
    }
}

function validateWebArchive(path: string, errors: string[]): ZipArchiveRead | undefined {
    const errorCount = errors.length;
    const entries = zipEntries(path, errors);
    validateArchivePaths(entries, 'web archive', errors);
    if (errors.length !== errorCount) {
        return undefined;
    }
    let archive: ZipArchiveRead;
    try {
        archive = streamZipArchive(path, entries, { hashFiles: true });
    } catch (error) {
        errors.push(
            error instanceof Error ? `zip archive is unreadable: ${error.message}` : 'zip archive is unreadable'
        );
        return undefined;
    }
    validateZipLinks(archive.entries, archive.linkTargets, 'web archive', false, errors);
    for (const required of ['index.html', 'web-artifact-manifest.json']) {
        if (!archiveHasPath(archive.entries, required)) {
            errors.push(`web archive is missing ${required}`);
        }
    }
    if (!archive.entries.some((entry) => entry.path.startsWith('assets/') || entry.path.includes('/assets/'))) {
        errors.push('web archive is missing assets');
    }
    return errors.length === errorCount ? archive : undefined;
}

function validateWebManifest(
    root: string,
    candidate: string,
    proof: JsonRecord,
    expectedRevision: string,
    errors: string[],
    releaseInventory: ReleaseInventory,
    snapshotRoot: string,
    snapshotBudget: CandidateSnapshotBudget,
    fileReader: ReleaseProofFileReader
): Record<string, string> | undefined {
    const web = requiredRecord(proof, 'web', 'release proof', errors);
    if (web === undefined) {
        return undefined;
    }
    const manifestPath = verifyFileHash(
        candidate,
        web.manifestPath,
        web.manifestSha256,
        'web manifest',
        RELEASE_PROOF_TYPE_LIMITS.jsonBytes,
        errors,
        snapshotRoot,
        snapshotBudget,
        fileReader
    );
    const archivePath = verifyFileHash(
        candidate,
        web.archivePath,
        web.archiveSha256,
        'web archive',
        RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes,
        errors,
        snapshotRoot,
        snapshotBudget,
        fileReader
    );
    const contentsPath = candidatePath(candidate, web.contentsPath, 'web.contentsPath', errors);
    const archive = archivePath === undefined ? undefined : validateWebArchive(archivePath.snapshotPath, errors);
    if (contentsPath === undefined || manifestPath === undefined) {
        return undefined;
    }
    const manifest = readJsonForValidation(snapshotRoot, manifestPath.snapshotPath, 'web manifest', errors);
    if (manifest === undefined) {
        return undefined;
    }
    if (manifest.schemaVersion !== SCHEMA_VERSION || manifest.artifact !== 'web') {
        errors.push('web manifest identity drifted');
    }
    if (manifest.sourceRevision !== expectedRevision) {
        errors.push('web manifest revision does not match candidate revision');
    }
    if (manifest.buildCommand !== 'pnpm build') {
        errors.push('web manifest build command drifted');
    }
    const files = stringMap(manifest.files, 'web manifest.files', errors);
    const verifiedFiles = verifyFileMap(contentsPath, files, 'web contents', errors, snapshotBudget, fileReader, [
        'web-artifact-manifest.json',
    ]);
    if (!Object.hasOwn(files, 'index.html') || !Object.keys(files).some((path) => path.startsWith('assets/'))) {
        errors.push('web contents is missing the required application entry or assets');
    }
    for (const required of WEB_REQUIRED_FILES) {
        if (!Object.hasOwn(files, required)) {
            errors.push(`web contents is missing ${required}`);
        }
        const sourcePath = resolve(root, 'public', required);
        const sourceDigest = sha256ContainedRegularFile(root, sourcePath);
        if (sourceDigest === undefined || sourceDigest !== verifiedFiles[required]) {
            errors.push(`web legal file ${required} is missing or drifted`);
        }
    }
    validateWebLlmLegalFiles(root, releaseInventory, verifiedFiles, 'web', errors);
    if (archivePath !== undefined && archive !== undefined) {
        const archiveFiles = archive.entries.map((entry) => entry.path).sort();
        const expectedFiles = ['web-artifact-manifest.json', ...Object.keys(files)].sort();
        if (!sameValue(archiveFiles, expectedFiles)) {
            errors.push('web archive file census does not match web contents');
        }
        for (const path of expectedFiles) {
            const archived = archive.hashes.get(path);
            const adjacentDigest = path === 'web-artifact-manifest.json' ? manifestPath.digest : verifiedFiles[path];
            if (archived === undefined || archived !== adjacentDigest) {
                errors.push(`web archive bytes do not match web contents for ${path}`);
            }
        }
    }
    const contract = readJsonForValidation(
        root,
        resolve(root, 'release/web-artifact-manifest.json'),
        'web contract',
        errors
    );
    if (
        contract !== undefined &&
        !sameValue(contract, {
            schemaVersion: 1,
            kind: 'web-artifact-manifest',
            artifact: 'web',
            hashAlgorithm: 'sha256',
            buildCommand: 'pnpm build',
            outputDirectory: 'dist',
            manifestFile: 'web-artifact-manifest.json',
            sourceRevisionField: 'sourceRevision',
            binding: PROOF_FILE,
            requiredFiles: ['index.html', 'assets/', 'legal/'],
        })
    ) {
        errors.push('web contract drifted');
    }
    return files;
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
    if (bytes.length < MACH_HEADER_64_SIZE || bytes.readUInt32LE(0) !== 0xfeedfacf) {
        return 'header is not a thin 64-bit little-endian Mach-O';
    }
    if (bytes.readUInt32LE(4) !== CPU_TYPE_ARM64) {
        return 'CPU type is not arm64';
    }
    if (bytes.readUInt32LE(12) !== expectedFileType) {
        return `file type is not ${String(expectedFileType)}`;
    }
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

type DesktopSnapshot = {
    files: Record<string, string>;
    archiveSha256: string;
    rendererFiles: Record<string, string>;
    ffmpegSha256: string;
};

function requiredFuseClaims(): Record<string, boolean> {
    return Object.fromEntries([...REQUIRED_FUSES].map(([fuse, enabled]) => [FuseV1Options[fuse], enabled]));
}

function desktopSnapshot(archive: string): DesktopSnapshot {
    const errors: string[] = [];
    const entries = zipEntries(archive, errors);
    validateArchivePaths(entries, 'desktop archive', errors, true);
    if (entries.some((entry) => entry.path !== DESKTOP_APP_ROOT && !entry.path.startsWith(`${DESKTOP_APP_ROOT}/`))) {
        errors.push('desktop archive must contain exactly one top-level Sourdaw.app');
    }
    const temporary = mkdtempSync(join(tmpdir(), 'sourdaw-desktop-proof-'));
    const temporaryIdentity = directoryIdentity(temporary);
    try {
        if (errors.length === 0) {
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
        return {
            files: fileMap(resources),
            archiveSha256: sha256File(archive),
            rendererFiles,
            ffmpegSha256: sha256File(ffmpeg),
        };
    } finally {
        assertOwnedPathCleanup(removeOwnedPath(temporary, temporaryIdentity), 'desktop proof extraction directory');
    }
}

function expectedDesktopMaterial(runtimeContract: ElectronRuntimeContract): JsonRecord {
    return {
        schemaVersion: 1,
        kind: 'desktop-runtime-material',
        artifact: 'darwin-arm64',
        runtimeManifest: 'ELECTRON-SOURCES.json',
        requiredMaterial: {
            electronSource: `electron-${runtimeContract.revision}.tar.gz`,
            electronCommit: `electron-${runtimeContract.revision}.commit`,
            ffmpegSource: `ffmpeg-${runtimeContract.ffmpeg.revision}.tar.gz`,
            ffmpegCommit: `ffmpeg-${runtimeContract.ffmpeg.revision}.commit`,
            ffmpegBuild: 'ffmpeg-build-material.json',
            buildInputs: 'build-inputs/electron',
        },
        electron: {
            repository: runtimeContract.repository,
            revision: runtimeContract.revision,
            buildInputs: ELECTRON_FFMPEG_BUILD_INPUTS,
        },
        ffmpeg: {
            repository: runtimeContract.ffmpeg.repository,
            revision: runtimeContract.ffmpeg.revision,
            license: runtimeContract.ffmpeg.license,
        },
        build: {
            configureCommand: ELECTRON_CONFIGURE_COMMAND,
            command: ELECTRON_BUILD_COMMAND,
            target: ELECTRON_BUILD_TARGET,
            output: FFMPEG_OUTPUT,
        },
    };
}

function validateDesktopArchiveContents(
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
        snapshot = desktopSnapshot(artifact);
    } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
        return;
    }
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
    const files = stringMap(manifest.files, 'desktop contents manifest.files', errors);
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
        electron.ffmpegSha256 !== snapshot.ffmpegSha256 ||
        !sameValue(rendererFiles, snapshot.rendererFiles)
    ) {
        errors.push('desktop build receipt does not match the packaged renderer and Electron runtime');
    }
    const runtimeFfmpeg = resolve(root, ...ELECTRON_RUNTIME_FFMPEG.split('/'));
    if (!existsSync(runtimeFfmpeg) || !lstatSync(runtimeFfmpeg).isFile()) {
        errors.push('installed Electron runtime libffmpeg.dylib is missing');
    } else {
        validateMachO(runtimeFfmpeg, MH_DYLIB, 'installed Electron runtime libffmpeg.dylib', errors);
        if (
            containedRealPath(root, runtimeFfmpeg, 'installed Electron runtime libffmpeg.dylib', errors) ===
                undefined ||
            sha256File(runtimeFfmpeg) !== snapshot.ffmpegSha256
        ) {
            errors.push('packaged libffmpeg.dylib does not match the installed Electron runtime used by desktop:build');
        }
    }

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

async function validateBuildMaterial(
    snapshotRoot: string,
    desktop: JsonRecord,
    runtimeContract: ElectronRuntimeContract,
    paths: {
        electronArchive?: VerifiedCandidateFile;
        electronCommit?: VerifiedCandidateFile;
        ffmpegArchive?: VerifiedCandidateFile;
        ffmpegCommit?: VerifiedCandidateFile;
        buildManifest?: VerifiedCandidateFile;
        buildInputs?: string;
    },
    errors: string[],
    snapshotBudget: CandidateSnapshotBudget,
    fileReader: ReleaseProofFileReader
): Promise<Record<string, string> | undefined> {
    const electronCommit =
        paths.electronCommit === undefined
            ? undefined
            : readCommitObject(snapshotRoot, paths.electronCommit.snapshotPath, 'Electron source', errors);
    const ffmpegCommit =
        paths.ffmpegCommit === undefined
            ? undefined
            : readCommitObject(snapshotRoot, paths.ffmpegCommit.snapshotPath, 'FFmpeg source', errors);
    const electronTree =
        electronCommit === undefined
            ? undefined
            : commitTree(electronCommit, runtimeContract.revision, 'Electron source', errors);
    const ffmpegTree =
        ffmpegCommit === undefined
            ? undefined
            : commitTree(ffmpegCommit, runtimeContract.ffmpeg.revision, 'FFmpeg source', errors);
    if (paths.electronArchive !== undefined && electronCommit !== undefined) {
        await validateGitArchive(
            paths.electronArchive.snapshotPath,
            electronCommit,
            runtimeContract.revision,
            'electron',
            ELECTRON_FFMPEG_BUILD_INPUTS,
            'Electron source',
            errors
        );
    }
    if (paths.ffmpegArchive !== undefined && ffmpegCommit !== undefined) {
        await validateGitArchive(
            paths.ffmpegArchive.snapshotPath,
            ffmpegCommit,
            runtimeContract.ffmpeg.revision,
            'ffmpeg',
            ['BUILD.gn', 'COPYING.LGPLv2.1'],
            'FFmpeg source',
            errors
        );
    }
    if (paths.buildManifest === undefined || paths.buildInputs === undefined) {
        return undefined;
    }
    const build = readJsonForValidation(
        snapshotRoot,
        paths.buildManifest.snapshotPath,
        'FFmpeg build material',
        errors
    );
    if (build === undefined) {
        return undefined;
    }
    const electron = isRecord(build.electron) ? build.electron : undefined;
    const ffmpeg = isRecord(build.ffmpeg) ? build.ffmpeg : undefined;
    const commands = isRecord(build.commands) ? build.commands : undefined;
    if (
        build.schemaVersion !== SCHEMA_VERSION ||
        build.artifact !== 'electron-ffmpeg-build' ||
        build.platform !== 'darwin' ||
        build.arch !== 'arm64' ||
        electron?.repository !== runtimeContract.repository ||
        electron.revision !== runtimeContract.revision ||
        electron.treeSha1 !== electronTree ||
        electron.sourceArchiveSha256 !== desktop.electronSourceSha256 ||
        electron.commitObjectSha256 !== desktop.electronCommitSha256 ||
        ffmpeg?.repository !== runtimeContract.ffmpeg.repository ||
        ffmpeg.revision !== runtimeContract.ffmpeg.revision ||
        ffmpeg.treeSha1 !== ffmpegTree ||
        ffmpeg.sourceArchiveSha256 !== desktop.ffmpegSourceSha256 ||
        ffmpeg.commitObjectSha256 !== desktop.ffmpegCommitSha256 ||
        commands?.configure !== ELECTRON_CONFIGURE_COMMAND ||
        commands.command !== ELECTRON_BUILD_COMMAND ||
        commands.target !== ELECTRON_BUILD_TARGET ||
        commands.output !== FFMPEG_OUTPUT
    ) {
        errors.push('FFmpeg build material was not generated from the pinned Electron and FFmpeg sources');
    }
    const inputs = stringMap(build.buildInputs, 'FFmpeg build material.buildInputs', errors);
    if (!sameValue(Object.keys(inputs).sort(), [...ELECTRON_FFMPEG_BUILD_INPUTS].sort())) {
        errors.push('FFmpeg build material exact input list drifted');
    }
    const verifiedInputs = verifyFileMap(
        paths.buildInputs,
        inputs,
        'Electron FFmpeg build inputs',
        errors,
        snapshotBudget,
        fileReader
    );
    if (paths.electronArchive !== undefined) {
        const prefix = `electron-${runtimeContract.revision}`;
        for (const path of ELECTRON_FFMPEG_BUILD_INPUTS) {
            const archived = archiveFileBytes(paths.electronArchive.snapshotPath, prefix, path);
            if (archived === undefined || sha256Bytes(archived) !== verifiedInputs[path]) {
                errors.push(`Electron FFmpeg build input ${path} does not match the source archive`);
            }
        }
    }
    return inputs;
}

async function validateDesktop(
    root: string,
    candidate: string,
    proof: JsonRecord,
    expectedRevision: string,
    errors: string[],
    runtimeContract: ElectronRuntimeContract,
    releaseInventory: ReleaseInventory,
    snapshotRoot: string,
    snapshotBudget: CandidateSnapshotBudget,
    fileReader: ReleaseProofFileReader
): Promise<Record<string, string> | undefined> {
    const desktop = requiredRecord(proof, 'desktop', 'release proof', errors);
    if (desktop === undefined) {
        return undefined;
    }
    if (desktop.platform !== 'darwin' || desktop.arch !== 'arm64') {
        errors.push('desktop proof must target darwin arm64');
    }
    let expectedArtifactName: string | undefined;
    try {
        expectedArtifactName = expectedDesktopArtifactName(root);
    } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
    }
    const canonicalPaths = [
        [desktop.artifactPath, expectedArtifactName === undefined ? undefined : `desktop/${expectedArtifactName}`],
        [desktop.contentsManifestPath, 'desktop/desktop-contents-manifest.json'],
        [desktop.runtimeManifestPath, 'desktop/ELECTRON-SOURCES.json'],
        [desktop.electronSourcePath, `desktop/electron-${runtimeContract.revision}.tar.gz`],
        [desktop.electronCommitPath, `desktop/electron-${runtimeContract.revision}.commit`],
        [desktop.ffmpegSourcePath, `desktop/ffmpeg-${runtimeContract.ffmpeg.revision}.tar.gz`],
        [desktop.ffmpegCommitPath, `desktop/ffmpeg-${runtimeContract.ffmpeg.revision}.commit`],
        [desktop.ffmpegBuildPath, 'desktop/ffmpeg-build-material.json'],
        [desktop.buildInputsPath, 'desktop/build-inputs/electron'],
    ] as const;
    let hasCanonicalPathError = false;
    for (const [actual, expected] of canonicalPaths) {
        if (expected !== undefined && actual !== expected) {
            errors.push(`desktop material path must be ${expected}`);
            hasCanonicalPathError = true;
        }
    }
    if (hasCanonicalPathError) {
        return undefined;
    }
    const artifactPath = verifyFileHash(
        candidate,
        desktop.artifactPath,
        desktop.artifactSha256,
        'desktop artifact',
        RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes,
        errors,
        snapshotRoot,
        snapshotBudget,
        fileReader
    );
    if (artifactPath !== undefined && basename(artifactPath.candidatePath) !== expectedArtifactName) {
        errors.push('desktop artifact must preserve the exact Sourdaw version-arm64-mac ZIP filename');
    }
    const contentsManifestPath = verifyFileHash(
        candidate,
        desktop.contentsManifestPath,
        desktop.contentsManifestSha256,
        'desktop contents manifest',
        RELEASE_PROOF_TYPE_LIMITS.jsonBytes,
        errors,
        snapshotRoot,
        snapshotBudget,
        fileReader
    );
    const runtimeManifestPath = verifyFileHash(
        candidate,
        desktop.runtimeManifestPath,
        desktop.runtimeManifestSha256,
        'desktop runtime manifest',
        RELEASE_PROOF_TYPE_LIMITS.jsonBytes,
        errors,
        snapshotRoot,
        snapshotBudget,
        fileReader
    );
    const electronArchive = verifyFileHash(
        candidate,
        desktop.electronSourcePath,
        desktop.electronSourceSha256,
        'Electron source archive',
        RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes,
        errors,
        snapshotRoot,
        snapshotBudget,
        fileReader
    );
    const electronCommit = verifyFileHash(
        candidate,
        desktop.electronCommitPath,
        desktop.electronCommitSha256,
        'Electron commit object',
        RELEASE_PROOF_TYPE_LIMITS.commitObjectBytes,
        errors,
        snapshotRoot,
        snapshotBudget,
        fileReader
    );
    const ffmpegArchive = verifyFileHash(
        candidate,
        desktop.ffmpegSourcePath,
        desktop.ffmpegSourceSha256,
        'FFmpeg source archive',
        RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes,
        errors,
        snapshotRoot,
        snapshotBudget,
        fileReader
    );
    const ffmpegCommit = verifyFileHash(
        candidate,
        desktop.ffmpegCommitPath,
        desktop.ffmpegCommitSha256,
        'FFmpeg commit object',
        RELEASE_PROOF_TYPE_LIMITS.commitObjectBytes,
        errors,
        snapshotRoot,
        snapshotBudget,
        fileReader
    );
    const buildManifest = verifyFileHash(
        candidate,
        desktop.ffmpegBuildPath,
        desktop.ffmpegBuildSha256,
        'FFmpeg build material',
        RELEASE_PROOF_TYPE_LIMITS.jsonBytes,
        errors,
        snapshotRoot,
        snapshotBudget,
        fileReader
    );
    const buildInputs = candidatePath(candidate, desktop.buildInputsPath, 'desktop.buildInputsPath', errors);
    const manifest =
        contentsManifestPath === undefined
            ? undefined
            : readJsonForValidation(
                  snapshotRoot,
                  contentsManifestPath.snapshotPath,
                  'desktop contents manifest',
                  errors
              );
    if (manifest !== undefined) {
        if (manifest.sourceRevision !== expectedRevision) {
            errors.push('desktop contents manifest revision does not match candidate revision');
        }
        if (artifactPath !== undefined) {
            validateDesktopArchiveContents(
                root,
                artifactPath.snapshotPath,
                desktop.artifactSha256,
                manifest,
                runtimeContract,
                errors,
                releaseInventory
            );
        }
    }
    const expectedRuntime = readJsonForValidation(
        root,
        resolve(root, 'public/legal/ELECTRON-SOURCES.json'),
        'repository Electron manifest',
        errors
    );
    const actualRuntime =
        runtimeManifestPath === undefined
            ? undefined
            : readJsonForValidation(snapshotRoot, runtimeManifestPath.snapshotPath, 'desktop runtime manifest', errors);
    if (
        expectedRuntime !== undefined &&
        actualRuntime !== undefined &&
        (!sameValue(actualRuntime, expectedRuntime) || !sameValue(actualRuntime, runtimeContract))
    ) {
        errors.push('desktop runtime manifest does not match repository provenance');
    }
    const material = readJsonForValidation(
        root,
        resolve(root, 'release/desktop-runtime-material.json'),
        'desktop material contract',
        errors
    );
    if (material !== undefined && !sameValue(material, expectedDesktopMaterial(runtimeContract))) {
        errors.push('desktop material contract identity drifted');
    }
    return await validateBuildMaterial(
        snapshotRoot,
        desktop,
        runtimeContract,
        { electronArchive, electronCommit, ffmpegArchive, ffmpegCommit, buildManifest, buildInputs },
        errors,
        snapshotBudget,
        fileReader
    );
}

function addCensusPath(value: unknown, label: string, expected: Set<string>, errors: string[]): void {
    const path = safeRelativePath(value, label, errors);
    if (path !== undefined) {
        expected.add(path);
    }
}

function validateCandidateCensus(
    candidate: string,
    proof: JsonRecord,
    maps: CandidateCensusMaps,
    errors: string[]
): void {
    const expected = new Set<string>([PROOF_FILE]);
    const source = isRecord(proof.source) ? proof.source : undefined;
    const web = isRecord(proof.web) ? proof.web : undefined;
    const desktop = isRecord(proof.desktop) ? proof.desktop : undefined;
    for (const [value, label] of [
        [source?.archivePath, 'source.archivePath'],
        [source?.manifestPath, 'source.manifestPath'],
        [source?.commitPath, 'source.commitPath'],
        [web?.archivePath, 'web.archivePath'],
        [web?.manifestPath, 'web.manifestPath'],
        [desktop?.artifactPath, 'desktop.artifactPath'],
        [desktop?.contentsManifestPath, 'desktop.contentsManifestPath'],
        [desktop?.runtimeManifestPath, 'desktop.runtimeManifestPath'],
        [desktop?.electronSourcePath, 'desktop.electronSourcePath'],
        [desktop?.electronCommitPath, 'desktop.electronCommitPath'],
        [desktop?.ffmpegSourcePath, 'desktop.ffmpegSourcePath'],
        [desktop?.ffmpegCommitPath, 'desktop.ffmpegCommitPath'],
        [desktop?.ffmpegBuildPath, 'desktop.ffmpegBuildPath'],
    ] as const) {
        addCensusPath(value, label, expected, errors);
    }

    const webContents = safeRelativePath(web?.contentsPath, 'web.contentsPath', errors);
    if (webContents !== undefined && maps.webFiles !== undefined) {
        for (const path of Object.keys(maps.webFiles)) {
            expected.add(posix.join(webContents, path));
        }
    }

    const buildInputs = safeRelativePath(desktop?.buildInputsPath, 'desktop.buildInputsPath', errors);
    if (buildInputs !== undefined && maps.buildInputs !== undefined) {
        for (const path of Object.keys(maps.buildInputs)) {
            expected.add(posix.join(buildInputs, path));
        }
    }

    const actual = listFiles(candidate, 'release candidate', errors);
    if (!sameValue(actual, [...expected].sort())) {
        errors.push('release candidate file census contains missing or unreferenced files');
    }
}

export async function validateReleaseProof(options: ReleaseProofOptions): Promise<string[]> {
    const errors: string[] = [];
    const runtimeContract = options.runtimeContract ?? ELECTRON_RUNTIME_CONTRACT;
    let releaseInventory: ReleaseInventory | undefined;
    try {
        releaseInventory =
            options.releaseInventory ?? (options.releaseInventoryReader ?? readReleaseInventory)(options.root);
    } catch (error) {
        errors.push(error instanceof Error ? error.message : 'release inventory cannot be read safely');
    }
    if (!/^[0-9a-f]{40}$/u.test(options.expectedRevision)) {
        errors.push('expected revision must be a 40-character Git SHA');
    }
    try {
        if (gitRevision(options.root) !== options.expectedRevision) {
            errors.push('release proof validation checkout HEAD does not match the expected revision');
        }
        const status = execFileSync('git', ['status', '--porcelain'], { cwd: options.root, encoding: 'utf8' });
        if (status.trim() !== '') {
            errors.push('release proof validation requires a clean worktree');
        }
    } catch {
        errors.push('release proof validation checkout identity could not be verified');
    }
    if (!existsSync(options.candidate) || !lstatSync(options.candidate).isDirectory()) {
        errors.push('release proof candidate directory is missing');
        return errors;
    }
    const fileReader = options.fileReader ?? releaseProofFileReader;
    const snapshotBudget = candidateSnapshotBudget(fileReader);
    const proofPath = resolve(options.candidate, PROOF_FILE);
    if (
        !existsSync(proofPath) ||
        !lstatSync(proofPath).isFile() ||
        containedRealPath(options.candidate, proofPath, PROOF_FILE, errors) === undefined
    ) {
        errors.push(`${PROOF_FILE}: file is missing or unsafe`);
        return errors;
    }
    const proof = readJsonForValidation(options.candidate, proofPath, PROOF_FILE, errors, fileReader, snapshotBudget);
    if (proof === undefined) {
        return errors;
    }
    if (proof.schemaVersion !== SCHEMA_VERSION) {
        errors.push(`release proof schemaVersion must be ${String(SCHEMA_VERSION)}`);
    }
    if (proof.sourceRevision !== options.expectedRevision) {
        errors.push('release proof sourceRevision does not match the exact candidate revision');
    }
    const referencedPaths = [
        isRecord(proof.source) ? proof.source.archivePath : undefined,
        isRecord(proof.source) ? proof.source.manifestPath : undefined,
        isRecord(proof.source) ? proof.source.commitPath : undefined,
        isRecord(proof.web) ? proof.web.archivePath : undefined,
        isRecord(proof.web) ? proof.web.contentsPath : undefined,
        isRecord(proof.web) ? proof.web.manifestPath : undefined,
        isRecord(proof.desktop) ? proof.desktop.artifactPath : undefined,
        isRecord(proof.desktop) ? proof.desktop.contentsManifestPath : undefined,
        isRecord(proof.desktop) ? proof.desktop.runtimeManifestPath : undefined,
        isRecord(proof.desktop) ? proof.desktop.electronSourcePath : undefined,
        isRecord(proof.desktop) ? proof.desktop.electronCommitPath : undefined,
        isRecord(proof.desktop) ? proof.desktop.ffmpegSourcePath : undefined,
        isRecord(proof.desktop) ? proof.desktop.ffmpegCommitPath : undefined,
        isRecord(proof.desktop) ? proof.desktop.ffmpegBuildPath : undefined,
        isRecord(proof.desktop) ? proof.desktop.buildInputsPath : undefined,
    ].filter((value): value is string => typeof value === 'string');
    if (referencedPaths.includes(PROOF_FILE)) {
        errors.push('release proof cannot hash or contain itself');
    }
    if (new Set(referencedPaths).size !== referencedPaths.length) {
        errors.push('release proof paths must be unique');
    }
    const snapshotRoot = mkdtempSync(join(tmpdir(), 'sourdaw-release-proof-snapshot-'));
    const snapshotRootIdentity = directoryIdentity(snapshotRoot);
    try {
        await validateSourceManifest(
            options.candidate,
            proof,
            options.expectedRevision,
            errors,
            snapshotRoot,
            snapshotBudget,
            fileReader
        );
        let webFiles: Record<string, string> | undefined;
        let buildInputs: Record<string, string> | undefined;
        if (releaseInventory !== undefined) {
            webFiles = validateWebManifest(
                options.root,
                options.candidate,
                proof,
                options.expectedRevision,
                errors,
                releaseInventory,
                snapshotRoot,
                snapshotBudget,
                fileReader
            );
            buildInputs = await validateDesktop(
                options.root,
                options.candidate,
                proof,
                options.expectedRevision,
                errors,
                runtimeContract,
                releaseInventory,
                snapshotRoot,
                snapshotBudget,
                fileReader
            );
        }
        validateCandidateCensus(options.candidate, proof, { buildInputs, webFiles }, errors);
        return errors;
    } finally {
        const cleanup = removeOwnedPath(snapshotRoot, snapshotRootIdentity);
        if (cleanup.state === 'preserved') {
            errors.push(`release proof validation snapshot replacement preserved at ${cleanup.path}`);
        }
    }
}

function gitRevision(root: string): string {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
}

function assertClean(root: string, label = 'release proof assembly'): void {
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' });
    if (status.trim() !== '') {
        throw new Error(`${label} requires a clean worktree`);
    }
}

function normalizedRepository(value: string): string {
    return value
        .trim()
        .replace(/^git@github\.com:/u, 'github.com/')
        .replace(/^ssh:\/\/git@github\.com\//u, 'github.com/')
        .replace(/^https:\/\/github\.com\//u, 'github.com/')
        .replace(/\.git$/u, '')
        .replace(/\/$/u, '');
}

function verifyGitCheckout(checkout: string, repository: string, revision: string, label: string): GitIdentity {
    if (!existsSync(checkout) || !statSync(checkout).isDirectory()) {
        throw new Error(`${label} Git checkout is missing`);
    }
    let head: string;
    let remote: string;
    let tree: string;
    let commitObject: Buffer;
    try {
        head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8' }).trim();
        remote = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: checkout, encoding: 'utf8' }).trim();
        tree = execFileSync('git', ['rev-parse', `${revision}^{tree}`], { cwd: checkout, encoding: 'utf8' }).trim();
        commitObject = execFileSync('git', ['cat-file', 'commit', revision], {
            cwd: checkout,
            maxBuffer: RELEASE_PROOF_TYPE_LIMITS.commitObjectBytes,
        });
    } catch {
        throw new Error(`${label} Git checkout identity could not be verified`);
    }
    if (head !== revision) {
        throw new Error(`${label} checkout HEAD does not match the pinned revision`);
    }
    if (normalizedRepository(remote) !== normalizedRepository(repository)) {
        throw new Error(`${label} checkout origin does not match the pinned repository`);
    }
    if (gitObjectId('commit', commitObject) !== revision) {
        throw new Error(`${label} commit object is invalid`);
    }
    return { tree, commitObject };
}

function createGitArchive(checkout: string, revision: string, prefix: string, output: string): void {
    const descriptor = openSync(output, 'w');
    try {
        const result = spawnSync('git', ['archive', '--format=tar.gz', `--prefix=${prefix}-${revision}/`, revision], {
            cwd: checkout,
            stdio: ['ignore', descriptor, 'pipe'],
        });
        if (result.status !== 0) {
            throw new Error('Git source archive generation failed');
        }
    } finally {
        closeSync(descriptor);
    }
}

function gitFile(checkout: string, revision: string, path: string): Buffer {
    try {
        return execFileSync('git', ['show', `${revision}:${path}`], {
            cwd: checkout,
            maxBuffer: RELEASE_PROOF_TYPE_LIMITS.buildInputBytes,
        });
    } catch {
        throw new Error(`pinned Electron source is missing build input ${path}`);
    }
}

type SourceProofArchive = {
    prefix: string;
    revision: string;
    label: string;
    requiredFiles: readonly string[];
};

type SourceProofArchiveClaim = ReturnType<typeof sourceProofArchivePaths> & {
    archiveSha256: string;
    commitSha256: string;
    revision: string;
    treeSha1: string;
};

function sourceProofArchives(revision: string, runtimeContract: ElectronRuntimeContract) {
    return {
        sourdaw: {
            prefix: 'sourdaw',
            revision,
            label: 'Sourdaw source',
            requiredFiles: ['package.json', RUNTIME_SOURCE_PIN],
        },
        electron: {
            prefix: 'electron',
            revision: runtimeContract.revision,
            label: 'Electron source',
            requiredFiles: ELECTRON_X64_FFMPEG_BUILD_INPUTS,
        },
        ffmpeg: {
            prefix: 'ffmpeg',
            revision: runtimeContract.ffmpeg.revision,
            label: 'FFmpeg source',
            requiredFiles: ['BUILD.gn', 'COPYING.LGPLv2.1'],
        },
    } satisfies Record<string, SourceProofArchive>;
}

function sourceProofArchivePaths({ prefix, revision }: SourceProofArchive) {
    return {
        archivePath: `source/${prefix}-${revision}.tar.gz`,
        commitPath: `source/${prefix}-${revision}.commit`,
    };
}

function sourceProofBuildInputs(read: (path: string) => Buffer) {
    const config = parseJsonWithUniqueKeys(read(FFMPEG_PATCH_CONFIG).toString('utf8'), FFMPEG_PATCH_CONFIG);
    const patchDir = `src/electron/${FFMPEG_PATCH_DIR}`;
    const mappings = Array.isArray(config)
        ? config.filter(
              (item: unknown) => isRecord(item) && (item.repo === FFMPEG_CHECKOUT_PATH || item.patch_dir === patchDir)
          )
        : [];
    if (!isDeepStrictEqual(mappings, [{ patch_dir: patchDir, repo: FFMPEG_CHECKOUT_PATH }])) {
        throw new Error('pinned Electron patch configuration does not select the expected FFmpeg repository');
    }
    const names = read(FFMPEG_PATCH_ORDER)
        .toString('utf8')
        .replace(/\r?\n$/u, '')
        .split(/\r?\n/u);
    if (
        new Set(names).size !== names.length ||
        names.some((name) => !/^[A-Za-z0-9][A-Za-z0-9._-]*\.patch$/u.test(name))
    ) {
        throw new Error('pinned Electron FFmpeg patch series contains an invalid or duplicate patch name');
    }
    const patches = names.map((name) => `${FFMPEG_PATCH_DIR}/${name}`);
    const files = new Map([...ELECTRON_X64_FFMPEG_BUILD_INPUTS, ...patches].sort().map((path) => [path, read(path)]));
    return { patches, files };
}

function sourceProofManifest(
    runtime: ElectronRuntimeContract,
    sources: Record<keyof ReturnType<typeof sourceProofArchives>, SourceProofArchiveClaim>,
    inputs: ReturnType<typeof sourceProofBuildInputs>
) {
    return {
        schemaVersion: 1,
        artifact: 'electron-ffmpeg-corresponding-source',
        sourceRevision: sources.sourdaw.revision,
        electron: { version: runtime.version, repository: runtime.repository, revision: runtime.revision },
        chromium: runtime.chromium,
        ffmpeg: runtime.ffmpeg,
        sources,
        buildInputs: Object.fromEntries([...inputs.files].map(([path, bytes]) => [path, sha256Bytes(bytes)])),
        ffmpegPatches: inputs.patches,
        checkout: [
            `gclient config --name src/electron --unmanaged ${runtime.repository}`,
            `git clone --no-checkout ${runtime.repository} src/electron`,
            `git -C src/electron checkout --detach ${runtime.revision}`,
            'gclient sync --with_branch_heads --with_tags',
        ],
        recipes: FFMPEG_X64_RECIPES,
    };
}

async function inspectSourceProofArchive(
    source: SourceProofArchive,
    candidate: string,
    snapshots: string,
    budget: CandidateSnapshotBudget,
    fileReader: ReleaseProofFileReader,
    retain: (path: string) => boolean = () => false
): Promise<{ claim: SourceProofArchiveClaim; read: (path: string) => Buffer }> {
    const paths = sourceProofArchivePaths(source);
    const archive = snapshotCandidateFile(
        candidate,
        join(candidate, paths.archivePath),
        snapshots,
        RELEASE_PROOF_ARCHIVE_LIMITS.candidateFileBytes,
        budget,
        fileReader
    );
    if (archive === undefined) {
        throw new Error(`${source.label} archive is missing or unsafe`);
    }
    const commit = readBoundedFile(
        candidate,
        join(candidate, paths.commitPath),
        RELEASE_PROOF_TYPE_LIMITS.commitObjectBytes,
        `${source.label} commit object`,
        fileReader,
        budget
    );
    const prefix = `${source.prefix}-${source.revision}/`;
    const capture: SourceArchiveCapture = {
        blobs: new Map(),
        files: new Map(),
        retain: (path) => path.startsWith(prefix) && retain(path.slice(prefix.length)),
        remainingBytes: RELEASE_PROOF_TYPE_LIMITS.jsonBytes,
    };
    const errors: string[] = [];
    const treeSha1 = await validateGitArchive(
        archive.snapshotPath,
        commit,
        source.revision,
        source.prefix,
        source.requiredFiles,
        source.label,
        errors,
        capture
    );
    if (treeSha1 === undefined) {
        throw new Error(errors.join('\n'));
    }
    return {
        claim: {
            ...paths,
            revision: source.revision,
            treeSha1,
            archiveSha256: archive.digest,
            commitSha256: sha256Bytes(commit),
        },
        read: (path) => {
            const bytes = capture.files.get(`${prefix}${path}`);
            if (bytes === undefined) {
                throw new Error(`${source.label} verified tree is missing the regular file ${path}`);
            }
            return bytes;
        },
    };
}

export async function validateCorrespondingSourceProof(
    options: Pick<ReleaseProofOptions, 'root' | 'candidate' | 'expectedRevision' | 'runtimeContract' | 'fileReader'>
): Promise<string[]> {
    const { root, candidate, expectedRevision } = options;
    const runtimeContract = options.runtimeContract ?? ELECTRON_RUNTIME_CONTRACT;
    const fileReader = options.fileReader ?? releaseProofFileReader;
    const errors: string[] = [];
    const budget = candidateSnapshotBudget(fileReader);
    try {
        if (!/^[0-9a-f]{40}$/u.test(expectedRevision) || gitRevision(root) !== expectedRevision) {
            throw new Error('corresponding source proof requires the exact Sourdaw checkout revision');
        }
        assertClean(root, 'corresponding source proof');
        if (!lstatSync(candidate).isDirectory()) {
            throw new Error('corresponding source candidate must be a directory');
        }
        const identity = directoryIdentity(candidate);
        const proof = readJsonForValidation(
            candidate,
            join(candidate, SOURCE_PROOF_FILE),
            SOURCE_PROOF_FILE,
            errors,
            fileReader,
            budget
        );
        if (proof === undefined) {
            return errors;
        }
        const snapshots = mkdtempSync(join(tmpdir(), 'sourdaw-corresponding-source-snapshot-'));
        const snapshotIdentity = directoryIdentity(snapshots);
        try {
            const specs = sourceProofArchives(expectedRevision, runtimeContract);
            const sourdaw = await inspectSourceProofArchive(
                specs.sourdaw,
                candidate,
                snapshots,
                budget,
                fileReader,
                (path) => path === RUNTIME_SOURCE_PIN || path === 'package.json'
            );
            const runtimePin = parseJsonWithUniqueKeys(
                sourdaw.read(RUNTIME_SOURCE_PIN).toString('utf8'),
                RUNTIME_SOURCE_PIN
            );
            const packageJson = parseJsonWithUniqueKeys(sourdaw.read('package.json').toString('utf8'), 'package.json');
            if (
                !isDeepStrictEqual(runtimePin, runtimeContract) ||
                !isRecord(packageJson) ||
                !isRecord(packageJson.devDependencies) ||
                packageJson.devDependencies.electron !== runtimeContract.specifier
            ) {
                throw new Error('Sourdaw source runtime pin does not match the trusted Electron contract');
            }
            const electron = await inspectSourceProofArchive(
                specs.electron,
                candidate,
                snapshots,
                budget,
                fileReader,
                (path) =>
                    ELECTRON_X64_FFMPEG_BUILD_INPUTS.some((input) => input === path) ||
                    path.startsWith(`${FFMPEG_PATCH_DIR}/`)
            );
            const ffmpeg = await inspectSourceProofArchive(specs.ffmpeg, candidate, snapshots, budget, fileReader);
            const sources = { sourdaw: sourdaw.claim, electron: electron.claim, ffmpeg: ffmpeg.claim };
            const inputs = sourceProofBuildInputs(electron.read);
            const expected = sourceProofManifest(runtimeContract, sources, inputs);
            if (!isDeepStrictEqual(proof.ffmpegPatches, expected.ffmpegPatches)) {
                errors.push('corresponding source patch series does not match the pinned Electron patch order');
            }
            if (!isDeepStrictEqual(proof.recipes, expected.recipes)) {
                errors.push('corresponding source platform recipes do not match the Windows and Linux release builds');
            }
            if (!isDeepStrictEqual(proof, expected)) {
                errors.push('corresponding source manifest does not match the verified source and build inputs');
            }
            const expectedFiles = [
                SOURCE_PROOF_FILE,
                ...Object.values(sources).flatMap(({ archivePath, commitPath }) => [archivePath, commitPath]),
            ];
            for (const [path, bytes] of inputs.files) {
                const relativePath = `${SOURCE_PROOF_BUILD_INPUTS_DIR}/${path}`;
                expectedFiles.push(relativePath);
                const copy = readBoundedFile(
                    candidate,
                    join(candidate, relativePath),
                    RELEASE_PROOF_TYPE_LIMITS.buildInputBytes,
                    `Electron build input ${path}`,
                    fileReader,
                    budget
                );
                if (!copy.equals(bytes)) {
                    errors.push(`Electron build input ${path} does not match the pinned commit tree`);
                }
            }
            const actualFiles = listFiles(candidate, 'corresponding source candidate', errors);
            if (!sameValue(actualFiles, expectedFiles.sort())) {
                errors.push('corresponding source candidate file census contains missing or unreferenced files');
            }
            if (!sameDirectoryIdentity(directoryIdentity(candidate), identity)) {
                errors.push('corresponding source candidate directory changed during validation');
            }
            if (gitRevision(root) !== expectedRevision) {
                errors.push('Sourdaw checkout revision changed during corresponding source validation');
            }
            assertClean(root, 'corresponding source proof');
        } finally {
            assertOwnedPathCleanup(removeOwnedPath(snapshots, snapshotIdentity), 'corresponding source proof snapshot');
        }
    } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
    }
    return errors;
}

export async function assembleCorrespondingSourceProof(
    root: string,
    output: string,
    electronSource: string,
    ffmpegSource: string,
    runtimeContract: ElectronRuntimeContract = ELECTRON_RUNTIME_CONTRACT
): Promise<void> {
    assertClean(root, 'corresponding source proof');
    const revision = gitRevision(root);
    if (!/^[0-9a-f]{40}$/u.test(revision)) {
        throw new Error('corresponding source proof requires a SHA-1 Sourdaw revision');
    }
    if (existsSync(output)) {
        throw new Error('assembly output must not already exist');
    }
    const specs = sourceProofArchives(revision, runtimeContract);
    const origin = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8' }).trim();
    const publisher = prepareAtomicDirectoryPublisher();
    try {
        mkdirSync(dirname(output), { recursive: true });
        const candidate = mkdtempSync(join(dirname(output), `.${basename(output)}.source-`));
        const identity = directoryIdentity(candidate);
        try {
            mkdirSync(join(candidate, 'source'));
            const writeArchive = (
                source: SourceProofArchive,
                checkout: string,
                repository: string
            ): SourceProofArchiveClaim => {
                const { tree, commitObject } = verifyGitCheckout(checkout, repository, source.revision, source.label);
                const paths = sourceProofArchivePaths(source);
                const archive = join(candidate, paths.archivePath);
                createGitArchive(checkout, source.revision, source.prefix, archive);
                writeFileSync(join(candidate, paths.commitPath), commitObject);
                return {
                    ...paths,
                    revision: source.revision,
                    treeSha1: tree,
                    archiveSha256: sha256File(archive),
                    commitSha256: sha256Bytes(commitObject),
                };
            };
            const sources = {
                sourdaw: writeArchive(specs.sourdaw, root, origin),
                electron: writeArchive(specs.electron, electronSource, runtimeContract.repository),
                ffmpeg: writeArchive(specs.ffmpeg, ffmpegSource, runtimeContract.ffmpeg.repository),
            };
            const inputs = sourceProofBuildInputs((path) => gitFile(electronSource, runtimeContract.revision, path));
            for (const [path, bytes] of inputs.files) {
                const file = join(candidate, SOURCE_PROOF_BUILD_INPUTS_DIR, path);
                mkdirSync(dirname(file), { recursive: true });
                writeFileSync(file, bytes);
            }
            writeJson(join(candidate, SOURCE_PROOF_FILE), sourceProofManifest(runtimeContract, sources, inputs));
            const snapshot = validateDirectorySnapshot(candidate);
            const errors = await validateCorrespondingSourceProof({
                root,
                candidate,
                expectedRevision: revision,
                runtimeContract,
            });
            if (errors.length > 0) {
                throw new Error(errors.join('\n'));
            }
            publishValidatedDirectory(publisher, snapshot, output);
        } catch (error) {
            throwAfterOwnedPathCleanup(
                error,
                removeOwnedPath(candidate, identity),
                'corresponding source assembly candidate'
            );
        }
    } finally {
        publisher.dispose();
    }
}

function copyDirectory(source: string, destination: string): void {
    mkdirSync(destination, { recursive: true });
    cpSync(source, destination, { recursive: true, force: true, dereference: true });
}

function normalizeTreeMetadata(root: string): void {
    const files: string[] = [];
    const directories = [root];
    while (directories.length > 0) {
        const directory = directories.pop();
        if (directory === undefined) {
            break;
        }
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            const child = join(directory, entry.name);
            if (entry.isDirectory()) {
                chmodSync(child, 0o755);
                directories.push(child);
            } else if (entry.isFile()) {
                chmodSync(child, 0o644);
                files.push(child);
            }
        }
    }
    const epoch = new Date('1980-01-01T00:00:00.000Z');
    for (const file of files) {
        utimesSync(file, epoch, epoch);
    }
}

function createDeterministicWebArchive(contents: string, archive: string): void {
    normalizeTreeMetadata(contents);
    const files = listFiles(contents, 'web contents', []).sort();
    execFileSync('zip', ['-X', '-q', archive, '-@'], {
        cwd: contents,
        input: `${files.join('\n')}\n`,
        stdio: ['pipe', 'ignore', 'pipe'],
    });
}

function argument(args: readonly string[], name: string): string {
    const index = args.indexOf(name);
    const value = index === -1 ? undefined : args[index + 1];
    if (value === undefined || value.startsWith('--')) {
        throw new Error(`${name} is required`);
    }
    return value;
}

function assertBuildState(root: string, revision: string): void {
    if (gitRevision(root) !== revision) {
        throw new Error('release build changed the candidate Git revision');
    }
    const status = execFileSync('git', ['status', '--porcelain'], {
        cwd: root,
        encoding: 'utf8',
    });
    if (status.trim() !== '') {
        throw new Error('release build changed source files');
    }
}

function removeIgnoredOutput(root: string, path: string): void {
    const ignorePath = extname(path) === '' ? `${path}/` : path;
    const ignored = spawnSync('git', ['check-ignore', '--no-index', '--quiet', '--', ignorePath], { cwd: root });
    if (ignored.status !== 0) {
        throw new Error(`refusing to clear non-ignored build output ${path}`);
    }
    const output = resolve(root, ...path.split('/'));
    if (existsSync(output)) {
        assertOwnedPathCleanup(removeOwnedPath(output, undefined, dirname(root)), `ignored build output ${path}`);
    }
}

function clearWebBuildOutputs(root: string): void {
    removeIgnoredOutput(root, 'dist');
}

function clearDesktopBuildOutputs(root: string): void {
    for (const path of ['dist', 'electron/out', 'release/desktop']) {
        removeIgnoredOutput(root, path);
    }
    const nativeRoot = resolve(root, 'crates/sourdaw-native');
    if (!existsSync(nativeRoot)) {
        return;
    }
    for (const entry of readdirSync(nativeRoot, { withFileTypes: true })) {
        if (entry.isFile() && /\.(?:dylib|node)$/u.test(entry.name)) {
            removeIgnoredOutput(root, `crates/sourdaw-native/${entry.name}`);
        }
    }
}

function runProjectBuild(phase: ReleaseBuildPhase, root: string): void {
    execFileSync('pnpm', [phase === 'web' ? 'build' : 'desktop:build'], { cwd: root, stdio: 'inherit' });
}

function selectDesktopArtifact(root: string): string {
    const directory = resolve(root, 'release/desktop');
    if (!existsSync(directory) || !lstatSync(directory).isDirectory()) {
        throw new Error('desktop build produced no release directory');
    }
    const zipFiles = readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.isFile() && extname(entry.name).toLowerCase() === '.zip')
        .map((entry) => entry.name)
        .sort();
    if (zipFiles.length !== 1) {
        throw new Error('desktop build must produce exactly one new ZIP artifact');
    }
    const artifactName = zipFiles[0];
    if (artifactName === undefined) {
        throw new Error('desktop build must produce exactly one new ZIP artifact');
    }
    if (artifactName !== expectedDesktopArtifactName(root)) {
        throw new Error('desktop build produced a ZIP with the wrong macOS arm64 identity');
    }
    return join(directory, artifactName);
}

export async function assembleReleaseProof(
    root: string,
    output: string,
    electronSource: string,
    ffmpegSource: string,
    runtimeContract: ElectronRuntimeContract = ELECTRON_RUNTIME_CONTRACT,
    buildRunner: ReleaseBuildRunner = runProjectBuild,
    releaseGate: ReleaseGateRunner = (gateRoot, releaseInventory) =>
        checkReleaseInventory(gateRoot, undefined, releaseInventory),
    inventoryReader: ReleaseInventoryReader = readReleaseInventory,
    validator: ReleaseProofValidator = validateReleaseProof,
    publicationFileReader: ReleaseProofFileReader = releaseProofFileReader,
    publisherPreparer: ReleaseProofPublisherPreparer = prepareAtomicDirectoryPublisher
): Promise<void> {
    assertClean(root);
    const revision = gitRevision(root);
    const releaseInventory = inventoryReader(root);
    const sourceIdentity = verifyGitCheckout(
        root,
        execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8' }).trim(),
        revision,
        'Sourdaw'
    );
    const electronIdentity = verifyGitCheckout(
        electronSource,
        runtimeContract.repository,
        runtimeContract.revision,
        'Electron source'
    );
    const ffmpegIdentity = verifyGitCheckout(
        ffmpegSource,
        runtimeContract.ffmpeg.repository,
        runtimeContract.ffmpeg.revision,
        'FFmpeg source'
    );
    if (existsSync(output)) {
        throw new Error('assembly output must not already exist');
    }
    mkdirSync(dirname(output), { recursive: true });
    const candidate = mkdtempSync(join(dirname(output), `.${basename(output)}.tmp-`));
    const candidateIdentity = directoryIdentity(candidate);
    let publicationCandidate: string | undefined;
    let publicationCandidateIdentity: DirectoryIdentity | undefined;
    let publisher: ReleaseProofPublisher | undefined;
    try {
        const sourceDir = join(candidate, 'source');
        const webDir = join(candidate, 'web');
        const webContents = join(webDir, 'contents');
        const desktopDir = join(candidate, 'desktop');
        const buildInputsDir = join(desktopDir, 'build-inputs/electron');
        mkdirSync(sourceDir, { recursive: true });
        mkdirSync(webContents, { recursive: true });
        mkdirSync(buildInputsDir, { recursive: true });

        clearWebBuildOutputs(root);
        buildRunner('web', root);
        assertBuildState(root, revision);
        const webDist = resolve(root, 'dist');
        if (!existsSync(webDist) || !lstatSync(webDist).isDirectory()) {
            throw new Error('web build produced no dist directory');
        }
        const webBuildFiles = fileMap(webDist);
        copyDirectory(webDist, webContents);
        if (!sameValue(fileMap(webContents), webBuildFiles)) {
            throw new Error('copied web contents do not match the exact web build dist');
        }
        const webManifest = join(webContents, 'web-artifact-manifest.json');
        writeJson(webManifest, {
            schemaVersion: SCHEMA_VERSION,
            artifact: 'web',
            sourceRevision: revision,
            buildCommand: 'pnpm build',
            files: fileMap(webContents),
        });
        const webArchive = join(webDir, 'sourdaw-web.zip');
        createDeterministicWebArchive(webContents, webArchive);

        clearDesktopBuildOutputs(root);
        buildRunner('desktop', root);
        assertBuildState(root, revision);
        const desktopDist = resolve(root, 'dist');
        if (!existsSync(desktopDist) || !lstatSync(desktopDist).isDirectory()) {
            throw new Error('desktop build produced no renderer dist directory');
        }
        const rendererFiles = rendererFileMap(desktopDist);
        const desktopArtifact = selectDesktopArtifact(root);
        const artifactName = basename(desktopArtifact);
        const desktopArtifactOut = join(desktopDir, artifactName);
        cpSync(desktopArtifact, desktopArtifactOut);
        const desktop = desktopSnapshot(desktopArtifactOut);
        if (!sameValue(desktop.rendererFiles, rendererFiles)) {
            throw new Error('packaged app.asar renderer does not match the exact desktop build dist');
        }
        const runtimeFfmpeg = resolve(root, ...ELECTRON_RUNTIME_FFMPEG.split('/'));
        const runtimeFfmpegError = machOError(runtimeFfmpeg, MH_DYLIB);
        if (runtimeFfmpegError !== undefined) {
            throw new Error(`installed Electron runtime libffmpeg.dylib is invalid: ${runtimeFfmpegError}`);
        }
        const runtimeFfmpegSha256 = sha256File(runtimeFfmpeg);
        if (runtimeFfmpegSha256 !== desktop.ffmpegSha256) {
            throw new Error(
                'packaged libffmpeg.dylib does not match the installed Electron runtime used by desktop:build'
            );
        }
        const runtimeManifest = join(desktopDir, 'ELECTRON-SOURCES.json');
        cpSync(resolve(root, 'public/legal/ELECTRON-SOURCES.json'), runtimeManifest);
        const contentsManifest = join(desktopDir, 'desktop-contents-manifest.json');
        writeJson(contentsManifest, {
            schemaVersion: SCHEMA_VERSION,
            artifact: 'desktop-contents',
            sourceRevision: revision,
            archiveSha256: desktop.archiveSha256,
            resourceRoot: DESKTOP_RESOURCE_ROOT,
            executablePath: DESKTOP_EXECUTABLE,
            frameworkExecutablePath: DESKTOP_FRAMEWORK_EXECUTABLE,
            nativeAddonPath: DESKTOP_NATIVE_ADDON,
            scanHelperPath: DESKTOP_SCAN_HELPER,
            asarPath: DESKTOP_ASAR,
            packagedFfmpegPath: DESKTOP_FFMPEG,
            packagedFfmpegSha256: desktop.ffmpegSha256,
            buildReceipt: {
                command: 'pnpm desktop:build',
                sourceRevision: revision,
                rendererOutput: 'dist',
                rendererFiles,
                fuses: requiredFuseClaims(),
                electronRuntime: {
                    revision: runtimeContract.revision,
                    ffmpegPath: ELECTRON_RUNTIME_FFMPEG,
                    ffmpegSha256: runtimeFfmpegSha256,
                },
            },
            files: desktop.files,
        });

        const sourceArchive = join(sourceDir, `sourdaw-${revision}.tar.gz`);
        const sourceCommit = join(sourceDir, `sourdaw-${revision}.commit`);
        createGitArchive(root, revision, 'sourdaw', sourceArchive);
        writeFileSync(sourceCommit, sourceIdentity.commitObject);
        const sourceManifest = join(sourceDir, 'source-manifest.json');
        writeJson(sourceManifest, {
            schemaVersion: SCHEMA_VERSION,
            artifact: 'source',
            sourceRevision: revision,
            commitSha1: revision,
            treeSha1: sourceIdentity.tree,
            archiveSha256: sha256File(sourceArchive),
            commitObjectSha256: sha256File(sourceCommit),
        });

        const electronArchive = join(desktopDir, `electron-${runtimeContract.revision}.tar.gz`);
        const electronCommit = join(desktopDir, `electron-${runtimeContract.revision}.commit`);
        const ffmpegArchive = join(desktopDir, `ffmpeg-${runtimeContract.ffmpeg.revision}.tar.gz`);
        const ffmpegCommit = join(desktopDir, `ffmpeg-${runtimeContract.ffmpeg.revision}.commit`);
        createGitArchive(electronSource, runtimeContract.revision, 'electron', electronArchive);
        createGitArchive(ffmpegSource, runtimeContract.ffmpeg.revision, 'ffmpeg', ffmpegArchive);
        writeFileSync(electronCommit, electronIdentity.commitObject);
        writeFileSync(ffmpegCommit, ffmpegIdentity.commitObject);
        for (const path of ELECTRON_FFMPEG_BUILD_INPUTS) {
            const destination = join(buildInputsDir, ...path.split('/'));
            mkdirSync(dirname(destination), { recursive: true });
            writeFileSync(destination, gitFile(electronSource, runtimeContract.revision, path));
        }
        const buildManifest = join(desktopDir, 'ffmpeg-build-material.json');
        writeJson(buildManifest, {
            schemaVersion: SCHEMA_VERSION,
            artifact: 'electron-ffmpeg-build',
            platform: 'darwin',
            arch: 'arm64',
            electron: {
                repository: runtimeContract.repository,
                revision: runtimeContract.revision,
                treeSha1: electronIdentity.tree,
                sourceArchiveSha256: sha256File(electronArchive),
                commitObjectSha256: sha256File(electronCommit),
            },
            ffmpeg: {
                repository: runtimeContract.ffmpeg.repository,
                revision: runtimeContract.ffmpeg.revision,
                treeSha1: ffmpegIdentity.tree,
                sourceArchiveSha256: sha256File(ffmpegArchive),
                commitObjectSha256: sha256File(ffmpegCommit),
            },
            buildInputs: fileMap(buildInputsDir),
            commands: {
                configure: ELECTRON_CONFIGURE_COMMAND,
                command: ELECTRON_BUILD_COMMAND,
                target: ELECTRON_BUILD_TARGET,
                output: FFMPEG_OUTPUT,
            },
        });

        const proof = {
            schemaVersion: SCHEMA_VERSION,
            sourceRevision: revision,
            source: {
                archivePath: `source/sourdaw-${revision}.tar.gz`,
                archiveSha256: sha256File(sourceArchive),
                commitPath: `source/sourdaw-${revision}.commit`,
                commitSha256: sha256File(sourceCommit),
                manifestPath: 'source/source-manifest.json',
                manifestSha256: sha256File(sourceManifest),
            },
            web: {
                archivePath: 'web/sourdaw-web.zip',
                archiveSha256: sha256File(webArchive),
                contentsPath: 'web/contents',
                manifestPath: 'web/contents/web-artifact-manifest.json',
                manifestSha256: sha256File(webManifest),
            },
            desktop: {
                platform: 'darwin',
                arch: 'arm64',
                artifactPath: `desktop/${artifactName}`,
                artifactSha256: sha256File(desktopArtifactOut),
                contentsManifestPath: 'desktop/desktop-contents-manifest.json',
                contentsManifestSha256: sha256File(contentsManifest),
                runtimeManifestPath: 'desktop/ELECTRON-SOURCES.json',
                runtimeManifestSha256: sha256File(runtimeManifest),
                electronSourcePath: `desktop/electron-${runtimeContract.revision}.tar.gz`,
                electronSourceSha256: sha256File(electronArchive),
                electronCommitPath: `desktop/electron-${runtimeContract.revision}.commit`,
                electronCommitSha256: sha256File(electronCommit),
                ffmpegSourcePath: `desktop/ffmpeg-${runtimeContract.ffmpeg.revision}.tar.gz`,
                ffmpegSourceSha256: sha256File(ffmpegArchive),
                ffmpegCommitPath: `desktop/ffmpeg-${runtimeContract.ffmpeg.revision}.commit`,
                ffmpegCommitSha256: sha256File(ffmpegCommit),
                ffmpegBuildPath: 'desktop/ffmpeg-build-material.json',
                ffmpegBuildSha256: sha256File(buildManifest),
                buildInputsPath: 'desktop/build-inputs/electron',
            },
        };
        writeJson(join(candidate, PROOF_FILE), proof);
        const stagingOptions = {
            root,
            candidate,
            expectedRevision: revision,
            runtimeContract,
            releaseInventory,
        };
        const defaultStagingErrors = await validateReleaseProof(stagingOptions);
        if (defaultStagingErrors.length > 0) {
            throw new Error(defaultStagingErrors.join('\n'));
        }
        if (validator !== validateReleaseProof) {
            const customStagingErrors = await validator(stagingOptions);
            if (customStagingErrors.length > 0) {
                throw new Error(customStagingErrors.join('\n'));
            }
        }
        assertBuildState(root, revision);
        const releaseGateCandidate = validateDirectorySnapshot(
            candidate,
            publicationFileReader,
            'release proof candidate snapshot'
        );
        releaseGate(root, releaseInventory);
        assertBuildState(root, revision);
        assertDirectorySnapshotUnchanged(
            candidate,
            releaseGateCandidate,
            publicationFileReader,
            'release proof candidate snapshot'
        );
        publisher = publisherPreparer();
        publicationCandidate = mkdtempSync(join(dirname(output), `.${basename(output)}.publication-`));
        const publicationReservationIdentity = directoryIdentity(publicationCandidate);
        assertOwnedPathCleanup(
            removeOwnedPath(publicationCandidate, publicationReservationIdentity),
            'release proof publication path reservation'
        );
        snapshotCandidateTree(
            candidate,
            publicationCandidate,
            releaseGateCandidate,
            (identity) => {
                publicationCandidateIdentity = identity;
            },
            publicationFileReader
        );
        assertOwnedPathCleanup(removeOwnedPath(candidate, candidateIdentity), 'release proof assembly candidate');
        if (publicationCandidateIdentity === undefined) {
            throw new Error('release proof publication snapshot returned no bound directory identity');
        }
        const semanticCandidate = await validatePublicationCandidate(
            {
                root,
                candidate: publicationCandidate,
                expectedRevision: revision,
                runtimeContract,
                releaseInventory,
            },
            publicationFileReader,
            publicationCandidateIdentity,
            releaseGateCandidate
        );
        publishValidatedDirectory(publisher, semanticCandidate, output, publicationFileReader);
    } catch (error) {
        const preserved: string[] = [];
        const candidateCleanup = removeOwnedPath(candidate, candidateIdentity);
        if (candidateCleanup.state === 'preserved') {
            preserved.push(candidateCleanup.path);
        }
        if (publicationCandidate !== undefined) {
            const publicationCleanup = removeOwnedPath(publicationCandidate, publicationCandidateIdentity);
            if (publicationCleanup.state === 'preserved') {
                preserved.push(publicationCleanup.path);
            }
        }
        if (preserved.length > 0) {
            throw new Error(
                `${error instanceof Error ? error.message : String(error)}; cleanup preserved replacements at ${preserved.join(', ')}`,
                { cause: error }
            );
        }
        throw error;
    } finally {
        publisher?.dispose();
    }
}

async function main(args: readonly string[]): Promise<void> {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const mode = args[0] ?? 'check';
    if (mode === 'check-source') {
        const candidate = resolve(argument(args, '--candidate'));
        const expectedRevision = gitRevision(root);
        const errors = await validateCorrespondingSourceProof({ root, candidate, expectedRevision });
        if (errors.length > 0) {
            throw new Error(errors.join('\n'));
        }
        process.stdout.write(`corresponding source proof valid: ${expectedRevision}\n`);
        return;
    }
    if (mode === 'assemble-source') {
        await assembleCorrespondingSourceProof(
            root,
            resolve(argument(args, '--output')),
            resolve(argument(args, '--electron-source')),
            resolve(argument(args, '--ffmpeg-source'))
        );
        process.stdout.write(`corresponding source proof assembled: ${gitRevision(root)}\n`);
        return;
    }
    if (mode === 'check') {
        const candidate = argument(args, '--candidate');
        const revision = gitRevision(root);
        const errors = await validateReleaseProof({ root, candidate: resolve(candidate), expectedRevision: revision });
        if (errors.length > 0) {
            throw new Error(errors.join('\n'));
        }
        process.stdout.write(`release proof valid: ${revision}\n`);
        return;
    }
    if (mode === 'assemble') {
        await assembleReleaseProof(
            root,
            resolve(argument(args, '--output')),
            resolve(argument(args, '--electron-source')),
            resolve(argument(args, '--ffmpeg-source'))
        );
        process.stdout.write(`release proof assembled: ${gitRevision(root)}\n`);
        return;
    }
    throw new Error(`unknown release-proof mode: ${mode}`);
}

const entry = process.argv[1];
if (entry !== undefined && fileURLToPath(import.meta.url) === resolve(entry)) {
    try {
        await main(process.argv.slice(2));
    } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    }
}
