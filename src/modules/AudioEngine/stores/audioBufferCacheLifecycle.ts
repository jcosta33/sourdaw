import {
    AUDIO_BUFFER_METADATA_STORE as META_STORE_NAME,
    AUDIO_BUFFER_PCM_STORE as STORE_NAME,
} from '../models/AudioBufferStorageSchema';

import { openAudioBufferCacheDatabase, RECOVERY_STORE_NAME } from './audioBufferCacheConnection';
import {
    captureRetainedCachedAudioDurabilitySources,
    clearCachedAudioDurabilitySources,
    ensureResidentDurabilitySource,
    getCachedAudioDurabilitySource,
    publishDurableDurabilitySource,
    publishInvalidatedDurabilitySource,
    restoreRetainedCachedAudioDurabilitySources,
    type CachedAudioDurabilitySource,
    type PersistentPcmIdentity,
} from './audioBufferCacheDurability';
import {
    clearResidencyState,
    clearWaveformCachesForId,
    createRuntimeBuffer,
    dropCachedBufferEntry,
    hasPinnedReservation,
    hasResidentAudioBuffer,
    installAudioBufferResidencyObserver,
    isValidSerializedBuffer,
    readResidentAudioBuffer,
    readResidentFreezeProjectId,
    seedAccessRefreshStamp,
    writeAudioCacheEntry,
} from './audioBufferCacheResidency';
import {
    claimPersistenceGeneration,
    isPersistenceGenerationCurrent,
    recordProjectAudioStorageTransitionIntent,
    releasePersistenceGeneration,
} from './audioBufferCacheStorageWrite';
import {
    createPreparedAudioBufferLifecycle,
    type PreparedAudioBufferLifecycleHost,
} from './preparedAudioBufferLifecycle';
import type {
    PreparedPcmInvalidationWitness,
    PreparedPcmPublicationAuthority,
} from './preparedAudioBufferLifecycleState';

export type {
    PreparedPcmInvalidationWitness,
    PreparedPcmPublicationAuthority,
} from './preparedAudioBufferLifecycleState';

type AudioBufferCacheClearRuntimeOptions = {
    retainedIds?: Iterable<string>;
};

type PublicationExpectation = {
    runtime: AudioBuffer | undefined;
    source: CachedAudioDurabilitySource | undefined;
};

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

function ensurePublicationExpectation(id: string): PublicationExpectation {
    const runtime = readResidentAudioBuffer(id);
    let source = getCachedAudioDurabilitySource(id);
    if (source === undefined && runtime !== undefined) {
        source = ensureResidentDurabilitySource(id, readResidentFreezeProjectId(id));
    }
    return { runtime, source };
}

function isPublicationExpectationCurrent(id: string, expected: PublicationExpectation): boolean {
    return (
        getCachedAudioDurabilitySource(id) === expected.source &&
        readResidentAudioBuffer(id) === expected.runtime &&
        (expected.source === undefined || expected.source.isAuthoritative())
    );
}

function acceptsPublicationRead(
    id: string,
    expected: PublicationExpectation,
    persistenceRevision: string | undefined
): boolean {
    if (!isPublicationExpectationCurrent(id, expected) || !isNonEmptyString(persistenceRevision)) {
        return false;
    }
    if (expected.source === undefined) {
        return expected.runtime === undefined;
    }
    return (
        expected.source.identity.status === 'authenticated' && expected.source.identity.revision === persistenceRevision
    );
}

function publishPublication(
    id: string,
    expected: PublicationExpectation,
    buffer: AudioBuffer,
    lastAccessed: number,
    persistenceRevision: string
): boolean {
    if (!isPublicationExpectationCurrent(id, expected)) {
        return false;
    }
    writeAudioCacheEntry(id, buffer, undefined, true);
    expected.runtime = buffer;
    expected.source = publishDurableDurabilitySource(id, persistenceRevision);
    clearWaveformCachesForId(id);
    seedAccessRefreshStamp(id, lastAccessed);
    return true;
}

