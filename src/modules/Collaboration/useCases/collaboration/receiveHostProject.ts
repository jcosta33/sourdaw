import { type Doc, save } from '@automerge/automerge';

import { logger } from '#/infra/logger/appLogger';
import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import {
    getCrdtDoc,
    readDocumentOrigins,
    sanitizeIncomingCrdtDocument,
    DOC_PREFIX_ROOT,
} from '#/modules/CrdtDocument/useCases';
import { projectStore, readSettledProjectId } from '#/modules/Project/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type PeerId, type PeerMessage } from '../../models/CollaborationTypes';
import { collaborationAssetOwnership } from '../../ports/collaborationAssetOwner';
import { sharedProjectOpening } from '../../ports/sharedProjectOpener';
import { collaborationStore } from '../../stores/collaborationStore';

import { createHostProjectHolding } from './hostProjectHolding';
import { joinAttemptAuthority } from './joinAttemptAuthority';
import { sessionRuntimePrimitives as runtime } from './sessionManagement';

import type { SessionReceiver } from './sessionContracts';

/** Claims nothing about the open project, because opening can fail after the switch. */
const COULD_NOT_OPEN_MESSAGE = 'Could not open the shared project.';
const COULD_NOT_START_MESSAGE = 'Could not join: the session could not be started.';
const HOST_LOST_WHILE_RECEIVING_MESSAGE =
    'Could not join: the connection to the host was lost. Your project was not changed.';
/** The open project may already have been replaced, so nothing is claimed about it. */
const HOST_LOST_WHILE_OPENING_MESSAGE = 'Could not join: the connection to the host was lost.';

type SessionOwner = NonNullable<ReturnType<typeof runtime.captureOwner>>;

function haveSameOrigins(left: Doc<unknown>, right: Doc<unknown>): boolean {
    const leftOrigins = readDocumentOrigins(left);
    const rightOrigins = readDocumentOrigins(right);
    return (
        leftOrigins.length === rightOrigins.length &&
        leftOrigins.every((origin, index) => origin === rightOrigins[index])
    );
}

function readProjectId(document: Doc<unknown>): string | undefined {
    return readSettledProjectId((document as Doc<Record<string, unknown>>).projectMeta);
}

/**
 * Whether two roots are copies of one project. A duplicate, or two projects
 * made from one document, share their first change and differ in project ID.
 */
function areCopiesOfOneProject(open: Doc<unknown>, received: Doc<unknown>): boolean {
    return haveSameOrigins(open, received) && readProjectId(open) === readProjectId(received);
}

/** Whether the open project is still the one that was received. */
function isOpenProject(received: Doc<unknown>): boolean {
    const open = getCrdtDoc(DOC_PREFIX_ROOT);
    return open ? areCopiesOfOneProject(open, received) : false;
}

/** What opening the host's project did with the project that was open. */
type OpenedShared = { ownProjectSaved: boolean };

/**
 * `going-live` starts when go-live is asked for. A host lost from then on does
 * not end the join: its removal waits until what it sent has been applied.
 */
type JoinPhase = 'receiving' | 'opening' | 'going-live' | { removeDepartedHost: () => void } | 'live' | 'ended';

function hostLostMessage(phase: JoinPhase): string {
    if (phase === 'receiving') {
        return HOST_LOST_WHILE_RECEIVING_MESSAGE;
    }
    return HOST_LOST_WHILE_OPENING_MESSAGE;
}

function announceOpenedProject({ ownProjectSaved }: OpenedShared): void {
    const entered = `You are now in "${projectStore.value?.name ?? ''}".`;
    notifyUser(ownProjectSaved ? `${entered} Your own project was saved and is in Recent.` : entered, 'info');
}

type HostProjectJoin = {
    readonly owner: SessionOwner;
    readonly hostPeerId: PeerId;
    readonly joinAttempt: number;
    readonly holding: ReturnType<typeof createHostProjectHolding>;
    /** Everything the holding document does not take, in arrival order. */
    readonly kept: { peerId: PeerId; message: PeerMessage }[];
    phase: JoinPhase;
    /** Reported while the opener is in flight, and acted on once it settles. */
    departedWhileOpening: (() => void) | null;
};

function isCurrent({ joinAttempt, owner }: HostProjectJoin): boolean {
    return joinAttemptAuthority.isCurrent(joinAttempt) && runtime.canWrite(owner);
}

/** Openers still replacing the open project, so a superseding join settles after them. */
const pendingSharedOpenings = new Set<Promise<void>>();

function trackSharedOpening(operation: Promise<OpenedShared | null>): Promise<OpenedShared | null> {
    const settled = operation.then(
        () => undefined,
        () => undefined
    );
    pendingSharedOpenings.add(settled);
    void settled.then(() => pendingSharedOpenings.delete(settled));
    return operation;
}

