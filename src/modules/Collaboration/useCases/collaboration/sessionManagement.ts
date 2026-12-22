import { getHeads } from '@automerge/automerge';

import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { cacheAudioBuffer, getAudioContext, getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { branchStore, MAIN_BRANCH_ID } from '#/modules/CrdtDocument/stores';
import {
    setupProjectionBridge,
    subscribeToCrdtChanges,
    getCrdtDoc,
    createCrdtDoc,
    removeCrdtDoc,
    mutateCrdtDoc,
    runCrdtPersistenceBarrier,
    hasCrdtDoc,
    DOC_BRANCHES,
    beginBranchSession,
    projectBranchSession,
    endBranchSession,
    waitForCrdtDocumentTransition,
    DOC_PREFIX_ROOT,
} from '#/modules/CrdtDocument/useCases';
import { getSettledProjectId, getSettledProjectIdentity } from '#/modules/Project/stores';
import { transportStore } from '#/modules/Transport/stores';
import { bytesToBase64 } from '#/utils/base64';
import { canonicalJson } from '#/utils/canonicalDigest';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    isAcceptablePeerId,
    type PeerId,
    type PeerMessage,
    PEER_COLORS,
    peerColorForIndex,
    type PresenceDelta,
    sanitizePeerColor,
    sanitizePeerName,
} from '../../models/CollaborationTypes';
import { DOC_ID_ASSET } from '../../models/SyncChannelConstants';
import { PeerConnectionManager } from '../../repositories/peerConnection';
import { collaborationStore } from '../../stores/collaborationStore';
import { AssetTransfer } from '../assetTransfer';
import { AutomergeSync, type AutomergeSyncHooks } from '../automergeSync';
import { type CollaborationPeer } from '../collaborationQueries';

import { clearCollaborationFailure } from './clearCollaborationFailure';
import { joinAttemptAuthority } from './joinAttemptAuthority';

/**
 * Derived from the callables, not imported. The branch-session types belong to
 * CrdtDocument's durable branch authority, and its use-case barrel may not
 * re-export a repository type — so the contract this module depends on is the
 * one it actually calls.
 */
type BranchSessionHandle = Extract<Awaited<ReturnType<typeof beginBranchSession>>, { status: 'begun' }>['handle'];
type BranchSessionEndOutcome = Awaited<ReturnType<typeof endBranchSession>>;

/** Outcomes that leave the session record durable, so a retry can still finish it. */
const RETRYABLE_BRANCH_SESSION_END: readonly BranchSessionEndOutcome[] = [
    'write-failed',
    'storage-unavailable',
    'lock-unavailable',
];

type InstalledSessionOwner = {
    retired: boolean;
    peerManager: PeerConnectionManager | null;
    automergeSync: AutomergeSync | null;
    assetTransfer: AssetTransfer | null;
    cleanupProjectionBridge: (() => void) | null;
    unsubscribeAssetAliases: (() => void) | null;
    resolvingAssetAliasKeys: Set<string>;
    /** Peers disconnected for having a separately created project open. */
    refusedPeerIds: Set<PeerId>;
    /** Set while a joiner is still receiving the host's project. */
    receiver: SessionReceiver | null;
};

/** Takes a joiner's document traffic until the open project is the shared one. */
export type SessionReceiver = {
    receive: (input: { peerId: PeerId; message: PeerMessage }) => void;
    hostConnected: (peerId: PeerId) => void;
    /** The receiver decides when the departed host is removed. */
    hostLost: (removeHost: () => void) => void;
};

let installedSessionOwner: InstalledSessionOwner | null = null;

type RetainedSessionTeardown = {
    owner: InstalledSessionOwner;
    automergeSync: AutomergeSync | null;
    assetTransfer: AssetTransfer | null;
    /**
     * The handle teardown has to finish with. Held here and not in
     * `sessionState`, which the next session resets: an unfinished restore has
     * to stay addressable after the session it belongs to is gone.
     */
    branchSession: BranchSessionHandle | null;
    branchRestore: Promise<BranchSessionEndOutcome> | null;
    branchRestoreOutcome: BranchSessionEndOutcome | null;
    settlement: Promise<void> | null;
};

let retainedSessionTeardown: RetainedSessionTeardown | null = null;
let lifecycleTail: Promise<void> = Promise.resolve();

function runSessionLifecycle<Result>(operation: () => Promise<Result>): Promise<Result> {
    const result = lifecycleTail.then(operation);
    lifecycleTail = result.then(
        () => undefined,
        () => undefined
    );
    return result;
}

function captureInstalledSessionOwner(): InstalledSessionOwner | null {
    return installedSessionOwner;
}

function isInstalledSessionOwner(owner: InstalledSessionOwner | null): owner is InstalledSessionOwner {
    return owner !== null && installedSessionOwner === owner;
}

function canSessionOwnerWrite(owner: InstalledSessionOwner | null): owner is InstalledSessionOwner {
    return isInstalledSessionOwner(owner) && !owner.retired;
}

function retireSessionOwner(owner: InstalledSessionOwner | null): void {
    if (!owner || owner.retired) {
        return;
    }
    owner.retired = true;
    owner.unsubscribeAssetAliases?.();
    owner.unsubscribeAssetAliases = null;
    owner.automergeSync?.stop();
}

/**
 * §14.1 — Coalesce all collaboration-session mutables into one holder so the
 * session lives behind a single named handle and individual bindings can't
 * be reassigned from outside this file. Module-level \`let\`s here previously
 * covered 12 independent pieces of session state with no cross-referencing
 * discipline.
 *
 * Note on HMR: the holder-object pattern doesn't by itself make HMR-safe;
 * what it buys is: (1) encapsulation, (2) a single place to reset on
 * startSession/endSession, (3) no external mutation surface. A true
 * HMR-safe collaboration session needs externally-persistent state tied
 * to the WebRTC connection, which is a separate spec.
 */
const sessionState: {
    peerManager: PeerConnectionManager | null;
    automergeSync: AutomergeSync | null;
    assetTransfer: AssetTransfer | null;
    cleanupProjectionBridge: (() => void) | null;
    playheadBroadcastInterval: ReturnType<typeof setInterval> | null;
    /** Host-assigned peer slot ID for the in-flight invite, if any. */
    pendingInviteId: PeerId | null;
    /**
     * Room capability for the current session, minted by the host and adopted
     * from the invite by a joiner. Kept here rather than in `collaborationStore`
     * because it authorises relay membership and nothing outside this module's
     * signaling path has any business reading it.
     */
    sessionSecret: string | null;
    /**
     * This session's claim on the durable branch list, or `null` when it has
     * none — no session was begun, or another session owns the list.
     */
    branchSession: BranchSessionHandle | null;
    /** Unsubscribe from branchStore changes (local mutations → Automerge doc). */
    unsubscribeBranchStore: (() => void) | null;
    /** Unsubscribe from automergeRepository changes (__branches__ doc → branchStore). */
    unsubscribeAutomergeChanges: (() => void) | null;
    /** Canonical JSON for the latest successfully projected branch list. */
    lastProjectedBranchesJson: string | null;
    /**
     * One canonical entry per in-flight projection. A projection hydrates the
     * store before it is durable, so this is what marks a list as the doc's.
     */
    projectingBranchesJson: string[];
    /**
     * Set once host departure has ended the session for this joiner, so a
     * later reconnect knows it must undo that state rather than guess from
     * the store's error text.
     */
    sessionEndedByHostDeparture: boolean;
    /**
     * Set when this join replaced the open project with the host's, so leaving
     * keeps that one open. Records whether the replaced project was saved.
     */
    openedSharedProject: { ownProjectSaved: boolean } | null;
} = {
    peerManager: null,
    automergeSync: null,
    assetTransfer: null,
    cleanupProjectionBridge: null,
    playheadBroadcastInterval: null,
    pendingInviteId: null,
    sessionSecret: null,
    branchSession: null,
    unsubscribeBranchStore: null,
    unsubscribeAutomergeChanges: null,
    lastProjectedBranchesJson: null,
    projectingBranchesJson: [],
    sessionEndedByHostDeparture: false,
    openedSharedProject: null,
};