function invalidatePublication(
    id: string,
    expected: PublicationExpectation,
    witness: PreparedPcmInvalidationWitness
): boolean {
    let identity: PersistentPcmIdentity;
    if (witness.kind === 'preserve') {
        if (!isPublicationExpectationCurrent(id, expected)) {
            return false;
        }
        identity = expected.source?.identity ?? { status: 'unauthenticated' };
    } else if (witness.kind === 'read') {
        if (
            !isNonEmptyString(witness.persistenceRevision) ||
            !acceptsPublicationRead(id, expected, witness.persistenceRevision)
        ) {
            return false;
        }
        identity = { status: 'authenticated', revision: witness.persistenceRevision };
    } else {
        if (!isPublicationExpectationCurrent(id, expected) || !isNonEmptyString(witness.persistenceRevision)) {
            return false;
        }
        identity = { status: 'authenticated', revision: witness.persistenceRevision };
    }
    expected.source = publishInvalidatedDurabilitySource(id, identity);
    return true;
}

function capturePreparedPcmPublicationAuthority(id: string): PreparedPcmPublicationAuthority {
    const expected = ensurePublicationExpectation(id);
    const isCurrent = (): boolean => isPublicationExpectationCurrent(id, expected);
    const acceptsRead = (persistenceRevision: string | undefined): boolean =>
        acceptsPublicationRead(id, expected, persistenceRevision);
    return {
        acceptsRead,
        invalidate: (witness) => invalidatePublication(id, expected, witness),
        isCurrent,
        publishCommitted: (buffer, lastAccessed, persistenceRevision) => {
            if (!isNonEmptyString(persistenceRevision)) {
                return false;
            }
            return publishPublication(id, expected, buffer, lastAccessed, persistenceRevision);
        },
        publishRead: (buffer, lastAccessed, persistenceRevision) => {
            if (!acceptsRead(persistenceRevision)) {
                return false;
            }
            if (persistenceRevision === undefined) {
                return false;
            }
            return publishPublication(id, expected, buffer, lastAccessed, persistenceRevision);
        },
    };
}

const lifecycleHost: PreparedAudioBufferLifecycleHost = {
    bufferStoreName: STORE_NAME,
    capturePcmPublicationAuthority: capturePreparedPcmPublicationAuthority,
    claimDurableMutation: claimPersistenceGeneration,
    createRuntimeBuffer,
    evictRuntime: dropCachedBufferEntry,
    finishDurableMutation: releasePersistenceGeneration,
    hasPinnedReservation,
    hasRuntime: hasResidentAudioBuffer,
    isDurableMutationCurrent: isPersistenceGenerationCurrent,
    isValidSerializedBuffer,
    metadataStoreName: META_STORE_NAME,
    openDatabase: openAudioBufferCacheDatabase,
    recoveryStoreName: RECOVERY_STORE_NAME,
};

export const preparedAudioBufferLifecycle = createPreparedAudioBufferLifecycle(lifecycleHost);

installAudioBufferResidencyObserver({
    recordOrdinaryRuntimeMutation: (id) => preparedAudioBufferLifecycle.recordOrdinaryRuntimeMutation(id),
    recordRuntimeVacated: (id) => preparedAudioBufferLifecycle.recordRuntimeVacated(id),
    recordProjectReservations: (ids) => preparedAudioBufferLifecycle.recordProjectReservations(ids),
});

/** Runtime publication identity only; this is not a durable-media receipt. */
export function readRuntimeMaterialPublication(id: string, buffer: AudioBuffer): number | undefined {
    const source = getCachedAudioDurabilitySource(id);
    if (readResidentAudioBuffer(id) !== buffer || !source || source.status === 'removed' || !source.isAuthoritative()) {
        return undefined;
    }
    return source.revision;
}

export function clearRuntimeCacheState(retainedIds?: ReadonlySet<string>): void {
    recordProjectAudioStorageTransitionIntent();
    const retainedSources = retainedIds ? captureRetainedCachedAudioDurabilitySources(retainedIds) : undefined;
    preparedAudioBufferLifecycle.beginProjectTransition(retainedIds);
    clearCachedAudioDurabilitySources();
    clearResidencyState(retainedIds);
    if (retainedSources) {
        restoreRetainedCachedAudioDurabilitySources(retainedSources);
    }
}

export function clearRuntimeAudioBufferCache({ retainedIds }: AudioBufferCacheClearRuntimeOptions = {}): void {
    if (!retainedIds) {
        clearRuntimeCacheState();
        return;
    }
    const retainedIdSet = new Set(retainedIds);
    clearRuntimeCacheState(retainedIdSet);
}
