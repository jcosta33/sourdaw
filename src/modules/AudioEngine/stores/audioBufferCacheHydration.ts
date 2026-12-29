import { logger } from '#/infra/logger/appLogger';
import { awaitRequest } from '#/infra/storage/awaitIndexedDb';

import { decodeStoredAudioPcm } from '../engine/decodeStoredAudioPcm';
import {
    AUDIO_BUFFER_METADATA_STORE as META_STORE_NAME,
    AUDIO_BUFFER_PCM_STORE as STORE_NAME,
} from '../models/AudioBufferStorageSchema';
import {
    readPersistentPcmRevision,
    readPreparedOwner,
    type PreparedAudioBufferMetadata as BufferMeta,
} from '../transformers/audioBufferPersistenceIdentity';
import { hasMatchingStoredPcmMetadata, readOrdinaryStoredBuffer } from '../transformers/ordinaryStoredAudioPcm';

import { openAudioBufferCacheDatabase } from './audioBufferCacheConnection';
import {
    getCachedAudioDurabilitySource,
    isRehydratableFromStorage,
    readSessionPcm,
    rebuildReadPcm,
    recordHydratedDurabilitySource,
    type CachedAudioDurabilitySource,
    type StoredPcmHydrationAdmission,
} from './audioBufferCacheDurability';
import { preparedAudioBufferLifecycle } from './audioBufferCacheLifecycle';
import {
    audioCacheSet,
    constructStoredRuntimeBuffer,
    createRuntimeBuffer,
    hasResidentAudioBuffer,
    readStoredPcmRange,
    replacePinnedBufferIds,
    writePinnedBufferIds,
} from './audioBufferCacheResidency';
import { readOrdinaryPcmAndMetadata } from './audioBufferCacheRows';
import {
    readAudioStorageTransitionRevision,
    recordAudioStorageIntent,
    runAudioStorageWrite,
} from './audioBufferCacheStorageWrite';

import type { BlobAudioPcm, SerializedAudioBuffer } from '../models/SerializedAudioBuffer';

export type PreparedStoredAudioBuffers = {
    publish: () => number;
    cancel: () => void;
};

export type PrepareBuffersFromIdbInput = {
    context: Pick<BaseAudioContext, 'createBuffer'>;
    ids?: string[];
    shouldContinue?: () => boolean;
};

type HydrationState = {
    admission: StoredPcmHydrationAdmission;
    id: string;
    metadata: BufferMeta | undefined;
    persistenceRevision: string | null;
};

type HydrationPendingItem = HydrationState & ({ buffer: AudioBuffer } | { data: BlobAudioPcm });
type HydrationStagedItem = HydrationState & { buffer: AudioBuffer };

type ReadHydrationRecordInput = Readonly<{
    transaction: IDBTransaction;
    id: string;
    context: Pick<BaseAudioContext, 'createBuffer'>;
    excludedTemporaryIds: Set<string>;
    shouldContinue: (() => boolean) | undefined;
}>;

type HydrationRecordRead = { status: 'skip' } | { status: 'stop' } | { status: 'pending'; item: HydrationPendingItem };

type PendingRecordsInput = Readonly<{
    transaction: IDBTransaction;
    ids: string[] | undefined;
    context: Pick<BaseAudioContext, 'createBuffer'>;
    excludedTemporaryIds: Set<string>;
    shouldContinue: (() => boolean) | undefined;
}>;

type ReadHydrationBuffersInput = Readonly<{
    ids: string[] | undefined;
    provisionalReservations: ReturnType<typeof preparedAudioBufferLifecycle.beginProjectReservations> | undefined;
    context: Pick<BaseAudioContext, 'createBuffer'>;
    excludedTemporaryIds: Set<string>;
    shouldContinue: (() => boolean) | undefined;
}>;

function readHydrationAdmission(id: string, persistenceRevision: string | null): StoredPcmHydrationAdmission | null {
    const source = getCachedAudioDurabilitySource(id);
    if (source === undefined) {
        return { status: 'unknown' };
    }
    if (
        !source.isAuthoritative() ||
        source.identity.status !== 'authenticated' ||
        source.identity.revision !== persistenceRevision
    ) {
        return null;
    }
    return {
        status: 'authenticated',
        persistenceRevision: source.identity.revision,
        sourceStatus: source.status,
    };
}

