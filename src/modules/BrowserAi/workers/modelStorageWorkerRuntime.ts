import { extractSingleGuardedZipEntry } from '#/infra/archive/extractSingleGuardedZipEntry';

import {
    MODEL_STORAGE_REQUEST_TYPE,
    MODEL_STORAGE_RESPONSE_TYPE,
    type ModelStorageWorkerRequest,
    type ModelStorageWorkerResponse,
} from '../models/ModelStorageWorkerProtocol';

import {
    browserLocks,
    defaultSha256,
    serializeError,
    type ModelStorageArchiveExtractor,
    type ModelStorageLockPort,
    type ModelStorageRuntimeContext,
} from './modelStorage/locks';
import { checkModel, deleteModel, measureStorage, readModel, verifyModel } from './modelStorage/reads';
import { createModelStorageWrites } from './modelStorage/writes';

type CreateModelStorageRequestHandlerInput = {
    getRoot: () => Promise<FileSystemDirectoryHandle>;
    postResponse: (response: ModelStorageWorkerResponse) => void;
    sha256?: (bytes: ArrayBuffer) => Promise<string>;
    extractArchive?: ModelStorageArchiveExtractor;
    locks?: ModelStorageLockPort;
};

export function createModelStorageRequestHandler({
    getRoot,
    postResponse,
    sha256 = defaultSha256,
    extractArchive = extractSingleGuardedZipEntry,
    locks = browserLocks,
}: CreateModelStorageRequestHandlerInput): (request: ModelStorageWorkerRequest) => Promise<void> {
    const context: ModelStorageRuntimeContext = { extractArchive, getRoot, locks, postResponse, sha256 };
    const writes = createModelStorageWrites(context);

    return async function handleModelStorageRequest(request: ModelStorageWorkerRequest): Promise<void> {
        try {
            if (request.type === MODEL_STORAGE_REQUEST_TYPE.readModel) {
                await readModel(request, context);
                return;
            }
            if (request.type === MODEL_STORAGE_REQUEST_TYPE.beginModelWrite) {
                await writes.beginModelWrite(request);
                return;
            }
            if (request.type === MODEL_STORAGE_REQUEST_TYPE.writeModelChunk) {
                await writes.writeModelChunk(request);
                return;
            }
            if (request.type === MODEL_STORAGE_REQUEST_TYPE.commitModelWrite) {
                await writes.commitModelWrite(request);
                return;
            }
            if (request.type === MODEL_STORAGE_REQUEST_TYPE.abortModelWrite) {
                await writes.abortModelWrite(request.writeId);
                postResponse({ type: MODEL_STORAGE_RESPONSE_TYPE.writeAborted, requestId: request.requestId });
                return;
            }
            if (request.type === MODEL_STORAGE_REQUEST_TYPE.deleteModel) {
                await deleteModel(request, context);
                return;
            }
            if (request.type === MODEL_STORAGE_REQUEST_TYPE.checkModel) {
                await checkModel(request, context);
                return;
            }
            if (request.type === MODEL_STORAGE_REQUEST_TYPE.verifyModel) {
                await verifyModel(request, context);
                return;
            }
            await measureStorage(request, context);
        } catch (error) {
            postResponse({
                type: MODEL_STORAGE_RESPONSE_TYPE.error,
                requestId: request.requestId,
                ...serializeError(error),
            });
        }
    };
}
