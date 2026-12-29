import {
    requireCurrentImport,
    type FolderDurabilitySource,
    type ImportedPcmRow,
    type PersistFolderPcm,
} from '../models/FolderPcmStorage';

import { base64ToFloat32, isValidExportedAudioBuffer, type ExportedAudioBuffer } from './audioBufferCacheArchive';
import { openAudioBufferCacheDatabase } from './audioBufferCacheConnection';
import {
    getCachedAudioDurabilitySource,
    materializeCachedAudioDurabilitySource,
    recordLazyCachedAudioDurabilitySource,
    trackCachedAudioDurabilityAttempt,
    type CachedAudioDurabilitySource,
    type CachedAudioPersistenceSettlement,
} from './audioBufferCacheDurability';
import {
    audioCacheSet,
    clearWaveformCachesForId,
    evictCachedBuffer,
    replacePinnedBufferIds,
} from './audioBufferCacheResidency';
import { commitOrdinaryImportedPcmRows, enqueueImportedPcmRows } from './audioBufferCacheRows';
import {
    abortAudioWrite,
    captureAudioStorageWriteAdmission,
    claimPersistenceGeneration,
    isAudioStorageWriteAdmissionCurrent,
    isPersistenceGenerationCurrent,
    registerFolderPcmCommit,
    releasePersistenceGeneration,
    runAudioStorageWrite,
    withFolderPcmPersistenceTurn,
} from './audioBufferCacheStorageWrite';
import {
    prepareDecodedFolderEntries,
    prepareSourceOnlyFolderEntries,
    type ImportedAudioBufferEntry,
} from './prepareFolderPcmImport';

import type { ProjectAudioStorageLockScope } from '#/infra/storage/withProjectAudioStorageLock';
import type { BlobAudioPcm } from '../models/SerializedAudioBuffer';

export type PreparedAudioBuffers = {
    publish: () => number;
};

export type PreparedImportedAudioBuffers = PreparedAudioBuffers & {
    persist: () => Promise<boolean>;
};

export type ImportAudioBuffersInput = {
    buffers: Record<string, ExportedAudioBuffer>;
    decodedBuffers?: Record<string, AudioBuffer>;
    decodedDurabilitySources?: Record<string, FolderDurabilitySource>;
    decodedFreezeProjectIds?: Record<string, number>;
    persistFolderPcm?: PersistFolderPcm;
    cacheIds?: string[];
    signal?: AbortSignal;
    context: BaseAudioContext;
    shouldContinue?: () => boolean;
};

export type ImportedDurabilityEntry = { id: string; source: CachedAudioDurabilitySource };

let nextImportCandidateId = 0;
let activeImportCandidateId = 0;
let committedImportCandidateId = 0;
const importPersistenceTransactions = new Map<number, IDBTransaction>();

export function cancelPendingImportCandidate(): void {
    activeImportCandidateId = ++nextImportCandidateId;
    abortImportPersistenceExcept(activeImportCandidateId);
}

export function abortImportPersistenceExcept(candidateId: number): void {
    for (const [persistingCandidateId, transaction] of importPersistenceTransactions) {
        if (persistingCandidateId === candidateId) {
            continue;
        }
        try {
            transaction.abort();
        } catch (error) {
            void error;
            // The transaction already completed between inspection and abort.
        }
    }
}

export function cancelAllImportCandidates(): void {
    cancelPendingImportCandidate();
    committedImportCandidateId = 0;
}

export function registerImportCommit(
    transaction: IDBTransaction,
    candidateId: number | undefined
): (() => void) | undefined {
    if (candidateId === undefined) {
        return undefined;
    }
    importPersistenceTransactions.set(candidateId, transaction);
    return () => {
        if (importPersistenceTransactions.get(candidateId) === transaction) {
            importPersistenceTransactions.delete(candidateId);
        }
    };
}

