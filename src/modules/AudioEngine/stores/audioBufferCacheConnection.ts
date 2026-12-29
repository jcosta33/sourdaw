import {
    AUDIO_BUFFER_DATABASE_NAME as DB_NAME,
    AUDIO_BUFFER_DATABASE_VERSION as DB_VERSION,
    AUDIO_BUFFER_METADATA_STORE as META_STORE_NAME,
    AUDIO_BUFFER_PCM_STORE as STORE_NAME,
} from '../models/AudioBufferStorageSchema';
import {
    CHECKPOINT_AUDIO_VERSION_META_STORE_NAME,
    CHECKPOINT_AUDIO_VERSION_STORE_NAME,
    CHECKPOINT_RETENTION_STORE_NAME,
} from '../models/CheckpointAudioRetention';

export const RECOVERY_STORE_NAME = 'preparedBufferRecovery';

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

export function isAudioBufferCacheConnectionLatched(): boolean {
    return versionChangeLatched;
}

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
