import { logger } from '#/infra/logger/appLogger';
import { awaitTransaction } from '#/infra/storage/awaitIndexedDb';

import {
    AUDIO_BUFFER_METADATA_STORE as META_STORE_NAME,
    AUDIO_BUFFER_PCM_STORE as STORE_NAME,
} from '../models/AudioBufferStorageSchema';
import {
    readPersistentPcmRevision,
    type PreparedAudioBufferMetadata as BufferMeta,
    type PreparedSerializedAudioBuffer,
} from '../transformers/audioBufferPersistenceIdentity';

import { openAudioBufferCacheDatabase } from './audioBufferCacheConnection';
import {
    claimPersistenceGeneration,
    isPersistenceGenerationCurrent,
    recordAudioStorageIntent,
    releasePersistenceGeneration,
    runAudioStorageWrite,
} from './audioBufferCacheStorageWrite';

import type { ProjectAudioStorageLockScope } from '#/infra/storage/withProjectAudioStorageLock';
import type { ImportedAudioBufferEntry } from './prepareFolderPcmImport';

export type SerializedBuffer = PreparedSerializedAudioBuffer;

export type PersistentPcmIdentity =
    | { status: 'candidate'; revision: string }
    | { status: 'authenticated'; revision: string }
    | { status: 'unauthenticated' };

export type CachedAudioPersistenceSettlement =
    { status: 'committed'; persistenceRevision: string } | { status: 'failed' };

export type CachedAudioDurabilitySource = {
    folderPcm?: ImportedAudioBufferEntry['folderPcm'];
    attempt: Promise<boolean> | undefined;
    data: SerializedBuffer | undefined;
    dataFactory: (() => SerializedBuffer) | undefined;
    freezeProjectId: number | undefined;
    identity: PersistentPcmIdentity;
    isAuthoritative: () => boolean;
    persistence: Promise<CachedAudioPersistenceSettlement> | undefined;
    revision: number;
    status: 'durable' | 'external' | 'failed' | 'pending' | 'removed' | 'unpersisted';
};

export type RetainedCachedAudioDurabilitySource = Readonly<
    Pick<
        CachedAudioDurabilitySource,
        'data' | 'dataFactory' | 'folderPcm' | 'freezeProjectId' | 'identity' | 'persistence' | 'status'
    >
>;

export type StoredPcmHydrationAdmission =
    | { status: 'authenticated'; persistenceRevision: string; sourceStatus: CachedAudioDurabilitySource['status'] }
    | { status: 'unknown' };

let nextDurabilitySourceRevision = 0;
const durabilitySourceById = new Map<string, CachedAudioDurabilitySource>();

export function getCachedAudioDurabilitySource(id: string): CachedAudioDurabilitySource | undefined {
    return durabilitySourceById.get(id);
}

export function ensureResidentDurabilitySource(
    id: string,
    freezeProjectId: number | undefined
): CachedAudioDurabilitySource {
    const existing = durabilitySourceById.get(id);
    if (existing) {
        return existing;
    }
    const source: CachedAudioDurabilitySource = {
        attempt: undefined,
        data: undefined,
        dataFactory: undefined,
        freezeProjectId,
        identity: { status: 'unauthenticated' },
        isAuthoritative: () => true,
        persistence: undefined,
        revision: ++nextDurabilitySourceRevision,
        status: 'external',
    };
    durabilitySourceById.set(id, source);
    return source;
}

export function publishDurableDurabilitySource(id: string, persistenceRevision: string): CachedAudioDurabilitySource {
    const source: CachedAudioDurabilitySource = {
        attempt: undefined,
        data: undefined,
        dataFactory: undefined,
        freezeProjectId: undefined,
        identity: { status: 'authenticated', revision: persistenceRevision },
        isAuthoritative: () => true,
        persistence: undefined,
        revision: ++nextDurabilitySourceRevision,
        status: 'durable',
    };
    durabilitySourceById.set(id, source);
    return source;
}

