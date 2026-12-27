import { type ModelStorageWorkerResponse } from '../../models/ModelStorageWorkerProtocol';

export const MODELS_DIRECTORY = 'models';
export const RENDERS_DIRECTORY = 'renders';
const READ_CHUNK_BYTES = 4 * 1024 * 1024;
export const TEMPORARY_MODEL_PREFIX = '.sourdaw-';
export const TEMPORARY_MODEL_SUFFIX = '.partial';
const MODEL_LOCK_PREFIX = 'sourdaw:browser-ai:model-storage:model:';
const PARTIAL_LOCK_PREFIX = 'sourdaw:browser-ai:model-storage:partial:';

export type SyncAccessHandle = {
    close: () => void;
    flush: () => void;
    getSize: () => number;
    read: (buffer: ArrayBufferView, options?: { at?: number }) => number;
    truncate: (size: number) => void;
    write: (buffer: ArrayBufferView, options?: { at?: number }) => number;
};

export type ReadableSyncFileHandle = FileSystemFileHandle & {
    createSyncAccessHandle: (options: { mode: 'read-only' | 'readwrite' }) => Promise<SyncAccessHandle>;
};

export type MovableSyncFileHandle = ReadableSyncFileHandle & {
    move: (destination: FileSystemDirectoryHandle, name: string) => Promise<void>;
};

export type ModelStorageLockLease = {
    release: () => Promise<void>;
};

export type ModelStorageLockPort = {
    acquireExclusive: (name: string) => Promise<ModelStorageLockLease>;
    tryAcquireExclusive: (name: string) => Promise<ModelStorageLockLease | null>;
};

export type ModelStorageArchiveExtractor = (input: {
    bytes: Uint8Array<ArrayBuffer>;
    suffix: string;
    signal?: AbortSignal;
}) => Promise<{ path: string; data: Uint8Array<ArrayBuffer> }>;

export type ModelStorageRuntimeContext = {
    getRoot: () => Promise<FileSystemDirectoryHandle>;
    postResponse: (response: ModelStorageWorkerResponse) => void;
    sha256: (bytes: ArrayBuffer) => Promise<string>;
    extractArchive: ModelStorageArchiveExtractor;
    locks: ModelStorageLockPort;
};

function isLockManager(value: unknown): value is LockManager {
    return typeof value === 'object' && value !== null && typeof Reflect.get(value, 'request') === 'function';
}

function requireBrowserLockManager(): LockManager {
    if (typeof navigator === 'undefined') {
        throw new TypeError('Current Chromium Web Locks support is required for model storage');
    }
    const locks: unknown = Reflect.get(navigator, 'locks');
    if (!isLockManager(locks)) {
        throw new TypeError('Current Chromium Web Locks support is required for model storage');
    }
    return locks;
}

