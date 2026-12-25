import { logger } from '#/infra/logger/appLogger';
import { canonicalJson } from '#/utils/canonicalDigest';

import {
    branchStore,
    createDefaultBranchStoreState,
    type BranchRecord,
    type BranchStoreState,
} from '../stores/branchStore';

import { getResetSettlement } from './branchReset/getResetSettlement';
import { isSameResetRecord } from './branchReset/isSameResetRecord';
import { isSameResetSide } from './branchReset/isSameResetSide';
import {
    branchStateEnvelopeStorage,
    type BranchResetRecord,
    type BranchSessionRecord,
    type BranchStateEnvelope,
} from './branchStateEnvelopeStorage';
import { loadPersistenceSnapshotFromIdb } from './crdtPersistence/loadPersistenceSnapshotFromIdb';
import {
    EMPTY_PERSISTENCE_AUTHORITY,
    type CrdtPersistenceAuthority,
} from './crdtPersistence/persistenceAuthorityModel';
import {
    BRANCH_RESET_LOCK_PREFIX,
    BRANCH_SESSION_LOCK_PREFIX,
    BRANCH_STATE_TRANSACTION_LOCK_NAME,
    withBranchStateLock,
} from './withBranchStateLock';

/**
 * Why a durable branch write did not happen.
 *
 * - `conflict` — another writer committed since the caller read the revision.
 * - `session-active` — another collaboration session owns the list until it
 *   ends or a boot recovers an abandoned session.
 * - `reset-active` — a project reset already owns the envelope.
 * - `reset-pending` — a project reset owns the envelope, and only the reset's
 *   own begin/finalize pair may write while it does.
 * - `superseded` — the session this call belongs to no longer owns the list.
 * - `write-failed` — storage refused the write (full origin quota).
 * - `storage-unavailable` — storage refused the read.
 * - `lock-unavailable` — no Web Locks API, so no write can be sequenced.
 */
export type BranchStateRefusal =
    | 'conflict'
    | 'session-active'
    | 'reset-active'
    | 'reset-pending'
    | 'superseded'
    | 'write-failed'
    | 'storage-unavailable'
    | 'lock-unavailable';

/** Refusals every transaction can produce whatever it decided. */
type BranchStateTransactionRefusal = 'write-failed' | 'storage-unavailable' | 'lock-unavailable';

export type BranchStateCommitResult<TRefusal extends BranchStateRefusal = BranchStateRefusal> =
    { status: 'committed'; revision: number } | { status: 'refused'; reason: TRefusal | BranchStateTransactionRefusal };

/**
 * How a boot classified what it found.
 *
 * The four `reset-*` outcomes answer the one question a reset marker poses:
 * `reset-live` another instance is still performing it; `reset-rolled-back` the
 * replacement never reached storage and the previous list is back;
 * `reset-finalized` it did and the new list is published; `reset-unavailable`
 * the durable authority answers neither, so the marker stays for a later boot.
 */
export type BranchStateBootOutcome =
    | 'settled'
    | 'restored'
    | 'foreign-session-live'
    | 'reset-live'
    | 'reset-rolled-back'
    | 'reset-finalized'
    | 'reset-unavailable'
    | 'lock-unavailable'
    | 'storage-unavailable';

export type BranchSessionHandle = { owner: string };

export type BranchSessionBeginResult =
    { status: 'begun'; handle: BranchSessionHandle } | { status: 'refused'; reason: BranchStateRefusal };

export type BranchSessionEndOutcome =
    'restored' | 'superseded' | 'write-failed' | 'storage-unavailable' | 'lock-unavailable';

export type BranchResetHandle = { owner: string };

export type BranchResetRefusal =
    'session-active' | 'reset-active' | 'write-failed' | 'storage-unavailable' | 'lock-unavailable';

export type BranchResetBeginResult =
    { status: 'begun'; handle: BranchResetHandle } | { status: 'refused'; reason: BranchResetRefusal };

export type BranchResetFinalizeOutcome =
    'finalized' | 'authority-mismatch' | 'superseded' | 'write-failed' | 'storage-unavailable' | 'lock-unavailable';

export type BranchResetAbortOutcome =
    'aborted' | 'superseded' | 'write-failed' | 'storage-unavailable' | 'lock-unavailable';

