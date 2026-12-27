import {
    type MODEL_STORAGE_REQUEST_TYPE,
    MODEL_STORAGE_RESPONSE_TYPE,
    MODEL_STORAGE_TRANSFER_TYPE,
    type ModelStorageTransferMessage,
    type ModelStorageWorkerRequest,
} from '../../models/ModelStorageWorkerProtocol';

import {
    MODELS_DIRECTORY,
    RENDERS_DIRECTORY,
    getTemporaryWriteId,
    isNotFoundError,
    partialLockName,
    readAll,
    resolveModelLocation,
    requireReadableSyncFileHandle,
    serializeError,
    withModelLock,
    type ModelStorageRuntimeContext,
} from './locks';

type ReadModelRequest = Extract<ModelStorageWorkerRequest, { type: typeof MODEL_STORAGE_REQUEST_TYPE.readModel }>;
type DeleteModelRequest = Extract<ModelStorageWorkerRequest, { type: typeof MODEL_STORAGE_REQUEST_TYPE.deleteModel }>;
type CheckModelRequest = Extract<ModelStorageWorkerRequest, { type: typeof MODEL_STORAGE_REQUEST_TYPE.checkModel }>;
type VerifyModelRequest = Extract<ModelStorageWorkerRequest, { type: typeof MODEL_STORAGE_REQUEST_TYPE.verifyModel }>;
type MeasureStorageRequest = Extract<
    ModelStorageWorkerRequest,
    { type: typeof MODEL_STORAGE_REQUEST_TYPE.measureStorage }
>;

export async function readModel(request: ReadModelRequest, context: ModelStorageRuntimeContext): Promise<void> {
    const { destinationPort } = request;
    try {
        await withModelLock(context.locks, request, async () => {
            const root = await context.getRoot();
            const { directory, fileName } = await resolveModelLocation(root, request, false);
            const file = requireReadableSyncFileHandle(await directory.getFileHandle(fileName, { create: false }));
            const modelData = await readAll(file, request.expectedSizeBytes);
            const validDigest =
                modelData !== null &&
                (request.expectedSha256 === undefined || (await context.sha256(modelData)) === request.expectedSha256);
            if (!validDigest) {
                await directory.removeEntry(fileName);
                destinationPort.close();
                context.postResponse({
                    type: MODEL_STORAGE_RESPONSE_TYPE.readComplete,
                    requestId: request.requestId,
                    found: false,
                });
                return;
            }
            const message: ModelStorageTransferMessage = { type: MODEL_STORAGE_TRANSFER_TYPE.modelData, modelData };
            destinationPort.postMessage(message, [modelData]);
            destinationPort.close();
            context.postResponse({
                type: MODEL_STORAGE_RESPONSE_TYPE.readComplete,
                requestId: request.requestId,
                found: true,
            });
        });
    } catch (error) {
        if (isNotFoundError(error)) {
            destinationPort.close();
            context.postResponse({
                type: MODEL_STORAGE_RESPONSE_TYPE.readComplete,
                requestId: request.requestId,
                found: false,
            });
            return;
        }
        const serialized = serializeError(error);
        const message: ModelStorageTransferMessage = {
            type: MODEL_STORAGE_TRANSFER_TYPE.modelError,
            ...serialized,
        };
        destinationPort.postMessage(message);
        destinationPort.close();
        throw error;
    }
}

export async function deleteModel(request: DeleteModelRequest, context: ModelStorageRuntimeContext): Promise<void> {
    await withModelLock(context.locks, request, async () => {
        try {
            const root = await context.getRoot();
            const { directory, fileName } = await resolveModelLocation(root, request, false);
            await directory.removeEntry(fileName);
        } catch (error) {
            if (!isNotFoundError(error)) {
                throw error;
            }
        }
    });
    context.postResponse({ type: MODEL_STORAGE_RESPONSE_TYPE.modelDeleted, requestId: request.requestId });
}

