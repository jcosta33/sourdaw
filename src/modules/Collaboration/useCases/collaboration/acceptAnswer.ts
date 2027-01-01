import { notifyUser } from '#/utils/Notification/notifyUser';

import { createCollaborationError } from '../../errors/CollaborationError';
import { type SignalingMessage, JOIN_VERSION, sanitizePeerName } from '../../models/CollaborationTypes';
import { preJoinBackup, type PreJoinBackupCaptureResult } from '../../ports/preJoinBackupPort';
import { collaborationStore } from '../../stores/collaborationStore';
import { type CollaborationPeer } from '../collaborationQueries';

import { clearCollaborationFailure } from './clearCollaborationFailure';
import { joinAttemptAuthority } from './joinAttemptAuthority';
import { recordCollaborationFailure } from './recordCollaborationFailure';
import { sessionRuntimePrimitives as runtime } from './sessionManagement';

function createSupersededOperationError(): Error {
    return createCollaborationError('Answer acceptance was superseded by a newer session');
}

/**
 * Pins a surfaced failure to the accept attempt that is still live.
 *
 * The panel's accept button carries no in-flight guard, so a double-click runs
 * two `acceptAnswer` calls against the same pending peer. The first applies the
 * remote description and connects the joiner; the second then rejects, because
 * the peer connection has already left the signaling state that accepts an
 * answer. Reporting that rejection would tell the host the join failed while
 * the joiner is connected, so only an attempt that is still current when it
 * fails may write the error row. Beginning a newer attempt retires every older
 * attempt, while a successful settlement retires only itself when it remains
 * current. The rejection still reaches the caller either way — this gates the
 * store write, not the throw.
 *
 * Mirrors `joinAttemptAuthority`, which gates `joinSession`'s failure write the
 * same way; that one is shared because session lifecycle use cases invalidate
 * it, while accept attempts are only ever superseded from here.
 */
let currentAcceptAttempt = 0;

const acceptAttemptAuthority = {
    begin(): number {
        currentAcceptAttempt += 1;
        return currentAcceptAttempt;
    },
    settle(attempt: number): void {
        if (attempt === currentAcceptAttempt) {
            currentAcceptAttempt += 1;
        }
    },
    isCurrent(attempt: number): boolean {
        return attempt === currentAcceptAttempt;
    },
};

type PeerManager = NonNullable<typeof runtime.state.peerManager>;
type PendingPeer = ReturnType<PeerManager['getPeer']>;
type ActiveAcceptance = {
    token: symbol;
    pendingId: string;
    peer: NonNullable<PendingPeer>;
    confirmedPeerId: string | null;
};

const activeAcceptances = new Map<PeerManager, Map<string, ActiveAcceptance>>();

function getActiveAcceptance(peerManager: PeerManager, pendingId: string): ActiveAcceptance | undefined {
    return activeAcceptances.get(peerManager)?.get(pendingId);
}

function admitAcceptance(
    peerManager: PeerManager,
    pendingId: string,
    peer: NonNullable<PendingPeer>
): ActiveAcceptance {
    const activeAcceptance: ActiveAcceptance = {
        token: Symbol('active acceptance'),
        pendingId,
        peer,
        confirmedPeerId: null,
    };
    const acceptances = activeAcceptances.get(peerManager) ?? new Map<string, ActiveAcceptance>();
    acceptances.set(pendingId, activeAcceptance);
    activeAcceptances.set(peerManager, acceptances);
    return activeAcceptance;
}

function releaseAcceptance(peerManager: PeerManager | null, activeAcceptance: ActiveAcceptance | undefined): void {
    if (!peerManager || !activeAcceptance) {
        return;
    }
    const acceptances = activeAcceptances.get(peerManager);
    if (acceptances?.get(activeAcceptance.pendingId)?.token !== activeAcceptance.token) {
        return;
    }
    acceptances.delete(activeAcceptance.pendingId);
    if (acceptances.size === 0) {
        activeAcceptances.delete(peerManager);
    }
}

function getPendingPeer(peerManager: PeerManager | null, pendingId: string | null): PendingPeer {
    if (!peerManager || !pendingId) {
        return undefined;
    }
    return peerManager.getPeer(pendingId);
}

function requirePendingAcceptance(
    peerManager: PeerManager | null,
    pendingId: string | null,
    peer: PendingPeer
): { peerManager: PeerManager; pendingId: string; peer: NonNullable<PendingPeer> } {
    if (!peerManager) {
        throw createCollaborationError('No active session');
    }
    if (!pendingId || !peer) {
        throw createCollaborationError('No pending peer connection matches this answer — the invite may have expired');
    }
    return { peerManager, pendingId, peer };
}