async function waitForPendingSharedOpenings(): Promise<void> {
    // Let a join admitted in this turn register its opener before checking.
    await Promise.resolve();
    while (pendingSharedOpenings.size > 0) {
        await Promise.all([...pendingSharedOpenings]);
    }
}

/** Leave a join that will not go live. Does nothing once something newer owns the session. */
async function endJoin(join: HostProjectJoin, reason: string | null, { notify }: { notify: boolean }): Promise<void> {
    await runtime.runLifecycle(async () => {
        if (!isCurrent(join)) {
            return;
        }
        join.phase = 'ended';
        const peerManager = join.owner.peerManager;
        const localPeerId = collaborationStore.value?.localPeerId ?? '';
        if (peerManager) {
            await Promise.all(
                peerManager.getConnectedPeerIds().map((peerId) =>
                    peerManager
                        .sendCrdtSyncBuffered({ peerId, message: { type: 'peer-leave', peerId: localPeerId } })
                        .catch((error: unknown) => {
                            logger.warn('[Collaboration] Failed to tell a peer the join ended:', error);
                        })
                )
            );
        }
        runtime.cleanup(join.owner);
        collaborationStore.set({
            isEnabled: false,
            sessionId: null,
            localPeerId: null,
            localName: '',
            localColor: '',
            isHost: false,
            peers: [],
            connectionStatus: reason === null ? 'disconnected' : 'error',
            error: reason,
            quarantinedPeerIds: [],
        });
        if (reason !== null && notify) {
            notifyUser(reason, 'error');
        }
        await runtime.settleRetainedTeardown();
    });
}

/** The opener settled with the host already gone: remove it and end without going live. */
async function endJoinAfterHostLoss(join: HostProjectJoin): Promise<void> {
    if (!isCurrent(join)) {
        return;
    }
    const removeHost = join.departedWhileOpening;
    join.departedWhileOpening = null;
    removeHost?.();
    await endJoin(join, HOST_LOST_WHILE_OPENING_MESSAGE, { notify: true });
}

function departedHostRemoval({ phase }: HostProjectJoin): (() => void) | null {
    return typeof phase === 'object' ? phase.removeDepartedHost : null;
}

async function startLiveSession(join: HostProjectJoin): Promise<void> {
    if (!isCurrent(join)) {
        return;
    }
    const { owner, hostPeerId } = join;
    const automergeSync = runtime.startSubsystems(owner, collaborationAssetOwnership.getOwnerId());
    const { document, syncState } = join.holding.read();
    automergeSync.adoptPeer({ peerId: hostPeerId, syncState, receivedRoot: document });
    await runtime.startBranchSync(false);
    if (!isCurrent(join)) {
        return;
    }
    const removeDepartedHost = departedHostRemoval(join);
    join.phase = 'live';
    owner.receiver = null;
    // Applied while a departed host is still listed, so they count as the host's.
    for (const delivery of join.kept.splice(0)) {
        runtime.handlePeerMessage(owner, delivery);
    }
    if (removeDepartedHost) {
        removeDepartedHost();
        runtime.endSessionAfterHostDeparture();
        return;
    }
    runtime.startPlayheadBroadcast();
    const hostConnected = owner.peerManager?.getConnectedPeerIds().includes(hostPeerId) ?? false;
    collaborationStore.update((state) =>
        state ? { ...state, connectionStatus: hostConnected ? 'connected' : 'disconnected' } : state
    );
}

/**
 * Say that the open project was replaced, however the join ends. Runs inside
 * the go-live lifecycle step, so a Leave queued behind it speaks second.
 */
function reportOpenedProject(shared: OpenedShared, received: Doc<unknown>): void {
    if (!isOpenProject(received)) {
        return;
    }
    const session = collaborationStore.value;
    if (session?.isEnabled === true && session.isHost === false) {
        runtime.state.openedSharedProject = shared;
    }
    announceOpenedProject(shared);
}

/** `shared` is `null` when the open project was not replaced. */
function goLive(join: HostProjectJoin, shared: OpenedShared | null, received: Doc<unknown>): Promise<void> {
    join.phase = 'going-live';
    return runtime.runLifecycle(async () => {
        try {
            await startLiveSession(join);
        } finally {
            if (shared) {
                reportOpenedProject(shared, received);
            }
        }
    });
}

