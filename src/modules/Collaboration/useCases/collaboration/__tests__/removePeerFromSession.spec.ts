import {
    type Doc,
    change,
    clone,
    generateSyncMessage,
    init,
    initSyncState,
    receiveSyncMessage,
} from '@automerge/automerge';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createCrdtDoc,
    getCrdtDoc,
    removeCrdtDoc,
    replaceCrdtDocInLineage,
    runCrdtPersistenceBarrier,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { base64ToBytes, bytesToBase64 } from '#/utils/base64';

import { JOIN_VERSION, type PeerId, type PeerMessage, type PresenceDelta } from '../../../models/CollaborationTypes';
import { DOC_ID_ASSET } from '../../../models/SyncChannelConstants';
import { configurePreJoinBackupPort } from '../../../ports/preJoinBackupPort';
import { collaborationStore } from '../../../stores/collaborationStore';
import { preJoinRecoveryStore } from '../../../stores/preJoinRecoveryStore';
import { installFakeDurableAssetIndexedDb } from '../../__tests__/fakeDurableAssetIndexedDb';
import { AssetReceivePath } from '../../assetTransfer/receivePath';
import { acceptAnswer } from '../acceptAnswer';
import { createSession } from '../createSession';
import { generateInvite } from '../generateInvite';
import { joinSession } from '../joinSession';
import { leaveSession } from '../leaveSession';
import { onPresence } from '../onPresence';
import { removePeerFromSession } from '../removePeerFromSession';
import { sessionRuntimePrimitives } from '../sessionManagement';
import { HOST_REMOVED_MESSAGE } from '../sessionPeerRoster';

type PeerCallbacks = {
    onMessage: (input: { peerId: PeerId; message: PeerMessage }) => void;
    onConnected: (peerId: PeerId) => void;
    onDisconnected: (peerId: PeerId) => void;
    onSendError?: (input: { peerId: PeerId; error: unknown }) => void;
};

type FakePeerEntry = {
    peerId: PeerId;
    acceptAnswer: ReturnType<typeof vi.fn<(sdp: string) => Promise<void>>>;
    createOffer: ReturnType<typeof vi.fn<() => Promise<string>>>;
    acceptOffer: ReturnType<typeof vi.fn<(offerSdp: string) => Promise<string>>>;
};

type MockPeerManagerRecord = {
    callbacks: PeerCallbacks;
    peers: Map<PeerId, FakePeerEntry>;
    connectedPeerIds: Set<PeerId>;
    sent: { peerId: PeerId; message: PeerMessage }[];
    createPeer: ReturnType<typeof vi.fn<(peerId: PeerId) => FakePeerEntry>>;
    removePeer: ReturnType<typeof vi.fn<(peerId: PeerId) => void>>;
    closeAll: ReturnType<typeof vi.fn<() => void>>;
    sendCrdtSyncImpl: (input: { peerId: PeerId; message: PeerMessage }) => Promise<void>;
    sendCrdtSyncBufferedImpl: (input: { peerId: PeerId; message: PeerMessage }) => Promise<void>;
};

const wire = vi.hoisted(() => ({
    managers: [] as MockPeerManagerRecord[],
    barrierHold: null as PromiseWithResolvers<void> | null,
    barrierEntered: null as PromiseWithResolvers<void> | null,
    barrierRejectWith: null as Error | null,
}));

const notifyUserMock = vi.hoisted(() => vi.fn());

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: notifyUserMock,
}));

vi.mock('../../../ports/collaborationAssetOwner', () => ({
    collaborationAssetOwnership: { getOwnerId: () => 'project:remove-peer-test' },
}));

vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    setupProjectionBridge: vi.fn(() => () => undefined),
    persistCrdtProject: vi.fn().mockResolvedValue(undefined),
    runCrdtPersistenceBarrier: vi.fn(
        async (
            operation: (input: {
                persistCurrentProject: (expectedRootHeads?: readonly string[]) => Promise<unknown>;
            }) => Promise<void>
        ) => {
            if (wire.barrierEntered) {
                wire.barrierEntered.resolve();
                wire.barrierEntered = null;
            }
            if (wire.barrierHold) {
                await wire.barrierHold.promise;
            }
            if (wire.barrierRejectWith) {
                const failure = wire.barrierRejectWith;
                wire.barrierRejectWith = null;
                throw failure;
            }
            let result: unknown = { status: 'skipped', reason: 'operation-declined', durable: { write: 'none' } };
            await operation({
                persistCurrentProject: (expectedRootHeads) => {
                    const durable = { write: 'noop', authority: { epoch: 'test', revision: 1, rootLineage: 'main' } };
                    if (expectedRootHeads) {
                        result = {
                            status: 'settled',
                            mode: 'exact',
                            expectedRootHeads: [...expectedRootHeads],
                            durable,
                        };
                    } else {
                        result = { status: 'settled', mode: 'ordinary', durable };
                    }
                    return Promise.resolve(result);
                },
            });
            return result;
        }
    ),
    beginBranchSession: vi.fn().mockResolvedValue({ status: 'begun', handle: {} }),
    projectBranchSession: vi.fn().mockResolvedValue({ status: 'committed', revision: 1 }),
    endBranchSession: vi.fn().mockResolvedValue('restored'),
}));

vi.mock('../../../repositories/peerConnection', () => ({
    PeerConnectionManager: vi.fn().mockImplementation(function (callbacks: PeerCallbacks) {
        const peers = new Map<PeerId, FakePeerEntry>();
        const connectedPeerIds = new Set<PeerId>();
        const sent: { peerId: PeerId; message: PeerMessage }[] = [];

        const record: MockPeerManagerRecord = {
            callbacks,
            peers,
            connectedPeerIds,
            sent,
            createPeer: vi.fn((peerId: PeerId) => {
                const entry: FakePeerEntry = {
                    peerId,
                    acceptAnswer: vi.fn().mockResolvedValue(undefined),
                    createOffer: vi.fn().mockResolvedValue('offer-sdp'),
                    acceptOffer: vi.fn().mockResolvedValue('answer-sdp'),
                };
                peers.set(peerId, entry);
                return entry;
            }),
            removePeer: vi.fn((peerId: PeerId) => {
                peers.delete(peerId);
                connectedPeerIds.delete(peerId);
            }),
            closeAll: vi.fn(() => {
                peers.clear();
                connectedPeerIds.clear();
            }),
            sendCrdtSyncImpl: ({ peerId, message }) => {
                sent.push({ peerId, message });
                return Promise.resolve();
            },
            sendCrdtSyncBufferedImpl: ({ peerId, message }) => {
                sent.push({ peerId, message });
                return Promise.resolve();
            },
        };
        wire.managers.push(record);

        return {
            createPeer: (peerId: PeerId) => record.createPeer(peerId),
            getPeer: (peerId: PeerId) => peers.get(peerId),
            rekeyPeer: (oldPeerId: PeerId, newPeerId: PeerId, localPeerId?: PeerId | null) => {
                const entry = peers.get(oldPeerId);
                if (!entry || oldPeerId === newPeerId || peers.has(newPeerId) || newPeerId === localPeerId) {
                    return false;
                }
                peers.delete(oldPeerId);
                entry.peerId = newPeerId;
                peers.set(newPeerId, entry);
                return true;
            },
            removePeer: (peerId: PeerId) => record.removePeer(peerId),
            closeAll: () => record.closeAll(),
            getConnectedPeerIds: () => [...connectedPeerIds],
            sendCrdtSync: (input: { peerId: PeerId; message: PeerMessage }) => record.sendCrdtSyncImpl(input),
            sendCrdtSyncBuffered: (input: { peerId: PeerId; message: PeerMessage }) =>
                record.sendCrdtSyncBufferedImpl(input),
            broadcastCrdtSync: (message: PeerMessage) => {
                for (const peerId of connectedPeerIds) {
                    void record.sendCrdtSyncImpl({ peerId, message });
                }
            },
            broadcastPresence: vi.fn(),
        };
    }),
}));

type RootDoc = {
    projectMeta?: { projectId: string; name: string };
    tracks?: { tracks: { id: string; name: string }[] };
};

const PROJECT_ID = '11111111-1111-8111-8111-111111111111';