function constructTypedRuntimeBuffer(
    context: Pick<BaseAudioContext, 'createBuffer'>,
    data: Pick<SerializedAudioBuffer, 'channelData' | 'numberOfChannels' | 'sampleRate'>
): AudioBuffer {
    const [firstChannel] = data.channelData;
    if (firstChannel === undefined) {
        throw new Error('Stored PCM has no channels');
    }
    const buffer = context.createBuffer(data.numberOfChannels, firstChannel.length, data.sampleRate);
    for (const [channel, samples] of data.channelData.entries()) {
        buffer.getChannelData(channel).set(samples);
    }
    return buffer;
}

async function readHydrationRecord(input: ReadHydrationRecordInput): Promise<HydrationRecordRead> {
    const { transaction, id, context, excludedTemporaryIds, shouldContinue } = input;
    if (excludedTemporaryIds.has(id)) {
        return { status: 'skip' };
    }
    if (hasResidentAudioBuffer(id)) {
        return { status: 'skip' };
    }
    const [storedData, meta] = await readOrdinaryPcmAndMetadata(transaction, id);
    if (shouldContinue?.() === false) {
        return { status: 'stop' };
    }
    if (
        preparedAudioBufferLifecycle.shouldSuppressNonLeaseRead(
            id,
            preparedAudioBufferLifecycle.readPreparedOwner(meta)
        )
    ) {
        excludedTemporaryIds.add(id);
        return { status: 'skip' };
    }
    const ordinary = readOrdinaryStoredBuffer(storedData);
    if (ordinary === null || !hasMatchingStoredPcmMetadata(ordinary, meta)) {
        return { status: 'skip' };
    }
    const persistenceRevision = readPersistentPcmRevision(meta);
    const admission = readHydrationAdmission(id, persistenceRevision);
    if (admission === null) {
        return { status: 'skip' };
    }
    const state = { admission, id, metadata: meta, persistenceRevision };
    if ('channelBlobs' in ordinary) {
        return { status: 'pending', item: { ...state, data: ordinary } };
    }
    return { status: 'pending', item: { ...state, buffer: constructTypedRuntimeBuffer(context, ordinary) } };
}

async function readHydrationPendingRecords(input: PendingRecordsInput): Promise<HydrationPendingItem[] | null> {
    const { transaction, ids, context, excludedTemporaryIds, shouldContinue } = input;
    const keys = ids ?? (await awaitRequest(transaction.objectStore(STORE_NAME).getAllKeys()));
    const pending: HydrationPendingItem[] = [];
    for (const key of keys) {
        if (shouldContinue?.() === false) {
            return null;
        }
        if (typeof key !== 'string') {
            continue;
        }
        const read = await readHydrationRecord({
            transaction,
            id: key,
            context,
            excludedTemporaryIds,
            shouldContinue,
        });
        if (read.status === 'stop') {
            return null;
        }
        if (read.status === 'pending') {
            pending.push(read.item);
        }
    }
    return pending;
}

async function decodeHydrationPending(
    pending: readonly HydrationPendingItem[],
    context: Pick<BaseAudioContext, 'createBuffer'>,
    shouldContinue: (() => boolean) | undefined
): Promise<HydrationStagedItem[] | null> {
    const staged: HydrationStagedItem[] = [];
    // The entire project comes from one readonly snapshot. Decode only after all
    // requests are issued, because waiting for any Blob read makes IDB inactive.
    for (const item of pending) {
        if ('buffer' in item) {
            staged.push(item);
            continue;
        }
        const { data, ...state } = item;
        const buffer = await decodeStoredAudioPcm(
            data,
            context.createBuffer.bind(context),
            readStoredPcmRange,
            shouldContinue
        );
        if (buffer === null) {
            return null;
        }
        staged.push({ ...state, buffer });
    }
    return staged;
}

async function readHydrationBuffers(input: ReadHydrationBuffersInput): Promise<HydrationStagedItem[] | null> {
    const { ids, provisionalReservations, context, excludedTemporaryIds, shouldContinue } = input;
    if (ids) {
        await runAudioStorageWrite(undefined, async () => {
            await preparedAudioBufferLifecycle.recoverProjectReservations(ids, provisionalReservations);
        });
    }
    if (shouldContinue?.() === false) {
        return null;
    }
    const db = await openAudioBufferCacheDatabase();
    if (shouldContinue?.() === false) {
        return null;
    }
    const transaction = db.transaction([STORE_NAME, META_STORE_NAME], 'readonly');
    const pending = await readHydrationPendingRecords({
        transaction,
        ids,
        context,
        excludedTemporaryIds,
        shouldContinue,
    });
    if (!pending) {
        return null;
    }
    return decodeHydrationPending(pending, context, shouldContinue);
}