type BranchStateDecision<TRefusal extends BranchStateRefusal> =
    { kind: 'write'; next: BranchStateEnvelope } | { kind: 'refuse'; reason: TRefusal } | { kind: 'noop' };

type LifetimeHold = { status: 'held'; release: () => void } | { status: 'lock-unavailable' };

/**
 * How a hydration reaches `branchStore`.
 *
 * Every durable write takes a Web Lock, so a caller that started inside an
 * app action's storage transaction has lost that ambient scope by the time the
 * projection lands. An unattributed store write — together with the document
 * writes its subscribers make — reads as an outside writer to the very action
 * that asked for the branch write, and that revokes the action's own execution
 * authority. A caller holding a transaction captures it before its first await
 * and passes it in; everyone else projects directly.
 */
export type BranchStateProjectionScope = (project: () => void) => void;

const projectDirectly: BranchStateProjectionScope = (project) => project();

/** The revision of the last envelope hydrated into `branchStore`. */
let liveRevision = 0;
let bootSettled: Promise<BranchStateBootOutcome> | null = null;
let ownSession: { owner: string; release: () => void } | null = null;
/**
 * The reset this instance began and has not finalized, with the hold on its
 * lifetime lock. The lock is what tells a booting instance that the reset is
 * still being performed rather than abandoned, so it is released only once the
 * marker has left the envelope.
 */
let ownReset: {
    owner: string;
    target: CrdtPersistenceAuthority;
    intended: BranchStoreState;
    /**
     * Set when the reset was withdrawn but the withdrawal could not be written.
     * The switch never ran, so the outgoing project is still live and the
     * marker's `intended` list describes nothing that exists.
     */
    withdrawn: boolean;
    release: () => void;
} | null = null;

function sessionLockName(owner: string): string {
    return `${BRANCH_SESSION_LOCK_PREFIX}${owner}`;
}

function resetLockName(owner: string): string {
    return `${BRANCH_RESET_LOCK_PREFIX}${owner}`;
}

/**
 * Project a durable envelope into memory.
 *
 * While this instance's own reset is pending, `current` is still the outgoing
 * project's list and the intended one is what the reset already published, so
 * the marker's `intended` is projected instead: hydrating `current` would put
 * the replaced project's branches over the replacement's root, and every later
 * branch action would write them there. A reset that was withdrawn but whose
 * withdrawal is unwritten never switched, so `current` is the live list.
 */
function hydrate(envelope: BranchStateEnvelope, project: BranchStateProjectionScope = projectDirectly): void {
    liveRevision = envelope.revision;
    const own = ownReset;
    const switched = own !== null && !own.withdrawn && envelope.reset?.owner === own.owner;
    const current = switched ? own.intended : envelope.current;
    project(() => branchStore.set(current));
}

/**
 * The envelope a first transaction starts from when nothing durable exists yet.
 *
 * Revision 0 and never written on its own: seeding on read would turn a boot
 * into a write and race every other instance doing the same. The first real
 * commit writes revision 1.
 */
function seedEnvelope(): BranchStateEnvelope {
    return {
        version: 1,
        revision: 0,
        current: branchStateEnvelopeStorage.readLegacySeed() ?? createDefaultBranchStoreState(),
        session: null,
        reset: null,
    };
}

function advance(
    envelope: BranchStateEnvelope,
    next: {
        current: BranchStoreState;
        session: BranchStateEnvelope['session'];
        reset?: BranchStateEnvelope['reset'];
    }
): BranchStateEnvelope {
    return {
        version: 1,
        revision: envelope.revision + 1,
        current: next.current,
        session: next.session,
        reset: next.reset ?? null,
    };
}

function runTransaction<TRefusal extends BranchStateRefusal>(
    decide: (envelope: BranchStateEnvelope) => BranchStateDecision<TRefusal>,
    project: BranchStateProjectionScope
): BranchStateCommitResult<TRefusal> {
    let envelope: BranchStateEnvelope;
    try {
        envelope = branchStateEnvelopeStorage.read() ?? seedEnvelope();
    } catch {
        return { status: 'refused', reason: 'storage-unavailable' };
    }

    const decision = decide(envelope);
    if (decision.kind === 'refuse') {
        // The caller decided against a stale view, so leave it holding the
        // fresh one — a refusal it cannot see the cause of is a refusal it will
        // retry against the same stale revision forever.
        hydrate(envelope, project);
        return { status: 'refused', reason: decision.reason };
    }
    if (decision.kind === 'noop') {
        hydrate(envelope, project);
        return { status: 'committed', revision: envelope.revision };
    }
    if (decision.next.revision !== envelope.revision + 1) {
        throw new Error('Branch state transaction produced a non-successive revision');
    }

    try {
        branchStateEnvelopeStorage.write(decision.next);
    } catch {
        // Nothing hydrated: the memory projection must not advance past what is
        // durable, or the next writer's revision would describe a write that
        // never landed.
        return { status: 'refused', reason: 'write-failed' };
    }
    hydrate(decision.next, project);
    return { status: 'committed', revision: decision.next.revision };
}