function buildBaseRoot(): Doc<RootDoc> {
    return change(init<RootDoc>(), (draft) => {
        draft.projectMeta = { projectId: PROJECT_ID, name: 'Studio Take' };
        draft.tracks = { tracks: [{ id: 't1', name: 'Drums' }] };
    });
}

function installRootDocument(doc: Doc<RootDoc>): void {
    removeCrdtDoc('root');
    createCrdtDoc('root');
    replaceCrdtDocInLineage({ id: 'root', doc: clone(doc) });
    projectStore.set({
        ...structuredClone(defaultProjectStoreState),
        projectId: PROJECT_ID,
        name: 'Studio Take',
        loading: false,
        initialized: true,
        identityMigrationPending: false,
        dirty: false,
    });
}

function currentManager(): MockPeerManagerRecord {
    return wire.managers.at(-1)!;
}

function connectRemotePeer(manager: MockPeerManagerRecord, peerId: PeerId): void {
    manager.connectedPeerIds.add(peerId);
    manager.callbacks.onConnected(peerId);
}

async function admitJoiner(
    manager: MockPeerManagerRecord,
    peerId: PeerId,
    name: string
): Promise<{ pendingPeerId: PeerId }> {
    await generateInvite();
    const pendingPeerId = sessionRuntimePrimitives.state.pendingInviteId!;
    const answerPayload = {
        type: 'answer' as const,
        peerId,
        name,
        sdp: 'answer-sdp',
        pendingPeerId,
        joinVersion: JOIN_VERSION,
    };
    const answerString = btoa(JSON.stringify(answerPayload));
    await acceptAnswer(answerString);
    connectRemotePeer(manager, peerId);
    return { pendingPeerId };
}

function buildSyncPayloadFrom(baseDoc: Doc<RootDoc>, trackId: string, trackName: string): string {
    let hostDoc = clone(baseDoc);
    let hostState = initSyncState();
    let remoteDoc = clone(baseDoc);
    let remoteState = initSyncState();
    for (;;) {
        const [nextHostState, hostMsg] = generateSyncMessage(hostDoc, hostState);
        hostState = nextHostState;
        if (hostMsg) {
            [remoteDoc, remoteState] = receiveSyncMessage(clone(remoteDoc), remoteState, hostMsg);
        }
        const [nextRemoteState, remoteMsg] = generateSyncMessage(remoteDoc, remoteState);
        remoteState = nextRemoteState;
        if (remoteMsg) {
            [hostDoc, hostState] = receiveSyncMessage(clone(hostDoc), hostState, remoteMsg);
        }
        if (!hostMsg && !remoteMsg) {
            break;
        }
    }
    remoteDoc = change(clone(remoteDoc), (draft) => {
        draft.tracks!.tracks.push({ id: trackId, name: trackName });
    });
    const [, msg] = generateSyncMessage(remoteDoc, remoteState);
    return bytesToBase64(msg!);
}

beforeAll(() => {
    installFakeDurableAssetIndexedDb();
});

