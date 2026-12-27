import {
    type MODEL_STORAGE_REQUEST_TYPE,
    MODEL_STORAGE_RESPONSE_TYPE,
    type ModelStorageWorkerRequest,
} from '../../models/ModelStorageWorkerProtocol';

import {
    TEMPORARY_MODEL_PREFIX,
    TEMPORARY_MODEL_SUFFIX,
    isNotFoundError,
    modelLockName,
    partialLockName,
    readAll,
    requireMovableSyncFileHandle,
    resolveModelLocation,
    type ModelStorageLockLease,
    type ModelStorageRuntimeContext,
    type MovableSyncFileHandle,
    type SyncAccessHandle,
} from './locks';
import { sweepModelPartials } from './reads';

type BeginModelWriteRequest = Extract<
    ModelStorageWorkerRequest,
    { type: typeof MODEL_STORAGE_REQUEST_TYPE.beginModelWrite }
>;
type WriteModelChunkRequest = Extract<
    ModelStorageWorkerRequest,
    { type: typeof MODEL_STORAGE_REQUEST_TYPE.writeModelChunk }
>;
type CommitModelWriteRequest = Extract<
    ModelStorageWorkerRequest,
    { type: typeof MODEL_STORAGE_REQUEST_TYPE.commitModelWrite }
>;

type WriteSession = {
    access: SyncAccessHandle | null;
    abortController: AbortController;
    archive: boolean;
    directory: FileSystemDirectoryHandle;
    expectedSha256?: string;
    expectedSizeBytes?: number;
    file: MovableSyncFileHandle;
    fileName: string;
    modelId: string;
    modelLease: ModelStorageLockLease;
    offset: number;
    partialLease: ModelStorageLockLease;
    released: boolean;
    terminalPromise: Promise<void> | null;
    temporaryName: string;
};

type ModelStorageWriteState = {
    context: ModelStorageRuntimeContext;
    writes: Map<string, WriteSession>;
};

type StoredContent = {
    extractedPath: string | null;
    storedBytes: number;
};

export type ModelStorageWriteOperations = {
    abortModelWrite: (writeId: string) => Promise<void>;
    beginModelWrite: (request: BeginModelWriteRequest) => Promise<void>;
    commitModelWrite: (request: CommitModelWriteRequest) => Promise<void>;
    writeModelChunk: (request: WriteModelChunkRequest) => Promise<void>;
};

function throwIfAborted(session: WriteSession): void {
    if (session.abortController.signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
    }
}

function closeWriteAccess(session: WriteSession): void {
    if (session.access === null) {
        return;
    }
    session.access.flush();
    session.access.close();
    session.access = null;
}

async function removeTemporaryFile(session: WriteSession): Promise<void> {
    await session.directory.removeEntry(session.temporaryName).catch((error: unknown) => {
        if (!isNotFoundError(error)) {
            throw error;
        }
    });
}

async function releaseWriteSession(
    state: ModelStorageWriteState,
    writeId: string,
    session: WriteSession,
    removePartial: boolean
): Promise<void> {
    if (session.released) {
        return;
    }
    session.released = true;
    if (state.writes.get(writeId) === session) {
        state.writes.delete(writeId);
    }
    try {
        if (session.access !== null) {
            session.access.close();
            session.access = null;
        }
    } finally {
        try {
            if (removePartial) {
                await removeTemporaryFile(session);
            }
        } finally {
            try {
                await session.partialLease.release();
            } finally {
                await session.modelLease.release();
            }
        }
    }
}

async function abortWrite(state: ModelStorageWriteState, writeId: string): Promise<void> {
    const session = state.writes.get(writeId);
    if (!session) {
        return;
    }
    session.abortController.abort();
    if (session.terminalPromise !== null) {
        await Promise.allSettled([session.terminalPromise]);
        return;
    }
    await releaseWriteSession(state, writeId, session, true);
}