async function transact<TRefusal extends BranchStateRefusal>(
    decide: (envelope: BranchStateEnvelope) => BranchStateDecision<TRefusal>,
    project: BranchStateProjectionScope = projectDirectly
): Promise<BranchStateCommitResult<TRefusal>> {
    const outcome = await withBranchStateLock({
        name: BRANCH_STATE_TRANSACTION_LOCK_NAME,
        run: () => Promise.resolve(runTransaction(decide, project)),
    });
    return outcome.status === 'lock-unavailable' ? { status: 'refused', reason: 'lock-unavailable' } : outcome.value;
}

/** A live collaboration session other than this instance's own holds the list. */
function isForeignSession(session: BranchStateEnvelope['session']): boolean {
    return session !== null && session.owner !== ownSession?.owner;
}

function decideCommit(
    envelope: BranchStateEnvelope,
    expectedRevision: number,
    next: BranchStoreState
): BranchStateDecision<'conflict' | 'session-active' | 'reset-pending'> {
    if (envelope.reset !== null) {
        // A reset in progress owns the envelope: the list it publishes is
        // decided by whether its replacement bundle commits, and an ordinary
        // write landing in between would be rolled back or finalized away
        // without its author ever learning that it was.
        return { kind: 'refuse', reason: 'reset-pending' };
    }
    if (envelope.revision !== expectedRevision) {
        return { kind: 'refuse', reason: 'conflict' };
    }

    // Another instance's collaboration session owns the envelope. A live
    // session keeps ownership until it ends; an abandoned session's backup is
    // restored at boot once its lifetime lock is free, never overwritten by a
    // local commit.
    if (isForeignSession(envelope.session)) {
        return { kind: 'refuse', reason: 'session-active' };
    }
    return { kind: 'write', next: advance(envelope, { current: next, session: envelope.session }) };
}

/**
 * Whether this instance can sequence a durable write at all.
 *
 * A boot with nothing to recover still has to answer this: without a lock
 * manager every later commit refuses, and the user needs to hear that at boot
 * rather than from the first branch operation that fails. Asked with
 * `ifAvailable` so it never waits on a live transaction — a refused grant still
 * proves a manager exists.
 */
async function settledOrUnsequenced(): Promise<'settled' | 'lock-unavailable'> {
    const sequencing = await withBranchStateLock({
        name: BRANCH_STATE_TRANSACTION_LOCK_NAME,
        ifAvailable: true,
        run: () => Promise.resolve(undefined),
    });
    return sequencing.status === 'lock-unavailable' ? 'lock-unavailable' : 'settled';
}

async function recoverAbandonedSession(
    observed: BranchStateEnvelope,
    session: BranchSessionRecord
): Promise<BranchStateBootOutcome> {
    const outcome = await withBranchStateLock({
        name: sessionLockName(session.owner),
        ifAvailable: true,
        run: async (granted): Promise<BranchStateBootOutcome> => {
            if (!granted) {
                hydrate(observed);
                return 'foreign-session-live';
            }
            let restored = false;
            const result = await transact<never>((fresh) => {
                if (fresh.session?.owner !== session.owner || fresh.session.baseRevision !== session.baseRevision) {
                    // Another instance already restored or superseded this
                    // session. Its envelope is the truth; a second restore
                    // would replay the same backup over that decision.
                    return { kind: 'noop' };
                }
                restored = true;
                return { kind: 'write', next: advance(fresh, { current: fresh.session.backup, session: null }) };
            });
            if (result.status === 'refused') {
                // A refused write leaves the session record durable, so the
                // next boot retries it; both refusals are storage saying no.
                return result.reason === 'lock-unavailable' ? 'lock-unavailable' : 'storage-unavailable';
            }
            return restored ? 'restored' : 'settled';
        },
    });

    if (outcome.status === 'lock-unavailable') {
        hydrate(observed);
        return 'lock-unavailable';
    }
    return outcome.value;
}

