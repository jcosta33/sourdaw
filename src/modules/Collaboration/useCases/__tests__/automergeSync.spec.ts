import { setImmediate } from 'node:timers/promises';

import {
    init as automergeInit,
    initSyncState,
    change,
    clone,
    decodeSyncMessage,
    encodeSyncMessage,
    generateSyncMessage,
    getChanges,
    getHeads,
    getMissingDeps,
    load,
    merge,
    receiveSyncMessage,
    save,
    type Doc,
    type Heads,
    type SyncState,
} from '@automerge/automerge';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';

import {
    subscribeToCrdtChanges,
    getCrdtDoc,
    createCrdtDoc,
    replaceCrdtDocInLineage,
    removeCrdtDoc,
    sanitizeIncomingCrdtDocument,
    hasCrdtDoc,
    getCrdtDocIds,
    persistCrdtProject,
    runCrdtPersistenceBarrier,
} from '#/modules/CrdtDocument/useCases';
import { base64ToBytes, bytesToBase64 } from '#/utils/base64';

import { type PeerId, type PeerMessage } from '../../models/CollaborationTypes';
import { type PeerConnectionManager } from '../../repositories/peerConnection';
import { AssetTransfer } from '../assetTransfer';
import { AutomergeSync } from '../automergeSync';

import { installFakeDurableAssetIndexedDb, type FakeDurableAssetIndexedDb } from './fakeDurableAssetIndexedDb';
import { createPeerSyncMessages } from './peerSyncHandshake';

type CommandUseCases = typeof import('#/modules/Command/useCases');

const command_mocks = vi.hoisted(() => ({
    sync_action_replay_metadata: vi.fn<(entries: readonly { id: string }[]) => void>(),
    get_executable_app_action_effect: vi.fn<CommandUseCases['getExecutableAppActionEffect']>(() => {
        throw new Error('Unexpected getExecutableAppActionEffect call in AutomergeSync fixture');
    }),
    execute_app_action: vi.fn<CommandUseCases['executeAppAction']>(() => {
        throw new Error('Unexpected executeAppAction call in AutomergeSync fixture');
    }),
    push_undo_entry: vi.fn<CommandUseCases['pushUndoEntry']>(() => {
        throw new Error('Unexpected pushUndoEntry call in AutomergeSync fixture');
    }),
}));

const crdt_mocks = vi.hoisted(() => ({
    wait_for_document_transition: vi.fn<(docId: string) => Promise<'aborted' | 'committed'> | null>(),
    persist_project: vi.fn().mockResolvedValue(undefined),
}));

let durableAssetIndexedDb: FakeDurableAssetIndexedDb;

beforeAll(() => {
    durableAssetIndexedDb = installFakeDurableAssetIndexedDb();
});

vi.mock('#/modules/Command/useCases', () => ({
    isAppActionConflictError: vi.fn(() => false),
    commitUndoEntry: vi.fn(),
    createUndoEntry: vi.fn(),
    describeAppActionRefusal: vi.fn(),
    isAppActionAdmissionRefusal: vi.fn(),
    executeUserAppAction: vi.fn(),
    syncActionReplayMetadata: command_mocks.sync_action_replay_metadata,
    getExecutableAppActionEffect: command_mocks.get_executable_app_action_effect,
    executeAppAction: command_mocks.execute_app_action,
    pushUndoEntry: command_mocks.push_undo_entry,
}));