type HydrationReservationState = {
    ids: string[] | undefined;
    temporaryCaptures: ReturnType<typeof preparedAudioBufferLifecycle.captureTemporaryPublications>;
    provisionalReservations: ReturnType<typeof preparedAudioBufferLifecycle.beginProjectReservations> | undefined;
    excludedTemporaryIds: Set<string>;
    reservationsSettled: boolean;
    candidateSettled: boolean;
    published: boolean;
};

function settleExcludedTemporaryBuffers(state: HydrationReservationState): void {
    for (const [id, capture] of state.temporaryCaptures) {
        preparedAudioBufferLifecycle.evictCapturedTemporaryPublication(id, capture);
    }
}

function releaseHydrationReservations(state: HydrationReservationState): void {
    if (state.reservationsSettled) {
        return;
    }
    state.reservationsSettled = true;
    state.provisionalReservations?.release();
}

function cancelHydration(state: HydrationReservationState): void {
    if (state.candidateSettled) {
        return;
    }
    state.candidateSettled = true;
    releaseHydrationReservations(state);
}

function publishProjectReservations(state: HydrationReservationState): void {
    settleExcludedTemporaryBuffers(state);
    if (!state.ids) {
        return;
    }
    if (state.provisionalReservations) {
        try {
            writePinnedBufferIds(state.ids);
        } finally {
            state.reservationsSettled = true;
            state.provisionalReservations.promote();
        }
        return;
    }
    replacePinnedBufferIds(state.ids);
}

function isHydrationSourceCurrent(
    admission: StoredPcmHydrationAdmission,
    currentSource: CachedAudioDurabilitySource | undefined
): boolean {
    if (admission.status === 'unknown') {
        return currentSource === undefined;
    }
    return (
        currentSource !== undefined &&
        currentSource.isAuthoritative() &&
        currentSource.status === admission.sourceStatus &&
        currentSource.identity.status === 'authenticated' &&
        currentSource.identity.revision === admission.persistenceRevision
    );
}

function publishHydrationBuffers(state: HydrationReservationState, staged: readonly HydrationStagedItem[]): number {
    publishProjectReservations(state);
    let publishedCount = 0;
    for (const { admission, id, buffer, metadata, persistenceRevision } of staged) {
        const currentSource = getCachedAudioDurabilitySource(id);
        if (hasResidentAudioBuffer(id) || !isHydrationSourceCurrent(admission, currentSource)) {
            continue;
        }
        audioCacheSet(id, buffer, metadata?.freezeProjectId, metadata !== undefined);
        recordHydratedDurabilitySource(id, metadata, persistenceRevision);
        publishedCount++;
    }
    return publishedCount;
}

function createSuccessfulHydrationHandle(
    state: HydrationReservationState,
    staged: readonly HydrationStagedItem[],
    shouldContinue: (() => boolean) | undefined
): PreparedStoredAudioBuffers {
    return {
        cancel: () => cancelHydration(state),
        publish: () => {
            if (state.published || state.candidateSettled || shouldContinue?.() === false) {
                cancelHydration(state);
                return 0;
            }
            state.published = true;
            state.candidateSettled = true;
            return publishHydrationBuffers(state, staged);
        },
    };
}

function createFailedHydrationHandle(
    state: HydrationReservationState,
    shouldContinue: (() => boolean) | undefined
): PreparedStoredAudioBuffers {
    return {
        cancel: () => cancelHydration(state),
        publish: () => {
            if (state.candidateSettled || shouldContinue?.() === false) {
                cancelHydration(state);
                return 0;
            }
            state.candidateSettled = true;
            settleExcludedTemporaryBuffers(state);
            if (state.ids) {
                replacePinnedBufferIds(state.ids);
            }
            return 0;
        },
    };
}

/**
 * A buffer read back from storage is the stored record itself.
 */