function describeAuthority({ epoch, revision, rootLineage }: CrdtPersistenceAuthority): string {
    return `epoch ${epoch === '' ? '(none)' : epoch} revision ${revision} lineage ${rootLineage}`;
}

/** `null` when the marker changed underneath, so the caller classifies again. */
async function resolveAbandonedReset(
    observed: BranchStateEnvelope,
    reset: BranchResetRecord
): Promise<BranchStateBootOutcome | null> {
    let durable: CrdtPersistenceAuthority;
    try {
        const snapshot = await loadPersistenceSnapshotFromIdb();
        durable = snapshot?.authority ?? EMPTY_PERSISTENCE_AUTHORITY;
    } catch (error) {
        hydrate(observed);
        logger.error(
            new Error('Project reset recovery could not read the durable persistence authority', { cause: error })
        );
        return 'reset-unavailable';
    }

    const settlement = getResetSettlement(reset, durable);
    if (settlement === null) {
        hydrate(observed);
        logger.error(
            new Error(
                `Project reset recovery found a durable persistence authority matching neither side of the reset: ` +
                    `durable is ${describeAuthority(durable)}, the reset left ${describeAuthority(reset.old)} and ` +
                    `was writing ${describeAuthority(reset.target)}. The reset marker is left for a later boot.`
            )
        );
        return 'reset-unavailable';
    }

    let settled = false;
    const result = await transact<never>((fresh) => {
        if (!isSameResetRecord(fresh.reset, reset)) {
            // Another instance settled this reset while the authority was being
            // read. Its envelope is the truth; writing here would replay a
            // decision that instance has already made.
            return { kind: 'noop' };
        }
        settled = true;
        return { kind: 'write', next: advance(fresh, { current: settlement.current, session: null }) };
    });
    if (result.status === 'refused') {
        // The marker stays durable, so the next boot retries the same
        // classification; both refusals are storage saying no.
        return result.reason === 'lock-unavailable' ? 'lock-unavailable' : 'storage-unavailable';
    }
    return settled ? settlement.outcome : null;
}

/**
 * Classify a reset marker while holding its lifetime lock.
 *
 * The lock is taken with `ifAvailable` and held across the durable read and the
 * swap, so the instance that owns the reset cannot restart and begin a second
 * one in the middle of this decision. Lifetime lock first, transaction lock
 * inside it — the same order every other caller uses.
 */
async function classifyAbandonedReset(
    observed: BranchStateEnvelope,
    reset: BranchResetRecord
): Promise<BranchStateBootOutcome | null> {
    const outcome = await withBranchStateLock({
        name: resetLockName(reset.owner),
        ifAvailable: true,
        run: async (granted): Promise<BranchStateBootOutcome | null> => {
            if (!granted) {
                // The instance performing the reset is still alive, and only it
                // knows whether its replacement bundle is going to commit.
                hydrate(observed);
                return 'reset-live';
            }
            return resolveAbandonedReset(observed, reset);
        },
    });

    if (outcome.status === 'lock-unavailable') {
        hydrate(observed);
        return 'lock-unavailable';
    }
    return outcome.value;
}

type ObservedEnvelope = { status: 'read'; envelope: BranchStateEnvelope | null } | { status: 'storage-unavailable' };

function observeEnvelope(): ObservedEnvelope {
    try {
        return { status: 'read', envelope: branchStateEnvelopeStorage.read() };
    } catch {
        return { status: 'storage-unavailable' };
    }
}

/**
 * A marker that changed between the durable read and the swap belongs to an
 * instance that settled the reset first, so one re-read is enough to see its envelope. A
 * second inconclusive pass is left to a later boot rather than spun on.
 */
const RESET_CLASSIFICATION_ATTEMPTS = 2;