/** Shown to a joiner once the host has really gone — see the cleanup timer. */
const HOST_DEPARTED_MESSAGE =
    'The session host disconnected — this session has ended. Your local copy of the project is intact; leave the session to continue working on it.';

/**
 * App-lifetime presence observers — deliberately OUTSIDE `sessionState`.
 *
 * Subscribers (the presence overlay hook mounts with the timeline surface,
 * independently of any session, and subscribes exactly once) own their
 * subscription lifetime through the disposer returned by `onPresence`.
 * Session teardown owns session state only: clearing this set in
 * `cleanupSubsystems` silenced presence for every session after the first,
 * because the long-lived subscriber never re-registers.
 */
const presenceListeners = new Set<(data: PresenceDelta) => void>();

/** Cleanup timers for peers that disconnected without sending peer-leave. */
const peerCleanupTimers = new Map<PeerId, ReturnType<typeof setTimeout>>();

const PEER_CLEANUP_DELAY_MS = 15_000;

const PLAYHEAD_BROADCAST_HZ = 4;

/**
 * Bound and validate the sender-controlled display fields on incoming presence
 * so a hostile peer can't supply an unbounded name string or an arbitrary color
 * value (both rendered in the presence overlay; the color is interpolated into
 * a CSS gradient). Behaviour-preserving for well-formed presence. The same
 * shared bounds apply at every identity ingress — see CollaborationTypes.
 */
function sanitizePresence(data: PresenceDelta): PresenceDelta {
    const name = sanitizePeerName(data.name);
    const color = sanitizePeerColor(data.color);
    if (name === data.name && color === data.color) {
        return data;
    }
    return { ...data, name, color };
}

// -- Branch sync helpers --

/**
 * Start session-scoped branch metadata sync.
 *
 * For the host: seeds the `__branches__` Automerge doc with current branch list.
 * For joiners: the doc is created on first receipt of a sync message from the host.
 *
 * During the session:
 *  - Local branch mutations (fork/delete/etc.) are mirrored into the Automerge doc
 *    so peers receive them via the normal sync protocol.
 *  - Incoming `__branches__` doc changes from peers are projected back into branchStore
 *    while a durable pre-session snapshot protects local branch metadata.
 *
 * Only `branches` is synced; `activeBranchId` is per-peer and never shared.
 */
async function startBranchSync(isHost: boolean): Promise<void> {
    const owner = captureInstalledSessionOwner();
    if (!canSessionOwnerWrite(owner)) {
        return;
    }
    const begun = await beginBranchSession();
    if (begun.status === 'refused') {
        // Another session owns the durable branch list — including one left
        // behind by a window that is still open. This session runs without
        // branch sync rather than projecting peer branches over a list it does
        // not own: the same degraded shape as a session owner that cannot write.
        logger.error(new Error(`[Collaboration] Branch sync is disabled for this session (${begun.reason})`));
        return;
    }
    if (!canSessionOwnerWrite(owner)) {
        // Retired while the claim was being taken, so teardown has already run
        // and will never see this handle. Hand the list back from here.
        void endBranchSession(begun.handle).then((outcome) => {
            if (outcome !== 'restored' && outcome !== 'superseded') {
                logger.warn(`[Collaboration] A retired session kept its claim on the branch list (${outcome})`);
            }
            return undefined;
        });
        return;
    }
    sessionState.branchSession = begun.handle;

    if (isHost) {
        // Seed the metadata doc. Remove any stale doc from a previous session first.
        removeCrdtDoc(DOC_BRANCHES);
        createCrdtDoc(DOC_BRANCHES);
        const currentBranches = branchStore.value?.branches ?? [];
        mutateCrdtDoc({
            id: DOC_BRANCHES,
            changeFn: (doc: Record<string, unknown>) => {
                doc.branches = currentBranches;
            },
        });
    }
    // For joiners, the doc is created on demand in AutomergeSync.receiveSync.

    sessionState.unsubscribeBranchStore = subscribeBranchMirror(owner);
    sessionState.unsubscribeAutomergeChanges = subscribeBranchProjection(owner, begun.handle);
}

function stopBranchSubscriptions(): void {
    sessionState.unsubscribeBranchStore?.();
    sessionState.unsubscribeBranchStore = null;
    sessionState.unsubscribeAutomergeChanges?.();
    sessionState.unsubscribeAutomergeChanges = null;
}

/**
 * Mirror local branch mutations into the Automerge doc.
 *
 * The mirror never writes a list that came from the doc: echoing a projection's
 * hydrate back re-notifies the projection, and two queued lists trade places
 * for as long as the session lives. Every comparison here is canonical because
 * Automerge materialises a record's keys sorted, not in declaration order.
 */
function subscribeBranchMirror(owner: InstalledSessionOwner | null): () => void {
    return branchStore.subscribe((state) => {
        if (!canSessionOwnerWrite(owner)) {
            return;
        }
        if (!state) {
            return;
        }
        if (!hasCrdtDoc(DOC_BRANCHES)) {
            return;
        }
        const stateJson = canonicalJson(state.branches);
        if (sessionState.projectingBranchesJson.includes(stateJson)) {
            return;
        }
        const mirrored = getCrdtDoc<{ branches: unknown }>(DOC_BRANCHES)?.branches;
        if (stateJson === canonicalJson(mirrored)) {
            return;
        }
        const branches = structuredClone(state.branches);
        function writeBranchMetadata(): void {
            if (!canSessionOwnerWrite(owner)) {
                return;
            }
            if (!hasCrdtDoc(DOC_BRANCHES)) {
                return;
            }
            mutateCrdtDoc({
                id: DOC_BRANCHES,
                changeFn: (doc: Record<string, unknown>) => {
                    doc.branches = branches;
                },
            });
        }
        const transition = waitForCrdtDocumentTransition(DOC_BRANCHES);
        if (!transition) {
            writeBranchMetadata();
            return;
        }
        void transition.then((outcome) => {
            if (outcome === 'committed' && canSessionOwnerWrite(owner)) {
                writeBranchMetadata();
            }
            return undefined;
        });
    });
}

/** Project incoming `__branches__` doc changes back into the branch list. */
function subscribeBranchProjection(owner: InstalledSessionOwner | null, handle: BranchSessionHandle): () => void {
    return subscribeToCrdtChanges((docId) => {
        if (!canSessionOwnerWrite(owner)) {
            return;
        }
        // §138.1 — Skip the projection entirely when the hint tells us a
        // different doc changed. Only undefined (bulk) or DOC_BRANCHES
        // can affect the branch projection.
        if (docId !== undefined && docId !== DOC_BRANCHES) {
            return;
        }
        const doc = getCrdtDoc<{ branches: unknown }>(DOC_BRANCHES);
        if (!Array.isArray(doc?.branches)) {
            return;
        }
        const current = branchStore.value;
        const activeBranchId = current?.activeBranchId ?? MAIN_BRANCH_ID;
        const incomingJson = canonicalJson(doc.branches);
        if (incomingJson === sessionState.lastProjectedBranchesJson) {
            return;
        }
        sessionState.projectingBranchesJson.push(incomingJson);
        void projectBranchSession(handle, { branches: doc.branches, activeBranchId }).then((result) => {
            const projecting = sessionState.projectingBranchesJson.indexOf(incomingJson);
            if (projecting !== -1) {
                sessionState.projectingBranchesJson.splice(projecting, 1);
            }
            if (result.status === 'committed') {
                // Recorded only once the list is durable. Recording it on
                // the attempt would make the next identical arrival a
                // no-op and leave the failed projection unrepeated.
                sessionState.lastProjectedBranchesJson = incomingJson;
                return undefined;
            }
            if (result.reason === 'superseded') {
                // Another instance owns the durable list now. Stop both
                // directions: this session can no longer publish what it
                // receives, and mirroring local writes into a doc peers
                // still sync would hand them a list nobody owns.
                logger.warn('[Collaboration] The branch list is no longer owned by this session; branch sync stopped.');
                stopBranchSubscriptions();
                return undefined;
            }
            logger.warn(`[Collaboration] Incoming branch list could not be persisted (${result.reason})`);
            return undefined;
        });
    });
}