function importedPcmRow(
    id: string,
    source: CachedAudioDurabilitySource,
    isCurrent: () => boolean,
    pcm?: BlobAudioPcm
): ImportedPcmRow {
    let data: ImportedPcmRow['data'] | undefined;
    if (pcm) {
        data = { ...pcm, lastAccessed: Date.now() };
    } else {
        data = materializeCachedAudioDurabilitySource(source);
    }
    requireCurrentImport(isCurrent);
    if (!data || source.identity.status !== 'candidate') {
        throw new Error('Imported audio source is unavailable');
    }
    const metadata: ImportedPcmRow['metadata'] = {
        lastAccessed: data.lastAccessed,
        persistenceRevision: source.identity.revision,
        sizeInBytes: data.sizeInBytes,
    };
    if (source.freezeProjectId !== undefined) {
        metadata.freezeProjectId = source.freezeProjectId;
    }
    return { id, data, metadata };
}

function isImportEntryCurrent({ id, source }: ImportedDurabilityEntry): boolean {
    return (
        getCachedAudioDurabilitySource(id) === source &&
        source.isAuthoritative() &&
        !source.folderPcm?.signal?.aborted &&
        source.folderPcm?.shouldContinue?.() !== false
    );
}

function createImportOwnerCurrent(
    entries: readonly ImportedDurabilityEntry[],
    isCurrentImport: () => boolean,
    admission: ReturnType<typeof captureAudioStorageWriteAdmission>,
    folderPersistence: PersistFolderPcm | undefined
): () => boolean {
    function isOwnerCurrent(): boolean {
        if (!isCurrentImport()) {
            return false;
        }
        if (folderPersistence && !isAudioStorageWriteAdmissionCurrent(admission)) {
            return false;
        }
        for (const entry of entries) {
            if (!isImportEntryCurrent(entry)) {
                return false;
            }
        }
        return true;
    }

    return isOwnerCurrent;
}

function areImportGenerationsCurrent(generations: ReadonlyMap<string, number>): boolean {
    for (const [id, generation] of generations) {
        if (!isPersistenceGenerationCurrent(id, generation)) {
            return false;
        }
    }
    return true;
}

type PersistImportedRowsInput = Readonly<{
    database: IDBDatabase;
    entries: readonly ImportedDurabilityEntry[];
    candidateId: number | undefined;
    folderPersistence: PersistFolderPcm | undefined;
    isCurrent: () => boolean;
}>;

async function persistImportedRows({
    database,
    entries,
    candidateId,
    folderPersistence,
    isCurrent,
}: PersistImportedRowsInput): Promise<void> {
    const rowSources = entries.map(({ id, source }) => ({
        folderPcm: source.folderPcm,
        createRow: (pcm?: BlobAudioPcm) => importedPcmRow(id, source, isCurrent, pcm),
    }));
    if (folderPersistence) {
        await folderPersistence({
            database,
            entries: rowSources,
            isCurrent,
            abortTransaction: abortAudioWrite,
            enqueueRows: enqueueImportedPcmRows,
            registerCommit: (transaction, revoke) => {
                const unregisterImport = registerImportCommit(transaction, candidateId);
                const unregisterFolder = registerFolderPcmCommit(entries, transaction, revoke);
                return () => {
                    unregisterFolder();
                    unregisterImport?.();
                };
            },
        });
        return;
    }
    const rows = rowSources.map(({ createRow }) => createRow());
    await commitOrdinaryImportedPcmRows({
        database,
        rows,
        isCurrent,
        registerCommit: (transaction) => registerImportCommit(transaction, candidateId),
        abortTransaction: abortAudioWrite,
    });
}

type PersistImportedAudioSourcesInput = Readonly<{
    entries: readonly ImportedDurabilityEntry[];
    candidateId: number | undefined;
    folderPersistence: PersistFolderPcm | undefined;
    admission: ReturnType<typeof captureAudioStorageWriteAdmission>;
    isCurrentImport: () => boolean;
}>;