function requestBrowserLock(name: string, ifAvailable: boolean): Promise<ModelStorageLockLease | null> {
    return new Promise<ModelStorageLockLease | null>((resolve, reject) => {
        let releaseHold: (() => void) | undefined;
        const hold = new Promise<void>((resolve) => {
            releaseHold = resolve;
        });
        let acquired = false;
        const options: { mode: 'exclusive'; ifAvailable?: boolean } = { mode: 'exclusive' };
        if (ifAvailable) {
            options.ifAvailable = true;
        }
        const request = requireBrowserLockManager().request(name, options, async (lock) => {
            acquired = true;
            if (lock === null) {
                resolve(null);
                return;
            }
            resolve({
                async release() {
                    releaseHold?.();
                    await request;
                },
            });
            await hold;
        });
        void request.catch((error: unknown) => {
            if (!acquired) {
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        });
    });
}

export const browserLocks: ModelStorageLockPort = {
    async acquireExclusive(name) {
        const lease = await requestBrowserLock(name, false);
        if (lease === null) {
            throw new Error(`Failed to acquire required model storage lock: ${name}`);
        }
        return lease;
    },
    tryAcquireExclusive: (name) => requestBrowserLock(name, true),
};

export function isNotFoundError(error: unknown): boolean {
    return error instanceof DOMException && error.name === 'NotFoundError';
}

export function getTemporaryWriteId(name: string): string | null {
    if (!name.startsWith(TEMPORARY_MODEL_PREFIX) || !name.endsWith(TEMPORARY_MODEL_SUFFIX)) {
        return null;
    }
    return name.slice(TEMPORARY_MODEL_PREFIX.length, -TEMPORARY_MODEL_SUFFIX.length);
}

function getModelPathSegments(input: { family: string; modelId: string }): string[] {
    const segments = `${input.family}/${input.modelId}`.split('/').filter(Boolean);
    if (segments.length === 0) {
        throw new TypeError('Model storage path must include a file name');
    }
    return segments;
}

export function modelLockName(input: { family: string; modelId: string }): string {
    return `${MODEL_LOCK_PREFIX}${JSON.stringify(getModelPathSegments(input))}`;
}

export function partialLockName(writeId: string): string {
    return `${PARTIAL_LOCK_PREFIX}${JSON.stringify(writeId)}`;
}

export function serializeError(error: unknown): { name: string; message: string } {
    if (error instanceof Error || error instanceof DOMException) {
        return { name: error.name, message: error.message };
    }
    return { name: 'Error', message: String(error) };
}

function isReadableSyncFileHandle(handle: FileSystemFileHandle): handle is ReadableSyncFileHandle {
    return typeof Reflect.get(handle, 'createSyncAccessHandle') === 'function';
}

export function requireReadableSyncFileHandle(handle: FileSystemFileHandle): ReadableSyncFileHandle {
    if (!isReadableSyncFileHandle(handle)) {
        throw new TypeError('Current Chromium OPFS sync access support is required');
    }
    return handle;
}

function isMovableSyncFileHandle(handle: ReadableSyncFileHandle): handle is MovableSyncFileHandle {
    return typeof Reflect.get(handle, 'move') === 'function';
}

export function requireMovableSyncFileHandle(handle: FileSystemFileHandle): MovableSyncFileHandle {
    const readable = requireReadableSyncFileHandle(handle);
    if (!isMovableSyncFileHandle(readable)) {
        throw new TypeError('Current Chromium OPFS file move support is required');
    }
    return readable;
}

export async function defaultSha256(bytes: ArrayBuffer): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest))
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
}

export async function resolveModelLocation(
    root: FileSystemDirectoryHandle,
    input: { family: string; modelId: string },
    create: boolean
): Promise<{ directory: FileSystemDirectoryHandle; fileName: string }> {
    const models = await root.getDirectoryHandle(MODELS_DIRECTORY, { create });
    const segments = getModelPathSegments(input);
    const fileName = segments.pop();
    if (fileName === undefined) {
        throw new TypeError('Model storage path must include a file name');
    }
    let directory = models;
    for (const segment of segments) {
        directory = await directory.getDirectoryHandle(segment, { create });
    }
    return { directory, fileName };
}

export async function readAll(file: ReadableSyncFileHandle, expectedSizeBytes?: number): Promise<ArrayBuffer | null> {
    const access = await file.createSyncAccessHandle({ mode: 'read-only' });
    try {
        const size = access.getSize();
        if (expectedSizeBytes !== undefined && size !== expectedSizeBytes) {
            return null;
        }
        const output = new Uint8Array(size);
        let offset = 0;
        while (offset < output.byteLength) {
            const end = Math.min(offset + READ_CHUNK_BYTES, output.byteLength);
            const bytesRead = access.read(output.subarray(offset, end), { at: offset });
            if (bytesRead <= 0) {
                throw new Error(`OPFS read stopped after ${String(offset)} of ${String(output.byteLength)} bytes`);
            }
            offset += bytesRead;
        }
        return output.buffer;
    } finally {
        access.close();
    }
}

export async function withModelLock<Result>(
    locks: ModelStorageLockPort,
    input: { family: string; modelId: string },
    operation: () => Promise<Result>
): Promise<Result> {
    const lease = await locks.acquireExclusive(modelLockName(input));
    try {
        return await operation();
    } finally {
        await lease.release();
    }
}
