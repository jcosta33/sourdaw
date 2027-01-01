import { getHeads } from '@automerge/automerge';

import { logger } from '#/infra/logger/appLogger';
import {
    DOC_PREFIX_ROOT,
    endBranchSession,
    getCrdtDoc,
    runCrdtPersistenceBarrier,
} from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { preJoinBackup } from '../../ports/preJoinBackupPort';
import { collaborationStore } from '../../stores/collaborationStore';

import { joinAttemptAuthority } from './joinAttemptAuthority';
import { sessionBranchSync } from './sessionBranchSync';
import {
    type BranchSessionEndOutcome,
    type InitializeSessionRuntimeOptions,
    type InstalledSessionOwner,
    type RetainedSessionTeardown,
    type SessionOwnerLiveness,
    type SessionRuntimeLifecycle,
    type SessionState,
} from './sessionContracts';
import { sessionIdentity } from './sessionIdentity';
import { sessionInviteCodec } from './sessionInviteCodec';
import { HOST_REMOVED_MESSAGE, sessionPeerRoster } from './sessionPeerRoster';
import { sessionPresence } from './sessionPresence';
import { sessionRuntimeComposition } from './sessionRuntimeComposition';

import type { PeerId, PeerMessage } from '../../models/CollaborationTypes';

/** Outcomes that leave the session record durable, so a retry can still finish it. */
const RETRYABLE_BRANCH_SESSION_END: readonly BranchSessionEndOutcome[] = [
    'write-failed',
    'storage-unavailable',
    'lock-unavailable',
];

let installedSessionOwner: InstalledSessionOwner | null = null;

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
 * Coalesce all collaboration-session mutables into one holder so the session
 * lives behind a single named handle and individual bindings can't be
 * reassigned from outside this module.
 *
 * Note on HMR: the holder-object pattern doesn't by itself make HMR-safe;
 * what it buys is: (1) encapsulation, (2) a single place to reset on
 * startSession/endSession, (3) no external mutation surface. A true
 * HMR-safe collaboration session needs externally-persistent state tied to
 * the WebRTC connection.
 */
const sessionState: SessionState = {
    peerManager: null,
    automergeSync: null,
    assetTransfer: null,
    cleanupProjectionBridge: null,
    playheadBroadcastInterval: null,
    pendingInviteId: null,
    branchSession: null,
    unsubscribeBranchStore: null,
    unsubscribeAutomergeChanges: null,
    lastProjectedBranchesJson: null,
    projectingBranchesJson: [],
    sessionEndedByHostDeparture: false,
    openedSharedProject: null,
    synchronizeAssetOwner: null,
    assetOwnershipTask: Promise.resolve(),
};