/**
 * Stop branch sync and restore the pre-session branchStore state.
 * Removes the `__branches__` Automerge doc so it isn't included in future saves.
 */
function stopBranchSync(): Promise<BranchSessionEndOutcome> | null {
    stopBranchSubscriptions();
    removeCrdtDoc(DOC_BRANCHES);
    sessionState.lastProjectedBranchesJson = null;
    sessionState.projectingBranchesJson.length = 0;

    const handle = sessionState.branchSession;
    sessionState.branchSession = null;
    if (!handle) {
        return null;
    }

    // Reports rather than throws on purpose — including a throw from the
    // authority, mapped onto the retryable outcome. Everything left in teardown
    // — stopping the sync, closing the WebRTC peers — runs after this, and a
    // refused durable write used to unwind from here and leave live peers
    // connected to a session the user had left. See #1557.
    //
    // No mirror guard around the restore: `stopBranchSubscriptions` above has
    // already removed both subscriptions, so the hydration this end performs
    // reaches no mirror callback.
    return endBranchSession(handle).then(
        (outcome) => outcome,
        (error: unknown): BranchSessionEndOutcome => {
            logger.warn('[Collaboration] Branch list restore failed:', error);
            return 'write-failed';
        }
    );
}

/**
 * Tell the user what leaving the session cost them, if anything.
 *
 * `notifyUser`, not `setCollaborationError`: every caller of
 * `cleanupSubsystems` — `leaveSession`, `createSession`, `joinSession` —
 * replaces the whole collaboration store immediately afterwards with
 * `error: null`, so anything written to that field during teardown is erased
 * synchronously before it can be rendered. That field is for errors raised
 * while a session is live; this one outlives the session by definition.
 *
 * The failures are not interchangeable: one loses the branch list on reload,
 * and the other two leave the session still holding it, so the list comes back
 * at the next boot instead. Each names the cause and an action. See #1557.
 */
function reportBranchRestoreOutcome(outcome: BranchSessionEndOutcome | null): void {
    if (outcome === 'write-failed') {
        notifyUser(
            'Left the session, but your branch list could not be saved — it will revert when you reopen the project. Free up storage space and try again.',
            'error'
        );
        return;
    }

    if (outcome === 'storage-unavailable') {
        notifyUser(
            'Left the session, but branch storage could not be read — your local branch list is still held by this session and will be restored the next time you open the project. Restore storage access and try again.',
            'error'
        );
        return;
    }

    if (outcome === 'lock-unavailable') {
        notifyUser(
            'Left the session, but the branch list could not be handed back — your local branch list is still held by this session and will be restored the next time you open the project.',
            'error'
        );
    }
}

/** Surface an error to the user via the collaboration store. */
function setCollaborationError(message: string): void {
    const state = collaborationStore.value;
    if (state) {
        collaborationStore.set({ ...state, error: message });
    }
}

/**
 * Record or retire a peer whose sync channel this node has closed.
 *
 * Deliberately not the `error` field. That slot holds one string, every
 * writer overwrites it without severity, and `clearCollaborationFailure`
 * nulls it from routine paths — a delivered audio asset, a new joiner being
 * admitted. A closed sync channel is the one condition here that never
 * resolves itself, and it stays true while the peer sits in the list looking
 * connected, so it lives in its own field that routine traffic cannot erase.
 */
function setPeerSyncQuarantined(peerId: PeerId, isQuarantined: boolean): void {
    collaborationStore.update((state) => {
        if (!state) {
            return state;
        }
        const alreadyListed = state.quarantinedPeerIds.includes(peerId);
        const syncHealth = isQuarantined ? 'diverged' : 'converging';
        const peerNeedsUpdate = state.peers.some((peer) => peer.id === peerId && peer.syncHealth !== syncHealth);
        if (alreadyListed === isQuarantined && !peerNeedsUpdate) {
            return state;
        }
        let quarantinedPeerIds = state.quarantinedPeerIds;
        if (alreadyListed !== isQuarantined) {
            quarantinedPeerIds = isQuarantined
                ? [...state.quarantinedPeerIds, peerId]
                : state.quarantinedPeerIds.filter((param) => param !== peerId);
        }
        return {
            ...state,
            peers: state.peers.map((peer) => (peer.id === peerId ? { ...peer, syncHealth } : peer)),
            quarantinedPeerIds,
        };
    });
}

function reportSyncChannelQuarantine(owner: InstalledSessionOwner, quarantinedPeerId: PeerId): void {
    const peerManager = owner.peerManager;
    if (!peerManager) {
        return;
    }

    for (const peerId of peerManager.getConnectedPeerIds()) {
        void peerManager
            .sendCrdtSync({
                peerId,
                message: { type: 'sync-channel-quarantined', peerId: quarantinedPeerId },
            })
            .catch((error: unknown) => {
                logger.warn('[Collaboration] Failed to report quarantined sync channel to', peerId, error);
            });
    }
}

const HOST_UNRELATED_PROJECT_MESSAGE =
    'Could not join: the host has a different project open. Your project was not changed.';

/**
 * Disconnect a peer whose project was refused. The message is set after the
 * removal so nothing on that path can erase it.
 */
function disconnectUnrelatedPeer(owner: InstalledSessionOwner, peerId: PeerId): void {
    if (owner.refusedPeerIds.has(peerId)) {
        return;
    }
    owner.refusedPeerIds.add(peerId);

    const state = collaborationStore.value;
    const peer = state?.peers.find((param) => param.id === peerId);
    const refusedHost = state?.isHost === false && peer?.isHost === true;
    const name = sanitizePeerName(peer?.name ?? 'a peer');

    removePeer(owner, peerId);

    if (refusedHost) {
        collaborationStore.update((current) =>
            current ? { ...current, connectionStatus: 'disconnected', error: HOST_UNRELATED_PROJECT_MESSAGE } : current
        );
        return;
    }
    setCollaborationError(
        `Disconnected ${name}: they have a different project open, so their changes were not added. Your project was not changed.`
    );
}

/**
 * Build the hooks AutomergeSync uses to (1) keep branch metadata
 * host-authoritative and (2) surface persistence failures.
 *
 * There is deliberately no per-peer permission check here. An invite string
 * grants unconditional write access to the project: any peer that completes
 * the WebRTC handshake may mutate the root document and any branch content
 * document, with no role, capability or approval step in between. See
 * `generateInvite` and ADR 0016 (ruling 4) — a role scaffold with `viewer`
 * and `transport-controller` tiers used to sit at this call site, was never
 * reachable (`editor` was the only state ever granted), and was deleted
 * rather than left implying an enforcement that did not exist. Restricting
 * what a peer may do requires building and enforcing a real permission
 * model, not re-reading a role off the sync path.
 */