function writeInvalidatedDurabilitySource(
    id: string,
    identity: PersistentPcmIdentity,
    status: CachedAudioDurabilitySource['status']
): CachedAudioDurabilitySource {
    const source: CachedAudioDurabilitySource = {
        attempt: undefined,
        data: undefined,
        dataFactory: undefined,
        freezeProjectId: undefined,
        identity,
        isAuthoritative: () => true,
        persistence: undefined,
        revision: ++nextDurabilitySourceRevision,
        status,
    };
    durabilitySourceById.set(id, source);
    return source;
}

export function publishInvalidatedDurabilitySource(
    id: string,
    identity: PersistentPcmIdentity
): CachedAudioDurabilitySource {
    return writeInvalidatedDurabilitySource(id, identity, 'external');
}

export function isRehydratableFromStorage(id: string): boolean {
    const source = durabilitySourceById.get(id);
    return source?.status === 'durable' && source.isAuthoritative() && source.identity.status === 'authenticated';
}

export function isCurrentStoredExport(
    id: string,
    source: CachedAudioDurabilitySource | undefined,
    metadata: BufferMeta | undefined
): boolean {
    if (durabilitySourceById.get(id) !== source) {
        return false;
    }
    if (!source) {
        return true;
    }
    return (
        isRehydratableFromStorage(id) &&
        source.identity.status === 'authenticated' &&
        source.identity.revision === readPersistentPcmRevision(metadata)
    );
}

export function captureStoredExportAuthority(id: string, metadata: BufferMeta | undefined): (() => boolean) | null {
    const source = durabilitySourceById.get(id);

    function isCurrent(): boolean {
        return isCurrentStoredExport(id, source, metadata);
    }

    if (!isCurrent()) {
        return null;
    }
    return isCurrent;
}

export function recordCachedAudioDurabilitySource(
    id: string,
    data: SerializedBuffer,
    freezeProjectId?: number
): CachedAudioDurabilitySource {
    recordAudioStorageIntent([id]);
    const source: CachedAudioDurabilitySource = {
        attempt: undefined,
        data,
        dataFactory: undefined,
        freezeProjectId,
        identity: { status: 'candidate', revision: crypto.randomUUID() },
        isAuthoritative: () => true,
        persistence: undefined,
        revision: ++nextDurabilitySourceRevision,
        status: 'unpersisted',
    };
    durabilitySourceById.set(id, source);
    return source;
}

export function createImportedPcmDataFactory({
    readChannels,
    sampleRate,
    numberOfChannels,
}: ImportedAudioBufferEntry): (() => SerializedBuffer) | undefined {
    if (!readChannels) {
        return undefined;
    }
    return () => {
        const channelData = readChannels();
        return {
            sampleRate,
            numberOfChannels,
            channelData,
            lastAccessed: Date.now(),
            sizeInBytes: channelData.reduce((total, channel) => total + channel.byteLength, 0),
        };
    };
}

export function recordLazyCachedAudioDurabilitySource(
    entry: ImportedAudioBufferEntry,
    isAuthoritative: () => boolean
): CachedAudioDurabilitySource {
    const { id, folderPcm, freezeProjectId } = entry;
    recordAudioStorageIntent([id]);
    const source: CachedAudioDurabilitySource = {
        attempt: undefined,
        data: undefined,
        dataFactory: createImportedPcmDataFactory(entry),
        folderPcm,
        freezeProjectId,
        identity: { status: 'candidate', revision: crypto.randomUUID() },
        isAuthoritative,
        persistence: undefined,
        revision: ++nextDurabilitySourceRevision,
        status: 'unpersisted',
    };
    durabilitySourceById.set(id, source);
    return source;
}

export function invalidateCachedAudioDurabilitySource(
    id: string,
    status: CachedAudioDurabilitySource['status'] = 'external'
): void {
    const existing = durabilitySourceById.get(id);
    const identity = existing?.identity ?? { status: 'unauthenticated' };
    writeInvalidatedDurabilitySource(id, identity, status);
}