function releaseSessionPreJoinBackupPins(owner: InstalledSessionOwner): void {
    for (const entry of owner.peerPreJoinBackups.values()) {
        if (entry.status === 'captured') {
            preJoinBackup.releasePreJoinBackupPin(entry.backupId);
        }
    }
    owner.peerPreJoinBackups.clear();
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
        sessionState.openedSharedProject = null;
        return true;
    }
    retireSessionOwner(targetOwner);
    targetOwner.receiver = null;
    releaseSessionPreJoinBackupPins(targetOwner);
    sessionState.openedSharedProject = null;
    sessionState.synchronizeAssetOwner = null;
    sessionState.pendingInviteId = null;
    sessionState.sessionEndedByHostDeparture = false;
    sessionPresence.stopPlayheadBroadcast(sessionState);
    // Captured before the stop clears it: an unfinished restore is retried
    // against this handle long after the session state has been reset.
    const branchSession = sessionState.branchSession;
    const branchRestore = sessionBranchSync.stopBranchSync(sessionState);
    sessionPeerRoster.clearPeerCleanupTimers();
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

    // Reporting must not be able to unwind teardown: a throw from `notifyUser`
    // must not skip `automergeSync.stop()`, the peer cleanup timers,
    // `cleanupProjectionBridge` and `closeAll()`, leaving the user connected to
    // live peers. Nothing that only talks to the user runs before the session
    // is actually torn down.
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
            // exactly the overwrite this protocol exists to prevent.
            logger.warn(
                '[Collaboration] The branch list was taken over while this session held it; the pre-session list was not restored.'
            );
            retained.branchSession = null;
        } else if (retained.branchRestoreOutcome !== null && retained.branchRestoreOutcome !== 'restored') {
            try {
                sessionBranchSync.reportBranchRestoreOutcome(retained.branchRestoreOutcome);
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

const sessionOwnerLiveness: SessionOwnerLiveness = {
    capture: captureInstalledSessionOwner,
    isInstalled: isInstalledSessionOwner,
    canWrite: canSessionOwnerWrite,
};

const sessionRuntimeLifecycle: SessionRuntimeLifecycle = {
    install: (owner) => {
        installedSessionOwner = owner;
    },
    cleanup: (owner) => cleanupSubsystems(owner),
    settleRetainedTeardown: () => settleRetainedSessionTeardown(),
    onRemovedByHost: (owner) => endSessionAfterHostRemoval(owner),
};

async function endSessionAfterHostRemoval(targetOwner: InstalledSessionOwner): Promise<void> {
    return runSessionLifecycle(async () => {
        if (installedSessionOwner !== targetOwner) {
            return;
        }
        joinAttemptAuthority.invalidate();
        const requestWitness = joinAttemptAuthority.capture();
        retireSessionOwner(targetOwner);
        closeCapturedSessionTransport(targetOwner);
        const removedCurrent = cleanupSubsystems(targetOwner, requestWitness, { closeTransport: false });
        if (removedCurrent) {
            collaborationStore.set({
                isEnabled: false,
                sessionId: null,
                localPeerId: null,
                localName: '',
                localColor: '',
                isHost: false,
                peers: [],
                connectionStatus: 'disconnected',
                error: HOST_REMOVED_MESSAGE,
                quarantinedPeerIds: [],
            });
            try {
                notifyUser(HOST_REMOVED_MESSAGE, 'info');
            } catch (error) {
                logger.warn('[Collaboration] Failed to notify user of host removal:', error);
            }
        }
        await settleRetainedSessionTeardown();
    });
}

const sessionRuntimeContext = {
    state: sessionState,
    liveness: sessionOwnerLiveness,
    lifecycle: sessionRuntimeLifecycle,
};

/** Shared state and runtime primitives used by the focused use cases. */
export const sessionRuntimePrimitives = {
    state: sessionState,
    presenceListeners: sessionPresence.listeners,
    initialize: (assetOwnerId: string, options?: InitializeSessionRuntimeOptions) =>
        sessionRuntimeComposition.initializeSessionRuntime(assetOwnerId, sessionRuntimeContext, options),
    initializeReceiving: () => sessionRuntimeComposition.initializeReceivingRuntime(sessionRuntimeContext),
    startSubsystems: (owner: InstalledSessionOwner, assetOwnerId: string) =>
        sessionRuntimeComposition.startSessionSubsystems(sessionRuntimeContext, owner, assetOwnerId),
    handlePeerMessage: (owner: InstalledSessionOwner, input: { peerId: PeerId; message: PeerMessage }) =>
        sessionPeerRoster.handlePeerMessage(owner, sessionState, input, sessionRuntimeLifecycle.onRemovedByHost),
    removePeer: sessionPeerRoster.removePeer,
    cancelPeerCleanupTimer: sessionPeerRoster.cancelPeerCleanupTimer,
    captureOwner: captureInstalledSessionOwner,
    isInstalled: isInstalledSessionOwner,
    canWrite: canSessionOwnerWrite,
    retire: retireSessionOwner,
    cleanup: cleanupSubsystems,
    closeTransport: closeCapturedSessionTransport,
    settleRetainedTeardown: settleRetainedSessionTeardown,
    runLifecycle: runSessionLifecycle,
    startBranchSync: (isHost: boolean) =>
        sessionBranchSync.startBranchSync(sessionOwnerLiveness.capture(), sessionState, sessionOwnerLiveness, isHost),
    startPlayheadBroadcast: () =>
        sessionPresence.startPlayheadBroadcast(sessionOwnerLiveness.capture(), sessionState, sessionOwnerLiveness),
    endSessionAfterHostDeparture: () => sessionPeerRoster.endSessionAfterHostDeparture(sessionState),
    generatePeerId: sessionIdentity.generatePeerId,
    generateSessionId: sessionIdentity.generateSessionId,
    pickPeerColor: sessionIdentity.pickPeerColor,
    compressInvite: sessionInviteCodec.compressInvite,
    decompressInvite: sessionInviteCodec.decompressInvite,
    flushAssetOwnership: () => sessionState.assetOwnershipTask,
};