async function persistImportEntries({
    entries,
    candidateId,
    folderPersistence,
    admission,
    isCurrentImport,
}: PersistImportedAudioSourcesInput): Promise<boolean> {
    const isOwnerCurrent = createImportOwnerCurrent(entries, isCurrentImport, admission, folderPersistence);
    if (!isOwnerCurrent()) {
        return false;
    }
    const generations = new Map(entries.map(({ id }) => [id, claimPersistenceGeneration(id)] as const));

    function isCurrent(): boolean {
        return isOwnerCurrent() && areImportGenerationsCurrent(generations);
    }

    try {
        const database = await openAudioBufferCacheDatabase();
        requireCurrentImport(isCurrent);
        await persistImportedRows({
            database,
            entries,
            candidateId,
            folderPersistence,
            isCurrent,
        });
        return isCurrent();
    } catch (error) {
        void error;
        return false;
    } finally {
        for (const [id, generation] of generations) {
            releasePersistenceGeneration(id, generation);
        }
    }
}

export function persistImportedAudioSources(
    entries: readonly ImportedDurabilityEntry[],
    isCurrentImport: () => boolean,
    scope?: ProjectAudioStorageLockScope,
    candidateId?: number
): Promise<boolean> {
    const folderPersistence = entries.find(({ source }) => source.folderPcm)?.source.folderPcm?.persist;
    const admission = captureAudioStorageWriteAdmission(entries.map(({ id }) => id));

    function persist(): Promise<boolean> {
        return persistImportEntries({
            entries,
            candidateId,
            folderPersistence,
            admission,
            isCurrentImport,
        });
    }
    // The shared Web Lock covers tabs. Nested callers can share a lock scope in
    // this tab, so take a local turn as well and await each staged write before
    // reading another range. At most one 256 KiB range and its Blob copy are
    // held in user-space transfer. Previously staged ranges are IndexedDB Blob
    // handles, and browser-internal storage and cloning are outside this bound.
    return runAudioStorageWrite(scope, () => {
        if (folderPersistence) {
            return withFolderPcmPersistenceTurn(persist);
        }
        return persist();
    }).catch(() => false);
}

type ImportedBufferStage = { id: string; buffer: AudioBuffer };

function buildImportedEntries(input: ImportAudioBuffersInput): ImportedAudioBufferEntry[] | null {
    // One entry list over both sources. `readChannels` stays lazy so a
    // buffer the active arrangement does not reference is never decoded
    // before the persistence transaction needs it.
    const entries: ImportedAudioBufferEntry[] = [];
    for (const [id, data] of Object.entries(input.buffers)) {
        if (input.shouldContinue?.() === false) {
            return null;
        }
        if (!isValidExportedAudioBuffer(data)) {
            return null;
        }
        const encodedChannels = Array.from(data.channelData);
        entries.push({
            id,
            sampleRate: data.sampleRate,
            numberOfChannels: data.numberOfChannels,
            freezeProjectId: data.freezeProjectId,
            resident: null,
            readChannels: () => encodedChannels.map(base64ToFloat32),
        });
    }
    const decodedEntries = prepareDecodedFolderEntries({
        decodedBuffers: input.decodedBuffers,
        sources: input.decodedDurabilitySources,
        freezeProjectIds: input.decodedFreezeProjectIds,
        persistFolderPcm: input.persistFolderPcm,
        shouldContinue: input.shouldContinue,
        signal: input.signal,
    });
    if (!decodedEntries) {
        return null;
    }
    for (const entry of decodedEntries) {
        entries.push(entry);
    }
    const sourceOnly = prepareSourceOnlyFolderEntries({
        sources: input.decodedDurabilitySources,
        buffers: input.buffers,
        decodedBuffers: input.decodedBuffers,
        persistFolderPcm: input.persistFolderPcm,
        shouldContinue: input.shouldContinue,
        signal: input.signal,
    });
    if (!sourceOnly) {
        return null;
    }
    for (const entry of sourceOnly) {
        entries.push(entry);
    }
    if (input.shouldContinue?.() === false) {
        return null;
    }
    return entries;
}