export async function prepareBuffersFromIdb({
    context,
    ids,
    shouldContinue,
}: PrepareBuffersFromIdbInput): Promise<PreparedStoredAudioBuffers | null> {
    if (shouldContinue?.() === false) {
        return null;
    }
    if (ids !== undefined) {
        recordAudioStorageIntent(ids);
    }
    const temporaryCaptures = preparedAudioBufferLifecycle.captureTemporaryPublications(ids);
    const provisionalReservations = ids ? preparedAudioBufferLifecycle.beginProjectReservations(ids) : undefined;
    const state: HydrationReservationState = {
        ids,
        temporaryCaptures,
        provisionalReservations,
        excludedTemporaryIds: new Set(temporaryCaptures.keys()),
        reservationsSettled: false,
        candidateSettled: false,
        published: false,
    };
    try {
        const staged = await readHydrationBuffers({
            ids,
            provisionalReservations,
            context,
            excludedTemporaryIds: state.excludedTemporaryIds,
            shouldContinue,
        });
        if (!staged) {
            cancelHydration(state);
            return null;
        }
        return createSuccessfulHydrationHandle(state, staged, shouldContinue);
    } catch {
        releaseHydrationReservations(state);
        return createFailedHydrationHandle(state, shouldContinue);
    }
}

export function prepareFromIdb(input: PrepareBuffersFromIdbInput): Promise<PreparedStoredAudioBuffers | null> {
    return prepareBuffersFromIdb(input);
}

export async function restoreFromIdb(input: PrepareBuffersFromIdbInput): Promise<number> {
    const prepared = await prepareBuffersFromIdb(input);
    if (!prepared || input.shouldContinue?.() === false) {
        prepared?.cancel();
        return 0;
    }
    return prepared.publish();
}

type UnpinnedStoredPcmRead =
    | { status: 'absent'; id: string; source: CachedAudioDurabilitySource | undefined }
    | { status: 'refused'; id: string }
    | { status: 'session'; buffer: AudioBuffer; id: string; source: CachedAudioDurabilitySource }
    | {
          status: 'staged';
          buffer: AudioBuffer;
          id: string;
          metadata: BufferMeta | undefined;
          persistenceRevision: string | null;
          source: CachedAudioDurabilitySource | undefined;
      };

type UnpinnedStoredPcmRestoration = {
    /** Ids storage holds no record for and this session holds no PCM for. */
    absent: string[];
    /** Ids that were not resident when this restoration began. */
    initiallyUncached: string[];
    /** The exact PCM objects this restoration made resident. */
    restored: Map<string, AudioBuffer>;
    /**
     * Storage could not be read at all (it would not open, or its read
     * transaction failed), so nothing was restored and no id is known absent.
     * A record that was read but whose PCM cannot be rebuilt does not set it:
     * that id alone stays unrestored and is not reported absent.
     */
    readFailed: boolean;
    /** A project transition (`clearRuntimeAudioBufferCache`) or caller guard superseded this read. */
    superseded: boolean;
};

/**
 * With no record stored, a source of this session that still holds the PCM
 * supplies it; a source a removal emptied, or none, leaves the id absent.
 */
async function readWithoutStoredRecord(
    id: string,
    source: CachedAudioDurabilitySource | undefined
): Promise<UnpinnedStoredPcmRead> {
    if (source === undefined || source.status === 'removed') {
        return { status: 'absent', id, source };
    }
    const data = readSessionPcm(source);
    if (!data) {
        return { status: 'refused', id };
    }
    const buffer = await rebuildReadPcm(id, () => createRuntimeBuffer(data));
    if (buffer === null) {
        return { status: 'refused', id };
    }
    return { status: 'session', buffer, id, source };
}

export async function readUnpinnedStoredPcm(tx: IDBTransaction, id: string): Promise<UnpinnedStoredPcmRead> {
    // A failed get fails the read transaction itself, so it rejects the whole read.
    const [storedData, meta] = await readOrdinaryPcmAndMetadata(tx, id);
    const source = getCachedAudioDurabilitySource(id);
    if (storedData === undefined && meta === undefined) {
        return readWithoutStoredRecord(id, source);
    }
    const data = readOrdinaryStoredBuffer(storedData);
    if (
        preparedAudioBufferLifecycle.shouldSuppressNonLeaseRead(id, readPreparedOwner(meta)) ||
        data === null ||
        !hasMatchingStoredPcmMetadata(data, meta)
    ) {
        return { status: 'refused', id };
    }
    const persistenceRevision = readPersistentPcmRevision(meta);
    // A source this session knows must be the durable one this record holds;
    // one pending, removed or rewritten keeps the record out.
    if (
        source !== undefined &&
        (!isRehydratableFromStorage(id) ||
            source.identity.status !== 'authenticated' ||
            source.identity.revision !== persistenceRevision)
    ) {
        return { status: 'refused', id };
    }
    const buffer = await rebuildReadPcm(id, () => constructStoredRuntimeBuffer(data));
    if (buffer === null) {
        return { status: 'refused', id };
    }
    return { status: 'staged', buffer, id, metadata: meta, persistenceRevision, source };
}