function isCurrentSession(
    owner: ReturnType<typeof runtime.captureOwner>,
    requestWitness: ReturnType<typeof joinAttemptAuthority.capture>,
    peerManager: PeerManager | null
): boolean {
    if (!joinAttemptAuthority.isCurrent(requestWitness) || runtime.state.peerManager !== peerManager) {
        return false;
    }
    return owner === null ? runtime.captureOwner() === null : runtime.canWrite(owner);
}

function matchesOriginalPendingPeer(answer: SignalingMessage, originalPendingId: string): boolean {
    return originalPendingId === answer.pendingPeerId;
}

function isPeerMapped(peerManager: PeerManager | null, peerId: string | null, pendingPeer: PendingPeer): boolean {
    return peerId !== null && peerManager?.getPeer(peerId) === pendingPeer;
}

function removePeerIfMapped(peerManager: PeerManager, peerId: string | null, pendingPeer: PendingPeer): boolean {
    if (peerId === null || !isPeerMapped(peerManager, peerId, pendingPeer)) {
        return false;
    }
    peerManager.removePeer(peerId);
    return true;
}

function ownsActivePeer(peerManager: PeerManager, activeAcceptance: ActiveAcceptance): boolean {
    const peerId = activeAcceptance.confirmedPeerId ?? activeAcceptance.pendingId;
    return (
        getActiveAcceptance(peerManager, activeAcceptance.pendingId)?.token === activeAcceptance.token &&
        isPeerMapped(peerManager, peerId, activeAcceptance.peer)
    );
}

function appendAnsweredPeer(answer: SignalingMessage): void {
    collaborationStore.update((current) => {
        if (!current || current.peers.some((peer) => peer.id === answer.peerId)) {
            return current;
        }
        const joinerInfo: CollaborationPeer = {
            id: answer.peerId,
            // Answer payloads are sender-controlled — bound the joiner name
            // with the same limit every identity ingress uses.
            name: sanitizePeerName(answer.name),
            color: runtime.pickPeerColor([current.localColor, ...current.peers.map((peer) => peer.color)]),
            isHost: false,
            isConnected: false,
            lastSeen: Date.now(),
            latencyMs: null,
            syncHealth: current.quarantinedPeerIds.includes(answer.peerId) ? 'diverged' : 'converging',
        };
        return { ...current, peers: [...current.peers, joinerInfo] };
    });
}

async function decodeAnswer(answerString: string): Promise<Extract<SignalingMessage, { type: 'answer' }>> {
    let json: string;
    try {
        json = await runtime.decompressInvite(answerString);
    } catch {
        throw createCollaborationError('Invalid answer — must be a valid answer string');
    }
    let answer: SignalingMessage;
    try {
        answer = JSON.parse(json) as SignalingMessage;
    } catch {
        throw createCollaborationError('Invalid answer — must be a valid answer string');
    }
    if (answer.type !== 'answer') {
        throw createCollaborationError('Invalid answer');
    }
    return answer;
}

function conflictsWithLocalPeer(answer: SignalingMessage, state: typeof collaborationStore.value): boolean {
    return state?.localPeerId === answer.peerId;
}

function requireCurrentJoinVersion(answer: Extract<SignalingMessage, { type: 'answer' }>): void {
    // The answer is only cast after parsing, so the version is read as
    // unknown input. Refused before the rekey and the SDP, which leaves the
    // invite usable for an answer from an updated app.
    const joinVersion: unknown = answer.joinVersion;
    if (typeof joinVersion !== 'number' || joinVersion < JOIN_VERSION) {
        throw createCollaborationError(
            'This answer comes from an older version of Sourdaw that could overwrite your project. Ask them to update, then join again with the same invite.'
        );
    }
}

function rekeyPendingPeer(
    peerManager: PeerManager,
    answer: SignalingMessage,
    localPeerId: string | null | undefined
): boolean {
    return (
        answer.pendingPeerId === answer.peerId ||
        peerManager.rekeyPeer(answer.pendingPeerId, answer.peerId, localPeerId)
    );
}

function requireNotRevoked(
    owner: ReturnType<typeof runtime.captureOwner>,
    answer: Extract<SignalingMessage, { type: 'answer' }>
): void {
    if (!owner) {
        return;
    }
    if (owner.revokedPeerIds.has(answer.peerId) || owner.revokedPendingInviteIds.has(answer.pendingPeerId)) {
        throw createCollaborationError('This peer was removed from the session and cannot rejoin with the old invite.');
    }
}

