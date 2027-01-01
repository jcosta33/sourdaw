import { type Doc, change, clone, init } from '@automerge/automerge';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createCrdtDoc,
    DOC_BRANCHES,
    getCrdtDoc,
    removeCrdtDoc,
    replaceCrdtDocInLineage,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';

import { JOIN_VERSION, type PeerId, type PeerMessage } from '../../../models/CollaborationTypes';
import {
    configurePreJoinBackupPort,
    type PreJoinBackupCaptureResult,
    type PreJoinBackupOpenResult,
} from '../../../ports/preJoinBackupPort';
import { collaborationStore } from '../../../stores/collaborationStore';
import { preJoinRecoveryStore } from '../../../stores/preJoinRecoveryStore';
import { installFakeDurableAssetIndexedDb } from '../../__tests__/fakeDurableAssetIndexedDb';
import { acceptAnswer } from '../acceptAnswer';
import { clearRemovedPeerRecoveries } from '../clearRemovedPeerRecoveries';
import { createSession } from '../createSession';
import { dismissRemovedPeerRecovery } from '../dismissRemovedPeerRecovery';
import { generateInvite } from '../generateInvite';
import { leaveSession } from '../leaveSession';
import { leaveSessionForProjectSwitch } from '../leaveSessionForProjectSwitch';
import { openRemovedPeerPreJoinCopy } from '../openRemovedPeerPreJoinCopy';
import { removePeerFromSession } from '../removePeerFromSession';
import { sessionRuntimePrimitives } from '../sessionManagement';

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
};

const wire = vi.hoisted(() => ({
    managers: [] as MockPeerManagerRecord[],
}));

const notifyUserMock = vi.hoisted(() => vi.fn());

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: notifyUserMock,
}));