export function rebindCachedAudioDurabilitySourceForRemoval(id: string): CachedAudioDurabilitySource {
    recordAudioStorageIntent([id]);
    const existing = durabilitySourceById.get(id);
    let source: CachedAudioDurabilitySource;
    if (existing) {
        source = {
            attempt: undefined,
            data: existing.data,
            dataFactory: existing.dataFactory,
            folderPcm: existing.folderPcm,
            freezeProjectId: existing.freezeProjectId,
            identity: existing.identity,
            isAuthoritative: existing.isAuthoritative,
            persistence: undefined,
            revision: ++nextDurabilitySourceRevision,
            status: existing.status,
        };
    } else {
        source = {
            attempt: undefined,
            data: undefined,
            dataFactory: undefined,
            freezeProjectId: undefined,
            identity: { status: 'unauthenticated' },
            isAuthoritative: () => true,
            persistence: undefined,
            revision: ++nextDurabilitySourceRevision,
            status: 'external',
        };
    }
    durabilitySourceById.set(id, source);
    if (source.status !== 'pending') {
        return source;
    }
    if (!source.isAuthoritative() || !existing?.persistence) {
        source.status = 'failed';
        return source;
    }
    void trackCachedAudioDurabilityAttempt(id, source, existing.persistence);
    return source;
}

export function materializeCachedAudioDurabilitySource(
    source: CachedAudioDurabilitySource
): SerializedBuffer | undefined {
    if (source.data) {
        return source.data;
    }
    if (!source.dataFactory) {
        return undefined;
    }
    source.data = source.dataFactory();
    source.dataFactory = undefined;
    return source.data;
}

export function trackCachedAudioDurabilityAttempt(
    id: string,
    source: CachedAudioDurabilitySource,
    persistence: Promise<CachedAudioPersistenceSettlement>
): Promise<boolean> {
    if (durabilitySourceById.get(id) !== source || !source.isAuthoritative()) {
        return Promise.resolve(false);
    }
    source.status = 'pending';
    const settlement = persistence.then(
        (result) => result,
        (): CachedAudioPersistenceSettlement => ({ status: 'failed' })
    );
    source.persistence = settlement;
    const attempt = settlement.then((result) => {
        if (durabilitySourceById.get(id) !== source || !source.isAuthoritative()) {
            return false;
        }
        source.persistence = undefined;
        if (
            result.status === 'committed' &&
            source.identity.status === 'candidate' &&
            source.identity.revision === result.persistenceRevision
        ) {
            source.identity = { status: 'authenticated', revision: result.persistenceRevision };
            source.status = 'durable';
            source.data = undefined;
            source.dataFactory = undefined;
            delete source.folderPcm;
            source.attempt = undefined;
            return true;
        }
        source.status = 'failed';
        source.attempt = undefined;
        return false;
    });
    source.attempt = attempt;
    return attempt;
}

export function captureRetainedCachedAudioDurabilitySources(
    retainedIds: ReadonlySet<string>
): Map<string, RetainedCachedAudioDurabilitySource> {
    const retainedSources = new Map<string, RetainedCachedAudioDurabilitySource>();
    for (const id of retainedIds) {
        const source = durabilitySourceById.get(id);
        if (!source || !source.isAuthoritative()) {
            continue;
        }
        retainedSources.set(id, {
            data: source.data,
            dataFactory: source.dataFactory,
            folderPcm: source.folderPcm,
            freezeProjectId: source.freezeProjectId,
            identity: source.identity,
            persistence: source.persistence,
            status: source.status,
        });
    }
    return retainedSources;
}

export function restoreRetainedCachedAudioDurabilitySources(
    retainedSources: ReadonlyMap<string, RetainedCachedAudioDurabilitySource>
): void {
    for (const [id, retained] of retainedSources) {
        const source: CachedAudioDurabilitySource = {
            attempt: undefined,
            data: retained.data,
            dataFactory: retained.dataFactory,
            folderPcm: retained.folderPcm,
            freezeProjectId: retained.freezeProjectId,
            identity: retained.identity,
            isAuthoritative: () => true,
            persistence: undefined,
            revision: ++nextDurabilitySourceRevision,
            status: retained.status,
        };
        durabilitySourceById.set(id, source);
        if (retained.status !== 'pending') {
            continue;
        }
        if (!retained.persistence) {
            source.status = 'failed';
            continue;
        }
        void trackCachedAudioDurabilityAttempt(id, source, retained.persistence);
    }
}