async function beginModelWrite(state: ModelStorageWriteState, request: BeginModelWriteRequest): Promise<void> {
    if (state.writes.has(request.writeId)) {
        throw new Error(`Model write already exists: ${request.writeId}`);
    }
    await sweepModelPartials(state.context);
    const modelLease = await state.context.locks.acquireExclusive(modelLockName(request));
    const temporaryName = `${TEMPORARY_MODEL_PREFIX}${request.writeId}${TEMPORARY_MODEL_SUFFIX}`;
    let directory: FileSystemDirectoryHandle | null = null;
    let partialLease: ModelStorageLockLease | null = null;
    let access: SyncAccessHandle | null = null;
    try {
        const root = await state.context.getRoot();
        const location = await resolveModelLocation(root, request, true);
        directory = location.directory;
        partialLease = await state.context.locks.acquireExclusive(partialLockName(request.writeId));
        const file = requireMovableSyncFileHandle(await directory.getFileHandle(temporaryName, { create: true }));
        access = await file.createSyncAccessHandle({ mode: 'readwrite' });
        access.truncate(0);
        state.writes.set(request.writeId, {
            access,
            abortController: new AbortController(),
            archive: request.archive,
            directory,
            expectedSha256: request.expectedSha256,
            expectedSizeBytes: request.expectedSizeBytes,
            file,
            fileName: location.fileName,
            modelId: request.modelId,
            modelLease,
            offset: 0,
            partialLease,
            released: false,
            terminalPromise: null,
            temporaryName,
        });
    } catch (error) {
        access?.close();
        if (directory !== null) {
            await Promise.allSettled([directory.removeEntry(temporaryName)]);
        }
        await partialLease?.release();
        await modelLease.release();
        throw error;
    }
    state.context.postResponse({ type: MODEL_STORAGE_RESPONSE_TYPE.writeBegun, requestId: request.requestId });
}

async function writeModelChunk(state: ModelStorageWriteState, request: WriteModelChunkRequest): Promise<void> {
    const session = state.writes.get(request.writeId);
    if (!session?.access) {
        throw new Error(`Unknown model write: ${request.writeId}`);
    }
    try {
        throwIfAborted(session);
        const chunk = new Uint8Array(request.chunk);
        if (session.expectedSizeBytes !== undefined && session.offset + chunk.byteLength > session.expectedSizeBytes) {
            throw new Error(
                `Model byte limit exceeded for ${session.modelId}: expected at most ${String(session.expectedSizeBytes)} bytes`
            );
        }
        const bytesWritten = session.access.write(chunk, { at: session.offset });
        if (bytesWritten !== chunk.byteLength) {
            throw new Error(`OPFS wrote ${String(bytesWritten)} of ${String(chunk.byteLength)} model bytes`);
        }
        session.offset += bytesWritten;
        state.context.postResponse({
            type: MODEL_STORAGE_RESPONSE_TYPE.chunkWritten,
            requestId: request.requestId,
            bytesWritten,
        });
    } catch (error) {
        await abortWrite(state, request.writeId);
        throw error;
    }
}

async function verifyDownloadedBytes(
    state: ModelStorageWriteState,
    request: CommitModelWriteRequest,
    session: WriteSession,
    downloadedBytes: ArrayBuffer
): Promise<void> {
    state.context.postResponse({
        type: MODEL_STORAGE_RESPONSE_TYPE.writeProgress,
        requestId: request.requestId,
        stage: 'verifying',
    });
    const actualSha256 = await state.context.sha256(downloadedBytes);
    throwIfAborted(session);
    if (actualSha256 !== session.expectedSha256) {
        throw new Error(
            `Integrity check failed for ${session.modelId}: expected ${String(session.expectedSha256)}, got ${actualSha256}`
        );
    }
}

async function extractArchivedModel(
    state: ModelStorageWriteState,
    request: CommitModelWriteRequest,
    session: WriteSession,
    downloadedBytes: ArrayBuffer
): Promise<StoredContent> {
    state.context.postResponse({
        type: MODEL_STORAGE_RESPONSE_TYPE.writeProgress,
        requestId: request.requestId,
        stage: 'extracting',
    });
    const extracted = await state.context.extractArchive({
        bytes: new Uint8Array(downloadedBytes),
        suffix: '.onnx',
        signal: session.abortController.signal,
    });
    throwIfAborted(session);
    const access = await session.file.createSyncAccessHandle({ mode: 'readwrite' });
    session.access = access;
    access.truncate(0);
    const bytesWritten = access.write(extracted.data, { at: 0 });
    if (bytesWritten !== extracted.data.byteLength) {
        throw new Error(
            `OPFS wrote ${String(bytesWritten)} of ${String(extracted.data.byteLength)} extracted model bytes`
        );
    }
    closeWriteAccess(session);
    return { extractedPath: extracted.path, storedBytes: bytesWritten };
}