function buildAutomergeSyncHooks(owner: InstalledSessionOwner): AutomergeSyncHooks {
    return {
        captureSyncAcceptance: ({ peerId, docId }) => {
            if (!canSessionOwnerWrite(owner)) {
                return { accepted: false, senderIsHost: false };
            }
            const state = collaborationStore.value;
            const senderIsHost = state?.peers.some((peer) => peer.id === peerId && peer.isHost) ?? false;
            return {
                accepted: senderIsHost || docId !== DOC_BRANCHES,
                senderIsHost,
                protectedProjectIdentity:
                    state && docId === DOC_PREFIX_ROOT && !senderIsHost ? getSettledProjectIdentity() : undefined,
            };
        },
        canApplySync: (peerId: PeerId, docId: string) => {
            if (!canSessionOwnerWrite(owner)) {
                return false;
            }
            // The host is the session authority: its syncs always apply.
            const senderIsHost =
                collaborationStore.value?.peers.some((param) => param.id === peerId && param.isHost) ?? false;
            if (senderIsHost) {
                return true;
            }
            // §fix-7 — Branch metadata is host-authoritative. A non-host sender
            // may never rewrite every joiner's branch list. This is a
            // structural single-writer rule for one document, not a
            // per-peer permission: every other document stays open to write.
            if (docId === DOC_BRANCHES) {
                return false;
            }
            return true;
        },
        getProtectedProjectId: ({ peerId, docId }) => {
            if (!canSessionOwnerWrite(owner)) {
                return undefined;
            }
            const state = collaborationStore.value;
            if (!state || docId !== DOC_PREFIX_ROOT) {
                return undefined;
            }
            const senderIsHost = state.peers.some((peer) => peer.id === peerId && peer.isHost);
            return senderIsHost ? undefined : getSettledProjectId();
        },
        onPersistError: () => {
            if (canSessionOwnerWrite(owner)) {
                setCollaborationError('Failed to save received changes locally.');
            }
        },
        // Present so a received root is persisted at exactly the revision it
        // was accepted at, and never for a session that has been superseded.
        prepareSyncPersistence: () => {
            if (!canSessionOwnerWrite(owner)) {
                return Promise.reject(new Error('Collaboration session was superseded'));
            }
            return undefined;
        },
        onPostPersistError: () => {
            if (canSessionOwnerWrite(owner)) {
                setCollaborationError('Could not update ownership of shared audio. Restarting safely retries it.');
            }
        },
        onSendError: ({ peerId }) => {
            // The peer is still connected but has not received these changes.
            // Saying so is the whole point: the alternative is a session that
            // looks healthy while the other side silently falls behind.
            // A send cut off by refusing a peer must not replace that message.
            if (canSessionOwnerWrite(owner) && !owner.refusedPeerIds.has(peerId)) {
                setCollaborationError('Could not send project changes to a peer — they may be out of date.');
            }
        },
        onSyncQuarantine: ({ peerId }) => {
            if (!canSessionOwnerWrite(owner)) {
                return;
            }
            setPeerSyncQuarantined(peerId, true);
            reportSyncChannelQuarantine(owner, peerId);
        },
        onSyncQuarantineLifted: ({ peerId }) => {
            if (canSessionOwnerWrite(owner)) {
                setPeerSyncQuarantined(peerId, false);
            }
        },
        onUnrelatedProject: ({ peerId }) => {
            if (canSessionOwnerWrite(owner)) {
                disconnectUnrelatedPeer(owner, peerId);
            }
        },
    };
}

function generatePeerId(): PeerId {
    return crypto.randomUUID();
}
/**
 * The whole UUID, not a prefix of it. A session id names a relay room, and an
 * 8-hex-character one leaves only 32 bits between a stranger and a room that
 * exists — small enough to walk through.
 */
function generateSessionId(): string {
    return crypto.randomUUID();
}

const SESSION_SECRET_BYTES = 16;

/** 128 random bits, base64url so the secret survives a URL-shaped invite. */
function generateSessionSecret(): string {
    const bytes = crypto.getRandomValues(new Uint8Array(SESSION_SECRET_BYTES));
    return bytesToBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/**
 * Pick a distinct color not already in use. Prefers the curated palette;
 * once all palette entries are taken, falls back to golden-angle HSL slots
 * (peerColorForIndex) so a 9th+ peer gets a unique color instead of
 * colliding onto the host's blue.
 */
function pickPeerColor(excludeColors: string[]): string {
    const used = new Set(excludeColors);
    const fromPalette = PEER_COLORS.find((context) => !used.has(context));
    if (fromPalette) {
        return fromPalette;
    }
    // All palette colors are taken — advance through HSL overflow slots until
    // we find one not already assigned.
    for (let index = PEER_COLORS.length; ; index++) {
        const candidate = peerColorForIndex(index);
        if (!used.has(candidate)) {
            return candidate;
        }
    }
}

function getLocalPeerInfo(): CollaborationPeer {
    const state = collaborationStore.value!;
    return {
        id: state.localPeerId!,
        name: state.localName,
        color: state.localColor,
        isHost: state.isHost,
        isConnected: true,
        lastSeen: Date.now(),
        latencyMs: null,
        syncHealth: 'converging',
    };
}

/** Install the session owner and its transport: all a joiner needs to receive. */
function installSessionOwner(): { owner: InstalledSessionOwner; peerManager: PeerConnectionManager } {
    const owner: InstalledSessionOwner = {
        retired: false,
        peerManager: null,
        automergeSync: null,
        assetTransfer: null,
        cleanupProjectionBridge: null,
        unsubscribeAssetAliases: null,
        resolvingAssetAliasKeys: new Set(),
        refusedPeerIds: new Set(),
        receiver: null,
    };
    installedSessionOwner = owner;

    const peerManager = new PeerConnectionManager({
        onMessage: (input) => {
            if (canSessionOwnerWrite(owner)) {
                handlePeerMessage(owner, input);
            }
        },
        onConnected: (peerId) => {
            if (canSessionOwnerWrite(owner)) {
                handlePeerConnected(owner, peerId);
            }
        },
        onDisconnected: (peerId) => {
            if (canSessionOwnerWrite(owner)) {
                handlePeerDisconnected(owner, peerId);
            }
        },
        onSendError: ({ peerId, error }) => {
            logger.warn('[Collaboration] Failed to broadcast to a peer:', error);
            if (canSessionOwnerWrite(owner) && !owner.refusedPeerIds.has(peerId)) {
                setCollaborationError('Could not send project changes to a peer — they may be out of date.');
            }
        },
    });
    owner.peerManager = peerManager;
    sessionState.peerManager = peerManager;
    return { owner, peerManager };
}

/** Start everything that reads or writes the open project. */
function startSessionSubsystems(owner: InstalledSessionOwner, assetOwnerId: string): AutomergeSync {
    const peerManager = owner.peerManager;
    if (!canSessionOwnerWrite(owner) || !peerManager) {
        throw new Error('Collaboration session was superseded');
    }
    const automergeSync = new AutomergeSync(peerManager, buildAutomergeSyncHooks(owner));
    owner.automergeSync = automergeSync;
    sessionState.automergeSync = automergeSync;
    automergeSync.start();
    const cleanupProjectionBridge = setupProjectionBridge();
    owner.cleanupProjectionBridge = cleanupProjectionBridge;
    sessionState.cleanupProjectionBridge = cleanupProjectionBridge;

    const assetTransfer = new AssetTransfer(
        peerManager,
        {
            onAssetAvailable: (hash) => {
                if (canSessionOwnerWrite(owner)) {
                    void resolveAssetForClips(owner, hash);
                }
            },
            onProgress: (_hash, _received, _total) => {
                // Could update a UI progress indicator.
            },
            // Transfer failure leaves the session connected. Only the producer
            // knows whether a scheduler retry remains within this session's budget.
            onTransferFailed: (hash, reason, disposition) => {
                logger.warn(`[Collaboration] Asset transfer failed for ${hash}: ${reason}`);
                if (canSessionOwnerWrite(owner)) {
                    const retryMessage =
                        disposition === 'abandoned'
                            ? 'This session will not automatically request this asset again.'
                            : 'Playing over the affected clips asks again after the retry cooldown.';
                    setCollaborationError(`Could not receive shared audio from a peer — ${reason}. ${retryMessage}`);
                }
            },
        },
        assetOwnerId
    );
    owner.assetTransfer = assetTransfer;
    sessionState.assetTransfer = assetTransfer;
    owner.unsubscribeAssetAliases = observeActiveAssetAliases(owner);
    return automergeSync;
}

/** Tear down a setup that failed, reporting a cleanup failure with its cause. */
async function abandonSessionSetup(owner: InstalledSessionOwner | null, error: unknown): Promise<never> {
    cleanupSubsystems(owner);
    try {
        await settleRetainedSessionTeardown();
    } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Collaboration setup and durable cleanup both failed', {
            cause: cleanupError,
        });
    }
    throw error;
}

