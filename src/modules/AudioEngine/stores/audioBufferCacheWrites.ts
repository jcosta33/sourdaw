import { withProjectAudioStorageLock } from '#/infra/storage/withProjectAudioStorageLock';

import {
    isAudioOwnershipCurrent,
    readDurableOwnedIdsOrAbort,
    requireCurrentAudioOwnership,
} from './audioBufferCacheCollection';
import { openAudioBufferCacheDatabase } from './audioBufferCacheConnection';
import {
    getCachedAudioDurabilitySource,
    invalidateCachedAudioDurabilitySource,
    rebindCachedAudioDurabilitySourceForRemoval,
    recordCachedAudioDurabilitySource,
    type CachedAudioDurabilitySource,
} from './audioBufferCacheDurability';
import { startCachedAudioDurabilityAttempt } from './audioBufferCacheDurabilityAttempts';
import { removeAudioBufferFromIdb, type RemoveAudioBufferFromIdbDeps } from './audioBufferCacheRemoval';
import {
    audioCacheSet,
    clearWaveformCachesForId,
    deletePinnedReservation,
    evictCachedBuffer,
    seedAccessRefreshStamp,
    serializeBuffer,
} from './audioBufferCacheResidency';
import {
    claimPersistenceGeneration,
    isPersistenceGenerationCurrent,
    releasePersistenceGeneration,
} from './audioBufferCacheStorageWrite';
import { isAudioBufferBeingRead, whenAudioBufferReadsReleased } from './audioBufferReadHolds';

type AudioBufferCacheSetOptions = {
    freezeProjectId?: number;
};

const audioBufferRemovalDeps: RemoveAudioBufferFromIdbDeps<CachedAudioDurabilitySource> = {
    isBeingRead: isAudioBufferBeingRead,
    whenReadsReleased: whenAudioBufferReadsReleased,
    withStorageLock: (operation) => withProjectAudioStorageLock(() => operation()),
    claimPersistenceGeneration,
    isPersistenceGenerationCurrent,
    releasePersistenceGeneration,
    readDurableOwnedIds: readDurableOwnedIdsOrAbort,
    openDb: openAudioBufferCacheDatabase,
    requireCurrentOwnership: requireCurrentAudioOwnership,
    isOwnershipCurrent: isAudioOwnershipCurrent,
    isDurabilitySourceCurrent: (id, source) => getCachedAudioDurabilitySource(id) === source,
    invalidateDurabilitySource: (id) => invalidateCachedAudioDurabilitySource(id, 'removed'),
};

export function setCachedAudioBuffer(
    id: string,
    buffer: AudioBuffer,
    { freezeProjectId }: AudioBufferCacheSetOptions = {}
): void {
    clearWaveformCachesForId(id);
    audioCacheSet(id, buffer, freezeProjectId, true);
    const data = serializeBuffer(buffer);
    // Seed the coalescing stamp from the record being written (audit M-045).
    // The persisted `lastAccessed` *is* a fresh access stamp, so without
    // this the first read after every persist spends a whole readwrite
    // get+put transaction rewriting a timestamp that is already current.
    seedAccessRefreshStamp(id, data.lastAccessed);
    const source = recordCachedAudioDurabilitySource(id, data, freezeProjectId);
    void startCachedAudioDurabilityAttempt(id, source);
}

/**
 * Resident for this session only: no PCM is kept to write later and
 * nothing is written, so a record storage holds for the id is never
 * overwritten. Evicted, the buffer is gone.
 */
export function holdCachedAudioBufferForSession(id: string, buffer: AudioBuffer): void {
    clearWaveformCachesForId(id);
    audioCacheSet(id, buffer, undefined, true);
    invalidateCachedAudioDurabilitySource(id, 'external');
}

export function removeCachedAudioBuffer(id: string): void {
    const sourceAtRemoval = rebindCachedAudioDurabilitySourceForRemoval(id);
    deletePinnedReservation(id);
    evictCachedBuffer(id);
    void removeAudioBufferFromIdb(id, sourceAtRemoval, audioBufferRemovalDeps);
}
