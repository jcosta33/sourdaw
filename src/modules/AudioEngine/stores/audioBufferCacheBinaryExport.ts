import { logger } from '#/infra/logger/appLogger';
import { awaitRequest } from '#/infra/storage/awaitIndexedDb';

import {
    AUDIO_BUFFER_METADATA_STORE as META_STORE_NAME,
    AUDIO_BUFFER_PCM_STORE as STORE_NAME,
} from '../models/AudioBufferStorageSchema';
import { type PreparedAudioBufferMetadata as BufferMeta } from '../transformers/audioBufferPersistenceIdentity';
import {
    hasMatchingStoredPcmMetadata,
    isValidBufferMetadata,
    readOrdinaryStoredBuffer,
    recordSizeInBytes,
    type OrdinaryStoredBuffer,
} from '../transformers/ordinaryStoredAudioPcm';

import { readOrdinaryPcmAndMetadata } from './audioBufferCacheRows';

import type { createPreparedAudioBufferLifecycle } from './preparedAudioBufferLifecycle';

export type ExportableAudioBuffer = {
    sampleRate: number;
    numberOfChannels: number;
    length: number;
    freezeProjectId?: number;
    readChannelSlice: (channel: number, startFrame: number, frameCount: number) => Float32Array | Promise<Float32Array>;
};

/** A resident buffer and its freeze owner, taken synchronously when an export opened. */
export type CapturedResidentAudioBuffer = {
    buffer: AudioBuffer;
    owner: { freezeProjectId: number | undefined } | undefined;
};

type CaptureAudioBuffersForExportDeps = {
    ids: string[];
    cache: ReadonlyMap<string, AudioBuffer>;
    capturedResidentBuffers: ReadonlyMap<string, CapturedResidentAudioBuffer>;
    residentFreezeProjectIdById: ReadonlyMap<string, number | undefined>;
    openDb: () => Promise<IDBDatabase>;
    refreshAccessTime: (id: string) => void;
    preparedAudioBufferLifecycle: ReturnType<typeof createPreparedAudioBufferLifecycle>;
    captureStoredExportAuthority: (id: string, metadata: BufferMeta | undefined) => (() => boolean) | null;
};

function createResidentReader(buffer: AudioBuffer, freezeProjectId: number | undefined): ExportableAudioBuffer {
    const entry: ExportableAudioBuffer = {
        sampleRate: buffer.sampleRate,
        numberOfChannels: buffer.numberOfChannels,
        length: buffer.length,
        readChannelSlice(channel: number, startFrame: number, frameCount: number): Float32Array {
            const channelData = buffer.getChannelData(channel);
            return channelData.subarray(startFrame, startFrame + frameCount);
        },
    };
    if (freezeProjectId !== undefined) {
        entry.freezeProjectId = freezeProjectId;
    }
    return entry;
}

function createStoredReader(
    data: OrdinaryStoredBuffer,
    freezeProjectId: number | undefined,
    isCurrent: () => boolean
): ExportableAudioBuffer {
    let length: number;
    if ('channelData' in data) {
        length = data.channelData[0]?.length ?? 0;
    } else {
        length = (data.channelBlobs[0]?.size ?? 0) / Float32Array.BYTES_PER_ELEMENT;
    }

    const entry: ExportableAudioBuffer = {
        sampleRate: data.sampleRate,
        numberOfChannels: data.numberOfChannels,
        length,
        readChannelSlice(
            channel: number,
            startFrame: number,
            frameCount: number
        ): Float32Array | Promise<Float32Array> {
            if (!isCurrent()) {
                throw new Error('Stored PCM export was superseded');
            }
            if ('channelData' in data) {
                const channelData = data.channelData[channel];
                if (!channelData) {
                    throw new Error(`Missing stored PCM channel ${String(channel)}`);
                }
                return channelData.subarray(startFrame, startFrame + frameCount);
            }
            const blob = data.channelBlobs[channel];
            if (!blob) {
                throw new Error(`Missing stored PCM blob channel ${String(channel)}`);
            }
            const startByte = startFrame * Float32Array.BYTES_PER_ELEMENT;
            const endByte = (startFrame + frameCount) * Float32Array.BYTES_PER_ELEMENT;
            return blob
                .slice(startByte, endByte)
                .arrayBuffer()
                .then((buffer) => {
                    if (!isCurrent()) {
                        throw new Error('Stored PCM export was superseded');
                    }
                    if (buffer.byteLength !== endByte - startByte) {
                        throw new Error('Stored PCM range has an unexpected length');
                    }
                    return new Float32Array(buffer);
                });
        },
    };
    if (freezeProjectId !== undefined) {
        entry.freezeProjectId = freezeProjectId;
    }
    return entry;
}