async function initializeSessionRuntime(assetOwnerId: string): Promise<PeerConnectionManager> {
    try {
        const { owner, peerManager } = installSessionOwner();
        startSessionSubsystems(owner, assetOwnerId);
        return peerManager;
    } catch (error) {
        return abandonSessionSetup(installedSessionOwner, error);
    }
}

/** A joiner's runtime before go-live: nothing in it can read the open project. */
async function initializeReceivingRuntime(): Promise<PeerConnectionManager> {
    try {
        return installSessionOwner().peerManager;
    } catch (error) {
        return abandonSessionSetup(installedSessionOwner, error);
    }
}

/** Tear down all subsystems without changing store state. */
function cleanupSubsystems(
    owner?: InstalledSessionOwner | null,
    _requestWitness = joinAttemptAuthority.capture(),
    options: { closeTransport?: boolean } = {}
): boolean {
    const targetOwner = arguments.length === 0 ? installedSessionOwner : (owner ?? null);
    if (targetOwner !== installedSessionOwner) {
        return false;
    }
    if (!targetOwner) {
        return true;
    }
    retireSessionOwner(targetOwner);
    targetOwner.receiver = null;
    sessionState.openedSharedProject = null;
    sessionState.pendingInviteId = null;
    sessionState.sessionSecret = null;
    sessionState.sessionEndedByHostDeparture = false;
    stopPlayheadBroadcast();
    // Captured before the stop clears it: an unfinished restore is retried
    // against this handle long after the session state has been reset.
    const branchSession = sessionState.branchSession;
    const branchRestore = stopBranchSync();
    for (const timer of peerCleanupTimers.values()) {
        clearTimeout(timer);
    }
    peerCleanupTimers.clear();
    if (sessionState.automergeSync) {
        sessionState.automergeSync = null;
    }
    if (sessionState.cleanupProjectionBridge) {
        sessionState.cleanupProjectionBridge();
        sessionState.cleanupProjectionBridge = null;
    }
    // Dispose before dropping the reference: in-flight transfers hold partial
    // chunk buffers and armed stall timers that would otherwise fire against a
    // torn-down session.
    sessionState.assetTransfer?.dispose();
    sessionState.assetTransfer = null;
    if (sessionState.peerManager && options.closeTransport !== false) {
        sessionState.peerManager.closeAll();
    }
    sessionState.peerManager = null;
    if (installedSessionOwner === targetOwner) {
        installedSessionOwner = null;
    }
    retainedSessionTeardown = {
        owner: targetOwner,
        automergeSync: targetOwner.automergeSync,
        assetTransfer: targetOwner.assetTransfer,
        branchSession,
        branchRestore,
        branchRestoreOutcome: null,
        settlement: null,
    };
    // `presenceListeners` is deliberately NOT cleared here: it holds
    // app-lifetime observers owned by their subscribers, not session state.

    // Last, deliberately. Reporting must not be able to unwind teardown: a
    // throw from `notifyUser` used to skip `automergeSync.stop()`, the peer
    // cleanup timers, `cleanupProjectionBridge` and `closeAll()`, so the user
    // hit Leave, saw nothing, and stayed connected to live peers — the exact
    // failure the branch-restore report exists to prevent. Nothing that only
    // talks to the user runs before the session is actually torn down.
    return true;
}

function closeCapturedSessionTransport(owner: InstalledSessionOwner | null): void {
    owner?.peerManager?.closeAll();
}

function branchRestoreError(outcome: Exclude<BranchSessionEndOutcome, 'restored' | 'superseded'>): Error {
    if (outcome === 'write-failed') {
        return new Error('Pre-session branch state could not be persisted');
    }
    if (outcome === 'lock-unavailable') {
        return new Error('Pre-session branch state could not be sequenced');
    }
    return new Error('Pre-session branch state could not be read');
}

function settleRetainedSessionTeardown(): Promise<void> {
    const retained = retainedSessionTeardown;
    if (!retained) {
        return Promise.resolve();
    }
    if (retained.settlement) {
        return retained.settlement;
    }

    const settlement = (async () => {
        const failures: unknown[] = [];
        const recordFailure = (error: unknown) => {
            if (!failures.includes(error)) {
                failures.push(error);
            }
        };
        if (retained.branchRestore) {
            retained.branchRestoreOutcome = await retained.branchRestore;
            retained.branchRestore = null;
        }
        const restoreOutcome = retained.branchRestoreOutcome;
        if (
            retained.branchSession &&
            restoreOutcome !== null &&
            RETRYABLE_BRANCH_SESSION_END.includes(restoreOutcome)
        ) {
            retained.branchRestoreOutcome = await endBranchSession(retained.branchSession);
        }
        if (retained.branchRestoreOutcome === 'superseded') {
            // Not a failure to report: another instance took the durable branch
            // list over while this session held it, and its list is the one the
            // user should keep. Restoring this session's backup on top of it is
            // exactly the overwrite this protocol exists to prevent (#4249).
            logger.warn(
                '[Collaboration] The branch list was taken over while this session held it; the pre-session list was not restored.'
            );
            retained.branchSession = null;
        } else if (retained.branchRestoreOutcome !== null && retained.branchRestoreOutcome !== 'restored') {
            try {
                reportBranchRestoreOutcome(retained.branchRestoreOutcome);
            } catch (error) {
                logger.warn('[Collaboration] Failed to report branch restoration failure:', error);
            }
            recordFailure(branchRestoreError(retained.branchRestoreOutcome));
        }
        if (failures.length === 0) {
            try {
                await retained.automergeSync?.settleDurableTeardown();
            } catch (error) {
                recordFailure(error);
            }
        }

        // A joiner that never went live accepted nothing into the open project,
        // so there is nothing of this session's to persist.
        if (failures.length === 0 && retained.automergeSync !== null) {
            const root = getCrdtDoc<Record<string, unknown>>(DOC_PREFIX_ROOT);
            if (!root) {
                recordFailure(new Error('Current project root is unavailable for collaboration teardown'));
            } else {
                const expectedRootHeads = getHeads(root).map(String).toSorted();
                const persistence = await runCrdtPersistenceBarrier(async ({ persistCurrentProject }) => {
                    await persistCurrentProject(expectedRootHeads);
                });
                if (persistence.status === 'failed') {
                    logger.warn('[Collaboration] Failed to persist after branch sync cleanup:', persistence.error);
                    recordFailure(persistence.error);
                } else if (persistence.status === 'superseded') {
                    recordFailure(new Error('Collaboration teardown persistence was superseded'));
                } else if (persistence.status === 'skipped') {
                    recordFailure(new Error('Collaboration teardown persistence was declined'));
                } else if (
                    persistence.mode !== 'exact' ||
                    persistence.expectedRootHeads.length !== expectedRootHeads.length ||
                    persistence.expectedRootHeads.some((head, index) => head !== expectedRootHeads[index])
                ) {
                    recordFailure(new Error('Collaboration teardown did not reserve the outgoing project root'));
                }
            }
        }

        if (failures.length === 1) {
            throw failures[0];
        }
        if (failures.length > 1) {
            throw new AggregateError(failures, 'Collaboration teardown has multiple retryable failures');
        }
        if (retainedSessionTeardown === retained) {
            retainedSessionTeardown = null;
        }
    })();
    retained.settlement = settlement;
    void settlement.then(
        () => {
            if (retained.settlement === settlement) {
                retained.settlement = null;
            }
        },
        () => {
            if (retained.settlement === settlement) {
                retained.settlement = null;
            }
        }
    );
    return settlement;
}