function rekeyAdmittedPeer({
    peerManager,
    pendingId,
    pendingPeer,
    answer,
    state,
}: {
    peerManager: PeerManager;
    pendingId: string;
    pendingPeer: NonNullable<PendingPeer>;
    answer: Extract<SignalingMessage, { type: 'answer' }>;
    state: typeof collaborationStore.value;
}): { ok: true } | { ok: false; removedCurrentPeer: boolean } {
    if (conflictsWithLocalPeer(answer, state) || !rekeyPendingPeer(peerManager, answer, state?.localPeerId)) {
        return { ok: false, removedCurrentPeer: removePeerIfMapped(peerManager, pendingId, pendingPeer) };
    }
    return { ok: true };
}

function isAcceptanceSuperseded({
    owner,
    requestWitness,
    peerManager,
    removedCurrentPeer,
    activeAcceptance,
}: {
    owner: ReturnType<typeof runtime.captureOwner>;
    requestWitness: ReturnType<typeof joinAttemptAuthority.capture>;
    peerManager: PeerManager | null;
    removedCurrentPeer: boolean;
    activeAcceptance: ActiveAcceptance | undefined;
}): boolean {
    if (!isCurrentSession(owner, requestWitness, peerManager)) {
        return true;
    }
    return (
        !removedCurrentPeer &&
        activeAcceptance !== undefined &&
        (!peerManager || !ownsActivePeer(peerManager, activeAcceptance))
    );
}

function validateDecodedAnswer({
    owner,
    activePeerManager,
    activePendingId,
    admittedAcceptance,
    answer,
}: {
    owner: ReturnType<typeof runtime.captureOwner>;
    activePeerManager: PeerManager;
    activePendingId: string;
    admittedAcceptance: ActiveAcceptance;
    answer: Extract<SignalingMessage, { type: 'answer' }>;
}): void {
    if (!matchesOriginalPendingPeer(answer, activePendingId)) {
        throw createCollaborationError('No pending peer connection matches this answer — the invite may have expired');
    }
    if (!ownsActivePeer(activePeerManager, admittedAcceptance)) {
        throw createSupersededOperationError();
    }
    requireCurrentJoinVersion(answer);
    requireNotRevoked(owner, answer);
}

async function capturePreJoinSnapshot(): Promise<PreJoinBackupCaptureResult> {
    try {
        return await preJoinBackup.capturePreJoinBackup();
    } catch (error) {
        return {
            status: 'unavailable',
            reason: error instanceof Error ? error.message : String(error),
        };
    }
}

function recordPeerPreJoinBackup(
    owner: ReturnType<typeof runtime.captureOwner>,
    answer: Extract<SignalingMessage, { type: 'answer' }>,
    captureResult: PreJoinBackupCaptureResult
): void {
    if (captureResult.status === 'unconfigured') {
        return;
    }
    if (captureResult.status === 'captured') {
        if (owner) {
            owner.peerPreJoinBackups.set(answer.peerId, {
                status: 'captured',
                backupId: captureResult.backupId,
                capturedAt: captureResult.capturedAt,
            });
        } else {
            preJoinBackup.releasePreJoinBackupPin(captureResult.backupId);
        }
        return;
    }
    owner?.peerPreJoinBackups.set(answer.peerId, {
        status: 'unavailable',
        reason: captureResult.reason,
    });
    notifyUser(
        `Could not save a pre-join snapshot before ${sanitizePeerName(answer.name)} joined (${captureResult.reason}). If you remove them later, automatic pre-join recovery will not be available.`,
        'warning'
    );
}

async function finalizeAcceptedPeer({
    owner,
    activePendingId,
    activePendingPeer,
    answer,
    captureResult,
    isCurrentAcceptance,
    onOwnershipTransferred,
}: {
    owner: ReturnType<typeof runtime.captureOwner>;
    activePendingId: string;
    activePendingPeer: NonNullable<PendingPeer>;
    answer: Extract<SignalingMessage, { type: 'answer' }>;
    captureResult: PreJoinBackupCaptureResult;
    isCurrentAcceptance: () => boolean;
    onOwnershipTransferred: () => void;
}): Promise<void> {
    await activePendingPeer.acceptAnswer(answer.sdp);
    if (!isCurrentAcceptance()) {
        throw createSupersededOperationError();
    }
    if (runtime.state.pendingInviteId === activePendingId) {
        runtime.state.pendingInviteId = null;
    }

    onOwnershipTransferred();
    recordPeerPreJoinBackup(owner, answer, captureResult);
    appendAnsweredPeer(answer);
}