function createImportedAudioBuffer(
    entry: ImportedAudioBufferEntry,
    channels: Float32Array[],
    context: BaseAudioContext
): AudioBuffer {
    const [firstChannel] = channels;
    if (firstChannel === undefined) {
        throw new Error('Stored PCM has no channels');
    }
    const buffer = context.createBuffer(entry.numberOfChannels, firstChannel.length, entry.sampleRate);
    for (let channel = 0; channel < entry.numberOfChannels; channel++) {
        const samples = channels[channel];
        if (samples === undefined) {
            throw new Error('Stored PCM has too few channels');
        }
        buffer.getChannelData(channel).set(samples);
    }
    return buffer;
}

function stageImportedBuffers(
    entries: readonly ImportedAudioBufferEntry[],
    context: BaseAudioContext,
    cacheIdSet: ReadonlySet<string> | undefined
): ImportedBufferStage[] | null {
    const staged: ImportedBufferStage[] = [];
    for (const entry of entries) {
        if (cacheIdSet && !cacheIdSet.has(entry.id)) {
            continue;
        }
        if (entry.resident) {
            staged.push({ id: entry.id, buffer: entry.resident });
            continue;
        }
        if (!entry.readChannels) {
            return null;
        }
        const channels = entry.readChannels();
        const buffer = createImportedAudioBuffer(entry, channels, context);
        staged.push({ id: entry.id, buffer });
    }
    return staged;
}

type ImportPublicationState = {
    candidateId: number;
    entries: ImportedAudioBufferEntry[];
    staged: ImportedBufferStage[];
    cacheIds: string[] | undefined;
    decodedDurabilitySources: Record<string, FolderDurabilitySource> | undefined;
    shouldContinue: (() => boolean) | undefined;
    importedOwners: Map<string, number | undefined>;
    publishedSourceById: Map<string, CachedAudioDurabilitySource>;
    persistenceAttempt: Promise<boolean> | undefined;
    persisted: boolean;
    published: boolean;
};

function isImportAuthorityCurrent(state: ImportPublicationState): boolean {
    if (
        !state.published ||
        state.candidateId !== activeImportCandidateId ||
        state.candidateId !== committedImportCandidateId
    ) {
        return false;
    }
    for (const [id, source] of state.publishedSourceById) {
        if (getCachedAudioDurabilitySource(id) !== source) {
            return false;
        }
    }
    return true;
}

function persistImportPublication(state: ImportPublicationState): Promise<boolean> {
    if (state.persisted) {
        return Promise.resolve(true);
    }
    if (state.persistenceAttempt) {
        return state.persistenceAttempt;
    }
    if (!isImportAuthorityCurrent(state)) {
        return Promise.resolve(false);
    }
    const sources = Array.from(state.publishedSourceById.entries());
    if (sources.every(([, source]) => source.status === 'durable')) {
        state.persisted = true;
        return Promise.resolve(true);
    }
    const activeAttempts: Promise<boolean>[] = [];
    for (const [, source] of sources) {
        if (source.status === 'pending' && source.attempt) {
            activeAttempts.push(source.attempt);
        }
    }
    if (activeAttempts.length > 0) {
        state.persistenceAttempt = Promise.all(activeAttempts).then((results) => {
            let succeeded = results.every(Boolean);
            for (const [, source] of sources) {
                if (source.status !== 'durable') {
                    succeeded = false;
                }
            }
            if (succeeded) {
                state.persisted = true;
            }
            state.persistenceAttempt = undefined;
            return succeeded;
        });
        return state.persistenceAttempt;
    }
    const sourcesToPersist: Array<[string, CachedAudioDurabilitySource]> = [];
    for (const entry of sources) {
        if (entry[1].status !== 'durable') {
            sourcesToPersist.push(entry);
        }
    }
    const batchPersistence = persistImportedAudioSources(
        sourcesToPersist.map(([id, source]) => ({ id, source })),
        () => isImportAuthorityCurrent(state),
        undefined,
        state.candidateId
    );
    const sourceAttempts = sourcesToPersist.map(([id, source]) =>
        trackCachedAudioDurabilityAttempt(
            id,
            source,
            batchPersistence.then((committed): CachedAudioPersistenceSettlement => {
                if (committed && source.identity.status === 'candidate') {
                    return { status: 'committed', persistenceRevision: source.identity.revision };
                }
                return { status: 'failed' };
            })
        )
    );
    state.persistenceAttempt = Promise.all(sourceAttempts).then((results) => {
        let succeeded = results.length === sourcesToPersist.length && results.every(Boolean);
        for (const [, source] of sources) {
            if (source.status !== 'durable') {
                succeeded = false;
            }
        }
        if (succeeded) {
            state.persisted = true;
        }
        state.persistenceAttempt = undefined;
        return succeeded;
    });
    return state.persistenceAttempt;
}