export function clearCachedAudioDurabilitySources(): void {
    durabilitySourceById.clear();
}

/**
 * A buffer read back from storage is the stored record itself: its source is
 * durable at the stored revision (or external when the record carries none),
 * so nothing writes it back.
 */
export function recordHydratedDurabilitySource(
    id: string,
    metadata: BufferMeta | undefined,
    persistenceRevision: string | null
): void {
    let identity: PersistentPcmIdentity;
    let status: CachedAudioDurabilitySource['status'];
    if (typeof persistenceRevision === 'string') {
        identity = { status: 'authenticated', revision: persistenceRevision };
        status = 'durable';
    } else {
        identity = { status: 'unauthenticated' };
        status = 'external';
    }
    durabilitySourceById.set(id, {
        attempt: undefined,
        data: undefined,
        dataFactory: undefined,
        freezeProjectId: metadata?.freezeProjectId,
        identity,
        isAuthoritative: () => true,
        persistence: undefined,
        revision: ++nextDurabilitySourceRevision,
        status,
    });
}

/**
 * The PCM a source of this session still holds for a write that has not
 * landed (pending, failed or never started): the same audio storage would hold.
 * The project-durability path persists exactly this data from these states.
 */
export function readSessionPcm(source: CachedAudioDurabilitySource): SerializedBuffer | undefined {
    const holdsUnwrittenPcm =
        source.status === 'pending' || source.status === 'failed' || source.status === 'unpersisted';
    if (!holdsUnwrittenPcm || !source.isAuthoritative()) {
        return undefined;
    }
    try {
        return materializeCachedAudioDurabilitySource(source);
    } catch (error) {
        void error;
        return undefined;
    }
}

/**
 * Rebuild the buffer for PCM that was read. A blob that cannot be read back,
 * a short range or a shape the constructor refuses loses that id alone: it is
 * refused rather than failing the whole read, since storage itself was read.
 */
export async function rebuildReadPcm(
    id: string,
    rebuild: () => AudioBuffer | Promise<AudioBuffer | null>
): Promise<AudioBuffer | null> {
    try {
        return await rebuild();
    } catch (error) {
        logger.warn('[audioBufferCache] Stored audio could not be read back for playback', { id, error });
        return null;
    }
}

type PersistSerializedToIdbInput = {
    id: string;
    data: SerializedBuffer;
    persistenceRevision: string;
    freezeProjectId?: number;
    scope?: ProjectAudioStorageLockScope;
};

export function persistSerializedToIdb({
    id,
    data,
    persistenceRevision,
    freezeProjectId,
    scope,
}: PersistSerializedToIdbInput): Promise<CachedAudioPersistenceSettlement> {
    return runAudioStorageWrite(scope, async () => {
        const generation = claimPersistenceGeneration(id);
        try {
            const db = await openAudioBufferCacheDatabase();
            if (!isPersistenceGenerationCurrent(id, generation)) {
                return { status: 'failed' };
            }
            // One transaction over both stores. Two transactions would let the
            // record commit while its metadata row rolled back (or the reverse),
            // and a `sizeInBytes` total that disagrees with the records is a size
            // collector evicting the wrong things or nothing at all.
            const tx = db.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
            tx.objectStore(STORE_NAME).put(data, id);
            const metadata: BufferMeta = {
                lastAccessed: data.lastAccessed,
                persistenceRevision,
                sizeInBytes: data.sizeInBytes,
            };
            if (freezeProjectId !== undefined) {
                metadata.freezeProjectId = freezeProjectId;
            }
            tx.objectStore(META_STORE_NAME).put(metadata, id);
            await awaitTransaction(tx);
            if (!isPersistenceGenerationCurrent(id, generation)) {
                return { status: 'failed' };
            }
            return { status: 'committed', persistenceRevision };
        } catch (error) {
            logger.warn('[audioBufferCache] Audio buffer persistence failed', { id, error });
            return { status: 'failed' };
        } finally {
            releasePersistenceGeneration(id, generation);
        }
    });
}