function admitConfirmedPeer({
    owner,
    peerManager,
    pendingId,
    pendingPeer,
    admittedAcceptance,
    answer,
}: {
    owner: ReturnType<typeof runtime.captureOwner>;
    peerManager: PeerManager;
    pendingId: string;
    pendingPeer: NonNullable<PendingPeer>;
    admittedAcceptance: ActiveAcceptance;
    answer: Extract<SignalingMessage, { type: 'answer' }>;
}): { ok: true } | { ok: false; removedCurrentPeer: boolean } {
    const rekeyResult = rekeyAdmittedPeer({
        peerManager,
        pendingId,
        pendingPeer,
        answer,
        state: collaborationStore.value,
    });
    if (!rekeyResult.ok) {
        return rekeyResult;
    }
    admittedAcceptance.confirmedPeerId = answer.peerId;
    owner?.peerInviteIds.set(answer.peerId, answer.pendingPeerId);
    if (!ownsActivePeer(peerManager, admittedAcceptance)) {
        throw createSupersededOperationError();
    }
    return { ok: true };
}

export async function acceptAnswer(answerString: string): Promise<void> {
    const owner = runtime.captureOwner();
    const requestWitness = joinAttemptAuthority.capture();
    const peerManager = runtime.state.peerManager;
    const originalPendingId = runtime.state.pendingInviteId;
    const pendingPeer = getPendingPeer(peerManager, originalPendingId);
    if (peerManager && originalPendingId && getActiveAcceptance(peerManager, originalPendingId)) {
        throw createSupersededOperationError();
    }
    clearCollaborationFailure();
    const acceptAttempt = acceptAttemptAuthority.begin();
    let removedCurrentPeer = false;
    let activeAcceptance: ActiveAcceptance | undefined;
    let capturedBackupId: string | null = null;
    try {
        const currentAcceptance = requirePendingAcceptance(peerManager, originalPendingId, pendingPeer);
        const activePeerManager = currentAcceptance.peerManager;
        const activePendingId = currentAcceptance.pendingId;
        const activePendingPeer = currentAcceptance.peer;

        const admittedAcceptance = admitAcceptance(activePeerManager, activePendingId, activePendingPeer);
        activeAcceptance = admittedAcceptance;
        const isCurrentAcceptance = () =>
            isCurrentSession(owner, requestWitness, activePeerManager) &&
            ownsActivePeer(activePeerManager, admittedAcceptance);
        const answer = await decodeAnswer(answerString);
        if (!isCurrentAcceptance()) {
            throw createSupersededOperationError();
        }
        validateDecodedAnswer({ owner, activePeerManager, activePendingId, admittedAcceptance, answer });

        const captureResult = await capturePreJoinSnapshot();
        if (captureResult.status === 'captured') {
            capturedBackupId = captureResult.backupId;
        }
        if (!isCurrentAcceptance()) {
            throw createSupersededOperationError();
        }

        const rekeyResult = admitConfirmedPeer({
            owner,
            peerManager: activePeerManager,
            pendingId: activePendingId,
            pendingPeer: activePendingPeer,
            admittedAcceptance,
            answer,
        });
        if (!rekeyResult.ok) {
            removedCurrentPeer = rekeyResult.removedCurrentPeer;
            throw createCollaborationError(
                'Invalid answer — peer ID is already in use by another session peer or the host'
            );
        }

        await finalizeAcceptedPeer({
            owner,
            activePendingId,
            activePendingPeer,
            answer,
            captureResult,
            isCurrentAcceptance,
            onOwnershipTransferred: () => {
                capturedBackupId = null;
            },
        });
        acceptAttemptAuthority.settle(acceptAttempt);
    } catch (error) {
        if (capturedBackupId !== null) {
            preJoinBackup.releasePreJoinBackupPin(capturedBackupId);
        }
        if (isAcceptanceSuperseded({ owner, requestWitness, peerManager, removedCurrentPeer, activeAcceptance })) {
            throw createSupersededOperationError();
        }
        if (acceptAttemptAuthority.isCurrent(acceptAttempt)) {
            recordCollaborationFailure(error);
        }
        throw error;
    } finally {
        releaseAcceptance(peerManager, activeAcceptance);
    }
}