async function settleBoot(): Promise<BranchStateBootOutcome> {
    let observed = observeEnvelope();
    for (let attempt = 0; attempt < RESET_CLASSIFICATION_ATTEMPTS; attempt++) {
        if (observed.status === 'storage-unavailable') {
            return 'storage-unavailable';
        }
        if (observed.envelope === null || observed.envelope.reset === null) {
            break;
        }
        const outcome = await classifyAbandonedReset(observed.envelope, observed.envelope.reset);
        if (outcome !== null) {
            return outcome;
        }
        observed = observeEnvelope();
    }

    if (observed.status === 'storage-unavailable') {
        return 'storage-unavailable';
    }
    if (observed.envelope !== null && observed.envelope.reset !== null) {
        // Every pass saw a fresh marker the owner kept superseding: it stays, project pending.
        return 'reset-unavailable';
    }
    // Nothing durable to recover means the seed; an envelope without a session settles as-is.
    if (observed.envelope === null || observed.envelope.session === null) {
        hydrate(observed.envelope ?? seedEnvelope());
        return settledOrUnsequenced();
    }
    return recoverAbandonedSession(observed.envelope, observed.envelope.session);
}

/** A promise that stays pending until `release` is called. */
function createReleasableHold(): { held: Promise<void>; release: () => void } {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
        release = resolve;
    });
    return { held, release };
}

/** Take `name` and keep it until the returned `release` is called. */
function holdLifetimeLock(name: string): Promise<LifetimeHold> {
    return new Promise<LifetimeHold>((resolve) => {
        const { held, release } = createReleasableHold();
        const request = withBranchStateLock({
            name,
            run: async () => {
                resolve({ status: 'held', release });
                await held;
            },
        });
        void request.then(
            (outcome) => {
                if (outcome.status === 'lock-unavailable') {
                    resolve({ status: 'lock-unavailable' });
                }
            },
            () => resolve({ status: 'lock-unavailable' })
        );
    });
}

function releaseOwnSession(owner: string): void {
    if (ownSession?.owner !== owner) {
        return;
    }
    ownSession.release();
    ownSession = null;
}

async function beginSession(): Promise<BranchSessionBeginResult> {
    await branchStateAuthority.settleBoot();
    const owner = globalThis.crypto.randomUUID();
    // Lifetime lock before the transaction lock, always: the reverse order
    // would let a boot holding the lifetime lock wait on a transaction lock
    // held by a session that is waiting for the lifetime lock.
    const lifetime = await holdLifetimeLock(sessionLockName(owner));
    if (lifetime.status === 'lock-unavailable') {
        return { status: 'refused', reason: 'lock-unavailable' };
    }

    const result = await transact<'session-active' | 'reset-pending'>((envelope) => {
        if (envelope.reset !== null) {
            return { kind: 'refuse', reason: 'reset-pending' };
        }
        if (envelope.session !== null) {
            return { kind: 'refuse', reason: 'session-active' };
        }
        return {
            kind: 'write',
            next: advance(envelope, {
                current: envelope.current,
                session: {
                    owner,
                    backup: envelope.current,
                    baseRevision: envelope.revision + 1,
                    sequence: 0,
                },
            }),
        };
    });
    if (result.status === 'refused') {
        lifetime.release();
        return { status: 'refused', reason: result.reason };
    }

    ownSession = { owner, release: lifetime.release };
    return { status: 'begun', handle: { owner } };
}

async function projectSession(
    handle: BranchSessionHandle,
    state: BranchStoreState
): Promise<BranchStateCommitResult<'superseded' | 'reset-pending'>> {
    await branchStateAuthority.settleBoot();
    return transact<'superseded' | 'reset-pending'>((envelope) => {
        if (envelope.reset !== null) {
            return { kind: 'refuse', reason: 'reset-pending' };
        }
        const session = envelope.session;
        if (session?.owner !== handle.owner) {
            return { kind: 'refuse', reason: 'superseded' };
        }
        if (canonicalJson(state) === canonicalJson(envelope.current)) {
            // Canonical rather than `JSON.stringify`: the document materialises
            // branch records with a different key order than the store, so the
            // list already durable would compare unequal and be written again.
            return { kind: 'noop' };
        }
        return {
            kind: 'write',
            next: advance(envelope, { current: state, session: { ...session, sequence: session.sequence + 1 } }),
        };
    });
}

async function endSession(handle: BranchSessionHandle): Promise<BranchSessionEndOutcome> {
    await branchStateAuthority.settleBoot();
    const result = await transact<'superseded'>((envelope) => {
        const session = envelope.session;
        if (session?.owner !== handle.owner) {
            return { kind: 'refuse', reason: 'superseded' };
        }
        return { kind: 'write', next: advance(envelope, { current: session.backup, session: null }) };
    });

    if (result.status === 'committed') {
        releaseOwnSession(handle.owner);
        return 'restored';
    }
    if (result.reason === 'superseded') {
        releaseOwnSession(handle.owner);
        return 'superseded';
    }
    // The session record is still durable, so the lifetime lock stays held: a
    // retry has to be able to finish the restore, and a booting instance must
    // keep seeing this session as live until it does.
    return result.reason;
}

