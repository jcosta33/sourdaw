import { init as automergeInit } from '@automerge/automerge';
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';

import { setupProjectionBridge } from '#/modules/CrdtDocument/useCases';
import { canonicalJson } from '#/utils/canonicalDigest';

import {
    PEER_COLORS,
    type CollaborationState,
    type PeerId,
    type PeerInfo,
    type PeerMessage,
} from '../../../models/CollaborationTypes';
import { DOC_ID_ASSET } from '../../../models/SyncChannelConstants';
import { configureCollaborationAssetOwner } from '../../../ports/collaborationAssetOwner';
import { collaborationStore } from '../../../stores/collaborationStore';
import { AssetTransfer } from '../../assetTransfer';
import { createSession } from '../createSession';
import { joinSession } from '../joinSession';
import { leaveSession } from '../leaveSession';
import { onPresence } from '../onPresence';
import { sessionRuntimePrimitives } from '../sessionManagement';

/**
 * `sessionRuntimePrimitives` orchestrates three real subsystems (WebRTC peer
 * connections, Automerge sync, asset transfer) plus the CRDT document
 * boundary. Mock all of them at the module boundary so these specs exercise
 * sessionManagement's own wiring and decision logic — message routing,
 * presence sanitization, peer bookkeeping, and the host-authoritative branch
 * gate — without opening a real peer connection or CRDT document.
 *
 * There is no permission subsystem: an invite grants unconditional write
 * access (ADR 0016 ruling 4).
 */
type CapturedCallbacks = {
    onMessage: (input: { peerId: PeerId; message: PeerMessage }) => void;
    onConnected: (peerId: PeerId) => void;
    onDisconnected: (peerId: PeerId) => void;
    onSendError: (input: { peerId: PeerId; error: unknown }) => void;
};

const peerConnectionMock = vi.hoisted(() => ({
    instances: [] as {
        callbacks: CapturedCallbacks;
        closeAll: ReturnType<typeof vi.fn>;
        getConnectedPeerIds: ReturnType<typeof vi.fn>;
        broadcastPresence: ReturnType<typeof vi.fn>;
        sendCrdtSync: ReturnType<typeof vi.fn>;
        sendCrdtSyncBuffered: Mock<(input: unknown) => Promise<void>>;
        createPeer: ReturnType<typeof vi.fn>;
        removePeer: ReturnType<typeof vi.fn>;
    }[],
}));

const automergeSyncMock = vi.hoisted(() => ({
    instances: [] as {
        hooks: {
            captureSyncAcceptance?: (input: { peerId: PeerId; docId: string }) => {
                accepted: boolean;
                senderIsHost: boolean;
                protectedProjectIdentity?: { projectId: string };
            };
            canApplySync?: (peerId: PeerId, docId: string) => boolean;
            getProtectedProjectId?: (input: { peerId: PeerId; docId: string }) => string | undefined;
            onPersistError?: (error: unknown) => void;
            prepareSyncPersistence?: (input: {
                peerId: PeerId;
                docId: string;
                projectId?: string;
                rootHeads: readonly string[];
                senderIsHost?: boolean;
            }) =>
                | Promise<{ commit: () => Promise<void>; abort: () => Promise<void> } | undefined>
                | { commit: () => Promise<void>; abort: () => Promise<void> }
                | undefined;
            onPostPersistError?: (error: unknown) => void;
            onSyncApplied?: (input: { peerId: PeerId; docId: string }) => void;
            onSyncConverged?: (input: { peerId: PeerId; docId: string }) => void;
            onSyncQuarantine?: (input: { peerId: PeerId; docId: string; error: unknown }) => void;
            onSyncQuarantineLifted?: (input: { peerId: PeerId }) => void;
            onUnrelatedProject?: (input: { peerId: PeerId }) => void;
            onSendError?: (input: { peerId: PeerId; docId: string; error: unknown }) => void;
        };
        start: ReturnType<typeof vi.fn>;
        stop: ReturnType<typeof vi.fn>;
        addPeer: ReturnType<typeof vi.fn>;
        removePeer: ReturnType<typeof vi.fn>;
        forgetPeer: ReturnType<typeof vi.fn>;
        handlePeerMessage: ReturnType<typeof vi.fn>;
        settleDurableTeardown: ReturnType<typeof vi.fn>;
    }[],
}));

const assetTransferMock = vi.hoisted(() => ({
    initialBlob: null as Blob | null,
    instances: [] as {
        handleMessage: ReturnType<typeof vi.fn>;
        getAsset: ReturnType<typeof vi.fn>;
        dispose: ReturnType<typeof vi.fn>;
        releaseStagedAsset: ReturnType<typeof vi.fn>;
        prepareDurableOwnerRebind: Mock<
            (ownerId: string) => Promise<{
                status: 'prepared';
                commit: () => Promise<
                    | { status: 'committed'; phase: 'commit' }
                    | { status: 'retry-required'; phase: 'commit'; error: unknown }
                >;
                abort: () => Promise<{ status: 'aborted'; phase: 'abort' }>;
            }>
        >;
        commitDurableOwnerRebind: Mock<
            (ownerId: string) => Promise<{ status: 'rebound' } | { status: 'failed'; reason: 'owner-handoff-conflict' }>
        >;
        options: {
            onAssetAvailable: (hash: string) => void;
            onProgress: (hash: string, received: number, total: number) => void;
            onTransferFailed: (hash: string, reason: string, disposition: 'cooldown' | 'abandoned') => void;
        };
        durabilityOptions: {
            durableStagingReady?: boolean;
            handoffSourceOwnerIds?: readonly string[];
        };
    }[],
}));

const crdtMock = vi.hoisted(() => {
    const unsubscribeAutomergeChanges = vi.fn();
    return {
        cleanupProjectionBridge: vi.fn(),
        removeCrdtDoc: vi.fn(),
        createCrdtDoc: vi.fn(),
        hasCrdtDoc: vi.fn().mockReturnValue(false),
        getCrdtDoc: vi.fn(),
        mutateCrdtDoc: vi.fn(),
        persistCrdtProject: vi.fn().mockResolvedValue(undefined),
        runCrdtPersistenceBarrier: vi.fn(),
        waitForCrdtDocumentTransition: vi.fn<(docId: string) => Promise<'aborted' | 'committed'> | null>(),
        subscribeToCrdtChanges: vi.fn().mockReturnValue(unsubscribeAutomergeChanges),
        unsubscribeAutomergeChanges,
        beginBranchSession: vi.fn(() => Promise.resolve({ status: 'begun', handle: { owner: 'owner-mock' } })),
        projectBranchSession: vi.fn<
            (
                handle: { owner: string },
                state: unknown
            ) => Promise<
                | { status: 'committed'; revision: number }
                | {
                      status: 'refused';
                      reason: 'superseded' | 'write-failed' | 'storage-unavailable' | 'lock-unavailable';
                  }
            >
        >(() => Promise.resolve({ status: 'committed', revision: 1 })),
        endBranchSession: vi.fn(() => Promise.resolve('restored')),
        replaceCrdtDocInLineage: vi.fn(),
    };
});

const branchStoreMock = vi.hoisted(() => {
    const unsubscribeBranchStore = vi.fn();
    return {
        value: null as { branches: unknown[]; activeBranchId: string } | null,
        subscribe: vi.fn().mockReturnValue(unsubscribeBranchStore),
        unsubscribeBranchStore,
    };
});

const trackStoreMock = vi.hoisted(() => {
    type TrackState = {
        tracks: { id?: string; clips: { assetHash?: string; audioBufferId?: string; id: string }[] }[];
    } | null;
    const subscribers = new Set<(value: TrackState) => void>();
    const store = {
        value: null as TrackState,
        subscribe: vi.fn((callback: (value: TrackState) => void) => {
            subscribers.add(callback);
            return () => subscribers.delete(callback);
        }),
        publish(value: TrackState) {
            store.value = value;
            for (const callback of subscribers) {
                callback(value);
            }
        },
        subscriberCount: () => subscribers.size,
    };
    return store;
});

const transportStoreMock = vi.hoisted(() => ({
    value: null as { playheadPosition: number } | null,
}));

const audioEngineMock = vi.hoisted(() => ({
    getAudioContext: vi.fn(),
    getCachedAudioBuffer: vi.fn(),
    cacheAudioBuffer: vi.fn(),
    decodePcm16Wav: vi.fn(),
}));

const loggerMock = vi.hoisted(() => ({ warn: vi.fn() }));
const projectMock = vi.hoisted(() => ({ settledId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa' }));

vi.mock('../../../repositories/peerConnection', () => ({
    PeerConnectionManager: vi.fn().mockImplementation(function (callbacks: CapturedCallbacks) {
        const instance = {
            callbacks,
            closeAll: vi.fn(),
            getConnectedPeerIds: vi.fn().mockReturnValue([]),
            broadcastPresence: vi.fn(),
            // Matches the real contract: the send resolves only once the
            // transport has taken the message.
            sendCrdtSync: vi.fn().mockResolvedValue(undefined),
            sendCrdtSyncBuffered: vi.fn<(input: unknown) => Promise<void>>().mockResolvedValue(undefined),
            createPeer: vi.fn().mockReturnValue({ acceptOffer: vi.fn().mockResolvedValue('answer-sdp') }),
            removePeer: vi.fn(),
        };
        peerConnectionMock.instances.push(instance);
        return instance;
    }),
}));

vi.mock('../../automergeSync', () => ({
    AutomergeSync: vi.fn().mockImplementation(function (
        _peerManager: unknown,
        hooks: {
            captureSyncAcceptance?: (input: { peerId: PeerId; docId: string }) => {
                accepted: boolean;
                senderIsHost: boolean;
                protectedProjectIdentity?: { projectId: string };
            };
            canApplySync?: (peerId: PeerId, docId: string) => boolean;
            getProtectedProjectId?: (input: { peerId: PeerId; docId: string }) => string | undefined;
            onPersistError?: (error: unknown) => void;
            prepareSyncPersistence?: (input: {
                peerId: PeerId;
                docId: string;
                projectId?: string;
                rootHeads: readonly string[];
                senderIsHost?: boolean;
            }) =>
                | Promise<{ commit: () => Promise<void>; abort: () => Promise<void> } | undefined>
                | { commit: () => Promise<void>; abort: () => Promise<void> }
                | undefined;
            onPostPersistError?: (error: unknown) => void;
            onSyncApplied?: (input: { peerId: PeerId; docId: string }) => void;
            onSyncConverged?: (input: { peerId: PeerId; docId: string }) => void;
            onSyncQuarantine?: (input: { peerId: PeerId; docId: string; error: unknown }) => void;
            onSyncQuarantineLifted?: (input: { peerId: PeerId }) => void;
            onUnrelatedProject?: (input: { peerId: PeerId }) => void;
            onSendError?: (input: { peerId: PeerId; docId: string; error: unknown }) => void;
        }
    ) {
        const instance = {
            hooks,
            start: vi.fn(),
            stop: vi.fn(),
            addPeer: vi.fn(),
            removePeer: vi.fn(),
            forgetPeer: vi.fn(),
            handlePeerMessage: vi.fn(),
            settleDurableTeardown: vi.fn().mockResolvedValue(undefined),
        };
        automergeSyncMock.instances.push(instance);
        return instance;
    }),
}));

vi.mock('../../assetTransfer', () => ({
    AssetTransfer: vi.fn().mockImplementation(function (
        _peerManager: unknown,
        options: {
            onAssetAvailable: (hash: string) => void;
            onProgress: (hash: string, received: number, total: number) => void;
            onTransferFailed: (hash: string, reason: string, disposition: 'cooldown' | 'abandoned') => void;
        },
        _ownerId: string,
        _repository: unknown,
        durabilityOptions: {
            durableStagingReady?: boolean;
            handoffSourceOwnerIds?: readonly string[];
        }
    ) {
        const commitDurableOwnerRebind = vi
            .fn<
                (
                    ownerId: string
                ) => Promise<{ status: 'rebound' } | { status: 'failed'; reason: 'owner-handoff-conflict' }>
            >()
            .mockResolvedValue({ status: 'rebound' });
        const instance = {
            handleMessage: vi.fn(),
            getAsset: vi.fn().mockImplementation(() => assetTransferMock.initialBlob ?? undefined),
            dispose: vi.fn(),
            releaseStagedAsset: vi.fn(),
            prepareDurableOwnerRebind: vi.fn().mockImplementation(async (ownerId: string) => ({
                status: 'prepared' as const,
                commit: async () => {
                    try {
                        const result = await commitDurableOwnerRebind(ownerId);
                        if (result.status === 'failed') {
                            return {
                                status: 'retry-required' as const,
                                phase: 'commit' as const,
                                error: new Error(result.reason),
                            };
                        }
                        return { status: 'committed' as const, phase: 'commit' as const };
                    } catch (error) {
                        return { status: 'retry-required' as const, phase: 'commit' as const, error };
                    }
                },
                abort: vi.fn().mockResolvedValue({ status: 'aborted' as const, phase: 'abort' as const }),
            })),
            commitDurableOwnerRebind,
            options,
            durabilityOptions,
        };
        assetTransferMock.instances.push(instance);
        return instance;
    }),
}));

vi.mock('#/modules/CrdtDocument/useCases', () => ({
    DOC_PREFIX_ROOT: 'root',
    DOC_BRANCHES: '__branches__',
    setupProjectionBridge: vi.fn().mockReturnValue(crdtMock.cleanupProjectionBridge),
    removeCrdtDoc: crdtMock.removeCrdtDoc,
    createCrdtDoc: crdtMock.createCrdtDoc,
    hasCrdtDoc: crdtMock.hasCrdtDoc,
    getCrdtDoc: crdtMock.getCrdtDoc,
    mutateCrdtDoc: crdtMock.mutateCrdtDoc,
    persistCrdtProject: crdtMock.persistCrdtProject,
    runCrdtPersistenceBarrier: crdtMock.runCrdtPersistenceBarrier,
    waitForCrdtDocumentTransition: crdtMock.waitForCrdtDocumentTransition,
    subscribeToCrdtChanges: crdtMock.subscribeToCrdtChanges,
    beginBranchSession: crdtMock.beginBranchSession,
    projectBranchSession: crdtMock.projectBranchSession,
    endBranchSession: crdtMock.endBranchSession,
    replaceCrdtDocInLineage: crdtMock.replaceCrdtDocInLineage,
    readDocumentOrigins: vi.fn(() => []),
    sanitizeIncomingCrdtDocument: vi.fn((document: unknown) => document),
}));

vi.mock('#/modules/CrdtDocument/stores', () => ({
    branchStore: branchStoreMock,
    MAIN_BRANCH_ID: 'main-branch-mock',
}));

vi.mock('#/modules/Arrangement/stores', () => ({ trackStore: trackStoreMock }));

vi.mock('#/modules/Transport/stores', () => ({ transportStore: transportStoreMock }));
vi.mock('#/modules/Project/stores', () => ({
    getSettledProjectId: () => projectMock.settledId,
    getSettledProjectIdentity: () => ({ projectId: projectMock.settledId }),
    projectStore: { value: null },
    readSettledProjectId: () => undefined,
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    decodePcm16Wav: audioEngineMock.decodePcm16Wav,
    getAudioContext: audioEngineMock.getAudioContext,
    getCachedAudioBuffer: audioEngineMock.getCachedAudioBuffer,
    cacheAudioBuffer: audioEngineMock.cacheAudioBuffer,
}));

vi.mock('#/infra/logger/appLogger', () => ({ logger: { warn: loggerMock.warn } }));

function latestPeerManager() {
    return peerConnectionMock.instances.at(-1)!;
}
function latestAutomergeSync() {
    return automergeSyncMock.instances.at(-1)!;
}
function latestAssetTransfer() {
    return assetTransferMock.instances.at(-1)!;
}
function nextMacrotask(): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, 0);
    });
}

function makePeer(overrides: Partial<PeerInfo> = {}): PeerInfo {
    return {
        id: 'peer-x',
        name: 'Peer',
        color: '#3b82f6',
        isHost: false,
        isConnected: true,
        lastSeen: Date.now(),
        latencyMs: null,
        syncHealth: 'converging',
        ...overrides,
    };
}

function makeState(overrides: Partial<CollaborationState> = {}): CollaborationState {
    return {
        isEnabled: true,
        sessionId: 'sess-1',
        localPeerId: 'local-1',
        localName: 'Me',
        localColor: '#3b82f6',
        isHost: false,
        peers: [],
        connectionStatus: 'disconnected',
        error: null,
        quarantinedPeerIds: [],
        ...overrides,
    };
}