function publishImportPublication(state: ImportPublicationState): number {
    if (state.published || state.candidateId !== activeImportCandidateId || state.shouldContinue?.() === false) {
        return 0;
    }
    state.published = true;
    committedImportCandidateId = state.candidateId;
    abortImportPersistenceExcept(state.candidateId);
    for (const entry of state.entries) {
        if (entry.folderPcm && !entry.resident) {
            evictCachedBuffer(entry.id);
        }
        const source = recordLazyCachedAudioDurabilitySource(
            entry,
            () => state.candidateId === committedImportCandidateId
        );
        state.publishedSourceById.set(entry.id, source);
    }
    state.entries.length = 0;
    if (state.cacheIds) {
        const pinnedIds = new Set(state.cacheIds);
        for (const id of Object.keys(state.decodedDurabilitySources ?? {})) {
            pinnedIds.add(id);
        }
        replacePinnedBufferIds(Array.from(pinnedIds));
    }
    for (const { id, buffer } of state.staged) {
        clearWaveformCachesForId(id);
        audioCacheSet(id, buffer, state.importedOwners.get(id), true);
    }
    const publishedCount = state.staged.length;
    state.staged.length = 0;
    return publishedCount;
}

function createImportPublication(state: ImportPublicationState): PreparedImportedAudioBuffers {
    return {
        persist: () => persistImportPublication(state),
        publish: () => publishImportPublication(state),
    };
}

/**
 * Take authoritative incoming buffers without publishing them. The caller
 * owns the final synchronous project-transition commit.
 *
 * `buffers` carries base64 PCM read back out of a `.sourdaw` file — the one
 * place that shape still exists. `decodedBuffers` carries AudioBuffers a
 * caller already decoded (the DAWproject importer decodes its assets with
 * `decodeAudioData`), so nothing on that path is encoded just to be decoded
 * again a few frames later.
 */
export function importBuffers(input: ImportAudioBuffersInput): PreparedImportedAudioBuffers | null {
    if (input.decodedDurabilitySources && typeof input.persistFolderPcm !== 'function') {
        return null;
    }
    const candidateId = ++nextImportCandidateId;
    activeImportCandidateId = candidateId;
    const cacheIdSet = input.cacheIds ? new Set(input.cacheIds) : undefined;
    const entries = buildImportedEntries(input);
    if (!entries) {
        return null;
    }
    const staged = stageImportedBuffers(entries, input.context, cacheIdSet);
    if (!staged) {
        return null;
    }
    const importedOwners = new Map(entries.map(({ id, freezeProjectId }) => [id, freezeProjectId]));
    return createImportPublication({
        candidateId,
        entries,
        staged,
        cacheIds: input.cacheIds,
        decodedDurabilitySources: input.decodedDurabilitySources,
        shouldContinue: input.shouldContinue,
        importedOwners,
        publishedSourceById: new Map(),
        persistenceAttempt: undefined,
        persisted: false,
        published: false,
    });
}