function releaseOwnReset(owner: string): void {
    if (ownReset?.owner !== owner) {
        return;
    }
    ownReset.release();
    ownReset = null;
}

/**
 * Record a project reset durably before the outgoing root is destroyed.
 *
 * `old` is the persistence authority the replacement compare-and-swaps against
 * and `target` the one it writes, so the marker alone tells a later boot which
 * project the durable bundle belongs to. `intended` is the list to publish once
 * `target` is durable — passed in rather than derived here because the caller's
 * default list carries a creation timestamp, and a second call to the factory
 * would publish a list the caller never saw.
 *
 * A marker this instance owns does not block a second reset: nothing
 * re-classifies it while the session runs, so refusing would wedge every later
 * New Project until a reload. It is settled here against the fresh durable
 * authority the caller read, and the new marker inherits the list that rollback
 * has to restore — the abandoned reset's `previous` when the outgoing project is
 * still durable, its `intended` when the replacement reached storage. A marker
 * another instance owns still refuses: only its own holder can settle it.
 */
async function beginReset({
    old,
    target,
    intended,
}: {
    old: CrdtPersistenceAuthority;
    target: CrdtPersistenceAuthority;
    intended: BranchStoreState;
}): Promise<BranchResetBeginResult> {
    await branchStateAuthority.settleBoot();
    const owner = globalThis.crypto.randomUUID();
    // Lifetime lock before the transaction lock, as every other lifetime holder
    // does: a boot holding this lock waits on the transaction lock inside it.
    const lifetime = await holdLifetimeLock(resetLockName(owner));
    if (lifetime.status === 'lock-unavailable') {
        return { status: 'refused', reason: 'lock-unavailable' };
    }

    const result = await transact<'session-active' | 'reset-active'>((envelope) => {
        if (envelope.session !== null) {
            // A collaboration session owns the list, and the backup it holds
            // describes the project this reset is about to destroy.
            return { kind: 'refuse', reason: 'session-active' };
        }
        const superseded = envelope.reset;
        if (superseded === null) {
            return {
                kind: 'write',
                next: advance(envelope, {
                    current: envelope.current,
                    session: null,
                    reset: { owner, old, target, previous: envelope.current, intended },
                }),
            };
        }
        if (superseded.owner !== ownReset?.owner) {
            return { kind: 'refuse', reason: 'reset-active' };
        }
        const settlement = getResetSettlement(superseded, old);
        if (settlement === null) {
            // The durable authority names neither side of the abandoned reset,
            // so no list it carries describes the durable project and only a
            // boot can say what it left.
            return { kind: 'refuse', reason: 'reset-active' };
        }
        // Both lists are the settlement's: `current` describes the project the
        // durable authority proves is on disk, and that same list is what a
        // rollback of this new reset has to restore. The envelope's own
        // `current` was frozen when the abandoned reset began, so keeping it
        // would republish the project that reset already replaced.
        return {
            kind: 'write',
            next: advance(envelope, {
                current: settlement.current,
                session: null,
                reset: { owner, old, target, previous: settlement.current, intended },
            }),
        };
    });
    if (result.status === 'refused') {
        lifetime.release();
        return { status: 'refused', reason: result.reason };
    }

    // The superseded marker has left the envelope, so its lifetime lock no
    // longer describes anything a booting instance has to wait for. Its handle
    // answers `superseded` from here on, as a foreign supersession does.
    ownReset?.release();
    ownReset = { owner, target, intended, withdrawn: false, release: lifetime.release };
    return { status: 'begun', handle: { owner } };
}

/**
 * Clear the marker this instance owns, durably listing `list(reset)`.
 *
 * A refused write leaves the marker durable, so the lifetime lock stays held: a
 * booting instance must keep seeing this reset as live until it clears.
 */
