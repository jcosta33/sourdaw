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
import { sessionRuntimePrimitives as runtime, type SessionReceiver } from './sessionManagement';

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
    return open ? haveSameOrigins(open, received) : false;
}

/** What opening the host's project did with the project that was open. */
type OpenedShared = { ownProjectSaved: boolean };

/**
 * `going-live` starts when go-live is asked for. A host lost from then on does
 * not end the join: its removal waits until what it sent has been applied.
 */
type JoinPhase = 'receiving' | 'opening' | 'going-live' | { removeDepartedHost: () => void } | 'live' | 'ended';

function announceOpenedProject({ ownProjectSaved }: OpenedShared): void {
    const entered = `You are now in "${projectStore.value?.name ?? ''}".`;
    notifyUser(ownProjectSaved ? `${entered} Your own project was saved and is in Recent.` : entered, 'info');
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
    const holding = createHostProjectHolding((message) =>
        owner.peerManager?.sendCrdtSync({ peerId: hostPeerId, message })
    );
    /** Everything the holding document does not take, in arrival order. */
    const kept: { peerId: PeerId; message: PeerMessage }[] = [];
    let phase: JoinPhase = 'receiving';

    function isCurrent(): boolean {
        return joinAttemptAuthority.isCurrent(joinAttempt) && runtime.canWrite(owner);
    }

    /** Leave a join that will not go live. Does nothing once something newer owns the session. */
    async function endJoin(reason: string | null, { notify }: { notify: boolean }): Promise<void> {
        await runtime.runLifecycle(async () => {
            if (!isCurrent()) {
                return;
            }
            phase = 'ended';
            const peerManager = owner.peerManager;
            const localPeerId = collaborationStore.value?.localPeerId ?? '';
            if (peerManager) {
                await Promise.all(
                    peerManager
                        .getConnectedPeerIds()
                        .map((peerId) =>
                            peerManager
                                .sendCrdtSyncBuffered({ peerId, message: { type: 'peer-leave', peerId: localPeerId } })
                                .catch(() => undefined)
                        )
                );
            }
            runtime.cleanup(owner);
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

    function departedHostRemoval(): (() => void) | null {
        return typeof phase === 'object' ? phase.removeDepartedHost : null;
    }

    async function startLiveSession(): Promise<void> {
        if (!isCurrent()) {
            return;
        }
        const automergeSync = runtime.startSubsystems(owner, collaborationAssetOwnership.getOwnerId());
        runtime.startPlayheadBroadcast();
        const { document, syncState } = holding.read();
        automergeSync.adoptPeer({ peerId: hostPeerId, syncState, receivedRoot: document });
        await runtime.startBranchSync(false);
        if (!isCurrent()) {
            return;
        }
        const removeDepartedHost = departedHostRemoval();
        phase = 'live';
        owner.receiver = null;
        // Applied while a departed host is still listed, so they count as the host's.
        for (const delivery of kept.splice(0)) {
            runtime.handlePeerMessage(owner, delivery);
        }
        if (removeDepartedHost) {
            removeDepartedHost();
            runtime.endSessionAfterHostDeparture();
            return;
        }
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
        if (isCurrent()) {
            runtime.state.openedSharedProject = shared;
        }
        announceOpenedProject(shared);
    }

    /** `shared` is `null` when the open project was not replaced. */
    function goLive(shared: OpenedShared | null, received: Doc<unknown>): Promise<void> {
        phase = 'going-live';
        return runtime.runLifecycle(async () => {
            try {
                await startLiveSession();
            } finally {
                if (shared) {
                    reportOpenedProject(shared, received);
                }
            }
        });
    }

    /** Replace the open project with the host's. Returns `null` when there is nothing to go live with. */
    async function openHostProject(received: Doc<unknown>): Promise<OpenedShared | null> {
        const outcome = await sharedProjectOpening.openSharedProject({
            document: save(sanitizeIncomingCrdtDocument(received)),
            shouldContinue: isCurrent,
        });
        if (outcome === 'stayed' || outcome === 'superseded') {
            await endJoin(null, { notify: false });
            return null;
        }
        if (outcome === 'failed') {
            // The opener has already told the user; only the panel still needs it.
            await endJoin(COULD_NOT_OPEN_MESSAGE, { notify: false });
            return null;
        }
        if (!isOpenProject(received)) {
            logger.warn('[Collaboration] The opened project is not the one the host sent');
            await endJoin(COULD_NOT_OPEN_MESSAGE, { notify: true });
            return null;
        }
        return { ownProjectSaved: outcome === 'opened' };
    }

    async function settle(): Promise<void> {
        flushAutomergeStorageWrites();
        const received = holding.read().document;
        const open = getCrdtDoc(DOC_PREFIX_ROOT);
        const isRejoin = open !== undefined && areCopiesOfOneProject(open, received);
        let shared: OpenedShared | null = null;
        if (!isRejoin) {
            shared = await openHostProject(received);
            if (!shared) {
                return;
            }
        }
        try {
            await goLive(shared, received);
        } catch (error) {
            logger.warn('[Collaboration] Failed to start the joined session:', error);
            await endJoin(COULD_NOT_START_MESSAGE, { notify: true });
        }
    }

    function reportSettleFailure(error: unknown): void {
        logger.warn('[Collaboration] Failed to end the join:', error);
    }

    return {
        receive({ peerId, message }) {
            if (message.type !== 'crdt-sync') {
                return;
            }
            if (phase !== 'receiving' || peerId !== hostPeerId || message.docId !== DOC_PREFIX_ROOT) {
                kept.push({ peerId, message });
                return;
            }
            holding.receive(message.data);
            if (!holding.isComplete()) {
                return;
            }
            phase = 'opening';
            void settle()
                .catch(async (error: unknown) => {
                    logger.warn('[Collaboration] Failed to open the shared project:', error);
                    await endJoin(COULD_NOT_OPEN_MESSAGE, { notify: true });
                })
                .catch(reportSettleFailure);
        },
        hostConnected(peerId) {
            if (peerId === hostPeerId && phase === 'receiving') {
                holding.start();
            }
        },
        hostLost(removeHost) {
            if (phase === 'going-live') {
                phase = { removeDepartedHost: removeHost };
                return;
            }
            if (typeof phase === 'object') {
                return;
            }
            removeHost();
            if (phase === 'live' || phase === 'ended') {
                return;
            }
            const message = phase === 'receiving' ? HOST_LOST_WHILE_RECEIVING_MESSAGE : HOST_LOST_WHILE_OPENING_MESSAGE;
            void endJoin(message, { notify: true }).catch(reportSettleFailure);
        },
    };
}
