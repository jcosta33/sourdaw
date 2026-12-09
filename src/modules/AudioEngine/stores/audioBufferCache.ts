import { logger } from '#/infra/logger/appLogger';
import {
    runInProjectAudioStorageLock,
    type ProjectAudioStorageLockScope,
    withProjectAudioStorageLock,
} from '#/infra/storage/withProjectAudioStorageLock';

import { decodeStoredAudioPcm } from '../engine/decodeStoredAudioPcm';
import {
    AUDIO_BUFFER_DATABASE_NAME as DB_NAME,
    AUDIO_BUFFER_DATABASE_VERSION as DB_VERSION,
    AUDIO_BUFFER_METADATA_STORE as META_STORE_NAME,
    AUDIO_BUFFER_PCM_STORE as STORE_NAME,
    STORED_PCM_RANGE_BYTES,
} from '../models/AudioBufferStorageSchema';
import {
    CHECKPOINT_AUDIO_VERSION_META_STORE_NAME,
    CHECKPOINT_AUDIO_VERSION_STORE_NAME,
    CHECKPOINT_RETENTION_STORE_NAME,
    readCheckpointAudioRetention,
    readCheckpointAudioVersionKey,
} from '../models/CheckpointAudioRetention';
import { isValidSerializedAudioBuffer, type BlobAudioPcm, type StoredAudioPcm } from '../models/SerializedAudioBuffer';
import {
    isValidPreparedSerializedAudioBuffer,
    isValidStoredAudioPcm,
    readDurableAudioBufferRevision,
    readPersistentPcmRevision,
    readPreparedOwner,
    requiresPromotionReconciliation,
    type PreparedAudioBufferMetadata,
    type PreparedSerializedAudioBuffer,
} from '../transformers/audioBufferPersistenceIdentity';

import { isAudioBufferHeld } from './audioBufferResidencyHolds';
import {
    fetchDurableOwnedAudioBufferIds,
    type DurableAudioBufferOwnershipSnapshot,
} from './durableAudioBufferOwnership';
import { readHistoryAudioBufferReferences, readLiveAudioBufferReferences } from './liveAudioBufferReferences';
import {
    createPreparedAudioBufferLifecycle,
    PreparedAudioStoragePhaseUnavailableError,
} from './preparedAudioBufferLifecycle';

/** Serialized form of an AudioBuffer embedded inside a .sourdaw project file.
 * Each channel's Float32 PCM data is base64-encoded to survive JSON round-trips.
 *
 * This shape exists for the explicit, user-initiated `.sourdaw` export and the
 * import that reads one back. No live persistence path produces it: the save
 * snapshot references buffers by id and the PCM itself lives in this module's
 * IndexedDB store as binary PCM, in legacy typed arrays or immutable channel Blobs. */
export type ExportedAudioBuffer = {
    sampleRate: number;
    numberOfChannels: number;
    /** One base64-encoded Float32Array string per channel, in channel order. */
    channelData: string[];
    freezeProjectId?: number;
};

/** Base64-encode one channel of PCM for the `.sourdaw` export. The only caller
 * is `exportBuffers`; nothing on a live persistence path may reach this. */
async function float32ToBase64(arr: Float32Array): Promise<string> {
    const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    const CHUNK = 8192;
    const YIELD_EVERY = 32; // yield to main thread every 32 chunks (~256 KB)
    let binary = '';
    let chunkIndex = 0;
    for (let index = 0; index < bytes.length; index += CHUNK) {
        binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(index, index + CHUNK)));
        if (++chunkIndex % YIELD_EVERY === 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
    }
    return btoa(binary);
}

function readStoredPcmRange(blob: Blob, start: number, end: number): Promise<ArrayBuffer> {
    return blob.slice(start, end).arrayBuffer();
}

/** Base64 pieces join without intermediate padding when non-final ranges end on 3-byte boundaries. */
async function blobPcmToBase64(blob: Blob): Promise<string> {
    const rangeBytes = STORED_PCM_RANGE_BYTES - (STORED_PCM_RANGE_BYTES % 3);
    const encoded: string[] = [];
    for (let start = 0; start < blob.size; start += rangeBytes) {
        const end = Math.min(start + rangeBytes, blob.size);
        const bytes = new Uint8Array(await readStoredPcmRange(blob, start, end));
        if (bytes.length !== end - start) {
            throw new Error('Stored PCM range has an unexpected length');
        }
        let binary = '';
        for (let offset = 0; offset < bytes.length; offset += 8192) {
            binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
        }
        encoded.push(btoa(binary));
    }
    return encoded.join('');
}

async function encodeStoredPcmChannels(data: OrdinaryStoredBuffer): Promise<string[]> {
    if ('channelData' in data) {
        return Promise.all(data.channelData.map(float32ToBase64));
    }
    const channels: string[] = [];
    for (const blob of data.channelBlobs) {
        channels.push(await blobPcmToBase64(blob));
    }
    return channels;
}

function base64ToFloat32(b64: string): Float32Array {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) {
        bytes[index] = binary.charCodeAt(index);
    }
    return new Float32Array(bytes.buffer);
}

function isValidExportedAudioBuffer(data: ExportedAudioBuffer): boolean {
    if (
        !Number.isFinite(data.sampleRate) ||
        data.sampleRate <= 0 ||
        !Number.isInteger(data.numberOfChannels) ||
        data.numberOfChannels <= 0 ||
        data.channelData.length !== data.numberOfChannels ||
        (data.freezeProjectId !== undefined &&
            (!Number.isSafeInteger(data.freezeProjectId) || data.freezeProjectId < 0))
    ) {
        return false;
    }
    let byteLength: number | undefined;
    try {
        for (const channel of data.channelData) {
            const length = atob(channel).length;
            if (length === 0 || length % Float32Array.BYTES_PER_ELEMENT !== 0) {
                return false;
            }
            byteLength ??= length;
            if (length !== byteLength) {
                return false;
            }
        }
    } catch {
        return false;
    }
    return true;
}

// Main AudioBuffer cache. Non-project buffers are LRU bounded; buffers needed by
// the active arrangement stay resident because scheduling reads are synchronous:
// those a project load pinned, those the arrangement references now, and those
// an in-flight operation holds. A buffer only the undo history names stays until
// its PCM is durably stored; after that the replay rehydrates it from storage.
const MAX_AUDIO_BUFFER_ENTRIES = 64;
const cache = new Map<string, AudioBuffer>();
const pinnedBufferIds = new Set<string>();
const residentFreezeProjectIdById = new Map<string, number | undefined>();

type EvictionProtection = (id: string) => boolean;

function isRehydratableFromStorage(id: string): boolean {
    const source = durabilitySourceById.get(id);
    return source?.status === 'durable' && source.isAuthoritative() && source.identity.status === 'authenticated';
}

/** Reads the injected references once for a whole eviction pass. */
function readEvictionProtection(): EvictionProtection {
    const liveReferences = readLiveAudioBufferReferences();
    const historyReferences = readHistoryAudioBufferReferences();
    return (id) =>
        pinnedBufferIds.has(id) ||
        isAudioBufferHeld(id) ||
        liveReferences.has(id) ||
        (historyReferences.has(id) && !isRehydratableFromStorage(id));
}

function findLeastRecentEvictableId(isProtected: EvictionProtection): string | undefined {
    for (const key of cache.keys()) {
        if (!isProtected(key)) {
            return key;
        }
    }
    return undefined;
}

function evictUnprotectedWhile(isOverCapacity: () => boolean): void {
    if (!isOverCapacity()) {
        return;
    }
    const isProtected = readEvictionProtection();
    while (isOverCapacity()) {
        const lruKey = findLeastRecentEvictableId(isProtected);
        if (lruKey === undefined) {
            return;
        }
        evictCachedBuffer(lruKey);
    }
}

function writeAudioCacheEntry(id: string, buffer: AudioBuffer, freezeProjectId?: number, ownershipKnown = false): void {
    // Promote existing entry to MRU position
    if (cache.has(id)) {
        cache.delete(id);
    } else {
        evictUnprotectedWhile(() => cache.size >= MAX_AUDIO_BUFFER_ENTRIES);
    }
    cache.set(id, buffer);
    if (ownershipKnown) {
        residentFreezeProjectIdById.set(id, freezeProjectId);
    } else {
        residentFreezeProjectIdById.delete(id);
    }
}

function audioCacheSet(id: string, buffer: AudioBuffer, freezeProjectId?: number, ownershipKnown = false): void {
    preparedAudioBufferLifecycle.recordOrdinaryRuntimeMutation(id);
    writeAudioCacheEntry(id, buffer, freezeProjectId, ownershipKnown);
}

function writePinnedBufferIds(ids: readonly string[]): void {
    pinnedBufferIds.clear();
    for (const id of ids) {
        pinnedBufferIds.add(id);
    }
    evictUnprotectedWhile(() => cache.size > MAX_AUDIO_BUFFER_ENTRIES);
}

function replacePinnedBufferIds(ids: readonly string[]): void {
    writePinnedBufferIds(ids);
    preparedAudioBufferLifecycle.recordProjectReservations(ids);
}

function audioCacheGet(id: string): AudioBuffer | undefined {
    const buf = cache.get(id);
    if (buf !== undefined) {
        // Promote to MRU position
        cache.delete(id);
        cache.set(id, buf);
    }
    return buf;
}

// Waveform peak cache bounded to avoid unbounded memory growth.
// Each entry stores Float32Array peaks for a specific (bufferId, numBins) pair.
// Capped at MAX_WAVEFORM_CACHE_ENTRIES: oldest entries are evicted LRU-style.
const MAX_WAVEFORM_CACHE_ENTRIES = 256;
const waveformCache = new Map<string, Float32Array>();

function waveformCacheSet(key: string, peaks: Float32Array): void {
    if (waveformCache.size >= MAX_WAVEFORM_CACHE_ENTRIES) {
        // Evict oldest entry (Map preserves insertion order)
        const firstKey = waveformCache.keys().next().value;
        if (firstKey !== undefined) {
            waveformCache.delete(firstKey);
        }
    }
    waveformCache.set(key, peaks);
}

const RECOVERY_STORE_NAME = 'preparedBufferRecovery';
type BufferMeta = PreparedAudioBufferMetadata;

type CheckpointRetentionDurabilityReceipt = {
    status: 'durable';
    isCurrent: () => boolean;
    release: () => void;
};

type CheckpointRetentionDurabilityAuthority = {
    bufferIds: readonly string[];
    expectedPersistenceRevisionById: ReadonlyMap<string, string>;
    isCurrent: () => boolean;
};

const checkpointRetentionAuthorityByReceipt = new WeakMap<
    CheckpointRetentionDurabilityReceipt,
    CheckpointRetentionDurabilityAuthority
>();

function isProtectedFromCollection(metadata: BufferMeta): boolean {
    const owner = readPreparedOwner(metadata);
    return (
        owner === 'invalid' ||
        (owner !== null && (owner.status === 'temporary' || requiresPromotionReconciliation(owner)))
    );
}

/** One connection for the life of the module (audit M-045). `get()` and
 * `getWaveformPeaks()` run per clip per timeline paint, and each one refreshes
 * the buffer's access stamp; before this, every one of those calls opened its
 * own IndexedDB connection that nothing ever closed. Measured in
 * `audioBufferCacheConnectionChurn.spec.ts`: one persist plus six reads that
 * each refreshed a stamp issued seven `indexedDB.open` calls, and now issue
 * one. (Reverting only this memo, with refresh coalescing left in place, gives
 * two — one for the persist and one for the single surviving refresh.)
 *
 * `IDBDatabase` is designed to be held, so the memo is the platform's own
 * shape rather than a pool. It self-heals in the two ways a held connection can
 * go bad while the database is still ours to open: a failed open is forgotten
 * so the next caller retries, and an abnormal `close` drops the memo so the
 * next caller reconnects instead of reusing a dead handle. The generation
 * counter keeps a late loss event from clearing a memo that has already been
 * replaced. `versionchange` is the third way, and it does not reconnect — see
 * `versionChangeLatched`. */
let dbPromise: Promise<IDBDatabase> | null = null;
let dbConnectionGeneration = 0;

/** `versionchange` means another context is upgrading or deleting this database
 * and is blocked on our connection. Closing is necessary but not sufficient:
 * the very next timeline paint calls `refreshAccessTime` -> `openDb()`, which
 * would reconnect within a frame and re-block the upgrade it just yielded to.
 * So the close latches, and `openDb()` refuses for the rest of the page's life.
 *
 * Playback and waveform drawing are unaffected, because the decoded buffers
 * live in the in-memory `cache` and nothing here touches it. Persistence,
 * removal, the access-time refresh and the store clear degrade to a warning.
 *
 * It is **not** true that only durability pauses. `exportBuffers` resolves
 * ids the LRU has evicted by reading them back out of IDB, and that read is
 * now permanently unavailable, so a `.sourdaw` export taken while latched
 * omits the PCM for every non-resident id. The in-memory cache holds 64
 * entries, so any project past that exports short. It is reported rather than
 * silent — the omissions become `buildProjectData`'s `missingBufferCount` and
 * `exportProjectFile` raises a user-facing warning — but the file is still
 * written, and no reload un-writes a file already on disk.
 *
 * The `DB_VERSION` 1 -> 2 bump for the metadata store is what makes that
 * reachable: until it, no build ever asked for a version another build did not
 * already have, so nothing could fire `versionchange` and this whole latch was
 * inert. It is live from that version on, for anyone with two tabs open across
 * the upgrade. A gate on the load side is queued separately and is not this
 * change; what is not still outstanding is the refresh half — `refreshAccessTime`
 * reads the latch on entry and returns, so the once-per-id-per-window warning
 * this comment used to warn about does not happen.
 *
 * Nothing resets this in-process on purpose. The upgrade completing is not an
 * event this context can observe, and the reason to reconnect afterwards would
 * be to talk to a schema this module was not compiled against. A reload
 * re-evaluates this module against the new schema, which is the only point at
 * which reconnecting is correct.
 *
 * The latch is read on entry to `openDb()`, so it cannot rescue a caller that
 * already holds a resolved connection when `versionchange` fires — that one
 * still gets `InvalidStateError` off the closed handle. Nothing in this file
 * is exposed to that today, and the reason is an invariant with no guard on
 * it: **every `await openDb()` here is followed synchronously by
 * `db.transaction()`**. `versionchange` is delivered as a task while the
 * post-`await` continuation is a microtask, so no `versionchange` can be
 * interleaved between the two. Put any new `await` between an `openDb()` and
 * its `transaction()` and that stops being true. */
let versionChangeLatched = false;

const VERSION_CHANGE_LATCH_MESSAGE = 'IDB connection surrendered to a versionchange; reload to reconnect';

const OPEN_BLOCKED_MESSAGE = 'IDB open blocked by another connection at an older version';

