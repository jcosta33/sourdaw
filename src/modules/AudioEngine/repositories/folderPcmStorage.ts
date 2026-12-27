import { logger } from '#/infra/logger/appLogger';
import { awaitRequest, awaitTransaction } from '#/infra/storage/awaitIndexedDb';

import {
    AUDIO_BUFFER_METADATA_STORE as META_STORE_NAME,
    AUDIO_BUFFER_PCM_STORE as STORE_NAME,
    STORED_PCM_RANGE_BYTES,
} from '../models/AudioBufferStorageSchema';
import {
    FOLDER_PCM_STAGE_KEY,
    requireCurrentImport,
    type FolderPcmPayload,
    type FolderPcmPersistenceInput,
    type FolderPcmStageKey,
    type FolderPcmStorage,
    type ImportedPcmRow,
} from '../models/FolderPcmStorage';

import type { BlobAudioPcm } from '../models/SerializedAudioBuffer';

async function writeFolderPcmRange(storage: FolderPcmStorage, key: FolderPcmStageKey, bytes: Uint8Array<ArrayBuffer>) {
    const transaction = storage.database.transaction(STORE_NAME, 'readwrite');
    const settlement = awaitTransaction(transaction);
    try {
        transaction.objectStore(STORE_NAME).put(new Blob([bytes]), key);
    } catch (error) {
        storage.abortTransaction(transaction);
        await Promise.allSettled([settlement]);
        throw error;
    }
    await settlement;
}

async function stageFolderPcm(
    storage: FolderPcmStorage,
    folderPcm: FolderPcmPayload,
    stageKeys: FolderPcmStageKey[],
    isCurrent: () => boolean
): Promise<BlobAudioPcm> {
    const attemptId = crypto.randomUUID();
    const channelBlobs: Blob[] = [];
    for (let channel = 0; channel < folderPcm.numberOfChannels; channel++) {
        let writtenBytes = 0;
        let inFlight: Promise<void> | undefined;
        const keys: FolderPcmStageKey[] = [];
        requireCurrentImport(isCurrent);
        try {
            await folderPcm.data.readChannel(channel, isCurrent, async (bytes) => {
                requireCurrentImport(isCurrent);
                if (
                    inFlight ||
                    bytes.byteLength === 0 ||
                    bytes.byteLength > STORED_PCM_RANGE_BYTES ||
                    bytes.byteLength % Float32Array.BYTES_PER_ELEMENT !== 0 ||
                    writtenBytes + bytes.byteLength > folderPcm.channelBytes
                ) {
                    throw new Error('Invalid authenticated project PCM range');
                }
                const key: FolderPcmStageKey = [FOLDER_PCM_STAGE_KEY, attemptId, channel, keys.length];
                keys.push(key);
                stageKeys.push(key);
                inFlight = writeFolderPcmRange(storage, key, bytes);
                try {
                    await inFlight;
                    requireCurrentImport(isCurrent);
                    writtenBytes += bytes.byteLength;
                } finally {
                    inFlight = undefined;
                }
            });
        } finally {
            // A reader that fails during its sink must let the exact staged write settle
            // before this attempt removes its keys.
            await (inFlight && Promise.allSettled([inFlight]));
        }
        requireCurrentImport(isCurrent);
        if (writtenBytes !== folderPcm.channelBytes) {
            throw new Error('Authenticated project PCM length changed');
        }

        const transaction = storage.database.transaction(STORE_NAME, 'readonly');
        const store = transaction.objectStore(STORE_NAME);
        const settlement = awaitTransaction(transaction);
        const read = Promise.all(keys.map((key) => awaitRequest(store.get(key) as IDBRequest<unknown>)));
        const [parts] = await Promise.all([read, settlement]);
        requireCurrentImport(isCurrent);
        if (!parts.every((part) => part instanceof Blob)) {
            throw new Error('Staged project PCM range is unavailable');
        }
        // Compose IndexedDB Blob handles without materializing any channel in a typed array.
        const blob = new Blob(parts);
        if (blob.size !== writtenBytes) {
            throw new Error('Staged project PCM length changed');
        }
        channelBlobs.push(blob);
    }
    return {
        format: 'blob-pcm-v1',
        sampleRate: folderPcm.sampleRate,
        numberOfChannels: folderPcm.numberOfChannels,
        channelBlobs,
        sizeInBytes: folderPcm.channelBytes * folderPcm.numberOfChannels,
    };
}

async function discardFolderPcmStaging(storage: FolderPcmStorage, keys: readonly FolderPcmStageKey[]): Promise<void> {
    const transaction = storage.database.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    const settlement = awaitTransaction(transaction);
    try {
        for (const key of keys) {
            store.delete(key);
        }
    } catch (error) {
        storage.abortTransaction(transaction);
        await Promise.allSettled([settlement]);
        throw error;
    }
    await settlement;
}

async function commitFolderPcmRows(
    { database, abortTransaction, isCurrent, enqueueRows, registerCommit }: FolderPcmPersistenceInput,
    rows: readonly ImportedPcmRow[],
    stageKeys: readonly FolderPcmStageKey[]
): Promise<void> {
    const transaction = database.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
    const settlement = awaitTransaction(transaction);
    const store = transaction.objectStore(STORE_NAME);
    function revoke(): void {
        abortTransaction(transaction);
    }
    function check(): void {
        if (!isCurrent()) {
            revoke();
        }
    }
    const unregister = registerCommit(transaction, revoke);

    try {
        try {
            requireCurrentImport(isCurrent);
            enqueueRows(transaction, rows, check);
            for (const key of stageKeys) {
                store.delete(key).onsuccess = check;
            }
        } catch (error) {
            revoke();
            await Promise.allSettled([settlement]);
            throw error;
        }
        await settlement;
    } finally {
        unregister();
    }
}

/** The caller owns the storage lock and the current project and publication witnesses. */
export async function persistFolderPcm(input: FolderPcmPersistenceInput): Promise<void> {
    const stageKeys: FolderPcmStageKey[] = [];
    try {
        const rows: ImportedPcmRow[] = [];
        for (const entry of input.entries) {
            let pcm: BlobAudioPcm | undefined;
            if (entry.folderPcm) {
                pcm = await stageFolderPcm(input, entry.folderPcm, stageKeys, input.isCurrent);
            }
            rows.push(entry.createRow(pcm));
        }
        await commitFolderPcmRows(input, rows, stageKeys);
    } catch (error) {
        if (stageKeys.length > 0) {
            try {
                await discardFolderPcmStaging(input, stageKeys);
            } catch (cleanupError) {
                logger.warn('[audioBufferCache] Could not discard staged folder PCM', { error: cleanupError });
            }
        }
        throw error;
    }
}