// -- Asset resolution --

type AssetClipAlias = {
    trackId: string;
    clipId: string;
    hash: string;
    bufferId: string;
};

function assetClipAliasKey(alias: AssetClipAlias): string {
    return JSON.stringify([alias.trackId, alias.clipId, alias.hash, alias.bufferId]);
}

function collectActiveAssetAliases(state: typeof trackStore.value, hash?: string): AssetClipAlias[] {
    const aliases: AssetClipAlias[] = [];
    for (const track of state?.tracks ?? []) {
        for (const clip of track.clips) {
            if (!clip.assetHash || !clip.audioBufferId || (hash !== undefined && clip.assetHash !== hash)) {
                continue;
            }
            aliases.push({ trackId: track.id, clipId: clip.id, hash: clip.assetHash, bufferId: clip.audioBufferId });
        }
    }
    return aliases;
}

function observeActiveAssetAliases(owner: InstalledSessionOwner): () => void {
    let previousAliases = new Set<string>();
    const scan = (state: typeof trackStore.value): void => {
        if (!canSessionOwnerWrite(owner)) {
            return;
        }
        const nextAliases = new Set<string>();
        const newlyActiveByHash = new Map<string, AssetClipAlias[]>();
        for (const alias of collectActiveAssetAliases(state)) {
            const key = assetClipAliasKey(alias);
            nextAliases.add(key);
            if (previousAliases.has(key) || owner.resolvingAssetAliasKeys.has(key)) {
                continue;
            }
            if (getCachedAudioBuffer({ bufferId: alias.bufferId })) {
                continue;
            }
            const grouped = newlyActiveByHash.get(alias.hash) ?? [];
            grouped.push(alias);
            newlyActiveByHash.set(alias.hash, grouped);
        }
        previousAliases = nextAliases;
        for (const [hash, aliases] of newlyActiveByHash) {
            if (owner.assetTransfer?.getAsset(hash)) {
                void resolveAssetForClips(owner, hash, aliases);
            }
        }
    };
    const unsubscribe = trackStore.subscribe(scan);
    try {
        scan(trackStore.value);
    } catch (error) {
        unsubscribe();
        throw error;
    }
    return unsubscribe;
}

function isCurrentUncachedAssetClip(trackId: string, clipId: string, hash: string, bufferId: string): boolean {
    const currentTrack = trackStore.value?.tracks.find((track) => track.id === trackId);
    const currentClip = currentTrack?.clips.find((clip) => clip.id === clipId);
    return (
        currentClip?.assetHash === hash && currentClip.audioBufferId === bufferId && !getCachedAudioBuffer({ bufferId })
    );
}

/**
 * A delivered asset resolves current clips that reference its hash; a new clip
 * can also reuse raw bytes already resident in this session. Both paths decode
 * into the AudioEngine cache so the scheduler can play the clip. Only delivery
 * completes a transfer and clears its failure, not passive reuse of older bytes.
 */
async function resolveAssetForClips(
    owner: InstalledSessionOwner,
    hash: string,
    newlyActiveAliases?: readonly AssetClipAlias[]
): Promise<void> {
    if (!canSessionOwnerWrite(owner)) {
        return;
    }
    const blob = owner.assetTransfer?.getAsset(hash);
    if (!blob) {
        return;
    }

    const aliases = newlyActiveAliases ?? collectActiveAssetAliases(trackStore.value, hash);
    let ctx: BaseAudioContext;
    try {
        ctx = getAudioContext();
    } catch {
        return;
    }

    for (const alias of aliases) {
        const key = assetClipAliasKey(alias);
        if (
            owner.resolvingAssetAliasKeys.has(key) ||
            !isCurrentUncachedAssetClip(alias.trackId, alias.clipId, hash, alias.bufferId)
        ) {
            continue;
        }
        owner.resolvingAssetAliasKeys.add(key);
        const { trackId, clipId, bufferId } = alias;
        try {
            const arrayBuffer = await blob.arrayBuffer();
            if (!canSessionOwnerWrite(owner)) {
                return;
            }
            if (!isCurrentUncachedAssetClip(trackId, clipId, hash, bufferId)) {
                continue;
            }
            const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
            if (!canSessionOwnerWrite(owner)) {
                return;
            }
            if (!isCurrentUncachedAssetClip(trackId, clipId, hash, bufferId)) {
                continue;
            }
            cacheAudioBuffer({ bufferId, buffer: audioBuffer });
        } catch {
            if (canSessionOwnerWrite(owner)) {
                logger.warn('[Collaboration] Failed to decode asset for clip', clipId);
            }
        } finally {
            owner.resolvingAssetAliasKeys.delete(key);
        }
    }

    // A delivered asset retires whatever transfer failure is on the panel. The
    // failure row is written by `onTransferFailed` and otherwise only cleared by
    // session-lifecycle use cases, so without this the message survives its own
    // successful retry and sits there until the user leaves the session.
    if (newlyActiveAliases === undefined && canSessionOwnerWrite(owner)) {
        clearCollaborationFailure();
    }
}

// -- Playhead broadcast --

function startPlayheadBroadcast(): void {
    const owner = captureInstalledSessionOwner();
    if (!canSessionOwnerWrite(owner)) {
        return;
    }
    sessionState.playheadBroadcastInterval = setInterval(() => {
        if (
            !canSessionOwnerWrite(owner) ||
            !owner.peerManager ||
            owner.peerManager.getConnectedPeerIds().length === 0
        ) {
            return;
        }
        const state = collaborationStore.value;
        if (!state?.localPeerId) {
            return;
        }
        const playheadBeat = transportStore.value?.playheadPosition ?? null;
        // §fix-9 — Playhead-only delta. Omitting the cursor/selection fields
        // (rather than nulling them) lets the receiver's merge preserve the
        // cursor set by the higher-rate cursor-broadcast path, eliminating the
        // 4 Hz presence flicker.
        owner.peerManager.broadcastPresence({
            type: 'presence',
            data: {
                peerId: state.localPeerId,
                name: state.localName,
                color: state.localColor,
                playheadBeat,
            },
        });
    }, 1000 / PLAYHEAD_BROADCAST_HZ);
}

function stopPlayheadBroadcast(): void {
    if (sessionState.playheadBroadcastInterval !== null) {
        clearInterval(sessionState.playheadBroadcastInterval);
        sessionState.playheadBroadcastInterval = null;
    }
}

// -- Internal handlers --

function routeSyncMessage(
    owner: InstalledSessionOwner,
    peerId: PeerId,
    message: Extract<PeerMessage, { type: 'crdt-sync' }>
): void {
    if (owner.receiver) {
        owner.receiver.receive({ peerId, message });
        return;
    }
    // Route by docId to the appropriate subsystem
    if (message.docId === DOC_ID_ASSET) {
        void owner.assetTransfer?.handleMessage(peerId, message);
    } else {
        // A `__permissions__` doc used to be routed to a role manager here.
        // That scaffold is gone (ADR 0016 ruling 4); AutomergeSync drops the
        // docId as unknown, so a stale peer's role grant has no effect.
        owner.automergeSync?.handlePeerMessage({ peerId, message });
    }
}