export function applyUnpinnedStoredPcmRead(
    read: UnpinnedStoredPcmRead,
    absent: string[],
    restored: Map<string, AudioBuffer>
): void {
    if (read.status === 'refused' || hasResidentAudioBuffer(read.id)) {
        return;
    }
    // A write or removal that landed while storage was read supersedes it.
    if (getCachedAudioDurabilitySource(read.id) !== read.source) {
        return;
    }
    if (read.status === 'absent') {
        absent.push(read.id);
        return;
    }
    if (read.status === 'session') {
        audioCacheSet(read.id, read.buffer, read.source.freezeProjectId, true);
        restored.set(read.id, read.buffer);
        return;
    }
    audioCacheSet(read.id, read.buffer, read.metadata?.freezeProjectId, read.metadata !== undefined);
    recordHydratedDurabilitySource(read.id, read.metadata, read.persistenceRevision);
    restored.set(read.id, read.buffer);
}

/**
 * Puts stored PCM back into the runtime cache for buffers a caller is about to
 * play, whether this session or an earlier one stored it: a library sample, or
 * a buffer an undo or redo is about to restore (after a reload no source of
 * this session knows it). Unlike the project load it leaves the pinned set and
 * project reservations alone. The record is not rewritten: the restored
 * buffer's source is the record itself. With no record yet, a write of this session that has not landed supplies the
 * PCM it holds, and that source is left as it is: a pending write keeps
 * running and a failed one waits for the durability retry, so nothing is
 * written here. A prepared-lease, invalid or superseded record stays out, and
 * so does a record whose PCM cannot be rebuilt, without holding up the rest.
 * Only a storage that cannot be read at all (it would not open, or the read
 * transaction failed) restores nothing, reports no id absent and says it
 * failed, so a caller never treats stored audio it could not read as missing.
 */
export async function restoreUnpinnedStoredBuffers(
    ids: readonly string[],
    isCurrent?: () => boolean
): Promise<UnpinnedStoredPcmRestoration> {
    const admittedTransitionRevision = readAudioStorageTransitionRevision();
    const candidateIds = Array.from(new Set(ids)).filter((id) => !hasResidentAudioBuffer(id));
    const initiallyUncached = Array.from(candidateIds);
    const restored = new Map<string, AudioBuffer>();
    if (candidateIds.length === 0) {
        return {
            absent: [],
            initiallyUncached,
            restored,
            readFailed: false,
            superseded: isCurrent?.() === false,
        };
    }
    let reads: UnpinnedStoredPcmRead[];
    try {
        const db = await openAudioBufferCacheDatabase();
        const tx = db.transaction([STORE_NAME, META_STORE_NAME], 'readonly');
        reads = await Promise.all(candidateIds.map((id) => readUnpinnedStoredPcm(tx, id)));
    } catch (error) {
        logger.warn('[audioBufferCache] Stored audio could not be restored for playback', {
            ids: candidateIds,
            error,
        });
        return {
            absent: [],
            initiallyUncached,
            restored,
            readFailed: true,
            superseded: readAudioStorageTransitionRevision() !== admittedTransitionRevision || isCurrent?.() === false,
        };
    }
    const absent: string[] = [];
    let superseded = readAudioStorageTransitionRevision() !== admittedTransitionRevision;
    for (const read of reads) {
        if (readAudioStorageTransitionRevision() !== admittedTransitionRevision) {
            superseded = true;
            break;
        }
        if (isCurrent?.() === false) {
            superseded = true;
            break;
        }
        applyUnpinnedStoredPcmRead(read, absent, restored);
    }
    return { absent, initiallyUncached, restored, readFailed: false, superseded };
}