async function settleOwnReset<TWritten extends 'finalized' | 'aborted'>(
    handle: BranchResetHandle,
    list: (reset: BranchResetRecord) => BranchStoreState,
    written: TWritten
): Promise<TWritten | Exclude<BranchResetAbortOutcome, 'aborted'>> {
    const result = await transact<'superseded'>((envelope) => {
        const reset = envelope.reset;
        if (reset?.owner !== handle.owner) {
            return { kind: 'refuse', reason: 'superseded' };
        }
        return { kind: 'write', next: advance(envelope, { current: list(reset), session: null }) };
    });

    if (result.status === 'committed') {
        releaseOwnReset(handle.owner);
        return written;
    }
    if (result.reason === 'superseded') {
        releaseOwnReset(handle.owner);
        return 'superseded';
    }
    return result.reason;
}

/**
 * Publish the replacement's branch list and clear the marker.
 *
 * `committed` is the authority the replacement actually reached storage with.
 * It counts when it names this reset's target side: the epoch this reset minted
 * for the project it is writing, under the root lineage the intended branch list
 * describes. The revision is free — an incremental save landing between the
 * snapshot and this call advances it without changing which project is durable.
 *
 * The comparison is against the target from memory, before any transaction: the
 * envelope's `current` is still the replaced project's list, so a refusing
 * transaction would hydrate it back over the list the reset already projected —
 * the precise defect a durable marker exists to prevent.
 */
async function finalizeReset(
    handle: BranchResetHandle,
    committed: CrdtPersistenceAuthority | null
): Promise<BranchResetFinalizeOutcome> {
    const own = ownReset;
    if (own?.owner !== handle.owner) {
        return 'superseded';
    }
    if (committed === null || !isSameResetSide(committed, own.target)) {
        // The marker stays durable: a boot reading the authority is the only
        // thing that can say which project this half-finished reset left.
        return 'authority-mismatch';
    }

    return settleOwnReset(handle, (reset) => reset.intended, 'finalized');
}

/**
 * Withdraw a reset that was recorded but whose switch never ran.
 *
 * The outgoing project is still the live one, so the list the reset recorded
 * as `previous` is the list to keep. Only a reset this instance still owns is
 * withdrawn; a superseded handle leaves the envelope to whoever replaced it. A
 * refused write leaves the marker in place: the durable authority still names
 * the outgoing project, so a later reset of this instance settles it and a boot
 * rolls it back. Until then the handle is marked withdrawn, so a hydration
 * keeps projecting the live list instead of the marker's `intended` one, which
 * only a reset whose switch ran may project.
 */
async function abortReset(handle: BranchResetHandle): Promise<BranchResetAbortOutcome> {
    if (ownReset?.owner !== handle.owner) {
        return 'superseded';
    }
    // Marked before the write: a withdrawal that is written or superseded
    // releases the handle, so only a failed one leaves the mark observable.
    ownReset.withdrawn = true;
    return settleOwnReset(handle, (reset) => reset.previous, 'aborted');
}

/**
 * The single writer of durable branch state.
 *
 * One exported object rather than loose functions because they share the
 * revision, the boot promise and the session holds; splitting them across files
 * would put that state behind accessors and let a caller act on half of it.
 */