vi.mock('#/modules/CrdtDocument/useCases', () => ({
    captureProjectRootIdentity: vi.fn(() => 'fixture-root'),
    subscribeToCrdtChanges: vi.fn(),
    getCrdtDoc: vi.fn(),
    createCrdtDoc: vi.fn(),
    replaceCrdtDocInLineage: vi.fn(),
    removeCrdtDoc: vi.fn(),
    hasCrdtDoc: vi.fn(),
    getCrdtDocIds: vi.fn().mockReturnValue([]),
    // Every exchange here is between copies of one document.
    // automergeSync.unrelatedProject.integration.spec.ts covers the refusal.
    readDocumentOrigins: () => [],
    persistCrdtProject: crdt_mocks.persist_project,
    runCrdtPersistenceBarrier: vi.fn(
        async (
            operation: (input: {
                persistCurrentProject: (expectedRootHeads?: readonly string[]) => Promise<unknown>;
            }) => Promise<void>
        ) => {
            let invoked = false;
            let result: unknown;
            const persistCurrentProject = async (expectedRootHeads?: readonly string[]) => {
                invoked = true;
                try {
                    await crdt_mocks.persist_project(expectedRootHeads);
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
            };
            try {
                await operation({ persistCurrentProject });
            } catch (error) {
                return { status: 'failed', durable: { write: 'none' }, error };
            }
            return invoked ? result : { status: 'skipped', reason: 'operation-declined', durable: { write: 'none' } };
        }
    ),
    waitForCrdtDocumentTransition: crdt_mocks.wait_for_document_transition,
    sanitizeIncomingCrdtDocument: vi.fn((document) => document),
    DOC_PREFIX_ROOT: 'root',
    DOC_BRANCHES: '__branches__',
}));

function makePeerManager() {
    return {
        getConnectedPeerIds: vi.fn().mockReturnValue([]),
        sendCrdtSync: vi.fn(),
    };
}

/** A real base64 Automerge sync message for the `root` doc (so receiveSync's
 *  receiveSyncMessage decode succeeds and we reach replaceCrdtDocInLineage). */
function makeRealSyncMessage(): string {
    const doc = createAmDoc();
    const [, message] = generateSyncMessage(doc, initSyncState());
    return bytesToBase64(message!);
}

// Minimal real Automerge doc helper. `@automerge/automerge` is NOT mocked, so
// this returns a genuine empty doc for receiveSyncMessage to operate on.
function createAmDoc(): Doc<unknown> {
    return automergeInit();
}

type SeededDoc = {
    actionHistory?: { entries: { id: string }[] };
    projectId?: string;
    projectMeta?: { projectId?: string; name?: string };
    /** A slot with no store projection — stands in for ordinary project truth. */
    peerProbe?: string;
};

/**
 * A document seeded with the shared history slot, so a peer copy forked from it
 * merges against the same lineage instead of an unrelated document.
 */
function seedAmDoc(): Doc<SeededDoc> {
    return change(automergeInit<SeededDoc>('aaaaaaaaaaaaaaaa'), (draft) => {
        draft.actionHistory = { entries: [] };
    });
}

/**
 * Forks `deliverPeerSync`'s "live" and "remote" documents from one canonical
 * `seedAmDoc()` call instead of calling it twice.
 *
 * `change()` stamps every change with the wall-clock second, so two
 * independent `seedAmDoc()` calls only produce byte-identical seq-1 changes
 * when they land in the same second — under load they can straddle a
 * boundary, and Automerge then rejects the second seq 1 from actor
 * `aaaaaaaaaaaaaaaa` as ambiguous (`RangeError: duplicate seq 1 found for
 * actor aaaaaaaaaaaaaaaa`). Cloning a single genesis document is
 * deterministic regardless of timing, and giving each fork its own actor id
 * keeps them from ever colliding on a future seq of their own.
 */
function forkPeerDocs(): { live: Doc<SeededDoc>; remoteSeed: Doc<SeededDoc> } {
    const canonical = seedAmDoc();
    return {
        live: clone<SeededDoc>(canonical, 'aaaaaaaaaaaaaaaa'),
        remoteSeed: clone<SeededDoc>(canonical, 'bbbbbbbbbbbbbbbb'),
    };
}

describe('AutomergeSync', () => {
    beforeEach(() => {
        durableAssetIndexedDb.reset();
        vi.clearAllMocks();
        crdt_mocks.wait_for_document_transition.mockReturnValue(null);
        // `clearAllMocks` clears calls but not queued `...Once` implementations,
        // so an unconsumed one from an earlier test would decide whether the
        // first message of a later exchange sanitizes. Reset to the passthrough
        // default instead of inheriting that.
        vi.mocked(sanitizeIncomingCrdtDocument).mockReset();
        vi.mocked(sanitizeIncomingCrdtDocument).mockImplementation((document) => document);
        // The repository doubles are stateful stand-ins in several tests, and
        // `clearAllMocks` clears calls but leaves implementations and canned
        // return values in place — so without this a stand-in keeps answering
        // for the next test, from a closure whose subject is already gone.
        vi.mocked(subscribeToCrdtChanges)
            .mockReset()
            .mockReturnValue(() => {});
        vi.mocked(getCrdtDoc).mockReset();
        vi.mocked(createCrdtDoc).mockReset();
        vi.mocked(replaceCrdtDocInLineage).mockReset();
        vi.mocked(removeCrdtDoc).mockReset();
        vi.mocked(hasCrdtDoc).mockReset().mockReturnValue(false);
        vi.mocked(getCrdtDocIds).mockReset().mockReturnValue([]);
        vi.mocked(persistCrdtProject).mockReset().mockResolvedValue(undefined);
    });

    afterEach(() => {
        expect(command_mocks.get_executable_app_action_effect).not.toHaveBeenCalled();
        expect(command_mocks.execute_app_action).not.toHaveBeenCalled();
        expect(command_mocks.push_undo_entry).not.toHaveBeenCalled();
    });

    it('subscribes to CRDT changes on start using injected dependencies', () => {
        vi.mocked(subscribeToCrdtChanges).mockReturnValue(() => {});
        const sync = new AutomergeSync(makePeerManager());

        sync.start();

        expect(subscribeToCrdtChanges).toHaveBeenCalledTimes(1);
    });

    it('§fix-14 start() is idempotent: a second start unsubscribes the first', () => {
        const unsub = vi.fn();
        vi.mocked(subscribeToCrdtChanges).mockReturnValue(unsub);
        const sync = new AutomergeSync(makePeerManager());

        sync.start();
        sync.start();

        // The first subscription must be torn down before re-subscribing.
        expect(unsub).toHaveBeenCalledTimes(1);
        expect(subscribeToCrdtChanges).toHaveBeenCalledTimes(2);
    });

    it('§fix-5 drops a sync for an unknown docId (never mints arbitrary docs)', () => {
        const sync = new AutomergeSync(makePeerManager());

        sync.receiveSync({ peerId: 'p1', docId: 'evil-doc', syncMessageBase64: makeRealSyncMessage() });

        expect(createCrdtDoc).not.toHaveBeenCalled();
        expect(replaceCrdtDocInLineage).not.toHaveBeenCalled();
    });

    it('§fix-5 accepts a sync for a known docId (root)', () => {
        vi.mocked(getCrdtDoc).mockReturnValue(createAmDoc());
        const sync = new AutomergeSync(makePeerManager());

        sync.receiveSync({ peerId: 'p1', docId: 'root', syncMessageBase64: makeRealSyncMessage() });

        expect(replaceCrdtDocInLineage).toHaveBeenCalledWith(expect.objectContaining({ id: 'root' }));
    });

    it.each([
        { label: 'the same project identity text', remoteProjectId: undefined },
        { label: 'a differing project identity', remoteProjectId: 'project:host' },
    ])(
        'waits through a change-free handshake and reports the later authoritative root advance with $label',
        ({ remoteProjectId }) => {
            const { live: initialLive, remoteSeed } = forkPeerDocs();
            let live: Doc<unknown> = initialLive;
            vi.mocked(getCrdtDoc).mockImplementation(() => live);
            vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
                live = doc;
            });
            const onSyncApplied = vi.fn();
            const onSyncConverged = vi.fn();
            const sync = new AutomergeSync(makePeerManager(), { onSyncApplied, onSyncConverged });

            const remote = change(remoteSeed, (draft) => {
                draft.peerProbe = 'host-authoritative';
                if (remoteProjectId) {
                    draft.projectId = remoteProjectId;
                }
            });
            const messages = createPeerSyncMessages({ remote, local: live });
            sync.receiveSync({ peerId: 'host-peer', docId: 'root', syncMessageBase64: messages[0]! });

            expect(onSyncApplied).not.toHaveBeenCalled();
            expect(onSyncConverged).not.toHaveBeenCalled();
            for (const syncMessageBase64 of messages.slice(1)) {
                sync.receiveSync({ peerId: 'host-peer', docId: 'root', syncMessageBase64 });
            }

            expect(onSyncApplied).toHaveBeenCalledExactlyOnceWith({ peerId: 'host-peer', docId: 'root' });
            expect(onSyncConverged).toHaveBeenCalledExactlyOnceWith({ peerId: 'host-peer', docId: 'root' });
        }
    );

    it('journals a converged owner handoff before persistence and commits it afterward', async () => {
        const order: string[] = [];
        const persistenceEntered = Promise.withResolvers<void>();
        const releasePersistence = Promise.withResolvers<void>();
        const commitEntered = Promise.withResolvers<void>();
        const releaseCommit = Promise.withResolvers<void>();
        const { live: initialLive, remoteSeed } = forkPeerDocs();
        let live: Doc<unknown> = initialLive;
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
            order.push('publish-root');
        });
        vi.mocked(persistCrdtProject).mockImplementation(async () => {
            order.push('persist-project');
            persistenceEntered.resolve();
            await releasePersistence.promise;
        });
        const peerManager = makePeerManager();
        peerManager.getConnectedPeerIds.mockReturnValue(['host-peer']);
        const sync = new AutomergeSync(peerManager, {
            prepareSyncPersistence: async () => {
                order.push('prepare-handoff');
                return {
                    commit: async () => {
                        order.push('commit-handoff');
                        commitEntered.resolve();
                        await releaseCommit.promise;
                    },
                    abort: async () => undefined,
                };
            },
        });
        const remote = change(remoteSeed, (draft) => {
            draft.projectId = 'project:host-authoritative';
            draft.peerProbe = 'host-root-advanced';
        });

        const editBearingMessage = createPeerSyncMessages({ remote, local: live }).find(
            (message) => decodeSyncMessage(base64ToBytes(message)).changes.length > 0
        );
        expect(editBearingMessage).toBeDefined();
        sync.receiveSync({ peerId: 'host-peer', docId: 'root', syncMessageBase64: editBearingMessage! });

        await persistenceEntered.promise;
        await setImmediate();
        expect(peerManager.sendCrdtSync).not.toHaveBeenCalled();

        releasePersistence.resolve();
        await commitEntered.promise;
        await setImmediate();
        expect(peerManager.sendCrdtSync).not.toHaveBeenCalled();

        releaseCommit.resolve();
        await sync.flushPersistence();

        expect(order).toEqual(['prepare-handoff', 'publish-root', 'persist-project', 'commit-handoff']);
        await vi.waitFor(() => {
            expect(peerManager.sendCrdtSync).toHaveBeenCalled();
        });
    });

    it('finishes a persisted owner handoff after session teardown before reopening the authoritative asset', async () => {
        const previousOwnerId = 'project:teardown-source';
        const nextOwnerId = 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa';
        const { live: initialLive, remoteSeed } = forkPeerDocs();
        let live: Doc<unknown> = initialLive;
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
        });
        const peer = makePeerManager() as unknown as PeerConnectionManager;
        const transfer = new AssetTransfer(
            peer,
            { onAssetAvailable: vi.fn(), onProgress: vi.fn(), onTransferFailed: vi.fn() },
            previousOwnerId
        );
        const staged = await transfer.stageDurableAsset(
            new Blob(['teardown-after-persistence']),
            'teardown-after-persistence.wav',
            'asset-stage-teardown-after-persistence'
        );
        await transfer.promoteDurableStagedAsset(staged.leaseId, staged.hash);
        let sync!: AutomergeSync;
        let firstPersistence = true;
        vi.mocked(persistCrdtProject).mockImplementation(async () => {
            if (firstPersistence) {
                firstPersistence = false;
                sync.stop();
                transfer.dispose();
            }
        });
        sync = new AutomergeSync(makePeerManager(), {
            captureSyncAcceptance: () => ({ accepted: true, senderIsHost: true }),
            prepareSyncPersistence: async ({ projectId }) => {
                const transition = await transfer.prepareDurableOwnerRebind(projectId!);
                if (transition.status === 'failed') {
                    throw new Error(transition.reason);
                }
                return { commit: transition.commit, abort: transition.abort };
            },
        });
        const remote = change(remoteSeed, (draft) => {
            draft.projectMeta = { projectId: nextOwnerId };
            draft.peerProbe = 'persisted-before-session-teardown';
        });

        for (const syncMessageBase64 of createPeerSyncMessages({ remote, local: live })) {
            sync.receiveSync({ peerId: 'host-peer', docId: 'root', syncMessageBase64 });
        }
        await sync.settleDurableTeardown();

        const authoritativeOwner = new AssetTransfer(
            peer,
            { onAssetAvailable: vi.fn(), onProgress: vi.fn(), onTransferFailed: vi.fn() },
            nextOwnerId
        );
        await expect(authoritativeOwner.reopenDurableAsset(staged.hash)).resolves.toMatchObject({
            status: 'opened',
            hash: staged.hash,
        });
        expect(durableAssetIndexedDb.countRecords('ownerHandoffs')).toBe(0);
        authoritativeOwner.dispose();
    });

    it('adopts the settled owner from an authoritative converged root without rewriting project state', async () => {
        const persistenceEntered = Promise.withResolvers<void>();
        const releasePersistence = Promise.withResolvers<void>();
        const commitEntered = Promise.withResolvers<void>();
        const releaseCommit = Promise.withResolvers<void>();
        const canonical = change(seedAmDoc(), (draft) => {
            draft.projectMeta = { projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa' };
        });
        let live: Doc<unknown> = clone(canonical, 'aaaaaaaaaaaaaaaa');
        const remote = clone(canonical, 'bbbbbbbbbbbbbbbb');
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
        });
        vi.mocked(persistCrdtProject).mockImplementation(async () => {
            persistenceEntered.resolve();
            await releasePersistence.promise;
        });
        const commitHandoff = vi.fn(async () => {
            commitEntered.resolve();
            await releaseCommit.promise;
        });
        const prepareSyncPersistence = vi.fn(async () => ({
            commit: commitHandoff,
            abort: async () => undefined,
        }));
        const peerManager = makePeerManager();
        peerManager.getConnectedPeerIds.mockReturnValue(['host-peer']);
        const sync = new AutomergeSync(peerManager, {
            captureSyncAcceptance: () => ({ accepted: true, senderIsHost: true }),
            prepareSyncPersistence,
        });

        const noChangeMessage = createPeerSyncMessages({ remote, local: live }).find(
            (message) => decodeSyncMessage(base64ToBytes(message)).changes.length === 0
        );
        expect(noChangeMessage).toBeDefined();
        sync.receiveSync({ peerId: 'host-peer', docId: 'root', syncMessageBase64: noChangeMessage! });

        await persistenceEntered.promise;
        await setImmediate();
        expect(peerManager.sendCrdtSync).not.toHaveBeenCalled();

        releasePersistence.resolve();
        await commitEntered.promise;
        await setImmediate();
        expect(peerManager.sendCrdtSync).not.toHaveBeenCalled();

        releaseCommit.resolve();
        await sync.flushPersistence();

        expect(prepareSyncPersistence).toHaveBeenCalledWith({
            peerId: 'host-peer',
            docId: 'root',
            projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
            rootHeads: [...getHeads(canonical)].map(String).toSorted(),
            senderIsHost: true,
        });
        expect(commitHandoff).toHaveBeenCalledOnce();
        expect(replaceCrdtDocInLineage).not.toHaveBeenCalled();
        expect(persistCrdtProject).toHaveBeenCalledExactlyOnceWith([...getHeads(canonical)].map(String).toSorted());
        await vi.waitFor(() => {
            expect(peerManager.sendCrdtSync).toHaveBeenCalled();
        });
    });

    it.each(['persistence', 'commit'] as const)(
        'does not reply after a changed root owner handoff %s failure',
        async (failurePoint) => {
            const { live: initialLive, remoteSeed } = forkPeerDocs();
            let live: Doc<unknown> = initialLive;
            vi.mocked(getCrdtDoc).mockImplementation(() => live);
            vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
                live = doc;
            });
            const failure = new Error(`${failurePoint} failed`);
            vi.mocked(persistCrdtProject).mockImplementation(async () => {
                if (failurePoint === 'persistence') {
                    throw failure;
                }
            });
            const onPersistError = vi.fn();
            const onPostPersistError = vi.fn();
            const peerManager = makePeerManager();
            peerManager.getConnectedPeerIds.mockReturnValue(['host-peer']);
            const sync = new AutomergeSync(peerManager, {
                onPersistError,
                onPostPersistError,
                prepareSyncPersistence: async () => ({
                    commit: async () => {
                        if (failurePoint === 'commit') {
                            throw failure;
                        }
                    },
                    abort: async () => undefined,
                }),
            });
            const remote = change(remoteSeed, (draft) => {
                draft.projectId = 'project:host-authoritative';
                draft.peerProbe = 'host-root-advanced';
            });
            const editBearingMessage = createPeerSyncMessages({ remote, local: live }).find(
                (message) => decodeSyncMessage(base64ToBytes(message)).changes.length > 0
            );
            expect(editBearingMessage).toBeDefined();

            sync.receiveSync({ peerId: 'host-peer', docId: 'root', syncMessageBase64: editBearingMessage! });
            await sync.flushPersistence();

            expect(peerManager.sendCrdtSync).not.toHaveBeenCalled();
            if (failurePoint === 'persistence') {
                expect(onPersistError).toHaveBeenCalledExactlyOnceWith(failure);
                expect(onPostPersistError).not.toHaveBeenCalled();
            } else {
                expect(onPersistError).not.toHaveBeenCalled();
                expect(onPostPersistError).toHaveBeenCalledExactlyOnceWith(failure);
            }
        }
    );

    it('reports a terminal preparation failure without poisoning later teardown attempts', async () => {
        const { live: initialLive, remoteSeed } = forkPeerDocs();
        let live: Doc<unknown> = initialLive;
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
        });
        const preparationError = new Error('owner preparation rolled back');
        const onPersistError = vi.fn();
        const sync = new AutomergeSync(makePeerManager(), {
            captureSyncAcceptance: () => ({ accepted: true, senderIsHost: true }),
            prepareSyncPersistence: async () => {
                throw preparationError;
            },
            onPersistError,
        });
        const remote = change(remoteSeed, (draft) => {
            draft.projectMeta = { projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa' };
            draft.peerProbe = 'preparation-failed';
        });

        for (const syncMessageBase64 of createPeerSyncMessages({ remote, local: live })) {
            sync.receiveSync({ peerId: 'host-peer', docId: 'root', syncMessageBase64 });
        }
        await sync.flushPersistence();

        expect(onPersistError).toHaveBeenCalledExactlyOnceWith(preparationError);
        expect(persistCrdtProject).not.toHaveBeenCalled();
        await expect(sync.settleDurableTeardown()).resolves.toBeUndefined();
        await expect(sync.settleDurableTeardown()).resolves.toBeUndefined();
    });

    it.each(['persistence', 'commit'] as const)(
        'does not reply after a no-op root owner handoff %s failure',
        async (failurePoint) => {
            const canonical = change(seedAmDoc(), (draft) => {
                draft.projectMeta = { projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa' };
            });
            const live: Doc<unknown> = clone(canonical, 'aaaaaaaaaaaaaaaa');
            const remote = clone(canonical, 'bbbbbbbbbbbbbbbb');
            vi.mocked(getCrdtDoc).mockReturnValue(live);
            const failure = new Error(`${failurePoint} failed`);
            vi.mocked(persistCrdtProject).mockImplementation(async () => {
                if (failurePoint === 'persistence') {
                    throw failure;
                }
            });
            const onPersistError = vi.fn();
            const onPostPersistError = vi.fn();
            const peerManager = makePeerManager();
            peerManager.getConnectedPeerIds.mockReturnValue(['host-peer']);
            const sync = new AutomergeSync(peerManager, {
                captureSyncAcceptance: () => ({ accepted: true, senderIsHost: true }),
                onPersistError,
                onPostPersistError,
                prepareSyncPersistence: async () => ({
                    commit: async () => {
                        if (failurePoint === 'commit') {
                            throw failure;
                        }
                    },
                    abort: async () => undefined,
                }),
            });
            const noChangeMessage = createPeerSyncMessages({ remote, local: live }).find(
                (message) => decodeSyncMessage(base64ToBytes(message)).changes.length === 0
            );
            expect(noChangeMessage).toBeDefined();

            sync.receiveSync({ peerId: 'host-peer', docId: 'root', syncMessageBase64: noChangeMessage! });
            await sync.flushPersistence();

            expect(peerManager.sendCrdtSync).not.toHaveBeenCalled();
            if (failurePoint === 'persistence') {
                expect(onPersistError).toHaveBeenCalledExactlyOnceWith(failure);
                expect(onPostPersistError).not.toHaveBeenCalled();
            } else {
                expect(onPersistError).not.toHaveBeenCalled();
                expect(onPostPersistError).toHaveBeenCalledExactlyOnceWith(failure);
            }
        }
    );

    it('replies after a no-change prepared branch sync commits its peer state', async () => {
        const { live: initialLive } = forkPeerDocs();
        let live: Doc<unknown> = initialLive;
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
        });
        const peerManager = makePeerManager();
        peerManager.getConnectedPeerIds.mockReturnValue(['editor']);
        const sync = new AutomergeSync(peerManager, { prepareSyncPersistence: async () => undefined });
        const unchangedPeer = clone(initialLive, 'cccccccccccccccc');

        for (const syncMessageBase64 of createPeerSyncMessages({ remote: unchangedPeer, local: live })) {
            sync.receiveSync({ peerId: 'editor', docId: 'branch_feature', syncMessageBase64 });
        }
        await sync.flushPersistence();

        await vi.waitFor(() => {
            expect(peerManager.sendCrdtSync).toHaveBeenCalledWith(
                expect.objectContaining({
                    peerId: 'editor',
                    message: expect.objectContaining({ docId: 'branch_feature' }),
                })
            );
        });
    });

    it('abandons a no-op root owner handoff when the session stops before adoption', async () => {
        const canonical = change(seedAmDoc(), (draft) => {
            draft.projectMeta = { projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa' };
        });
        const live: Doc<unknown> = clone(canonical, 'aaaaaaaaaaaaaaaa');
        const remote = clone(canonical, 'bbbbbbbbbbbbbbbb');
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        const peer = makePeerManager() as unknown as PeerConnectionManager;
        const transfer = new AssetTransfer(
            peer,
            { onAssetAvailable: vi.fn(), onProgress: vi.fn(), onTransferFailed: vi.fn() },
            'project:abandoned-no-op-source'
        );
        const staged = await transfer.stageDurableAsset(
            new Blob(['abandoned-no-op']),
            'abandoned-no-op.wav',
            'asset-stage-abandoned-no-op'
        );
        transfer.protectDurableStagedAssetAcrossTransfer(staged.leaseId);
        const prepared = Promise.withResolvers<void>();
        const releasePreparation = Promise.withResolvers<void>();
        const peerManager = makePeerManager();
        peerManager.getConnectedPeerIds.mockReturnValue(['host-peer']);
        const sync = new AutomergeSync(peerManager, {
            captureSyncAcceptance: () => ({ accepted: true, senderIsHost: true }),
            prepareSyncPersistence: async ({ projectId }) => {
                const transition = await transfer.prepareDurableOwnerRebind(projectId!);
                if (transition.status === 'failed') {
                    throw new Error(transition.reason);
                }
                prepared.resolve();
                await releasePreparation.promise;
                return { commit: transition.commit, abort: transition.abort };
            },
        });

        for (const syncMessageBase64 of createPeerSyncMessages({ remote, local: live })) {
            sync.receiveSync({ peerId: 'host-peer', docId: 'root', syncMessageBase64 });
        }
        await prepared.promise;
        sync.stop();
        transfer.dispose();
        releasePreparation.resolve();
        await sync.flushPersistence();

        const replacementSource = new AssetTransfer(
            peer,
            { onAssetAvailable: vi.fn(), onProgress: vi.fn(), onTransferFailed: vi.fn() },
            'project:abandoned-no-op-source'
        );
        const replacement = await replacementSource.prepareDurableOwnerRebind('project:replacement-after-no-op');
        expect(replacement).toMatchObject({ status: 'prepared' });
        await replacementSource.commitDurableOwnerRebind('project:replacement-after-no-op');
        const replacementOwner = new AssetTransfer(
            peer,
            { onAssetAvailable: vi.fn(), onProgress: vi.fn(), onTransferFailed: vi.fn() },
            'project:replacement-after-no-op'
        );
        await expect(replacementOwner.reopenDurableStagedAsset(staged.leaseId, staged.hash)).resolves.toMatchObject({
            status: 'opened',
        });
        replacementOwner.dispose();
        replacementSource.dispose();
    });

    it('retains a prepared handoff when project persistence fails before commit', async () => {
        const { live: initialLive, remoteSeed } = forkPeerDocs();
        let live: Doc<unknown> = initialLive;
        let handoffPrepared = false;
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
        });
        vi.mocked(persistCrdtProject).mockImplementation(async () => {
            if (handoffPrepared) {
                throw new Error('persistence interrupted');
            }
        });
        const commitHandoff = vi.fn<() => Promise<void>>();
        const onPersistError = vi.fn();
        const sync = new AutomergeSync(makePeerManager(), {
            prepareSyncPersistence: async () => {
                handoffPrepared = true;
                return { commit: commitHandoff, abort: vi.fn().mockResolvedValue(undefined) };
            },
            onPersistError,
        });
        const remote = change(remoteSeed, (draft) => {
            draft.projectId = 'project:host-authoritative';
            draft.peerProbe = 'host-root-advanced';
        });

        for (const syncMessageBase64 of createPeerSyncMessages({ remote, local: live })) {
            sync.receiveSync({ peerId: 'host-peer', docId: 'root', syncMessageBase64 });
        }
        await sync.flushPersistence();

        expect(handoffPrepared).toBe(true);
        expect(onPersistError).toHaveBeenCalledExactlyOnceWith(expect.any(Error));
        expect(commitHandoff).not.toHaveBeenCalled();
    });

    it('keeps owner authority on the persisted root until a no-op retry durably saves the exact published root', async () => {
        const previousOwnerId = 'project:persisted-owner';
        const nextOwnerId = 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa';
        const { live: initialLive, remoteSeed } = forkPeerDocs();
        let live: Doc<unknown> = initialLive;
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
        });
        const peer = makePeerManager() as unknown as PeerConnectionManager;
        const transfer = new AssetTransfer(
            peer,
            { onAssetAvailable: vi.fn(), onProgress: vi.fn(), onTransferFailed: vi.fn() },
            previousOwnerId
        );
        const staged = await transfer.stageDurableAsset(
            new Blob(['persisted-owner-original']),
            'persisted-owner.wav',
            'asset-stage-persisted-owner'
        );
        transfer.protectDurableStagedAssetAcrossTransfer(staged.leaseId);
        const commitHandoff = vi.fn();
        const persistFailure = new Error('exact root save interrupted');
        let persistenceAttempts = 0;
        let restartedProjectOwnerId = previousOwnerId;
        vi.mocked(persistCrdtProject).mockImplementation(async () => {
            persistenceAttempts += 1;
            if (persistenceAttempts <= 2) {
                throw persistFailure;
            }
            restartedProjectOwnerId = (live as Doc<SeededDoc>).projectMeta?.projectId ?? previousOwnerId;
        });
        const onPersistError = vi.fn();
        const sync = new AutomergeSync(makePeerManager(), {
            captureSyncAcceptance: () => ({ accepted: true, senderIsHost: true }),
            prepareSyncPersistence: async ({ projectId }) => {
                const transition = await transfer.prepareDurableOwnerRebind(projectId!);
                if (transition.status === 'failed') {
                    throw new Error(transition.reason);
                }
                return {
                    commit: async () => {
                        const result = await transition.commit();
                        commitHandoff(result);
                        return result;
                    },
                    abort: transition.abort,
                };
            },
            onPersistError,
        });
        const remote = change(remoteSeed, (draft) => {
            draft.projectMeta = { projectId: nextOwnerId };
            draft.peerProbe = 'published-before-save';
        });

        for (const syncMessageBase64 of createPeerSyncMessages({ remote, local: live })) {
            sync.receiveSync({ peerId: 'host-peer', docId: 'root', syncMessageBase64 });
        }
        await sync.flushPersistence();

        const publishedHeads = [...getHeads(live)].map(String).toSorted();
        expect(persistCrdtProject).toHaveBeenCalledExactlyOnceWith(publishedHeads);
        expect(commitHandoff).not.toHaveBeenCalled();

        const sendNoOpHostFrame = async (peerId: PeerId, actorId: string) => {
            const unchangedRemote = clone(live, actorId);
            for (const syncMessageBase64 of createPeerSyncMessages({ remote: unchangedRemote, local: live })) {
                sync.receiveSync({ peerId, docId: 'root', syncMessageBase64 });
            }
            await sync.flushPersistence();
        };

        await sendNoOpHostFrame('host-peer-retry-1', 'cccccccccccccccc');

        expect(persistCrdtProject).toHaveBeenCalledTimes(2);
        expect(persistCrdtProject).toHaveBeenLastCalledWith(publishedHeads);
        expect(commitHandoff).not.toHaveBeenCalled();
        expect(restartedProjectOwnerId).toBe(previousOwnerId);
        expect(onPersistError).toHaveBeenCalledTimes(2);
        const inProcessPublishedOwner = new AssetTransfer(
            peer,
            { onAssetAvailable: vi.fn(), onProgress: vi.fn(), onTransferFailed: vi.fn() },
            nextOwnerId
        );
        await expect(inProcessPublishedOwner.reopenDurableStagedAsset(staged.leaseId, staged.hash)).resolves.toEqual({
            status: 'failed',
            reason: 'lease-owner-mismatch',
        });
        inProcessPublishedOwner.dispose();
        const restartedPersistedOwner = new AssetTransfer(
            peer,
            { onAssetAvailable: vi.fn(), onProgress: vi.fn(), onTransferFailed: vi.fn() },
            restartedProjectOwnerId
        );
        await expect(
            restartedPersistedOwner.reopenDurableStagedAsset(staged.leaseId, staged.hash)
        ).resolves.toMatchObject({ status: 'opened' });
        restartedPersistedOwner.dispose();

        await sendNoOpHostFrame('host-peer-retry-2', 'dddddddddddddddd');

        expect(persistCrdtProject).toHaveBeenCalledTimes(3);
        expect(persistCrdtProject).toHaveBeenLastCalledWith(publishedHeads);
        expect(commitHandoff).toHaveBeenCalledOnce();
        expect(restartedProjectOwnerId).toBe(nextOwnerId);
        const restartedAdoptedOwner = new AssetTransfer(
            peer,
            { onAssetAvailable: vi.fn(), onProgress: vi.fn(), onTransferFailed: vi.fn() },
            restartedProjectOwnerId
        );
        await expect(
            restartedAdoptedOwner.reopenDurableStagedAsset(staged.leaseId, staged.hash)
        ).resolves.toMatchObject({ status: 'opened' });
        await restartedAdoptedOwner.releaseDurableStagedAsset(staged.leaseId, staged.hash);
        restartedAdoptedOwner.dispose();
        transfer.dispose();
    });

    it('prepares an identity-bearing root delivery even before the peer converges', async () => {
        const { live: initialLive, remoteSeed } = forkPeerDocs();
        let live: Doc<unknown> = initialLive;
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
        });
        const prepareSyncPersistence = vi.fn().mockResolvedValue(undefined);
        const sync = new AutomergeSync(makePeerManager(), { prepareSyncPersistence });
        const identityRevision = change(remoteSeed, (draft) => {
            draft.projectMeta = { projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa' };
        });
        const laterRevision = change(identityRevision, (draft) => {
            draft.peerProbe = 'later-root-revision';
        });
        const messages = createPeerSyncMessages({ remote: laterRevision, local: live });
        const identityBearing = decodeSyncMessage(base64ToBytes(messages.at(-1)!));
        const changesThroughIdentity = getChanges(remoteSeed, identityRevision);
        const partialMessage = encodeSyncMessage({
            ...identityBearing,
            changes: changesThroughIdentity,
        });

        for (const message of messages.slice(0, -1)) {
            sync.receiveSync({ peerId: 'host-peer', docId: 'root', syncMessageBase64: message });
        }
        sync.receiveSync({ peerId: 'host-peer', docId: 'root', syncMessageBase64: bytesToBase64(partialMessage) });
        await sync.flushPersistence();

        expect((live as Doc<SeededDoc>).projectMeta?.projectId).toBe('aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa');
        expect(prepareSyncPersistence).toHaveBeenCalledWith(
            expect.objectContaining({
                docId: 'root',
                projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
                rootHeads: expect.any(Array),
            })
        );
    });

    it('holds a newer root delivery behind the exact prepare-persist-commit barrier', async () => {
        const { live: initialLive, remoteSeed } = forkPeerDocs();
        let live: Doc<unknown> = initialLive;
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
        });
        let releasePrepare: (() => void) | undefined;
        const prepareBlocked = new Promise<void>((resolve) => {
            releasePrepare = resolve;
        });
        const persistInputs: unknown[][] = [];
        let senderIsHost = true;
        const preparedAuthorities: Array<boolean | undefined> = [];
        vi.mocked(persistCrdtProject).mockImplementation((...input: unknown[]) => {
            persistInputs.push(input);
            return Promise.resolve();
        });
        const sync = new AutomergeSync(makePeerManager(), {
            captureSyncAcceptance: () => ({ accepted: true, senderIsHost }),
            prepareSyncPersistence: async ({ projectId, senderIsHost: preparedAsHost }) => {
                preparedAuthorities.push(preparedAsHost);
                if (!projectId) {
                    return undefined;
                }
                await prepareBlocked;
                return { commit: async () => undefined, abort: async () => undefined };
            },
        });
        const firstRemote = change(remoteSeed, (draft) => {
            draft.projectMeta = { projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa' };
            draft.peerProbe = 'first';
        });
        for (const message of createPeerSyncMessages({ remote: firstRemote, local: live })) {
            sync.receiveSync({ peerId: 'host-peer', docId: 'root', syncMessageBase64: message });
        }
        for (let attempt = 0; attempt < 8; attempt += 1) {
            await Promise.resolve();
        }
        const firstHeads = [...getHeads(firstRemote)].map(String).toSorted();

        const secondRemote = change(clone(firstRemote, 'cccccccccccccccc'), (draft) => {
            draft.peerProbe = 'second';
        });
        for (const message of createPeerSyncMessages({ remote: secondRemote, local: live })) {
            sync.receiveSync({ peerId: 'host-peer', docId: 'root', syncMessageBase64: message });
        }
        senderIsHost = false;

        expect((live as Doc<SeededDoc>).peerProbe).not.toBe('first');
        releasePrepare?.();
        await sync.flushPersistence();
        await Promise.resolve();
        await sync.flushPersistence();

        expect(persistInputs[0]).toEqual([firstHeads]);
        expect((live as Doc<SeededDoc>).peerProbe).toBe('second');
        expect(preparedAuthorities.length).toBeGreaterThanOrEqual(2);
        expect(preparedAuthorities.every(Boolean)).toBe(true);
    });

    it('drops a root delivery deferred behind preparation when the session stops', async () => {
        const { live: initialLive, remoteSeed } = forkPeerDocs();
        let live: Doc<unknown> = initialLive;
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
        });
        let releasePrepare: (() => void) | undefined;
        const prepareBlocked = new Promise<void>((resolve) => {
            releasePrepare = resolve;
        });
        const peerManager = makePeerManager();
        peerManager.getConnectedPeerIds.mockReturnValue(['host-peer']);
        const sync = new AutomergeSync(peerManager, {
            prepareSyncPersistence: async () => {
                await prepareBlocked;
                return undefined;
            },
        });
        const remote = change(remoteSeed, (draft) => {
            draft.projectMeta = { projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa' };
            draft.peerProbe = 'must-not-publish';
        });

        for (const message of createPeerSyncMessages({ remote, local: live })) {
            sync.receiveSync({ peerId: 'host-peer', docId: 'root', syncMessageBase64: message });
        }
        await vi.waitFor(() => {
            expect(peerManager.sendCrdtSync).toHaveBeenCalled();
        });
        peerManager.sendCrdtSync.mockClear();
        sync.stop();
        releasePrepare?.();
        await sync.flushPersistence();

        expect((live as Doc<SeededDoc>).peerProbe).not.toBe('must-not-publish');
        expect(peerManager.sendCrdtSync).not.toHaveBeenCalled();
    });

    it('does not revive an accepted sync generation queued before session stop', async () => {
        const { live: initialLive, remoteSeed } = forkPeerDocs();
        let live: Doc<unknown> = initialLive;
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
        });
        const peerManager = makePeerManager();
        peerManager.getConnectedPeerIds.mockReturnValue(['editor']);
        const sync = new AutomergeSync(peerManager);
        const remote = change(remoteSeed, (draft) => {
            draft.peerProbe = 'remote edit';
        });
        const editBearingMessage = createPeerSyncMessages({ remote, local: live }).find(
            (message) => decodeSyncMessage(base64ToBytes(message)).changes.length > 0
        );
        expect(editBearingMessage).toBeDefined();

        sync.receiveSync({ peerId: 'editor', docId: 'root', syncMessageBase64: editBearingMessage! });
        sync.stop();
        await sync.flushPersistence();

        expect(peerManager.sendCrdtSync).not.toHaveBeenCalled();
    });

    it('does not reply when the source disconnects while a root persistence barrier is pending', async () => {
        const { live: initialLive, remoteSeed } = forkPeerDocs();
        let live: Doc<unknown> = initialLive;
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
        });
        const prepared = Promise.withResolvers<void>();
        const releasePreparation = Promise.withResolvers<void>();
        let connectedPeerIds: PeerId[] = ['editor'];
        const peerManager = makePeerManager();
        peerManager.getConnectedPeerIds.mockImplementation(() => connectedPeerIds);
        const sync = new AutomergeSync(peerManager, {
            prepareSyncPersistence: async () => {
                prepared.resolve();
                await releasePreparation.promise;
                return undefined;
            },
        });
        const remote = change(remoteSeed, (draft) => {
            draft.peerProbe = 'remote edit';
        });
        const editBearingMessage = createPeerSyncMessages({ remote, local: live }).find(
            (message) => decodeSyncMessage(base64ToBytes(message)).changes.length > 0
        );
        expect(editBearingMessage).toBeDefined();

        sync.receiveSync({ peerId: 'editor', docId: 'root', syncMessageBase64: editBearingMessage! });
        await prepared.promise;
        connectedPeerIds = [];
        sync.removePeer('editor');
        releasePreparation.resolve();
        await sync.flushPersistence();

        expect((live as Doc<SeededDoc>).peerProbe).toBe('remote edit');
        expect(peerManager.sendCrdtSync).not.toHaveBeenCalled();
    });

    it('does not revive an accepted sync generation queued before its source disconnects', async () => {
        const { live: initialLive, remoteSeed } = forkPeerDocs();
        let live: Doc<unknown> = initialLive;
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
        });
        let connectedPeerIds: PeerId[] = ['editor'];
        const peerManager = makePeerManager();
        peerManager.getConnectedPeerIds.mockImplementation(() => connectedPeerIds);
        const sync = new AutomergeSync(peerManager);
        const remote = change(remoteSeed, (draft) => {
            draft.peerProbe = 'remote edit';
        });
        const editBearingMessage = createPeerSyncMessages({ remote, local: live }).find(
            (message) => decodeSyncMessage(base64ToBytes(message)).changes.length > 0
        );
        expect(editBearingMessage).toBeDefined();

        sync.receiveSync({ peerId: 'editor', docId: 'root', syncMessageBase64: editBearingMessage! });
        connectedPeerIds = [];
        sync.removePeer('editor');
        await sync.flushPersistence();

        expect(peerManager.sendCrdtSync).not.toHaveBeenCalled();
    });

    it('retries against a local root mutation instead of overwriting it after deferred preparation', async () => {
        const { live: initialLive, remoteSeed } = forkPeerDocs();
        let live: Doc<unknown> = initialLive;
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
        });
        let prepareCount = 0;
        let releaseFirstPrepare: (() => void) | undefined;
        const firstPrepare = new Promise<void>((resolve) => {
            releaseFirstPrepare = resolve;
        });
        const sync = new AutomergeSync(makePeerManager(), {
            prepareSyncPersistence: async () => {
                prepareCount += 1;
                if (prepareCount === 1) {
                    await firstPrepare;
                }
                return undefined;
            },
        });
        const remote = change(remoteSeed, (draft) => {
            draft.projectMeta = { projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa' };
            draft.peerProbe = 'remote-change';
        });

        for (const message of createPeerSyncMessages({ remote, local: live })) {
            sync.receiveSync({ peerId: 'host-peer', docId: 'root', syncMessageBase64: message });
        }
        await Promise.resolve();
        live = change(live as Doc<SeededDoc>, (draft) => {
            (draft as SeededDoc & { localProbe?: string }).localProbe = 'local-change';
        });
        releaseFirstPrepare?.();
        await sync.flushPersistence();
        await Promise.resolve();
        await sync.flushPersistence();

        expect(live).toMatchObject({ peerProbe: 'remote-change', localProbe: 'local-change' });
        expect(prepareCount).toBeGreaterThanOrEqual(2);
    });

    it('abandons a changed-root owner handoff before retrying against a newer local root', async () => {
        const { live: initialLive, remoteSeed } = forkPeerDocs();
        let live: Doc<unknown> = initialLive;
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
        });
        const peer = makePeerManager() as unknown as PeerConnectionManager;
        const transfer = new AssetTransfer(
            peer,
            { onAssetAvailable: vi.fn(), onProgress: vi.fn(), onTransferFailed: vi.fn() },
            'project:abandoned-changed-source'
        );
        const staged = await transfer.stageDurableAsset(
            new Blob(['abandoned-changed']),
            'abandoned-changed.wav',
            'asset-stage-abandoned-changed'
        );
        transfer.protectDurableStagedAssetAcrossTransfer(staged.leaseId);
        const firstPrepared = Promise.withResolvers<void>();
        const releaseFirstPreparation = Promise.withResolvers<void>();
        const retryStarted = Promise.withResolvers<void>();
        const releaseRetry = Promise.withResolvers<void>();
        let prepareCount = 0;
        const sync = new AutomergeSync(makePeerManager(), {
            captureSyncAcceptance: () => ({ accepted: true, senderIsHost: true }),
            prepareSyncPersistence: async ({ projectId }) => {
                prepareCount += 1;
                if (prepareCount > 1) {
                    retryStarted.resolve();
                    await releaseRetry.promise;
                    return undefined;
                }
                const transition = await transfer.prepareDurableOwnerRebind(projectId!);
                if (transition.status === 'failed') {
                    throw new Error(transition.reason);
                }
                firstPrepared.resolve();
                await releaseFirstPreparation.promise;
                return { commit: transition.commit, abort: transition.abort };
            },
        });
        const remote = change(remoteSeed, (draft) => {
            draft.projectMeta = { projectId: 'bbbbbbbb-bbbb-8bbb-8bbb-bbbbbbbbbbbb' };
            draft.peerProbe = 'remote-change';
        });

        for (const syncMessageBase64 of createPeerSyncMessages({ remote, local: live })) {
            sync.receiveSync({ peerId: 'host-peer', docId: 'root', syncMessageBase64 });
        }
        await firstPrepared.promise;
        live = change(live as Doc<SeededDoc>, (draft) => {
            draft.peerProbe = 'local-change';
        });
        releaseFirstPreparation.resolve();
        await retryStarted.promise;
        sync.stop();
        releaseRetry.resolve();
        await sync.flushPersistence();

        const replacement = await transfer.prepareDurableOwnerRebind('project:replacement-after-changed');
        expect(replacement).toMatchObject({ status: 'prepared' });
        await transfer.commitDurableOwnerRebind('project:replacement-after-changed');
        const replacementOwner = new AssetTransfer(
            peer,
            { onAssetAvailable: vi.fn(), onProgress: vi.fn(), onTransferFailed: vi.fn() },
            'project:replacement-after-changed'
        );
        await expect(replacementOwner.reopenDurableStagedAsset(staged.leaseId, staged.hash)).resolves.toMatchObject({
            status: 'opened',
        });
        replacementOwner.dispose();
        transfer.dispose();
    });

    it('retries a thrown prepublication abort without requiring the retired root', async () => {
        const { live: initialLive, remoteSeed } = forkPeerDocs();
        let live: Doc<unknown> | undefined = initialLive;
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
        });
        const preparationEntered = Promise.withResolvers<void>();
        const releasePreparation = Promise.withResolvers<void>();
        const abortFailure = new Error('owner rollback interrupted');
        const abort = vi
            .fn()
            .mockRejectedValueOnce(abortFailure)
            .mockResolvedValueOnce({ status: 'aborted', phase: 'abort' });
        const commit = vi.fn().mockResolvedValue({ status: 'committed', phase: 'commit' });
        const sync = new AutomergeSync(makePeerManager(), {
            captureSyncAcceptance: () => ({ accepted: true, senderIsHost: true }),
            prepareSyncPersistence: async () => {
                preparationEntered.resolve();
                await releasePreparation.promise;
                return { commit, abort };
            },
        });
        const remote = change(remoteSeed, (draft) => {
            draft.projectMeta = { projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa' };
            draft.peerProbe = 'retired-before-publication';
        });

        for (const syncMessageBase64 of createPeerSyncMessages({ remote, local: live })) {
            sync.receiveSync({ peerId: 'host-peer', docId: 'root', syncMessageBase64 });
        }
        await preparationEntered.promise;
        sync.stop();
        live = undefined;
        releasePreparation.resolve();
        await sync.flushPersistence();

        await expect(sync.settleDurableTeardown()).resolves.toBeUndefined();
        expect(abort).toHaveBeenCalledTimes(2);
        expect(commit).not.toHaveBeenCalled();
    });

    it('retries a returned prepublication abort failure in the original abort direction', async () => {
        const { live: initialLive, remoteSeed } = forkPeerDocs();
        let live: Doc<unknown> | undefined = initialLive;
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
        });
        const preparationEntered = Promise.withResolvers<void>();
        const releasePreparation = Promise.withResolvers<void>();
        const abortFailure = new Error('owner rollback remains pending');
        const abort = vi
            .fn()
            .mockResolvedValueOnce({ status: 'retry-required', phase: 'abort', error: abortFailure })
            .mockResolvedValueOnce({ status: 'aborted', phase: 'abort' });
        const commit = vi.fn().mockResolvedValue({ status: 'committed', phase: 'commit' });
        const sync = new AutomergeSync(makePeerManager(), {
            captureSyncAcceptance: () => ({ accepted: true, senderIsHost: true }),
            prepareSyncPersistence: async () => {
                preparationEntered.resolve();
                await releasePreparation.promise;
                return { status: 'prepared' as const, phase: 'pending' as const, commit, abort };
            },
        });
        const remote = change(remoteSeed, (draft) => {
            draft.projectMeta = { projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa' };
            draft.peerProbe = 'retired-before-returned-abort';
        });

        for (const syncMessageBase64 of createPeerSyncMessages({ remote, local: live })) {
            sync.receiveSync({ peerId: 'host-peer', docId: 'root', syncMessageBase64 });
        }
        await preparationEntered.promise;
        sync.stop();
        live = undefined;
        releasePreparation.resolve();
        await sync.flushPersistence();

        await expect(sync.settleDurableTeardown()).resolves.toBeUndefined();
        expect(abort).toHaveBeenCalledTimes(2);
        expect(commit).not.toHaveBeenCalled();
        expect(persistCrdtProject).not.toHaveBeenCalled();
    });

    it('retries every returned abort failure and removes only the completed handoff', async () => {
        const { live: initialLive, remoteSeed } = forkPeerDocs();
        let live: Doc<unknown> = initialLive;
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
        });
        const firstError = new Error('first rollback interrupted');
        const secondError = new Error('second rollback interrupted');
        const firstAbort = vi
            .fn()
            .mockResolvedValueOnce({ status: 'retry-required', phase: 'abort', error: firstError })
            .mockResolvedValueOnce({ status: 'aborted', phase: 'abort' });
        const secondAbort = vi
            .fn()
            .mockResolvedValueOnce({ status: 'retry-required', phase: 'abort', error: secondError })
            .mockResolvedValueOnce({ status: 'retry-required', phase: 'abort', error: secondError })
            .mockResolvedValueOnce({ status: 'aborted', phase: 'abort' });
        const commit = vi.fn().mockResolvedValue({ status: 'committed', phase: 'commit' });
        const transitions = [
            {
                status: 'retry-required' as const,
                phase: 'abort' as const,
                error: firstError,
                commit,
                abort: firstAbort,
            },
            {
                status: 'retry-required' as const,
                phase: 'abort' as const,
                error: secondError,
                commit,
                abort: secondAbort,
            },
        ];
        const sync = new AutomergeSync(makePeerManager(), {
            captureSyncAcceptance: () => ({ accepted: true, senderIsHost: true }),
            prepareSyncPersistence: vi.fn().mockImplementation(async () => transitions.shift()),
        });
        const firstRemote = change(remoteSeed, (draft) => {
            draft.projectMeta = { projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa' };
            draft.peerProbe = 'first-preparation';
        });
        const secondRemote = change(clone(remoteSeed, 'cccccccccccccccc'), (draft) => {
            draft.projectMeta = { projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa' };
            draft.peerProbe = 'second-preparation';
        });

        for (const syncMessageBase64 of createPeerSyncMessages({ remote: firstRemote, local: live })) {
            sync.receiveSync({ peerId: 'first-host', docId: 'root', syncMessageBase64 });
        }
        await sync.flushPersistence();
        for (const syncMessageBase64 of createPeerSyncMessages({ remote: secondRemote, local: live })) {
            sync.receiveSync({ peerId: 'second-host', docId: 'root', syncMessageBase64 });
        }
        await sync.flushPersistence();

        await expect(sync.settleDurableTeardown()).rejects.toBe(secondError);
        expect(firstAbort).toHaveBeenCalledTimes(2);
        expect(secondAbort).toHaveBeenCalledTimes(2);
        await expect(sync.settleDurableTeardown()).resolves.toBeUndefined();
        expect(firstAbort).toHaveBeenCalledTimes(2);
        expect(secondAbort).toHaveBeenCalledTimes(3);
        expect(commit).not.toHaveBeenCalled();
        expect(persistCrdtProject).not.toHaveBeenCalled();
    });

    it('keeps one commit obligation through duplicate catches until a later fresh exact save completes it', async () => {
        const { live: initialLive, remoteSeed } = forkPeerDocs();
        let live: Doc<unknown> = initialLive;
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
        });
        const handoffError = new Error('owner handoff remains pending');
        const commit = vi
            .fn()
            .mockResolvedValueOnce({ status: 'retry-required', phase: 'commit', error: handoffError })
            .mockResolvedValueOnce({ status: 'retry-required', phase: 'commit', error: handoffError })
            .mockResolvedValueOnce({ status: 'committed', phase: 'commit' });
        const abort = vi.fn().mockResolvedValue({ status: 'aborted', phase: 'abort' });
        const sync = new AutomergeSync(makePeerManager(), {
            captureSyncAcceptance: () => ({ accepted: true, senderIsHost: true }),
            prepareSyncPersistence: async () => ({ commit, abort }),
        });
        const remote = change(remoteSeed, (draft) => {
            draft.projectMeta = { projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa' };
            draft.peerProbe = 'published-before-handoff';
        });

        for (const syncMessageBase64 of createPeerSyncMessages({ remote, local: live })) {
            sync.receiveSync({ peerId: 'host-peer', docId: 'root', syncMessageBase64 });
        }
        await expect(sync.flushPersistence()).resolves.toMatchObject({ status: 'retry-required' });
        expect(commit).toHaveBeenCalledOnce();
        expect(persistCrdtProject).toHaveBeenCalledOnce();

        await expect(sync.settleDurableTeardown()).rejects.toBe(handoffError);
        expect(commit).toHaveBeenCalledTimes(2);
        expect(persistCrdtProject).toHaveBeenCalledTimes(2);

        await expect(sync.settleDurableTeardown()).resolves.toBeUndefined();
        expect(commit).toHaveBeenCalledTimes(3);
        expect(persistCrdtProject).toHaveBeenCalledTimes(3);
        expect(abort).not.toHaveBeenCalled();
    });

    it('retries a before-admission superseded barrier against the current root during teardown', async () => {
        const { live: initialLive, remoteSeed } = forkPeerDocs();
        let live: Doc<unknown> = initialLive;
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
        });
        const retryEntered = Promise.withResolvers<void>();
        const releaseRetry = Promise.withResolvers<void>();
        let retriedHeads: readonly string[] | undefined;
        let persistenceAttempts = 0;
        vi.mocked(persistCrdtProject).mockImplementation(async (expectedRootHeads) => {
            persistenceAttempts += 1;
            retriedHeads = expectedRootHeads;
            retryEntered.resolve();
            await releaseRetry.promise;
        });
        vi.mocked(runCrdtPersistenceBarrier).mockImplementationOnce(async () => ({
            status: 'superseded',
            durable: { write: 'none' },
        }));
        const sync = new AutomergeSync(makePeerManager(), {
            captureSyncAcceptance: () => ({ accepted: true, senderIsHost: true }),
            prepareSyncPersistence: () => undefined,
        });
        const remote = change(remoteSeed, (draft) => {
            draft.projectMeta = { projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa' };
            draft.peerProbe = 'superseded-after-commit';
        });

        const editBearingMessage = createPeerSyncMessages({ remote, local: live }).find(
            (message) => decodeSyncMessage(base64ToBytes(message)).changes.length > 0
        );
        expect(editBearingMessage).toBeDefined();
        sync.receiveSync({ peerId: 'host-peer', docId: 'root', syncMessageBase64: editBearingMessage! });

        await expect(sync.flushPersistence()).resolves.toMatchObject({ status: 'retry-required' });
        expect(persistenceAttempts).toBe(0);

        const settlement = sync.settleDurableTeardown();
        try {
            await retryEntered.promise;
            expect(persistenceAttempts).toBe(1);
            expect(retriedHeads).toEqual([...getHeads(live)].map(String).toSorted());
        } finally {
            releaseRetry.resolve();
            await Promise.allSettled([settlement]);
        }

        await expect(settlement).resolves.toBeUndefined();
    });

    it('retries committed persistence superseded during the callback against the current root', async () => {
        const { live: initialLive, remoteSeed } = forkPeerDocs();
        let live: Doc<unknown> = initialLive;
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
        });
        const retryEntered = Promise.withResolvers<void>();
        const releaseRetry = Promise.withResolvers<void>();
        const onPersistError = vi.fn();
        let retriedHeads: readonly string[] | undefined;
        let persistenceAttempts = 0;
        vi.mocked(persistCrdtProject).mockImplementation(async (expectedRootHeads) => {
            persistenceAttempts += 1;
            if (persistenceAttempts === 2) {
                retriedHeads = expectedRootHeads;
                retryEntered.resolve();
                await releaseRetry.promise;
            }
        });
        const durable = {
            write: 'committed' as const,
            authority: { epoch: 'during-persist-supersession', revision: 2, rootLineage: 'main' },
        };
        let callbackFailure: Error | undefined;
        vi.mocked(runCrdtPersistenceBarrier).mockImplementationOnce(async (operation) => {
            try {
                await operation({
                    persistCurrentProject: async (expectedRootHeads) => {
                        await persistCrdtProject(expectedRootHeads);
                        return { status: 'superseded', durable };
                    },
                });
            } catch (error) {
                callbackFailure = error instanceof Error ? error : new Error(String(error));
                return { status: 'failed', durable, error: callbackFailure };
            }
            throw new Error('Expected root persistence to reject the superseded callback result');
        });
        const sync = new AutomergeSync(makePeerManager(), {
            captureSyncAcceptance: () => ({ accepted: true, senderIsHost: true }),
            prepareSyncPersistence: () => undefined,
            onPersistError,
        });
        const remote = change(remoteSeed, (draft) => {
            draft.projectMeta = { projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa' };
            draft.peerProbe = 'superseded-during-persist';
        });

        const editBearingMessage = createPeerSyncMessages({ remote, local: live }).find(
            (message) => decodeSyncMessage(base64ToBytes(message)).changes.length > 0
        );
        expect(editBearingMessage).toBeDefined();
        sync.receiveSync({ peerId: 'host-peer', docId: 'root', syncMessageBase64: editBearingMessage! });

        await expect(sync.flushPersistence()).resolves.toMatchObject({ status: 'retry-required' });
        expect(persistenceAttempts).toBe(1);
        expect(callbackFailure).toBeInstanceOf(Error);
        expect(onPersistError).toHaveBeenCalledExactlyOnceWith(callbackFailure);

        const settlement = sync.settleDurableTeardown();
        try {
            await retryEntered.promise;
            expect(persistenceAttempts).toBe(2);
            expect(retriedHeads).toEqual([...getHeads(live)].map(String).toSorted());
        } finally {
            releaseRetry.resolve();
            await Promise.allSettled([settlement]);
        }

        await expect(settlement).resolves.toBeUndefined();
    });

    it('preserves the host project identity while applying other guest root changes', async () => {
        const canonical = change(seedAmDoc(), (draft) => {
            draft.projectMeta = { projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa', name: 'Host project' };
        });
        let live: Doc<unknown> = clone(canonical, 'aaaaaaaaaaaaaaaa');
        const remoteSeed = clone(canonical, 'bbbbbbbbbbbbbbbb');
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
        });
        const sync = new AutomergeSync(makePeerManager(), {
            getProtectedProjectId: () => 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
        });
        // A guest that replaces the metadata without any ID must not drop the host's.
        const guest = change(remoteSeed, (draft) => {
            draft.projectMeta = { name: 'Guest edit accepted' };
        });

        for (const message of createPeerSyncMessages({ remote: guest, local: live })) {
            sync.receiveSync({ peerId: 'guest-peer', docId: 'root', syncMessageBase64: message });
        }
        await sync.flushPersistence();

        expect((live as Doc<SeededDoc>).projectMeta).toEqual({
            projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
            name: 'Guest edit accepted',
        });
    });

    it.each([
        { outcome: 'wins', guestActor: 'ffffffffffffffff' },
        { outcome: 'loses', guestActor: '1111111111111111' },
    ])('refuses a guest root whose different project ID $outcome the merge', async ({ guestActor }) => {
        const hostId = 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa';
        const canonical = change(seedAmDoc(), (draft) => {
            draft.projectMeta = { projectId: hostId, name: 'Host project' };
        });
        const hostDocument = change(clone(canonical, 'cccccccccccccccc'), (draft) => {
            draft.projectMeta = { projectId: hostId, name: 'Host rename' };
        });
        let live: Doc<unknown> = hostDocument;
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
        });
        const onUnrelatedProject = vi.fn();
        const sync = new AutomergeSync(makePeerManager(), {
            getProtectedProjectId: () => hostId,
            onUnrelatedProject,
        });
        const guest = change(clone(canonical, guestActor), (draft) => {
            draft.projectMeta = { projectId: 'bbbbbbbb-bbbb-8bbb-8bbb-bbbbbbbbbbbb', name: 'Another song' };
        });
        const hostHeads = getHeads(hostDocument);

        for (const message of createPeerSyncMessages({ remote: guest, local: live })) {
            sync.receiveSync({ peerId: 'guest-peer', docId: 'root', syncMessageBase64: message });
        }
        await sync.flushPersistence();

        expect(onUnrelatedProject).toHaveBeenCalledExactlyOnceWith({ peerId: 'guest-peer' });
        // The handshake carries no change and may republish an equal copy, so heads prove nothing entered.
        expect(getHeads(live)).toEqual(hostHeads);
        expect((live as Doc<SeededDoc>).projectMeta).toEqual({ projectId: hostId, name: 'Host rename' });
    });

    it('applies nothing a refused peer had waiting, after the session has forgotten that peer', async () => {
        const hostId = 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa';
        const canonical = change(seedAmDoc(), (draft) => {
            draft.projectMeta = { projectId: hostId, name: 'Host project' };
        });
        const branch = change(automergeInit<{ note?: string }>(), (draft) => {
            draft.note = 'before';
        });
        let live: Doc<unknown> = clone(canonical, 'aaaaaaaaaaaaaaaa');
        const branchLive: Doc<unknown> = clone(branch);
        vi.mocked(getCrdtDoc).mockImplementation((docId) => (docId === 'root' ? live : branchLive));
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ id, doc }) => {
            if (id === 'root') {
                live = doc;
            }
        });
        const prepared = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const onUnrelatedProject = vi.fn(({ peerId }: { peerId: PeerId }) => sync.forgetPeer(peerId));
        const sync: AutomergeSync = new AutomergeSync(makePeerManager(), {
            getProtectedProjectId: () => hostId,
            onUnrelatedProject,
            prepareSyncPersistence: async () => {
                prepared.resolve();
                await release.promise;
                return undefined;
            },
        });
        const editBearingMessage = (remote: Doc<unknown>, local: Doc<unknown>): string =>
            createPeerSyncMessages({ remote, local }).find(
                (message) => decodeSyncMessage(base64ToBytes(message)).changes.length > 0
            )!;
        const editor = change(clone(canonical, 'bbbbbbbbbbbbbbbb'), (draft) => {
            draft.peerProbe = 'editor edit';
        });
        const otherProject = change(clone(canonical, 'cccccccccccccccc'), (draft) => {
            draft.projectMeta = { projectId: 'bbbbbbbb-bbbb-8bbb-8bbb-bbbbbbbbbbbb', name: 'Another song' };
        });
        const waitingRoot = change(clone(canonical, 'dddddddddddddddd'), (draft) => {
            draft.projectMeta = { projectId: hostId, name: 'Refused peer rename' };
        });
        const waitingBranch = change(clone(branch), (draft) => {
            draft.note = 'after';
        });
        const deliveries = [
            { docId: 'root', message: editBearingMessage(otherProject, live) },
            { docId: 'root', message: editBearingMessage(waitingRoot, live) },
            { docId: 'branch_idea', message: editBearingMessage(waitingBranch, branchLive) },
        ];

        sync.receiveSync({
            peerId: 'editor',
            docId: 'root',
            syncMessageBase64: editBearingMessage(editor, live),
        });
        await prepared.promise;
        for (const { docId, message } of deliveries) {
            sync.receiveSync({ peerId: 'stranger', docId, syncMessageBase64: message });
        }
        release.resolve();
        await sync.flushPersistence();

        expect(onUnrelatedProject).toHaveBeenCalledExactlyOnceWith({ peerId: 'stranger' });
        expect(replaceCrdtDocInLineage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'root' }));
        expect((live as Doc<SeededDoc>).projectMeta).toEqual({ projectId: hostId, name: 'Host project' });
        expect((live as Doc<SeededDoc>).peerProbe).toBe('editor edit');
    });

    it('accepts a guest edit while the host already holds a conflicting project ID', async () => {
        const hostId = 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa';
        const canonical = change(seedAmDoc(), (draft) => {
            draft.projectMeta = { projectId: hostId, name: 'Host project' };
        });
        const hostRename = change(clone(canonical, 'cccccccccccccccc'), (draft) => {
            draft.projectMeta = { projectId: hostId, name: 'Host rename' };
        });
        const olderGuest = change(clone(canonical, '1111111111111111'), (draft) => {
            draft.projectMeta = { projectId: 'bbbbbbbb-bbbb-8bbb-8bbb-bbbbbbbbbbbb', name: 'Another song' };
        });
        let live: Doc<unknown> = merge(hostRename, olderGuest);
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
        });
        const onUnrelatedProject = vi.fn();
        const sync = new AutomergeSync(makePeerManager(), {
            getProtectedProjectId: () => hostId,
            onUnrelatedProject,
        });
        const guest = change(clone(live, 'dddddddddddddddd'), (draft: { projectMeta?: Record<string, unknown> }) => {
            draft.projectMeta!.name = 'Guest edit accepted';
        });

        for (const message of createPeerSyncMessages({ remote: guest, local: live })) {
            sync.receiveSync({ peerId: 'guest-peer', docId: 'root', syncMessageBase64: message });
        }
        await sync.flushPersistence();

        expect(onUnrelatedProject).not.toHaveBeenCalled();
        expect((live as Doc<SeededDoc>).projectMeta).toMatchObject({ projectId: hostId, name: 'Guest edit accepted' });
    });

    it('removes a hostile migration-pending marker while preserving the canonical host identity', async () => {
        const canonical = change(seedAmDoc(), (draft) => {
            draft.projectMeta = { projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa', name: 'Host project' };
        });
        let live: Doc<unknown> = clone(canonical, 'aaaaaaaaaaaaaaaa');
        const remoteSeed = clone(canonical, 'bbbbbbbbbbbbbbbb');
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
        });
        const sync = new AutomergeSync(makePeerManager(), {
            captureSyncAcceptance: () => ({
                accepted: true,
                senderIsHost: false,
                protectedProjectIdentity: { projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa' },
            }),
        });
        const guest = change(remoteSeed, (draft) => {
            Object.assign(draft.projectMeta!, { identityMigrationPending: true, name: 'Guest edit accepted' });
        });

        for (const message of createPeerSyncMessages({ remote: guest, local: live })) {
            sync.receiveSync({ peerId: 'guest-peer', docId: 'root', syncMessageBase64: message });
        }
        await sync.flushPersistence();

        expect((live as Doc<SeededDoc>).projectMeta).toEqual({
            projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
            name: 'Guest edit accepted',
        });
    });

    it('defers an incoming branch-document sync until its owning transition releases the document', async () => {
        let releaseTransition: ((outcome: 'aborted' | 'committed') => void) | undefined;
        const transition = new Promise<'aborted' | 'committed'>((resolve) => {
            releaseTransition = resolve;
        });
        crdt_mocks.wait_for_document_transition.mockReturnValueOnce(transition).mockReturnValue(null);
        vi.mocked(getCrdtDoc).mockReturnValue(createAmDoc());
        const sync = new AutomergeSync(makePeerManager());

        sync.receiveSync({
            peerId: 'peer-1',
            docId: 'branch_candidate',
            syncMessageBase64: makeRealSyncMessage(),
        });

        expect(replaceCrdtDocInLineage).not.toHaveBeenCalled();
        releaseTransition?.('committed');
        await transition;
        await Promise.resolve();

        expect(replaceCrdtDocInLineage).toHaveBeenCalledWith(expect.objectContaining({ id: 'branch_candidate' }));
    });

    it('drops a deferred branch-document sync when its owning transition aborts', async () => {
        let finishTransition: ((outcome: 'aborted' | 'committed') => void) | undefined;
        const transition = new Promise<'aborted' | 'committed'>((resolve) => {
            finishTransition = resolve;
        });
        crdt_mocks.wait_for_document_transition.mockReturnValueOnce(transition).mockReturnValue(null);
        vi.mocked(getCrdtDoc).mockReturnValue(undefined);
        const sync = new AutomergeSync(makePeerManager());

        sync.receiveSync({
            peerId: 'peer-1',
            docId: 'branch_candidate',
            syncMessageBase64: makeRealSyncMessage(),
        });

        finishTransition?.('aborted');
        await transition;
        await Promise.resolve();

        expect(createCrdtDoc).not.toHaveBeenCalled();
        expect(replaceCrdtDocInLineage).not.toHaveBeenCalled();
    });

    it.each(['root', 'branch_feature'])('sanitizes and persists an authorized peer document: %s', async (doc_id) => {
        const { persistCrdtProject } = await import('#/modules/CrdtDocument/useCases');
        const sanitized_document = createAmDoc();
        vi.mocked(getCrdtDoc).mockReturnValue(createAmDoc());
        vi.mocked(sanitizeIncomingCrdtDocument).mockReturnValueOnce(sanitized_document);
        const sync = new AutomergeSync(makePeerManager());

        sync.receiveSync({ peerId: 'editor', docId: doc_id, syncMessageBase64: makeRealSyncMessage() });
        await sync.flushPersistence();

        expect(sanitizeIncomingCrdtDocument).toHaveBeenCalledTimes(1);
        expect(replaceCrdtDocInLineage).toHaveBeenCalledWith({ id: doc_id, doc: sanitized_document });
        expect(persistCrdtProject).toHaveBeenCalledTimes(1);
    });

    /**
     * CC-3 — replay-authority invalidation is scoped to what the sync touched.
     *
     * Installs a mutable stand-in repository so a multi-round Automerge
     * handshake (the first message carries no changes) reaches `receiveSync`
     * exactly as it would in a session.
     */
    function deliverPeerSync({ docId, mutate }: { docId: string; mutate?: (draft: SeededDoc) => void }): string[] {
        const order: string[] = [];
        const { live: initial_live, remoteSeed } = forkPeerDocs();
        let live = initial_live;
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            order.push('replace-document');
            live = doc;
        });
        command_mocks.sync_action_replay_metadata.mockImplementation(() => {
            order.push('reconcile-replay-metadata');
        });

        const remote = mutate ? change(remoteSeed, mutate) : remoteSeed;
        const sync = new AutomergeSync(makePeerManager());
        for (const syncMessageBase64 of createPeerSyncMessages({ remote, local: live })) {
            sync.receiveSync({ peerId: 'editor', docId, syncMessageBase64 });
        }
        return order;
    }

    it('leaves replay authority alone when a root sync applies no change', () => {
        const order = deliverPeerSync({ docId: 'root' });

        expect(order).toEqual(['replace-document']);
        expect(command_mocks.sync_action_replay_metadata).not.toHaveBeenCalled();
    });

    /**
     * Regression guard for the actor-seq collision: `seedAmDoc()` stamps its
     * change with `Math.floor(Date.now() / 1000)`, so two independent calls
     * used to only agree when they landed in the same wall-clock second. This
     * forces a straddle across that second boundary to prove `forkPeerDocs`
     * no longer depends on timing — before the fix this threw
     * `RangeError: duplicate seq 1 found for actor aaaaaaaaaaaaaaaa`.
     */
    it('stays deterministic when the underlying seed change would straddle a wall-clock second', () => {
        const now_spy = vi.spyOn(Date, 'now');
        now_spy.mockReturnValueOnce(1_700_000_000_000);
        now_spy.mockReturnValueOnce(1_700_000_001_000);
        try {
            const order = deliverPeerSync({ docId: 'root' });
            expect(order).toEqual(['replace-document']);
            expect(command_mocks.sync_action_replay_metadata).not.toHaveBeenCalled();
        } finally {
            now_spy.mockRestore();
        }
    });

    it("leaves replay authority alone when a root sync only touches a slot that isn't the action history", () => {
        const order = deliverPeerSync({
            docId: 'root',
            mutate: (draft) => {
                draft.peerProbe = 'peer edit';
            },
        });

        expect(order).toEqual(['replace-document', 'replace-document']);
        expect(command_mocks.sync_action_replay_metadata).not.toHaveBeenCalled();
    });

    it('leaves replay authority alone when the action history changes on a branch document', () => {
        const order = deliverPeerSync({
            docId: 'branch_feature',
            mutate: (draft) => {
                draft.actionHistory = { entries: [{ id: 'branch-entry' }] };
            },
        });

        expect(order).toEqual(['replace-document', 'replace-document']);
        expect(command_mocks.sync_action_replay_metadata).not.toHaveBeenCalled();
    });

    it('reconciles replay authority after installing a root sync that rewrote the action history', () => {
        const order = deliverPeerSync({
            docId: 'root',
            mutate: (draft) => {
                draft.actionHistory = { entries: [{ id: 'peer-entry' }] };
            },
        });

        // Reconciliation must run against the *projected* post-sync history, so
        // it can only happen after the document is installed.
        expect(order).toEqual(['replace-document', 'replace-document', 'reconcile-replay-metadata']);
        expect(command_mocks.sync_action_replay_metadata).toHaveBeenCalledTimes(1);
    });

    /**
     * A live peer endpoint, so a sanitation failure can be driven through a
     * real bidirectional exchange rather than a single canned message.
     * `receiveSyncMessage` outdates the document it is handed, so the peer's
     * copy is reloaded from bytes and never aliases a document under test.
     */
    function makePeerEndpoint(doc: Doc<SeededDoc>) {
        let peer_doc = load<SeededDoc>(save(doc));
        let peer_state: SyncState = initSyncState();
        return {
            /** The next payload this peer wants to send, or null once settled. */
            send(): Uint8Array | null {
                const [next_state, message] = generateSyncMessage(peer_doc, peer_state);
                peer_state = next_state;
                return message;
            },
            receive(message: Uint8Array): void {
                [peer_doc, peer_state] = receiveSyncMessage(peer_doc, peer_state, message);
            },
            applyPeerEdit(): void {
                peer_doc = change(peer_doc, (draft) => {
                    draft.peerProbe = PEER_EDIT;
                });
            },
            document(): Doc<SeededDoc> {
                return peer_doc;
            },
        };
    }

    const PEER_EDIT = 'peer edit';

    type LiveExchangeOptions = {
        docId?: string;
        /** Start with no local document under `docId`, so `createCrdtDoc` runs. */
        absentLocally?: boolean;
        /**
         * Wire `prepareSyncPersistence` so a documentChanged root delivery
         * takes `receiveAcceptedSync`'s `holdsRootPersistenceBarrier` route
         * and defers `publish()` — and with it `onSyncApplied` — behind a
         * persistence barrier that only resolves on a later macrotask.
         * Exercises the same deferred-application timing production takes
         * when a persistence barrier or a pending
         * `waitForCrdtDocumentTransition` is already held.
         */
        deferApplicationBehindPersistenceBarrier?: boolean;
    };

    /**
     * A stand-in repository plus a live peer, wired so both directions of the
     * Automerge sync protocol actually run.
     *
     * Driving one direction is not enough to exercise anything about merged
     * content: Automerge's first sync message is a handshake (heads and a
     * bloom filter) carrying no changes, and `generate_sync_message` then
     * suppresses further sends until a reply arrives. A fixture that only
     * pushes payloads at the receiver therefore never merges a peer edit and
     * never reaches a second delivery, whatever the receiver does. So the
     * receiver's own outbound generation is handed straight back to the peer
     * here, exactly as a transport would.
     */
    function setupLiveExchange(options: LiveExchangeOptions = {}) {
        const doc_id = options.docId ?? 'root';
        const { live: initial_live, remoteSeed } = forkPeerDocs();
        let live: Doc<SeededDoc> | undefined = options.absentLocally ? undefined : initial_live;

        let change_cb: ((docId?: string) => void) | undefined;
        vi.mocked(subscribeToCrdtChanges).mockImplementation((cb) => {
            change_cb = cb;
            return () => {};
        });
        vi.mocked(getCrdtDoc).mockImplementation(() => live);
        vi.mocked(createCrdtDoc).mockImplementation(() => {
            live = automergeInit();
        });
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(({ doc }) => {
            live = doc;
            // The real repository notifies subscribers on a replace; the
            // isApplyingRemoteSync guard is what keeps that from echoing.
            change_cb?.(doc_id);
        });
        vi.mocked(removeCrdtDoc).mockImplementation(() => {
            live = undefined;
            change_cb?.(doc_id);
        });

        const peer = makePeerEndpoint(remoteSeed);
        let next_outbound = Promise.withResolvers<void>();
        let initial_handshake_pending = false;
        const protocol_sequence: string[] = [];

        function waitForOutbound(): Promise<void> {
            return next_outbound.promise;
        }

        /**
         * The generation job is enqueued before this marker. Once its promise
         * reaction starts, both quarantine guards and transport entry run
         * synchronously, before `sendDocSyncToPeer` reaches an await. Call
         * this only after a fixture delivery has settled every prior reply.
         */
        function waitForQueuedGenerationStart(): Promise<void> {
            return new Promise((resolve) => {
                queueMicrotask(resolve);
            });
        }

        const sendCrdtSync = vi.fn((input: { peerId: PeerId; message: PeerMessage }): void => {
            const { message } = input;
            if (message.type !== 'crdt-sync' || message.docId !== doc_id) {
                return;
            }
            const is_initial_handshake = initial_handshake_pending;
            initial_handshake_pending = false;
            if (is_initial_handshake) {
                protocol_sequence.push('outbound-handshake');
            }
            peer.receive(base64ToBytes(message.data));
            // `sendDocSyncToPeer` commits its SyncState in the continuation
            // after this transport call. Queue this signal after that
            // continuation, so a peer reply cannot overwrite the committed
            // state with the old in-flight handshake state.
            queueMicrotask(() => {
                queueMicrotask(() => {
                    if (is_initial_handshake) {
                        protocol_sequence.push('outbound-handshake-committed');
                    }
                    next_outbound.resolve();
                    next_outbound = Promise.withResolvers<void>();
                });
            });
        });
        const peerManager = {
            getConnectedPeerIds: vi.fn<() => PeerId[]>().mockReturnValue(['editor']),
            sendCrdtSync,
        };
        const onSyncQuarantine = vi.fn();
        const onSyncQuarantineLifted = vi.fn();

        /**
         * Resolvers waiting on the next `onSyncApplied` for `doc_id`.
         *
         * Registering one before a message is handed to `receiveSync` also
         * catches a synchronous application: `onSyncApplied` fires inside
         * `publish()`, and a resolver already queued at that point still
         * resolves, whether `publish()` runs in this call stack or on a
         * later microtask/macrotask behind a persistence barrier.
         */
        let pending_applied_resolvers: Array<() => void> = [];

        function waitForNextAppliedSync(): Promise<void> {
            return new Promise((resolve) => {
                pending_applied_resolvers.push(resolve);
            });
        }

        function onSyncApplied({ docId: applied_doc_id }: { peerId: PeerId; docId: string }): void {
            if (applied_doc_id !== doc_id) {
                return;
            }
            protocol_sequence.push('peer-edit-applied');
            const resolvers = pending_applied_resolvers;
            pending_applied_resolvers = [];
            for (const resolve of resolvers) {
                resolve();
            }
        }

        /**
         * Holds a persistence barrier open across a real macrotask before
         * resolving, so `receiveAcceptedSync` takes the deferred
         * `holdsRootPersistenceBarrier` route instead of publishing inline.
         */
        function deferredPrepareSyncPersistence(): Promise<{
            commit: () => Promise<void>;
            abort: () => Promise<void>;
        }> {
            return new Promise((resolve) => {
                setTimeout(() => {
                    resolve({ commit: async () => {}, abort: async () => {} });
                }, 0);
            });
        }

        const sync = new AutomergeSync(peerManager, {
            onSyncQuarantine,
            onSyncQuarantineLifted,
            onSyncApplied,
            prepareSyncPersistence: options.deferApplicationBehindPersistenceBarrier
                ? deferredPrepareSyncPersistence
                : undefined,
        });
        sync.start();

        /** Deliver the bidirectional handshake before either side makes an edit. */
        async function completeHandshake(): Promise<void> {
            const handshake = waitForOutbound();
            initial_handshake_pending = true;
            sync.addPeer('editor');
            // `addPeer` queues its initial send. Awaiting the transport call
            // after its state commit proves the peer received that handshake
            // before this fixture consumes the peer's change-free reply.
            await handshake;
            if (!(await deliverOne('peer-handshake-delivered'))) {
                throw new Error('the peer produced no handshake message');
            }
            await sync.flushPersistence();
            vi.mocked(sanitizeIncomingCrdtDocument).mockClear();
            vi.mocked(persistCrdtProject).mockClear();
            command_mocks.sync_action_replay_metadata.mockClear();
        }

        /** Announce this node to the peer, the way handlePeerConnected does. */
        async function connect(): Promise<void> {
            if (live === undefined) {
                sync.addPeer('editor');
                peer.applyPeerEdit();
                return;
            }
            await completeHandshake();
            // `onSyncApplied` records `'peer-edit-applied'` once this edit is
            // actually delivered and installed — not here, where the peer
            // only prepares it locally.
            peer.applyPeerEdit();
        }

        /**
         * Whether this side's document is still missing content the peer's
         * document already carries.
         */
        function isMissingPeerContent(): boolean {
            if (live === undefined) {
                return getHeads(peer.document()).length > 0;
            }
            return getMissingDeps(live, getHeads(peer.document())).length > 0;
        }

        /**
         * Deliver the peer's current message, merge it, and wait for this
         * side's own reply to reach the peer before returning. Returns the
         * decoded payload, or null once the peer has nothing to send.
         */
        async function deliverRound(protocol_event?: string): Promise<ReturnType<typeof decodeSyncMessage> | null> {
            const message = peer.send();
            if (!message) {
                return null;
            }
            if (protocol_event !== undefined) {
                protocol_sequence.push(protocol_event);
            }
            const decoded = decodeSyncMessage(message);
            sync.receiveSync({ peerId: 'editor', docId: doc_id, syncMessageBase64: bytesToBase64(message) });
            // A successful receive schedules its own protocol reply. This
            // waits until that queued generation has reached the transport or
            // its settled no-message decision.
            await waitForQueuedGenerationStart();
            return decoded;
        }

        /**
         * Redeliver while this side is still behind and the round that left
         * it there carried nothing: Automerge's sync `have` message is a
         * Bloom filter with a small false-positive rate, and a hit makes the
         * sender omit a change it wrongly believes the other side already
         * has, so the next round (informed by this side's reply) carries it
         * instead. A round that *did* carry changes and still left this side
         * behind failed for a real reason — sanitation rejected it, a merge
         * was rolled back — and chasing that is not this fixture's call to
         * make; the caller decides whether and when to try again.
         */
        async function chaseConvergenceAfterEmptyRound(
            lastDecoded: ReturnType<typeof decodeSyncMessage>
        ): Promise<ReturnType<typeof decodeSyncMessage>> {
            let decoded = lastDecoded;
            while (decoded.changes.length === 0 && isMissingPeerContent()) {
                const next = await deliverRound();
                if (next === null) {
                    return decoded;
                }
                decoded = next;
            }
            return decoded;
        }

        /**
         * Deliver one payload from the peer and let this node's own outbound
         * generation reach it. Returns false once the peer has nothing to
         * send. Chases convergence (see `chaseConvergenceAfterEmptyRound`)
         * so a Bloom-filter miss on this round does not read as delivery.
         */
        async function deliverOne(protocol_event?: string): Promise<boolean> {
            const first = await deliverRound(protocol_event);
            if (first === null) {
                return false;
            }
            await chaseConvergenceAfterEmptyRound(first);
            return true;
        }

        async function deliver(rounds: number): Promise<void> {
            for (let round = 0; round < rounds; round++) {
                if (!(await deliverOne())) {
                    return;
                }
            }
        }

        /**
         * Report the sync state a delivery left behind instead of a bare
         * vitest timeout, so a future non-apply names its own cause: what
         * the peer's message actually carried, what this side ended up
         * holding, and how many times each install/uninstall mock ran.
         */
        function describeUnappliedDelivery(decoded: ReturnType<typeof decodeSyncMessage>): string {
            const liveHeads = live === undefined ? 'no live document' : getHeads(live).join(',');
            const missingDeps = live === undefined ? [] : getMissingDeps(live, getHeads(peer.document()));
            return [
                'deliverPeerEdit: the peer edit never applied within the diagnostic bound',
                `decoded changes=${decoded.changes.length} heads=${decoded.heads.join(',')}`,
                `live heads=${liveHeads}`,
                `missing deps=${missingDeps.join(',')}`,
                `replace=${vi.mocked(replaceCrdtDocInLineage).mock.calls.length} remove=${vi.mocked(removeCrdtDoc).mock.calls.length} create=${vi.mocked(createCrdtDoc).mock.calls.length}`,
                `onSyncQuarantine=${onSyncQuarantine.mock.calls.length}`,
                `protocol_sequence=${JSON.stringify(protocol_sequence)}`,
            ].join('\n');
        }

        /**
         * Wait for the peer edit to actually apply, bounded by a real timer
         * so a delivery that never applies fails with the sync state that
         * produced that instead of a generic vitest timeout. The bound only
         * ever settles the race when the apply genuinely never arrives — the
         * happy path still resolves off `applied` alone, with no macrotask
         * on that route.
         */
        function raceAppliedOrDiagnose(
            applied: Promise<void>,
            decoded: ReturnType<typeof decodeSyncMessage>
        ): Promise<void> {
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    reject(new Error(describeUnappliedDelivery(decoded)));
                }, 2000);
                applied.then(
                    () => {
                        clearTimeout(timer);
                        resolve();
                    },
                    (error: unknown) => {
                        clearTimeout(timer);
                        reject(error);
                    }
                );
            });
        }

        /**
         * Deliver the peer's edit and wait for `onSyncApplied` to actually
         * fire for `doc_id`, not just for `receiveSync` to return — that
         * call returns `void` and, behind a persistence barrier or a
         * pending document transition, `receiveAcceptedSync` defers
         * `publish()` past this call stack. `'peer-edit-delivered'` is
         * pushed only after the applied wait resolves, so the recorded
         * order — `'peer-edit-applied'` then `'peer-edit-delivered'` — is
         * produced by the actual apply, not by push order alone.
         *
         * `applied` is registered once, before the first round, and chasing
         * convergence (see `chaseConvergenceAfterEmptyRound`) redelivers on
         * the same waiter: a Bloom-filter miss on the first round never
         * fires `onSyncApplied`, but a later round that actually carries the
         * edit still resolves it, because the resolver stayed queued across
         * every round.
         */
        async function deliverPeerEdit(): Promise<boolean> {
            const applied = waitForNextAppliedSync();
            const first = await deliverRound();
            if (first === null) {
                return false;
            }
            const decoded = await chaseConvergenceAfterEmptyRound(first);
            await raceAppliedOrDiagnose(applied, decoded);
            protocol_sequence.push('peer-edit-delivered');
            return true;
        }

        /**
         * A payload the peer would send after re-negotiating from scratch.
         * Built from a fresh SyncState so it owes nothing to Automerge's
         * in-flight suppression — this is a delivery that genuinely arrives,
         * whatever the receiver did with the last one.
         */
        function resendFromPeer(): string {
            const resend = makePeerEndpoint(peer.document());
            return bytesToBase64(resend.send()!);
        }

        /**
         * Deliver a from-scratch renegotiation. Deliberately not chased:
         * `resendFromPeer` builds a brand-new `SyncState` every call, and
         * Automerge's first message off an uninitialized state is always
         * exploratory — a heads-and-bloom announcement with zero changes —
         * regardless of what the peer holds. That is not the Bloom-filter
         * false positive `deliverOne` chases past; it is the protocol's
         * ordinary first hop, and callers that need the content hop already
         * call `deliverResend` again for it (see the sanitation-retry
         * tests, which pace one call per delivery attempt on purpose).
         */
        async function deliverResend(): Promise<void> {
            sync.receiveSync({ peerId: 'editor', docId: doc_id, syncMessageBase64: resendFromPeer() });
            await waitForQueuedGenerationStart();
        }

        async function deliverOneAndWaitForReply(): Promise<void> {
            if (!(await deliverOne())) {
                throw new Error('the peer produced no sync message');
            }
        }

        async function deliverResendAndWaitForReply(): Promise<void> {
            await deliverResend();
        }

        /** A real peer payload that carries the prepared peer edit. */
        function editBearingPeerMessage(): string {
            const current = live;
            if (!current) {
                throw new Error('no local document to compare against the peer edit');
            }
            const message = createPeerSyncMessages({ remote: peer.document(), local: current }).find(
                (candidate) => decodeSyncMessage(base64ToBytes(candidate)).changes.length > 0
            );
            if (!message) {
                throw new Error('the peer handshake did not produce an edit-bearing payload');
            }
            return message;
        }

        /** The repository announcing a local edit, and the sends it triggers. */
        async function notifyLocalChange(): Promise<void> {
            change_cb?.(doc_id);
            await waitForQueuedGenerationStart();
        }

        return {
            sync,
            peer,
            get peerDocument(): Doc<SeededDoc> {
                return peer.document();
            },
            docId: doc_id,
            onSyncQuarantine,
            onSyncQuarantineLifted,
            peerManager,
            connect,
            completeHandshake,
            deliverOne,
            deliver,
            deliverPeerEdit,
            resendFromPeer,
            deliverResend,
            deliverOneAndWaitForReply,
            deliverResendAndWaitForReply,
            editBearingPeerMessage,
            waitForOutbound,
            waitForQueuedGenerationStart,
            notifyLocalChange,
            protocolSequence: (): readonly string[] => protocol_sequence,
            currentDoc: (): Doc<unknown> | undefined => live,
            currentHeads: (): Heads => {
                if (live === undefined) {
                    throw new Error('no local document to read heads from');
                }
                return getHeads(live);
            },
            probeValue: (): string | undefined => live?.peerProbe,
            /**
             * An ordinary local edit, the way the repository makes one. This
             * throws on an outdated document, which is exactly the state a
             * non-installing receiver leaves behind.
             */
            applyLocalEdit(value: string): void {
                if (live === undefined) {
                    throw new Error('no local document to edit');
                }
                live = change(live, (draft) => {
                    draft.peerProbe = value;
                });
            },
        };
    }

    it('commits the outbound handshake before delivering the peer edit', async () => {
        const exchange = setupLiveExchange();
        await exchange.connect();

        expect(await exchange.deliverPeerEdit()).toBe(true);

        expect(exchange.probeValue()).toBe(PEER_EDIT);
        expect(exchange.protocolSequence()).toEqual([
            'outbound-handshake',
            'outbound-handshake-committed',
            'peer-handshake-delivered',
            'peer-edit-applied',
            'peer-edit-delivered',
        ]);
    });

    /**
     * A witness, not a reproduction: `receiveAcceptedSync` takes the
     * `holdsRootPersistenceBarrier` route whenever a persistence barrier
     * holds the delivery, and `publish()` — the only place `onSyncApplied`
     * fires and the live document is replaced — does not run until that
     * barrier resolves on a later macrotask. This proves `deliverPeerEdit()`
     * observes that real apply rather than just `receiveSync` returning. It
     * does not exercise the route the hosted escape actually took — the
     * escaped case never wires `prepareSyncPersistence`, so it never enters
     * this barrier at all.
     */
    it('reports peer-edit delivery only after the live document carries the edit when application is deferred', async () => {
        const exchange = setupLiveExchange({ deferApplicationBehindPersistenceBarrier: true });
        await exchange.connect();

        expect(await exchange.deliverPeerEdit()).toBe(true);

        expect(exchange.probeValue()).toBe(PEER_EDIT);
        expect(exchange.protocolSequence()).toEqual([
            'outbound-handshake',
            'outbound-handshake-committed',
            'peer-handshake-delivered',
            'peer-edit-applied',
            'peer-edit-delivered',
        ]);
    });

    it('sends a local edit after committing the initial handshake state', async () => {
        const exchange = setupLiveExchange();
        await exchange.completeHandshake();

        exchange.applyLocalEdit('post-handshake local edit');
        await exchange.notifyLocalChange();

        expect(exchange.peerDocument.peerProbe).toBe('post-handshake local edit');
        expect(exchange.protocolSequence()).toEqual([
            'outbound-handshake',
            'outbound-handshake-committed',
            'peer-handshake-delivered',
        ]);
    });

    /**
     * Drive a channel past {@link MAX_SANITATION_FAILURES} failed deliveries.
     *
     * The first delivery carries the peer's actual edit; the rest are fresh
     * re-negotiations, because Automerge suppresses a peer's resend while its
     * own send is in flight and would otherwise decide when this stops.
     */
    async function driveToQuarantine(exchange: ReturnType<typeof setupLiveExchange>): Promise<void> {
        await exchange.deliverOneAndWaitForReply();
        await exchange.deliverResendAndWaitForReply();
        await exchange.deliverResend();
        // The final failed delivery quarantines the channel. This local
        // notification proves the closed-channel generation has reached its
        // guard before the next test action reopens that channel.
        await exchange.notifyLocalChange();
    }

    /**
     * Turns red on: the `replaceCrdtDocInLineage({ id: docId, doc: restored_doc })`
     * rollback in `rollBackSyncedDocument`. Without it the repository keeps
     * the document `receiveSyncMessage` merged the peer's changes into and
     * then outdated, so it is no longer at its pre-sync heads.
     */
    it('should abort install and persistence when CrdtDocument sanitation fails', async () => {
        const { persistCrdtProject } = await import('#/modules/CrdtDocument/useCases');
        const exchange = setupLiveExchange();
        await exchange.connect();
        const heads_before_failure = exchange.currentHeads();
        // Recorded inside the sanitizer, so the test can say what the merge
        // had actually done by the time it failed.
        let merged_heads: Heads | null = null;
        let merged_probe: string | undefined;
        vi.mocked(sanitizeIncomingCrdtDocument).mockImplementation((document) => {
            merged_heads = getHeads(document);
            merged_probe = (document as Doc<SeededDoc>).peerProbe;
            throw new Error('sanitation failed');
        });

        const edit_bearing_message = exchange.editBearingPeerMessage();
        expect(decodeSyncMessage(base64ToBytes(edit_bearing_message)).changes.length).toBeGreaterThan(0);
        exchange.sync.receiveSync({ peerId: 'editor', docId: 'root', syncMessageBase64: edit_bearing_message });

        // The delivery genuinely merged the peer's edit — this is not an
        // empty handshake round that never moved the document.
        expect(merged_heads).not.toEqual(heads_before_failure);
        expect(merged_probe).toBe(PEER_EDIT);
        expect(command_mocks.sync_action_replay_metadata).not.toHaveBeenCalled();
        expect(persistCrdtProject).not.toHaveBeenCalled();
        // ...and that merge never becomes project truth: the document is back
        // at the heads it had before the peer's changes arrived.
        expect(exchange.currentHeads()).toEqual(heads_before_failure);
        expect(exchange.probeValue()).toBeUndefined();
        // Heads alone cannot tell a rollback from a receiver that installed
        // nothing: the pre-merge handle still reports pre-merge heads even
        // after `receiveSyncMessage` outdated it. Only a write discriminates.
        expect(() => exchange.applyLocalEdit('after rollback')).not.toThrow();
    });

    /**
     * Turns red on: the `for (let attempt = 0; attempt <
     * SANITATION_ATTEMPTS_PER_DELIVERY; ...)` loop in `receiveSync`. With a
     * single attempt the delivery is rolled back and the peer's edit is gone,
     * because Automerge will not re-offer changes it believes it delivered.
     *
     * The retry exists because the only reachable failure is a wasm
     * allocation fault inside a project-sized save/load — a property of the
     * moment. One of those must cost an extra attempt, not the peer's edit.
     */
    it('retries sanitation on the merged document in hand instead of dropping the delivery', async () => {
        const exchange = setupLiveExchange();
        await exchange.connect();
        // Aimed only at the round that carries the peer edit, so a chased
        // empty round (see `chaseConvergenceAfterEmptyRound`) cannot absorb
        // the scripted failure and leave the retry this test targets
        // unexercised.
        let peer_edit_sanitized_once = false;
        vi.mocked(sanitizeIncomingCrdtDocument).mockImplementation((document) => {
            if ((document as Doc<SeededDoc>).peerProbe === PEER_EDIT && !peer_edit_sanitized_once) {
                peer_edit_sanitized_once = true;
                throw new Error('transient allocation fault');
            }
            return document;
        });

        await exchange.deliverOne();

        const peerEditSanitizeCalls = vi
            .mocked(sanitizeIncomingCrdtDocument)
            .mock.calls.filter(([document]) => (document as Doc<SeededDoc>).peerProbe === PEER_EDIT).length;
        expect(peerEditSanitizeCalls).toBe(2);
        expect(exchange.onSyncQuarantine).not.toHaveBeenCalled();
        expect(exchange.probeValue()).toBe(PEER_EDIT);
    });

    /**
     * Turns red on: `this.sanitationFailures.delete(...)` on the success path
     * of `receiveSync`. Without the reset the streak survives working
     * traffic, so isolated faults spread across a session accumulate into a
     * close that nothing recoverable caused.
     */
    it('clears the failure streak after a delivery that sanitizes', async () => {
        const exchange = setupLiveExchange();
        await exchange.connect();
        // Two failed deliveries — one short of the bound. Both go through
        // `deliverResend`, not `deliverOne`: this test paces exactly one
        // sanitize-failure round per call, and `deliverOne`'s chase past a
        // Bloom-filter miss (see `chaseConvergenceAfterEmptyRound`) would
        // occasionally spend this delivery's single round on two, since
        // sanitation runs — and can fail — on every round regardless of
        // whether it carried a change.
        vi.mocked(sanitizeIncomingCrdtDocument).mockImplementation(() => {
            throw new Error('sanitation failed');
        });
        await exchange.deliverResend();
        await exchange.deliverResend();
        expect(exchange.onSyncQuarantine).not.toHaveBeenCalled();

        // One that works, then two more failures. Without the reset the
        // second of those would be the third in a row and close the channel.
        vi.mocked(sanitizeIncomingCrdtDocument).mockImplementation((document) => document);
        await exchange.deliverResend();
        vi.mocked(sanitizeIncomingCrdtDocument).mockImplementation(() => {
            throw new Error('sanitation failed');
        });
        await exchange.deliverResend();
        await exchange.deliverResend();

        expect(exchange.onSyncQuarantine).not.toHaveBeenCalled();
    });

    /**
     * Turns red on: the `this.closeSyncChannel({ peerId, docId, error })` call
     * that fires once `failures >= MAX_SANITATION_FAILURES`. Without it the
     * channel never closes and a document this node cannot read costs a merge
     * and a project-sized save/load on every payload for the rest of the
     * session.
     */
    it('quarantines the channel once the sanitation bound is spent, leaving the document at its pre-sync heads', async () => {
        const exchange = setupLiveExchange();
        await exchange.connect();
        const pre_sync_heads = exchange.currentHeads();
        vi.mocked(sanitizeIncomingCrdtDocument).mockImplementation(() => {
            throw new Error('sanitation failed');
        });

        // All three deliveries go through `deliverResend`, not `deliverOne`:
        // this test paces exactly one sanitize-failure round per call, and
        // `deliverOne`'s chase past a Bloom-filter miss (see
        // `chaseConvergenceAfterEmptyRound`) would occasionally spend a
        // single delivery's round on two, since sanitation runs — and can
        // fail — on every round regardless of whether it carried a change.
        await exchange.deliverResend();
        expect(exchange.onSyncQuarantine).not.toHaveBeenCalled();
        expect(exchange.currentHeads()).toEqual(pre_sync_heads);
        await exchange.deliverResend();
        expect(exchange.onSyncQuarantine).not.toHaveBeenCalled();
        expect(exchange.currentHeads()).toEqual(pre_sync_heads);
        await exchange.deliverResend();

        expect(exchange.onSyncQuarantine).toHaveBeenCalledTimes(1);
        // Three deliveries, each given its two in-hand attempts.
        expect(vi.mocked(sanitizeIncomingCrdtDocument).mock.calls.length).toBe(6);
        // Never left outdated, and never carrying the content that failed.
        expect(exchange.currentHeads()).toEqual(pre_sync_heads);
        expect(() => exchange.applyLocalEdit('still editable')).not.toThrow();
    });

    /**
     * Turns red on: the `this.hooks.onSyncQuarantine?.(...)` call in
     * `closeSyncChannel`. A divergence nobody is told about is the outcome
     * this whole path exists to prevent, so a log line is not enough.
     */
    it('reports a quarantine as a session-level fault instead of only logging it', async () => {
        const exchange = setupLiveExchange();
        await exchange.connect();
        const failure = new Error('sanitation failed');
        vi.mocked(sanitizeIncomingCrdtDocument).mockImplementation(() => {
            throw failure;
        });

        await driveToQuarantine(exchange);

        expect(exchange.onSyncQuarantine).toHaveBeenCalledWith({ peerId: 'editor', docId: 'root', error: failure });
    });

    /**
     * Turns red on: the `if (this.quarantinedChannels.has(...)) { return; }`
     * drop at the top of `receiveSync`.
     *
     * The resend is built from a fresh SyncState on purpose. A payload the
     * peer generates mid-protocol is suppressed while a send is in flight, so
     * asserting on "the peer stops sending" would pass with the drop deleted.
     * This one is a delivery that genuinely arrives — proved by handing the
     * identical bytes to a peer that is not quarantined.
     */
    it('drops a further delivery on a quarantined channel before any Automerge work', async () => {
        const exchange = setupLiveExchange();
        await exchange.connect();
        vi.mocked(sanitizeIncomingCrdtDocument).mockImplementation(() => {
            throw new Error('sanitation failed');
        });
        await driveToQuarantine(exchange);
        expect(exchange.onSyncQuarantine).toHaveBeenCalledTimes(1);

        const attempts_before = vi.mocked(sanitizeIncomingCrdtDocument).mock.calls.length;
        const resend = exchange.resendFromPeer();
        exchange.sync.receiveSync({ peerId: 'editor', docId: 'root', syncMessageBase64: resend });

        expect(vi.mocked(sanitizeIncomingCrdtDocument).mock.calls.length).toBe(attempts_before);
        expect(exchange.onSyncQuarantine).toHaveBeenCalledTimes(1);

        // The same bytes from an open channel do reach sanitation, so the
        // assertion above is about the quarantine and not about a dead payload.
        exchange.sync.receiveSync({ peerId: 'healthy-peer', docId: 'root', syncMessageBase64: resend });
        expect(vi.mocked(sanitizeIncomingCrdtDocument).mock.calls.length).toBeGreaterThan(attempts_before);
    });

    /**
     * A closed channel is closed both ways — we stop generating for it too.
     *
     * Turns red only when *both* quarantine guards on the outbound path are
     * gone: the one at the top of `queueDocSyncToPeer` and the re-check at the
     * top of `sendDocSyncToPeer`. Either alone keeps this message off the wire,
     * so this asserts the outcome, not which guard produced it. The test below
     * separates them.
     */
    it('does not retain a local edit queued while the channel is quarantined', async () => {
        const exchange = setupLiveExchange();
        await exchange.connect();
        vi.mocked(sanitizeIncomingCrdtDocument).mockImplementation(() => {
            throw new Error('sanitation failed');
        });
        await driveToQuarantine(exchange);
        expect(exchange.onSyncQuarantine).toHaveBeenCalledTimes(1);

        exchange.applyLocalEdit('work continues');
        exchange.peerManager.sendCrdtSync.mockClear();
        await exchange.notifyLocalChange();
        exchange.sync.forgetPeer('editor');

        expect(exchange.peerManager.sendCrdtSync).not.toHaveBeenCalled();
    });

    /**
     * The control for the test above: an open channel does generate a sync
     * from the same local edit, so that assertion is about the quarantine.
     */
    it('still generates sync for an open channel after a local edit', async () => {
        const exchange = setupLiveExchange();
        await exchange.connect();

        exchange.applyLocalEdit('work continues');
        exchange.peerManager.sendCrdtSync.mockClear();
        await exchange.notifyLocalChange();

        expect(exchange.peerManager.sendCrdtSync).toHaveBeenCalled();
    });

    /**
     * Turns red on: the `if (this.quarantinedChannels.has(key)) { return; }`
     * guard at the top of `queueDocSyncToPeer`, and on that guard alone.
     *
     * `queueDocSyncToPeer` runs synchronously and the generation it schedules
     * runs a turn later, so a quarantined channel that still gets a queue entry
     * is only stopped by the re-check inside `sendDocSyncToPeer` — which masks
     * a missing queue-time guard for as long as the quarantine holds. The one
     * window it cannot cover is a quarantine lifted between the two: `addPeer`
     * queues here while the channel is closed, and `forgetPeer` then reopens it
     * before the queued turn arrives. Whatever the queue is holding at that
     * point reaches the transport, so the transport seeing nothing is proof
     * nothing was ever queued.
     */
    it('queues no generation for a quarantined channel, so lifting the quarantine flushes nothing to the peer', async () => {
        const exchange = setupLiveExchange();
        await exchange.connect();
        vi.mocked(sanitizeIncomingCrdtDocument).mockImplementation(() => {
            throw new Error('sanitation failed');
        });
        await driveToQuarantine(exchange);
        expect(exchange.onSyncQuarantine).toHaveBeenCalledTimes(1);

        exchange.peerManager.sendCrdtSync.mockClear();
        // An ICE flap reconnects the peer while the channel is still closed.
        exchange.sync.addPeer('editor');
        // ...and the peer then really goes away, which lifts the quarantine,
        // before the queued generation reaches transport.
        exchange.sync.forgetPeer('editor');
        await exchange.waitForQueuedGenerationStart();

        expect(exchange.onSyncQuarantineLifted).toHaveBeenCalledWith({ peerId: 'editor' });
        expect(exchange.peerManager.sendCrdtSync).not.toHaveBeenCalled();
    });

    /**
     * Turns red on: `removePeer` no longer clearing `quarantinedChannels`.
     *
     * `handlePeerDisconnected` calls `removePeer` from the immediate path,
     * which also fires on the transient ICE `disconnected` state. Lifting the
     * quarantine there means every Wi-Fi flap replays the failing exchange —
     * a full merge plus a project-sized save/load on the main thread — and
     * re-arms the quarantine.
     */
    it('keeps a quarantine through a transient disconnect and reconnect', async () => {
        const exchange = setupLiveExchange();
        await exchange.connect();
        vi.mocked(sanitizeIncomingCrdtDocument).mockImplementation(() => {
            throw new Error('sanitation failed');
        });
        await driveToQuarantine(exchange);
        const attempts_before = vi.mocked(sanitizeIncomingCrdtDocument).mock.calls.length;

        // ICE drops and recovers without the peer ever going away.
        exchange.sync.removePeer('editor');
        exchange.sync.addPeer('editor');
        exchange.sync.receiveSync({
            peerId: 'editor',
            docId: 'root',
            syncMessageBase64: exchange.resendFromPeer(),
        });

        expect(vi.mocked(sanitizeIncomingCrdtDocument).mock.calls.length).toBe(attempts_before);
        expect(exchange.onSyncQuarantine).toHaveBeenCalledTimes(1);
        expect(exchange.onSyncQuarantineLifted).not.toHaveBeenCalled();
    });

    /**
     * Turns red on: the `this.quarantinedChannels.delete(key)` loop in
     * `forgetPeer`. Rejoining is the documented way out, so a peer that
     * really went away and came back must sync again.
     */
    it('lifts the quarantine when the peer is really gone, and syncs again after it rejoins', async () => {
        const exchange = setupLiveExchange();
        await exchange.connect();
        vi.mocked(sanitizeIncomingCrdtDocument).mockImplementation(() => {
            throw new Error('sanitation failed');
        });
        await driveToQuarantine(exchange);

        exchange.sync.forgetPeer('editor');
        vi.mocked(sanitizeIncomingCrdtDocument).mockImplementation((document) => document);
        // A rejoin is a fresh exchange on both sides, so the peer's edit is
        // offered again from scratch.
        const rejoin = createPeerSyncMessages({
            remote: exchange.peerDocument,
            local: exchange.currentDoc()!,
        });
        for (const syncMessageBase64 of rejoin) {
            exchange.sync.receiveSync({ peerId: 'editor', docId: 'root', syncMessageBase64 });
        }

        expect(exchange.onSyncQuarantineLifted).toHaveBeenCalledWith({ peerId: 'editor' });
        expect(exchange.probeValue()).toBe(PEER_EDIT);
    });

    /**
     * The document-death proof, from the local musician's side.
     *
     * `receiveSyncMessage` outdates the document it is handed, so a receiver
     * that returns without installing anything leaves the repository holding
     * an outdated handle — and every later `change()` against it throws
     * `RangeError: Attempting to change an outdated document`. One failed
     * message from one peer would stop the user editing their own project.
     *
     * Turns red on: the `replaceCrdtDocInLineage` rollback in `rollBackSyncedDocument`.
     */
    it('keeps the document writable after a peer fails sanitation', async () => {
        const exchange = setupLiveExchange();
        await exchange.connect();
        vi.mocked(sanitizeIncomingCrdtDocument).mockImplementation(() => {
            throw new Error('sanitation failed');
        });

        await exchange.deliverOne();

        expect(() => exchange.applyLocalEdit('still editable')).not.toThrow();
        expect(exchange.probeValue()).toBe('still editable');
    });

    /**
     * The document-death proof, from the session's side.
     *
     * An outdated handle left in the repository kills every later sync for
     * that document, from any peer, inside `receiveSyncMessage`.
     *
     * Turns red on: the `replaceCrdtDocInLineage` rollback in `rollBackSyncedDocument`.
     */
    it('keeps the document syncable by other peers after one peer fails sanitation', async () => {
        const exchange = setupLiveExchange();
        await exchange.connect();
        vi.mocked(sanitizeIncomingCrdtDocument).mockImplementation(() => {
            throw new Error('sanitation failed');
        });
        await exchange.deliverOne();

        // A second, well-behaved peer now syncs the same document.
        vi.mocked(sanitizeIncomingCrdtDocument).mockImplementation((document) => document);
        const current = exchange.currentDoc() as Doc<SeededDoc>;
        const healthy = change(clone<SeededDoc>(current, 'cccccccccccccccc'), (draft) => {
            draft.peerProbe = 'healthy edit';
        });
        const before_heads = exchange.currentHeads();
        for (const syncMessageBase64 of createPeerSyncMessages({ remote: healthy, local: current })) {
            exchange.sync.receiveSync({ peerId: 'healthy-peer', docId: 'root', syncMessageBase64 });
        }

        expect(exchange.currentHeads()).not.toEqual(before_heads);
        expect(exchange.probeValue()).toBe('healthy edit');
    });

    /**
     * Turns red on: the `beforeHeads.length === 0 && docId !== DOC_PREFIX_ROOT`
     * branch in `rollBackSyncedDocument` that calls `removeCrdtDoc`.
     *
     * A branch content document this sync minted has no pre-sync heads, so
     * `clone(view(mergedDoc, []))` installs a *real empty document* under that
     * branch id. It then appears in `getCrdtDocIds()`, is swept out to every
     * other peer, and is written to IndexedDB and the saved bundle by the next
     * persist — the branch exists, opens empty, and is saved that way.
     */
    it('rolls a document this sync created back to absence, not to an empty document', async () => {
        const exchange = setupLiveExchange({ docId: 'branch_feature', absentLocally: true });
        await exchange.connect();
        // The handshake round mints the document; the round that carries the
        // peer's content is the one that fails.
        let rejected_probe: string | undefined;
        vi.mocked(sanitizeIncomingCrdtDocument)
            .mockImplementationOnce((document) => document)
            .mockImplementation((document) => {
                rejected_probe = (document as Doc<SeededDoc>).peerProbe;
                throw new Error('sanitation failed');
            });

        await exchange.deliver(4);

        expect(createCrdtDoc).toHaveBeenCalledWith('branch_feature');
        expect(rejected_probe).toBe(PEER_EDIT);
        expect(removeCrdtDoc).toHaveBeenCalledWith('branch_feature');
        expect(exchange.currentDoc()).toBeUndefined();
    });

    it('drops a sync the canApplySync hook rejects', () => {
        vi.mocked(getCrdtDoc).mockReturnValue(createAmDoc());
        const canApplySync = vi.fn().mockReturnValue(false);
        const sync = new AutomergeSync(makePeerManager(), { canApplySync });

        sync.receiveSync({ peerId: 'peer-1', docId: 'root', syncMessageBase64: makeRealSyncMessage() });

        expect(canApplySync).toHaveBeenCalledWith('peer-1', 'root');
        expect(replaceCrdtDocInLineage).not.toHaveBeenCalled();
    });

    it('applies a sync the canApplySync hook accepts', () => {
        vi.mocked(getCrdtDoc).mockReturnValue(createAmDoc());
        const canApplySync = vi.fn().mockReturnValue(true);
        const sync = new AutomergeSync(makePeerManager(), { canApplySync });

        sync.receiveSync({ peerId: 'peer-1', docId: 'root', syncMessageBase64: makeRealSyncMessage() });

        expect(replaceCrdtDocInLineage).toHaveBeenCalled();
    });

    it('§fix-4 does not re-broadcast the repository change triggered while applying a remote sync', () => {
        // Capture the change callback registered on start().
        let changeCb: ((docId?: string) => void) | undefined;
        vi.mocked(subscribeToCrdtChanges).mockImplementation((cb) => {
            changeCb = cb;
            return () => {};
        });
        vi.mocked(getCrdtDoc).mockReturnValue(createAmDoc());
        // replaceCrdtDocInLineage re-enters the change subscription synchronously, the
        // way the real repository does on a doc replace.
        vi.mocked(replaceCrdtDocInLineage).mockImplementation(() => {
            changeCb?.('root');
        });

        const peerManager = { getConnectedPeerIds: vi.fn().mockReturnValue(['p2']), sendCrdtSync: vi.fn() };
        const sync = new AutomergeSync(peerManager);
        sync.start();

        sync.receiveSync({ peerId: 'p1', docId: 'root', syncMessageBase64: makeRealSyncMessage() });

        // The guard must suppress the echo: no sync generated back to peers
        // during the apply.
        expect(peerManager.sendCrdtSync).not.toHaveBeenCalled();
    });

    it('§fix-6 surfaces a persist failure via onPersistError', async () => {
        const { persistCrdtProject } = await import('#/modules/CrdtDocument/useCases');
        vi.mocked(persistCrdtProject).mockRejectedValueOnce(new Error('idb full'));
        vi.mocked(getCrdtDoc).mockReturnValue(createAmDoc());
        const onPersistError = vi.fn();
        const sync = new AutomergeSync(makePeerManager(), { onPersistError });

        sync.receiveSync({ peerId: 'p1', docId: 'root', syncMessageBase64: makeRealSyncMessage() });
        await sync.flushPersistence();

        expect(onPersistError).toHaveBeenCalled();
    });

    it('stop() unsubscribes from changes and clears sync state', () => {
        const unsub = vi.fn();
        vi.mocked(subscribeToCrdtChanges).mockReturnValue(unsub);
        const sync = new AutomergeSync(makePeerManager());
        sync.start();

        sync.stop();

        expect(unsub).toHaveBeenCalledTimes(1);
    });

    it('stop() is safe to call before start()', () => {
        const sync = new AutomergeSync(makePeerManager());
        expect(() => sync.stop()).not.toThrow();
    });

    it('creates a known-but-absent doc before applying the received sync', () => {
        const doc = createAmDoc();
        vi.mocked(getCrdtDoc).mockReturnValueOnce(undefined).mockReturnValue(doc);
        const sync = new AutomergeSync(makePeerManager());

        sync.receiveSync({ peerId: 'editor', docId: 'root', syncMessageBase64: makeRealSyncMessage() });

        expect(createCrdtDoc).toHaveBeenCalledWith('root');
        expect(replaceCrdtDocInLineage).toHaveBeenCalledWith({ id: 'root', doc });
    });

    it('drops a malformed sync message from a peer without throwing', () => {
        vi.mocked(getCrdtDoc).mockReturnValue(createAmDoc());
        const sync = new AutomergeSync(makePeerManager());
        const garbage = bytesToBase64(new Uint8Array([1, 2, 3]));

        expect(() => sync.receiveSync({ peerId: 'editor', docId: 'root', syncMessageBase64: garbage })).not.toThrow();
        expect(replaceCrdtDocInLineage).not.toHaveBeenCalled();
    });

    it('handlePeerMessage forwards a crdt-sync message to receiveSync', () => {
        vi.mocked(getCrdtDoc).mockReturnValue(createAmDoc());
        const sync = new AutomergeSync(makePeerManager());

        sync.handlePeerMessage({
            peerId: 'editor',
            message: { type: 'crdt-sync', docId: 'root', data: makeRealSyncMessage() },
        });

        expect(replaceCrdtDocInLineage).toHaveBeenCalledWith(expect.objectContaining({ id: 'root' }));
    });

    it('handlePeerMessage ignores non crdt-sync message types', () => {
        const sync = new AutomergeSync(makePeerManager());

        expect(() =>
            sync.handlePeerMessage({ peerId: 'p2', message: { type: 'peer-leave', peerId: 'p2' } })
        ).not.toThrow();
        expect(replaceCrdtDocInLineage).not.toHaveBeenCalled();
    });

    it('addPeer sends the initial sync for the root doc to the new peer', async () => {
        vi.mocked(getCrdtDoc).mockReturnValue(createAmDoc());
        const peerManager = makePeerManager();
        const sync = new AutomergeSync(peerManager);

        sync.addPeer('p1');

        // Sends are ordered against actual delivery, so they settle on the
        // microtask queue rather than inside addPeer.
        await vi.waitFor(() => {
            expect(peerManager.sendCrdtSync).toHaveBeenCalledWith({
                peerId: 'p1',
                message: { type: 'crdt-sync', docId: 'root', data: expect.any(String) },
            });
        });
    });

    it('addPeer also syncs the branch metadata doc when it exists', async () => {
        vi.mocked(getCrdtDoc).mockReturnValue(createAmDoc());
        vi.mocked(hasCrdtDoc).mockReturnValue(true);
        const peerManager = makePeerManager();
        const sync = new AutomergeSync(peerManager);

        sync.addPeer('p1');

        await vi.waitFor(() => {
            const syncedDocIds = peerManager.sendCrdtSync.mock.calls.map((call: unknown[]) => {
                const [{ message }] = call as [{ message: { docId: string } }];
                return message.docId;
            });
            expect(syncedDocIds).toContain('__branches__');
        });
    });

    it('addPeer syncs branch content docs, skipping ids that are not branch-prefixed', async () => {
        vi.mocked(getCrdtDoc).mockReturnValue(createAmDoc());
        vi.mocked(getCrdtDocIds).mockReturnValue(['branch_a', 'other_doc']);
        const peerManager = makePeerManager();
        const sync = new AutomergeSync(peerManager);

        sync.addPeer('p1');

        await vi.waitFor(() => {
            const syncedDocIds = peerManager.sendCrdtSync.mock.calls.map((call: unknown[]) => {
                const [{ message }] = call as [{ message: { docId: string } }];
                return message.docId;
            });
            expect(syncedDocIds).toContain('branch_a');
        });
        const syncedDocIds = peerManager.sendCrdtSync.mock.calls.map((call: unknown[]) => {
            const [{ message }] = call as [{ message: { docId: string } }];
            return message.docId;
        });
        expect(syncedDocIds).not.toContain('other_doc');
    });

    it('addPeer is a no-op for a doc that does not exist locally yet', () => {
        vi.mocked(getCrdtDoc).mockReturnValue(undefined);
        const peerManager = makePeerManager();
        const sync = new AutomergeSync(peerManager);

        sync.addPeer('p1');

        expect(peerManager.sendCrdtSync).not.toHaveBeenCalled();
    });

    it('removePeer clears state for a peer without throwing, including for an unknown peer', () => {
        vi.mocked(getCrdtDoc).mockReturnValue(createAmDoc());
        const sync = new AutomergeSync(makePeerManager());
        sync.addPeer('p1');

        expect(() => sync.removePeer('p1')).not.toThrow();
        expect(() => sync.removePeer('ghost')).not.toThrow();
    });

    it('a bulk change with no docId hint syncs every connected peer via the full sweep', async () => {
        let changeCb: ((docId?: string) => void) | undefined;
        vi.mocked(subscribeToCrdtChanges).mockImplementation((cb) => {
            changeCb = cb;
            return () => {};
        });
        vi.mocked(getCrdtDoc).mockReturnValue(createAmDoc());
        const peerManager = { getConnectedPeerIds: vi.fn().mockReturnValue(['p2']), sendCrdtSync: vi.fn() };
        const sync = new AutomergeSync(peerManager);
        sync.start();

        changeCb?.(undefined);

        await vi.waitFor(() => {
            expect(peerManager.sendCrdtSync).toHaveBeenCalledWith({
                peerId: 'p2',
                message: expect.objectContaining({ docId: 'root' }),
            });
        });
    });
});