async function prepareStoredBytes(
    state: ModelStorageWriteState,
    request: CommitModelWriteRequest,
    session: WriteSession
): Promise<StoredContent> {
    let storedBytes = session.offset;
    let extractedPath: string | null = null;
    let downloadedBytes: ArrayBuffer | null = null;
    const requiresReverification = session.expectedSha256 !== undefined || session.archive;
    if (requiresReverification) {
        downloadedBytes = await readAll(session.file, session.expectedSizeBytes);
        if (downloadedBytes === null) {
            throw new Error(`Size check failed for ${session.modelId} while reopening downloaded bytes`);
        }
    }
    if (session.expectedSha256 !== undefined && downloadedBytes !== null) {
        await verifyDownloadedBytes(state, request, session, downloadedBytes);
    }
    if (session.archive && downloadedBytes !== null) {
        const extracted = await extractArchivedModel(state, request, session, downloadedBytes);
        storedBytes = extracted.storedBytes;
        extractedPath = extracted.extractedPath;
    }
    if (requiresReverification) {
        state.context.postResponse({
            type: MODEL_STORAGE_RESPONSE_TYPE.writeProgress,
            requestId: request.requestId,
            stage: 'storing',
        });
    }
    return { extractedPath, storedBytes };
}

async function removeCommittedFile(session: WriteSession): Promise<void> {
    try {
        await session.directory.removeEntry(session.fileName);
    } catch (removeError) {
        if (!isNotFoundError(removeError)) {
            throw removeError;
        }
    }
}

async function settleFailedCommit(
    state: ModelStorageWriteState,
    request: CommitModelWriteRequest,
    session: WriteSession,
    moved: boolean
): Promise<void> {
    try {
        if (moved && session.abortController.signal.aborted) {
            await removeCommittedFile(session);
        }
    } finally {
        await releaseWriteSession(state, request.writeId, session, true);
    }
}

async function executeCommit(
    state: ModelStorageWriteState,
    request: CommitModelWriteRequest,
    session: WriteSession
): Promise<void> {
    let moved = false;
    try {
        throwIfAborted(session);
        if (session.expectedSizeBytes !== undefined && session.offset !== session.expectedSizeBytes) {
            throw new Error(
                `Size check failed for ${session.modelId}: expected ${String(session.expectedSizeBytes)} bytes, got ${String(session.offset)}`
            );
        }
        closeWriteAccess(session);
        const { extractedPath, storedBytes } = await prepareStoredBytes(state, request, session);
        throwIfAborted(session);
        await session.file.move(session.directory, session.fileName);
        moved = true;
        throwIfAborted(session);
        await releaseWriteSession(state, request.writeId, session, false);
        state.context.postResponse({
            type: MODEL_STORAGE_RESPONSE_TYPE.writeCommitted,
            requestId: request.requestId,
            storedBytes,
            extractedPath,
        });
    } catch (error) {
        await settleFailedCommit(state, request, session, moved);
        throw error;
    }
}

async function commitModelWrite(state: ModelStorageWriteState, request: CommitModelWriteRequest): Promise<void> {
    const session = state.writes.get(request.writeId);
    if (!session) {
        throw new Error(`Unknown model write: ${request.writeId}`);
    }
    if (session.terminalPromise !== null) {
        throw new Error(`Model write is already committing: ${request.writeId}`);
    }
    const terminalPromise = Promise.resolve().then(() => executeCommit(state, request, session));
    session.terminalPromise = terminalPromise;
    await terminalPromise;
}

export function createModelStorageWrites(context: ModelStorageRuntimeContext): ModelStorageWriteOperations {
    const state: ModelStorageWriteState = { context, writes: new Map() };
    return {
        abortModelWrite: (writeId) => abortWrite(state, writeId),
        beginModelWrite: (request) => beginModelWrite(state, request),
        commitModelWrite: (request) => commitModelWrite(state, request),
        writeModelChunk: (request) => writeModelChunk(state, request),
    };
}
