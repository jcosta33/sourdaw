import type { beginBranchSession, endBranchSession } from '#/modules/CrdtDocument/useCases';
import type { PeerId, PeerMessage } from '../../models/CollaborationTypes';
import type { PeerConnectionManager } from '../../repositories/peerConnection';
import type { AssetTransfer } from '../assetTransfer';
import type { AutomergeSync } from '../automergeSync';

/**
 * Derived from the callables, not imported. The branch-session types belong to
 * CrdtDocument's durable branch authority, and its use-case barrel may not
 * re-export a repository type — so the contract this module depends on is the
 * one it actually calls.
 */
export type BranchSessionHandle = Extract<
    Awaited<ReturnType<typeof beginBranchSession>>,
    { status: 'begun' }
>['handle'];
export type BranchSessionEndOutcome = Awaited<ReturnType<typeof endBranchSession>>;

/** Takes a joiner's document traffic until the open project is the shared one. */
export type SessionReceiver = {
    receive: (input: { peerId: PeerId; message: PeerMessage }) => void;
    hostConnected: (peerId: PeerId) => void;
    /** The receiver decides when the departed host is removed. */
    hostLost: (removeHost: () => void) => void;
};

/** Host-local record of the project snapshot taken before admitting a peer. */
export type PeerPreJoinBackupRecord =
    | { status: 'captured'; backupId: string; capturedAt: number }
    | { status: 'unavailable'; reason: string };

export type InstalledSessionOwner = {
    retired: boolean;
    peerManager: PeerConnectionManager | null;
    automergeSync: AutomergeSync | null;
    assetTransfer: AssetTransfer | null;
    cleanupProjectionBridge: (() => void) | null;
    unsubscribeAssetAliases: (() => void) | null;
    resolvingAssetAliasKeys: Set<string>;
    synchronizeAssetOwner: ((nextOwnerId: string) => ReturnType<AssetTransfer['prepareDurableOwnerRebind']>) | null;
    /** Peers disconnected for having a separately created project open. */
    refusedPeerIds: Set<PeerId>;
    /** Peers explicitly removed by the host during this session. */
    revokedPeerIds: Set<PeerId>;
    /** Invite slot IDs whose admitted peer was removed by the host. */
    revokedPendingInviteIds: Set<PeerId>;
    /** Maps each admitted peer ID to the pending invite ID used to admit them. */
    peerInviteIds: Map<PeerId, PeerId>;
    /** Host-local snapshots taken before admitting each peer. */
    peerPreJoinBackups: Map<PeerId, PeerPreJoinBackupRecord>;
    /** Set while a joiner is still receiving the host's project. */
    receiver: SessionReceiver | null;
};

export type SessionState = {
    peerManager: PeerConnectionManager | null;
    automergeSync: AutomergeSync | null;
    assetTransfer: AssetTransfer | null;
    cleanupProjectionBridge: (() => void) | null;
    playheadBroadcastInterval: ReturnType<typeof setInterval> | null;
    /** Host-assigned peer slot ID for the in-flight invite, if any. */
    pendingInviteId: PeerId | null;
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
    synchronizeAssetOwner: ((nextOwnerId: string) => ReturnType<AssetTransfer['prepareDurableOwnerRebind']>) | null;
    assetOwnershipTask: Promise<void>;
};

export type RetainedSessionTeardown = {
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

/** Owner identity and liveness checks shared by the session owners. */
export type SessionOwnerLiveness = {
    capture(): InstalledSessionOwner | null;
    isInstalled(owner: InstalledSessionOwner | null): owner is InstalledSessionOwner;
    canWrite(owner: InstalledSessionOwner | null): owner is InstalledSessionOwner;
};

/** Session-management ports the runtime composition uses without importing the runtime entry. */
export type SessionRuntimeLifecycle = {
    install(owner: InstalledSessionOwner): void;
    cleanup(owner: InstalledSessionOwner | null): boolean;
    settleRetainedTeardown(): Promise<void>;
    onRemovedByHost(owner: InstalledSessionOwner): Promise<void>;
};

export type InitializeSessionRuntimeOptions = {
    handoffSourceOwnerIds?: readonly string[];
    rebindToSynchronizedOwner?: boolean;
};
