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
} from '../transformers/ordinaryStoredAudioPcm';

import { encodeStoredPcmChannels, float32ToBase64, type ExportedAudioBuffer } from './audioBufferCacheArchive';
import {
    captureAudioBuffersForExport,
    openAudioBufferExport,
    type CapturedResidentAudioBuffer,
    type ExportableAudioBuffer,
    type OpenAudioBufferExport,
} from './audioBufferCacheBinaryExport';
import { openAudioBufferCacheDatabase } from './audioBufferCacheConnection';
import { captureStoredExportAuthority } from './audioBufferCacheDurability';
import { preparedAudioBufferLifecycle } from './audioBufferCacheLifecycle';
import { refreshAccessTime, residentAudioBuffers, residentFreezeProjectIds } from './audioBufferCacheResidency';
import { readOrdinaryPcmAndMetadata } from './audioBufferCacheRows';

async function readBufferMetadata(metadataStore: IDBObjectStore, id: string): Promise<BufferMeta | undefined> {
    const metadata: BufferMeta | undefined = await awaitRequest(metadataStore.get(id));
    return metadata;
}

async function readExportMetadata(ids: readonly string[], temporaryIds: Set<string>): Promise<Map<string, BufferMeta>> {
    const metadataById = new Map<string, BufferMeta>();
    try {
        const db = await openAudioBufferCacheDatabase();
        const tx = db.transaction(META_STORE_NAME, 'readonly');
        const metaStore = tx.objectStore(META_STORE_NAME);
        const metadataRows = await Promise.all(ids.map((id) => readBufferMetadata(metaStore, id)));
        for (const [index, id] of ids.entries()) {
            const metadata = metadataRows[index];
            if (!metadata) {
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
        logger.warn('[audioBufferCache] Export could not read buffer metadata from IndexedDB', { ids, error });
    }
    return metadataById;
}

type ExportResidentAudioBuffersInput = {
    ids: readonly string[];
    metadataById: ReadonlyMap<string, BufferMeta>;
    temporaryIds: ReadonlySet<string>;
    result: Record<string, ExportedAudioBuffer>;
};

async function exportResidentAudioBuffers({
    ids,
    metadataById,
    temporaryIds,
    result,
}: ExportResidentAudioBuffersInput): Promise<void> {
    // Pass 1: serialize buffers already in the in-memory cache
    for (const id of ids) {
        if (temporaryIds.has(id)) {
            continue;
        }
        const buf = residentAudioBuffers.get(id);
        if (!buf) {
            continue;
        }
        refreshAccessTime(id);
        const exported: ExportedAudioBuffer = {
            sampleRate: buf.sampleRate,
            numberOfChannels: buf.numberOfChannels,
            channelData: await Promise.all(
                Array.from({ length: buf.numberOfChannels }, (_, ch) =>
                    float32ToBase64(new Float32Array(buf.getChannelData(ch)))
                )
            ),
        };
        let freezeProjectId = metadataById.get(id)?.freezeProjectId;
        if (residentFreezeProjectIds.has(id)) {
            freezeProjectId = residentFreezeProjectIds.get(id);
        }
        if (freezeProjectId !== undefined) {
            exported.freezeProjectId = freezeProjectId;
        }
        result[id] = exported;
    }
}

type ExportStoredAudioBuffersInput = {
    missingIds: readonly string[];
    metadataById: ReadonlyMap<string, BufferMeta>;
    result: Record<string, ExportedAudioBuffer>;
};

function readExportableStoredBuffer(
    id: string,
    storedData: unknown,
    metadata: BufferMeta | undefined
): ReturnType<typeof readOrdinaryStoredBuffer> {
    const data = readOrdinaryStoredBuffer(storedData);
    const durableOwner = preparedAudioBufferLifecycle.readPreparedOwner(metadata);
    if (
        data === null ||
        !hasMatchingStoredPcmMetadata(data, metadata) ||
        (metadata !== undefined && !isValidBufferMetadata(metadata, recordSizeInBytes(data))) ||
        preparedAudioBufferLifecycle.shouldSuppressNonLeaseRead(id, durableOwner)
    ) {
        return null;
    }
    return data;
}

async function exportStoredAudioBuffer(
    db: IDBDatabase,
    id: string,
    metadataById: ReadonlyMap<string, BufferMeta>
): Promise<ExportedAudioBuffer | undefined> {
    const transaction = db.transaction([STORE_NAME, META_STORE_NAME], 'readonly');
    const [storedData, metadata] = await readOrdinaryPcmAndMetadata(transaction, id);
    const data = readExportableStoredBuffer(id, storedData, metadata);
    if (data === null) {
        return undefined;
    }
    const isCurrent = captureStoredExportAuthority(id, metadata);
    if (!isCurrent) {
        return undefined;
    }
    refreshAccessTime(id);
    const channelData = await encodeStoredPcmChannels(data);
    if (!isCurrent()) {
        return undefined;
    }
    const exported: ExportedAudioBuffer = {
        sampleRate: data.sampleRate,
        numberOfChannels: data.numberOfChannels,
        channelData,
    };
    const freezeProjectId = metadata?.freezeProjectId ?? metadataById.get(id)?.freezeProjectId;
    if (freezeProjectId !== undefined) {
        exported.freezeProjectId = freezeProjectId;
    }
    return exported;
}

async function exportStoredAudioBuffers({
    missingIds,
    metadataById,
    result,
}: ExportStoredAudioBuffersInput): Promise<void> {
    try {
        const db = await openAudioBufferCacheDatabase();
        for (const id of missingIds) {
            const exported = await exportStoredAudioBuffer(db, id, metadataById);
            if (exported !== undefined) {
                result[id] = exported;
            }
        }
    } catch (error) {
        // IDB unreachable, so every id the LRU had evicted is absent
        // from the result and the caller writes a project file short of
        // that PCM. `buildProjectData` counts the gap and
        // `exportProjectFile` warns the user, but the cache layer must
        // say so too — under the `versionchange` latch this is
        // permanent rather than transient, and a silent catch here is
        // the only trace.
        logger.warn('[audioBufferCache] Export could not read evicted buffers from IndexedDB', {
            unresolvedIds: missingIds.filter((id) => !(id in result)),
            error,
        });
    }
}

/** Serialize the given buffer IDs to base64-encoded PCM for embedding in a
 * .sourdaw project file. IDs not found in the in-memory cache are fetched
 * from IDB before serialization. IDs that cannot be resolved are silently
 * omitted from the result. */
export async function exportAudioBuffers(ids: string[]): Promise<Record<string, ExportedAudioBuffer>> {
    const result: Record<string, ExportedAudioBuffer> = {};
    const temporaryIds = new Set(ids.filter((id) => preparedAudioBufferLifecycle.shouldSuppressNonLeaseRead(id, null)));
    const metadataById = await readExportMetadata(ids, temporaryIds);
    await exportResidentAudioBuffers({ ids, metadataById, temporaryIds, result });

    // Pass 2: for IDs evicted from the LRU cache, read SerializedBuffer
    // directly from IDB and encode without reconstructing an AudioBuffer
    // (which would require an AudioContext we may not have here).
    const missingIds = ids.filter((id) => !(id in result) && !temporaryIds.has(id));
    if (missingIds.length > 0) {
        await exportStoredAudioBuffers({ missingIds, metadataById, result });
    }
    return result;
}

export function captureBuffersForExport(
    ids: string[],
    capturedResidentBuffers: ReadonlyMap<string, CapturedResidentAudioBuffer> = new Map()
): Promise<Record<string, ExportableAudioBuffer>> {
    return captureAudioBuffersForExport({
        ids,
        cache: residentAudioBuffers,
        capturedResidentBuffers,
        residentFreezeProjectIdById: residentFreezeProjectIds,
        openDb: openAudioBufferCacheDatabase,
        refreshAccessTime,
        preparedAudioBufferLifecycle,
        captureStoredExportAuthority,
    });
}

/**
 * `captureBuffersForExport` for a caller that must get the audio these ids
 * have now, however long the packing and streaming take: resident buffers
 * are captured here by reference, and the ids are held as being read
 * until `release`.
 */
export function openExport(ids: string[]): OpenAudioBufferExport {
    return openAudioBufferExport(ids, {
        cache: residentAudioBuffers,
        residentFreezeProjectIdById: residentFreezeProjectIds,
        openDb: openAudioBufferCacheDatabase,
        refreshAccessTime,
        preparedAudioBufferLifecycle,
        captureStoredExportAuthority,
    });
}
