import type { BlobAudioPcm, StoredAudioPcm } from './SerializedAudioBuffer';

export const FOLDER_PCM_STAGE_KEY = 'folder-pcm-stage-v1';

export type FolderPcmStageKey = [typeof FOLDER_PCM_STAGE_KEY, string, number, number];

export function isFolderPcmStageKey(key: IDBValidKey): key is FolderPcmStageKey {
    return Array.isArray(key) && key.length === 4 && key[0] === FOLDER_PCM_STAGE_KEY;
}

export type FolderDurabilitySource = {
    readChannel: (
        channel: number,
        isCurrent: () => boolean,
        write: (bytes: Uint8Array<ArrayBuffer>) => Promise<void>
    ) => Promise<void>;
};

export type FolderPcmPayload = {
    data: FolderDurabilitySource;
    channelBytes: number;
    numberOfChannels: number;
    sampleRate: number;
};

export type ImportedPcmRow = {
    id: string;
    data: StoredAudioPcm & { lastAccessed: number };
    metadata: {
        lastAccessed: number;
        persistenceRevision: string;
        sizeInBytes: number;
        freezeProjectId?: number;
    };
};

export type FolderPcmImportEntry = {
    folderPcm?: FolderPcmPayload;
    createRow: (pcm?: BlobAudioPcm) => ImportedPcmRow;
};

export type FolderPcmStorage = {
    database: IDBDatabase;
    abortTransaction: (transaction: IDBTransaction) => void;
};

export type FolderPcmPersistenceInput = FolderPcmStorage & {
    entries: readonly FolderPcmImportEntry[];
    isCurrent: () => boolean;
    enqueueRows: (transaction: IDBTransaction, rows: readonly ImportedPcmRow[], check?: () => void) => void;
    registerCommit: (transaction: IDBTransaction, revoke: () => void) => () => void;
};

export type PersistFolderPcm = (input: FolderPcmPersistenceInput) => Promise<void>;

export function requireCurrentImport(isCurrent: () => boolean): void {
    if (!isCurrent()) {
        throw new Error('Project audio persistence was superseded');
    }
}