describe('removePeerFromSession', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        wire.managers = [];
        wire.barrierHold = null;
        wire.barrierEntered = null;
        wire.barrierRejectWith = null;
        configurePreJoinBackupPort({
            capturePreJoinBackup: () =>
                Promise.resolve({
                    status: 'captured',
                    backupId: 'test-prejoin-backup',
                    capturedAt: 1_700_000_000_000,
                }),
            openPreJoinBackupAsCopy: () => Promise.resolve({ status: 'cancelled' }),
            releasePreJoinBackupPin: () => undefined,
        });
        installRootDocument(buildBaseRoot());
    });

    afterEach(async () => {
        wire.barrierHold?.resolve();
        wire.barrierHold = null;
        wire.barrierEntered = null;
        wire.barrierRejectWith = null;
        preJoinRecoveryStore.set([]);
        await leaveSession({ announceKeptProject: false });
        removeCrdtDoc('root');
    });

    it('removes peer A while keeping peer B connected, sends peer-removed, and closes peer A connection', async () => {
        await createSession('Host');
        const manager = currentManager();
        await admitJoiner(manager, 'peer-a', 'Ada');
        await admitJoiner(manager, 'peer-b', 'Bea');

        collaborationStore.update((state) => (state ? { ...state, quarantinedPeerIds: ['peer-a', 'peer-b'] } : state));

        await removePeerFromSession('peer-a');

        expect(manager.sent).toContainEqual({
            peerId: 'peer-a',
            message: { type: 'peer-removed', peerId: 'peer-a' },
        });
        expect(manager.removePeer).toHaveBeenCalledExactlyOnceWith('peer-a');

        const state = collaborationStore.value!;
        expect(state.isEnabled).toBe(true);
        expect(state.isHost).toBe(true);
        expect(state.connectionStatus).toBe('connected');
        expect(state.peers.map((peer) => peer.id)).toEqual(['peer-b']);
        expect(state.quarantinedPeerIds).toEqual(['peer-b']);
    });

    it('drops late CRDT sync, presence, and peer-info messages from removed peer A while peer B keeps working', async () => {
        const baseDoc = buildBaseRoot();
        installRootDocument(baseDoc);
        await createSession('Host');
        const manager = currentManager();
        await admitJoiner(manager, 'peer-a', 'Ada');
        await admitJoiner(manager, 'peer-b', 'Bea');

        const receivedPresence: PresenceDelta[] = [];
        const unsubscribePresence = onPresence((presence) => receivedPresence.push(presence));

        try {
            await removePeerFromSession('peer-a');

            // Late messages from removed peer A must all be dropped.
            manager.callbacks.onMessage({
                peerId: 'peer-a',
                message: {
                    type: 'crdt-sync',
                    docId: 'root',
                    data: buildSyncPayloadFrom(baseDoc, 't-a', 'Removed Peer Track'),
                },
            });
            manager.callbacks.onMessage({
                peerId: 'peer-a',
                message: {
                    type: 'presence',
                    data: { peerId: 'peer-a', name: 'Ada', color: '#ef4444', cursorBeat: 4 },
                },
            });
            manager.callbacks.onMessage({
                peerId: 'peer-a',
                message: {
                    type: 'peer-info',
                    peer: {
                        id: 'peer-a',
                        name: 'Ada',
                        color: '#ef4444',
                        isHost: false,
                        isConnected: true,
                        lastSeen: Date.now(),
                        latencyMs: null,
                        syncHealth: 'converging',
                    },
                },
            });

            await sessionRuntimePrimitives.captureOwner()?.automergeSync?.flushPersistence();
            await vi.waitFor(() => {
                const tracks = getCrdtDoc<RootDoc>('root')!.tracks!.tracks.map((track) => track.name);
                expect(tracks).toEqual(['Drums']);
            });
            expect(receivedPresence).toEqual([]);
            expect(collaborationStore.value!.peers.map((peer) => peer.id)).toEqual(['peer-b']);

            // Peer B continues syncing and sending presence normally.
            manager.callbacks.onMessage({
                peerId: 'peer-b',
                message: {
                    type: 'presence',
                    data: { peerId: 'peer-b', name: 'Bea', color: '#22c55e', cursorBeat: 8 },
                },
            });
            manager.callbacks.onMessage({
                peerId: 'peer-b',
                message: {
                    type: 'crdt-sync',
                    docId: 'root',
                    data: buildSyncPayloadFrom(baseDoc, 't-b', 'Peer B Track'),
                },
            });

            await vi.waitFor(() => {
                const tracks = getCrdtDoc<RootDoc>('root')!.tracks!.tracks.map((track) => track.name);
                expect(tracks).toEqual(['Drums', 'Peer B Track']);
            });
            expect(receivedPresence).toHaveLength(1);
            expect(receivedPresence[0]?.peerId).toBe('peer-b');
        } finally {
            unsubscribePresence();
        }
    });

    it('drops an in-flight CRDT root sync from peer A already queued behind a persistence barrier', async () => {
        const baseDoc = buildBaseRoot();
        installRootDocument(baseDoc);
        await createSession('Host');
        const manager = currentManager();
        await admitJoiner(manager, 'peer-a', 'Ada');

        const barrierEntered = Promise.withResolvers<void>();
        const barrierHold = Promise.withResolvers<void>();
        wire.barrierEntered = barrierEntered;
        wire.barrierHold = barrierHold;

        manager.callbacks.onMessage({
            peerId: 'peer-a',
            message: {
                type: 'crdt-sync',
                docId: 'root',
                data: buildSyncPayloadFrom(baseDoc, 't-inflight', 'Inflight From A'),
            },
        });

        await barrierEntered.promise;
        await removePeerFromSession('peer-a');

        barrierHold.resolve();
        wire.barrierHold = null;
        await sessionRuntimePrimitives.captureOwner()?.automergeSync?.flushPersistence();
        await Promise.resolve();

        const tracks = getCrdtDoc<RootDoc>('root')!.tracks!.tracks.map((track) => track.name);
        expect(tracks).toEqual(['Drums']);
    });

    it('cancels in-flight outbound and inbound asset transfers for peer A without hurting peer B or retry budget', async () => {
        await createSession('Host');
        const manager = currentManager();
        await admitJoiner(manager, 'peer-a', 'Ada');
        await admitJoiner(manager, 'peer-b', 'Bea');

        const owner = sessionRuntimePrimitives.captureOwner()!;
        const assetTransfer = owner.assetTransfer!;

        // Outbound: stall chunk send for peer-a while peer-b receives normally.
        const assetHash = await assetTransfer.addLocalAsset(new Blob([new Uint8Array(1024).fill(7)]), 'bass.wav');
        const peerASendGate = Promise.withResolvers<void>();
        manager.sendCrdtSyncBufferedImpl = vi.fn(({ peerId, message }) => {
            manager.sent.push({ peerId, message });
            if (peerId === 'peer-a' && message.type === 'crdt-sync' && message.docId === DOC_ID_ASSET) {
                return peerASendGate.promise;
            }
            return Promise.resolve();
        });

        const outboundA = assetTransfer.handleMessage('peer-a', {
            type: 'crdt-sync',
            docId: DOC_ID_ASSET,
            data: JSON.stringify({ type: 'asset.request', hash: assetHash, missingChunks: [] }),
        });

        // Inbound: start a partial transfer from peer-a and another from peer-b.
        const hashFromA = 'a'.repeat(64);
        const hashFromB = 'b'.repeat(64);
        assetTransfer.requestAsset(hashFromA);
        assetTransfer.requestAsset(hashFromB);

        const findRequestToken = (hash: string): string | undefined => {
            for (const entry of manager.sent) {
                if (entry.message.type !== 'crdt-sync' || entry.message.docId !== DOC_ID_ASSET) {
                    continue;
                }
                const parsed: unknown = JSON.parse(entry.message.data);
                if (
                    typeof parsed === 'object' &&
                    parsed !== null &&
                    'type' in parsed &&
                    parsed.type === 'asset.request' &&
                    'hash' in parsed &&
                    parsed.hash === hash &&
                    'attemptToken' in parsed &&
                    typeof parsed.attemptToken === 'string'
                ) {
                    return parsed.attemptToken;
                }
            }
            return undefined;
        };

        await vi.waitFor(() => {
            expect(findRequestToken(hashFromA)).toBeDefined();
            expect(findRequestToken(hashFromB)).toBeDefined();
        });

        await assetTransfer.handleMessage('peer-a', {
            type: 'crdt-sync',
            docId: DOC_ID_ASSET,
            data: JSON.stringify({
                type: 'asset.manifest',
                attemptToken: findRequestToken(hashFromA),
                manifest: {
                    hash: hashFromA,
                    size: 16,
                    chunkSize: 4096,
                    chunkCount: 1,
                    name: 'a.wav',
                    mime: 'audio/wav',
                },
            }),
        });
        await assetTransfer.handleMessage('peer-b', {
            type: 'crdt-sync',
            docId: DOC_ID_ASSET,
            data: JSON.stringify({
                type: 'asset.manifest',
                attemptToken: findRequestToken(hashFromB),
                manifest: {
                    hash: hashFromB,
                    size: 16,
                    chunkSize: 4096,
                    chunkCount: 1,
                    name: 'b.wav',
                    mime: 'audio/wav',
                },
            }),
        });

        await removePeerFromSession('peer-a');
        peerASendGate.resolve();
        await outboundA;

        // Retry budget for hashFromA must not be cooled down or marked failed.
        expect(collaborationStore.value?.error).toBeNull();
        manager.sent.length = 0;
        assetTransfer.requestAsset(hashFromA);
        // Peer B's inbound transfer for hashFromB stays active, so requestAsset(hashFromB) is a no-op.
        assetTransfer.requestAsset(hashFromB);
        await vi.waitFor(() => {
            expect(findRequestToken(hashFromA)).toBeDefined();
        });
        expect(findRequestToken(hashFromB)).toBeUndefined();

        // Outbound serving to peer-b still completes normally.
        manager.sent.length = 0;
        await assetTransfer.handleMessage('peer-b', {
            type: 'crdt-sync',
            docId: DOC_ID_ASSET,
            data: JSON.stringify({ type: 'asset.request', hash: assetHash, missingChunks: [] }),
        });
        const servedToB = manager.sent.some(
            ({ peerId, message }) =>
                peerId === 'peer-b' && message.type === 'crdt-sync' && message.docId === DOC_ID_ASSET
        );
        expect(servedToB).toBe(true);
    });

    it('cancels an in-flight assembleAsset attempt for peer A so onAssetAvailable never fires', async () => {
        await createSession('Host');
        const manager = currentManager();
        await admitJoiner(manager, 'peer-a', 'Ada');

        const assetTransfer = sessionRuntimePrimitives.captureOwner()!.assetTransfer!;
        const payload = new Uint8Array([1, 2, 3, 4]);
        const realDigestBuffer = await crypto.subtle.digest('SHA-256', payload);
        const hash = `sha256:${Array.from(new Uint8Array(realDigestBuffer), (b) => b.toString(16).padStart(2, '0')).join('')}`;

        assetTransfer.requestAsset(hash);
        const findToken = (): string | undefined => {
            for (const entry of manager.sent) {
                if (entry.message.type !== 'crdt-sync' || entry.message.docId !== DOC_ID_ASSET) {
                    continue;
                }
                const parsed: unknown = JSON.parse(entry.message.data);
                if (
                    typeof parsed === 'object' &&
                    parsed !== null &&
                    'type' in parsed &&
                    parsed.type === 'asset.request' &&
                    'hash' in parsed &&
                    parsed.hash === hash &&
                    'attemptToken' in parsed &&
                    typeof parsed.attemptToken === 'string'
                ) {
                    return parsed.attemptToken;
                }
            }
            return undefined;
        };
        let attemptToken: string | undefined;
        await vi.waitFor(() => {
            attemptToken = findToken();
            expect(attemptToken).toBeDefined();
        });

        await assetTransfer.handleMessage('peer-a', {
            type: 'crdt-sync',
            docId: DOC_ID_ASSET,
            data: JSON.stringify({
                type: 'asset.manifest',
                attemptToken,
                manifest: {
                    hash,
                    size: payload.byteLength,
                    chunkSize: 4096,
                    chunkCount: 1,
                    name: 'kick.wav',
                    mime: 'audio/wav',
                },
            }),
        });

        const digestEntered = Promise.withResolvers<void>();
        const digestGate = Promise.withResolvers<ArrayBuffer>();
        const digestSpy = vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(() => {
            digestEntered.resolve();
            return digestGate.promise;
        });
        let assemblePromise: Promise<void> | undefined;
        const originalAssembleAsset = AssetReceivePath.prototype.assembleAsset;
        const assembleSpy = vi.spyOn(AssetReceivePath.prototype, 'assembleAsset').mockImplementation(function (
            this: AssetReceivePath,
            hashArg,
            transfer,
            attempt
        ) {
            assemblePromise = originalAssembleAsset.call(this, hashArg, transfer, attempt);
            return assemblePromise;
        });

        try {
            const chunkHandle = assetTransfer.handleMessage('peer-a', {
                type: 'crdt-sync',
                docId: DOC_ID_ASSET,
                data: JSON.stringify({
                    type: 'asset.chunk',
                    attemptToken,
                    hash,
                    index: 0,
                    data: bytesToBase64(payload),
                }),
            });

            await digestEntered.promise;
            await chunkHandle;
            await removePeerFromSession('peer-a');

            digestGate.resolve(realDigestBuffer);
            await assemblePromise;

            expect(assetTransfer.hasAsset(hash)).toBe(false);
        } finally {
            assembleSpy.mockRestore();
            digestSpy.mockRestore();
        }
    });

    it('rejects rejoin attempts from the removed peer or with their old invite ID', async () => {
        await createSession('Host');
        const manager = currentManager();
        const { pendingPeerId } = await admitJoiner(manager, 'peer-a', 'Ada');

        await removePeerFromSession('peer-a');

        // Re-generating an invite creates a new pending slot; answering with peer-a's ID must fail.
        await generateInvite();
        const newPendingId = sessionRuntimePrimitives.state.pendingInviteId!;
        const newInviteAnswer = btoa(
            JSON.stringify({
                type: 'answer',
                peerId: 'peer-a',
                name: 'Ada',
                sdp: 'answer-sdp',
                pendingPeerId: newPendingId,
                joinVersion: JOIN_VERSION,
            })
        );
        await expect(acceptAnswer(newInviteAnswer)).rejects.toThrow(
            'This peer was removed from the session and cannot rejoin with the old invite.'
        );

        // Re-answering with the revoked pending invite ID (even under a new peerId) must also fail if that slot were pending.
        manager.createPeer(pendingPeerId);
        sessionRuntimePrimitives.state.pendingInviteId = pendingPeerId;
        const oldInviteNewPeerAnswer = btoa(
            JSON.stringify({
                type: 'answer',
                peerId: 'peer-impersonator',
                name: 'Ada',
                sdp: 'answer-sdp',
                pendingPeerId,
                joinVersion: JOIN_VERSION,
            })
        );
        await expect(acceptAnswer(oldInviteNewPeerAnswer)).rejects.toThrow(
            'This peer was removed from the session and cannot rejoin with the old invite.'
        );
    });

    it('ends the session cleanly on the removed peer when the host sends peer-removed, and ignores spoofed removals', async () => {
        let hostDoc = buildBaseRoot();
        installRootDocument(hostDoc);

        const invite = btoa(
            JSON.stringify({
                type: 'offer',
                peerId: 'host-1',
                name: 'Host',
                sessionId: 'session-1',
                sdp: 'offer-sdp',
                pendingPeerId: 'pending-joiner',
            })
        );
        await joinSession(invite, 'Ada');
        const manager = currentManager();
        const localPeerId = collaborationStore.value!.localPeerId!;

        let hostSyncState = initSyncState();
        manager.sendCrdtSyncImpl = ({ peerId, message }) => {
            manager.sent.push({ peerId, message });
            if (message.type === 'crdt-sync' && message.docId === 'root') {
                [hostDoc, hostSyncState] = receiveSyncMessage(
                    clone(hostDoc),
                    hostSyncState,
                    base64ToBytes(message.data)
                );
                const [nextState, reply] = generateSyncMessage(hostDoc, hostSyncState);
                hostSyncState = nextState;
                if (reply) {
                    queueMicrotask(() => {
                        manager.callbacks.onMessage({
                            peerId: 'host-1',
                            message: { type: 'crdt-sync', docId: 'root', data: bytesToBase64(reply) },
                        });
                    });
                }
            }
            return Promise.resolve();
        };

        // Connect host and finish receiving root so the session goes live.
        connectRemotePeer(manager, 'host-1');
        await vi.waitFor(() => {
            expect(collaborationStore.value?.connectionStatus).toBe('connected');
        });

        // Add another non-host peer to the roster and verify a spoofed peer-removed from them is ignored.
        manager.callbacks.onMessage({
            peerId: 'other-peer',
            message: {
                type: 'peer-info',
                peer: {
                    id: 'other-peer',
                    name: 'Other',
                    color: '#22c55e',
                    isHost: false,
                    isConnected: true,
                    lastSeen: Date.now(),
                    latencyMs: null,
                    syncHealth: 'converging',
                },
            },
        });
        manager.callbacks.onMessage({
            peerId: 'other-peer',
            message: { type: 'peer-removed', peerId: localPeerId },
        });
        await Promise.resolve();
        expect(collaborationStore.value?.isEnabled).toBe(true);
        expect(notifyUserMock).not.toHaveBeenCalledWith(HOST_REMOVED_MESSAGE, 'info');

        // Real host peer-removed tears down the session, keeps local project, updates store, and notifies user.
        manager.callbacks.onMessage({
            peerId: 'host-1',
            message: { type: 'peer-removed', peerId: localPeerId },
        });

        await vi.waitFor(() => {
            expect(collaborationStore.value).toEqual({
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
        });
        expect(manager.closeAll).toHaveBeenCalled();
        expect(notifyUserMock).toHaveBeenCalledExactlyOnceWith(HOST_REMOVED_MESSAGE, 'info');
        expect(getCrdtDoc<RootDoc>('root')?.tracks?.tracks.map((track) => track.name)).toEqual(['Drums']);
    });

    it('sets host connectionStatus to disconnected when removing the last connected peer', async () => {
        await createSession('Host');
        const manager = currentManager();
        await admitJoiner(manager, 'peer-a', 'Ada');

        expect(collaborationStore.value?.connectionStatus).toBe('connected');

        await removePeerFromSession('peer-a');

        expect(collaborationStore.value).toMatchObject({
            isEnabled: true,
            isHost: true,
            peers: [],
            connectionStatus: 'disconnected',
        });
    });

    it('settles teardown even when notifyUser throws and catches teardown rejections on handlePeerRemoved', async () => {
        let hostDoc = buildBaseRoot();
        installRootDocument(hostDoc);

        const invite = btoa(
            JSON.stringify({
                type: 'offer',
                peerId: 'host-1',
                name: 'Host',
                sessionId: 'session-1',
                sdp: 'offer-sdp',
                pendingPeerId: 'pending-joiner',
            })
        );
        await joinSession(invite, 'Ada');
        const manager = currentManager();
        const localPeerId = collaborationStore.value!.localPeerId!;

        let hostSyncState = initSyncState();
        manager.sendCrdtSyncImpl = ({ peerId, message }) => {
            manager.sent.push({ peerId, message });
            if (message.type === 'crdt-sync' && message.docId === 'root') {
                [hostDoc, hostSyncState] = receiveSyncMessage(
                    clone(hostDoc),
                    hostSyncState,
                    base64ToBytes(message.data)
                );
                const [nextState, reply] = generateSyncMessage(hostDoc, hostSyncState);
                hostSyncState = nextState;
                if (reply) {
                    queueMicrotask(() => {
                        manager.callbacks.onMessage({
                            peerId: 'host-1',
                            message: { type: 'crdt-sync', docId: 'root', data: bytesToBase64(reply) },
                        });
                    });
                }
            }
            return Promise.resolve();
        };

        connectRemotePeer(manager, 'host-1');
        await vi.waitFor(() => {
            expect(collaborationStore.value?.connectionStatus).toBe('connected');
        });

        notifyUserMock.mockImplementationOnce(() => {
            throw new Error('notification toast failed');
        });
        wire.barrierRejectWith = new Error('persistence barrier failed');

        manager.callbacks.onMessage({
            peerId: 'host-1',
            message: { type: 'peer-removed', peerId: localPeerId },
        });

        await vi.waitFor(() => {
            expect(collaborationStore.value).toMatchObject({
                isEnabled: false,
                connectionStatus: 'disconnected',
                error: HOST_REMOVED_MESSAGE,
            });
        });
        await sessionRuntimePrimitives.runLifecycle(() => Promise.resolve());
        expect(runCrdtPersistenceBarrier).toHaveBeenCalled();
        await expect(sessionRuntimePrimitives.settleRetainedTeardown()).resolves.toBeUndefined();
    });

    it('rejects invalid removal requests (no session, non-host, or host target)', async () => {
        await expect(removePeerFromSession('peer-a')).rejects.toThrow('No active session');

        await createSession('Host');
        const hostId = collaborationStore.value!.localPeerId!;
        await expect(removePeerFromSession(hostId)).rejects.toThrow('Cannot remove the session host');

        collaborationStore.update((state) => (state ? { ...state, isHost: false } : state));
        await expect(removePeerFromSession('peer-a')).rejects.toThrow(
            'Only the host can remove peers from the session'
        );
    });
});