export async function checkModel(request: CheckModelRequest, context: ModelStorageRuntimeContext): Promise<void> {
    let cached = true;
    try {
        const root = await context.getRoot();
        const { directory, fileName } = await resolveModelLocation(root, request, false);
        await directory.getFileHandle(fileName, { create: false });
    } catch (error) {
        if (!isNotFoundError(error)) {
            throw error;
        }
        cached = false;
    }
    context.postResponse({ type: MODEL_STORAGE_RESPONSE_TYPE.modelChecked, requestId: request.requestId, cached });
}

export async function verifyModel(request: VerifyModelRequest, context: ModelStorageRuntimeContext): Promise<void> {
    let verified = false;
    await withModelLock(context.locks, request, async () => {
        try {
            const root = await context.getRoot();
            const { directory, fileName } = await resolveModelLocation(root, request, false);
            const file = requireReadableSyncFileHandle(await directory.getFileHandle(fileName, { create: false }));
            const modelData = await readAll(file, request.expectedSizeBytes);
            verified = modelData !== null && (await context.sha256(modelData)) === request.expectedSha256;
            if (!verified) {
                await directory.removeEntry(fileName);
            }
        } catch (error) {
            if (!isNotFoundError(error)) {
                throw error;
            }
        }
    });
    context.postResponse({
        type: MODEL_STORAGE_RESPONSE_TYPE.modelVerified,
        requestId: request.requestId,
        verified,
    });
}

async function sweepStalePartials(
    directory: FileSystemDirectoryHandle,
    context: ModelStorageRuntimeContext
): Promise<void> {
    if (typeof Reflect.get(directory, Symbol.asyncIterator) !== 'function') {
        return;
    }
    for await (const [name, handle] of directory as AsyncIterable<
        [string, FileSystemFileHandle | FileSystemDirectoryHandle]
    >) {
        if (handle.kind === 'directory') {
            await sweepStalePartials(handle, context);
            continue;
        }
        const writeId = getTemporaryWriteId(name);
        if (writeId === null) {
            continue;
        }
        const lease = await context.locks.tryAcquireExclusive(partialLockName(writeId));
        if (lease === null) {
            continue;
        }
        try {
            await directory.removeEntry(name).catch((error: unknown) => {
                if (!isNotFoundError(error)) {
                    throw error;
                }
            });
        } finally {
            await lease.release();
        }
    }
}

export async function sweepModelPartials(context: ModelStorageRuntimeContext): Promise<void> {
    try {
        const root = await context.getRoot();
        await sweepStalePartials(await root.getDirectoryHandle(MODELS_DIRECTORY, { create: false }), context);
    } catch (error) {
        if (!isNotFoundError(error)) {
            throw error;
        }
    }
}

async function measureDirectory(directory: FileSystemDirectoryHandle, scavengeModelPartials: boolean): Promise<number> {
    let usedBytes = 0;
    for await (const [name, handle] of directory as AsyncIterable<
        [string, FileSystemFileHandle | FileSystemDirectoryHandle]
    >) {
        if (handle.kind === 'file') {
            const temporaryWriteId = scavengeModelPartials ? getTemporaryWriteId(name) : null;
            if (temporaryWriteId !== null) {
                continue;
            }
            usedBytes += (await handle.getFile()).size;
        } else {
            usedBytes += await measureDirectory(handle, scavengeModelPartials);
        }
    }
    return usedBytes;
}

export async function measureStorage(
    request: MeasureStorageRequest,
    context: ModelStorageRuntimeContext
): Promise<void> {
    await sweepModelPartials(context);
    const root = await context.getRoot();
    let usedBytes = 0;
    for (const name of [MODELS_DIRECTORY, RENDERS_DIRECTORY]) {
        try {
            usedBytes += await measureDirectory(
                await root.getDirectoryHandle(name, { create: false }),
                name === MODELS_DIRECTORY
            );
        } catch (error) {
            if (!isNotFoundError(error)) {
                throw error;
            }
        }
    }
    context.postResponse({
        type: MODEL_STORAGE_RESPONSE_TYPE.storageMeasured,
        requestId: request.requestId,
        usedBytes,
    });
}