function handlePeerLeave(
    owner: InstalledSessionOwner,
    peerId: PeerId,
    message: Extract<PeerMessage, { type: 'peer-leave' }>
): void {
    // Only honor a self-leave: a peer may remove itself, never a third
    // party. Without this a hostile joiner could eject any other peer by
    // id (closing the underlying connection).
    if (message.peerId !== peerId) {
        return;
    }
    const hostLeft = collaborationStore.value?.peers.some((param) => param.id === peerId && param.isHost);
    if (hostLeft) {
        handleHostDeparture(owner, peerId);
        return;
    }
    removePeer(owner, peerId);
}

/** The host is gone for good: it left, or its cleanup timer elapsed. */
function handleHostDeparture(owner: InstalledSessionOwner, hostPeerId: PeerId): void {
    const removeHost = () => removePeer(owner, hostPeerId);
    if (owner.receiver) {
        owner.receiver.hostLost(removeHost);
        return;
    }
    removeHost();
    endSessionAfterHostDeparture();
}

type HandlePeerMessageInput = { peerId: PeerId; message: PeerMessage };
function handlePeerMessage(owner: InstalledSessionOwner, { peerId, message }: HandlePeerMessageInput): void {
    if (message.type === 'crdt-sync') {
        routeSyncMessage(owner, peerId, message);
    } else if (message.type === 'presence') {
        // Only surface presence from a peer the store already knows, and bound
        // the sender-supplied display fields so a hostile peer can't blow up
        // overlay rendering with megabyte names/colors.
        const known = collaborationStore.value?.peers.some((param) => param.id === message.data.peerId);
        if (message.data.peerId === peerId && known) {
            const sanitized = sanitizePresence(message.data);
            for (const listener of presenceListeners) {
                listener(sanitized);
            }
        }
        updatePeerLastSeen(peerId);
    } else if (message.type === 'peer-info') {
        addOrUpdatePeer({ senderPeerId: peerId, peer: message.peer });
    } else if (message.type === 'sync-channel-quarantined') {
        const state = collaborationStore.value;
        if (
            !state ||
            typeof message.peerId !== 'string' ||
            message.peerId.length === 0 ||
            !isAcceptablePeerId(message.peerId)
        ) {
            return;
        }
        const senderIsConnected = state.peers.some((peer) => peer.id === peerId && peer.isConnected);
        if (!senderIsConnected) {
            return;
        }
        const quarantinedPeerId = message.peerId === state.localPeerId ? peerId : message.peerId;
        setPeerSyncQuarantined(quarantinedPeerId, true);
    } else if (message.type === 'peer-leave') {
        handlePeerLeave(owner, peerId, message);
    }
}

/**
 * §fix-16 — As host, tell the joiner the color we assigned it (chosen in
 * acceptAnswer) so it can reconcile its locally-picked color. The joiner
 * recognises a peer-info whose id matches its own localPeerId as its
 * host-assigned record.
 */
function sendAssignedPeerInfo(owner: InstalledSessionOwner, peerId: PeerId): void {
    const hostState = collaborationStore.value;
    if (hostState?.isHost) {
        const assigned = hostState.peers.find((param) => param.id === peerId);
        if (assigned) {
            void owner.peerManager
                ?.sendCrdtSync({
                    peerId,
                    message: { type: 'peer-info', peer: { ...assigned, isConnected: true, lastSeen: Date.now() } },
                })
                .catch((error: unknown) => {
                    logger.warn('[Collaboration] Failed to send assigned peer-info to', peerId, error);
                });
        }
    }
}

function handlePeerConnected(owner: InstalledSessionOwner, peerId: PeerId): void {
    // Cancel any pending cleanup from a prior disconnect.
    const existing = peerCleanupTimers.get(peerId);
    if (existing !== undefined) {
        clearTimeout(existing);
        peerCleanupTimers.delete(peerId);
    }

    // While receiving, `addPeer` would reset the SyncState that go-live adopts.
    if (!owner.receiver) {
        owner.automergeSync?.addPeer(peerId);
    }

    void owner.peerManager
        ?.sendCrdtSync({
            peerId,
            message: { type: 'peer-info', peer: getLocalPeerInfo() },
        })
        .catch((error: unknown) => {
            logger.warn('[Collaboration] Failed to send peer-info to', peerId, error);
        });

    sendAssignedPeerInfo(owner, peerId);

    // No role or capability is assigned on connect. Completing the handshake
    // *is* the grant: this peer now has unconditional write access to the
    // project. The host previously auto-granted an `editor` role here, which
    // made the permission machinery look meaningful while never denying
    // anyone — deleted per ADR 0016 ruling 4.
    updatePeerConnectionState(peerId, true);

    if (owner.receiver) {
        owner.receiver.hostConnected(peerId);
        return;
    }

    // A reconnect must undo the session-ended state, not just paint over it:
    // the error tells the user the session is finished, and the joiner's
    // playhead is missing from every other peer until its broadcast is
    // restarted. `stopPlayheadBroadcast` first so a live interval can never be
    // orphaned by overwriting its handle.
    const recovered = sessionState.sessionEndedByHostDeparture;
    if (recovered) {
        sessionState.sessionEndedByHostDeparture = false;
        stopPlayheadBroadcast();
        startPlayheadBroadcast();
    }

    const state = collaborationStore.value;
    if (state) {
        collaborationStore.set({
            ...state,
            connectionStatus: 'connected',
            error: recovered && state.error === HOST_DEPARTED_MESSAGE ? null : state.error,
        });
    }
}

/**
 * Declare the session over for a joiner whose host has gone for good.
 *
 * Host departure on a joiner ends the session as a matter of fact, not policy:
 * the topology is host-relayed — every joiner's only connection is to the
 * host, so with the host gone no data, presence, or sync can flow and manual
 * SDP signaling offers no rejoin path. Host-relayed collaboration tools
 * surface this as an explicit session-ended state rather than continuing
 * masterless (that is Ableton-Link-style topology, which this is not).
 * Deliberately NOT an auto-leave: the local CRDT copy of the project stays
 * intact (non-destructive) and the user gets an explicit signal instead of a
 * session that silently looks alive.
 */
function endSessionAfterHostDeparture(): void {
    sessionState.sessionEndedByHostDeparture = true;
    stopPlayheadBroadcast();
    const state = collaborationStore.value;
    if (state) {
        collaborationStore.set({ ...state, connectionStatus: 'disconnected', error: HOST_DEPARTED_MESSAGE });
    }
}

function handlePeerDisconnected(owner: InstalledSessionOwner, peerId: PeerId): void {
    owner.automergeSync?.removePeer(peerId);
    updatePeerConnectionState(peerId, false);

    // Schedule removal in case the peer never sends peer-leave (tab crash, etc.).
    //
    // Everything that treats the peer as permanently gone belongs in this
    // callback, not in the immediate path. `onDisconnected` also fires on
    // `connectionState === 'disconnected'`, which W3C WebRTC defines as
    // transient — ICE recovers from it without the data channel ever closing.
    // This timer is what encodes "the peer really went away": it is cancelled
    // in handlePeerConnected the moment the peer comes back.
    const timer = setTimeout(() => {
        peerCleanupTimers.delete(peerId);
        if (!canSessionOwnerWrite(owner)) {
            return;
        }
        const current = collaborationStore.value;
        const hostDeparted =
            current !== null && !current.isHost && current.peers.some((param) => param.id === peerId && param.isHost);
        if (hostDeparted) {
            handleHostDeparture(owner, peerId);
            return;
        }
        removePeer(owner, peerId);
    }, PEER_CLEANUP_DELAY_MS);
    peerCleanupTimers.set(peerId, timer);

    const state = collaborationStore.value;
    // A joiner still receiving stays `connecting` until it goes live or gives up.
    if (!state || owner.receiver) {
        return;
    }

    const anyConnected = state.peers.some((param) => param.isConnected && param.id !== peerId);
    if (!anyConnected && state.peers.length > 0) {
        collaborationStore.set({ ...state, connectionStatus: 'disconnected' });
    }
}

