import { logger } from '#/infra/logger/appLogger';
import { branchStore, MAIN_BRANCH_ID } from '#/modules/CrdtDocument/stores';
import {
    beginBranchSession,
    createCrdtDoc,
    DOC_BRANCHES,
    endBranchSession,
    getCrdtDoc,
    hasCrdtDoc,
    mutateCrdtDoc,
    projectBranchSession,
    removeCrdtDoc,
    subscribeToCrdtChanges,
    waitForCrdtDocumentTransition,
} from '#/modules/CrdtDocument/useCases';
import { canonicalJson } from '#/utils/canonicalDigest';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    type BranchSessionEndOutcome,
    type BranchSessionHandle,
    type InstalledSessionOwner,
    type SessionOwnerLiveness,
    type SessionState,
} from './sessionContracts';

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
async function startBranchSync(
    installedOwner: InstalledSessionOwner | null,
    sessionState: SessionState,
    liveness: SessionOwnerLiveness,
    isHost: boolean
): Promise<void> {
    if (!liveness.canWrite(installedOwner)) {
        return;
    }
    const owner = installedOwner;
    const begun = await beginBranchSession();
    if (begun.status === 'refused') {
        // Another session owns the durable branch list — including one left
        // behind by a window that is still open. This session runs without
        // branch sync rather than projecting peer branches over a list it does
        // not own: the same degraded shape as a session owner that cannot write.
        logger.error(new Error(`[Collaboration] Branch sync is disabled for this session (${begun.reason})`));
        return;
    }
    if (!liveness.canWrite(owner)) {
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

    sessionState.unsubscribeBranchStore = subscribeBranchMirror(owner, sessionState, liveness);
    sessionState.unsubscribeAutomergeChanges = subscribeBranchProjection(owner, sessionState, liveness, begun.handle);
}

function stopBranchSubscriptions(sessionState: SessionState): void {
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
function subscribeBranchMirror(
    owner: InstalledSessionOwner | null,
    sessionState: SessionState,
    liveness: SessionOwnerLiveness
): () => void {
    return branchStore.subscribe((state) => {
        if (!liveness.canWrite(owner)) {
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
            if (!liveness.canWrite(owner)) {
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
            if (outcome === 'committed' && liveness.canWrite(owner)) {
                writeBranchMetadata();
            }
            return undefined;
        });
    });
}

/** Project incoming `__branches__` doc changes back into the branch list. */
function subscribeBranchProjection(
    owner: InstalledSessionOwner | null,
    sessionState: SessionState,
    liveness: SessionOwnerLiveness,
    handle: BranchSessionHandle
): () => void {
    return subscribeToCrdtChanges((docId) => {
        if (!liveness.canWrite(owner)) {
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
                stopBranchSubscriptions(sessionState);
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
function stopBranchSync(sessionState: SessionState): Promise<BranchSessionEndOutcome> | null {
    stopBranchSubscriptions(sessionState);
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

/** Branch metadata sync, its durable claim, and the user report for a failed restore. */
export const sessionBranchSync = {
    startBranchSync,
    stopBranchSync,
    subscribeBranchMirror,
    subscribeBranchProjection,
    stopBranchSubscriptions,
    reportBranchRestoreOutcome,
};