export const branchStateAuthority = {
    /** The revision a writer must pass back as `expectedRevision`. */
    captureRevision(): number {
        return liveRevision;
    },

    /**
     * Bring `branchStore` to what durable storage says, synchronously and
     * without writing anything.
     *
     * The composition root needs a branch list before any reader runs, and the
     * recovery that can rewrite it needs a lock, which is asynchronous. So the
     * two are separate: this is the read, `settleBoot` is the recovery.
     */
    hydrateFromDurableState(): 'hydrated' | 'seeded' | 'storage-unavailable' {
        try {
            const envelope = branchStateEnvelopeStorage.read();
            if (envelope !== null) {
                hydrate(envelope);
                return 'hydrated';
            }
            hydrate(seedEnvelope());
            return 'seeded';
        } catch {
            return 'storage-unavailable';
        }
    },

    /** Idempotent: the boot recovery runs once per instance. */
    settleBoot(): Promise<BranchStateBootOutcome> {
        bootSettled ??= settleBoot();
        return bootSettled;
    },

    /** Resolves once the boot recovery has settled, however it settled. */
    whenSettled(): Promise<void> {
        return branchStateAuthority.settleBoot().then(
            () => undefined,
            () => undefined
        );
    },

    /**
     * Read the stored durable branch list without hydrating memory, or `null`
     * when no envelope exists yet or storage is unavailable.
     */
    readStoredState(): BranchStoreState | null {
        const observed = observeEnvelope();
        if (observed.status !== 'read' || observed.envelope === null) {
            return null;
        }
        return observed.envelope.current;
    },

    /**
     * Read the durable branch list (falling back to the unstored seed envelope
     * when nothing has been written yet), or `null` when storage is unavailable.
     */
    readDurableState(): BranchStoreState | null {
        const observed = observeEnvelope();
        if (observed.status === 'storage-unavailable') {
            return null;
        }
        return (observed.envelope ?? seedEnvelope()).current;
    },

    /**
     * Register a detached recovery branch in the durable list without changing
     * `activeBranchId` and without overwriting this tab's memory projection.
     */
    async registerDetachedBranch(
        record: BranchRecord
    ): Promise<BranchStateCommitResult<'session-active' | 'reset-pending'>> {
        await branchStateAuthority.settleBoot();
        const outcome = await withBranchStateLock({
            name: BRANCH_STATE_TRANSACTION_LOCK_NAME,
            run: (): Promise<BranchStateCommitResult<'session-active' | 'reset-pending'>> => {
                let envelope: BranchStateEnvelope;
                try {
                    envelope = branchStateEnvelopeStorage.read() ?? seedEnvelope();
                } catch {
                    return Promise.resolve({ status: 'refused', reason: 'storage-unavailable' });
                }
                if (envelope.reset !== null) {
                    return Promise.resolve({ status: 'refused', reason: 'reset-pending' });
                }
                if (isForeignSession(envelope.session)) {
                    return Promise.resolve({ status: 'refused', reason: 'session-active' });
                }
                if (envelope.current.branches.some((branch) => branch.branchId === record.branchId)) {
                    return Promise.resolve({ status: 'committed', revision: envelope.revision });
                }
                const next = advance(envelope, {
                    current: {
                        ...envelope.current,
                        branches: [...envelope.current.branches, record],
                    },
                    session: envelope.session,
                });
                try {
                    branchStateEnvelopeStorage.write(next);
                } catch {
                    return Promise.resolve({ status: 'refused', reason: 'write-failed' });
                }
                return Promise.resolve({ status: 'committed', revision: next.revision });
            },
        });
        return outcome.status === 'lock-unavailable'
            ? { status: 'refused', reason: 'lock-unavailable' }
            : outcome.value;
    },

    /**
     * Whether an ordinary commit is refused because a reset is pending or another
     * instance's session holds the list. An unreadable list counts, since no
     * commit can be made against it either.
     */
    isListOwnedElsewhere(): boolean {
        const observed = observeEnvelope();
        if (observed.status === 'storage-unavailable') {
            return true;
        }
        const envelope = observed.envelope;
        return envelope !== null && (envelope.reset !== null || isForeignSession(envelope.session));
    },

    /**
     * Compare-and-swap the branch list against the revision the caller read.
     *
     * Waits for the boot recovery rather than refusing: an ordinary writer that
     * started before the recovery finished is early, not wrong.
     */
    async commit({
        expectedRevision,
        next,
        projectionScope,
    }: {
        expectedRevision: number;
        next: BranchStoreState;
        projectionScope?: BranchStateProjectionScope;
    }): Promise<BranchStateCommitResult<'conflict' | 'session-active' | 'reset-pending'>> {
        await branchStateAuthority.settleBoot();
        return transact<'conflict' | 'session-active' | 'reset-pending'>(
            (envelope) => decideCommit(envelope, expectedRevision, next),
            projectionScope
        );
    },

    /** Take ownership of the durable list for one collaboration session. */
    beginSession,

    /**
     * Publish a session's projected list.
     *
     * Call order is already storage order: every projection awaits the same
     * settled boot promise and then queues on the one transaction lock, so a
     * later projection cannot overtake an earlier one and durably resurrect the
     * branch list the peer had already replaced. A projection of the list that
     * is already durable commits at the unchanged revision: an echo of the
     * session's own local write must not advance the revision a following local
     * transition has already captured.
     */
    projectSession,

    /** Put the pre-session list back and hand the durable list back to local writers. */
    endSession,

    /** Record a project reset durably before the outgoing root is destroyed. */
    beginReset,

    /** Publish the replacement's branch list once its bundle is durable. */
    finalizeReset,

    /** Withdraw a recorded reset whose switch never ran. */
    abortReset,
};