/** Replace the open project with the host's. Returns `null` when there is nothing to go live with. */
async function openHostProject(join: HostProjectJoin, received: Doc<unknown>): Promise<OpenedShared | null> {
    const outcome = await sharedProjectOpening.openSharedProject({
        document: save(sanitizeIncomingCrdtDocument(received)),
        shouldContinue: () => isCurrent(join) && join.departedWhileOpening === null,
    });
    if (join.departedWhileOpening !== null && isCurrent(join)) {
        if ((outcome === 'opened' || outcome === 'opened-without-saving') && isOpenProject(received)) {
            reportOpenedProject({ ownProjectSaved: outcome === 'opened' }, received);
        }
        await endJoinAfterHostLoss(join);
        return null;
    }
    if (outcome === 'stayed' || outcome === 'superseded') {
        await endJoin(join, null, { notify: false });
        return null;
    }
    if (outcome === 'failed') {
        // The opener has already told the user; only the panel still needs it.
        await endJoin(join, COULD_NOT_OPEN_MESSAGE, { notify: false });
        return null;
    }
    if (!isOpenProject(received)) {
        logger.warn('[Collaboration] The opened project is not the one the host sent');
        await endJoin(join, COULD_NOT_OPEN_MESSAGE, { notify: true });
        return null;
    }
    return { ownProjectSaved: outcome === 'opened' };
}

/** Act on the host's complete root: merge it or open it, then go live. */
async function settle(join: HostProjectJoin): Promise<void> {
    flushAutomergeStorageWrites();
    await waitForPendingSharedOpenings();
    if (join.departedWhileOpening !== null && isCurrent(join)) {
        await endJoinAfterHostLoss(join);
        return;
    }
    const received = join.holding.read().document;
    const open = getCrdtDoc(DOC_PREFIX_ROOT);
    const isRejoin = open !== undefined && areCopiesOfOneProject(open, received);
    let shared: OpenedShared | null = null;
    if (!isRejoin) {
        shared = await trackSharedOpening(openHostProject(join, received));
        if (!shared) {
            return;
        }
    }
    try {
        await goLive(join, shared, received);
    } catch (error) {
        logger.warn('[Collaboration] Failed to start the joined session:', error);
        await endJoin(join, COULD_NOT_START_MESSAGE, { notify: true });
    }
}

function reportSettleFailure(error: unknown): void {
    logger.warn('[Collaboration] Failed to end the join:', error);
}

function receiveDelivery(join: HostProjectJoin, { peerId, message }: { peerId: PeerId; message: PeerMessage }): void {
    if (message.type !== 'crdt-sync') {
        return;
    }
    if (join.phase !== 'receiving' || peerId !== join.hostPeerId || message.docId !== DOC_PREFIX_ROOT) {
        join.kept.push({ peerId, message });
        return;
    }
    join.holding.receive(message.data);
    if (!join.holding.isComplete()) {
        return;
    }
    join.phase = 'opening';
    void settle(join)
        .catch(async (error: unknown) => {
            logger.warn('[Collaboration] Failed to open the shared project:', error);
            await endJoin(join, COULD_NOT_OPEN_MESSAGE, { notify: true });
        })
        .catch(reportSettleFailure);
}

function hostConnected(join: HostProjectJoin, peerId: PeerId): void {
    if (peerId === join.hostPeerId && join.phase === 'receiving') {
        join.holding.start();
    }
}

function hostLost(join: HostProjectJoin, removeHost: () => void): void {
    if (join.phase === 'going-live') {
        join.phase = { removeDepartedHost: removeHost };
        return;
    }
    if (typeof join.phase === 'object') {
        return;
    }
    if (join.phase === 'opening') {
        join.departedWhileOpening ??= removeHost;
        return;
    }
    removeHost();
    if (join.phase === 'live' || join.phase === 'ended') {
        return;
    }
    const message = hostLostMessage(join.phase);
    void endJoin(join, message, { notify: true }).catch(reportSettleFailure);
}

/**
 * Carry a joiner from its first connection to a live session. The host's root
 * is received apart from the open project. A copy of the open project is merged
 * into it; any other project is opened in its place. Only then does anything
 * of the open project reach the host.
 */
export function receiveHostProject({
    owner,
    hostPeerId,
    joinAttempt,
}: {
    owner: SessionOwner;
    hostPeerId: PeerId;
    joinAttempt: number;
}): SessionReceiver {
    const join: HostProjectJoin = {
        owner,
        hostPeerId,
        joinAttempt,
        holding: createHostProjectHolding((message) =>
            owner.peerManager?.sendCrdtSync({ peerId: hostPeerId, message })
        ),
        kept: [],
        phase: 'receiving',
        departedWhileOpening: null,
    };
    return {
        receive: (delivery) => receiveDelivery(join, delivery),
        hostConnected: (peerId) => hostConnected(join, peerId),
        hostLost: (removeHost) => hostLost(join, removeHost),
    };
}