type AddOrUpdatePeerInput = { senderPeerId: PeerId; peer: CollaborationPeer };

function addOrUpdatePeer({ senderPeerId, peer }: AddOrUpdatePeerInput): void {
    const current = collaborationStore.value;
    if (!current) {
        return;
    }

    // The id is sender-controlled and is stored, keyed on, and rendered
    // downstream. Refuse an over-length one outright rather than truncating
    // it: an id is an identity key, and a cut id would collide with another
    // peer's record. See isAcceptablePeerId.
    if (!isAcceptablePeerId(peer.id)) {
        logger.warn('[Collaboration] Ignoring a peer-info with an over-length peer id from', senderPeerId);
        return;
    }

    // §fix-16 — A peer-info describing *us* is the host's color assignment for
    // this node. Adopt the assigned color so we render the same color others
    // see, instead of the one we picked locally on join. Don't add ourselves to
    // the peer list.
    if (peer.id === current.localPeerId) {
        const senderIsHost = current.peers.some((param) => param.id === senderPeerId && param.isHost);
        if (!current.isHost && senderIsHost && peer.color) {
            const assignedColor = sanitizePeerColor(peer.color);
            if (assignedColor !== current.localColor) {
                collaborationStore.set({ ...current, localColor: assignedColor });
            }
        }
        return;
    }

    // §fix-2 — A peer may not promote itself (or anyone) to host via peer-info.
    // Host authority is established locally at join/accept time; an incoming
    // peer-info can confirm an existing host flag but never grant a new one.
    // §fix-13 — Functional update so concurrent peer-list writes compose
    // rather than clobber.
    collaborationStore.update((state) => {
        if (!state) {
            return state;
        }
        const existingIndex = state.peers.findIndex((param) => param.id === peer.id);
        const trustedIsHost = existingIndex >= 0 ? state.peers[existingIndex]!.isHost : false;
        let syncHealth: CollaborationPeer['syncHealth'] = 'converging';
        if (state.quarantinedPeerIds.includes(peer.id) || peer.syncHealth === 'diverged') {
            syncHealth = 'diverged';
        }
        // Bound the sender-controlled display fields with the same limits
        // presence uses — peer-info is just another identity ingress, and this
        // record renders in the peer list and presence overlay.
        const merged: CollaborationPeer = {
            ...peer,
            name: sanitizePeerName(peer.name),
            color: sanitizePeerColor(peer.color),
            isHost: trustedIsHost,
            isConnected: true,
            lastSeen: Date.now(),
            syncHealth,
        };
        if (existingIndex >= 0) {
            const peers = state.peers.map((param) => (param.id === peer.id ? merged : param));
            return { ...state, peers };
        }
        return { ...state, peers: [...state.peers, merged] };
    });
}

/**
 * Remove a peer that is durably gone — it left, or its cleanup timer elapsed.
 *
 * `automergeSync.forgetPeer`, not `removePeer`: this is the only place that
 * decides a peer really went away, so it is the only place allowed to reopen
 * a sync channel that was closed against it. The immediate disconnect path
 * also fires on the transient ICE `disconnected` state.
 */
function removePeer(owner: InstalledSessionOwner, peerId: PeerId): void {
    collaborationStore.update((state) => {
        if (!state) {
            return state;
        }
        return {
            ...state,
            peers: state.peers.filter((param) => param.id !== peerId),
            quarantinedPeerIds: state.quarantinedPeerIds.filter((param) => param !== peerId),
        };
    });
    owner.automergeSync?.forgetPeer(peerId);
    owner.peerManager?.removePeer(peerId);
}

function updatePeerLastSeen(peerId: PeerId): void {
    collaborationStore.update((state) => {
        if (!state) {
            return state;
        }
        return {
            ...state,
            peers: state.peers.map((param) => (param.id === peerId ? { ...param, lastSeen: Date.now() } : param)),
        };
    });
}

function updatePeerConnectionState(peerId: PeerId, isConnected: boolean): void {
    collaborationStore.update((state) => {
        if (!state) {
            return state;
        }
        return {
            ...state,
            peers: state.peers.map((param) =>
                param.id === peerId ? { ...param, isConnected, lastSeen: Date.now() } : param
            ),
        };
    });
}

// -- Invite compression --
// Invites embed a full ICE-complete SDP, which can be several KB.
// Compressing with deflate-raw before base64 keeps QR codes scannable
// and makes copy-paste strings manageable.
// The 'z:' prefix lets joiners detect and decompress transparently,
// so old uncompressed invites continue to work during any transition.

async function readAllChunks(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    const reader = stream.getReader();
    for (;;) {
        const { done, value } = await reader.read();
        if (done) {
            break;
        }
        chunks.push(value);
    }
    const total = chunks.reduce((node, context) => node + context.length, 0);
    const result = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        result.set(chunk, offset);
        offset += chunk.length;
    }
    return result;
}

async function compressInvite(json: string): Promise<string> {
    const bytes = new TextEncoder().encode(json);
    const stream = new CompressionStream('deflate-raw');
    const writer = stream.writable.getWriter();
    void writer.write(bytes);
    void writer.close();
    const result = await readAllChunks(stream.readable);
    return `z:${bytesToBase64(result)}`;
}

async function decompressInvite(raw: string): Promise<string> {
    if (!raw.startsWith('z:')) {
        // Legacy uncompressed invite. The encoder this replaced was
        // `btoa(JSON.stringify(invite))`, and `btoa` takes a binary string —
        // one code unit per byte — so a legacy invite is base64 of Latin-1,
        // not of UTF-8. `atob` is its exact inverse. UTF-8-decoding these
        // bytes instead would mangle every Latin-1-range name (e.g. "José"),
        // and no other non-ASCII class exists here: `btoa` threw at encode
        // time on anything above U+00FF, so such an invite was never minted.
        return atob(raw);
    }
    const binary = atob(raw.slice(2));
    const bytes = Uint8Array.from(binary, (context) => context.charCodeAt(0));
    const stream = new DecompressionStream('deflate-raw');
    const writer = stream.writable.getWriter();
    void writer.write(bytes);
    void writer.close();
    const result = await readAllChunks(stream.readable);
    return new TextDecoder().decode(result);
}

/** Shared state and runtime primitives used by the focused use cases. */
export const sessionRuntimePrimitives = {
    state: sessionState,
    presenceListeners,
    initialize: initializeSessionRuntime,
    initializeReceiving: initializeReceivingRuntime,
    startSubsystems: startSessionSubsystems,
    handlePeerMessage,
    captureOwner: captureInstalledSessionOwner,
    isInstalled: isInstalledSessionOwner,
    canWrite: canSessionOwnerWrite,
    retire: retireSessionOwner,
    cleanup: cleanupSubsystems,
    closeTransport: closeCapturedSessionTransport,
    settleRetainedTeardown: settleRetainedSessionTeardown,
    runLifecycle: runSessionLifecycle,
    startBranchSync,
    startPlayheadBroadcast,
    endSessionAfterHostDeparture,
    generatePeerId,
    generateSessionId,
    generateSessionSecret,
    pickPeerColor,
    compressInvite,
    decompressInvite,
};