async function readMetadataForExport(
    ids: string[],
    openDb: () => Promise<IDBDatabase>,
    preparedAudioBufferLifecycle: ReturnType<typeof createPreparedAudioBufferLifecycle>
): Promise<{ metadataById: Map<string, BufferMeta>; temporaryIds: Set<string> }> {
    const metadataById = new Map<string, BufferMeta>();
    const temporaryIds = new Set(ids.filter((id) => preparedAudioBufferLifecycle.shouldSuppressNonLeaseRead(id, null)));
    try {
        const db = await openDb();
        const tx = db.transaction(META_STORE_NAME, 'readonly');
        const metaStore = tx.objectStore(META_STORE_NAME);
        const metadataRows = await Promise.all(
            ids.map((id) => awaitRequest(metaStore.get(id) as IDBRequest<BufferMeta | undefined>))
        );
        for (let index = 0; index < ids.length; index += 1) {
            const metadata = metadataRows[index];
            const id = ids[index];
            if (id === undefined || !metadata) {
                continue;
            }
            metadataById.set(id, metadata);
            if (
                preparedAudioBufferLifecycle.shouldSuppressNonLeaseRead(
                    id,
                    preparedAudioBufferLifecycle.readPreparedOwner(metadata)
                )
            ) {
                temporaryIds.add(id);
            }
        }
    } catch (error) {
        logger.warn('[audioBufferCache] Binary export could not read buffer metadata from IndexedDB', { ids, error });
    }
    return { metadataById, temporaryIds };
}

async function readEvictedBuffersForExport(input: {
    missingIds: string[];
    metadataById: ReadonlyMap<string, BufferMeta>;
    result: Record<string, ExportableAudioBuffer>;
    openDb: () => Promise<IDBDatabase>;
    refreshAccessTime: (id: string) => void;
    preparedAudioBufferLifecycle: ReturnType<typeof createPreparedAudioBufferLifecycle>;
    captureStoredExportAuthority: CaptureAudioBuffersForExportDeps['captureStoredExportAuthority'];
}): Promise<void> {
    const {
        missingIds,
        metadataById,
        result,
        openDb,
        refreshAccessTime,
        preparedAudioBufferLifecycle,
        captureStoredExportAuthority,
    } = input;
    try {
        const db = await openDb();
        for (const id of missingIds) {
            const transaction = db.transaction([STORE_NAME, META_STORE_NAME], 'readonly');
            const [storedData, metadata] = await readOrdinaryPcmAndMetadata(transaction, id);
            const data = readOrdinaryStoredBuffer(storedData);
            const durableOwner = preparedAudioBufferLifecycle.readPreparedOwner(metadata);
            if (
                data === null ||
                !hasMatchingStoredPcmMetadata(data, metadata) ||
                (metadata !== undefined && !isValidBufferMetadata(metadata, recordSizeInBytes(data))) ||
                preparedAudioBufferLifecycle.shouldSuppressNonLeaseRead(id, durableOwner)
            ) {
                continue;
            }
            const isCurrent = captureStoredExportAuthority(id, metadata);
            if (!isCurrent) {
                continue;
            }
            refreshAccessTime(id);
            const freezeProjectId = metadata?.freezeProjectId ?? metadataById.get(id)?.freezeProjectId;
            result[id] = createStoredReader(data, freezeProjectId, isCurrent);
        }
    } catch (error) {
        logger.warn('[audioBufferCache] Binary export could not read evicted buffers from IndexedDB', {
            unresolvedIds: missingIds.filter((id) => !(id in result)),
            error,
        });
    }
}

export async function captureAudioBuffersForExport({
    ids,
    cache,
    capturedResidentBuffers,
    residentFreezeProjectIdById,
    openDb,
    refreshAccessTime,
    preparedAudioBufferLifecycle,
    captureStoredExportAuthority,
}: CaptureAudioBuffersForExportDeps): Promise<Record<string, ExportableAudioBuffer>> {
    const result: Record<string, ExportableAudioBuffer> = {};
    const { metadataById, temporaryIds } = await readMetadataForExport(ids, openDb, preparedAudioBufferLifecycle);

    for (const id of ids) {
        if (temporaryIds.has(id)) {
            continue;
        }
        const captured = capturedResidentBuffers.get(id);
        const buffer = captured?.buffer ?? cache.get(id);
        if (!buffer) {
            continue;
        }
        refreshAccessTime(id);
        let freezeProjectId = metadataById.get(id)?.freezeProjectId;
        if (captured?.owner) {
            freezeProjectId = captured.owner.freezeProjectId;
        } else if (residentFreezeProjectIdById.has(id)) {
            freezeProjectId = residentFreezeProjectIdById.get(id);
        }
        result[id] = createResidentReader(buffer, freezeProjectId);
    }

    const missingIds = ids.filter((id) => !(id in result) && !temporaryIds.has(id));
    if (missingIds.length === 0) {
        return result;
    }

    await readEvictedBuffersForExport({
        missingIds,
        metadataById,
        result,
        openDb,
        refreshAccessTime,
        preparedAudioBufferLifecycle,
        captureStoredExportAuthority,
    });
    return result;
}