function openDbConnection(onConnectionLoss: () => void): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        // `blocked` becomes reachable at the same moment `versionchange` does:
        // it fires when another context still holds a connection at the older
        // version and has not closed it. Until the `DB_VERSION` bump no build
        // ever asked for a version another build did not have, so neither event
        // could occur.
        //
        // Unhandled, this is the one consequence of the bump that *hangs*
        // rather than degrades. A blocked open fires neither `success` nor
        // `error`, so the promise never settles, and `openDb` memoises it —
        // every later caller joins the same pending promise, and `dbPromise` is
        // only ever cleared by `forgetIfCurrent`, which needs a rejection to
        // run. `restoreFromIdb` would sit mid project load instead of reaching
        // its `catch` and publishing zero buffers.
        //
        // So it rejects. Degrading immediately is right for this store even
        // though the block may clear on its own: playback and waveforms read
        // the in-memory cache and are unaffected, the memo is cleared so the
        // next caller retries, and a `catch` that runs is worth more than a
        // connection that might arrive.
        let settled = false;
        req.onblocked = () => {
            if (settled) {
                return;
            }
            settled = true;
            reject(new Error(OPEN_BLOCKED_MESSAGE));
        };
        req.onupgradeneeded = (event) => {
            // Creates stores and clears obsolete checkpoint-retention ownership.
            // A v1 -> v2 back-fill that walked
            // the records here would hold the upgrade transaction — and every
            // context waiting on it — for as long as it takes to read a store
            // the freeze cleanup allows to reach 2 GiB, on the startup path.
            //
            // The rows are seeded lazily instead, from three places:
            // `persistSerializedToIdb` and the import persist write one
            // alongside every record from now on; `updateAccessTimeInIdb` seeds
            // one from the record the first time a legacy id's stamp is
            // refreshed; and `garbageCollectByAge` sweeps whatever is left
            // within a byte budget, which is the only one of the three that can
            // reach a record no project references.
            const db = req.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
                db.createObjectStore(STORE_NAME);
            }
            if (!db.objectStoreNames.contains(META_STORE_NAME)) {
                db.createObjectStore(META_STORE_NAME);
            }
            if (!db.objectStoreNames.contains(RECOVERY_STORE_NAME)) {
                db.createObjectStore(RECOVERY_STORE_NAME);
            }
            if (!db.objectStoreNames.contains(CHECKPOINT_RETENTION_STORE_NAME)) {
                db.createObjectStore(CHECKPOINT_RETENTION_STORE_NAME);
            }
            if (!db.objectStoreNames.contains(CHECKPOINT_AUDIO_VERSION_STORE_NAME)) {
                db.createObjectStore(CHECKPOINT_AUDIO_VERSION_STORE_NAME);
            }
            if (!db.objectStoreNames.contains(CHECKPOINT_AUDIO_VERSION_META_STORE_NAME)) {
                db.createObjectStore(CHECKPOINT_AUDIO_VERSION_META_STORE_NAME);
            }
            if (event.oldVersion < 5 && event.oldVersion >= 4) {
                const upgradeTransaction = req.transaction;
                if (upgradeTransaction === null) {
                    throw new Error('Audio buffer cache upgrade transaction is unavailable.');
                }
                upgradeTransaction.objectStore(CHECKPOINT_RETENTION_STORE_NAME).clear();
            }
        };
        req.onsuccess = () => {
            const db = req.result;
            if (settled) {
                // Already reported blocked and the caller has moved on. Holding
                // this handle would block the very upgrade we yielded to, so it
                // is closed rather than resolved or leaked.
                db.close();
                return;
            }
            settled = true;
            db.onversionchange = () => {
                // Another context wants to upgrade or delete the database;
                // holding this connection open would block it indefinitely.
                // Latch before closing: dropping the memo without the latch just
                // hands the next caller a fresh connection that blocks it again.
                versionChangeLatched = true;
                db.close();
                onConnectionLoss();
            };
            db.onclose = onConnectionLoss;
            resolve(db);
        };
        req.onerror = () => {
            if (settled) {
                return;
            }
            settled = true;
            reject(req.error ?? new Error('IDB request failed'));
        };
    });
}

export function openAudioBufferCacheDatabase(): Promise<IDBDatabase> {
    if (versionChangeLatched) {
        return Promise.reject(new Error(VERSION_CHANGE_LATCH_MESSAGE));
    }
    if (dbPromise !== null) {
        return dbPromise;
    }
    dbConnectionGeneration++;
    const generation = dbConnectionGeneration;
    function forgetIfCurrent(): void {
        if (dbConnectionGeneration === generation) {
            dbPromise = null;
        }
    }
    dbPromise = openDbConnection(forgetIfCurrent).catch((error: unknown) => {
        // A failed open (including `indexedDB` being unavailable) must not
        // poison the memo, or one transient failure would disable persistence
        // for the rest of the session.
        forgetIfCurrent();
        throw error;
    });
    return dbPromise;
}

const openDb = openAudioBufferCacheDatabase;

/** Resolve with a request's result. An IndexedDB request's `success` fires
 * before the transaction commits (IDB 3.0 §5.6), so this is only ever used to
 * *read* — never to report a write as durable. */
function awaitRequest<Result>(request: IDBRequest<Result>): Promise<Result> {
    return new Promise<Result>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('IDB request failed'));
    });
}

/** Resolve when the transaction has actually committed. Rejects on `error` and
 * on `abort` — a bare abort fires neither `error` nor `complete`, so an
 * `onabort`-less promise here would stay pending forever. */
function awaitTransaction(transaction: IDBTransaction): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error ?? new Error('IDB transaction aborted'));
        transaction.onerror = () => reject(transaction.error ?? new Error('IDB transaction failed'));
    });
}

type SerializedBuffer = PreparedSerializedAudioBuffer;

type PersistentPcmIdentity =
    | { status: 'candidate'; revision: string }
    | { status: 'authenticated'; revision: string }
    | { status: 'unauthenticated' };

type CachedAudioPersistenceSettlement = { status: 'committed'; persistenceRevision: string } | { status: 'failed' };

type FolderDurabilitySource = {
    readChannel: (
        channel: number,
        isCurrent: () => boolean,
        write: (bytes: Uint8Array<ArrayBuffer>) => Promise<void>
    ) => Promise<void>;
};

type FolderPcmSource = {
    data: FolderDurabilitySource;
    channelBytes: number;
    numberOfChannels: number;
    sampleRate: number;
    shouldContinue?: () => boolean;
    signal?: AbortSignal;
};

type OrdinaryStoredBuffer =
    | (Omit<SerializedBuffer, 'lastAccessed' | 'sizeInBytes'> & { lastAccessed?: number; sizeInBytes?: number })
    | (BlobAudioPcm & { lastAccessed: number });

type ImportedAudioBufferEntry = {
    folderPcm?: FolderPcmSource;
    id: string;
    sampleRate: number;
    numberOfChannels: number;
    freezeProjectId?: number;
    resident: AudioBuffer | null;
    readChannels?: () => Float32Array[];
};