describe('sessionRuntimePrimitives', () => {
    describe('generatePeerId', () => {
        it('returns a well-formed UUID', () => {
            const id = sessionRuntimePrimitives.generatePeerId();
            expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
        });

        it('returns a distinct value on each call', () => {
            const first = sessionRuntimePrimitives.generatePeerId();
            const second = sessionRuntimePrimitives.generatePeerId();
            expect(first).not.toBe(second);
        });
    });

    describe('generateSessionId', () => {
        it('returns a whole UUID rather than a truncated prefix of one', () => {
            const id = sessionRuntimePrimitives.generateSessionId();
            expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
        });
    });

    describe('generateSessionSecret', () => {
        it('returns 128 bits of base64url with no padding', () => {
            const secret = sessionRuntimePrimitives.generateSessionSecret();
            expect(secret).toMatch(/^[A-Za-z0-9_-]{22}$/);
        });

        it('does not repeat a secret across sessions', () => {
            const first = sessionRuntimePrimitives.generateSessionSecret();
            const second = sessionRuntimePrimitives.generateSessionSecret();
            expect(first).not.toBe(second);
        });
    });

    describe('pickPeerColor', () => {
        it('picks the first palette color when nothing is excluded', () => {
            expect(sessionRuntimePrimitives.pickPeerColor([])).toBe(PEER_COLORS[0]);
        });

        it('skips colors already in use', () => {
            const excluded = [PEER_COLORS[0], PEER_COLORS[1]];
            expect(sessionRuntimePrimitives.pickPeerColor(excluded)).toBe(PEER_COLORS[2]);
        });

        it('falls back to an HSL overflow slot once the palette is exhausted', () => {
            const color = sessionRuntimePrimitives.pickPeerColor([...PEER_COLORS]);
            expect(color).toMatch(/^hsl\(\d+, 70%, 55%\)$/);
        });

        it('advances past overflow slots that are already taken too', () => {
            const first = sessionRuntimePrimitives.pickPeerColor([...PEER_COLORS]);
            const second = sessionRuntimePrimitives.pickPeerColor([...PEER_COLORS, first]);
            expect(second).not.toBe(first);
            expect(second).toMatch(/^hsl\(\d+, 70%, 55%\)$/);
        });
    });

    describe('compressInvite / decompressInvite', () => {
        it('round-trips JSON through deflate-raw compression with a "z:" tag', async () => {
            const payload = JSON.stringify({ type: 'offer', peerId: 'p1', sessionId: 's1' });

            const compressed = await sessionRuntimePrimitives.compressInvite(payload);
            expect(compressed.startsWith('z:')).toBe(true);

            const decompressed = await sessionRuntimePrimitives.decompressInvite(compressed);
            expect(decompressed).toBe(payload);
        });

        it('falls back to legacy plain-base64 decoding for uncompressed invites', async () => {
            const payload = JSON.stringify({ type: 'offer', peerId: 'legacy' });
            const legacyInvite = btoa(payload);

            const decompressed = await sessionRuntimePrimitives.decompressInvite(legacyInvite);

            expect(decompressed).toBe(payload);
        });

        it('decodes a non-ASCII legacy invite exactly as the historical encoder wrote it', async () => {
            // The invite this branch exists for was minted by
            // `btoa(JSON.stringify(invite))`, and `btoa` writes one byte per
            // code unit — Latin-1, not UTF-8. `atob` is its exact inverse;
            // UTF-8-decoding those bytes would yield "Jos�".
            const payload = JSON.stringify({ type: 'offer', peerId: 'legacy', name: 'José' });
            const legacyInvite = btoa(payload);

            const decompressed = await sessionRuntimePrimitives.decompressInvite(legacyInvite);

            expect(decompressed).toBe(payload);
            expect((JSON.parse(decompressed) as { name: string }).name).toBe('José');
        });
    });

    describe('state', () => {
        it('starts with no active peer manager or pending invite', () => {
            expect(sessionRuntimePrimitives.state.peerManager).toBeNull();
            expect(sessionRuntimePrimitives.state.pendingInviteId).toBeNull();
            expect(sessionRuntimePrimitives.state.branchSession).toBeNull();
        });
    });
});