vi.mock('../../../ports/collaborationAssetOwner', () => ({
    collaborationAssetOwnership: { getOwnerId: () => 'project:prejoin-recovery-test' },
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
            sendCrdtSync: (input: { peerId: PeerId; message: PeerMessage }) => {
                sent.push(input);
                return Promise.resolve();
            },
            sendCrdtSyncBuffered: (input: { peerId: PeerId; message: PeerMessage }) => {
                sent.push(input);
                return Promise.resolve();
            },
            broadcastCrdtSync: (message: PeerMessage) => {
                for (const peerId of connectedPeerIds) {
                    sent.push({ peerId, message });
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

function requireDefined<Value>(value: Value | undefined | null, label: string): Value {
    if (value === undefined || value === null) {
        throw new Error(`Expected ${label} to be defined`);
    }
    return value;
}

function currentManager(): MockPeerManagerRecord {
    return requireDefined(wire.managers.at(-1), 'current PeerConnectionManager');
}

function connectRemotePeer(manager: MockPeerManagerRecord, peerId: PeerId): void {
    manager.connectedPeerIds.add(peerId);
    manager.callbacks.onConnected(peerId);
}

function makeEncodedAnswer(peerId: PeerId, name: string, pendingPeerId: PeerId): string {
    return btoa(
        JSON.stringify({
            type: 'answer',
            peerId,
            name,
            sdp: 'answer-sdp',
            pendingPeerId,
            joinVersion: JOIN_VERSION,
        })
    );
}

async function admitJoiner(
    manager: MockPeerManagerRecord,
    peerId: PeerId,
    name: string
): Promise<{ pendingPeerId: PeerId }> {
    await generateInvite();
    const pendingPeerId = requireDefined(sessionRuntimePrimitives.state.pendingInviteId, 'pendingInviteId');
    await acceptAnswer(makeEncodedAnswer(peerId, name, pendingPeerId));
    connectRemotePeer(manager, peerId);
    return { pendingPeerId };
}

beforeAll(() => {
    installFakeDurableAssetIndexedDb();
});

describe('pre-join recovery', () => {
    let capturePreJoinBackup: ReturnType<typeof vi.fn<() => Promise<PreJoinBackupCaptureResult>>>;
    let openPreJoinBackupAsCopy: ReturnType<
        typeof vi.fn<(input: { backupId: string; copyLabel: string }) => Promise<PreJoinBackupOpenResult>>
    >;
    let releasePreJoinBackupPin: ReturnType<typeof vi.fn<(backupId: string) => void>>;

    beforeEach(() => {
        vi.clearAllMocks();
        wire.managers = [];
        preJoinRecoveryStore.set([]);
        installRootDocument(buildBaseRoot());

        capturePreJoinBackup = vi.fn(async () => ({
            status: 'captured' as const,
            backupId: 'backup-default',
            capturedAt: 1_700_000_000_000,
        }));
        openPreJoinBackupAsCopy = vi.fn(async ({ copyLabel }) => ({
            status: 'committed' as const,
            projectId: 'copy-project-1',
            projectName: `Studio Take (${copyLabel})`,
            createdAt: 1_700_000_050_000,
        }));
        releasePreJoinBackupPin = vi.fn();

        configurePreJoinBackupPort({
            capturePreJoinBackup,
            openPreJoinBackupAsCopy,
            releasePreJoinBackupPin,
        });
    });

    afterEach(async () => {
        configurePreJoinBackupPort(null);
        preJoinRecoveryStore.set([]);
        await leaveSession({ announceKeptProject: false });
        removeCrdtDoc('root');
    });

    it('captures the pre-join snapshot before SDP acceptance runs and never leaks backup metadata over sync or CRDT', async () => {
        const captureGate = Promise.withResolvers<PreJoinBackupCaptureResult>();
        capturePreJoinBackup.mockReturnValueOnce(captureGate.promise);

        await createSession('Host');
        const manager = currentManager();
        await generateInvite();
        const pendingPeerId = requireDefined(sessionRuntimePrimitives.state.pendingInviteId, 'pendingInviteId');
        const pendingEntry = requireDefined(manager.peers.get(pendingPeerId), 'pending peer entry');

        const accepting = acceptAnswer(makeEncodedAnswer('peer-a', 'Ada', pendingPeerId));

        await vi.waitFor(() => expect(capturePreJoinBackup).toHaveBeenCalledTimes(1));
        expect(pendingEntry.acceptAnswer).not.toHaveBeenCalled();
        expect(manager.peers.has('peer-a')).toBe(false);

        captureGate.resolve({
            status: 'captured',
            backupId: 'secret-prejoin-backup-id',
            capturedAt: 1_700_000_001_000,
        });
        await accepting;

        expect(pendingEntry.acceptAnswer).toHaveBeenCalledExactlyOnceWith('answer-sdp');
        connectRemotePeer(manager, 'peer-a');

        expect(JSON.stringify(manager.sent)).not.toContain('secret-prejoin-backup-id');
        expect(JSON.stringify(getCrdtDoc('root'))).not.toContain('secret-prejoin-backup-id');
        expect(JSON.stringify(getCrdtDoc(DOC_BRANCHES) ?? {})).not.toContain('secret-prejoin-backup-id');
    });

    it('records removed-peer recovery and keeps the pin across leaveSession teardown', async () => {
        capturePreJoinBackup.mockResolvedValueOnce({
            status: 'captured',
            backupId: 'backup-ada',
            capturedAt: 1_700_000_002_000,
        });

        await createSession('Host');
        const manager = currentManager();
        await admitJoiner(manager, 'peer-a', 'Ada');

        await removePeerFromSession('peer-a');

        expect(preJoinRecoveryStore.value).toEqual([
            {
                peerId: 'peer-a',
                peerName: 'Ada',
                removedAt: expect.any(Number),
                status: 'available',
                backupId: 'backup-ada',
                capturedAt: 1_700_000_002_000,
            },
        ]);
        expect(releasePreJoinBackupPin).not.toHaveBeenCalled();

        await leaveSession({ announceKeptProject: false });

        expect(preJoinRecoveryStore.value).toHaveLength(1);
        expect(releasePreJoinBackupPin).not.toHaveBeenCalled();
    });

    it('releases the pin and adds no recovery entry on voluntary peer-leave', async () => {
        capturePreJoinBackup.mockResolvedValueOnce({
            status: 'captured',
            backupId: 'backup-ada',
            capturedAt: 1_700_000_003_000,
        });

        await createSession('Host');
        const manager = currentManager();
        await admitJoiner(manager, 'peer-a', 'Ada');

        manager.callbacks.onMessage({
            peerId: 'peer-a',
            message: { type: 'peer-leave', peerId: 'peer-a' },
        });

        expect(preJoinRecoveryStore.value).toEqual([]);
        expect(releasePreJoinBackupPin).toHaveBeenCalledExactlyOnceWith('backup-ada');
    });

    it('opens the exact pre-join copy with copyLabel, notifies on commit, and keeps recovery when cancelled', async () => {
        capturePreJoinBackup.mockResolvedValueOnce({
            status: 'captured',
            backupId: 'backup-ada',
            capturedAt: 1_700_000_004_000,
        });

        await createSession('Host');
        const manager = currentManager();
        await admitJoiner(manager, 'peer-a', 'Ada');
        await removePeerFromSession('peer-a');

        openPreJoinBackupAsCopy.mockResolvedValueOnce({ status: 'cancelled' });
        expect(await openRemovedPeerPreJoinCopy('peer-a')).toEqual({ status: 'cancelled' });
        expect(openPreJoinBackupAsCopy).toHaveBeenCalledWith({
            backupId: 'backup-ada',
            copyLabel: 'Before Ada joined',
        });
        expect(preJoinRecoveryStore.value).toHaveLength(1);
        expect(releasePreJoinBackupPin).not.toHaveBeenCalled();
        expect(notifyUserMock).not.toHaveBeenCalled();

        openPreJoinBackupAsCopy.mockResolvedValueOnce({
            status: 'committed',
            projectId: 'copy-2',
            projectName: 'Studio Take (Before Ada joined)',
            createdAt: 1_700_000_099_000,
        });
        expect(await openRemovedPeerPreJoinCopy('peer-a')).toEqual({
            status: 'committed',
            projectId: 'copy-2',
            projectName: 'Studio Take (Before Ada joined)',
            createdAt: 1_700_000_099_000,
        });
        expect(preJoinRecoveryStore.value).toEqual([]);
        expect(releasePreJoinBackupPin).toHaveBeenCalledExactlyOnceWith('backup-ada');
        expect(notifyUserMock).toHaveBeenCalledWith(
            'Opened "Studio Take (Before Ada joined)" as a separate copy.',
            'info'
        );
    });

    it('catches thrown errors in openRemovedPeerPreJoinCopy, notifies error, and keeps recovery intact', async () => {
        capturePreJoinBackup.mockResolvedValueOnce({
            status: 'captured',
            backupId: 'backup-ada',
            capturedAt: 1_700_000_004_500,
        });

        await createSession('Host');
        const manager = currentManager();
        await admitJoiner(manager, 'peer-a', 'Ada');
        await removePeerFromSession('peer-a');

        openPreJoinBackupAsCopy.mockRejectedValueOnce(new Error('Storage exploded'));

        await expect(openRemovedPeerPreJoinCopy('peer-a')).resolves.toEqual({ status: 'failed' });
        expect(notifyUserMock).toHaveBeenCalledWith('Could not open the pre-join copy for Ada.', 'error');
        expect(preJoinRecoveryStore.value).toHaveLength(1);
        expect(releasePreJoinBackupPin).not.toHaveBeenCalled();
    });

    it('dismissRemovedPeerRecovery removes the entry and releases its pin', async () => {
        capturePreJoinBackup.mockResolvedValueOnce({
            status: 'captured',
            backupId: 'backup-ada',
            capturedAt: 1_700_000_005_000,
        });

        await createSession('Host');
        const manager = currentManager();
        await admitJoiner(manager, 'peer-a', 'Ada');
        await removePeerFromSession('peer-a');

        dismissRemovedPeerRecovery('peer-a');

        expect(preJoinRecoveryStore.value).toEqual([]);
        expect(releasePreJoinBackupPin).toHaveBeenCalledExactlyOnceWith('backup-ada');
    });

    it('preserves recoveries across leaveSessionForProjectSwitch and clears them on clearRemovedPeerRecoveries', async () => {
        capturePreJoinBackup.mockResolvedValueOnce({
            status: 'captured',
            backupId: 'backup-ada',
            capturedAt: 1_700_000_006_000,
        });

        await createSession('Host');
        const manager = currentManager();
        await admitJoiner(manager, 'peer-a', 'Ada');
        await removePeerFromSession('peer-a');

        // Leaving for a project switch before commit must keep recovery intact if the switch cancels or fails.
        await leaveSessionForProjectSwitch();
        expect(collaborationStore.value?.isEnabled).toBe(false);
        expect(preJoinRecoveryStore.value).toHaveLength(1);
        expect(releasePreJoinBackupPin).not.toHaveBeenCalled();

        clearRemovedPeerRecoveries();
        expect(preJoinRecoveryStore.value).toEqual([]);
        expect(releasePreJoinBackupPin).toHaveBeenCalledExactlyOnceWith('backup-ada');
    });

    it('tracks per-peer pre-join backups independently across multiple peers', async () => {
        capturePreJoinBackup
            .mockResolvedValueOnce({
                status: 'captured',
                backupId: 'backup-a',
                capturedAt: 1_700_000_010_000,
            })
            .mockResolvedValueOnce({
                status: 'captured',
                backupId: 'backup-b',
                capturedAt: 1_700_000_020_000,
            });

        await createSession('Host');
        const manager = currentManager();
        await admitJoiner(manager, 'peer-a', 'Ada');
        await admitJoiner(manager, 'peer-b', 'Bea');

        await removePeerFromSession('peer-b');

        expect(collaborationStore.value?.peers.map((peer) => peer.id)).toEqual(['peer-a']);
        expect(preJoinRecoveryStore.value).toEqual([
            expect.objectContaining({
                peerId: 'peer-b',
                peerName: 'Bea',
                status: 'available',
                backupId: 'backup-b',
            }),
        ]);
        expect(releasePreJoinBackupPin).not.toHaveBeenCalled();

        await leaveSession({ announceKeptProject: false });
        expect(releasePreJoinBackupPin).toHaveBeenCalledExactlyOnceWith('backup-a');
    });

    it('still admits the peer, warns, and records unavailable recovery when pre-join capture fails or throws', async () => {
        capturePreJoinBackup
            .mockResolvedValueOnce({ status: 'unavailable', reason: 'recording was in progress' })
            .mockRejectedValueOnce(new Error('IDB transaction aborted'));

        await createSession('Host');
        const manager = currentManager();
        await admitJoiner(manager, 'peer-a', 'Ada');
        await admitJoiner(manager, 'peer-b', 'Bea');

        expect(collaborationStore.value?.peers.map((peer) => peer.id)).toEqual(['peer-a', 'peer-b']);
        expect(notifyUserMock).toHaveBeenCalledWith(
            'Could not save a pre-join snapshot before Ada joined (recording was in progress). If you remove them later, automatic pre-join recovery will not be available.',
            'warning'
        );
        expect(notifyUserMock).toHaveBeenCalledWith(
            'Could not save a pre-join snapshot before Bea joined (IDB transaction aborted). If you remove them later, automatic pre-join recovery will not be available.',
            'warning'
        );

        await removePeerFromSession('peer-a');
        await removePeerFromSession('peer-b');

        expect(preJoinRecoveryStore.value).toEqual([
            expect.objectContaining({
                peerId: 'peer-b',
                peerName: 'Bea',
                status: 'unavailable',
                reason: 'IDB transaction aborted',
            }),
            expect.objectContaining({
                peerId: 'peer-a',
                peerName: 'Ada',
                status: 'unavailable',
                reason: 'recording was in progress',
            }),
        ]);
        expect(await openRemovedPeerPreJoinCopy('peer-a')).toEqual({ status: 'unavailable' });
    });

    it('immediately releases the pre-join backup pin if acceptAnswer fails or is superseded after capture', async () => {
        capturePreJoinBackup.mockResolvedValueOnce({
            status: 'captured',
            backupId: 'backup-rejected',
            capturedAt: 1_700_000_030_000,
        });

        await createSession('Host');
        const manager = currentManager();
        await generateInvite();
        const pending1 = requireDefined(sessionRuntimePrimitives.state.pendingInviteId, 'pendingInviteId');
        const peer1 = requireDefined(manager.peers.get(pending1), 'pending peer 1');
        peer1.acceptAnswer.mockRejectedValueOnce(new Error('ICE failed'));

        await expect(acceptAnswer(makeEncodedAnswer('peer-a', 'Ada', pending1))).rejects.toThrow('ICE failed');
        expect(releasePreJoinBackupPin).toHaveBeenCalledExactlyOnceWith('backup-rejected');

        releasePreJoinBackupPin.mockClear();
        capturePreJoinBackup.mockResolvedValueOnce({
            status: 'captured',
            backupId: 'backup-superseded',
            capturedAt: 1_700_000_031_000,
        });

        await generateInvite();
        const pending2 = requireDefined(sessionRuntimePrimitives.state.pendingInviteId, 'pendingInviteId');
        const peer2 = requireDefined(manager.peers.get(pending2), 'pending peer 2');
        const sdpDeferred = Promise.withResolvers<void>();
        peer2.acceptAnswer.mockReturnValueOnce(sdpDeferred.promise);

        const accepting = acceptAnswer(makeEncodedAnswer('peer-b', 'Bea', pending2));
        await vi.waitFor(() => expect(peer2.acceptAnswer).toHaveBeenCalledTimes(1));

        // Leaving supersedes the in-flight acceptAnswer.
        await leaveSession({ announceKeptProject: false });
        sdpDeferred.resolve();

        await expect(accepting).rejects.toThrow('superseded');
        expect(releasePreJoinBackupPin).toHaveBeenCalledExactlyOnceWith('backup-superseded');
    });
});