type CachedAudioDurabilitySource = {
    folderPcm?: FolderPcmSource;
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

type RetainedCachedAudioDurabilitySource = Readonly<
    Pick<
        CachedAudioDurabilitySource,
        'data' | 'dataFactory' | 'folderPcm' | 'freezeProjectId' | 'identity' | 'persistence' | 'status'
    >
>;

type StoredPcmHydrationAdmission =
    | { status: 'authenticated'; persistenceRevision: string; sourceStatus: CachedAudioDurabilitySource['status'] }
    | { status: 'unknown' };

let nextDurabilitySourceRevision = 0;
const durabilitySourceById = new Map<string, CachedAudioDurabilitySource>();

type AudioStorageWriteAdmissionWitness = {
    globalIntentRevision: number;
    intentRevisionById: ReadonlyMap<string, number>;
    preparedTicketSettlements: readonly Promise<void>[];
    preparedTicketSequencesById: ReadonlyMap<string, ReadonlySet<number>>;
};

type PreparedAudioStorageAdmissionTicket = {
    id: string;
    sequence: number;
    settle: () => void;
    settlement: Promise<void>;
    settled: boolean;
};

let globalAudioStorageIntentRevision = 0;
let nextAudioStorageIntentRevision = 0;
const audioStorageIntentRevisionById = new Map<string, number>();
let nextPreparedAudioStorageTicketSequence = 0;
const activePreparedAudioStorageTicketsById = new Map<string, Set<PreparedAudioStorageAdmissionTicket>>();

function recordAudioStorageIntent(ids: readonly string[]): void {
    for (const id of new Set(ids)) {
        abortFolderPcmCommit(id);
        audioStorageIntentRevisionById.set(id, ++nextAudioStorageIntentRevision);
    }
}

function recordProjectAudioStorageTransitionIntent(): void {
    for (const id of folderPcmCommitById.keys()) {
        abortFolderPcmCommit(id);
    }
    globalAudioStorageIntentRevision += 1;
}

function beginPreparedAudioStorageAdmission(id: string): PreparedAudioStorageAdmissionTicket {
    let settle = (): void => undefined;
    const settlement = new Promise<void>((resolve) => {
        settle = resolve;
    });
    const ticket: PreparedAudioStorageAdmissionTicket = {
        id,
        sequence: ++nextPreparedAudioStorageTicketSequence,
        settle,
        settlement,
        settled: false,
    };
    const activeTickets =
        activePreparedAudioStorageTicketsById.get(id) ?? new Set<PreparedAudioStorageAdmissionTicket>();
    activeTickets.add(ticket);
    activePreparedAudioStorageTicketsById.set(id, activeTickets);
    return ticket;
}

function finishPreparedAudioStorageAdmission(ticket: PreparedAudioStorageAdmissionTicket): void {
    if (ticket.settled) {
        return;
    }
    ticket.settled = true;
    ticket.settle();
    const activeTickets = activePreparedAudioStorageTicketsById.get(ticket.id);
    activeTickets?.delete(ticket);
    if (activeTickets?.size === 0) {
        activePreparedAudioStorageTicketsById.delete(ticket.id);
    }
}

function captureAudioStorageWriteAdmission(ids: readonly string[]): AudioStorageWriteAdmissionWitness {
    const uniqueIds = [...new Set(ids)];
    return {
        globalIntentRevision: globalAudioStorageIntentRevision,
        intentRevisionById: new Map(uniqueIds.map((id) => [id, audioStorageIntentRevisionById.get(id) ?? 0] as const)),
        preparedTicketSettlements: uniqueIds.flatMap((id) =>
            [...(activePreparedAudioStorageTicketsById.get(id) ?? [])].map((ticket) => ticket.settlement)
        ),
        preparedTicketSequencesById: new Map(
            uniqueIds.map(
                (id) =>
                    [
                        id,
                        new Set(
                            [...(activePreparedAudioStorageTicketsById.get(id) ?? [])].map((ticket) => ticket.sequence)
                        ),
                    ] as const
            )
        ),
    };
}

function isAudioStorageWriteAdmissionCurrent(
    witness: AudioStorageWriteAdmissionWitness,
    requireCapturedTicketsSettled = false
): boolean {
    if (globalAudioStorageIntentRevision !== witness.globalIntentRevision) {
        return false;
    }
    for (const [id, intentRevision] of witness.intentRevisionById) {
        if ((audioStorageIntentRevisionById.get(id) ?? 0) !== intentRevision) {
            return false;
        }
        const capturedSequences = witness.preparedTicketSequencesById.get(id) ?? new Set<number>();
        const activeTickets = activePreparedAudioStorageTicketsById.get(id);
        if (!activeTickets) {
            continue;
        }
        const activeSequences = [...activeTickets].map((ticket) => ticket.sequence);
        if (requireCapturedTicketsSettled && activeSequences.some((sequence) => capturedSequences.has(sequence))) {
            return false;
        }
        if (activeSequences.some((sequence) => !capturedSequences.has(sequence))) {
            return false;
        }
    }
    return true;
}

function runAudioStorageWrite<TResult>(
    scope: ProjectAudioStorageLockScope | undefined,
    operation: (activeScope: ProjectAudioStorageLockScope) => Promise<TResult>
): Promise<TResult> {
    if (scope !== undefined) {
        return runInProjectAudioStorageLock(scope, () => operation(scope));
    }
    return withProjectAudioStorageLock((activeScope) =>
        runInProjectAudioStorageLock(activeScope, () => operation(activeScope))
    );
}

type RunPreparedAudioStoragePhase = <TResult>(operation: () => Promise<TResult>) => Promise<TResult>;

function runPreparedAudioStoragePhase<TResult>(operation: () => Promise<TResult>): Promise<TResult> {
    let operationStarted = false;
    return withProjectAudioStorageLock((scope) => {
        operationStarted = true;
        return runInProjectAudioStorageLock(scope, operation);
    }).catch((error: unknown) => {
        if (operationStarted) {
            throw error;
        }
        throw new PreparedAudioStoragePhaseUnavailableError(error);
    });
}

function runPreparedAudioStorageWrite<TResult>(
    id: string,
    operation: (runStoragePhase: RunPreparedAudioStoragePhase) => Promise<TResult>
): Promise<TResult> {
    const ticket = beginPreparedAudioStorageAdmission(id);
    if (globalThis.navigator?.locks === undefined) {
        return Promise.reject<TResult>(new Error('Project audio storage requires the Web Locks API')).finally(() =>
            finishPreparedAudioStorageAdmission(ticket)
        );
    }
    let result: Promise<TResult>;
    try {
        result = operation(runPreparedAudioStoragePhase);
    } catch (error) {
        finishPreparedAudioStorageAdmission(ticket);
        throw error;
    }
    return result.finally(() => finishPreparedAudioStorageAdmission(ticket));
}

let nextPersistenceGeneration = 0;
const persistenceGenerationById = new Map<string, number>();
let nextImportCandidateId = 0;
let activeImportCandidateId = 0;
let committedImportCandidateId = 0;
const importPersistenceTransactions = new Map<number, IDBTransaction>();
const folderPcmCommitById = new Map<string, IDBTransaction>();

function abortFolderPcmCommit(id: string): void {
    const transaction = folderPcmCommitById.get(id);
    if (transaction) {
        abortAudioWrite(transaction);
    }
}

function abortAudioWrite(transaction: IDBTransaction): void {
    try {
        transaction.abort();
    } catch (error) {
        // Revocation can arrive after IndexedDB has settled the transaction.
        if (error instanceof DOMException && error.name === 'InvalidStateError') {
            return;
        }
        logger.warn('[audioBufferCache] Could not abort audio storage write', { error });
    }
}

function cancelPendingImportCandidate(): void {
    activeImportCandidateId = ++nextImportCandidateId;
    abortImportPersistenceExcept(activeImportCandidateId);
}

function abortImportPersistenceExcept(candidateId: number): void {
    for (const [persistingCandidateId, transaction] of importPersistenceTransactions) {
        if (persistingCandidateId === candidateId) {
            continue;
        }
        try {
            transaction.abort();
        } catch {
            // The transaction already completed between inspection and abort.
        }
    }
}

function cancelAllImportCandidates(): void {
    cancelPendingImportCandidate();
    committedImportCandidateId = 0;
}

function claimPersistenceGeneration(id: string): number {
    abortFolderPcmCommit(id);
    const generation = ++nextPersistenceGeneration;
    persistenceGenerationById.set(id, generation);
    return generation;
}

const FOLDER_PCM_STAGE_KEY = 'folder-pcm-stage-v1';

type FolderPcmStageKey = [typeof FOLDER_PCM_STAGE_KEY, string, number, number];
type ImportedDurabilityEntry = { id: string; source: CachedAudioDurabilitySource };
type ImportedPcmRow = {
    id: string;
    data: StoredAudioPcm & { lastAccessed: number };
    metadata: BufferMeta;
};

let folderPcmPersistenceTail = Promise.resolve();

async function withFolderPcmPersistenceTurn(operation: () => Promise<boolean>): Promise<boolean> {
    const previous = folderPcmPersistenceTail;
    const turn = Promise.withResolvers<void>();
    folderPcmPersistenceTail = turn.promise;
    try {
        await previous;
        return await operation();
    } finally {
        turn.resolve();
    }
}

function isFolderPcmStageKey(key: IDBValidKey): key is FolderPcmStageKey {
    return Array.isArray(key) && key.length === 4 && key[0] === FOLDER_PCM_STAGE_KEY;
}

async function writeFolderPcmRange(database: IDBDatabase, key: FolderPcmStageKey, bytes: Uint8Array<ArrayBuffer>) {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const settlement = awaitTransaction(transaction);
    try {
        transaction.objectStore(STORE_NAME).put(new Blob([bytes]), key);
    } catch (error) {
        abortAudioWrite(transaction);
        await Promise.allSettled([settlement]);
        throw error;
    }
    await settlement;
}

function requireCurrentImport(isCurrent: () => boolean): void {
    if (!isCurrent()) {
        throw new Error('Project audio persistence was superseded');
    }
}

async function stageFolderPcm(
    database: IDBDatabase,
    folderPcm: FolderPcmSource,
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
                inFlight = writeFolderPcmRange(database, key, bytes);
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

        const transaction = database.transaction(STORE_NAME, 'readonly');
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

async function discardFolderPcmStaging(database: IDBDatabase, keys: readonly FolderPcmStageKey[]): Promise<void> {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    const settlement = awaitTransaction(transaction);
    try {
        for (const key of keys) {
            store.delete(key);
        }
    } catch (error) {
        abortAudioWrite(transaction);
        await Promise.allSettled([settlement]);
        throw error;
    }
    await settlement;
}

function registerFolderPcmCommit(
    entries: readonly ImportedDurabilityEntry[],
    transaction: IDBTransaction,
    revoke: () => void
): () => void {
    const signals = new Set<AbortSignal>();
    for (const { id, source } of entries) {
        folderPcmCommitById.set(id, transaction);
        const signal = source.folderPcm?.signal;
        if (signal) {
            signals.add(signal);
        }
    }
    for (const signal of signals) {
        signal.addEventListener('abort', revoke, { once: true });
    }
    return () => {
        for (const signal of signals) {
            signal.removeEventListener('abort', revoke);
        }
        for (const { id } of entries) {
            if (folderPcmCommitById.get(id) === transaction) {
                folderPcmCommitById.delete(id);
            }
        }
    };
}

async function commitImportedPcmRows({
    database,
    entries,
    rows,
    stageKeys,
    isCurrent,
    candidateId,
}: {
    database: IDBDatabase;
    entries: readonly ImportedDurabilityEntry[];
    rows: readonly ImportedPcmRow[];
    stageKeys: readonly FolderPcmStageKey[];
    isCurrent: () => boolean;
    candidateId?: number;
}): Promise<void> {
    const transaction = database.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
    const settlement = awaitTransaction(transaction);
    const store = transaction.objectStore(STORE_NAME);
    const metadata = transaction.objectStore(META_STORE_NAME);
    const hasFolderPcm = stageKeys.length > 0;
    const revoke = () => abortAudioWrite(transaction);
    const check = () => {
        if (!isCurrent()) {
            revoke();
        }
    };
    if (candidateId !== undefined) {
        importPersistenceTransactions.set(candidateId, transaction);
    }
    let unregisterFolderPcmCommit: (() => void) | undefined;
    if (hasFolderPcm) {
        unregisterFolderPcmCommit = registerFolderPcmCommit(entries, transaction, revoke);
    }

    try {
        try {
            requireCurrentImport(isCurrent);
            for (const row of rows) {
                const pcmPut = store.put(row.data, row.id);
                const metadataPut = metadata.put(row.metadata, row.id);
                if (hasFolderPcm) {
                    pcmPut.onsuccess = check;
                    metadataPut.onsuccess = check;
                }
            }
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
        unregisterFolderPcmCommit?.();
        if (candidateId !== undefined && importPersistenceTransactions.get(candidateId) === transaction) {
            importPersistenceTransactions.delete(candidateId);
        }
    }
}

function importedPcmRow(
    id: string,
    source: CachedAudioDurabilitySource,
    data: ImportedPcmRow['data'] | undefined
): ImportedPcmRow {
    if (!data || source.identity.status !== 'candidate') {
        throw new Error('Imported audio source is unavailable');
    }
    const metadata: BufferMeta = {
        lastAccessed: data.lastAccessed,
        persistenceRevision: source.identity.revision,
        sizeInBytes: data.sizeInBytes,
    };
    if (source.freezeProjectId !== undefined) {
        metadata.freezeProjectId = source.freezeProjectId;
    }
    return { id, data, metadata };
}

function persistImportedAudioSources(
    entries: readonly ImportedDurabilityEntry[],
    isCurrentImport: () => boolean,
    scope?: ProjectAudioStorageLockScope,
    candidateId?: number
): Promise<boolean> {
    const hasFolderPcm = entries.some(({ source }) => source.folderPcm !== undefined);
    const admission = captureAudioStorageWriteAdmission(entries.map(({ id }) => id));
    const persist = async (): Promise<boolean> => {
        const isOwnerCurrent = (): boolean =>
            isCurrentImport() &&
            (!hasFolderPcm || isAudioStorageWriteAdmissionCurrent(admission)) &&
            entries.every(
                ({ id, source }) =>
                    durabilitySourceById.get(id) === source &&
                    source.isAuthoritative() &&
                    !source.folderPcm?.signal?.aborted &&
                    source.folderPcm?.shouldContinue?.() !== false
            );
        if (!isOwnerCurrent()) {
            return false;
        }
        const generations = new Map(entries.map(({ id }) => [id, claimPersistenceGeneration(id)] as const));
        const isCurrent = (): boolean =>
            isOwnerCurrent() &&
            [...generations].every(([id, generation]) => persistenceGenerationById.get(id) === generation);
        const stageKeys: FolderPcmStageKey[] = [];
        let database: IDBDatabase | undefined;
        let committed = false;
        try {
            database = await openDb();
            requireCurrentImport(isCurrent);
            const rows: ImportedPcmRow[] = [];
            for (const { id, source } of entries) {
                let data: ImportedPcmRow['data'] | undefined;
                if (source.folderPcm) {
                    const pcm = await stageFolderPcm(database, source.folderPcm, stageKeys, isCurrent);
                    data = { ...pcm, lastAccessed: Date.now() };
                } else {
                    data = materializeCachedAudioDurabilitySource(source);
                }
                requireCurrentImport(isCurrent);
                rows.push(importedPcmRow(id, source, data));
            }
            await commitImportedPcmRows({ database, entries, rows, stageKeys, isCurrent, candidateId });
            committed = true;
            return isCurrent();
        } catch {
            return false;
        } finally {
            if (!committed && database && stageKeys.length > 0) {
                try {
                    await discardFolderPcmStaging(database, stageKeys);
                } catch (error) {
                    logger.warn('[audioBufferCache] Could not discard staged folder PCM', { error });
                }
            }
            for (const [id, generation] of generations) {
                if (persistenceGenerationById.get(id) === generation) {
                    persistenceGenerationById.delete(id);
                }
            }
        }
    };
    // The shared Web Lock covers tabs. Nested callers can share a lock scope in
    // this tab, so take a local turn as well and await each staged write before
    // reading another range. At most one 256 KiB range and its Blob copy are
    // held in user-space transfer. Previously staged ranges are IndexedDB Blob
    // handles, and browser-internal storage and cloning are outside this bound.
    return runAudioStorageWrite(scope, () => {
        if (hasFolderPcm) {
            return withFolderPcmPersistenceTurn(persist);
        }
        return persist();
    }).catch(() => false);
}

function serializeBuffer(buffer: AudioBuffer): SerializedBuffer {
    const channelData: Float32Array[] = [];
    let sizeInBytes = 0;
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
        const data = new Float32Array(buffer.getChannelData(ch));
        channelData.push(data);
        sizeInBytes += data.byteLength;
    }
    return {
        sampleRate: buffer.sampleRate,
        numberOfChannels: buffer.numberOfChannels,
        channelData,
        lastAccessed: Date.now(),
        sizeInBytes,
    };
}

function recordCachedAudioDurabilitySource(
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

function createImportedPcmDataFactory({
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

function recordLazyCachedAudioDurabilitySource(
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

function invalidateCachedAudioDurabilitySource(
    id: string,
    status: CachedAudioDurabilitySource['status'] = 'external'
): void {
    const existing = durabilitySourceById.get(id);
    durabilitySourceById.set(id, {
        attempt: undefined,
        data: undefined,
        dataFactory: undefined,
        freezeProjectId: undefined,
        identity: existing?.identity ?? { status: 'unauthenticated' },
        isAuthoritative: () => true,
        persistence: undefined,
        revision: ++nextDurabilitySourceRevision,
        status,
    });
}

function rebindCachedAudioDurabilitySourceForRemoval(id: string): CachedAudioDurabilitySource {
    recordAudioStorageIntent([id]);
    const existing = durabilitySourceById.get(id);
    const source: CachedAudioDurabilitySource = existing
        ? {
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
          }
        : {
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

type PreparedPcmInvalidationWitness =
    | { kind: 'preserve' }
    | { kind: 'read'; persistenceRevision: string | undefined }
    | { kind: 'committed'; persistenceRevision: string | undefined };

type PreparedPcmPublicationAuthority = {
    acceptsRead: (persistenceRevision: string | undefined) => boolean;
    invalidate: (witness: PreparedPcmInvalidationWitness) => boolean;
    isCurrent: () => boolean;
    publishCommitted: (buffer: AudioBuffer, lastAccessed: number, persistenceRevision: string) => boolean;
    publishRead: (buffer: AudioBuffer, lastAccessed: number, persistenceRevision: string | undefined) => boolean;
};

function capturePreparedPcmPublicationAuthority(id: string): PreparedPcmPublicationAuthority {
    let expectedRuntime = cache.get(id);
    let expectedSource = durabilitySourceById.get(id);
    if (expectedSource === undefined && expectedRuntime !== undefined) {
        expectedSource = {
            attempt: undefined,
            data: undefined,
            dataFactory: undefined,
            freezeProjectId: residentFreezeProjectIdById.get(id),
            identity: { status: 'unauthenticated' },
            isAuthoritative: () => true,
            persistence: undefined,
            revision: ++nextDurabilitySourceRevision,
            status: 'external',
        };
        durabilitySourceById.set(id, expectedSource);
    }
    const isCurrent = (): boolean =>
        durabilitySourceById.get(id) === expectedSource &&
        cache.get(id) === expectedRuntime &&
        (expectedSource === undefined || expectedSource.isAuthoritative());
    const acceptsRead = (persistenceRevision: string | undefined): boolean => {
        if (!isCurrent() || !isNonEmptyString(persistenceRevision)) {
            return false;
        }
        if (expectedSource === undefined) {
            return expectedRuntime === undefined;
        }
        return (
            expectedSource.identity.status === 'authenticated' &&
            expectedSource.identity.revision === persistenceRevision
        );
    };
    const publish = (buffer: AudioBuffer, lastAccessed: number, persistenceRevision: string): boolean => {
        if (!isCurrent()) {
            return false;
        }
        writeAudioCacheEntry(id, buffer, undefined, true);
        expectedRuntime = buffer;
        expectedSource = {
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
        durabilitySourceById.set(id, expectedSource);
        clearWaveformCachesForId(id);
        accessRefreshStampById.set(id, lastAccessed);
        return true;
    };
    return {
        acceptsRead,
        invalidate: (witness) => {
            let identity: PersistentPcmIdentity;
            if (witness.kind === 'preserve') {
                if (!isCurrent()) {
                    return false;
                }
                identity = expectedSource?.identity ?? { status: 'unauthenticated' };
            } else if (witness.kind === 'read') {
                if (!isNonEmptyString(witness.persistenceRevision) || !acceptsRead(witness.persistenceRevision)) {
                    return false;
                }
                identity = { status: 'authenticated', revision: witness.persistenceRevision };
            } else {
                if (!isCurrent() || !isNonEmptyString(witness.persistenceRevision)) {
                    return false;
                }
                identity = { status: 'authenticated', revision: witness.persistenceRevision };
            }
            expectedSource = {
                attempt: undefined,
                data: undefined,
                dataFactory: undefined,
                freezeProjectId: undefined,
                identity,
                isAuthoritative: () => true,
                persistence: undefined,
                revision: ++nextDurabilitySourceRevision,
                status: 'external',
            };
            durabilitySourceById.set(id, expectedSource);
            return true;
        },
        isCurrent,
        publishCommitted: (buffer, lastAccessed, persistenceRevision) =>
            isNonEmptyString(persistenceRevision) && publish(buffer, lastAccessed, persistenceRevision),
        publishRead: (buffer, lastAccessed, persistenceRevision) => {
            if (!acceptsRead(persistenceRevision)) {
                return false;
            }
            return publish(buffer, lastAccessed, persistenceRevision!);
        },
    };
}

function materializeCachedAudioDurabilitySource(source: CachedAudioDurabilitySource): SerializedBuffer | undefined {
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

function trackCachedAudioDurabilityAttempt(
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

function startCachedAudioDurabilityAttempt(
    id: string,
    source: CachedAudioDurabilitySource,
    scope?: ProjectAudioStorageLockScope
): Promise<boolean> {
    if (durabilitySourceById.get(id) !== source || !source.isAuthoritative()) {
        return Promise.resolve(false);
    }
    if (source.folderPcm) {
        const revision = source.identity.status === 'candidate' ? source.identity.revision : undefined;
        if (revision === undefined) {
            return Promise.resolve(false);
        }
        return trackCachedAudioDurabilityAttempt(
            id,
            source,
            persistImportedAudioSources([{ id, source }], source.isAuthoritative, scope).then(
                (committed): CachedAudioPersistenceSettlement =>
                    committed ? { status: 'committed', persistenceRevision: revision } : { status: 'failed' }
            )
        );
    }
    let data: SerializedBuffer | undefined;
    try {
        data = materializeCachedAudioDurabilitySource(source);
    } catch {
        source.status = 'failed';
        return Promise.resolve(false);
    }
    if (!data) {
        return Promise.resolve(false);
    }
    if (source.identity.status !== 'candidate') {
        source.status = 'failed';
        return Promise.resolve(false);
    }
    return trackCachedAudioDurabilityAttempt(
        id,
        source,
        persistSerializedToIdb(id, data, source.identity.revision, source.freezeProjectId, scope)
    );
}

function captureRetainedCachedAudioDurabilitySources(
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

function restoreRetainedCachedAudioDurabilitySources(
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

function createRuntimeBuffer(data: SerializedBuffer): AudioBuffer {
    const length = data.channelData[0]!.length;
    const buffer = new AudioBuffer({
        length,
        numberOfChannels: data.numberOfChannels,
        sampleRate: data.sampleRate,
    });
    for (let channel = 0; channel < data.numberOfChannels; channel++) {
        buffer.getChannelData(channel).set(data.channelData[channel]!);
    }
    return buffer;
}

function constructStoredRuntimeBuffer(data: StoredAudioPcm): Promise<AudioBuffer | null> {
    return decodeStoredAudioPcm(
        data,
        (numberOfChannels, length, sampleRate) => new AudioBuffer({ numberOfChannels, length, sampleRate }),
        readStoredPcmRange
    );
}

function hasMatchingStoredPcmMetadata(data: OrdinaryStoredBuffer, meta: unknown): boolean {
    return 'channelData' in data || readDurableAudioBufferRevision(data, meta) !== null;
}

function isValidSerializedBuffer(data: unknown): data is SerializedBuffer {
    return isValidPreparedSerializedAudioBuffer(data);
}

function readOrdinaryStoredBuffer(data: unknown): OrdinaryStoredBuffer | null {
    if (isValidStoredAudioPcm(data)) {
        return data;
    }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
        return null;
    }
    if ('format' in data || 'channelBlobs' in data) {
        return null;
    }
    return readLegacyOrdinaryStoredBuffer(data as Record<string, unknown>);
}

function readLegacyOrdinaryStoredBuffer(data: Record<string, unknown>): OrdinaryStoredBuffer | null {
    const { sampleRate, numberOfChannels, channelData, lastAccessed, sizeInBytes } = data;
    if (!Array.isArray(channelData)) {
        return null;
    }
    if (lastAccessed !== undefined && (typeof lastAccessed !== 'number' || !Number.isFinite(lastAccessed))) {
        return null;
    }
    const firstChannel: unknown = channelData[0];
    const inferredSize = ArrayBuffer.isView(firstChannel) ? firstChannel.byteLength * channelData.length : 0;
    const normalized = {
        sampleRate,
        numberOfChannels,
        channelData,
        sizeInBytes: sizeInBytes === undefined ? inferredSize : sizeInBytes,
    };
    if (!isValidSerializedAudioBuffer(normalized)) {
        return null;
    }
    const validated: OrdinaryStoredBuffer = {
        sampleRate: normalized.sampleRate,
        numberOfChannels: normalized.numberOfChannels,
        channelData: normalized.channelData,
    };
    if (lastAccessed !== undefined) {
        validated.lastAccessed = lastAccessed;
    }
    if (sizeInBytes !== undefined) {
        validated.sizeInBytes = normalized.sizeInBytes;
    }
    return validated;
}

function isValidBufferMetadata(metadata: unknown, sizeInBytes: number): metadata is BufferMeta {
    if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) {
        return false;
    }
    const candidate = metadata as Record<string, unknown>;
    return (
        typeof candidate.lastAccessed === 'number' &&
        Number.isFinite(candidate.lastAccessed) &&
        candidate.sizeInBytes === sizeInBytes &&
        (candidate.freezeProjectId === undefined ||
            (typeof candidate.freezeProjectId === 'number' &&
                Number.isSafeInteger(candidate.freezeProjectId) &&
                candidate.freezeProjectId >= 0))
    );
}

/** Refresh a buffer's last-access stamp. The age-based collector deletes on
 * this field, so a silently failed refresh eventually deletes audio a project
 * still references — the reason it is observed rather than fire-and-forget.
 *
 * The write lands on the metadata row, so it costs 62 bytes rather than the
 * whole record. The transaction is scoped to both stores even though the steady
 * state only touches one, because whether the record has to be read is not
 * known until the metadata row has been read, and an IndexedDB transaction's
 * scope is fixed at creation (IDB 3.0 §3.1.7). Scope is not payload: the extra
 * store in scope blocks overlapping writers for the microseconds this takes,
 * while reading the record would move megabytes.
 *
 * The `else` branch is the v1 -> v2 migration, one id at a time on the path
 * that proves the id is in use. It reads the record once — the only PCM read on
 * this path, and it happens at most once per id per record lifetime — to
 * recover the `sizeInBytes` the size collector needs, then never again.
 *
 * Holding both stores in one transaction is also what stops this seeding a row
 * for a record that is being deleted. Overlapping-scope "readwrite"
 * transactions are ordered by creation across the database (IDB 3.0 §2.7.2), so
 * a `removeFromIdb` either commits first — and then both the row and the record
 * read back absent here, and nothing is written — or commits after, and takes
 * the row with it. No orphan row can exist in the gap, because there is no gap:
 * every read and write on this path is in the transaction below. The same is
 * true of the migration sweep in `garbageCollectByAge`. */
async function updateAccessTimeInIdb(id: string): Promise<void> {
    const db = await openDb();
    const tx = db.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
    const metaStore = tx.objectStore(META_STORE_NAME);
    const meta = await awaitRequest(metaStore.get(id) as IDBRequest<BufferMeta | undefined>);
    if (meta) {
        metaStore.put({ ...meta, lastAccessed: Date.now() } satisfies BufferMeta, id);
    } else {
        const value = await awaitRequest(tx.objectStore(STORE_NAME).get(id) as IDBRequest<unknown>);
        const record = readOrdinaryStoredBuffer(value);
        if (record && 'channelData' in record) {
            metaStore.put(
                { lastAccessed: Date.now(), sizeInBytes: recordSizeInBytes(record) } satisfies BufferMeta,
                id
            );
        }
    }
    await awaitTransaction(tx);
}

/** The record's persisted `sizeInBytes`, or the same total recomputed from the
 * channels when the field is missing. A record written by a build older than
 * the field would otherwise seed a metadata row claiming zero bytes, and the
 * size collector would then evict everything else before touching it. */
function recordSizeInBytes(
    record: Pick<BlobAudioPcm, 'channelBlobs' | 'sizeInBytes'> | { channelData: Float32Array[]; sizeInBytes?: unknown }
): number {
    if ('channelBlobs' in record) {
        return record.sizeInBytes;
    }
    if (typeof record.sizeInBytes === 'number' && Number.isFinite(record.sizeInBytes)) {
        return record.sizeInBytes;
    }
    return record.channelData.reduce((total, channel) => total + channel.byteLength, 0);
}

function readLegacyCollectionMetadata(
    value: unknown
): { lastAccessed: number | undefined; sizeInBytes: number } | null {
    if (
        value === null ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        'format' in value ||
        'channelBlobs' in value
    ) {
        return null;
    }
    const { channelData, lastAccessed, sizeInBytes } = value as Record<string, unknown>;
    if (
        !Array.isArray(channelData) ||
        channelData.length === 0 ||
        !channelData.every(
            (channel: unknown): channel is Float32Array =>
                ArrayBuffer.isView(channel) && Object.prototype.toString.call(channel) === '[object Float32Array]'
        ) ||
        (lastAccessed !== undefined && (typeof lastAccessed !== 'number' || !Number.isFinite(lastAccessed)))
    ) {
        return null;
    }
    // Older rows may carry a size estimate that differs from the PCM byte length.
    return { lastAccessed, sizeInBytes: recordSizeInBytes({ channelData, sizeInBytes }) };
}

/** How much PCM one `garbageCollectByAge` pass may read to migrate records that
 * predate the metadata store.
 *
 * A record's size cannot be learned without reading it — IndexedDB has no
 * partial read — so the migration of a legacy store costs one read per record,
 * once, and the only question is how much of it happens at a time. Budgeting
 * *bytes* rather than records is what makes that bound hold: a count budget is
 * meaningless when one record can be a 69 MB freeze bounce and the next 4 KB.
 * At most one record overshoots, because the budget is checked before each
 * read and a record's size is only known after it. */
const LEGACY_MIGRATION_BYTE_BUDGET = 64 * 1024 * 1024;

/** Coalesce access-time refreshes (audit M-045). Holding one connection stops
 * the read path opening connections, but each read still ran its own readwrite
 * get+put transaction on the object store buffer persistence uses — measured in
 * `audioBufferCacheConnectionChurn.spec.ts`: one persist plus ten reads opened
 * eleven readwrite transactions, and now opens one, because `set()` seeds the
 * stamp from the record it writes and every read inside the window is free.
 *
 * The stamp only has to be accurate enough for the consumer that reads it, and
 * the age-based collector thinks in days (`garbageCollectByAge(maxAgeDays)`),
 * so one committed stamp per window per id keeps it exactly as honest. The
 * window is fixed, not sliding: skipped reads do not move the stamp, so a
 * buffer under continuous access still commits a fresh stamp once per window
 * rather than going quiet. A failed refresh keeps its stamp — it is retried
 * next window, and logged either way. */
const ACCESS_REFRESH_WINDOW_MS = 60_000;
const accessRefreshStampById = new Map<string, number>();

function refreshAccessTime(id: string): void {
    if (versionChangeLatched) {
        // The stamp has nowhere to go and will not for the life of the page.
        // Without this the refresh keeps calling a permanently-rejecting
        // `openDb()`, logging one warning per resident id per window forever.
        return;
    }
    const now = Date.now();
    const lastRefreshedAt = accessRefreshStampById.get(id);
    if (lastRefreshedAt !== undefined && now - lastRefreshedAt < ACCESS_REFRESH_WINDOW_MS) {
        return;
    }
    accessRefreshStampById.set(id, now);
    updateAccessTimeInIdb(id).catch((error: unknown) => {
        logger.warn('[audioBufferCache] Audio buffer access-time refresh failed', { id, error });
    });
}

function persistSerializedToIdb(
    id: string,
    data: SerializedBuffer,
    persistenceRevision: string,
    freezeProjectId?: number,
    scope?: ProjectAudioStorageLockScope
): Promise<CachedAudioPersistenceSettlement> {
    return runAudioStorageWrite(scope, async () => {
        const generation = claimPersistenceGeneration(id);
        try {
            const db = await openDb();
            if (persistenceGenerationById.get(id) !== generation) {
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
            return persistenceGenerationById.get(id) === generation
                ? { status: 'committed', persistenceRevision }
                : { status: 'failed' };
        } catch (error) {
            logger.warn('[audioBufferCache] Audio buffer persistence failed', { id, error });
            return { status: 'failed' };
        } finally {
            if (persistenceGenerationById.get(id) === generation) {
                persistenceGenerationById.delete(id);
            }
        }
    });
}

async function removeFromIdb(id: string, sourceAtRemoval: CachedAudioDurabilitySource | undefined): Promise<void> {
    const generation = claimPersistenceGeneration(id);
    try {
        await withProjectAudioStorageLock(async () => {
            const durableOwnedIds = await readDurableOwnedIdsOrAbort();
            if (durableOwnedIds === null) {
                return;
            }
            const db = await openDb();
            requireCurrentAudioOwnership(durableOwnedIds);
            if (persistenceGenerationById.get(id) !== generation) {
                return;
            }
            // Both rows under one transaction: a metadata row that outlived
            // its record keeps counting bytes that are no longer there.
            const tx = db.transaction([STORE_NAME, META_STORE_NAME, CHECKPOINT_RETENTION_STORE_NAME], 'readwrite');
            const retainedIds = await readCheckpointRetainedBufferIds(tx);
            requireCurrentAudioOwnership(durableOwnedIds, tx);
            let removed = false;
            if (
                persistenceGenerationById.get(id) === generation &&
                !durableOwnedIds.ids.has(id) &&
                !retainedIds.has(id)
            ) {
                tx.objectStore(STORE_NAME).delete(id);
                tx.objectStore(META_STORE_NAME).delete(id);
                removed = true;
            }
            await awaitTransaction(tx);
            if (
                removed &&
                isAudioOwnershipCurrent(durableOwnedIds) &&
                persistenceGenerationById.get(id) === generation &&
                durabilitySourceById.get(id) === sourceAtRemoval
            ) {
                invalidateCachedAudioDurabilitySource(id, 'removed');
            }
        });
    } catch (error) {
        logger.warn('[audioBufferCache] Audio buffer removal failed', { id, error });
    } finally {
        if (persistenceGenerationById.get(id) === generation) {
            persistenceGenerationById.delete(id);
        }
    }
}

const mipmapLevel1Cache = new Map<string, Float32Array>();

function clearWaveformCachesForId(id: string) {
    mipmapLevel1Cache.delete(id);
    for (const key of waveformCache.keys()) {
        if (key.startsWith(`${id}:`)) {
            waveformCache.delete(key);
        }
    }
}

/** Drop every in-memory trace of one buffer id: the decoded buffer, its
 * waveform and mipmap caches, and its access-refresh stamp.
 *
 * The stamp has to go with the rest (audit M-045). It is keyed by id and
 * nothing else prunes it, so leaving it behind retains an entry per buffer the
 * cache no longer holds, and — because the window is fixed rather than sliding
 * — it also suppresses the first refresh for up to a window if the same id
 * comes back. Every site that drops a buffer *by id* goes through here: LRU
 * eviction, the pinned-set rebuild, and all three collectors.
 *
 * `clear()` is the exception and stays hand-written, because it drops
 * everything at once and empties each map rather than walking ids. It has to
 * empty `mipmapLevel1Cache` too — that is the map this helper reaches only
 * via `clearWaveformCachesForId`. */
function dropCachedBufferEntry(id: string): void {
    cache.delete(id);
    residentFreezeProjectIdById.delete(id);
    clearWaveformCachesForId(id);
    accessRefreshStampById.delete(id);
}

function evictCachedBuffer(id: string): void {
    preparedAudioBufferLifecycle.recordRuntimeVacated(id);
    dropCachedBufferEntry(id);
}

function clearRuntimeCacheState(retainedIds?: ReadonlySet<string>): void {
    recordProjectAudioStorageTransitionIntent();
    const retainedSources = retainedIds ? captureRetainedCachedAudioDurabilitySources(retainedIds) : undefined;
    preparedAudioBufferLifecycle.beginProjectTransition(retainedIds);
    durabilitySourceById.clear();
    if (retainedIds) {
        for (const id of cache.keys()) {
            if (!retainedIds.has(id)) {
                dropCachedBufferEntry(id);
            }
        }
        pinnedBufferIds.clear();
        if (retainedSources) {
            restoreRetainedCachedAudioDurabilitySources(retainedSources);
        }
        return;
    }
    cache.clear();
    residentFreezeProjectIdById.clear();
    pinnedBufferIds.clear();
    waveformCache.clear();
    // The level-1 mipmap is keyed by id alone and is not bounded. Keeping it
    // across a project transition leaks memory and can draw the previous
    // project's peaks when the incoming project reuses an id.
    mipmapLevel1Cache.clear();
    accessRefreshStampById.clear();
}

const preparedAudioBufferLifecycle = createPreparedAudioBufferLifecycle({
    bufferStoreName: STORE_NAME,
    capturePcmPublicationAuthority: capturePreparedPcmPublicationAuthority,
    claimDurableMutation: claimPersistenceGeneration,
    createRuntimeBuffer,
    evictRuntime: dropCachedBufferEntry,
    finishDurableMutation: (id, generation) => {
        if (persistenceGenerationById.get(id) === generation) {
            persistenceGenerationById.delete(id);
        }
    },
    hasPinnedReservation: (id) => pinnedBufferIds.has(id),
    hasRuntime: (id) => cache.has(id),
    isDurableMutationCurrent: (id, generation) => persistenceGenerationById.get(id) === generation,
    isValidSerializedBuffer,
    metadataStoreName: META_STORE_NAME,
    openDatabase: openDb,
    recoveryStoreName: RECOVERY_STORE_NAME,
});

type PreparedAudioBuffers = {
    publish: () => number;
};

type PreparedStoredAudioBuffers = PreparedAudioBuffers & {
    cancel: () => void;
};

type PreparedImportedAudioBuffers = PreparedAudioBuffers & {
    persist: () => Promise<boolean>;
};

type PrepareBuffersFromIdbInput = {
    context: Pick<BaseAudioContext, 'createBuffer'>;
    ids?: string[];
    shouldContinue?: () => boolean;
};

/**
 * A buffer read back from storage is the stored record itself: its source is
 * durable at the stored revision (or external when the record carries none),
 * so nothing writes it back.
 */
function recordHydratedDurabilitySource(
    id: string,
    metadata: BufferMeta | undefined,
    persistenceRevision: string | null
): void {
    durabilitySourceById.set(id, {
        attempt: undefined,
        data: undefined,
        dataFactory: undefined,
        freezeProjectId: metadata?.freezeProjectId,
        identity:
            typeof persistenceRevision === 'string'
                ? { status: 'authenticated', revision: persistenceRevision }
                : { status: 'unauthenticated' },
        isAuthoritative: () => true,
        persistence: undefined,
        revision: ++nextDurabilitySourceRevision,
        status: typeof persistenceRevision === 'string' ? 'durable' : 'external',
    });
}

async function prepareBuffersFromIdb({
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
    type HydrationState = {
        admission: StoredPcmHydrationAdmission;
        id: string;
        metadata: BufferMeta | undefined;
        persistenceRevision: string | null;
    };
    const staged: Array<HydrationState & { buffer: AudioBuffer }> = [];
    const temporaryCaptures = preparedAudioBufferLifecycle.captureTemporaryPublications(ids);
    const provisionalReservations = ids ? preparedAudioBufferLifecycle.beginProjectReservations(ids) : undefined;
    let candidateSettled = false;
    let reservationsSettled = false;
    const excludedTemporaryIds = new Set(temporaryCaptures.keys());
    const settleExcludedTemporaryBuffers = (): Set<string> => {
        const temporaryAtPublication = new Set<string>();
        for (const [id, capture] of temporaryCaptures) {
            if (preparedAudioBufferLifecycle.evictCapturedTemporaryPublication(id, capture)) {
                temporaryAtPublication.add(id);
            }
        }
        return temporaryAtPublication;
    };
    const publishProjectReservations = (): void => {
        settleExcludedTemporaryBuffers();
        if (ids) {
            if (provisionalReservations) {
                try {
                    writePinnedBufferIds(ids);
                } finally {
                    reservationsSettled = true;
                    provisionalReservations.promote();
                }
            } else {
                replacePinnedBufferIds(ids);
            }
        }
    };
    const releaseReservations = (): void => {
        if (reservationsSettled) {
            return;
        }
        reservationsSettled = true;
        provisionalReservations?.release();
    };
    const cancel = (): void => {
        if (candidateSettled) {
            return;
        }
        candidateSettled = true;
        releaseReservations();
    };
    const cancelAsNull = (): null => {
        cancel();
        return null;
    };
    try {
        if (ids) {
            await runAudioStorageWrite(undefined, async () => {
                await preparedAudioBufferLifecycle.recoverProjectReservations(ids, provisionalReservations);
            });
        }
        if (shouldContinue?.() === false) {
            return cancelAsNull();
        }
        const db = await openDb();
        if (shouldContinue?.() === false) {
            return cancelAsNull();
        }
        const transaction = db.transaction([STORE_NAME, META_STORE_NAME], 'readonly');
        const keys = ids ?? (await awaitRequest(transaction.objectStore(STORE_NAME).getAllKeys()));
        const pending: Array<HydrationState & ({ buffer: AudioBuffer } | { data: BlobAudioPcm })> = [];

        for (const key of keys) {
            if (shouldContinue?.() === false) {
                return cancelAsNull();
            }
            if (typeof key !== 'string') {
                continue;
            }
            const id = key;
            if (excludedTemporaryIds.has(id)) {
                continue;
            }
            if (cache.has(id)) {
                continue;
            }
            const [storedData, meta] = await readOrdinaryPcmAndMetadata(transaction, id);
            if (shouldContinue?.() === false) {
                return cancelAsNull();
            }
            if (
                preparedAudioBufferLifecycle.shouldSuppressNonLeaseRead(
                    id,
                    preparedAudioBufferLifecycle.readPreparedOwner(meta)
                )
            ) {
                excludedTemporaryIds.add(id);
                continue;
            }
            const data = readOrdinaryStoredBuffer(storedData);
            if (data === null || !hasMatchingStoredPcmMetadata(data, meta)) {
                continue;
            }
            const persistenceRevision = readPersistentPcmRevision(meta);
            const source = durabilitySourceById.get(id);
            let admission: StoredPcmHydrationAdmission = { status: 'unknown' };
            if (source !== undefined) {
                if (
                    !source.isAuthoritative() ||
                    source.identity.status !== 'authenticated' ||
                    source.identity.revision !== persistenceRevision
                ) {
                    continue;
                }
                admission = {
                    status: 'authenticated',
                    persistenceRevision: source.identity.revision,
                    sourceStatus: source.status,
                };
            }
            const state = { admission, id, metadata: meta, persistenceRevision };
            if ('channelBlobs' in data) {
                pending.push({ ...state, data });
                continue;
            }
            const buffer = context.createBuffer(data.numberOfChannels, data.channelData[0]!.length, data.sampleRate);
            for (const [channel, samples] of data.channelData.entries()) {
                buffer.getChannelData(channel).set(samples);
            }
            pending.push({ ...state, buffer });
        }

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
                return cancelAsNull();
            }
            staged.push({ ...state, buffer });
        }
    } catch {
        releaseReservations();
        return {
            cancel,
            publish: () => {
                if (candidateSettled || shouldContinue?.() === false) {
                    cancel();
                    return 0;
                }
                candidateSettled = true;
                settleExcludedTemporaryBuffers();
                if (ids) {
                    replacePinnedBufferIds(ids);
                }
                return 0;
            },
        };
    }

    let published = false;
    return {
        cancel,
        publish: () => {
            if (published || candidateSettled || shouldContinue?.() === false) {
                cancel();
                return 0;
            }
            published = true;
            candidateSettled = true;
            publishProjectReservations();
            let publishedCount = 0;
            for (const { admission, id, buffer, metadata, persistenceRevision } of staged) {
                const currentSource = durabilitySourceById.get(id);
                const sourceIsCurrent =
                    admission.status === 'unknown'
                        ? currentSource === undefined
                        : currentSource !== undefined &&
                          currentSource.isAuthoritative() &&
                          currentSource.status === admission.sourceStatus &&
                          currentSource.identity.status === 'authenticated' &&
                          currentSource.identity.revision === admission.persistenceRevision;
                if (cache.has(id) || !sourceIsCurrent) {
                    continue;
                }
                audioCacheSet(id, buffer, metadata?.freezeProjectId, metadata !== undefined);
                recordHydratedDurabilitySource(id, metadata, persistenceRevision);
                publishedCount++;
            }
            return publishedCount;
        },
    };
}

type StoredPcmRehydration = {
    buffer: AudioBuffer;
    freezeProjectId: number | undefined;
    id: string;
    metadataKnown: boolean;
    source: CachedAudioDurabilitySource;
};

function readOrdinaryPcmAndMetadata(
    transaction: IDBTransaction,
    id: string
): Promise<[unknown, BufferMeta | undefined]> {
    return Promise.all([
        awaitRequest(transaction.objectStore(STORE_NAME).get(id) as IDBRequest<unknown>),
        awaitRequest(transaction.objectStore(META_STORE_NAME).get(id) as IDBRequest<BufferMeta | undefined>),
    ]);
}

async function readStoredPcmRehydration(tx: IDBTransaction, id: string): Promise<StoredPcmRehydration | undefined> {
    const source = durabilitySourceById.get(id);
    if (source?.identity.status !== 'authenticated') {
        return undefined;
    }
    const [data, meta] = await readOrdinaryPcmAndMetadata(tx, id);
    if (preparedAudioBufferLifecycle.shouldSuppressNonLeaseRead(id, readPreparedOwner(meta))) {
        return undefined;
    }
    if (
        !isValidStoredAudioPcm(data) ||
        !hasMatchingStoredPcmMetadata(data, meta) ||
        readPersistentPcmRevision(meta) !== source.identity.revision
    ) {
        return undefined;
    }
    const buffer = await constructStoredRuntimeBuffer(data);
    if (buffer === null) {
        return undefined;
    }
    return {
        buffer,
        freezeProjectId: meta?.freezeProjectId,
        id,
        metadataKnown: meta !== undefined,
        source,
    };
}

/**
 * Puts back the PCM eviction let go because storage holds it durably, for an
 * undo or redo about to replay an entry that names it. A record whose durable
 * source changed in the meantime (removed, rewritten) stays out. A failed read
 * leaves the buffer missing: the replay still applies, and the clip sounds once
 * its PCM is cached again.
 */
async function rehydrateEvictedDurableBuffers(ids: readonly string[]): Promise<void> {
    const evictedIds = [...new Set(ids)].filter((id) => !cache.has(id) && isRehydratableFromStorage(id));
    if (evictedIds.length === 0) {
        return;
    }
    let staged: Array<StoredPcmRehydration | undefined>;
    try {
        const db = await openDb();
        const tx = db.transaction([STORE_NAME, META_STORE_NAME], 'readonly');
        staged = await Promise.all(evictedIds.map((id) => readStoredPcmRehydration(tx, id)));
    } catch (error) {
        logger.warn('[audioBufferCache] Stored audio could not be rehydrated for an undo replay', {
            ids: evictedIds,
            error,
        });
        return;
    }
    for (const record of staged) {
        if (!record || cache.has(record.id) || durabilitySourceById.get(record.id) !== record.source) {
            continue;
        }
        audioCacheSet(record.id, record.buffer, record.freezeProjectId, record.metadataKnown);
    }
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
};

/**
 * The PCM a source of this session still holds for a write that has not
 * landed (pending, failed or never started): the same audio storage would hold.
 * The project-durability path persists exactly this data from these states.
 */
function readSessionPcm(source: CachedAudioDurabilitySource): SerializedBuffer | undefined {
    const holdsUnwrittenPcm =
        source.status === 'pending' || source.status === 'failed' || source.status === 'unpersisted';
    if (!holdsUnwrittenPcm || !source.isAuthoritative()) {
        return undefined;
    }
    try {
        return materializeCachedAudioDurabilitySource(source);
    } catch {
        return undefined;
    }
}

/**
 * With no record stored, a source of this session that still holds the PCM
 * supplies it; a source a removal emptied, or none, leaves the id absent.
 */
function readWithoutStoredRecord(id: string, source: CachedAudioDurabilitySource | undefined): UnpinnedStoredPcmRead {
    if (source === undefined || source.status === 'removed') {
        return { status: 'absent', id, source };
    }
    const data = readSessionPcm(source);
    if (!data) {
        return { status: 'refused', id };
    }
    return { status: 'session', buffer: createRuntimeBuffer(data), id, source };
}

async function readUnpinnedStoredPcm(tx: IDBTransaction, id: string): Promise<UnpinnedStoredPcmRead> {
    const [data, meta] = await readOrdinaryPcmAndMetadata(tx, id);
    const source = durabilitySourceById.get(id);
    if (data === undefined && meta === undefined) {
        return readWithoutStoredRecord(id, source);
    }
    if (
        preparedAudioBufferLifecycle.shouldSuppressNonLeaseRead(id, readPreparedOwner(meta)) ||
        !isValidStoredAudioPcm(data) ||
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
    const buffer = await constructStoredRuntimeBuffer(data);
    if (buffer === null) {
        return { status: 'refused', id };
    }
    return { status: 'staged', buffer, id, metadata: meta, persistenceRevision, source };
}

/**
 * Puts stored PCM back into the runtime cache for buffers a caller is about to
 * play, whether this session or an earlier one stored it. Unlike the project
 * load it leaves the pinned set and project reservations alone, and unlike the
 * undo rehydration it admits a record no source of this session knows. The
 * record is not rewritten: the restored buffer's source is the record itself.
 * With no record yet, a write of this session that has not landed supplies the
 * PCM it holds, and that source is left as it is: a pending write keeps
 * running and a failed one waits for the durability retry, so nothing is
 * written here. A prepared-lease, invalid or superseded record stays out, and
 * a failed read restores nothing and reports no id absent, so a caller never
 * treats stored audio it could not read as missing.
 */
async function restoreUnpinnedStoredBuffers(
    ids: readonly string[],
    isCurrent?: () => boolean
): Promise<UnpinnedStoredPcmRestoration> {
    const candidateIds = [...new Set(ids)].filter((id) => !cache.has(id));
    const initiallyUncached = [...candidateIds];
    const restored = new Map<string, AudioBuffer>();
    if (candidateIds.length === 0) {
        return { absent: [], initiallyUncached, restored };
    }
    let reads: UnpinnedStoredPcmRead[];
    try {
        const db = await openDb();
        const tx = db.transaction([STORE_NAME, META_STORE_NAME], 'readonly');
        reads = await Promise.all(candidateIds.map((id) => readUnpinnedStoredPcm(tx, id)));
    } catch (error) {
        logger.warn('[audioBufferCache] Stored audio could not be restored for playback', {
            ids: candidateIds,
            error,
        });
        return { absent: [], initiallyUncached, restored };
    }
    const absent: string[] = [];
    for (const read of reads) {
        if (isCurrent?.() === false || read.status === 'refused' || cache.has(read.id)) {
            continue;
        }
        // A write or removal that landed while storage was read supersedes it.
        if (durabilitySourceById.get(read.id) !== read.source) {
            continue;
        }
        if (read.status === 'absent') {
            absent.push(read.id);
            continue;
        }
        if (read.status === 'session') {
            audioCacheSet(read.id, read.buffer, read.source.freezeProjectId, true);
            restored.set(read.id, read.buffer);
            continue;
        }
        audioCacheSet(read.id, read.buffer, read.metadata?.freezeProjectId, read.metadata !== undefined);
        recordHydratedDurabilitySource(read.id, read.metadata, read.persistenceRevision);
        restored.set(read.id, read.buffer);
    }
    return { absent, initiallyUncached, restored };
}

type GarbageCollectFreezeFilesInput = {
    activeIds: Set<string>;
    projectId: number;
};

type AudioBufferCacheSetOptions = {
    freezeProjectId?: number;
};

type AudioBufferCacheClearRuntimeOptions = {
    retainedIds?: Iterable<string>;
};

type PersistPreparedBufferInput = {
    id: string;
    buffer: AudioBuffer;
    leaseId?: string;
};

type ReopenPreparedBufferInput = {
    id: string;
    leaseId: string;
    context: Pick<BaseAudioContext, 'createBuffer'>;
};

type ReleasePreparedBufferInput = {
    id: string;
    leaseId: string;
    disposition: 'discard' | 'project-owned';
};

/** Persist one collision-safe prepared owner, then publish its committed PCM for synchronous reads. */
async function persistPreparedBuffer({ id, buffer, leaseId }: PersistPreparedBufferInput) {
    return runPreparedAudioStorageWrite(id, (runStoragePhase) => {
        const admittedLeaseId = leaseId ?? `prepared-audio-${crypto.randomUUID()}`;
        const data = serializeBuffer(buffer);
        return preparedAudioBufferLifecycle.persist(
            {
                id,
                leaseId: admittedLeaseId,
                data,
            },
            runStoragePhase
        );
    });
}

/** Reconstruct one exact prepared owner without making every playback read async. */
async function reopenPreparedBuffer({ id, leaseId, context }: ReopenPreparedBufferInput) {
    return runPreparedAudioStorageWrite(id, (runStoragePhase) =>
        preparedAudioBufferLifecycle.reopen({ id, leaseId, context }, runStoragePhase)
    );
}

/** Settle one temporary owner transactionally; project transfer retains PCM. */
async function releasePreparedBuffer({ id, leaseId, disposition }: ReleasePreparedBufferInput) {
    return runPreparedAudioStorageWrite(id, (runStoragePhase) =>
        preparedAudioBufferLifecycle.release({ id, leaseId, disposition }, runStoragePhase)
    );
}

export async function reclaimPreparedBufferOrphans({
    createdBeforeMs,
    liveLeaseIds,
}: {
    createdBeforeMs: number;
    liveLeaseIds: readonly string[];
}) {
    return withProjectAudioStorageLock(() =>
        preparedAudioBufferLifecycle.reclaimOrphans({ createdBeforeMs, liveLeaseIds })
    );
}

export function clearRuntimeAudioBufferCache({ retainedIds }: AudioBufferCacheClearRuntimeOptions = {}): void {
    if (!retainedIds) {
        clearRuntimeCacheState();
        return;
    }
    const retainedIdSet = new Set(retainedIds);
    clearRuntimeCacheState(retainedIdSet);
}

type CachedAudioBuffersDurabilityResult =
    | {
          status: 'durable';
          isCurrent: () => boolean;
          release: () => void;
      }
    | {
          status: 'failed';
          failedIds: readonly string[];
      }
    | {
          status: 'superseded';
      };

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

async function readCheckpointRetainedBufferIds(transaction: IDBTransaction): Promise<Set<string>> {
    const retentionStore = transaction.objectStore(CHECKPOINT_RETENTION_STORE_NAME);
    const [values, keys] = await Promise.all([
        awaitRequest(retentionStore.getAll() as IDBRequest<unknown[]>),
        awaitRequest(retentionStore.getAllKeys()),
    ]);
    if (values.length !== keys.length) {
        throw new Error('Checkpoint audio retention ownership is unreadable.');
    }
    const retainedIds = new Set<string>();
    for (let index = 0; index < keys.length; index++) {
        const retention = readCheckpointAudioRetention(values[index], keys[index]!);
        if (retention === null) {
            throw new Error('Checkpoint audio retention ownership is invalid.');
        }
        for (const versionKey of retention.versionKeys) {
            retainedIds.add(readCheckpointAudioVersionKey(versionKey)![0]);
        }
    }
    return retainedIds;
}

export function authenticateCheckpointAudioRetentionReceipt(
    durabilityReceipt: CheckpointRetentionDurabilityReceipt
): CheckpointRetentionDurabilityAuthority {
    const authority = checkpointRetentionAuthorityByReceipt.get(durabilityReceipt);
    if (!authority) {
        throw new Error('Checkpoint audio retention requires an authentic active durability receipt.');
    }
    return authority;
}

type ReadAudioDurabilityInWorker = (ids: readonly string[]) => Promise<readonly (string | null)[] | undefined>;

async function readDurableAudioBufferRevisions(
    ids: readonly string[],
    readInWorker?: ReadAudioDurabilityInWorker
): Promise<ReadonlyMap<string, string | null>> {
    if (ids.length === 0) {
        return new Map();
    }
    const database = await openDb();
    if (readInWorker) {
        const revisions = await readInWorker(ids);
        if (revisions !== undefined) {
            return new Map(ids.map((id, index) => [id, revisions[index] ?? null] as const));
        }
    }
    const transaction = database.transaction([STORE_NAME, META_STORE_NAME], 'readonly');
    const bufferStore = transaction.objectStore(STORE_NAME);
    const metadataStore = transaction.objectStore(META_STORE_NAME);
    const pairs = await Promise.all(
        ids.map((id) =>
            Promise.all([
                awaitRequest(bufferStore.get(id) as IDBRequest<unknown>),
                awaitRequest(metadataStore.get(id) as IDBRequest<BufferMeta | undefined>),
            ])
        )
    );
    await awaitTransaction(transaction);
    return new Map(
        ids.map((id, index) => [id, readDurableAudioBufferRevision(pairs[index]?.[0], pairs[index]?.[1])] as const)
    );
}

async function ensureDurableAudioBuffersInScope(
    requiredIds: readonly string[],
    admissionWitness: AudioStorageWriteAdmissionWitness,
    scope: ProjectAudioStorageLockScope,
    {
        readInWorker,
        lifecycleWitness = preparedAudioBufferLifecycle.captureProjectDurabilityWitness(requiredIds),
        settlementsSettled = false,
    }: {
        readInWorker?: ReadAudioDurabilityInWorker;
        lifecycleWitness?: ReturnType<typeof preparedAudioBufferLifecycle.captureProjectDurabilityWitness>;
        settlementsSettled?: boolean;
    }
): Promise<CachedAudioBuffersDurabilityResult> {
    if (
        !settlementsSettled &&
        (admissionWitness.preparedTicketSettlements.length > 0 ||
            preparedAudioBufferLifecycle.hasPendingProjectDurabilitySettlements(lifecycleWitness))
    ) {
        return { status: 'superseded' };
    }
    const capturedSourceById = new Map<string, CachedAudioDurabilitySource | undefined>();
    const runtimeAbsentAtCaptureById = new Map<string, boolean>();
    for (const id of requiredIds) {
        const runtimeAbsent = !cache.has(id);
        runtimeAbsentAtCaptureById.set(id, runtimeAbsent);
        let source = durabilitySourceById.get(id);
        if (source === undefined && !runtimeAbsent) {
            source = {
                attempt: undefined,
                data: undefined,
                dataFactory: undefined,
                freezeProjectId: residentFreezeProjectIdById.get(id),
                identity: { status: 'unauthenticated' },
                isAuthoritative: () => true,
                persistence: undefined,
                revision: ++nextDurabilitySourceRevision,
                status: 'external',
            };
            durabilitySourceById.set(id, source);
        }
        capturedSourceById.set(id, source);
    }
    const isSourceCurrent = (): boolean =>
        requiredIds.every((id) => durabilitySourceById.get(id) === capturedSourceById.get(id));
    const capturedAttempts = requiredIds.flatMap((id) => {
        const source = durabilitySourceById.get(id);
        if (!source) {
            return [];
        }
        if (source.status === 'removed') {
            return [{ id, attempt: Promise.resolve(false) }];
        }
        if (source.status === 'pending') {
            return source.attempt ? [{ id, attempt: source.attempt }] : [{ id, attempt: Promise.resolve(false) }];
        }
        if (
            (source.status === 'failed' || source.status === 'unpersisted') &&
            (source.data || source.dataFactory || source.folderPcm)
        ) {
            return [{ id, attempt: startCachedAudioDurabilityAttempt(id, source, scope) }];
        }
        return [];
    });
    const reservations = preparedAudioBufferLifecycle.beginProjectDurabilityReservations(lifecycleWitness);
    const isCurrent = (): boolean =>
        isAudioStorageWriteAdmissionCurrent(admissionWitness) &&
        reservations.isCurrent() &&
        preparedAudioBufferLifecycle.isProjectDurabilityWitnessCurrent(lifecycleWitness) &&
        isSourceCurrent();
    const failAndRelease = (failedIds: readonly string[]): CachedAudioBuffersDurabilityResult => {
        const wasCurrent = isCurrent();
        reservations.release();
        return wasCurrent ? { status: 'failed', failedIds } : { status: 'superseded' };
    };
    try {
        const attemptResults = await Promise.all(
            capturedAttempts.map(async ({ id, attempt }) => ({
                id,
                persisted: await attempt,
            }))
        );
        if (!isCurrent()) {
            reservations.release();
            return { status: 'superseded' };
        }
        const failedAttemptIds = attemptResults.filter(({ persisted }) => !persisted).map(({ id }) => id);
        if (failedAttemptIds.length > 0) {
            return failAndRelease(failedAttemptIds);
        }

        const recoveryRevisions = await preparedAudioBufferLifecycle.captureProjectRecoveryRevisions(lifecycleWitness);
        if (recoveryRevisions === null || !isCurrent()) {
            reservations.release();
            return { status: 'superseded' };
        }
        if (!reservations.strengthen() || !isCurrent()) {
            reservations.release();
            return { status: 'superseded' };
        }
        const recovery = await preparedAudioBufferLifecycle.recoverCapturedProjectReservations(
            recoveryRevisions,
            lifecycleWitness,
            reservations
        );
        if (recovery === 'superseded' || !isCurrent()) {
            reservations.release();
            return { status: 'superseded' };
        }
        if (recovery === 'failed') {
            return failAndRelease(requiredIds);
        }
        const durableRevisionById = await readDurableAudioBufferRevisions(requiredIds, readInWorker);
        if (!isCurrent()) {
            reservations.release();
            return { status: 'superseded' };
        }
        const failedIds = requiredIds.filter((id) => durableRevisionById.get(id) === null);
        if (failedIds.length > 0) {
            return failAndRelease(failedIds);
        }
        for (const id of requiredIds) {
            const revision = durableRevisionById.get(id)!;
            const source = capturedSourceById.get(id);
            if (source !== undefined) {
                if (source.identity.status !== 'authenticated') {
                    return failAndRelease([id]);
                }
                if (source.identity.revision !== revision) {
                    reservations.release();
                    return { status: 'superseded' };
                }
                continue;
            }
            if (runtimeAbsentAtCaptureById.get(id) !== true || cache.has(id) || durabilitySourceById.has(id)) {
                reservations.release();
                return { status: 'superseded' };
            }
        }
        for (const id of requiredIds) {
            if (capturedSourceById.get(id) !== undefined) {
                continue;
            }
            const source: CachedAudioDurabilitySource = {
                attempt: undefined,
                data: undefined,
                dataFactory: undefined,
                freezeProjectId: undefined,
                identity: { status: 'authenticated', revision: durableRevisionById.get(id)! },
                isAuthoritative: () => true,
                persistence: undefined,
                revision: ++nextDurabilitySourceRevision,
                status: 'durable',
            };
            durabilitySourceById.set(id, source);
            capturedSourceById.set(id, source);
        }
        const expectedPersistenceRevisionById = new Map(
            requiredIds.map((id) => [id, durableRevisionById.get(id)!] as const)
        );
        let released = false;
        const authority: CheckpointRetentionDurabilityAuthority = {
            bufferIds: requiredIds.toSorted(),
            expectedPersistenceRevisionById,
            isCurrent: () =>
                !released &&
                isCurrent() &&
                requiredIds.every((id) => {
                    const source = capturedSourceById.get(id);
                    return (
                        source?.identity.status === 'authenticated' &&
                        source.identity.revision === expectedPersistenceRevisionById.get(id)
                    );
                }),
        };
        const receipt: CheckpointRetentionDurabilityReceipt = {
            status: 'durable',
            isCurrent: authority.isCurrent,
            release: () => {
                if (released) {
                    return;
                }
                released = true;
                checkpointRetentionAuthorityByReceipt.delete(receipt);
                reservations.release();
            },
        };
        checkpointRetentionAuthorityByReceipt.set(receipt, authority);
        return receipt;
    } catch {
        return failAndRelease(requiredIds);
    }
}

function ensureDurableAudioBuffers(
    ids: readonly string[],
    scope?: ProjectAudioStorageLockScope,
    readInWorker?: ReadAudioDurabilityInWorker
): Promise<CachedAudioBuffersDurabilityResult> {
    const requiredIds = [...new Set(ids)];
    const admissionWitness = captureAudioStorageWriteAdmission(requiredIds);
    if (scope !== undefined) {
        return runInProjectAudioStorageLock(scope, () =>
            ensureDurableAudioBuffersInScope(requiredIds, admissionWitness, scope, { readInWorker })
        );
    }
    const lifecycleWitness = preparedAudioBufferLifecycle.captureProjectDurabilityWitness(requiredIds);
    const acquireAfterSettlements = (): Promise<CachedAudioBuffersDurabilityResult> =>
        withProjectAudioStorageLock((activeScope) => {
            if (
                !isAudioStorageWriteAdmissionCurrent(admissionWitness, true) ||
                !preparedAudioBufferLifecycle.isProjectDurabilityWitnessCurrent(lifecycleWitness)
            ) {
                return Promise.resolve({ status: 'superseded' as const });
            }
            return runInProjectAudioStorageLock(activeScope, () =>
                ensureDurableAudioBuffersInScope(requiredIds, admissionWitness, activeScope, {
                    readInWorker,
                    lifecycleWitness,
                    settlementsSettled: true,
                })
            );
        });
    if (
        admissionWitness.preparedTicketSettlements.length === 0 &&
        !preparedAudioBufferLifecycle.hasPendingProjectDurabilitySettlements(lifecycleWitness)
    ) {
        return acquireAfterSettlements();
    }
    return Promise.all([
        preparedAudioBufferLifecycle.waitForProjectDurabilityWitness(lifecycleWitness),
        ...admissionWitness.preparedTicketSettlements,
    ]).then(([settlementsCurrent]) =>
        settlementsCurrent ? acquireAfterSettlements() : { status: 'superseded' as const }
    );
}

/** The durable owned-id set is fetched before any deletion decision in every
 * collection run (issue #3777). A rejected provider leaves the owned set
 * unknown, so no entry can be proven unowned and nothing is deleted. An
 * unfilled provider port throws, so the collection rejects before deleting. */
type AudioBufferOwnershipCensus = {
    ids: ReadonlySet<string>;
    isCurrent: () => boolean;
};

function isOwnershipSnapshot(
    value: readonly string[] | DurableAudioBufferOwnershipSnapshot
): value is DurableAudioBufferOwnershipSnapshot {
    return !Array.isArray(value);
}

function isAudioOwnershipCurrent(census: AudioBufferOwnershipCensus): boolean {
    try {
        return census.isCurrent() === true;
    } catch (error) {
        logger.warn('[audioBufferCache] Audio ownership currentness check failed; collection refused', { error });
        return false;
    }
}

function requireCurrentAudioOwnership(census: AudioBufferOwnershipCensus, transaction?: IDBTransaction): void {
    if (isAudioOwnershipCurrent(census)) {
        return;
    }
    // The age sweep can already have queued deletes before its next legacy
    // record read. Abort those too when the local owner census changes.
    transaction?.abort();
    throw new Error('Audio buffer ownership census is no longer current; collection refused.');
}

async function readDurableOwnedIdsOrAbort(): Promise<AudioBufferOwnershipCensus | null> {
    const pending = fetchDurableOwnedAudioBufferIds();
    try {
        const value = await pending;
        const snapshot = isOwnershipSnapshot(value);
        const ids = snapshot ? value.ids : value;
        if (
            !Array.isArray(ids) ||
            ids.some((id) => typeof id !== 'string' || id.trim().length === 0) ||
            (snapshot && typeof value.isCurrent !== 'function')
        ) {
            throw new Error('Audio buffer ownership census is invalid.');
        }
        const census = {
            ids: new Set<string>(ids),
            isCurrent: snapshot ? () => value.isCurrent() : () => true,
        };
        requireCurrentAudioOwnership(census);
        return census;
    } catch (error) {
        logger.warn('[audioBufferCache] Durable ownership enumeration failed; collection aborted without deleting', {
            error,
        });
        return null;
    }
}

export const audioBufferCache = {
    /** Runtime publication identity only; this is not a durable-media receipt. */
    readRuntimeMaterialPublication(id: string, buffer: AudioBuffer): number | undefined {
        const source = durabilitySourceById.get(id);
        if (cache.get(id) !== buffer || !source || source.status === 'removed' || !source.isAuthoritative()) {
            return undefined;
        }
        return source.revision;
    },

    get(id: string): AudioBuffer | undefined {
        const buf = audioCacheGet(id);
        if (buf) {
            refreshAccessTime(id);
        }
        return buf;
    },

    set(id: string, buffer: AudioBuffer, { freezeProjectId }: AudioBufferCacheSetOptions = {}): void {
        audioCacheSet(id, buffer, freezeProjectId, true);
        clearWaveformCachesForId(id);
        const data = serializeBuffer(buffer);
        // Seed the coalescing stamp from the record being written (audit M-045).
        // The persisted `lastAccessed` *is* a fresh access stamp, so without
        // this the first read after every persist spends a whole readwrite
        // get+put transaction rewriting a timestamp that is already current.
        accessRefreshStampById.set(id, data.lastAccessed);
        const source = recordCachedAudioDurabilitySource(id, data, freezeProjectId);
        void startCachedAudioDurabilityAttempt(id, source);
    },

    /**
     * Resident for this session only: no PCM is kept to write later and
     * nothing is written, so a record storage holds for the id is never
     * overwritten. Evicted, the buffer is gone.
     */
    holdForSession(id: string, buffer: AudioBuffer): void {
        audioCacheSet(id, buffer, undefined, true);
        clearWaveformCachesForId(id);
        invalidateCachedAudioDurabilitySource(id, 'external');
    },

    remove(id: string): void {
        const sourceAtRemoval = rebindCachedAudioDurabilitySourceForRemoval(id);
        pinnedBufferIds.delete(id);
        evictCachedBuffer(id);
        void removeFromIdb(id, sourceAtRemoval);
    },

    has(id: string): boolean {
        return cache.has(id);
    },

    ensureDurable: ensureDurableAudioBuffers,

    persistPreparedBuffer,

    reopenPreparedBuffer,

    releasePreparedBuffer,

    getWaveformPeaks(
        id: string,
        numBins: number,
        windowOpts?: { startSample?: number; endSample?: number }
    ): Float32Array {
        if (numBins <= 0) {
            return new Float32Array(0);
        }

        const buffer = cache.get(id);
        if (!buffer) {
            return new Float32Array(numBins);
        }

        // Runs before the waveform-cache hit on purpose: a fully cached peak
        // read is still a use of the buffer, and the age-based collector must
        // see it. Coalescing (audit M-045) makes this at most one committed
        // stamp per window per id, not one readwrite transaction per paint.
        refreshAccessTime(id);
        const totalSamples = buffer.length;
        const rawStart = windowOpts?.startSample ?? 0;
        const rawEnd = windowOpts?.endSample ?? totalSamples;
        const windowStart = Math.max(0, Math.min(totalSamples, Math.floor(rawStart)));
        const windowEnd = Math.max(windowStart, Math.min(totalSamples, Math.floor(rawEnd)));
        const windowLength = windowEnd - windowStart;

        // Cache key includes the window so trimmed / offset clips don't collide
        // with full-buffer peaks.
        const key = `${id}:${numBins}:${windowStart}:${windowEnd}`;
        const cached = waveformCache.get(key);
        if (cached) {
            return cached;
        }

        if (windowLength <= 0) {
            const empty = new Float32Array(numBins);
            waveformCacheSet(key, empty);
            return empty;
        }

        const channelData = buffer.getChannelData(0);
        const peaks = new Float32Array(numBins);
        const samplesPerBin = windowLength / numBins;

        if (samplesPerBin >= 256) {
            // Use Mipmap Level 1 — cached at 256-sample resolution over the
            // entire buffer. We sub-range into it by windowStart/windowEnd.
            let mipmap = mipmapLevel1Cache.get(id);
            if (!mipmap) {
                const mipmapLength = Math.ceil(channelData.length / 256);
                mipmap = new Float32Array(mipmapLength);
                for (let index = 0; index < mipmapLength; index++) {
                    let peak = 0;
                    const start = index * 256;
                    const end = Math.min(start + 256, channelData.length);
                    for (let jIndex = start; jIndex < end; jIndex++) {
                        const abs = Math.abs(channelData[jIndex]!);
                        if (abs > peak) {
                            peak = abs;
                        }
                    }
                    mipmap[index] = peak;
                }
                mipmapLevel1Cache.set(id, mipmap);
            }

            const mipmapWindowStart = windowStart / 256;
            const mipmapWindowEnd = Math.min(windowEnd / 256, mipmap.length);
            const mipmapWindowLen = Math.max(0, mipmapWindowEnd - mipmapWindowStart);
            const mipmapSamplesPerBin = mipmapWindowLen / numBins;
            for (let bin = 0; bin < numBins; bin++) {
                let peak = 0;
                const start = Math.floor(mipmapWindowStart + bin * mipmapSamplesPerBin);
                const end = Math.floor(Math.min(mipmapWindowStart + (bin + 1) * mipmapSamplesPerBin, mipmap.length));
                if (start === end) {
                    peak = mipmap[start] || 0;
                } else {
                    for (let index = start; index < end; index++) {
                        const value = mipmap[index]!;
                        if (value > peak) {
                            peak = value;
                        }
                    }
                }
                peaks[bin] = peak;
            }
        } else {
            // High zoom: read directly from the windowed portion of the buffer.
            for (let bin = 0; bin < numBins; bin++) {
                let peak = 0;
                const start = Math.floor(windowStart + bin * samplesPerBin);
                const end = Math.floor(Math.min(windowStart + (bin + 1) * samplesPerBin, windowEnd));
                if (start === end) {
                    peak = Math.abs(channelData[start] || 0);
                } else {
                    for (let index = start; index < end; index++) {
                        const abs = Math.abs(channelData[index]!);
                        if (abs > peak) {
                            peak = abs;
                        }
                    }
                }
                peaks[bin] = peak;
            }
        }

        waveformCacheSet(key, peaks);
        return peaks;
    },

    async restoreFromIdb({
        context,
        ids,
        shouldContinue,
    }: {
        context: Pick<BaseAudioContext, 'createBuffer'>;
        ids?: string[];
        shouldContinue?: () => boolean;
    }): Promise<number> {
        const prepared = await prepareBuffersFromIdb({ context, ids, shouldContinue });
        if (!prepared || shouldContinue?.() === false) {
            prepared?.cancel();
            return 0;
        }
        return prepared.publish();
    },

    prepareFromIdb({
        context,
        ids,
        shouldContinue,
    }: {
        context: Pick<BaseAudioContext, 'createBuffer'>;
        ids?: string[];
        shouldContinue?: () => boolean;
    }): Promise<PreparedStoredAudioBuffers | null> {
        return prepareBuffersFromIdb({ context, ids, shouldContinue });
    },

    rehydrateEvicted: rehydrateEvictedDurableBuffers,

    restoreUnpinned: restoreUnpinnedStoredBuffers,

    clear(): void {
        cancelAllImportCandidates();
        clearRuntimeCacheState();
        persistenceGenerationById.clear();
        // Deliberately keeps the memoized connection (audit M-045). Clearing the
        // object store does not invalidate the connection, so dropping the memo
        // here would abandon the handle the clear is still running on: the clear
        // holds it alive to completion while every later caller opens a second
        // one, and the orphan then blocks any `versionchange` for the life of
        // the page. That leak is the whole reason, and it is sufficient on its
        // own.
        //
        // The lock and census wait can let a later `set()` establish a new
        // durability source before deletion starts. The transaction retains
        // every current source, so clearing cannot erase that replacement.
        void withProjectAudioStorageLock(async () => {
            const durableOwnedIds = await readDurableOwnedIdsOrAbort();
            if (durableOwnedIds === null) {
                return;
            }
            const db = await openDb();
            requireCurrentAudioOwnership(durableOwnedIds);
            const tx = db.transaction(
                [STORE_NAME, META_STORE_NAME, RECOVERY_STORE_NAME, CHECKPOINT_RETENTION_STORE_NAME],
                'readwrite'
            );
            const retainedIds = await readCheckpointRetainedBufferIds(tx);
            requireCurrentAudioOwnership(durableOwnedIds, tx);
            const bufferStore = tx.objectStore(STORE_NAME);
            const metadataStore = tx.objectStore(META_STORE_NAME);
            const [bufferKeys, metadataKeys] = await Promise.all([
                awaitRequest(bufferStore.getAllKeys()),
                awaitRequest(metadataStore.getAllKeys()),
            ]);
            requireCurrentAudioOwnership(durableOwnedIds, tx);
            for (const key of new Set([...bufferKeys, ...metadataKeys])) {
                if (
                    typeof key === 'string' &&
                    (durabilitySourceById.has(key) || durableOwnedIds.ids.has(key) || retainedIds.has(key))
                ) {
                    continue;
                }
                bufferStore.delete(key);
                metadataStore.delete(key);
            }
            tx.objectStore(RECOVERY_STORE_NAME).clear();
            await awaitTransaction(tx);
        }).catch((error: unknown) => {
            logger.warn('[audioBufferCache] Audio buffer store clear failed', { error });
        });
    },

    cancelPendingImport(): void {
        cancelPendingImportCandidate();
    },

    /** Serialize the given buffer IDs to base64-encoded PCM for embedding in a
     * .sourdaw project file. IDs not found in the in-memory cache are fetched
     * from IDB before serialization. IDs that cannot be resolved are silently
     * omitted from the result. */
    async exportBuffers(ids: string[]): Promise<Record<string, ExportedAudioBuffer>> {
        const result: Record<string, ExportedAudioBuffer> = {};
        const metadataById = new Map<string, BufferMeta>();
        const temporaryIds = new Set(
            ids.filter((id) => preparedAudioBufferLifecycle.shouldSuppressNonLeaseRead(id, null))
        );
        try {
            const db = await openDb();
            const tx = db.transaction(META_STORE_NAME, 'readonly');
            const metaStore = tx.objectStore(META_STORE_NAME);
            const metadataRows = await Promise.all(
                ids.map((id) => awaitRequest(metaStore.get(id) as IDBRequest<BufferMeta | undefined>))
            );
            for (let index = 0; index < ids.length; index++) {
                const metadata = metadataRows[index];
                if (metadata) {
                    metadataById.set(ids[index]!, metadata);
                    const id = ids[index]!;
                    if (
                        preparedAudioBufferLifecycle.shouldSuppressNonLeaseRead(
                            id,
                            preparedAudioBufferLifecycle.readPreparedOwner(metadata)
                        )
                    ) {
                        temporaryIds.add(id);
                    }
                }
            }
        } catch (error) {
            logger.warn('[audioBufferCache] Export could not read buffer metadata from IndexedDB', { ids, error });
        }

        // Pass 1: serialize buffers already in the in-memory cache
        for (const id of ids) {
            if (temporaryIds.has(id)) {
                continue;
            }
            const buf = cache.get(id);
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
            if (residentFreezeProjectIdById.has(id)) {
                freezeProjectId = residentFreezeProjectIdById.get(id);
            }
            if (freezeProjectId !== undefined) {
                exported.freezeProjectId = freezeProjectId;
            }
            result[id] = exported;
        }

        // Pass 2: for IDs evicted from the LRU cache, read SerializedBuffer
        // directly from IDB and encode without reconstructing an AudioBuffer
        // (which would require an AudioContext we may not have here).
        const missingIds = ids.filter((id) => !(id in result) && !temporaryIds.has(id));
        if (missingIds.length > 0) {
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
                    refreshAccessTime(id);
                    const exported: ExportedAudioBuffer = {
                        sampleRate: data.sampleRate,
                        numberOfChannels: data.numberOfChannels,
                        channelData: await encodeStoredPcmChannels(data),
                    };
                    const freezeProjectId = metadata?.freezeProjectId ?? metadataById.get(id)?.freezeProjectId;
                    if (freezeProjectId !== undefined) {
                        exported.freezeProjectId = freezeProjectId;
                    }
                    result[id] = exported;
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

        return result;
    },

    /** Take authoritative incoming buffers without publishing them. The caller
     * owns the final synchronous project-transition commit.
     *
     * `buffers` carries base64 PCM read back out of a `.sourdaw` file — the one
     * place that shape still exists. `decodedBuffers` carries AudioBuffers a
     * caller already decoded (the DAWproject importer decodes its assets with
     * `decodeAudioData`), so nothing on that path is encoded just to be decoded
     * again a few frames later. */
    importBuffers({
        buffers,
        decodedBuffers,
        decodedDurabilitySources,
        cacheIds,
        signal,
        context,
        shouldContinue,
    }: {
        buffers: Record<string, ExportedAudioBuffer>;
        decodedBuffers?: Record<string, AudioBuffer>;
        decodedDurabilitySources?: Record<string, FolderDurabilitySource>;
        cacheIds?: string[];
        signal?: AbortSignal;
        context: BaseAudioContext;
        shouldContinue?: () => boolean;
    }): PreparedImportedAudioBuffers | null {
        const candidateId = ++nextImportCandidateId;
        activeImportCandidateId = candidateId;
        const staged: Array<{ id: string; buffer: AudioBuffer }> = [];
        const cacheIdSet = cacheIds ? new Set(cacheIds) : undefined;

        // One entry list over both sources. `readChannels` stays lazy so a
        // buffer the active arrangement does not reference is never decoded
        // before the persistence transaction needs it.
        const entries: ImportedAudioBufferEntry[] = [];

        for (const [id, data] of Object.entries(buffers)) {
            if (shouldContinue?.() === false) {
                return null;
            }
            if (!isValidExportedAudioBuffer(data)) {
                return null;
            }
            const encodedChannels = [...data.channelData];
            entries.push({
                id,
                sampleRate: data.sampleRate,
                numberOfChannels: data.numberOfChannels,
                freezeProjectId: data.freezeProjectId,
                resident: null,
                readChannels: () => encodedChannels.map(base64ToFloat32),
            });
        }

        for (const [id, buffer] of Object.entries(decodedBuffers ?? {})) {
            if (shouldContinue?.() === false) {
                return null;
            }
            if (buffer.numberOfChannels <= 0 || buffer.length <= 0) {
                return null;
            }
            const authenticatedSource =
                decodedDurabilitySources && Object.hasOwn(decodedDurabilitySources, id)
                    ? decodedDurabilitySources[id]
                    : undefined;
            const entry: ImportedAudioBufferEntry = {
                id,
                sampleRate: buffer.sampleRate,
                numberOfChannels: buffer.numberOfChannels,
                resident: buffer,
            };
            if (authenticatedSource) {
                entry.folderPcm = {
                    data: authenticatedSource,
                    channelBytes: buffer.length * Float32Array.BYTES_PER_ELEMENT,
                    numberOfChannels: buffer.numberOfChannels,
                    sampleRate: buffer.sampleRate,
                    shouldContinue,
                    signal,
                };
            } else {
                const immutableChannels = Array.from(
                    { length: buffer.numberOfChannels },
                    (_, channel) => new Float32Array(buffer.getChannelData(channel))
                );
                entry.readChannels = () => immutableChannels;
            }
            entries.push(entry);
        }

        if (shouldContinue?.() === false) {
            return null;
        }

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
            const buffer = context.createBuffer(entry.numberOfChannels, channels[0]!.length, entry.sampleRate);
            for (let channel = 0; channel < entry.numberOfChannels; channel++) {
                buffer.getChannelData(channel).set(channels[channel]!);
            }
            staged.push({ id: entry.id, buffer });
        }
        const importedOwners = new Map(entries.map(({ id, freezeProjectId }) => [id, freezeProjectId]));

        const publishedSourceById = new Map<string, CachedAudioDurabilitySource>();
        let persistenceAttempt: Promise<boolean> | undefined;
        let persisted = false;
        let published = false;
        const isImportAuthorityCurrent = (): boolean =>
            published &&
            candidateId === activeImportCandidateId &&
            candidateId === committedImportCandidateId &&
            [...publishedSourceById].every(([id, source]) => durabilitySourceById.get(id) === source);
        return {
            persist: () => {
                if (persisted) {
                    return Promise.resolve(true);
                }
                if (persistenceAttempt) {
                    return persistenceAttempt;
                }
                if (!isImportAuthorityCurrent()) {
                    return Promise.resolve(false);
                }
                const sources = [...publishedSourceById.entries()];
                if (sources.every(([, source]) => source.status === 'durable')) {
                    persisted = true;
                    return Promise.resolve(true);
                }
                const activeAttempts = sources.flatMap(([, source]) =>
                    source.status === 'pending' && source.attempt ? [source.attempt] : []
                );
                if (activeAttempts.length > 0) {
                    persistenceAttempt = Promise.all(activeAttempts).then((results) => {
                        const succeeded =
                            results.every(Boolean) && sources.every(([, source]) => source.status === 'durable');
                        if (succeeded) {
                            persisted = true;
                        }
                        persistenceAttempt = undefined;
                        return succeeded;
                    });
                    return persistenceAttempt;
                }
                const sourcesToPersist = sources.filter(([, source]) => source.status !== 'durable');
                const batchPersistence = persistImportedAudioSources(
                    sourcesToPersist.map(([id, source]) => ({ id, source })),
                    isImportAuthorityCurrent,
                    undefined,
                    candidateId
                );
                const sourceAttempts = sourcesToPersist.map(([id, source]) =>
                    trackCachedAudioDurabilityAttempt(
                        id,
                        source,
                        batchPersistence.then((committed): CachedAudioPersistenceSettlement =>
                            committed && source.identity.status === 'candidate'
                                ? { status: 'committed', persistenceRevision: source.identity.revision }
                                : { status: 'failed' }
                        )
                    )
                );
                persistenceAttempt = Promise.all(sourceAttempts).then((results) => {
                    const succeeded =
                        results.length === sourcesToPersist.length &&
                        results.every(Boolean) &&
                        sources.every(([, source]) => source.status === 'durable');
                    if (succeeded) {
                        persisted = true;
                    }
                    persistenceAttempt = undefined;
                    return succeeded;
                });
                return persistenceAttempt;
            },
            publish: () => {
                if (published || candidateId !== activeImportCandidateId || shouldContinue?.() === false) {
                    return 0;
                }
                published = true;
                committedImportCandidateId = candidateId;
                abortImportPersistenceExcept(candidateId);
                for (const entry of entries) {
                    const source = recordLazyCachedAudioDurabilitySource(
                        entry,
                        () => candidateId === committedImportCandidateId
                    );
                    publishedSourceById.set(entry.id, source);
                }
                entries.length = 0;
                if (cacheIds) {
                    replacePinnedBufferIds(cacheIds);
                }
                for (const { id, buffer } of staged) {
                    clearWaveformCachesForId(id);
                    audioCacheSet(id, buffer, importedOwners.get(id), true);
                }
                const publishedCount = staged.length;
                staged.length = 0;
                return publishedCount;
            },
        };
    },

    async garbageCollectFreezeFiles({ activeIds, projectId }: GarbageCollectFreezeFilesInput): Promise<void> {
        try {
            await withProjectAudioStorageLock(async () => {
                const durableOwnedIds = await readDurableOwnedIdsOrAbort();
                if (durableOwnedIds === null) {
                    return;
                }
                const db = await openDb();
                requireCurrentAudioOwnership(durableOwnedIds);
                const tx = db.transaction([STORE_NAME, META_STORE_NAME, CHECKPOINT_RETENTION_STORE_NAME], 'readwrite');
                const store = tx.objectStore(STORE_NAME);
                const metaStore = tx.objectStore(META_STORE_NAME);
                const [metadataRows, metadataKeys, checkpointRetainedIds] = await Promise.all([
                    awaitRequest(metaStore.getAll() as IDBRequest<BufferMeta[]>),
                    awaitRequest(metaStore.getAllKeys()),
                    readCheckpointRetainedBufferIds(tx),
                ]);
                requireCurrentAudioOwnership(durableOwnedIds, tx);
                const collectedKeys = new Set<string>();
                const collectedSources = new Map<string, CachedAudioDurabilitySource | undefined>();
                const protectedKeys = new Set<string>();
                for (let index = 0; index < metadataKeys.length; index++) {
                    const key = metadataKeys[index];
                    const metadata = metadataRows[index];
                    if (
                        typeof key === 'string' &&
                        (checkpointRetainedIds.has(key) ||
                            preparedAudioBufferLifecycle.hasProjectCollectionReservation(key) ||
                            (metadata && isProtectedFromCollection(metadata)))
                    ) {
                        protectedKeys.add(key);
                        continue;
                    }
                    let freezeProjectId = metadata?.freezeProjectId;
                    if (typeof key === 'string' && residentFreezeProjectIdById.has(key)) {
                        freezeProjectId = residentFreezeProjectIdById.get(key);
                    }
                    if (
                        typeof key !== 'string' ||
                        !key.startsWith('freeze-') ||
                        persistenceGenerationById.has(key) ||
                        durableOwnedIds.ids.has(key) ||
                        activeIds.has(key) ||
                        freezeProjectId !== projectId
                    ) {
                        continue;
                    }
                    collectedKeys.add(key);
                }
                for (const [key, freezeProjectId] of residentFreezeProjectIdById) {
                    if (
                        key.startsWith('freeze-') &&
                        !persistenceGenerationById.has(key) &&
                        !activeIds.has(key) &&
                        !durableOwnedIds.ids.has(key) &&
                        !protectedKeys.has(key) &&
                        !checkpointRetainedIds.has(key) &&
                        !preparedAudioBufferLifecycle.hasProjectCollectionReservation(key) &&
                        freezeProjectId === projectId
                    ) {
                        collectedKeys.add(key);
                    }
                }
                for (const key of collectedKeys) {
                    collectedSources.set(key, durabilitySourceById.get(key));
                    store.delete(key);
                    metaStore.delete(key);
                }
                await awaitTransaction(tx);
                if (!isAudioOwnershipCurrent(durableOwnedIds)) {
                    return;
                }
                for (const key of collectedKeys) {
                    if (durabilitySourceById.get(key) === collectedSources.get(key)) {
                        evictCachedBuffer(key);
                    }
                }
            });
        } catch (error) {
            logger.warn('[audioBufferCache] Freeze-file collection failed', { error });
        }
    },

    async garbageCollectByAge(maxAgeDays: number): Promise<number> {
        const threshold = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
        let deletedCount = 0;
        try {
            await withProjectAudioStorageLock(async () => {
                const durableOwnedIds = await readDurableOwnedIdsOrAbort();
                if (durableOwnedIds === null) {
                    return;
                }
                const recoveryCollection = await preparedAudioBufferLifecycle.collectRecoveries({
                    staleBeforeMs: threshold,
                });
                deletedCount += recoveryCollection.count;
                requireCurrentAudioOwnership(durableOwnedIds);
                const db = await openDb();
                requireCurrentAudioOwnership(durableOwnedIds);
                const tx = db.transaction([STORE_NAME, META_STORE_NAME, CHECKPOINT_RETENTION_STORE_NAME], 'readwrite');
                const store = tx.objectStore(STORE_NAME);
                const metaStore = tx.objectStore(META_STORE_NAME);
                // Reads the metadata store, not the records: the two numbers this
                // loop wants are 16 bytes each, and `getAll()` on the records
                // materialised every buffer in a store capped at 2 GiB to find
                // them.
                //
                // The invariant is **never collect on a stamp we do not have** —
                // not "never collect without a metadata row". The v1 code read
                // `item.lastAccessed ?? 0`, which *invented* a stamp: an absent one
                // read as the epoch and the record was deleted on the spot. That
                // fallback is gone rather than moved. What replaces it is reading
                // the real value, from the row where there is one and from the
                // record where there is not.
                const [metas, keys, recordKeys, checkpointRetainedIds] = await Promise.all([
                    awaitRequest(metaStore.getAll() as IDBRequest<BufferMeta[]>),
                    awaitRequest(metaStore.getAllKeys()),
                    awaitRequest(store.getAllKeys()),
                    readCheckpointRetainedBufferIds(tx),
                ]);
                requireCurrentAudioOwnership(durableOwnedIds, tx);

                // The named storage lock excludes current staging in this and other tabs.
                // Remaining private keys are from interrupted attempts and carry no authority.
                for (const key of recordKeys) {
                    if (isFolderPcmStageKey(key)) {
                        store.delete(key);
                    }
                }
                const migratedIds = new Set<IDBValidKey>(keys);
                const collectedSources = new Map<string, CachedAudioDurabilitySource | undefined>();
                let pendingDeletedCount = 0;
                for (let index = 0; index < metas.length; index++) {
                    const meta = metas[index]!;
                    const key = keys[index]! as string;
                    if (
                        durableOwnedIds.ids.has(key) ||
                        checkpointRetainedIds.has(key) ||
                        persistenceGenerationById.has(key) ||
                        preparedAudioBufferLifecycle.hasProjectCollectionReservation(key) ||
                        isProtectedFromCollection(meta)
                    ) {
                        continue;
                    }
                    if (typeof meta.lastAccessed !== 'number') {
                        continue;
                    }
                    if (meta.lastAccessed < threshold) {
                        collectedSources.set(key, durabilitySourceById.get(key));
                        store.delete(key);
                        metaStore.delete(key);
                        pendingDeletedCount++;
                    }
                }

                // Records that predate the metadata store. This is the only place
                // that reliably sees them: `set` and the import write a row with
                // every new record, and `updateAccessTimeInIdb` seeds one for any id
                // a read touches — but a record whose clip was deleted without an
                // explicit `remove` is referenced by no project, so nothing ever
                // reads it.
                //
                // `restoreFromIdb` cannot be relied on either. It walks every key
                // only when `ids` is undefined, and the two use-case callers always
                // pass a list; the one caller that can omit it is `ExportDialog`,
                // and only when the project has no clips referencing a buffer at
                // all. So the ids it sees are, in every case that matters, ones
                // some project still holds — the exact complement of this set.
                //
                // Left unmigrated such a record would be immortal — never
                // age-collectable, and invisible to `garbageCollectBySize`'s total,
                // so the 2 GiB budget would be computed over a store arbitrarily
                // larger than it. v1 reaped these after `maxAgeDays` and so must
                // this. Reading the record is the only way to recover its stamp and
                // size, so the pass reads within a byte budget and converges over
                // successive cleanups rather than doing it all at once. Same
                // transaction as the reads above, so no window exists in which a
                // row can outlive the record it describes.
                let migrationBytes = 0;
                for (const key of recordKeys) {
                    if (migrationBytes >= LEGACY_MIGRATION_BYTE_BUDGET) {
                        break;
                    }
                    if (
                        typeof key !== 'string' ||
                        migratedIds.has(key) ||
                        checkpointRetainedIds.has(key) ||
                        persistenceGenerationById.has(key) ||
                        durableOwnedIds.ids.has(key)
                    ) {
                        continue;
                    }
                    const value = await awaitRequest(store.get(key) as IDBRequest<unknown>);
                    requireCurrentAudioOwnership(durableOwnedIds, tx);
                    const metadata = readLegacyCollectionMetadata(value);
                    if (!metadata) {
                        continue;
                    }
                    const { lastAccessed, sizeInBytes } = metadata;
                    migrationBytes += sizeInBytes;
                    if (lastAccessed === undefined) {
                        // Neither the row nor the record carries a stamp. Records
                        // written before `lastAccessed` existed are real — the
                        // original `SerializedBuffer` was `{sampleRate,
                        // numberOfChannels, channelData}` and nothing else.
                        //
                        // The clock starts now. That cannot advance a collection:
                        // `Date.now()` is the furthest-future stamp available, so
                        // the record becomes collectable `maxAgeDays` from this
                        // pass and never sooner. The invariant is that a record is
                        // never deleted on a stamp that was invented, and nothing
                        // here deletes.
                        //
                        // Leaving the row unwritten is what would be unsafe, and
                        // not for the obvious reason: the record would charge the
                        // byte budget on this pass, never retire from the sweep,
                        // and charge it again on every pass after — starving every
                        // record behind it out of the migration for as long as it
                        // exists. Those records would then stay out of
                        // `garbageCollectBySize`'s total, which is the 2 GiB
                        // residual this sweep was written to close.
                        metaStore.put({ lastAccessed: Date.now(), sizeInBytes } satisfies BufferMeta, key);
                        continue;
                    }
                    if (
                        !persistenceGenerationById.has(key) &&
                        !preparedAudioBufferLifecycle.hasProjectCollectionReservation(key) &&
                        lastAccessed < threshold
                    ) {
                        collectedSources.set(key, durabilitySourceById.get(key));
                        store.delete(key);
                        pendingDeletedCount++;
                        continue;
                    }
                    metaStore.put({ lastAccessed, sizeInBytes } satisfies BufferMeta, key);
                }

                // The count is reported only for deletes that committed.
                await awaitTransaction(tx);
                deletedCount += pendingDeletedCount;
                if (!isAudioOwnershipCurrent(durableOwnedIds)) {
                    return;
                }
                for (const [key, source] of collectedSources) {
                    if (durabilitySourceById.get(key) === source) {
                        evictCachedBuffer(key);
                    }
                }
            });
        } catch (error) {
            logger.warn('[audioBufferCache] Age-based collection failed', { error });
            return deletedCount;
        }
        return deletedCount;
    },
};

export function garbageCollectAudioBufferCacheBySize(
    maxSizeBytes: number,
    scope: ProjectAudioStorageLockScope,
    checkpointRetainedIds: ReadonlySet<string>
): Promise<number> {
    return runInProjectAudioStorageLock(scope, async () => {
        let deletedCount = 0;
        try {
            const durableOwnedIds = await readDurableOwnedIdsOrAbort();
            if (durableOwnedIds === null) {
                return deletedCount;
            }
            const recoveryCollection = await preparedAudioBufferLifecycle.collectRecoveries({ maxSizeBytes });
            deletedCount += recoveryCollection.count;
            requireCurrentAudioOwnership(durableOwnedIds);
            const ordinarySizeBudget = Math.max(0, maxSizeBytes - recoveryCollection.remainingBytes);
            const db = await openDb();
            requireCurrentAudioOwnership(durableOwnedIds);
            const tx = db.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            const metaStore = tx.objectStore(META_STORE_NAME);
            // Metadata rows, for the same reason as `garbageCollectByAge`, and
            // with the same consequence: a record with no row is neither a
            // deletion candidate nor part of `currentTotal`.
            //
            // This collector does not sweep for un-migrated records itself.
            // `cleanupUnusedFreezeFiles` runs `garbageCollectByAge` immediately
            // before it, and that pass seeds or reaps them, so by the time this
            // runs the rows exist for everything the budget reached. Doing the
            // sweep in both would double the migration read for no gain.
            //
            // Until then those records are out of the total, so this collector
            // evicts *less* than it should. That is the direction to be wrong
            // in — the alternative is counting a record whose size is unknown as
            // zero, which under-reports the total just as badly *and* makes it
            // a candidate that frees nothing when deleted, so the loop would
            // walk the whole store deleting audio without the total ever
            // falling.
            const [metas, keys] = await Promise.all([
                awaitRequest(metaStore.getAll() as IDBRequest<BufferMeta[]>),
                awaitRequest(metaStore.getAllKeys()),
            ]);
            requireCurrentAudioOwnership(durableOwnedIds, tx);

            // Sort by access time ascending (oldest first)
            const entries = metas
                .map((meta, index) => ({
                    id: keys[index]! as string,
                    lastAccessed: meta.lastAccessed,
                    protected:
                        durableOwnedIds.ids.has(keys[index]! as string) ||
                        checkpointRetainedIds.has(keys[index]! as string) ||
                        isProtectedFromCollection(meta),
                    size: meta.sizeInBytes,
                }))
                .filter((entry) => typeof entry.lastAccessed === 'number' && typeof entry.size === 'number')
                .sort((alpha, b) => alpha.lastAccessed - b.lastAccessed);

            let currentTotal = entries.reduce((acc, event) => acc + event.size, 0);
            const collectedSources = new Map<string, CachedAudioDurabilitySource | undefined>();
            let pendingDeletedCount = 0;

            for (const entry of entries) {
                if (currentTotal <= ordinarySizeBudget) {
                    break;
                }
                if (
                    persistenceGenerationById.has(entry.id) ||
                    preparedAudioBufferLifecycle.hasProjectCollectionReservation(entry.id) ||
                    entry.protected
                ) {
                    continue;
                }
                collectedSources.set(entry.id, durabilitySourceById.get(entry.id));
                store.delete(entry.id);
                metaStore.delete(entry.id);
                currentTotal -= entry.size;
                pendingDeletedCount++;
            }
            // The count is reported only for deletes that committed.
            await awaitTransaction(tx);
            deletedCount += pendingDeletedCount;
            if (!isAudioOwnershipCurrent(durableOwnedIds)) {
                return deletedCount;
            }
            for (const [key, source] of collectedSources) {
                if (durabilitySourceById.get(key) === source) {
                    evictCachedBuffer(key);
                }
            }
        } catch (error) {
            logger.warn('[audioBufferCache] Size-based collection failed', { error });
            return deletedCount;
        }
        return deletedCount;
    });
}