describe('sessionRuntimePrimitives runtime wiring', () => {
    let currentOwnerId = 'project:local-before-sync';
    const rootDocument = automergeInit<Record<string, unknown>>();

    beforeEach(() => {
        vi.clearAllMocks();
        audioEngineMock.decodePcm16Wav.mockReturnValue(null);
        peerConnectionMock.instances.length = 0;
        automergeSyncMock.instances.length = 0;
        assetTransferMock.instances.length = 0;
        assetTransferMock.initialBlob = null;
        sessionRuntimePrimitives.presenceListeners.clear();
        collaborationStore.set(null);
        branchStoreMock.value = null;
        trackStoreMock.value = null;
        transportStoreMock.value = null;
        projectMock.settledId = 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa';
        crdtMock.hasCrdtDoc.mockReturnValue(false);
        crdtMock.getCrdtDoc.mockImplementation((docId: string) => (docId === 'root' ? rootDocument : undefined));
        crdtMock.runCrdtPersistenceBarrier.mockImplementation(
            async (
                operation: (input: {
                    persistCurrentProject: (expectedRootHeads?: readonly string[]) => Promise<unknown>;
                }) => Promise<void>
            ) => {
                let result: unknown = { status: 'skipped', reason: 'operation-declined', durable: { write: 'none' } };
                await operation({
                    persistCurrentProject: async (expectedRootHeads) => {
                        try {
                            await crdtMock.persistCrdtProject(expectedRootHeads);
                            const durable = {
                                write: 'noop',
                                authority: { epoch: 'test', revision: 1, rootLineage: 'main' },
                            };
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
                        } catch (error) {
                            result = { status: 'failed', durable: { write: 'none' }, error };
                        }
                        return result;
                    },
                });
                return result;
            }
        );
        crdtMock.waitForCrdtDocumentTransition.mockReturnValue(null);
        currentOwnerId = 'project:local-before-sync';
        configureCollaborationAssetOwner({
            captureOwnerId: () => currentOwnerId,
        });
    });

    afterEach(async () => {
        vi.useRealTimers();
        // `clearAllMocks` drops recorded calls but keeps implementations, so
        // anything a case wires up has to be reset back to the hoisted default
        // here or it runs inside every later case.
        crdtMock.getCrdtDoc
            .mockReset()
            .mockImplementation((docId: string) => (docId === 'root' ? rootDocument : undefined));
        crdtMock.mutateCrdtDoc.mockReset();
        crdtMock.projectBranchSession.mockReset();
        sessionRuntimePrimitives.cleanup();
        await sessionRuntimePrimitives.settleRetainedTeardown().catch(() => undefined);
    });

    describe('initialize()', () => {
        it('constructs and wires every subsystem, and returns the peer manager', async () => {
            const peerManager = await sessionRuntimePrimitives.initialize('project-owner-1');

            expect(peerConnectionMock.instances).toHaveLength(1);
            expect(peerManager).toBe(latestPeerManager());
            expect(latestAutomergeSync().start).toHaveBeenCalledTimes(1);
            expect(assetTransferMock.instances).toHaveLength(1);

            expect(sessionRuntimePrimitives.state.peerManager).toBe(peerManager);
        });

        it('installs only the transport for a joiner that is still receiving', async () => {
            const peerManager = await sessionRuntimePrimitives.initializeReceiving();

            expect(peerManager).toBe(latestPeerManager());
            expect(sessionRuntimePrimitives.state.peerManager).toBe(peerManager);
            expect(automergeSyncMock.instances).toHaveLength(0);
            expect(assetTransferMock.instances).toHaveLength(0);
            expect(setupProjectionBridge).not.toHaveBeenCalled();
            expect(trackStoreMock.subscribe).not.toHaveBeenCalled();
        });

        it('starts the rest of a joiner runtime with the open project as its asset owner', async () => {
            await sessionRuntimePrimitives.initializeReceiving();
            const owner = sessionRuntimePrimitives.captureOwner()!;

            sessionRuntimePrimitives.startSubsystems(owner, 'project:shared');

            expect(latestAutomergeSync().start).toHaveBeenCalledTimes(1);
            expect(assetTransferMock.instances).toHaveLength(1);
            expect(vi.mocked(AssetTransfer).mock.calls[0]?.slice(2)).toEqual(['project:shared']);
        });

        it('gives a receiving joiner its document traffic and connection events, and nothing else', async () => {
            await sessionRuntimePrimitives.initializeReceiving();
            const owner = sessionRuntimePrimitives.captureOwner()!;
            const receiver = { receive: vi.fn(), hostConnected: vi.fn(), hostLost: vi.fn() };
            owner.receiver = receiver;
            collaborationStore.set(
                makeState({
                    connectionStatus: 'connecting',
                    peers: [makePeer({ id: 'host-peer', isHost: true, isConnected: false })],
                })
            );
            const message = { type: 'crdt-sync' as const, docId: 'root', data: 'ZGF0YQ==' };

            latestPeerManager().callbacks.onConnected('host-peer');
            latestPeerManager().callbacks.onMessage({ peerId: 'host-peer', message });

            expect(receiver.hostConnected).toHaveBeenCalledExactlyOnceWith('host-peer');
            expect(receiver.receive).toHaveBeenCalledExactlyOnceWith({ peerId: 'host-peer', message });
            expect(collaborationStore.value?.connectionStatus).toBe('connecting');
        });

        it('reports a host that never comes back to the receiver instead of a session end', async () => {
            vi.useFakeTimers();
            await sessionRuntimePrimitives.initializeReceiving();
            const owner = sessionRuntimePrimitives.captureOwner()!;
            const receiver = { receive: vi.fn(), hostConnected: vi.fn(), hostLost: vi.fn() };
            owner.receiver = receiver;
            collaborationStore.set(
                makeState({ connectionStatus: 'connecting', peers: [makePeer({ id: 'host-peer', isHost: true })] })
            );

            latestPeerManager().callbacks.onDisconnected('host-peer');

            expect(collaborationStore.value?.connectionStatus).toBe('connecting');
            expect(receiver.hostLost).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(15_000);
            expect(receiver.hostLost).toHaveBeenCalledTimes(1);
            expect(collaborationStore.value?.error).toBeNull();
        });

        it('tears down a receiving joiner without persisting anything', async () => {
            await sessionRuntimePrimitives.initializeReceiving();
            const peerManager = latestPeerManager();

            sessionRuntimePrimitives.cleanup();
            await sessionRuntimePrimitives.settleRetainedTeardown();

            expect(peerManager.closeAll).toHaveBeenCalledTimes(1);
            expect(crdtMock.persistCrdtProject).not.toHaveBeenCalled();
            expect(sessionRuntimePrimitives.state.peerManager).toBeNull();
        });

        it('allows only the recognized host to replace root project identity on every runtime', async () => {
            projectMock.settledId = 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa';
            collaborationStore.set(
                makeState({
                    isEnabled: true,
                    isHost: false,
                    peers: [
                        {
                            id: 'host-peer',
                            name: 'Host',
                            color: '#111',
                            isHost: true,
                            isConnected: true,
                            lastSeen: 1,
                            latencyMs: null,
                            syncHealth: 'converging',
                        },
                        {
                            id: 'guest-peer',
                            name: 'Guest',
                            color: '#000',
                            isHost: false,
                            isConnected: true,
                            lastSeen: 1,
                            latencyMs: null,
                            syncHealth: 'converging',
                        },
                    ],
                })
            );
            await sessionRuntimePrimitives.initialize(projectMock.settledId);

            expect(
                latestAutomergeSync().hooks.captureSyncAcceptance?.({ peerId: 'guest-peer', docId: 'root' })
            ).toEqual({
                accepted: true,
                senderIsHost: false,
                protectedProjectIdentity: { projectId: projectMock.settledId },
            });
            expect(latestAutomergeSync().hooks.captureSyncAcceptance?.({ peerId: 'host-peer', docId: 'root' })).toEqual(
                { accepted: true, senderIsHost: true, protectedProjectIdentity: undefined }
            );

            expect(latestAutomergeSync().hooks.getProtectedProjectId?.({ peerId: 'guest-peer', docId: 'root' })).toBe(
                projectMock.settledId
            );
            expect(
                latestAutomergeSync().hooks.getProtectedProjectId?.({ peerId: 'host-peer', docId: 'root' })
            ).toBeUndefined();
            expect(
                latestAutomergeSync().hooks.getProtectedProjectId?.({
                    peerId: 'guest-peer',
                    docId: 'branch_feature',
                })
            ).toBeUndefined();
        });

        it('rebinds a provisional join owner only after an authoritative host root sync', async () => {
            await sessionRuntimePrimitives.initialize('collaboration-join:attempt-1', {
                handoffSourceOwnerIds: ['project:local-before-sync'],
                rebindToSynchronizedOwner: true,
            });
            collaborationStore.set(
                makeState({
                    isEnabled: true,
                    isHost: false,
                    peers: [
                        {
                            id: 'host-peer',
                            name: 'Host',
                            color: '#000',
                            isHost: true,
                            isConnected: true,
                            lastSeen: 1,
                            latencyMs: null,
                            syncHealth: 'converging',
                        },
                    ],
                })
            );
            const assetTransfer = latestAssetTransfer();
            expect(assetTransfer.durabilityOptions).toEqual({
                durableStagingReady: false,
                handoffSourceOwnerIds: ['project:local-before-sync'],
            });

            currentOwnerId = 'project:host-authoritative';
            const transition = await latestAutomergeSync().hooks.prepareSyncPersistence?.({
                peerId: 'host-peer',
                docId: 'root',
                projectId: 'project:host-authoritative',
                rootHeads: ['host-head'],
                senderIsHost: true,
            });
            await transition?.commit();
            await sessionRuntimePrimitives.flushAssetOwnership();

            expect(assetTransfer.prepareDurableOwnerRebind).toHaveBeenCalledExactlyOnceWith(
                'project:host-authoritative'
            );
            expect(assetTransfer.commitDurableOwnerRebind).toHaveBeenCalledExactlyOnceWith(
                'project:host-authoritative'
            );
        });

        it('continues owner convergence when a later host root replaces an intermediate projection', async () => {
            await sessionRuntimePrimitives.initialize('collaboration-join:attempt-multi-round', {
                rebindToSynchronizedOwner: true,
            });
            collaborationStore.set(
                makeState({
                    isEnabled: true,
                    isHost: false,
                    peers: [
                        {
                            id: 'host-peer',
                            name: 'Host',
                            color: '#000',
                            isHost: true,
                            isConnected: true,
                            lastSeen: 1,
                            latencyMs: null,
                            syncHealth: 'converging',
                        },
                    ],
                })
            );
            const assetTransfer = latestAssetTransfer();
            currentOwnerId = 'project:intermediate-projection';
            const firstTransition = await latestAutomergeSync().hooks.prepareSyncPersistence?.({
                peerId: 'host-peer',
                docId: 'root',
                projectId: 'project:intermediate-projection',
                rootHeads: ['intermediate-head'],
                senderIsHost: true,
            });
            await firstTransition?.commit();
            currentOwnerId = 'project:host-authoritative';
            const secondTransition = await latestAutomergeSync().hooks.prepareSyncPersistence?.({
                peerId: 'host-peer',
                docId: 'root',
                projectId: 'project:host-authoritative',
                rootHeads: ['host-head'],
                senderIsHost: true,
            });
            await secondTransition?.commit();
            await sessionRuntimePrimitives.flushAssetOwnership();

            expect(assetTransfer.prepareDurableOwnerRebind.mock.calls).toEqual([
                ['project:intermediate-projection'],
                ['project:host-authoritative'],
            ]);
            expect(assetTransfer.commitDurableOwnerRebind.mock.calls).toEqual([
                ['project:intermediate-projection'],
                ['project:host-authoritative'],
            ]);
        });

        it('rebinds on an explicit host root sync when the synchronized project id equals the local id', async () => {
            currentOwnerId = 'project:same-local-and-host-id';
            configureCollaborationAssetOwner({
                captureOwnerId: () => currentOwnerId,
            });
            collaborationStore.set(
                makeState({
                    isEnabled: true,
                    isHost: false,
                    peers: [
                        {
                            id: 'host-peer',
                            name: 'Host',
                            color: '#000',
                            isHost: true,
                            isConnected: true,
                            lastSeen: 1,
                            latencyMs: null,
                            syncHealth: 'converging',
                        },
                    ],
                })
            );
            await sessionRuntimePrimitives.initialize('collaboration-join:attempt-same-id', {
                rebindToSynchronizedOwner: true,
            });

            const transition = await latestAutomergeSync().hooks.prepareSyncPersistence?.({
                peerId: 'host-peer',
                docId: 'root',
                projectId: 'project:same-local-and-host-id',
                rootHeads: ['same-head'],
                senderIsHost: true,
            });
            await transition?.commit();
            await sessionRuntimePrimitives.flushAssetOwnership();

            expect(latestAssetTransfer().prepareDurableOwnerRebind).toHaveBeenCalledExactlyOnceWith(
                'project:same-local-and-host-id'
            );
            expect(latestAssetTransfer().commitDurableOwnerRebind).toHaveBeenCalledExactlyOnceWith(
                'project:same-local-and-host-id'
            );
        });

        it('does not treat a non-host root write as the authoritative join handoff', async () => {
            collaborationStore.set(
                makeState({
                    isEnabled: true,
                    isHost: false,
                    peers: [
                        {
                            id: 'collaborator-peer',
                            name: 'Collaborator',
                            color: '#000',
                            isHost: false,
                            isConnected: true,
                            lastSeen: 1,
                            latencyMs: null,
                            syncHealth: 'converging',
                        },
                    ],
                })
            );
            await sessionRuntimePrimitives.initialize('collaboration-join:attempt-non-host', {
                rebindToSynchronizedOwner: true,
            });

            const transition = await latestAutomergeSync().hooks.prepareSyncPersistence?.({
                peerId: 'collaborator-peer',
                docId: 'root',
                projectId: 'project:non-host',
                rootHeads: ['non-host-head'],
                senderIsHost: false,
            });
            await transition?.commit();
            await sessionRuntimePrimitives.flushAssetOwnership();

            expect(latestAssetTransfer().prepareDurableOwnerRebind).not.toHaveBeenCalled();
            expect(latestAssetTransfer().commitDurableOwnerRebind).not.toHaveBeenCalled();
        });

        it('keeps a failed post-persist handoff retryable through the captured transition', async () => {
            await sessionRuntimePrimitives.initialize('collaboration-join:attempt-retry', {
                rebindToSynchronizedOwner: true,
            });
            collaborationStore.set(
                makeState({
                    isEnabled: true,
                    isHost: false,
                    peers: [
                        {
                            id: 'host-peer',
                            name: 'Host',
                            color: '#000',
                            isHost: true,
                            isConnected: true,
                            lastSeen: 1,
                            latencyMs: null,
                            syncHealth: 'converging',
                        },
                    ],
                })
            );
            currentOwnerId = 'project:retry-authoritative';
            const assetTransfer = latestAssetTransfer();
            assetTransfer.commitDurableOwnerRebind
                .mockRejectedValueOnce(new Error('transaction interrupted'))
                .mockResolvedValueOnce({ status: 'failed', reason: 'owner-handoff-conflict' })
                .mockResolvedValueOnce({ status: 'rebound' });

            const transition = await latestAutomergeSync().hooks.prepareSyncPersistence?.({
                peerId: 'host-peer',
                docId: 'root',
                projectId: 'project:retry-authoritative',
                rootHeads: ['retry-head'],
                senderIsHost: true,
            });
            const first = await transition?.commit();
            expect(first).toMatchObject({ status: 'retry-required', phase: 'commit', error: expect.any(Error) });
            const second = await transition?.commit();
            expect(second).toMatchObject({ status: 'retry-required', phase: 'commit', error: expect.any(Error) });
            await expect(transition?.commit()).resolves.toMatchObject({ status: 'committed', phase: 'commit' });
            await sessionRuntimePrimitives.flushAssetOwnership();

            expect(assetTransfer.commitDurableOwnerRebind).toHaveBeenCalledTimes(3);
            expect(assetTransfer.commitDurableOwnerRebind).toHaveBeenNthCalledWith(3, 'project:retry-authoritative');
        });

        it('commits a prepared persisted handoff after teardown detaches its transfer', async () => {
            await sessionRuntimePrimitives.initialize('collaboration-join:attempt-teardown', {
                rebindToSynchronizedOwner: true,
            });
            collaborationStore.set(
                makeState({
                    isEnabled: true,
                    isHost: false,
                    peers: [
                        {
                            id: 'host-peer',
                            name: 'Host',
                            color: '#000',
                            isHost: true,
                            isConnected: true,
                            lastSeen: 1,
                            latencyMs: null,
                            syncHealth: 'converging',
                        },
                    ],
                })
            );
            const assetTransfer = latestAssetTransfer();
            const transition = await latestAutomergeSync().hooks.prepareSyncPersistence?.({
                peerId: 'host-peer',
                docId: 'root',
                projectId: 'project:teardown-authoritative',
                rootHeads: ['persisted-head'],
                senderIsHost: true,
            });

            sessionRuntimePrimitives.cleanup();
            await sessionRuntimePrimitives.settleRetainedTeardown();
            await transition?.commit();

            expect(assetTransfer.dispose).toHaveBeenCalledOnce();
            expect(assetTransfer.commitDurableOwnerRebind).toHaveBeenCalledExactlyOnceWith(
                'project:teardown-authoritative'
            );
        });
    });

    describe('cleanup()', () => {
        it('shares one in-flight retained teardown settlement between concurrent callers', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-shared-settlement');
            const settlement = Promise.withResolvers<void>();
            latestAutomergeSync().settleDurableTeardown.mockReturnValueOnce(settlement.promise);

            sessionRuntimePrimitives.cleanup();
            const first = sessionRuntimePrimitives.settleRetainedTeardown();
            const second = sessionRuntimePrimitives.settleRetainedTeardown();

            expect(second).toBe(first);
            expect(latestAutomergeSync().settleDurableTeardown).toHaveBeenCalledOnce();

            settlement.resolve();
            await expect(first).resolves.toBeUndefined();
            await expect(second).resolves.toBeUndefined();
        });

        it('does not let a delayed leave tear down a replacement session', async () => {
            await createSession('Session A');
            const sessionAManager = latestPeerManager();
            const sessionASync = latestAutomergeSync();
            sessionAManager.getConnectedPeerIds.mockReturnValue(['peer-a']);
            const sendEntered = Promise.withResolvers<void>();
            const releaseSend = Promise.withResolvers<void>();
            sessionAManager.sendCrdtSyncBuffered.mockImplementation(async () => {
                sendEntered.resolve();
                await releaseSend.promise;
            });

            const leavingSessionA = leaveSession();
            await sendEntered.promise;
            expect(sessionASync.stop).toHaveBeenCalledTimes(1);

            const creatingSessionB = createSession('Session B');
            await Promise.resolve();
            expect(peerConnectionMock.instances).toHaveLength(1);

            releaseSend.resolve();
            await leavingSessionA;
            const sessionBId = await creatingSessionB;
            const sessionBManager = latestPeerManager();

            expect(sessionRuntimePrimitives.state.peerManager).toBe(sessionBManager);
            expect(sessionBManager.closeAll).not.toHaveBeenCalled();
            expect(collaborationStore.value).toMatchObject({
                isEnabled: true,
                sessionId: sessionBId,
                localName: 'Session B',
                isHost: true,
            });
        });

        it('serializes concurrent leaves and lets the second call retry failed durable teardown', async () => {
            await createSession('Session A');
            const sessionAManager = latestPeerManager();
            sessionAManager.getConnectedPeerIds.mockReturnValue(['peer-a']);
            const send = Promise.withResolvers<void>();
            sessionAManager.sendCrdtSyncBuffered.mockReturnValueOnce(send.promise);
            const persistence = Promise.withResolvers<void>();
            const cleanupError = new Error('cleanup failed');
            crdtMock.persistCrdtProject.mockReturnValueOnce(persistence.promise);

            const firstLeave = leaveSession();
            await vi.waitFor(() => expect(sessionAManager.sendCrdtSyncBuffered).toHaveBeenCalledOnce());
            const secondLeave = leaveSession();
            send.resolve();
            await vi.waitFor(() => expect(crdtMock.persistCrdtProject).toHaveBeenCalled());
            persistence.reject(cleanupError);

            await expect(firstLeave).rejects.toBe(cleanupError);
            await expect(secondLeave).resolves.toBeUndefined();
            expect(sessionAManager.sendCrdtSyncBuffered).toHaveBeenCalledOnce();
        });

        it('keeps cleanup persistence failure reportable when leave is repeated after cleanup', async () => {
            await createSession('Session A');
            const persistence = Promise.withResolvers<void>();
            crdtMock.persistCrdtProject.mockReturnValueOnce(persistence.promise);

            const cleanupError = new Error('cleanup failed');
            const firstLeave = leaveSession();
            await vi.waitFor(() => expect(crdtMock.persistCrdtProject).toHaveBeenCalled());
            persistence.reject(cleanupError);
            await expect(firstLeave).rejects.toBe(cleanupError);
            await expect(leaveSession()).resolves.toBeUndefined();
            expect(crdtMock.persistCrdtProject).toHaveBeenCalledTimes(2);
        });

        it('does not persist or settle handoffs until branch restoration succeeds', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-branch-retry');
            await sessionRuntimePrimitives.startBranchSync(true);
            crdtMock.endBranchSession
                .mockResolvedValueOnce('write-failed')
                .mockResolvedValueOnce('write-failed')
                .mockResolvedValueOnce('restored');

            sessionRuntimePrimitives.cleanup();
            await expect(sessionRuntimePrimitives.settleRetainedTeardown()).rejects.toThrow(
                'Pre-session branch state could not be persisted'
            );
            expect(latestAutomergeSync().settleDurableTeardown).not.toHaveBeenCalled();
            expect(crdtMock.runCrdtPersistenceBarrier).not.toHaveBeenCalled();

            await expect(sessionRuntimePrimitives.settleRetainedTeardown()).resolves.toBeUndefined();
            expect(latestAutomergeSync().settleDurableTeardown).toHaveBeenCalledOnce();
            expect(crdtMock.runCrdtPersistenceBarrier).toHaveBeenCalledOnce();
        });

        it('retains final exact persistence after supersession and retries it explicitly', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-superseded-persist');
            sessionRuntimePrimitives.cleanup();
            crdtMock.runCrdtPersistenceBarrier.mockResolvedValueOnce({
                status: 'superseded',
                durable: {
                    write: 'committed',
                    authority: { epoch: 'test', revision: 2, rootLineage: 'main' },
                },
            });

            await expect(sessionRuntimePrimitives.settleRetainedTeardown()).rejects.toThrow(
                'Collaboration teardown persistence was superseded'
            );
            await expect(sessionRuntimePrimitives.settleRetainedTeardown()).resolves.toBeUndefined();
            expect(crdtMock.runCrdtPersistenceBarrier).toHaveBeenCalledTimes(2);
        });

        it('ignores retained callbacks from a replaced session', async () => {
            await createSession('Session A');
            const sessionAManager = latestPeerManager();
            const sessionASync = latestAutomergeSync();
            const sessionATransfer = latestAssetTransfer();

            await createSession('Session B');
            const sessionBManager = latestPeerManager();
            const sessionBState = collaborationStore.value;

            sessionAManager.callbacks.onMessage({
                peerId: 'stale-peer',
                message: {
                    type: 'peer-info',
                    peer: makePeer({ id: 'stale-peer', name: 'Stale peer' }),
                },
            });
            sessionAManager.callbacks.onConnected('stale-peer');
            sessionAManager.callbacks.onDisconnected('stale-peer');
            sessionAManager.callbacks.onSendError({ peerId: 'stale-peer', error: new Error('stale send') });
            sessionASync.hooks.onPersistError?.(new Error('stale persist'));
            sessionASync.hooks.onSyncQuarantine?.({
                peerId: 'stale-peer',
                docId: 'root',
                error: new Error('stale quarantine'),
            });
            sessionATransfer.options.onTransferFailed('stale-hash', 'stale transfer', 'cooldown');
            sessionATransfer.options.onTransferFailed('stale-hash', 'stale transfer', 'abandoned');

            expect(sessionRuntimePrimitives.state.peerManager).toBe(sessionBManager);
            expect(collaborationStore.value).toEqual(sessionBState);
        });

        it('preserves a created session when an older pending join finishes decoding', async () => {
            const decompression = Promise.withResolvers<string>();
            const decompressInvite = vi
                .spyOn(sessionRuntimePrimitives, 'decompressInvite')
                .mockReturnValueOnce(decompression.promise);
            const joining = joinSession('invite', 'Joining session');

            const sessionBId = await createSession('Session B');
            const sessionBManager = latestPeerManager();
            decompression.resolve(
                JSON.stringify({
                    type: 'offer',
                    peerId: 'host-peer',
                    name: 'Host',
                    sessionId: 'old-session',
                    sdp: 'offer-sdp',
                    pendingPeerId: 'old-joiner',
                    sessionSecret: 'old-secret',
                })
            );

            await expect(joining).rejects.toThrow('Join attempt was superseded');
            expect(sessionRuntimePrimitives.state.peerManager).toBe(sessionBManager);
            expect(collaborationStore.value).toMatchObject({
                isEnabled: true,
                sessionId: sessionBId,
                localName: 'Session B',
                error: null,
            });
            decompressInvite.mockRestore();
        });

        it('tears down every subsystem and clears session state', async () => {
            const peerManager = await sessionRuntimePrimitives.initialize('project-owner-1');
            const automergeSync = latestAutomergeSync();

            sessionRuntimePrimitives.cleanup();

            expect(automergeSync.stop).toHaveBeenCalledTimes(1);
            expect(crdtMock.cleanupProjectionBridge).toHaveBeenCalledTimes(1);
            expect(peerManager.closeAll).toHaveBeenCalledTimes(1);

            expect(sessionRuntimePrimitives.state.peerManager).toBeNull();
            expect(sessionRuntimePrimitives.state.automergeSync).toBeNull();
            expect(sessionRuntimePrimitives.state.assetTransfer).toBeNull();
        });

        // The secret authorises relay room membership, so a session that has
        // been torn down must not leave one behind for the next join to reuse.
        it('clears the room secret so a torn-down session cannot authorise a join', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            sessionRuntimePrimitives.state.sessionSecret = 'room-secret-1';

            sessionRuntimePrimitives.cleanup();

            expect(sessionRuntimePrimitives.state.sessionSecret).toBeNull();
        });

        // Dropping the reference alone leaves in-flight transfers holding
        // partial chunk buffers and armed stall timers that fire against a
        // torn-down session.
        it('disposes transport state without releasing durable staged ownership', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            const assetTransfer = latestAssetTransfer();

            sessionRuntimePrimitives.cleanup();

            expect(assetTransfer.dispose).toHaveBeenCalledTimes(1);
            expect(assetTransfer.releaseStagedAsset).not.toHaveBeenCalled();
        });

        it('is safe to call when no session is active', async () => {
            expect(() => sessionRuntimePrimitives.cleanup()).not.toThrow();
        });
    });

    describe('canApplySync (AutomergeSync hooks built at initialize())', () => {
        it('surfaces a post-persist failure from the current session', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState());

            latestAutomergeSync().hooks.onPostPersistError?.(new Error('handoff failed'));

            expect(collaborationStore.value?.error).toBe(
                'Could not update ownership of shared audio. Restarting safely retries it.'
            );
        });

        it('ignores a retained post-persist failure from a replaced session', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            const oldHooks = latestAutomergeSync().hooks;
            sessionRuntimePrimitives.cleanup();
            await sessionRuntimePrimitives.initialize('project-owner-2');
            const sessionBState = makeState({ sessionId: 'session-b', localName: 'Session B' });
            collaborationStore.set(sessionBState);

            oldHooks.onPostPersistError?.(new Error('old handoff failed'));

            expect(collaborationStore.value).toEqual(sessionBState);
        });

        it('rejects every sync decision made by a replaced session', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1', { rebindToSynchronizedOwner: true });
            const oldHooks = latestAutomergeSync().hooks;
            sessionRuntimePrimitives.cleanup();
            await sessionRuntimePrimitives.initialize('project-owner-2');
            collaborationStore.set(makeState({ peers: [makePeer({ id: 'host-1', isHost: true })] }));

            expect(oldHooks.captureSyncAcceptance?.({ peerId: 'host-1', docId: 'root' })).toEqual({
                accepted: false,
                senderIsHost: false,
            });
            expect(oldHooks.canApplySync?.('host-1', 'root')).toBe(false);
            expect(oldHooks.getProtectedProjectId?.({ peerId: 'host-1', docId: 'root' })).toBeUndefined();
            await expect(
                oldHooks.prepareSyncPersistence?.({
                    peerId: 'host-1',
                    docId: 'root',
                    projectId: 'project-owner-1',
                    rootHeads: ['old-head'],
                    senderIsHost: true,
                })
            ).rejects.toThrow('superseded');
        });

        it('always allows syncs sent by the host, even for branch metadata', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState({ peers: [makePeer({ id: 'host-1', isHost: true })] }));

            const { canApplySync } = latestAutomergeSync().hooks;
            expect(canApplySync?.('host-1', '__branches__')).toBe(true);
        });

        it('rejects branch-metadata syncs from a non-host sender', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState({ peers: [makePeer({ id: 'peer-2' })] }));

            const { canApplySync } = latestAutomergeSync().hooks;
            expect(canApplySync?.('peer-2', '__branches__')).toBe(false);
        });

        it('applies a non-host peer sync to the root doc — an invite is unconditional write access', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState({ peers: [makePeer({ id: 'peer-2' })] }));

            const { canApplySync } = latestAutomergeSync().hooks;
            expect(canApplySync?.('peer-2', 'root')).toBe(true);
        });

        it('applies a non-host peer sync to a branch content doc (only __branches__ is host-only)', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState({ peers: [makePeer({ id: 'peer-2' })] }));

            const { canApplySync } = latestAutomergeSync().hooks;
            expect(canApplySync?.('peer-2', 'branch_abc')).toBe(true);
        });

        it('applies a sync from a peer the store has never seen (no join-time gate)', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState({ peers: [] }));

            const { canApplySync } = latestAutomergeSync().hooks;
            expect(canApplySync?.('unknown-peer', 'root')).toBe(true);
        });

        it('surfaces a store error when a received sync fails to persist', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState());

            latestAutomergeSync().hooks.onPersistError?.(new Error('boom'));

            expect(collaborationStore.value?.error).toBe('Failed to save received changes locally.');
        });

        /**
         * Turns red on: `setPeerSyncQuarantined(peerId, true)` in the
         * `onSyncQuarantine` hook. Routing this through
         * `setCollaborationError` instead puts it in the single `error` slot,
         * which every transient writer overwrites.
         */
        it('records a quarantined peer in durable state rather than the transient error slot', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState({ peers: [makePeer({ id: 'peer-2' })] }));
            latestPeerManager().getConnectedPeerIds.mockReturnValue(['peer-2', 'peer-3']);

            latestAutomergeSync().hooks.onSyncQuarantine?.({
                peerId: 'peer-2',
                docId: 'root',
                error: new Error('sanitation failed'),
            });

            expect(collaborationStore.value?.quarantinedPeerIds).toEqual(['peer-2']);
            expect(collaborationStore.value?.peers[0]?.syncHealth).toBe('diverged');
            expect(latestPeerManager().sendCrdtSync.mock.calls).toEqual([
                [
                    {
                        peerId: 'peer-2',
                        message: { type: 'sync-channel-quarantined', peerId: 'peer-2' },
                    },
                ],
                [
                    {
                        peerId: 'peer-3',
                        message: { type: 'sync-channel-quarantined', peerId: 'peer-2' },
                    },
                ],
            ]);
        });

        it('disconnects only the peer with an unrelated project and leaves the error in the store', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            const bystander = makePeer({ id: 'peer-3', name: 'Bo' });
            collaborationStore.set(
                makeState({ isHost: true, peers: [makePeer({ id: 'peer-2', name: 'Ada' }), bystander] })
            );
            const message =
                'Disconnected Ada: they have a different project open, so their changes were not added. Your project was not changed.';

            latestAutomergeSync().hooks.onUnrelatedProject?.({ peerId: 'peer-2' });
            latestAutomergeSync().hooks.onSendError?.({
                peerId: 'peer-2',
                docId: 'root',
                error: new Error('channel closed'),
            });

            expect(latestPeerManager().removePeer.mock.calls).toEqual([['peer-2']]);
            expect(latestAutomergeSync().forgetPeer.mock.calls).toEqual([['peer-2']]);
            expect(collaborationStore.value?.peers).toEqual([bystander]);
            expect(collaborationStore.value?.error).toBe(message);
        });

        it('tells a joiner the host has a different project open', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState({ peers: [makePeer({ id: 'host-1', isHost: true })] }));

            latestAutomergeSync().hooks.onUnrelatedProject?.({ peerId: 'host-1' });

            expect(latestPeerManager().removePeer.mock.calls).toEqual([['host-1']]);
            expect(collaborationStore.value?.error).toBe(
                'Could not join: the host has a different project open. Your project was not changed.'
            );
            expect(collaborationStore.value?.connectionStatus).toBe('disconnected');
        });

        it('lists a peer once however many of its documents are quarantined', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState());

            const { onSyncQuarantine } = latestAutomergeSync().hooks;
            onSyncQuarantine?.({ peerId: 'peer-2', docId: 'root', error: new Error('x') });
            onSyncQuarantine?.({ peerId: 'peer-2', docId: 'branch_a', error: new Error('y') });

            expect(collaborationStore.value?.quarantinedPeerIds).toEqual(['peer-2']);
        });

        /**
         * Turns red on: `setPeerSyncQuarantined(peerId, false)` in the
         * `onSyncQuarantineLifted` hook. The row has to come down with the
         * quarantine, or it outlives the peer it describes.
         */
        it('retires the durable record when the quarantine is lifted', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState({ quarantinedPeerIds: ['peer-2'] }));

            latestAutomergeSync().hooks.onSyncQuarantineLifted?.({ peerId: 'peer-2' });

            expect(collaborationStore.value?.quarantinedPeerIds).toEqual([]);
        });
    });

    describe('handlePeerMessage (routed through the captured onMessage callback)', () => {
        it('records the detector when this local peer is the named quarantined sender', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(
                makeState({
                    localPeerId: 'local-1',
                    peers: [makePeer({ id: 'detector-peer' })],
                })
            );

            latestPeerManager().callbacks.onMessage({
                peerId: 'detector-peer',
                message: { type: 'sync-channel-quarantined', peerId: 'local-1' },
            });

            expect(collaborationStore.value?.quarantinedPeerIds).toEqual(['detector-peer']);
            expect(collaborationStore.value?.peers[0]?.syncHealth).toBe('diverged');
        });

        it('records the named diverged peer when a connected detector reports it', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(
                makeState({
                    localPeerId: 'local-1',
                    peers: [makePeer({ id: 'detector-peer' }), makePeer({ id: 'diverged-peer' })],
                })
            );

            latestPeerManager().callbacks.onMessage({
                peerId: 'detector-peer',
                message: { type: 'sync-channel-quarantined', peerId: 'diverged-peer' },
            });

            expect(collaborationStore.value?.quarantinedPeerIds).toEqual(['diverged-peer']);
            expect(collaborationStore.value?.peers[1]?.syncHealth).toBe('diverged');
        });

        /**
         * Turns red on: requiring `message.peerId` to already be in `state.peers`.
         * A third joiner's roster is often only the host, so a host report that
         * names sibling joiner J1 would otherwise be dropped.
         */
        it('records a sibling joiner named by the host even when the local roster is only the host', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(
                makeState({
                    localPeerId: 'local-j2',
                    peers: [makePeer({ id: 'host-1', isHost: true })],
                })
            );

            latestPeerManager().callbacks.onMessage({
                peerId: 'host-1',
                message: { type: 'sync-channel-quarantined', peerId: 'joiner-j1' },
            });

            expect(collaborationStore.value?.quarantinedPeerIds).toEqual(['joiner-j1']);
        });

        it('keeps a local diverged flag when legacy peer-info omits sync health', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(
                makeState({
                    localPeerId: 'local-1',
                    peers: [makePeer({ id: 'detector-peer' }), makePeer({ id: 'diverged-peer' })],
                })
            );
            latestPeerManager().callbacks.onMessage({
                peerId: 'detector-peer',
                message: { type: 'sync-channel-quarantined', peerId: 'diverged-peer' },
            });

            const legacyPeer = makePeer({ id: 'diverged-peer' }) as Partial<PeerInfo>;
            delete legacyPeer.syncHealth;
            latestPeerManager().callbacks.onMessage({
                peerId: 'diverged-peer',
                message: { type: 'peer-info', peer: legacyPeer as PeerInfo },
            });

            expect(collaborationStore.value?.quarantinedPeerIds).toEqual(['diverged-peer']);
            expect(collaborationStore.value?.peers[1]?.syncHealth).toBe('diverged');
        });

        it('routes an asset crdt-sync message to the asset transfer subsystem', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            const message: PeerMessage = { type: 'crdt-sync', docId: DOC_ID_ASSET, data: 'payload' };

            latestPeerManager().callbacks.onMessage({ peerId: 'peer-1', message });

            expect(latestAssetTransfer().handleMessage).toHaveBeenCalledWith('peer-1', message);
            expect(latestAutomergeSync().handlePeerMessage).not.toHaveBeenCalled();
        });

        it('no longer special-cases __permissions__ — it falls through to automerge sync, which drops it as an unknown doc', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            const message: PeerMessage = { type: 'crdt-sync', docId: '__permissions__', data: 'payload' };

            latestPeerManager().callbacks.onMessage({ peerId: 'peer-1', message });

            expect(latestAutomergeSync().handlePeerMessage).toHaveBeenCalledWith({ peerId: 'peer-1', message });
        });

        it('routes every other crdt-sync message to automerge sync', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            const message: PeerMessage = { type: 'crdt-sync', docId: 'root', data: 'payload' };

            latestPeerManager().callbacks.onMessage({ peerId: 'peer-1', message });

            expect(latestAutomergeSync().handlePeerMessage).toHaveBeenCalledWith({ peerId: 'peer-1', message });
        });

        it('sanitizes and forwards presence from a peer already known to the store', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState({ peers: [makePeer({ id: 'peer-1', lastSeen: 0 })] }));
            const listener = vi.fn();
            sessionRuntimePrimitives.presenceListeners.add(listener);

            const longName = 'x'.repeat(100);
            const message: PeerMessage = {
                type: 'presence',
                data: { peerId: 'peer-1', name: longName, color: 'javascript:alert(1)' },
            };

            latestPeerManager().callbacks.onMessage({ peerId: 'peer-1', message });

            expect(listener).toHaveBeenCalledTimes(1);
            const [sanitized] = listener.mock.calls[0] as [{ name: string; color: string }];
            expect(sanitized.name).toHaveLength(64);
            expect(sanitized.color).toBe('#888888');
            expect(collaborationStore.value?.peers[0]?.lastSeen).toBeGreaterThan(0);
        });

        it('ignores presence from a peer the store does not know', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState({ peers: [] }));
            const listener = vi.fn();
            sessionRuntimePrimitives.presenceListeners.add(listener);

            const message: PeerMessage = {
                type: 'presence',
                data: { peerId: 'peer-1', name: 'Bob', color: '#3b82f6' },
            };

            latestPeerManager().callbacks.onMessage({ peerId: 'peer-1', message });

            expect(listener).not.toHaveBeenCalled();
        });

        it('keeps a mounted presence subscriber alive across a leave→rejoin cycle (regression: cleanup cleared app-lifetime listeners)', async () => {
            const listener = vi.fn();
            const unsubscribe = onPresence(listener);

            // Session 1 ends: leave/create/join all run cleanup().
            await sessionRuntimePrimitives.initialize('project-owner-1');
            sessionRuntimePrimitives.cleanup();

            // Session 2: the overlay hook never re-subscribes — the same
            // registration must still receive presence.
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState({ peers: [makePeer({ id: 'peer-1' })] }));
            latestPeerManager().callbacks.onMessage({
                peerId: 'peer-1',
                message: { type: 'presence', data: { peerId: 'peer-1', name: 'Bob', color: '#3b82f6' } },
            });

            expect(listener).toHaveBeenCalledTimes(1);

            // The subscriber still owns its registration: disposing works.
            unsubscribe();
            latestPeerManager().callbacks.onMessage({
                peerId: 'peer-1',
                message: { type: 'presence', data: { peerId: 'peer-1', name: 'Bob', color: '#3b82f6' } },
            });
            expect(listener).toHaveBeenCalledTimes(1);
        });

        it('adds a newly seen peer from a peer-info message without trusting its self-claimed host flag', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState({ localPeerId: 'local-1', peers: [] }));

            latestPeerManager().callbacks.onMessage({
                peerId: 'peer-2',
                message: { type: 'peer-info', peer: makePeer({ id: 'peer-2', isHost: true }) },
            });

            expect(collaborationStore.value?.peers).toHaveLength(1);
            expect(collaborationStore.value?.peers[0]?.isHost).toBe(false);
        });

        it('bounds sender-controlled identity fields from a peer-info message with the presence limits', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState({ localPeerId: 'local-1', peers: [] }));

            latestPeerManager().callbacks.onMessage({
                peerId: 'peer-2',
                message: {
                    type: 'peer-info',
                    peer: makePeer({ id: 'peer-2', name: 'x'.repeat(100), color: 'javascript:alert(1)' }),
                },
            });

            expect(collaborationStore.value?.peers[0]?.name).toHaveLength(64);
            expect(collaborationStore.value?.peers[0]?.color).toBe('#888888');
        });

        it('rejects a peer-info carrying an over-length peer id instead of storing it', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState({ localPeerId: 'local-1', peers: [] }));

            latestPeerManager().callbacks.onMessage({
                peerId: 'peer-2',
                message: { type: 'peer-info', peer: makePeer({ id: 'x'.repeat(5000) }) },
            });

            expect(collaborationStore.value?.peers).toHaveLength(0);
        });

        it('adopts a host-assigned color from a peer-info message describing ourselves', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(
                makeState({
                    localPeerId: 'local-1',
                    localColor: '#3b82f6',
                    isHost: false,
                    peers: [makePeer({ id: 'host-1', isHost: true })],
                })
            );

            latestPeerManager().callbacks.onMessage({
                peerId: 'host-1',
                message: { type: 'peer-info', peer: makePeer({ id: 'local-1', color: '#ef4444' }) },
            });

            expect(collaborationStore.value?.localColor).toBe('#ef4444');
            expect(collaborationStore.value?.peers).toHaveLength(1);
        });

        it('sanitizes a host-assigned color before adopting it as localColor', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(
                makeState({
                    localPeerId: 'local-1',
                    localColor: '#3b82f6',
                    isHost: false,
                    peers: [makePeer({ id: 'host-1', isHost: true })],
                })
            );

            latestPeerManager().callbacks.onMessage({
                peerId: 'host-1',
                message: { type: 'peer-info', peer: makePeer({ id: 'local-1', color: 'url(javascript:alert(1))' }) },
            });

            expect(collaborationStore.value?.localColor).toBe('#888888');
        });

        it('removes a peer on a self-issued peer-leave message', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState({ peers: [makePeer({ id: 'peer-2' })] }));

            latestPeerManager().callbacks.onMessage({
                peerId: 'peer-2',
                message: { type: 'peer-leave', peerId: 'peer-2' },
            });

            expect(collaborationStore.value?.peers).toHaveLength(0);
            expect(latestPeerManager().removePeer).toHaveBeenCalledWith('peer-2');
        });

        it('ends the joined session when the host leaves via a self-issued peer-leave message', async () => {
            vi.useFakeTimers();
            await sessionRuntimePrimitives.initialize('project-owner-1');
            latestPeerManager().getConnectedPeerIds.mockReturnValue(['host-1']);
            collaborationStore.set(
                makeState({
                    isHost: false,
                    localPeerId: 'local-1',
                    connectionStatus: 'connected',
                    peers: [makePeer({ id: 'host-1', isHost: true })],
                })
            );
            sessionRuntimePrimitives.startPlayheadBroadcast();
            vi.advanceTimersByTime(250);
            const callsWhileConnected = latestPeerManager().broadcastPresence.mock.calls.length;
            expect(callsWhileConnected).toBeGreaterThan(0);

            latestPeerManager().callbacks.onMessage({
                peerId: 'host-1',
                message: { type: 'peer-leave', peerId: 'host-1' },
            });

            expect(collaborationStore.value?.peers).toEqual([]);
            expect(latestPeerManager().removePeer).toHaveBeenCalledWith('host-1');
            expect(collaborationStore.value?.connectionStatus).toBe('disconnected');
            expect(collaborationStore.value?.error).toMatch(/host disconnected/i);
            expect(collaborationStore.value?.error).toMatch(/session has ended/i);
            expect(collaborationStore.value?.error).toMatch(/local copy of the project is intact/i);
            // The ending is not an auto-leave: the local copy and the Leave action stay.
            expect(collaborationStore.value?.isEnabled).toBe(true);

            vi.advanceTimersByTime(1000);
            expect(latestPeerManager().broadcastPresence).toHaveBeenCalledTimes(callsWhileConnected);

            await leaveSession();

            expect(collaborationStore.value).toMatchObject({
                isEnabled: false,
                sessionId: null,
                connectionStatus: 'disconnected',
                error: null,
                peers: [],
            });
        });

        it('keeps the joined session running when a non-host peer leaves via a self-issued peer-leave message', async () => {
            vi.useFakeTimers();
            await sessionRuntimePrimitives.initialize('project-owner-1');
            latestPeerManager().getConnectedPeerIds.mockReturnValue(['host-1', 'peer-2']);
            collaborationStore.set(
                makeState({
                    isHost: false,
                    localPeerId: 'local-1',
                    connectionStatus: 'connected',
                    peers: [makePeer({ id: 'host-1', isHost: true }), makePeer({ id: 'peer-2' })],
                })
            );
            sessionRuntimePrimitives.startPlayheadBroadcast();
            vi.advanceTimersByTime(250);

            latestPeerManager().callbacks.onMessage({
                peerId: 'peer-2',
                message: { type: 'peer-leave', peerId: 'peer-2' },
            });

            expect(collaborationStore.value?.peers.map((peer) => peer.id)).toEqual(['host-1']);
            expect(collaborationStore.value?.connectionStatus).toBe('connected');
            expect(collaborationStore.value?.error).toBeNull();
            expect(collaborationStore.value?.isEnabled).toBe(true);

            const callsAfterLeave = latestPeerManager().broadcastPresence.mock.calls.length;
            vi.advanceTimersByTime(250);
            expect(latestPeerManager().broadcastPresence.mock.calls.length).toBeGreaterThan(callsAfterLeave);
        });

        it('ignores a third-party peer-leave that names the host', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(
                makeState({
                    isHost: false,
                    localPeerId: 'local-1',
                    connectionStatus: 'connected',
                    peers: [makePeer({ id: 'host-1', isHost: true }), makePeer({ id: 'peer-2' })],
                })
            );

            latestPeerManager().callbacks.onMessage({
                peerId: 'peer-2',
                message: { type: 'peer-leave', peerId: 'host-1' },
            });

            expect(collaborationStore.value?.peers.map((peer) => peer.id)).toEqual(['host-1', 'peer-2']);
            expect(collaborationStore.value?.connectionStatus).toBe('connected');
            expect(collaborationStore.value?.error).toBeNull();
        });

        it('does not end the host session when a joined peer leaves via a self-issued peer-leave message', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(
                makeState({
                    isHost: true,
                    localPeerId: 'host-1',
                    connectionStatus: 'connected',
                    peers: [makePeer({ id: 'peer-2' })],
                })
            );

            latestPeerManager().callbacks.onMessage({
                peerId: 'peer-2',
                message: { type: 'peer-leave', peerId: 'peer-2' },
            });

            expect(collaborationStore.value?.peers).toEqual([]);
            expect(collaborationStore.value?.connectionStatus).toBe('connected');
            expect(collaborationStore.value?.error).toBeNull();
            expect(collaborationStore.value?.isEnabled).toBe(true);
        });

        it('ignores a peer-leave message impersonating a different peer', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState({ peers: [makePeer({ id: 'peer-2' })] }));

            latestPeerManager().callbacks.onMessage({
                peerId: 'peer-3',
                message: { type: 'peer-leave', peerId: 'peer-2' },
            });

            expect(collaborationStore.value?.peers).toHaveLength(1);
        });

        /**
         * Turns red on: `removePeer` leaving a remote-only id in
         * `quarantinedPeerIds`. A host-relayed report never hits
         * `onSyncQuarantineLifted` on this node, so leave is the only drop.
         */
        it('clears a remote-only quarantine record when that peer is removed', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(
                makeState({
                    localPeerId: 'local-j2',
                    peers: [makePeer({ id: 'host-1', isHost: true })],
                    quarantinedPeerIds: ['joiner-j1'],
                })
            );

            latestPeerManager().callbacks.onMessage({
                peerId: 'joiner-j1',
                message: { type: 'peer-leave', peerId: 'joiner-j1' },
            });

            expect(collaborationStore.value?.quarantinedPeerIds).toEqual([]);
        });
    });

    describe('handlePeerConnected (routed through the captured onConnected callback)', () => {
        it('registers the peer with automerge sync and marks it connected (no role is granted)', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(
                makeState({
                    localPeerId: 'local-1',
                    localName: 'Me',
                    peers: [makePeer({ id: 'peer-1', isConnected: false })],
                })
            );

            latestPeerManager().callbacks.onConnected('peer-1');

            expect(latestAutomergeSync().addPeer).toHaveBeenCalledWith('peer-1');
            expect(collaborationStore.value?.peers[0]?.isConnected).toBe(true);
            expect(collaborationStore.value?.connectionStatus).toBe('connected');
            expect(latestPeerManager().sendCrdtSync).toHaveBeenCalledWith({
                peerId: 'peer-1',
                message: { type: 'peer-info', peer: expect.objectContaining({ id: 'local-1', name: 'Me' }) },
            });
        });

        it('re-announces the host-assigned color to a joiner once connected', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(
                makeState({
                    localPeerId: 'host-1',
                    isHost: true,
                    peers: [makePeer({ id: 'peer-1', color: '#ef4444' })],
                })
            );

            latestPeerManager().callbacks.onConnected('peer-1');

            expect(latestPeerManager().sendCrdtSync).toHaveBeenCalledTimes(2);
            const secondCall = latestPeerManager().sendCrdtSync.mock.calls[1] as [
                { peerId: string; message: { type: string } },
            ];
            expect(secondCall[0]).toMatchObject({ peerId: 'peer-1', message: { type: 'peer-info' } });
        });

        it('does not re-announce a color for a peer we have no record of yet', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState({ localPeerId: 'host-1', isHost: true, peers: [] }));

            latestPeerManager().callbacks.onConnected('peer-1');

            expect(latestPeerManager().sendCrdtSync).toHaveBeenCalledTimes(1);
        });

        it('cancels a pending disconnect cleanup when the peer reconnects in time', async () => {
            vi.useFakeTimers();
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState({ peers: [makePeer({ id: 'peer-1' })] }));

            latestPeerManager().callbacks.onDisconnected('peer-1');
            latestPeerManager().callbacks.onConnected('peer-1');
            vi.advanceTimersByTime(20_000);

            expect(collaborationStore.value?.peers.some((peer) => peer.id === 'peer-1')).toBe(true);
        });

        /**
         * Turns red on: `quarantinedPeerIds: []` in `handlePeerConnected`.
         * Admitting a new peer must not erase a live quarantine.
         */
        it('leaves quarantinedPeerIds intact when a new peer connects', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState({ peers: [makePeer({ id: 'peer-2' })] }));
            latestAutomergeSync().hooks.onSyncQuarantine?.({
                peerId: 'peer-2',
                docId: 'root',
                error: new Error('sanitation failed'),
            });
            expect(collaborationStore.value?.quarantinedPeerIds).toEqual(['peer-2']);

            latestPeerManager().callbacks.onConnected('peer-3');

            expect(collaborationStore.value?.quarantinedPeerIds).toEqual(['peer-2']);
        });
    });

    describe('handlePeerDisconnected (routed through the captured onDisconnected callback)', () => {
        it('marks the peer disconnected immediately and removes it after the grace period', async () => {
            vi.useFakeTimers();
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState({ connectionStatus: 'connected', peers: [makePeer({ id: 'peer-1' })] }));

            latestPeerManager().callbacks.onDisconnected('peer-1');

            expect(latestAutomergeSync().removePeer).toHaveBeenCalledWith('peer-1');
            expect(collaborationStore.value?.peers[0]?.isConnected).toBe(false);
            expect(collaborationStore.value?.connectionStatus).toBe('disconnected');

            vi.advanceTimersByTime(15_000);

            expect(collaborationStore.value?.peers).toHaveLength(0);
            expect(latestPeerManager().removePeer).toHaveBeenCalledWith('peer-1');
        });

        it('keeps connectionStatus connected while another peer is still connected', async () => {
            vi.useFakeTimers();
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(
                makeState({
                    connectionStatus: 'connected',
                    peers: [makePeer({ id: 'peer-1' }), makePeer({ id: 'peer-2' })],
                })
            );

            latestPeerManager().callbacks.onDisconnected('peer-1');

            expect(collaborationStore.value?.connectionStatus).toBe('connected');
        });

        /** A joiner whose only peer is the host, mid-session with a live broadcast. */
        async function startJoinerWithHost(): Promise<void> {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            latestPeerManager().getConnectedPeerIds.mockReturnValue(['host-1']);
            collaborationStore.set(
                makeState({
                    isHost: false,
                    localPeerId: 'local-1',
                    connectionStatus: 'connected',
                    peers: [makePeer({ id: 'host-1', isHost: true })],
                })
            );
            sessionRuntimePrimitives.startPlayheadBroadcast();
            vi.advanceTimersByTime(250);
        }

        it('surfaces session end and stops the playhead broadcast once the HOST cleanup timer elapses', async () => {
            vi.useFakeTimers();
            await startJoinerWithHost();
            expect(latestPeerManager().broadcastPresence.mock.calls.length).toBeGreaterThan(0);

            latestPeerManager().callbacks.onDisconnected('host-1');

            // Nothing is declared over yet: `disconnected` is a transient ICE
            // state, and the grace timer is what decides the host is really gone.
            expect(collaborationStore.value?.error).toBeNull();

            vi.advanceTimersByTime(15_000);

            expect(collaborationStore.value?.connectionStatus).toBe('disconnected');
            expect(collaborationStore.value?.error).toMatch(/host disconnected/i);
            expect(collaborationStore.value?.error).toMatch(/session has ended/i);
            // No silent auto-leave: the session state (and the local project
            // copy) stays until the user explicitly leaves.
            expect(collaborationStore.value?.isEnabled).toBe(true);

            // The playhead broadcast interval is stopped, not left ticking
            // into a dead session.
            const callsAtDeparture = latestPeerManager().broadcastPresence.mock.calls.length;
            vi.advanceTimersByTime(1000);
            expect(latestPeerManager().broadcastPresence).toHaveBeenCalledTimes(callsAtDeparture);
        });

        it('surfaces session end and stops the playhead broadcast when the host says it is leaving', async () => {
            vi.useFakeTimers();
            await startJoinerWithHost();

            latestPeerManager().callbacks.onMessage({
                peerId: 'host-1',
                message: { type: 'peer-leave', peerId: 'host-1' },
            });

            expect(collaborationStore.value?.connectionStatus).toBe('disconnected');
            expect(collaborationStore.value?.error).toMatch(/host disconnected/i);
            expect(collaborationStore.value?.peers).toEqual([]);
            const callsAtDeparture = latestPeerManager().broadcastPresence.mock.calls.length;
            vi.advanceTimersByTime(1000);
            expect(latestPeerManager().broadcastPresence).toHaveBeenCalledTimes(callsAtDeparture);
        });

        it('treats a host disconnect that recovers inside the grace period as a blip, not a session end', async () => {
            vi.useFakeTimers();
            await startJoinerWithHost();

            latestPeerManager().callbacks.onDisconnected('host-1');
            vi.advanceTimersByTime(1000);
            latestPeerManager().callbacks.onConnected('host-1');
            vi.advanceTimersByTime(20_000);

            expect(collaborationStore.value?.connectionStatus).toBe('connected');
            expect(collaborationStore.value?.error).toBeNull();
            expect(collaborationStore.value?.peers.some((peer) => peer.id === 'host-1')).toBe(true);

            // The broadcast never stopped, so this joiner's playhead is still
            // reaching the other peers.
            const callsAfterRecovery = latestPeerManager().broadcastPresence.mock.calls.length;
            vi.advanceTimersByTime(250);
            expect(latestPeerManager().broadcastPresence.mock.calls.length).toBeGreaterThan(callsAfterRecovery);
        });

        it('clears the session-ended error and restarts the broadcast when the host comes back after departing', async () => {
            vi.useFakeTimers();
            await startJoinerWithHost();

            latestPeerManager().callbacks.onDisconnected('host-1');
            vi.advanceTimersByTime(15_000);
            expect(collaborationStore.value?.error).toMatch(/session has ended/i);
            const callsWhileEnded = latestPeerManager().broadcastPresence.mock.calls.length;

            latestPeerManager().callbacks.onConnected('host-1');

            expect(collaborationStore.value?.connectionStatus).toBe('connected');
            expect(collaborationStore.value?.error).toBeNull();

            vi.advanceTimersByTime(250);
            expect(latestPeerManager().broadcastPresence.mock.calls.length).toBeGreaterThan(callsWhileEnded);
        });

        /**
         * Turns red on: `handlePeerDisconnected` calling
         * `automergeSync.forgetPeer` (or `removePeer` clearing quarantines
         * again) on the immediate path. `onDisconnected` also fires on the
         * transient ICE `disconnected` state, so lifting a quarantine there
         * replays the failing exchange on every Wi-Fi flap.
         */
        it('does not forget a peer on the immediate, transient disconnect path', async () => {
            vi.useFakeTimers();
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState({ connectionStatus: 'connected', peers: [makePeer({ id: 'peer-1' })] }));

            latestPeerManager().callbacks.onDisconnected('peer-1');

            expect(latestAutomergeSync().removePeer).toHaveBeenCalledWith('peer-1');
            expect(latestAutomergeSync().forgetPeer).not.toHaveBeenCalled();
        });

        /**
         * Turns red on: `sessionState.automergeSync?.forgetPeer(peerId)` in
         * the module-level `removePeer`. The cleanup timer is the only place
         * that decides a peer really went away, so it is the only thing
         * allowed to reopen a channel closed against it.
         */
        it('forgets the peer once the durable cleanup timer elapses', async () => {
            vi.useFakeTimers();
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState({ connectionStatus: 'connected', peers: [makePeer({ id: 'peer-1' })] }));

            latestPeerManager().callbacks.onDisconnected('peer-1');
            vi.advanceTimersByTime(15_000);

            expect(latestAutomergeSync().forgetPeer).toHaveBeenCalledWith('peer-1');
        });

        it('does not declare the session ended when a non-host peer disconnects', async () => {
            vi.useFakeTimers();
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(
                makeState({
                    isHost: false,
                    connectionStatus: 'connected',
                    peers: [makePeer({ id: 'host-1', isHost: true }), makePeer({ id: 'peer-2' })],
                })
            );

            latestPeerManager().callbacks.onDisconnected('peer-2');

            expect(collaborationStore.value?.connectionStatus).toBe('connected');
            expect(collaborationStore.value?.error).toBeNull();
        });
    });

    describe('startBranchSync / stopBranchSync (via startBranchSync() and cleanup())', () => {
        beforeEach(async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
        });

        it('seeds the __branches__ doc from the current branch list when hosting', async () => {
            branchStoreMock.value = { branches: [{ id: 'b1' }], activeBranchId: 'b1' };

            await sessionRuntimePrimitives.startBranchSync(true);

            expect(crdtMock.removeCrdtDoc).toHaveBeenCalledWith('__branches__');
            expect(crdtMock.createCrdtDoc).toHaveBeenCalledWith('__branches__');
            expect(crdtMock.beginBranchSession).toHaveBeenCalledTimes(1);
            expect(sessionRuntimePrimitives.state.branchSession).toEqual({ owner: 'owner-mock' });

            const seedCall = crdtMock.mutateCrdtDoc.mock.calls.find(
                (call) => (call[0] as { id: string }).id === '__branches__'
            ) as [{ id: string; changeFn: (doc: Record<string, unknown>) => void }];
            const doc: Record<string, unknown> = {};
            seedCall[0].changeFn(doc);
            expect(doc.branches).toEqual([{ id: 'b1' }]);
        });

        it('does not seed the doc when joining as a non-host', async () => {
            await sessionRuntimePrimitives.startBranchSync(false);

            expect(crdtMock.removeCrdtDoc).not.toHaveBeenCalled();
            expect(crdtMock.createCrdtDoc).not.toHaveBeenCalled();
        });

        it('mirrors local branch mutations into the doc when a doc already exists', async () => {
            crdtMock.hasCrdtDoc.mockReturnValue(true);
            await sessionRuntimePrimitives.startBranchSync(true);
            const branchStoreListener = branchStoreMock.subscribe.mock.calls.at(-1)![0] as (
                state: { branches: unknown[]; activeBranchId: string } | null
            ) => void;
            crdtMock.mutateCrdtDoc.mockClear();

            branchStoreListener({ branches: [{ id: 'mirrored' }], activeBranchId: 'b1' });

            expect(crdtMock.mutateCrdtDoc).toHaveBeenCalledTimes(1);
            const [{ id, changeFn }] = crdtMock.mutateCrdtDoc.mock.calls[0] as [
                { id: string; changeFn: (doc: Record<string, unknown>) => void },
            ];
            expect(id).toBe('__branches__');
            const doc: Record<string, unknown> = {};
            changeFn(doc);
            expect(doc.branches).toEqual([{ id: 'mirrored' }]);
        });

        it('defers local branch metadata until its document transition commits', async () => {
            let finishTransition: ((outcome: 'aborted' | 'committed') => void) | undefined;
            const transition = new Promise<'aborted' | 'committed'>((resolve) => {
                finishTransition = resolve;
            });
            crdtMock.hasCrdtDoc.mockReturnValue(true);
            crdtMock.waitForCrdtDocumentTransition.mockReturnValue(transition);
            await sessionRuntimePrimitives.startBranchSync(true);
            const branchStoreListener = branchStoreMock.subscribe.mock.calls.at(-1)![0] as (
                state: { branches: unknown[]; activeBranchId: string } | null
            ) => void;
            crdtMock.mutateCrdtDoc.mockClear();

            branchStoreListener({ branches: [{ id: 'committed' }], activeBranchId: 'b1' });

            expect(crdtMock.mutateCrdtDoc).not.toHaveBeenCalled();
            finishTransition?.('committed');
            await transition;
            await Promise.resolve();

            expect(crdtMock.mutateCrdtDoc).toHaveBeenCalledTimes(1);
            const [{ id, changeFn }] = crdtMock.mutateCrdtDoc.mock.calls[0] as [
                { id: string; changeFn: (doc: Record<string, unknown>) => void },
            ];
            expect(id).toBe('__branches__');
            const doc: Record<string, unknown> = {};
            changeFn(doc);
            expect(doc.branches).toEqual([{ id: 'committed' }]);
        });

        it('drops provisional branch metadata when its document transition aborts', async () => {
            let finishTransition: ((outcome: 'aborted' | 'committed') => void) | undefined;
            const transition = new Promise<'aborted' | 'committed'>((resolve) => {
                finishTransition = resolve;
            });
            crdtMock.hasCrdtDoc.mockReturnValue(true);
            crdtMock.waitForCrdtDocumentTransition.mockReturnValue(transition);
            await sessionRuntimePrimitives.startBranchSync(true);
            const branchStoreListener = branchStoreMock.subscribe.mock.calls.at(-1)![0] as (
                state: { branches: unknown[]; activeBranchId: string } | null
            ) => void;
            crdtMock.mutateCrdtDoc.mockClear();

            branchStoreListener({ branches: [{ id: 'provisional' }], activeBranchId: 'b1' });

            finishTransition?.('aborted');
            await transition;
            await Promise.resolve();

            expect(crdtMock.mutateCrdtDoc).not.toHaveBeenCalled();
        });

        it('does not apply a deferred branch write after its session is replaced', async () => {
            const transition = Promise.withResolvers<'aborted' | 'committed'>();
            crdtMock.hasCrdtDoc.mockReturnValue(true);
            crdtMock.waitForCrdtDocumentTransition.mockReturnValue(transition.promise);
            await sessionRuntimePrimitives.startBranchSync(true);
            const branchStoreListener = branchStoreMock.subscribe.mock.calls.at(-1)![0] as (
                state: { branches: unknown[]; activeBranchId: string } | null
            ) => void;
            crdtMock.mutateCrdtDoc.mockClear();

            branchStoreListener({ branches: [{ id: 'session-a' }], activeBranchId: 'session-a' });
            sessionRuntimePrimitives.cleanup();
            await sessionRuntimePrimitives.initialize('project-owner-2');
            crdtMock.mutateCrdtDoc.mockClear();

            transition.resolve('committed');
            await transition.promise;
            await Promise.resolve();

            expect(crdtMock.mutateCrdtDoc).not.toHaveBeenCalled();
        });

        it('does not write a projection echo back into the doc', async () => {
            crdtMock.hasCrdtDoc.mockReturnValue(true);
            // What the store looks like straight after a projection: the list it
            // holds is the one already in the doc.
            crdtMock.getCrdtDoc.mockReturnValue({ branches: [{ id: 'echoed' }] });
            await sessionRuntimePrimitives.startBranchSync(true);
            const branchStoreListener = branchStoreMock.subscribe.mock.calls.at(-1)![0] as (
                state: { branches: unknown[]; activeBranchId: string } | null
            ) => void;
            crdtMock.mutateCrdtDoc.mockClear();

            branchStoreListener({ branches: [{ id: 'echoed' }], activeBranchId: 'b1' });

            expect(crdtMock.mutateCrdtDoc).not.toHaveBeenCalled();
        });

        it('does not write a projection echo back into the doc when the document orders the record keys differently', async () => {
            // The store builds a branch record in declaration order; Automerge
            // materialises a map with its keys sorted. The same record therefore
            // serialises two ways, and a key-order-sensitive comparison reads
            // the projection's own hydrate as a local change.
            const storeRecord = {
                branchId: 'b-take-2',
                name: 'Take 2',
                rootDocId: 'doc-take-2',
                sourceBranchId: 'main-branch-mock',
                createdAt: 1_700_000_000_000,
            };
            const docRecord = {
                branchId: 'b-take-2',
                createdAt: 1_700_000_000_000,
                name: 'Take 2',
                rootDocId: 'doc-take-2',
                sourceBranchId: 'main-branch-mock',
            };
            const doc = { branches: [docRecord] };
            crdtMock.hasCrdtDoc.mockReturnValue(true);
            crdtMock.getCrdtDoc.mockImplementation((docId: string) => (docId === '__branches__' ? doc : undefined));
            branchStoreMock.value = { branches: [], activeBranchId: 'main-branch-mock' };
            const branchStoreListener = () =>
                branchStoreMock.subscribe.mock.calls.at(-1)![0] as (
                    state: { branches: unknown[]; activeBranchId: string } | null
                ) => void;
            // The durable projection hydrates the store with the store-shaped
            // list before it reports committed.
            crdtMock.projectBranchSession.mockImplementation(() => {
                const hydrated = { branches: [storeRecord], activeBranchId: 'main-branch-mock' };
                branchStoreMock.value = hydrated;
                branchStoreListener()(hydrated);
                return Promise.resolve({ status: 'committed' as const, revision: 1 });
            });

            await sessionRuntimePrimitives.startBranchSync(false);
            const crdtChangeListener = crdtMock.subscribeToCrdtChanges.mock.calls.at(-1)![0] as (
                docId?: string
            ) => void;
            crdtMock.mutateCrdtDoc.mockClear();

            crdtChangeListener('__branches__');

            expect(crdtMock.projectBranchSession).toHaveBeenCalledTimes(1);
            expect(crdtMock.mutateCrdtDoc).not.toHaveBeenCalled();
        });

        it('mirrors a local branch write that lands while a projection is still in flight', async () => {
            crdtMock.hasCrdtDoc.mockReturnValue(true);
            // The doc holds the peers' list; the projection that is publishing
            // it has not resolved yet.
            crdtMock.getCrdtDoc.mockReturnValue({ branches: [{ id: 'from-peer' }] });
            const projection = Promise.withResolvers<{ status: 'committed'; revision: number }>();
            crdtMock.projectBranchSession.mockReturnValueOnce(projection.promise);
            await sessionRuntimePrimitives.startBranchSync(true);
            const crdtChangeListener = crdtMock.subscribeToCrdtChanges.mock.calls.at(-1)![0] as (
                docId?: string
            ) => void;
            const branchStoreListener = branchStoreMock.subscribe.mock.calls.at(-1)![0] as (
                state: { branches: unknown[]; activeBranchId: string } | null
            ) => void;
            crdtChangeListener('__branches__');
            crdtMock.mutateCrdtDoc.mockClear();

            // A local fork/delete commits on the same transaction lock the
            // projection is waiting on, and its hydration lands inside the
            // projection's window. Swallowing it leaves the peers on a list that
            // no longer exists locally.
            branchStoreListener({ branches: [{ id: 'local-fork' }], activeBranchId: 'local-fork' });

            expect(crdtMock.mutateCrdtDoc).toHaveBeenCalledTimes(1);
            const [{ id, changeFn }] = crdtMock.mutateCrdtDoc.mock.calls[0] as [
                { id: string; changeFn: (doc: Record<string, unknown>) => void },
            ];
            expect(id).toBe('__branches__');
            const doc: Record<string, unknown> = {};
            changeFn(doc);
            expect(doc.branches).toEqual([{ id: 'local-fork' }]);

            projection.resolve({ status: 'committed', revision: 2 });
            await projection.promise;
        });

        /**
         * A local commit and a peer change queued one behind the other used to
         * feed each other forever: every projection hydrated the store with a
         * list the doc no longer held, the mirror wrote that list back, and the
         * change listener queued the other one again — one durable branch write
         * and one broadcast per macrotask, without end.
         */
        it('settles on one branch list instead of trading a local commit against a peer change', async () => {
            const base = { id: 'base' };
            const local = { id: 'local' };
            const peer = { id: 'peer' };
            const doc: { branches: unknown[] } = { branches: [base] };
            branchStoreMock.value = { branches: [base], activeBranchId: 'base' };
            crdtMock.hasCrdtDoc.mockReturnValue(true);
            crdtMock.getCrdtDoc.mockImplementation((docId: string) => (docId === '__branches__' ? doc : undefined));
            const branchStoreListener = () =>
                branchStoreMock.subscribe.mock.calls.at(-1)![0] as (
                    state: { branches: unknown[]; activeBranchId: string } | null
                ) => void;
            const crdtChangeListener = () =>
                crdtMock.subscribeToCrdtChanges.mock.calls.at(-1)![0] as (docId?: string) => void;

            // The durable projection queue: one list per macrotask, hydrating
            // the store — and so running the mirror — before it reports
            // committed, exactly as the real lock-serialised write does.
            let projections = Promise.resolve();
            let revision = 0;
            crdtMock.projectBranchSession.mockImplementation((_handle, next) => {
                const projected = next as { branches: unknown[]; activeBranchId: string };
                const hydrated = projections.then(async () => {
                    await nextMacrotask();
                    branchStoreMock.value = projected;
                    branchStoreListener()(projected);
                });
                projections = hydrated.then(
                    () => undefined,
                    () => undefined
                );
                revision += 1;
                const committed = { status: 'committed' as const, revision };
                return hydrated.then(() => committed);
            });

            await sessionRuntimePrimitives.startBranchSync(true);
            crdtMock.mutateCrdtDoc.mockImplementation(
                ({ id, changeFn }: { id: string; changeFn: (target: Record<string, unknown>) => void }) => {
                    if (id !== '__branches__') {
                        return;
                    }
                    changeFn(doc);
                    crdtChangeListener()('__branches__');
                }
            );
            // Drop the host's seeding write so what remains is what the
            // exchange below costs.
            crdtMock.mutateCrdtDoc.mockClear();

            // The local commit hydrates the store, so the mirror publishes it
            // and the change listener queues a projection of it. The peer's
            // change lands before that projection runs.
            branchStoreListener()({ branches: [base, local], activeBranchId: 'base' });
            doc.branches = [base, peer];
            crdtChangeListener()('__branches__');
            for (let macrotask = 0; macrotask < 20; macrotask += 1) {
                await nextMacrotask();
            }

            // One projection per list that really arrived, and the local
            // commit's own mirror write. Nothing repeats.
            expect(crdtMock.projectBranchSession).toHaveBeenCalledTimes(2);
            expect(
                crdtMock.mutateCrdtDoc.mock.calls.filter((call) => (call[0] as { id: string }).id === '__branches__')
            ).toHaveLength(1);
            const settledJson = canonicalJson(doc.branches);
            expect(canonicalJson(branchStoreMock.value?.branches)).toBe(settledJson);
            expect(sessionRuntimePrimitives.state.lastProjectedBranchesJson).toBe(settledJson);
            expect(sessionRuntimePrimitives.state.projectingBranchesJson).toEqual([]);
        });

        it('mirrors a local write of a list an earlier settled projection had published', async () => {
            const listA = [{ id: 'a' }];
            const listB = [{ id: 'b' }];
            const doc: { branches: unknown[] } = { branches: [] };
            crdtMock.hasCrdtDoc.mockReturnValue(true);
            crdtMock.getCrdtDoc.mockImplementation((docId: string) => (docId === '__branches__' ? doc : undefined));
            branchStoreMock.value = { branches: [], activeBranchId: 'b1' };
            crdtMock.projectBranchSession.mockResolvedValue({ status: 'committed', revision: 1 });

            await sessionRuntimePrimitives.startBranchSync(false);
            const crdtChangeListener = crdtMock.subscribeToCrdtChanges.mock.calls.at(-1)![0] as (
                docId?: string
            ) => void;
            const branchStoreListener = branchStoreMock.subscribe.mock.calls.at(-1)![0] as (
                state: { branches: unknown[]; activeBranchId: string } | null
            ) => void;

            doc.branches = listA;
            crdtChangeListener('__branches__');
            await vi.waitFor(() =>
                expect(sessionRuntimePrimitives.state.lastProjectedBranchesJson).toBe(canonicalJson(listA))
            );
            doc.branches = listB;
            crdtChangeListener('__branches__');
            await vi.waitFor(() =>
                expect(sessionRuntimePrimitives.state.lastProjectedBranchesJson).toBe(canonicalJson(listB))
            );
            crdtMock.mutateCrdtDoc.mockClear();

            // The user forks back to the list the first projection published.
            // The doc holds B, so this is a local change the peers need — and
            // only a projection that is still in flight may suppress a write.
            branchStoreListener({ branches: listA, activeBranchId: 'b1' });

            expect(crdtMock.mutateCrdtDoc).toHaveBeenCalledTimes(1);
            const [{ id, changeFn }] = crdtMock.mutateCrdtDoc.mock.calls[0] as [
                { id: string; changeFn: (target: Record<string, unknown>) => void },
            ];
            expect(id).toBe('__branches__');
            const written: Record<string, unknown> = {};
            changeFn(written);
            expect(written.branches).toEqual(listA);
        });

        it('does not mirror branch mutations when the doc has not been created yet', async () => {
            crdtMock.hasCrdtDoc.mockReturnValue(false);
            await sessionRuntimePrimitives.startBranchSync(true);
            const branchStoreListener = branchStoreMock.subscribe.mock.calls.at(-1)![0] as (
                state: { branches: unknown[]; activeBranchId: string } | null
            ) => void;
            crdtMock.mutateCrdtDoc.mockClear();

            branchStoreListener({ branches: [{ id: 'ignored' }], activeBranchId: 'b1' });

            expect(crdtMock.mutateCrdtDoc).not.toHaveBeenCalled();
        });

        it('does not mirror a null branchStore state', async () => {
            crdtMock.hasCrdtDoc.mockReturnValue(true);
            await sessionRuntimePrimitives.startBranchSync(true);
            const branchStoreListener = branchStoreMock.subscribe.mock.calls.at(-1)![0] as (
                state: { branches: unknown[]; activeBranchId: string } | null
            ) => void;
            crdtMock.mutateCrdtDoc.mockClear();

            branchStoreListener(null);

            expect(crdtMock.mutateCrdtDoc).not.toHaveBeenCalled();
        });

        it('projects an incoming __branches__ doc change through this session claim', async () => {
            await sessionRuntimePrimitives.startBranchSync(true);
            const crdtChangeListener = crdtMock.subscribeToCrdtChanges.mock.calls.at(-1)![0] as (
                docId?: string
            ) => void;
            crdtMock.getCrdtDoc.mockReturnValue({ branches: [{ id: 'incoming' }] });
            branchStoreMock.value = { branches: [], activeBranchId: 'active-1' };

            crdtChangeListener('__branches__');

            expect(crdtMock.projectBranchSession).toHaveBeenCalledWith(
                { owner: 'owner-mock' },
                { branches: [{ id: 'incoming' }], activeBranchId: 'active-1' }
            );
            // The durable write is asynchronous, and only a committed one may
            // record the projected list: a refused projection that recorded it
            // would suppress the retry of the very list it failed to publish.
            await vi.waitFor(() =>
                expect(sessionRuntimePrimitives.state.lastProjectedBranchesJson).toBe(
                    JSON.stringify([{ id: 'incoming' }])
                )
            );
        });

        it('falls back to MAIN_BRANCH_ID when branchStore has no active branch yet', async () => {
            await sessionRuntimePrimitives.startBranchSync(true);
            const crdtChangeListener = crdtMock.subscribeToCrdtChanges.mock.calls.at(-1)![0] as (
                docId?: string
            ) => void;
            crdtMock.getCrdtDoc.mockReturnValue({ branches: [{ id: 'incoming' }] });
            branchStoreMock.value = null;

            crdtChangeListener(undefined);

            expect(crdtMock.projectBranchSession).toHaveBeenCalledWith(
                { owner: 'owner-mock' },
                { branches: [{ id: 'incoming' }], activeBranchId: 'main-branch-mock' }
            );
        });

        it('ignores a change notification for an unrelated doc id', async () => {
            await sessionRuntimePrimitives.startBranchSync(true);
            const crdtChangeListener = crdtMock.subscribeToCrdtChanges.mock.calls.at(-1)![0] as (
                docId?: string
            ) => void;
            crdtMock.getCrdtDoc.mockClear();

            crdtChangeListener('some-other-doc');

            expect(crdtMock.getCrdtDoc).not.toHaveBeenCalled();
            expect(crdtMock.projectBranchSession).not.toHaveBeenCalled();
        });

        it('ignores a change notification whose doc has no branches array yet', async () => {
            await sessionRuntimePrimitives.startBranchSync(true);
            const crdtChangeListener = crdtMock.subscribeToCrdtChanges.mock.calls.at(-1)![0] as (
                docId?: string
            ) => void;
            crdtMock.getCrdtDoc.mockReturnValue({ branches: 'not-an-array' });

            crdtChangeListener('__branches__');

            expect(crdtMock.projectBranchSession).not.toHaveBeenCalled();
        });

        it('skips re-projecting the same branch JSON twice in a row', async () => {
            await sessionRuntimePrimitives.startBranchSync(true);
            const crdtChangeListener = crdtMock.subscribeToCrdtChanges.mock.calls.at(-1)![0] as (
                docId?: string
            ) => void;
            crdtMock.getCrdtDoc.mockReturnValue({ branches: [{ id: 'same' }] });

            crdtChangeListener('__branches__');
            await vi.waitFor(() =>
                expect(sessionRuntimePrimitives.state.lastProjectedBranchesJson).toBe(JSON.stringify([{ id: 'same' }]))
            );
            crdtMock.projectBranchSession.mockClear();
            crdtChangeListener('__branches__');

            expect(crdtMock.projectBranchSession).not.toHaveBeenCalled();
        });

        it('re-projects an identical branch list after the durable write was refused', async () => {
            crdtMock.projectBranchSession.mockResolvedValueOnce({ status: 'refused', reason: 'write-failed' });
            await sessionRuntimePrimitives.startBranchSync(true);
            const crdtChangeListener = crdtMock.subscribeToCrdtChanges.mock.calls.at(-1)![0] as (
                docId?: string
            ) => void;
            crdtMock.getCrdtDoc.mockReturnValue({ branches: [{ id: 'retried' }] });

            crdtChangeListener('__branches__');
            await vi.waitFor(() =>
                expect(loggerMock.warn).toHaveBeenCalledWith(
                    '[Collaboration] Incoming branch list could not be persisted (write-failed)'
                )
            );
            // Nothing was published, so nothing may be remembered as published.
            expect(sessionRuntimePrimitives.state.lastProjectedBranchesJson).toBeNull();

            // The same list arriving again is the retry. Recording it on the
            // first attempt would make this arrival a no-op and leave the list
            // the session received permanently unpublished.
            crdtChangeListener('__branches__');

            expect(crdtMock.projectBranchSession).toHaveBeenCalledTimes(2);
            await vi.waitFor(() =>
                expect(sessionRuntimePrimitives.state.lastProjectedBranchesJson).toBe(
                    JSON.stringify([{ id: 'retried' }])
                )
            );
        });

        it('stops both branch directions when another instance takes the list over mid-flight', async () => {
            const projection = Promise.withResolvers<{ status: 'refused'; reason: 'superseded' }>();
            crdtMock.projectBranchSession.mockReturnValueOnce(projection.promise);
            await sessionRuntimePrimitives.startBranchSync(true);
            const crdtChangeListener = crdtMock.subscribeToCrdtChanges.mock.calls.at(-1)![0] as (
                docId?: string
            ) => void;
            crdtMock.getCrdtDoc.mockReturnValue({ branches: [{ id: 'peer-list' }] });

            crdtChangeListener('__branches__');
            projection.resolve({ status: 'refused', reason: 'superseded' });
            await vi.waitFor(() => expect(sessionRuntimePrimitives.state.unsubscribeBranchStore).toBeNull());

            // Both directions go: this session can no longer publish what it
            // receives, and mirroring local writes into a doc peers still sync
            // would hand them a list nobody owns. The mirror subscription being
            // gone is what keeps a later `branchStore.set` out of the doc.
            expect(branchStoreMock.unsubscribeBranchStore).toHaveBeenCalledTimes(1);
            expect(crdtMock.unsubscribeAutomergeChanges).toHaveBeenCalledTimes(1);
            expect(sessionRuntimePrimitives.state.unsubscribeAutomergeChanges).toBeNull();
            expect(loggerMock.warn).toHaveBeenCalledWith(
                '[Collaboration] The branch list is no longer owned by this session; branch sync stopped.'
            );
            expect(sessionRuntimePrimitives.state.lastProjectedBranchesJson).toBeNull();
        });

        it('stops branch sync on cleanup: unsubscribes, removes the doc, restores state, and persists', async () => {
            branchStoreMock.value = { branches: [], activeBranchId: 'b1' };
            await sessionRuntimePrimitives.startBranchSync(true);
            crdtMock.removeCrdtDoc.mockClear();

            sessionRuntimePrimitives.cleanup();
            await sessionRuntimePrimitives.settleRetainedTeardown();

            expect(branchStoreMock.unsubscribeBranchStore).toHaveBeenCalledTimes(1);
            expect(crdtMock.unsubscribeAutomergeChanges).toHaveBeenCalledTimes(1);
            expect(crdtMock.removeCrdtDoc).toHaveBeenCalledWith('__branches__');
            expect(crdtMock.endBranchSession).toHaveBeenCalledWith({ owner: 'owner-mock' });
            expect(crdtMock.endBranchSession).toHaveBeenCalledTimes(1);
            expect(crdtMock.persistCrdtProject).toHaveBeenCalledTimes(1);
            expect(sessionRuntimePrimitives.state.branchSession).toBeNull();
            expect(sessionRuntimePrimitives.state.lastProjectedBranchesJson).toBeNull();
            await Promise.resolve();
        });

        it('does not hand back the branch list on cleanup when this session never claimed it', async () => {
            sessionRuntimePrimitives.cleanup();

            expect(crdtMock.endBranchSession).not.toHaveBeenCalled();
        });

        it('surfaces a store error and logs a warning when post-cleanup persistence fails', async () => {
            collaborationStore.set(makeState());
            const persistenceError = new Error('disk full');
            crdtMock.persistCrdtProject.mockRejectedValueOnce(persistenceError);
            await sessionRuntimePrimitives.startBranchSync(true);

            await expect(leaveSession()).rejects.toBe(persistenceError);

            expect(loggerMock.warn).toHaveBeenCalledWith(
                '[Collaboration] Failed to persist after branch sync cleanup:',
                expect.any(Error)
            );
            expect(collaborationStore.value?.connectionStatus).toBe('disconnected');
        });

        it('does not install a pending join while old cleanup persistence is unresolved', async () => {
            collaborationStore.set(makeState());
            const persistence = Promise.withResolvers<void>();
            crdtMock.persistCrdtProject.mockReturnValueOnce(persistence.promise);
            await sessionRuntimePrimitives.startBranchSync(true);

            const decompression = Promise.withResolvers<string>();
            const decompressInvite = vi
                .spyOn(sessionRuntimePrimitives, 'decompressInvite')
                .mockReturnValueOnce(decompression.promise);
            const joining = joinSession('invite', 'Joining session');
            await vi.waitFor(() => expect(crdtMock.persistCrdtProject).toHaveBeenCalled());
            expect(peerConnectionMock.instances).toHaveLength(1);

            decompression.resolve(JSON.stringify({ type: 'answer' }));
            const oldCleanupError = new Error('old cleanup failed');
            persistence.reject(oldCleanupError);
            await expect(joining).rejects.toBe(oldCleanupError);
            expect(peerConnectionMock.instances).toHaveLength(1);
            decompressInvite.mockRestore();
        });

        it('requires a second create attempt after old cleanup persistence fails', async () => {
            collaborationStore.set(makeState());
            const persistence = Promise.withResolvers<void>();
            crdtMock.persistCrdtProject.mockReturnValueOnce(persistence.promise);
            await sessionRuntimePrimitives.startBranchSync(true);

            const oldCleanupError = new Error('old cleanup failed');
            const firstCreate = createSession('Session B');
            await vi.waitFor(() => expect(crdtMock.persistCrdtProject).toHaveBeenCalled());
            expect(peerConnectionMock.instances).toHaveLength(1);
            persistence.reject(oldCleanupError);
            await expect(firstCreate).rejects.toBe(oldCleanupError);

            const sessionBId = await createSession('Session B');
            const sessionBManager = latestPeerManager();
            expect(sessionRuntimePrimitives.state.peerManager).toBe(sessionBManager);
            expect(collaborationStore.value).toMatchObject({ sessionId: sessionBId, error: null });
        });
    });

    describe('AssetTransfer onTransferFailed hook', () => {
        it('does not promise another request after the producer abandons the hash', async () => {
            collaborationStore.set(makeState());
            await sessionRuntimePrimitives.initialize('project-owner-1');
            latestAssetTransfer().options.onTransferFailed(
                'sha256:abc',
                'the sending peer stopped responding',
                'abandoned'
            );
            expect(collaborationStore.value?.error).toContain(
                'This session will not automatically request this asset again.'
            );
            expect(collaborationStore.value?.error).not.toContain('Playing over');
        });

        // An abandoned asset transfer used to be a logger.warn and nothing
        // else: clips referencing the asset stayed silent with no user-visible
        // signal anywhere in the panel.
        it('surfaces an abandoned transfer on the store error row', async () => {
            collaborationStore.set(makeState());
            await sessionRuntimePrimitives.initialize('project-owner-1');

            latestAssetTransfer().options.onTransferFailed(
                'sha256:abc',
                'the sending peer stopped responding',
                'cooldown'
            );

            expect(collaborationStore.value?.error).toBe(
                'Could not receive shared audio from a peer — the sending peer stopped responding. Playing over the affected clips asks again after the retry cooldown.'
            );
        });

        // The retry driver is the scheduler tick, so the message must name that
        // condition rather than promise an unconditional retry: with playback
        // stopped, nothing re-asks for the asset.
        it('states the condition under which the asset is asked for again', async () => {
            collaborationStore.set(makeState());
            await sessionRuntimePrimitives.initialize('project-owner-1');

            latestAssetTransfer().options.onTransferFailed('sha256:abc', 'integrity check failed', 'cooldown');

            expect(collaborationStore.value?.error).not.toContain('It will be retried');
            expect(collaborationStore.value?.error).toContain('Playing over the affected clips');
        });

        it('leaves the live session state alone — a failed asset is not a failed session', async () => {
            collaborationStore.set(makeState({ connectionStatus: 'connected', isEnabled: true }));
            await sessionRuntimePrimitives.initialize('project-owner-1');

            latestAssetTransfer().options.onTransferFailed('sha256:abc', 'integrity check failed', 'cooldown');

            expect(collaborationStore.value?.connectionStatus).toBe('connected');
            expect(collaborationStore.value?.isEnabled).toBe(true);
        });
    });

    describe('resolveAssetForClips (invoked via the AssetTransfer onAssetAvailable hook)', () => {
        function makeAudioBuffer(): AudioBuffer {
            return { duration: 1 } as AudioBuffer;
        }

        it('resolves a resident asset for the active clip already present when the session installs', async () => {
            const pcm = makeAudioBuffer();
            const cache = new Map<string, AudioBuffer>();
            audioEngineMock.getCachedAudioBuffer.mockImplementation(({ bufferId }: { bufferId: string }) =>
                cache.get(bufferId)
            );
            audioEngineMock.cacheAudioBuffer.mockImplementation(
                ({ bufferId, buffer }: { bufferId: string; buffer: AudioBuffer }) => cache.set(bufferId, buffer)
            );
            audioEngineMock.getAudioContext.mockReturnValue({ decodeAudioData: vi.fn().mockResolvedValue(pcm) });
            assetTransferMock.initialBlob = new Blob([new Uint8Array([1, 2, 3])]);
            trackStoreMock.value = {
                tracks: [{ id: 'track-1', clips: [{ id: 'clip-1', assetHash: 'hash-1', audioBufferId: 'buf-1' }] }],
            };

            await sessionRuntimePrimitives.initialize('project-owner-1');
            await vi.waitFor(() => expect(cache.get('buf-1')).toBe(pcm));

            expect(trackStoreMock.subscriberCount()).toBe(1);
            expect(latestAssetTransfer().getAsset).toHaveBeenCalledWith('hash-1');
        });

        it.each([true, false])(
            'publishes exact peer decode when selected (%s), otherwise uses browser decode',
            async (exact) => {
                const pcm = makeAudioBuffer();
                const browserBuffer = makeAudioBuffer();
                const browserDecode = vi.fn().mockResolvedValue(browserBuffer);
                const context = { sampleRate: 48_000, decodeAudioData: browserDecode };
                const cache = new Map<string, AudioBuffer>();
                audioEngineMock.decodePcm16Wav.mockReturnValue(exact ? Promise.resolve(pcm) : null);
                audioEngineMock.getCachedAudioBuffer.mockImplementation(({ bufferId }: { bufferId: string }) =>
                    cache.get(bufferId)
                );
                audioEngineMock.cacheAudioBuffer.mockImplementation(
                    ({ bufferId, buffer }: { bufferId: string; buffer: AudioBuffer }) => cache.set(bufferId, buffer)
                );
                audioEngineMock.getAudioContext.mockReturnValue(context);
                assetTransferMock.initialBlob = new Blob([new Uint8Array([1, 2, 3])]);
                trackStoreMock.value = {
                    tracks: [{ id: 'track-1', clips: [{ id: 'clip-1', assetHash: 'hash-1', audioBufferId: 'buf-1' }] }],
                };
                await sessionRuntimePrimitives.initialize('project-owner-1');
                await vi.waitFor(() => expect(cache.has('buf-1')).toBe(true));
                expect(audioEngineMock.decodePcm16Wav).toHaveBeenCalledWith(expect.any(ArrayBuffer), context, {
                    shouldContinue: expect.any(Function),
                });
                expect(cache.get('buf-1')).toBe(exact ? pcm : browserBuffer);
                expect(browserDecode).toHaveBeenCalledTimes(exact ? 0 : 1);
            }
        );

        it('removes the alias subscriber when initial session setup fails', async () => {
            trackStoreMock.value = {
                tracks: [{ id: 'track-1', clips: [{ id: 'clip-1', assetHash: 'hash-1', audioBufferId: 'buf-1' }] }],
            };
            audioEngineMock.getCachedAudioBuffer.mockImplementationOnce(() => {
                throw new Error('initial cache read refused');
            });

            await expect(sessionRuntimePrimitives.initialize('project-owner-1')).rejects.toThrow(
                'initial cache read refused'
            );
            expect(trackStoreMock.subscriberCount()).toBe(0);
            expect(latestAssetTransfer().dispose).toHaveBeenCalledTimes(1);
        });

        it('resolves a new same-hash alias while an older read is held without repeating unchanged work', async () => {
            collaborationStore.set(makeState());
            await sessionRuntimePrimitives.initialize('project-owner-1');
            const transfer = latestAssetTransfer();
            transfer.options.onTransferFailed('other-hash', 'held read marker', 'cooldown');
            const readingA = Promise.withResolvers<ArrayBuffer>();
            const blob = {
                arrayBuffer: vi.fn().mockReturnValueOnce(readingA.promise).mockResolvedValue(new ArrayBuffer(8)),
            };
            transfer.getAsset.mockReturnValue(blob);
            const decodingB = Promise.withResolvers<AudioBuffer>();
            const decodeAudioData = vi.fn().mockReturnValue(decodingB.promise);
            audioEngineMock.getAudioContext.mockReturnValue({ decodeAudioData });
            const cache = new Map<string, AudioBuffer>();
            audioEngineMock.getCachedAudioBuffer.mockImplementation(({ bufferId }: { bufferId: string }) =>
                cache.get(bufferId)
            );
            audioEngineMock.cacheAudioBuffer.mockImplementation(
                ({ bufferId, buffer }: { bufferId: string; buffer: AudioBuffer }) => cache.set(bufferId, buffer)
            );
            trackStoreMock.value = {
                tracks: [{ id: 'track-1', clips: [{ id: 'clip-a', assetHash: 'hash-1', audioBufferId: 'buf-a' }] }],
            };

            transfer.options.onAssetAvailable('hash-1');
            await vi.waitFor(() => expect(blob.arrayBuffer).toHaveBeenCalledTimes(1));
            const activeB = {
                tracks: [
                    {
                        id: 'track-1',
                        clips: [
                            { id: 'clip-a', assetHash: 'hash-1', audioBufferId: 'buf-a' },
                            { id: 'clip-b', assetHash: 'hash-1', audioBufferId: 'buf-b' },
                        ],
                    },
                ],
            };
            trackStoreMock.publish(activeB);
            await vi.waitFor(() => expect(decodeAudioData).toHaveBeenCalledTimes(1));
            trackStoreMock.publish(activeB);
            expect(blob.arrayBuffer).toHaveBeenCalledTimes(2);
            expect(decodeAudioData).toHaveBeenCalledTimes(1);

            const pcmB = makeAudioBuffer();
            decodingB.resolve(pcmB);
            await vi.waitFor(() => expect(cache.get('buf-b')).toBe(pcmB));
            expect(collaborationStore.value?.error).toContain('held read marker');
            trackStoreMock.publish({
                tracks: [{ id: 'track-1', clips: [{ id: 'clip-b', assetHash: 'hash-1', audioBufferId: 'buf-b' }] }],
            });
            readingA.resolve(new ArrayBuffer(8));
            await vi.waitFor(() => expect(collaborationStore.value?.error).toBeNull());
            expect(cache.has('buf-a')).toBe(false);
            expect(cache.get('buf-b')).toBe(pcmB);
        });

        it('keeps an unrelated transfer failure when a resident asset serves a later active alias', async () => {
            collaborationStore.set(makeState());
            await sessionRuntimePrimitives.initialize('project-owner-1');
            const transfer = latestAssetTransfer();
            transfer.getAsset.mockReturnValue({ arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(8)) });
            const pcm = makeAudioBuffer();
            audioEngineMock.getAudioContext.mockReturnValue({ decodeAudioData: vi.fn().mockResolvedValue(pcm) });
            const cache = new Map<string, AudioBuffer>();
            audioEngineMock.getCachedAudioBuffer.mockImplementation(({ bufferId }: { bufferId: string }) =>
                cache.get(bufferId)
            );
            audioEngineMock.cacheAudioBuffer.mockImplementation(
                ({ bufferId, buffer }: { bufferId: string; buffer: AudioBuffer }) => cache.set(bufferId, buffer)
            );
            trackStoreMock.value = {
                tracks: [{ id: 'track-1', clips: [{ id: 'clip-a', assetHash: 'hash-1', audioBufferId: 'buf-a' }] }],
            };
            transfer.options.onAssetAvailable('hash-1');
            await vi.waitFor(() => expect(cache.get('buf-a')).toBe(pcm));
            transfer.options.onTransferFailed('other-hash', 'unrelated failure marker', 'cooldown');

            trackStoreMock.publish({
                tracks: [{ id: 'track-1', clips: [{ id: 'clip-b', assetHash: 'hash-1', audioBufferId: 'buf-b' }] }],
            });
            await vi.waitFor(() => expect(cache.get('buf-b')).toBe(pcm));
            expect(collaborationStore.value?.error).toContain('unrelated failure marker');
        });

        it('unsubscribes the retired owner and lets its successor resolve a new alias', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            const retiredTransfer = latestAssetTransfer();
            const pcm = makeAudioBuffer();
            const cache = new Map<string, AudioBuffer>();
            audioEngineMock.getCachedAudioBuffer.mockImplementation(({ bufferId }: { bufferId: string }) =>
                cache.get(bufferId)
            );
            audioEngineMock.cacheAudioBuffer.mockImplementation(
                ({ bufferId, buffer }: { bufferId: string; buffer: AudioBuffer }) => cache.set(bufferId, buffer)
            );
            audioEngineMock.getAudioContext.mockReturnValue({ decodeAudioData: vi.fn().mockResolvedValue(pcm) });
            retiredTransfer.getAsset.mockReturnValue({ arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(8)) });
            expect(trackStoreMock.subscriberCount()).toBe(1);

            sessionRuntimePrimitives.cleanup();
            expect(trackStoreMock.subscriberCount()).toBe(0);
            const retiredReads = retiredTransfer.getAsset.mock.calls.length;
            trackStoreMock.publish({
                tracks: [{ id: 'track-1', clips: [{ id: 'clip-old', assetHash: 'hash-1', audioBufferId: 'buf-old' }] }],
            });
            expect(retiredTransfer.getAsset).toHaveBeenCalledTimes(retiredReads);
            expect(cache.has('buf-old')).toBe(false);

            await sessionRuntimePrimitives.initialize('project-owner-2');
            const successorTransfer = latestAssetTransfer();
            successorTransfer.getAsset.mockReturnValue({ arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(8)) });
            trackStoreMock.publish({
                tracks: [{ id: 'track-1', clips: [{ id: 'clip-new', assetHash: 'hash-1', audioBufferId: 'buf-new' }] }],
            });
            await vi.waitFor(() => expect(cache.get('buf-new')).toBe(pcm));
            expect(trackStoreMock.subscriberCount()).toBe(1);
            expect(cache.has('buf-old')).toBe(false);
        });

        it.each(['read', 'decode'])('fences a retired passive %s and resolves the successor alias', async (phase) => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            const retiredTransfer = latestAssetTransfer();
            const reading = Promise.withResolvers<ArrayBuffer>();
            const decoding = Promise.withResolvers<AudioBuffer>();
            const blob = {
                arrayBuffer: vi
                    .fn()
                    .mockReturnValue(phase === 'read' ? reading.promise : Promise.resolve(new ArrayBuffer(8))),
            };
            retiredTransfer.getAsset.mockReturnValue(blob);
            const successorPCM = makeAudioBuffer();
            const decodeAudioData = vi.fn().mockResolvedValue(successorPCM);
            if (phase === 'decode') {
                decodeAudioData.mockReturnValueOnce(decoding.promise);
            }
            audioEngineMock.getAudioContext.mockReturnValue({ decodeAudioData });
            const cache = new Map<string, AudioBuffer>();
            audioEngineMock.getCachedAudioBuffer.mockImplementation(({ bufferId }: { bufferId: string }) =>
                cache.get(bufferId)
            );
            audioEngineMock.cacheAudioBuffer.mockImplementation(
                ({ bufferId, buffer }: { bufferId: string; buffer: AudioBuffer }) => cache.set(bufferId, buffer)
            );
            trackStoreMock.publish({
                tracks: [{ id: 'track-1', clips: [{ id: 'clip-old', assetHash: 'hash-1', audioBufferId: 'buf-old' }] }],
            });
            if (phase === 'read') {
                await vi.waitFor(() => expect(blob.arrayBuffer).toHaveBeenCalledOnce());
            } else {
                await vi.waitFor(() => expect(decodeAudioData).toHaveBeenCalledOnce());
            }

            sessionRuntimePrimitives.cleanup();
            expect(trackStoreMock.subscriberCount()).toBe(0);
            await sessionRuntimePrimitives.initialize('project-owner-2');
            expect(trackStoreMock.subscriberCount()).toBe(1);
            if (phase === 'read') {
                reading.resolve(new ArrayBuffer(8));
                await reading.promise;
                expect(decodeAudioData).not.toHaveBeenCalled();
            } else {
                decoding.resolve(makeAudioBuffer());
                await decoding.promise;
            }
            expect(cache.has('buf-old')).toBe(false);

            latestAssetTransfer().getAsset.mockReturnValue({
                arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(8)),
            });
            trackStoreMock.publish({
                tracks: [{ id: 'track-1', clips: [{ id: 'clip-new', assetHash: 'hash-1', audioBufferId: 'buf-new' }] }],
            });
            await vi.waitFor(() => expect(cache.get('buf-new')).toBe(successorPCM));
            expect(cache.has('buf-old')).toBe(false);
        });

        it('keeps current PCM when an old decode finishes after the active asset association changes', async () => {
            collaborationStore.set(makeState());
            await sessionRuntimePrimitives.initialize('project-owner-1');
            const transfer = latestAssetTransfer();
            const marker = 'old decode terminal marker';
            transfer.options.onTransferFailed('hash-1', marker, 'cooldown');
            expect(collaborationStore.value?.error).toContain(marker);

            const cache = new Map<string, AudioBuffer>();
            audioEngineMock.getCachedAudioBuffer.mockImplementation(({ bufferId }: { bufferId: string }) =>
                cache.get(bufferId)
            );
            audioEngineMock.cacheAudioBuffer.mockImplementation(
                ({ bufferId, buffer }: { bufferId: string; buffer: AudioBuffer }) => {
                    cache.set(bufferId, buffer);
                }
            );
            transfer.getAsset.mockReturnValue({ arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(8)) });
            const decoding = Promise.withResolvers<AudioBuffer>();
            const decodeAudioData = vi.fn().mockReturnValue(decoding.promise);
            audioEngineMock.getAudioContext.mockReturnValue({ decodeAudioData });
            trackStoreMock.value = {
                tracks: [{ id: 'track-1', clips: [{ id: 'clip-1', assetHash: 'hash-1', audioBufferId: 'shared' }] }],
            };

            transfer.options.onAssetAvailable('hash-1');
            await vi.waitFor(() => expect(decodeAudioData).toHaveBeenCalledTimes(1));

            trackStoreMock.value = {
                tracks: [{ id: 'track-1', clips: [{ id: 'clip-1', assetHash: 'hash-2', audioBufferId: 'shared' }] }],
            };
            const currentPCM = makeAudioBuffer();
            audioEngineMock.cacheAudioBuffer({ bufferId: 'shared', buffer: currentPCM });
            const oldPCM = { duration: 2 } as AudioBuffer;
            decoding.resolve(oldPCM);
            await vi.waitFor(() => expect(collaborationStore.value?.error).toBeNull());

            expect(cache.get('shared')).toBe(currentPCM);
            expect(audioEngineMock.cacheAudioBuffer).not.toHaveBeenCalledWith({ bufferId: 'shared', buffer: oldPCM });
        });

        it('leaves an empty slot empty when its active clip changes hash during decoding', async () => {
            collaborationStore.set(makeState());
            await sessionRuntimePrimitives.initialize('project-owner-1');
            const transfer = latestAssetTransfer();
            const marker = 'changed hash terminal marker';
            transfer.options.onTransferFailed('hash-1', marker, 'cooldown');
            expect(collaborationStore.value?.error).toContain(marker);
            transfer.getAsset.mockReturnValue({ arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(8)) });
            const decoding = Promise.withResolvers<AudioBuffer>();
            const decodeAudioData = vi.fn().mockReturnValue(decoding.promise);
            audioEngineMock.getAudioContext.mockReturnValue({ decodeAudioData });
            audioEngineMock.getCachedAudioBuffer.mockReturnValue(undefined);
            trackStoreMock.value = {
                tracks: [{ id: 'track-1', clips: [{ id: 'clip-1', assetHash: 'hash-1', audioBufferId: 'shared' }] }],
            };

            transfer.options.onAssetAvailable('hash-1');
            await vi.waitFor(() => expect(decodeAudioData).toHaveBeenCalledTimes(1));
            trackStoreMock.value = {
                tracks: [{ id: 'track-1', clips: [{ id: 'clip-1', assetHash: 'hash-2', audioBufferId: 'shared' }] }],
            };
            decoding.resolve(makeAudioBuffer());
            await vi.waitFor(() => expect(collaborationStore.value?.error).toBeNull());

            expect(audioEngineMock.cacheAudioBuffer).not.toHaveBeenCalled();
        });

        it('skips a moved clip after its blob read and still decodes another active clip', async () => {
            collaborationStore.set(makeState());
            await sessionRuntimePrimitives.initialize('project-owner-1');
            const transfer = latestAssetTransfer();
            const marker = 'moved clip terminal marker';
            transfer.options.onTransferFailed('hash-1', marker, 'cooldown');
            expect(collaborationStore.value?.error).toContain(marker);
            const reading = Promise.withResolvers<ArrayBuffer>();
            const blob = {
                arrayBuffer: vi.fn().mockReturnValueOnce(reading.promise).mockResolvedValue(new ArrayBuffer(8)),
            };
            transfer.getAsset.mockReturnValue(blob);
            const validPCM = makeAudioBuffer();
            const decodeAudioData = vi.fn().mockResolvedValue(validPCM);
            audioEngineMock.getAudioContext.mockReturnValue({ decodeAudioData });
            audioEngineMock.getCachedAudioBuffer.mockReturnValue(undefined);
            trackStoreMock.value = {
                tracks: [
                    { id: 'track-1', clips: [{ id: 'clip-1', assetHash: 'hash-1', audioBufferId: 'buf-1' }] },
                    { id: 'track-2', clips: [{ id: 'clip-2', assetHash: 'hash-1', audioBufferId: 'buf-2' }] },
                ],
            };

            transfer.options.onAssetAvailable('hash-1');
            await vi.waitFor(() => expect(blob.arrayBuffer).toHaveBeenCalledTimes(1));
            trackStoreMock.value = {
                tracks: [
                    { id: 'track-1', clips: [] },
                    { id: 'track-2', clips: [{ id: 'clip-2', assetHash: 'hash-1', audioBufferId: 'buf-2' }] },
                    { id: 'track-3', clips: [{ id: 'clip-1', assetHash: 'hash-1', audioBufferId: 'buf-1' }] },
                ],
            };
            reading.resolve(new ArrayBuffer(8));
            await vi.waitFor(() => expect(collaborationStore.value?.error).toBeNull());

            expect(decodeAudioData).toHaveBeenCalledTimes(1);
            expect(audioEngineMock.cacheAudioBuffer).toHaveBeenCalledExactlyOnceWith({
                bufferId: 'buf-2',
                buffer: validPCM,
            });
        });

        it('preserves a concurrently filled slot and caches another unchanged active alias', async () => {
            collaborationStore.set(makeState());
            await sessionRuntimePrimitives.initialize('project-owner-1');
            const transfer = latestAssetTransfer();
            const marker = 'filled slot terminal marker';
            transfer.options.onTransferFailed('hash-1', marker, 'cooldown');
            expect(collaborationStore.value?.error).toContain(marker);
            transfer.getAsset.mockReturnValue({ arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(8)) });
            const cache = new Map<string, AudioBuffer>();
            audioEngineMock.getCachedAudioBuffer.mockImplementation(({ bufferId }: { bufferId: string }) =>
                cache.get(bufferId)
            );
            audioEngineMock.cacheAudioBuffer.mockImplementation(
                ({ bufferId, buffer }: { bufferId: string; buffer: AudioBuffer }) => {
                    cache.set(bufferId, buffer);
                }
            );
            const decoding = Promise.withResolvers<AudioBuffer>();
            const unchangedPCM = makeAudioBuffer();
            const decodeAudioData = vi.fn().mockReturnValueOnce(decoding.promise).mockResolvedValue(unchangedPCM);
            audioEngineMock.getAudioContext.mockReturnValue({ decodeAudioData });
            trackStoreMock.value = {
                tracks: [
                    {
                        id: 'track-1',
                        clips: [
                            { id: 'clip-1', assetHash: 'hash-1', audioBufferId: 'buf-1' },
                            { id: 'clip-2', assetHash: 'hash-1', audioBufferId: 'buf-2' },
                        ],
                    },
                ],
            };

            transfer.options.onAssetAvailable('hash-1');
            await vi.waitFor(() => expect(decodeAudioData).toHaveBeenCalledTimes(1));
            const concurrentPCM = makeAudioBuffer();
            audioEngineMock.cacheAudioBuffer({ bufferId: 'buf-1', buffer: concurrentPCM });
            const stalePCM = { duration: 2 } as AudioBuffer;
            decoding.resolve(stalePCM);
            await vi.waitFor(() => expect(collaborationStore.value?.error).toBeNull());

            expect(cache.get('buf-1')).toBe(concurrentPCM);
            expect(cache.get('buf-2')).toBe(unchangedPCM);
            expect(audioEngineMock.cacheAudioBuffer).not.toHaveBeenCalledWith({ bufferId: 'buf-1', buffer: stalePCM });
        });

        it('does nothing when the transferred asset is not yet available', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            latestAssetTransfer().getAsset.mockReturnValue(undefined);
            trackStoreMock.value = { tracks: [{ clips: [{ id: 'c1', assetHash: 'hash-1', audioBufferId: 'buf-1' }] }] };

            latestAssetTransfer().options.onAssetAvailable('hash-1');
            await Promise.resolve();
            await Promise.resolve();

            expect(audioEngineMock.cacheAudioBuffer).not.toHaveBeenCalled();
        });

        it('does nothing when the audio context is unavailable', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            latestAssetTransfer().getAsset.mockReturnValue({ arrayBuffer: vi.fn() });
            audioEngineMock.getAudioContext.mockImplementation(() => {
                throw new Error('no context yet');
            });
            trackStoreMock.value = { tracks: [{ clips: [{ id: 'c1', assetHash: 'hash-1', audioBufferId: 'buf-1' }] }] };

            latestAssetTransfer().options.onAssetAvailable('hash-1');
            await Promise.resolve();
            await Promise.resolve();

            expect(audioEngineMock.cacheAudioBuffer).not.toHaveBeenCalled();
        });

        it('decodes and caches the buffer for a matching, uncached clip', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            const arrayBuffer = new ArrayBuffer(8);
            const blob = { arrayBuffer: vi.fn().mockResolvedValue(arrayBuffer) };
            latestAssetTransfer().getAsset.mockReturnValue(blob);
            const decodedBuffer = makeAudioBuffer();
            const decodeAudioData = vi.fn().mockResolvedValue(decodedBuffer);
            audioEngineMock.getAudioContext.mockReturnValue({ decodeAudioData });
            audioEngineMock.getCachedAudioBuffer.mockReturnValue(null);
            trackStoreMock.value = { tracks: [{ clips: [{ id: 'c1', assetHash: 'hash-1', audioBufferId: 'buf-1' }] }] };

            latestAssetTransfer().options.onAssetAvailable('hash-1');
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();

            expect(decodeAudioData).toHaveBeenCalledWith(arrayBuffer);
            expect(audioEngineMock.cacheAudioBuffer).toHaveBeenCalledWith({ bufferId: 'buf-1', buffer: decodedBuffer });
        });

        it('does not cache a decoded buffer after its session is replaced', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            const blob = { arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(8)) };
            latestAssetTransfer().getAsset.mockReturnValue(blob);
            const decoding = Promise.withResolvers<AudioBuffer>();
            const decodeAudioData = vi.fn().mockReturnValue(decoding.promise);
            audioEngineMock.getAudioContext.mockReturnValue({ decodeAudioData });
            audioEngineMock.getCachedAudioBuffer.mockReturnValue(null);
            trackStoreMock.value = { tracks: [{ clips: [{ id: 'c1', assetHash: 'hash-1', audioBufferId: 'buf-1' }] }] };

            latestAssetTransfer().options.onAssetAvailable('hash-1');
            await vi.waitFor(() => expect(decodeAudioData).toHaveBeenCalledTimes(1));

            sessionRuntimePrimitives.cleanup();
            await sessionRuntimePrimitives.initialize('project-owner-2');
            decoding.resolve(makeAudioBuffer());
            await decoding.promise;
            await Promise.resolve();

            expect(audioEngineMock.cacheAudioBuffer).not.toHaveBeenCalled();
        });

        it('does not begin decoding after an old session finishes reading an asset', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            const reading = Promise.withResolvers<ArrayBuffer>();
            latestAssetTransfer().getAsset.mockReturnValue({ arrayBuffer: vi.fn().mockReturnValue(reading.promise) });
            const decodeAudioData = vi.fn();
            audioEngineMock.getAudioContext.mockReturnValue({ decodeAudioData });
            audioEngineMock.getCachedAudioBuffer.mockReturnValue(null);
            trackStoreMock.value = { tracks: [{ clips: [{ id: 'c1', assetHash: 'hash-1', audioBufferId: 'buf-1' }] }] };

            latestAssetTransfer().options.onAssetAvailable('hash-1');
            await Promise.resolve();
            sessionRuntimePrimitives.cleanup();
            await sessionRuntimePrimitives.initialize('project-owner-2');
            reading.resolve(new ArrayBuffer(8));
            await reading.promise;
            await Promise.resolve();

            expect(decodeAudioData).not.toHaveBeenCalled();
            expect(audioEngineMock.cacheAudioBuffer).not.toHaveBeenCalled();
        });

        // The transfer-failure row is only otherwise cleared by session
        // lifecycle use cases, so a message about an asset that has since
        // arrived outlived its own successful retry for the whole session.
        it('clears a previous transfer failure once the asset resolves', async () => {
            collaborationStore.set(makeState());
            await sessionRuntimePrimitives.initialize('project-owner-1');
            latestAssetTransfer().options.onTransferFailed('hash-1', 'the sending peer stopped responding', 'cooldown');
            expect(collaborationStore.value?.error).not.toBeNull();

            const blob = { arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(8)) };
            latestAssetTransfer().getAsset.mockReturnValue(blob);
            audioEngineMock.getAudioContext.mockReturnValue({
                decodeAudioData: vi.fn().mockResolvedValue(makeAudioBuffer()),
            });
            audioEngineMock.getCachedAudioBuffer.mockReturnValue(null);
            trackStoreMock.value = { tracks: [{ clips: [{ id: 'c1', assetHash: 'hash-1', audioBufferId: 'buf-1' }] }] };

            latestAssetTransfer().options.onAssetAvailable('hash-1');
            await vi.waitFor(() => expect(collaborationStore.value?.error).toBeNull());
        });

        /**
         * Turns red on: `quarantinedPeerIds` being a field of its own rather
         * than a message written into `error`.
         *
         * `resolveAssetForClips` ends with `clearCollaborationFailure()`, which
         * nulls `error` on any successful asset delivery — any peer, any hash.
         * A closed sync channel is the one condition here that never resolves
         * itself, so an unrelated audio file arriving must not erase it.
         */
        it('leaves a live quarantine visible after an unrelated asset resolves', async () => {
            collaborationStore.set(makeState());
            await sessionRuntimePrimitives.initialize('project-owner-1');
            latestAutomergeSync().hooks.onSyncQuarantine?.({
                peerId: 'peer-2',
                docId: 'root',
                error: new Error('sanitation failed'),
            });
            expect(collaborationStore.value?.quarantinedPeerIds).toEqual(['peer-2']);

            const blob = { arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(8)) };
            latestAssetTransfer().getAsset.mockReturnValue(blob);
            audioEngineMock.getAudioContext.mockReturnValue({
                decodeAudioData: vi.fn().mockResolvedValue(makeAudioBuffer()),
            });
            audioEngineMock.getCachedAudioBuffer.mockReturnValue(null);
            trackStoreMock.value = { tracks: [{ clips: [{ id: 'c1', assetHash: 'hash-1', audioBufferId: 'buf-1' }] }] };

            latestAssetTransfer().options.onAssetAvailable('hash-1');
            await vi.waitFor(() =>
                expect(audioEngineMock.cacheAudioBuffer).toHaveBeenCalledWith({
                    bufferId: 'buf-1',
                    buffer: expect.anything(),
                })
            );

            expect(collaborationStore.value?.quarantinedPeerIds).toEqual(['peer-2']);
        });

        it('skips a clip whose asset hash does not match', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            latestAssetTransfer().getAsset.mockReturnValue({ arrayBuffer: vi.fn() });
            audioEngineMock.getAudioContext.mockReturnValue({ decodeAudioData: vi.fn() });
            trackStoreMock.value = {
                tracks: [{ clips: [{ id: 'c1', assetHash: 'other-hash', audioBufferId: 'buf-1' }] }],
            };

            latestAssetTransfer().options.onAssetAvailable('hash-1');
            await Promise.resolve();
            await Promise.resolve();

            expect(audioEngineMock.cacheAudioBuffer).not.toHaveBeenCalled();
        });

        it('skips a matching clip that has no audioBufferId', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            latestAssetTransfer().getAsset.mockReturnValue({ arrayBuffer: vi.fn() });
            audioEngineMock.getAudioContext.mockReturnValue({ decodeAudioData: vi.fn() });
            trackStoreMock.value = { tracks: [{ clips: [{ id: 'c1', assetHash: 'hash-1' }] }] };

            latestAssetTransfer().options.onAssetAvailable('hash-1');
            await Promise.resolve();
            await Promise.resolve();

            expect(audioEngineMock.cacheAudioBuffer).not.toHaveBeenCalled();
        });

        it('skips decoding a clip whose buffer is already cached', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            const blob = { arrayBuffer: vi.fn() };
            latestAssetTransfer().getAsset.mockReturnValue(blob);
            const decodeAudioData = vi.fn();
            audioEngineMock.getAudioContext.mockReturnValue({ decodeAudioData });
            audioEngineMock.getCachedAudioBuffer.mockReturnValue(makeAudioBuffer());
            trackStoreMock.value = { tracks: [{ clips: [{ id: 'c1', assetHash: 'hash-1', audioBufferId: 'buf-1' }] }] };

            latestAssetTransfer().options.onAssetAvailable('hash-1');
            await Promise.resolve();
            await Promise.resolve();

            expect(blob.arrayBuffer).not.toHaveBeenCalled();
            expect(decodeAudioData).not.toHaveBeenCalled();
        });

        it('logs a warning and continues when decoding fails for a clip', async () => {
            await sessionRuntimePrimitives.initialize('project-owner-1');
            const blob = { arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(4)) };
            latestAssetTransfer().getAsset.mockReturnValue(blob);
            const decodeAudioData = vi.fn().mockRejectedValue(new Error('bad codec'));
            audioEngineMock.getAudioContext.mockReturnValue({ decodeAudioData });
            audioEngineMock.getCachedAudioBuffer.mockReturnValue(null);
            trackStoreMock.value = { tracks: [{ clips: [{ id: 'c1', assetHash: 'hash-1', audioBufferId: 'buf-1' }] }] };

            latestAssetTransfer().options.onAssetAvailable('hash-1');
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();

            expect(loggerMock.warn).toHaveBeenCalledWith('[Collaboration] Failed to decode asset for clip', 'c1');
            expect(audioEngineMock.cacheAudioBuffer).not.toHaveBeenCalled();
        });
    });

    describe('startPlayheadBroadcast / stopPlayheadBroadcast', () => {
        it('does not broadcast while no peers are connected', async () => {
            vi.useFakeTimers();
            await sessionRuntimePrimitives.initialize('project-owner-1');
            collaborationStore.set(makeState({ localPeerId: 'local-1' }));
            latestPeerManager().getConnectedPeerIds.mockReturnValue([]);

            sessionRuntimePrimitives.startPlayheadBroadcast();
            vi.advanceTimersByTime(250);

            expect(latestPeerManager().broadcastPresence).not.toHaveBeenCalled();
        });

        it('does not broadcast when there is no active collaboration state', async () => {
            vi.useFakeTimers();
            await sessionRuntimePrimitives.initialize('project-owner-1');
            latestPeerManager().getConnectedPeerIds.mockReturnValue(['peer-1']);
            collaborationStore.set(null);

            sessionRuntimePrimitives.startPlayheadBroadcast();
            vi.advanceTimersByTime(250);

            expect(latestPeerManager().broadcastPresence).not.toHaveBeenCalled();
        });

        it('broadcasts the local playhead position at ~4 Hz once peers are connected', async () => {
            vi.useFakeTimers();
            await sessionRuntimePrimitives.initialize('project-owner-1');
            latestPeerManager().getConnectedPeerIds.mockReturnValue(['peer-1']);
            collaborationStore.set(makeState({ localPeerId: 'local-1', localName: 'Me', localColor: '#3b82f6' }));
            transportStoreMock.value = { playheadPosition: 42 };

            sessionRuntimePrimitives.startPlayheadBroadcast();
            vi.advanceTimersByTime(250);

            expect(latestPeerManager().broadcastPresence).toHaveBeenCalledTimes(1);
            expect(latestPeerManager().broadcastPresence).toHaveBeenCalledWith({
                type: 'presence',
                data: { peerId: 'local-1', name: 'Me', color: '#3b82f6', playheadBeat: 42 },
            });

            vi.advanceTimersByTime(250);
            expect(latestPeerManager().broadcastPresence).toHaveBeenCalledTimes(2);
        });

        it('defaults the playhead beat to null when the transport has no position yet', async () => {
            vi.useFakeTimers();
            await sessionRuntimePrimitives.initialize('project-owner-1');
            latestPeerManager().getConnectedPeerIds.mockReturnValue(['peer-1']);
            collaborationStore.set(makeState({ localPeerId: 'local-1' }));
            transportStoreMock.value = null;

            sessionRuntimePrimitives.startPlayheadBroadcast();
            vi.advanceTimersByTime(250);

            const [call] = latestPeerManager().broadcastPresence.mock.calls[0] as [{ data: { playheadBeat: unknown } }];
            expect(call.data.playheadBeat).toBeNull();
        });

        it('stops broadcasting once cleanup() clears the interval', async () => {
            vi.useFakeTimers();
            await sessionRuntimePrimitives.initialize('project-owner-1');
            latestPeerManager().getConnectedPeerIds.mockReturnValue(['peer-1']);
            collaborationStore.set(makeState({ localPeerId: 'local-1' }));

            sessionRuntimePrimitives.startPlayheadBroadcast();
            vi.advanceTimersByTime(250);
            const callsBeforeCleanup = latestPeerManager().broadcastPresence.mock.calls.length;

            sessionRuntimePrimitives.cleanup();
            vi.advanceTimersByTime(1000);

            expect(latestPeerManager().broadcastPresence).toHaveBeenCalledTimes(callsBeforeCleanup);
        });
    });
});
