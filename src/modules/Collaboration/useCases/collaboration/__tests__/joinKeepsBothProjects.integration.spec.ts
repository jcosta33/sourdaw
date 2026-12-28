import {
    type Doc,
    type SyncState,
    change,
    clone,
    decodeSyncMessage,
    generateSyncMessage,
    getAllChanges,
    decodeChange,
    getHeads,
    init,
    initSyncState,
    load,
    receiveSyncMessage,
    save,
} from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    beginBranchSession,
    createCrdtDoc,
    endBranchSession,
    getCrdtDoc,
    hasCrdtDoc,
    mutateCrdtDoc,
    projectBranchSession,
    removeCrdtDoc,
    replaceCrdtDocInLineage,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { transportStore } from '#/modules/Transport/stores';
import { base64ToBytes, bytesToBase64 } from '#/utils/base64';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type PeerMessage } from '../../../models/CollaborationTypes';
import { DOC_ID_ASSET } from '../../../models/SyncChannelConstants';
import { configureSharedProjectOpener } from '../../../ports/sharedProjectOpener';
import { collaborationStore } from '../../../stores/collaborationStore';
import { createPeerSyncMessages } from '../../__tests__/peerSyncHandshake';
import { broadcastPresence } from '../broadcastPresence';
import { createSession } from '../createSession';
import { joinSession } from '../joinSession';
import { leaveSession } from '../leaveSession';
import { sessionRuntimePrimitives } from '../sessionManagement';

/**
 * The joiner runs the real session runtime against the real document
 * repository. The host is a plain Automerge document speaking the real sync
 * protocol. Only the WebRTC transport, audio asset transfer, durable
 * persistence and the project opener are stood in for.
 */
type PeerCallbacks = {
    onMessage: (input: { peerId: string; message: PeerMessage }) => void;
    onConnected: (peerId: string) => void;
};

/** One transport. A delivery queued on it is dropped once its test has closed it. */
type Connection = { callbacks: PeerCallbacks; closed: boolean };

type HostReceiver = (message: PeerMessage, connection: Connection) => void;

const wire = vi.hoisted(() => ({
    connections: [] as Connection[],
    deliverToHost: null as HostReceiver | null,
    sent: [] as PeerMessage[],
    assetMessages: vi.fn(),
    presence: vi.fn(),
}));

vi.mock('../../../repositories/peerConnection', () => ({
    PeerConnectionManager: vi.fn().mockImplementation(function (callbacks: PeerCallbacks) {
        const connection: Connection = { callbacks, closed: false };
        wire.connections.push(connection);
        const send = ({ message }: { peerId: string; message: PeerMessage }): Promise<void> => {
            wire.sent.push(message);
            const deliverToHost = wire.deliverToHost;
            queueMicrotask(() => {
                if (!connection.closed) {
                    deliverToHost!(message, connection);
                }
            });
            return Promise.resolve();
        };
        return {
            closeAll: vi.fn(),
            removePeer: vi.fn(),
            broadcastPresence: wire.presence,
            getConnectedPeerIds: () => ['host-peer'],
            sendCrdtSync: send,
            sendCrdtSyncBuffered: send,
            createPeer: () => ({ acceptOffer: () => Promise.resolve('answer-sdp') }),
        };
    }),
}));

vi.mock('../../assetTransfer', () => ({
    AssetTransfer: vi.fn().mockImplementation(function () {
        return { handleMessage: wire.assetMessages, getAsset: () => undefined, dispose: vi.fn() };
    }),
}));

vi.mock('../../../ports/collaborationAssetOwner', () => ({
    collaborationAssetOwnership: { getOwnerId: () => 'project:shared' },
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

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

const HOST_PROJECT = 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa';
const JOINER_PROJECT = 'bbbbbbbb-bbbb-8bbb-8bbb-bbbbbbbbbbbb';

type Clip = { id: string; assetHash?: string; audioBufferId?: string };
type Root = {
    projectMeta?: { projectId: string; name: string };
    tracks?: { tracks: { id: string; name: string; clips: Clip[] }[] };
};

function createProject(projectId: string, name: string, trackName: string): Doc<Root> {
    return change(init<Root>(), (draft) => {
        draft.projectMeta = { projectId, name };
        draft.tracks = { tracks: [{ id: `track-${trackName}`, name: trackName, clips: [] }] };
    });
}

function addTrack(draft: Root, name: string): void {
    draft.tracks!.tracks.push({ id: `track-${name}`, name, clips: [] });
}

function trackNames(document: Doc<Root>): string[] {
    return (document.tracks?.tracks ?? []).map((track) => track.name).toSorted();
}

function openRoot(): Doc<Root> {
    return getCrdtDoc<Root>('root')!;
}

function publishOpenProject(projectId: string, name: string): void {
    projectStore.set({
        ...structuredClone(defaultProjectStoreState),
        projectId,
        name,
        loading: false,
        initialized: true,
        identityMigrationPending: false,
        dirty: false,
    });
}

/** Make `document` the joiner's open project. */
function openProject(document: Doc<Root>): void {
    removeCrdtDoc('root');
    createCrdtDoc('root');
    replaceCrdtDocInLineage({ id: 'root', doc: clone(document) });
    publishOpenProject(document.projectMeta!.projectId, document.projectMeta!.name);
}

function editOpenProject(changeFn: (draft: Root) => void): void {
    mutateCrdtDoc<Root>({ id: 'root', changeFn });
}

function currentConnection(): Connection {
    return wire.connections.at(-1)!;
}

function fromHost(message: PeerMessage, connection: Connection = currentConnection()): void {
    connection.callbacks.onMessage({ peerId: 'host-peer', message });
}

function createHost(initial: Doc<Root>) {
    let document = initial;
    let syncState: SyncState = initSyncState();
    let answering = true;
    /** Set by the joiner's first message; before it there is nobody to send to. */
    let channel: Connection | null = null;

    function pump(): void {
        const connection = channel;
        if (!answering || !connection) {
            return;
        }
        const [nextSyncState, message] = generateSyncMessage(document, syncState);
        syncState = nextSyncState;
        if (message) {
            const data = bytesToBase64(message);
            queueMicrotask(() => {
                if (!connection.closed) {
                    fromHost({ type: 'crdt-sync', docId: 'root', data }, connection);
                }
            });
        }
    }

    function receive(message: PeerMessage, connection: Connection): void {
        channel = connection;
        if (message.type !== 'crdt-sync' || message.docId !== 'root') {
            return;
        }
        [document, syncState] = receiveSyncMessage(clone(document), syncState, base64ToBytes(message.data));
        pump();
    }

    wire.deliverToHost = receive;

    return {
        get document(): Doc<Root> {
            return document;
        },
        edit(changeFn: (draft: Root) => void): void {
            document = change(document, changeFn);
            pump();
        },
        /** Sync a second joiner with the host until both are quiet, and return its document. */
        exchangeWith(peer: Doc<Root>): Doc<Root> {
            let other = peer;
            let toPeerState: SyncState = initSyncState();
            let fromPeerState: SyncState = initSyncState();
            for (let round = 0; round < 8; round++) {
                const [nextToPeerState, toPeer] = generateSyncMessage(document, toPeerState);
                toPeerState = nextToPeerState;
                if (toPeer) {
                    [other, fromPeerState] = receiveSyncMessage(other, fromPeerState, toPeer);
                }
                const [nextFromPeerState, toHost] = generateSyncMessage(other, fromPeerState);
                fromPeerState = nextFromPeerState;
                if (toHost) {
                    [document, toPeerState] = receiveSyncMessage(document, toPeerState, toHost);
                }
                if (!toPeer && !toHost) {
                    break;
                }
            }
            pump();
            return other;
        },
        hold(): void {
            answering = false;
        },
        resume(): void {
            answering = true;
            pump();
        },
    };
}

type OpenOutcome = 'opened' | 'opened-without-saving' | 'stayed' | 'failed';

const opener = {
    outcome: 'opened' as OpenOutcome,
    gate: null as Promise<void> | null,
    /** Holds the answer back once the switch has happened. */
    returnGate: null as Promise<void> | null,
    /** The production opener consults caller disposal after the switch too. */
    shouldContinueAfterSwitch: null as (() => boolean) | null,
    open: vi.fn(
        async ({
            document,
            shouldContinue,
        }: {
            document: Uint8Array;
            shouldContinue: () => boolean;
        }): Promise<OpenOutcome | 'superseded'> => {
            await opener.gate;
            if (!shouldContinue()) {
                return 'superseded';
            }
            if (opener.outcome === 'opened' || opener.outcome === 'opened-without-saving') {
                const shared = load<Root>(document);
                replaceCrdtDocInLineage({ id: 'root', doc: shared });
                publishOpenProject(shared.projectMeta!.projectId, shared.projectMeta!.name);
            }
            opener.shouldContinueAfterSwitch = shouldContinue;
            await opener.returnGate;
            // The switch already committed. The real opener finishes hydration
            // even when the join it was serving is no longer current.
            shouldContinue();
            return opener.outcome;
        }
    ),
};

async function join(): Promise<void> {
    const offer = {
        type: 'offer',
        peerId: 'host-peer',
        name: 'Host',
        sessionId: 'session-1',
        sdp: 'offer-sdp',
        pendingPeerId: 'joiner-1',
    };
    await joinSession(btoa(JSON.stringify(offer)), 'Alice');
}

async function connect(): Promise<void> {
    await join();
    currentConnection().callbacks.onConnected('host-peer');
}

async function untilLive(): Promise<void> {
    await vi.waitFor(() => expect(collaborationStore.value?.connectionStatus).toBe('connected'));
}

/** The hashes of every change in the joiner's own project, as sync messages name them. */
function changeHashes(document: Doc<Root>): string[] {
    return getAllChanges(document).map((bytes) => decodeChange(bytes).hash);
}

function headsNamedToTheHost(): string[] {
    return wire.sent.flatMap((message) => {
        if (message.type === 'crdt-sync' && message.docId === 'root') {
            return decodeSyncMessage(base64ToBytes(message.data)).heads.map(String);
        }
        return [];
    });
}

describe('joining with a project already open', () => {
    let hostProject: Doc<Root>;
    let joinerProject: Doc<Root>;

    beforeEach(() => {
        vi.clearAllMocks();
        sessionRuntimePrimitives.state.openedSharedProject = null;
        wire.sent.length = 0;
        wire.connections.length = 0;
        wire.deliverToHost = null;
        opener.outcome = 'opened';
        opener.gate = null;
        opener.returnGate = null;
        opener.shouldContinueAfterSwitch = null;
        configureSharedProjectOpener({ openSharedProject: opener.open });
        hostProject = createProject(HOST_PROJECT, 'Night Drive', 'HostDrums');
        joinerProject = createProject(JOINER_PROJECT, 'My Song', 'MyBass');
        openProject(joinerProject);
    });

    afterEach(async () => {
        await leaveSession({ announceKeptProject: false });
        sessionRuntimePrimitives.state.openedSharedProject = null;
        for (const connection of wire.connections) {
            connection.closed = true;
        }
        wire.deliverToHost = null;
        removeCrdtDoc('root');
        removeCrdtDoc('__branches__');
    });

    it('opens an unrelated project without giving the host anything of the open one', async () => {
        const host = createHost(clone(hostProject));
        const hostBytes = save(host.document);

        await connect();
        await untilLive();

        expect(opener.open).toHaveBeenCalledTimes(1);
        expect(trackNames(openRoot())).toEqual(['HostDrums']);
        expect(save(host.document)).toEqual(hostBytes);
        expect(headsNamedToTheHost().filter((head) => changeHashes(joinerProject).includes(head))).toEqual([]);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'You are now in "Night Drive". Your own project was saved and is in Recent.',
            'info'
        );
    });

    it('starts the playhead broadcast at go-live and not while receiving', async () => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
        const host = createHost(clone(hostProject));
        host.hold();
        await connect();

        vi.advanceTimersByTime(1000);
        expect(wire.presence).not.toHaveBeenCalled();

        host.resume();
        await untilLive();
        vi.advanceTimersByTime(1000);

        expect(wire.presence).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'presence', data: expect.objectContaining({ peerId: 'joiner-1' }) })
        );
        vi.useRealTimers();
    });

    it('does not start the playhead broadcast when the host leaves during go-live', async () => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
        const host = createHost(clone(hostProject));
        const branchSession = await beginBranchSession();
        const starting = Promise.withResolvers<void>();
        vi.mocked(beginBranchSession).mockClear();
        vi.mocked(beginBranchSession).mockImplementationOnce(async () => {
            await starting.promise;
            return branchSession;
        });
        await connect();
        await vi.waitFor(() => expect(beginBranchSession).toHaveBeenCalled());

        fromHost({ type: 'peer-leave', peerId: 'host-peer' });
        starting.resolve();
        await vi.waitFor(() => expect(collaborationStore.value?.error).toMatch(/session host disconnected/));
        vi.advanceTimersByTime(1000);

        expect(wire.presence).not.toHaveBeenCalled();
        vi.useRealTimers();
    });

    it('says where the own project is after leaving a session that opened another one', async () => {
        createHost(clone(hostProject));
        await connect();
        await untilLive();
        vi.mocked(notifyUser).mockClear();

        await leaveSession();

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'You left the session. "Night Drive" is still open here. Your own project is in Recent.',
            'info'
        );
    });

    it('keeps the own-project notice when a second join resumes the switched project', async () => {
        createHost(clone(hostProject));
        await connect();
        await untilLive();
        await connect();
        await untilLive();
        vi.mocked(notifyUser).mockClear();

        await leaveSession();

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'You left the session. "Night Drive" is still open here. Your own project is in Recent.',
            'info'
        );
    });

    /** Join an unrelated host and stop once the open project is the host's, with the opener yet to answer. */
    async function switchWithoutAnswering(): Promise<{ answer: () => void }> {
        const returning = Promise.withResolvers<void>();
        opener.returnGate = returning.promise;
        await connect();
        await vi.waitFor(() => expect(trackNames(openRoot())).toEqual(['HostDrums']));
        return { answer: () => returning.resolve() };
    }

    const entered = 'You are now in "Night Drive". Your own project was saved and is in Recent.';

    it('names the shared project once when the user leaves after the switch', async () => {
        const host = createHost(clone(hostProject));
        const hostBytes = save(host.document);
        const { answer } = await switchWithoutAnswering();

        await leaveSession();
        answer();

        await vi.waitFor(() => expect(notifyUser).toHaveBeenCalled());
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(entered, 'info');
        expect(collaborationStore.value?.isEnabled).toBe(false);
        expect(sessionRuntimePrimitives.state.openedSharedProject).toBeNull();
        expect(save(host.document)).toEqual(hostBytes);
        expect(headsNamedToTheHost().filter((head) => changeHashes(joinerProject).includes(head))).toEqual([]);
    });

    it('does not carry a late switch report into a later host session', async () => {
        createHost(clone(hostProject));
        const { answer } = await switchWithoutAnswering();

        await leaveSession();
        answer();
        await vi.waitFor(() => expect(notifyUser).toHaveBeenCalledWith(entered, 'info'));
        expect(sessionRuntimePrimitives.state.openedSharedProject).toBeNull();

        await createSession('Alice');
        expect(sessionRuntimePrimitives.state.openedSharedProject).toBeNull();
        vi.mocked(notifyUser).mockClear();
        await leaveSession();

        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('names the shared project once when a second join starts after the switch', async () => {
        createHost(clone(hostProject));
        const { answer } = await switchWithoutAnswering();

        await join();
        answer();

        await vi.waitFor(() => expect(notifyUser).toHaveBeenCalled());
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(entered, 'info');
    });

    it('keeps the own-project notice when a second join starts before the first reports the switch', async () => {
        createHost(clone(hostProject));
        const { answer } = await switchWithoutAnswering();

        await join();
        currentConnection().callbacks.onConnected('host-peer');
        answer();
        await untilLive();
        await vi.waitFor(() => expect(notifyUser).toHaveBeenCalledWith(entered, 'info'));
        vi.mocked(notifyUser).mockClear();

        await leaveSession();

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'You left the session. "Night Drive" is still open here. Your own project is in Recent.',
            'info'
        );
    });

    it('keeps the own-project notice when a superseding join starts during the next join cleanup', async () => {
        createHost(clone(hostProject));
        await connect();
        await untilLive();
        const restoring = Promise.withResolvers<void>();
        vi.mocked(endBranchSession).mockImplementationOnce(async () => {
            await restoring.promise;
            return 'restored';
        });

        const second = join();
        await vi.waitFor(() => expect(endBranchSession).toHaveBeenCalled());
        const third = join();
        restoring.resolve();
        await expect(second).rejects.toThrow('Join attempt was superseded');
        await third;
        currentConnection().callbacks.onConnected('host-peer');
        await untilLive();
        vi.mocked(notifyUser).mockClear();

        await leaveSession();

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'You left the session. "Night Drive" is still open here. Your own project is in Recent.',
            'info'
        );
    });

    it('finishes opening before ending when the host leaves during opening', async () => {
        createHost(clone(hostProject));
        const { answer } = await switchWithoutAnswering();

        fromHost({ type: 'peer-leave', peerId: 'host-peer' });
        expect(opener.shouldContinueAfterSwitch?.()).toBe(false);
        expect(collaborationStore.value).toMatchObject({
            isEnabled: true,
            connectionStatus: 'connecting',
            error: null,
        });

        answer();
        const message = 'Could not join: the connection to the host was lost.';
        await vi.waitFor(() => expect(collaborationStore.value?.error).toBe(message));
        expect(collaborationStore.value).toMatchObject({ isEnabled: false, connectionStatus: 'error' });
        expect(trackNames(openRoot())).toEqual(['HostDrums']);
        expect(notifyUser).toHaveBeenCalledWith(entered, 'info');
        expect(notifyUser).toHaveBeenCalledWith(message, 'error');
        expect(notifyUser).toHaveBeenCalledTimes(2);
    });

    it('keeps a second join waiting while the first opener is still hydrating the switch', async () => {
        createHost(clone(hostProject));
        const { answer } = await switchWithoutAnswering();
        await join();
        expect(opener.shouldContinueAfterSwitch?.()).toBe(false);
        const receiver = sessionRuntimePrimitives.captureOwner()!.receiver!;
        // Sends capture this hook and call it from a queued microtask. Keep it
        // callable while isolating the receiver from the network; the receiver
        // is still holding the host root and has sent no joiner project content.
        wire.deliverToHost = () => undefined;
        receiver.hostConnected('host-peer');
        for (const data of createPeerSyncMessages({ remote: hostProject, local: init<Root>() })) {
            receiver.receive({ peerId: 'host-peer', message: { type: 'crdt-sync', docId: 'root', data } });
        }
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(sessionRuntimePrimitives.state.automergeSync).toBeNull();
        expect(collaborationStore.value?.connectionStatus).not.toBe('connected');

        answer();
        await untilLive();

        expect(opener.open).toHaveBeenCalledTimes(1);
        expect(trackNames(openRoot())).toEqual(['HostDrums']);
    });

    it('keeps a second join going when the first one stops after it started', async () => {
        createHost(clone(hostProject));
        const switching = Promise.withResolvers<void>();
        opener.gate = switching.promise;
        await connect();
        await vi.waitFor(() => expect(opener.open).toHaveBeenCalledTimes(1));

        await join();
        switching.resolve();
        // The first join was already awaiting this answer, so it has queued its
        // end by now; the empty step below runs only after that end has.
        await expect(opener.open.mock.results[0]!.value).resolves.toBe('superseded');
        await sessionRuntimePrimitives.runLifecycle(() => Promise.resolve());

        expect(collaborationStore.value).toMatchObject({
            isEnabled: true,
            sessionId: 'session-1',
            connectionStatus: 'connecting',
            error: null,
        });

        currentConnection().callbacks.onConnected('host-peer');
        await untilLive();

        expect(collaborationStore.value).toMatchObject({ isEnabled: true, connectionStatus: 'connected', error: null });
        expect(trackNames(openRoot())).toEqual(['HostDrums']);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(entered, 'info');
    });

    it('reports both the switch and the failure when the session cannot start', async () => {
        createHost(clone(hostProject));
        vi.mocked(setupProjectionBridge).mockImplementationOnce(() => {
            throw new Error('projection bridge failed');
        });

        await connect();

        const failure = 'Could not join: the session could not be started.';
        await vi.waitFor(() => expect(notifyUser).toHaveBeenCalledWith(failure, 'error'));
        expect(notifyUser).toHaveBeenCalledWith(entered, 'info');
        expect(notifyUser).toHaveBeenCalledTimes(2);
        expect(collaborationStore.value).toMatchObject({ isEnabled: false, error: failure });
    });

    it('finishes going live, with what the host sent, when the host leaves during go-live', async () => {
        const host = createHost(clone(hostProject));
        const branchSession = await beginBranchSession();
        const starting = Promise.withResolvers<void>();
        vi.mocked(beginBranchSession).mockClear();
        vi.mocked(beginBranchSession).mockImplementationOnce(async () => {
            await starting.promise;
            return branchSession;
        });
        await connect();
        await vi.waitFor(() => expect(beginBranchSession).toHaveBeenCalled());

        host.edit((draft) => addTrack(draft, 'HostLate'));
        await Promise.resolve();
        fromHost({ type: 'peer-leave', peerId: 'host-peer' });
        starting.resolve();

        await vi.waitFor(() => expect(trackNames(openRoot())).toEqual(['HostDrums', 'HostLate']));
        expect(collaborationStore.value).toMatchObject({
            isEnabled: true,
            connectionStatus: 'disconnected',
            peers: [],
        });
        expect(collaborationStore.value?.error).toMatch(/session host disconnected/);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(entered, 'info');
    });

    it('sends no cursor while receiving, and sends it once live', async () => {
        const host = createHost(clone(hostProject));
        host.hold();
        await connect();

        broadcastPresence({ cursorBeat: 4, cursorTrackId: 'track-MyBass' });
        expect(wire.presence).not.toHaveBeenCalled();

        host.resume();
        await untilLive();
        broadcastPresence({ cursorBeat: 8, cursorTrackId: 'track-HostDrums' });

        expect(wire.presence).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ cursorBeat: 8 }) })
        );
    });

    it('claims no saved copy, on joining or leaving, when the own project was left unsaved', async () => {
        createHost(clone(hostProject));
        opener.outcome = 'opened-without-saving';
        await connect();
        await untilLive();

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith('You are now in "Night Drive".', 'info');
        vi.mocked(notifyUser).mockClear();

        await leaveSession();

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'You left the session. "Night Drive" is still open here.',
            'info'
        );
    });

    it('leaves no opened-project notice when the opener stays in the current project', async () => {
        createHost(clone(hostProject));
        opener.outcome = 'stayed';
        await connect();
        await vi.waitFor(() => expect(collaborationStore.value?.isEnabled).toBe(false));

        expect(sessionRuntimePrimitives.state.openedSharedProject).toBeNull();
    });

    it('clears a leftover opened-project fact when there is no session to leave', async () => {
        sessionRuntimePrimitives.state.openedSharedProject = { ownProjectSaved: true };

        await leaveSession({ announceKeptProject: false });

        expect(sessionRuntimePrimitives.state.openedSharedProject).toBeNull();
    });

    it('clears a leftover opened-project fact when a host session starts without a session owner', async () => {
        createHost(clone(hostProject));
        sessionRuntimePrimitives.state.openedSharedProject = { ownProjectSaved: true };

        await createSession('Alice');

        expect(sessionRuntimePrimitives.state.openedSharedProject).toBeNull();
    });

    it('does not carry a failed invite into a later host session', async () => {
        createHost(clone(hostProject));
        await connect();
        await untilLive();

        await expect(joinSession('', 'Alice')).rejects.toThrow('Invite string is empty');

        expect(sessionRuntimePrimitives.state.openedSharedProject).toBeNull();
        await createSession('Alice');
        expect(sessionRuntimePrimitives.state.openedSharedProject).toBeNull();
        vi.mocked(notifyUser).mockClear();
        await leaveSession();

        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('opens a project that shares a first change but has another project ID', async () => {
        const sibling = change(clone(joinerProject), (draft) => {
            draft.projectMeta!.projectId = HOST_PROJECT;
        });
        const host = createHost(sibling);
        const hostHeads = getHeads(host.document);

        await connect();
        await untilLive();

        expect(opener.open).toHaveBeenCalledTimes(1);
        expect(getHeads(host.document)).toEqual(hostHeads);
    });

    it('opens a separately created project that carries the same project ID', async () => {
        const host = createHost(createProject(JOINER_PROJECT, 'Night Drive', 'HostDrums'));
        const hostBytes = save(host.document);

        await connect();
        await untilLive();

        expect(opener.open).toHaveBeenCalledTimes(1);
        expect(trackNames(openRoot())).toEqual(['HostDrums']);
        expect(save(host.document)).toEqual(hostBytes);
        expect(headsNamedToTheHost().filter((head) => changeHashes(joinerProject).includes(head))).toEqual([]);
    });

    it('does not go live when the opener leaves another document open', async () => {
        const host = createHost(clone(hostProject));
        const hostHeads = getHeads(host.document);
        const heads = getHeads(openRoot());
        opener.open.mockResolvedValueOnce('opened');

        await connect();

        const message = 'Could not open the shared project.';
        await vi.waitFor(() => expect(collaborationStore.value?.error).toBe(message));
        expect(collaborationStore.value).toMatchObject({ isEnabled: false, connectionStatus: 'error' });
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(message, 'error');
        expect(getHeads(openRoot())).toEqual(heads);
        expect(getHeads(host.document)).toEqual(hostHeads);
    });

    it('does not go live when the opened project has the received origins but another ID', async () => {
        const host = createHost(clone(hostProject));
        const hostHeads = getHeads(host.document);
        const sibling = change(clone(hostProject), (draft) => {
            draft.projectMeta!.projectId = JOINER_PROJECT;
        });
        opener.open.mockImplementationOnce(async () => {
            replaceCrdtDocInLineage({ id: 'root', doc: sibling });
            publishOpenProject(sibling.projectMeta!.projectId, sibling.projectMeta!.name);
            return 'opened';
        });

        await connect();

        const message = 'Could not open the shared project.';
        await vi.waitFor(() => expect(collaborationStore.value?.error).toBe(message));
        expect(collaborationStore.value).toMatchObject({ isEnabled: false, connectionStatus: 'error' });
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(message, 'error');
        expect(getHeads(openRoot())).toEqual(getHeads(sibling));
        expect(getHeads(host.document)).toEqual(hostHeads);
    });

    it('keeps the guest document and says why when the host root adopted is unrelated', async () => {
        createHost(clone(joinerProject));
        await connect();
        await untilLive();
        const heads = getHeads(openRoot());

        sessionRuntimePrimitives.state.automergeSync!.adoptPeer({
            peerId: 'host-peer',
            syncState: initSyncState(),
            receivedRoot: hostProject,
        });

        // The delivery waits for any persistence the join itself still holds.
        await vi.waitFor(() =>
            expect(collaborationStore.value).toMatchObject({
                connectionStatus: 'disconnected',
                error: 'Could not join: the host has a different project open. Your project was not changed.',
                peers: [],
            })
        );
        expect(getHeads(openRoot())).toEqual(heads);
        expect(trackNames(openRoot())).toEqual(['MyBass']);
    });

    it('merges the offline edits of both sides when rejoining one project', async () => {
        const host = createHost(clone(joinerProject));
        host.edit((draft) => addTrack(draft, 'HostKeys'));
        editOpenProject((draft) => addTrack(draft, 'MyLead'));

        await connect();
        await untilLive();

        await vi.waitFor(() => expect(trackNames(host.document)).toEqual(['HostKeys', 'MyBass', 'MyLead']));
        expect(trackNames(openRoot())).toEqual(['HostKeys', 'MyBass', 'MyLead']);
        expect(opener.open).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('keeps a take that was being recorded while rejoining, and dispatches an incoming asset message', async () => {
        const host = createHost(clone(joinerProject));
        const recording = { ...transportStore.value!, isRecording: true };
        transportStore.set(recording);
        editOpenProject((draft) => {
            draft.tracks!.tracks[0]!.clips.push({ id: 'take', assetHash: 'hash-take', audioBufferId: 'buffer-take' });
        });

        await connect();
        await untilLive();

        await vi.waitFor(() => expect(host.document.tracks?.tracks[0]?.clips[0]?.assetHash).toBe('hash-take'));
        expect(openRoot().tracks?.tracks[0]?.clips.map((clip) => clip.id)).toEqual(['take']);
        expect(transportStore.value?.isRecording).toBe(true);
        const request: PeerMessage = { type: 'crdt-sync', docId: DOC_ID_ASSET, data: 'ZGF0YQ==' };
        fromHost(request);
        expect(wire.assetMessages).toHaveBeenCalledExactlyOnceWith('host-peer', request);
        transportStore.set({ ...recording, isRecording: false });
    });

    it('keeps edits made during the switch, and the messages for other documents', async () => {
        const host = createHost(clone(hostProject));
        const switching = Promise.withResolvers<void>();
        opener.gate = switching.promise;
        await connect();
        await vi.waitFor(() => expect(opener.open).toHaveBeenCalledTimes(1));

        host.edit((draft) => addTrack(draft, 'HostLate'));
        const assetOffer: PeerMessage = { type: 'crdt-sync', docId: DOC_ID_ASSET, data: 'ZGF0YQ==' };
        fromHost(assetOffer);
        expect(wire.assetMessages).not.toHaveBeenCalled();
        switching.resolve();
        await untilLive();

        await vi.waitFor(() => expect(trackNames(openRoot())).toEqual(['HostDrums', 'HostLate']));
        expect(wire.assetMessages).toHaveBeenCalledExactlyOnceWith('host-peer', assetOffer);
    });

    it('applies branch messages that arrived while receiving once it is live', async () => {
        const host = createHost(clone(hostProject));
        host.hold();
        await connect();
        type Branches = { branches: { branchId: string }[] };
        const branches = change(init<Branches>(), (draft) => {
            draft.branches = [{ branchId: 'main' }, { branchId: 'idea' }];
        });
        for (const data of createPeerSyncMessages({ remote: branches, local: init() })) {
            fromHost({ type: 'crdt-sync', docId: '__branches__', data });
        }
        expect(hasCrdtDoc('__branches__')).toBe(false);

        host.resume();
        await untilLive();

        await vi.waitFor(() =>
            expect(getCrdtDoc<Branches>('__branches__')?.branches).toEqual([{ branchId: 'main' }, { branchId: 'idea' }])
        );
        expect(projectBranchSession).toHaveBeenCalled();
    });

    it('sends its edit to the host and takes in one the host got from another peer', async () => {
        const host = createHost(clone(hostProject));
        await connect();
        await untilLive();
        let otherJoiner = host.exchangeWith(init<Root>());

        editOpenProject((draft) => addTrack(draft, 'MyLead'));
        await vi.waitFor(() => expect(trackNames(host.document)).toEqual(['HostDrums', 'MyLead']));
        otherJoiner = host.exchangeWith(change(otherJoiner, (draft) => addTrack(draft, 'OtherPad')));

        const everyone = ['HostDrums', 'MyLead', 'OtherPad'];
        expect(trackNames(host.document)).toEqual(everyone);
        expect(trackNames(otherJoiner)).toEqual(everyone);
        await vi.waitFor(() => expect(trackNames(openRoot())).toEqual(everyone));
    });

    it('rejoins a restarted host as the same project', async () => {
        const first = createHost(clone(hostProject));
        await connect();
        await untilLive();
        const stored = save(first.document);
        await leaveSession({ announceKeptProject: false });
        opener.open.mockClear();

        editOpenProject((draft) => addTrack(draft, 'MyOffline'));
        const restarted = createHost(load<Root>(stored));
        restarted.edit((draft) => addTrack(draft, 'HostOffline'));
        await connect();
        await untilLive();

        const merged = ['HostDrums', 'HostOffline', 'MyOffline'];
        await vi.waitFor(() => expect(trackNames(restarted.document)).toEqual(merged));
        expect(trackNames(openRoot())).toEqual(merged);
        expect(opener.open).not.toHaveBeenCalled();
    });

    it.each([
        { outcome: 'stayed' as const, status: 'disconnected', error: null },
        { outcome: 'failed' as const, status: 'error', error: 'Could not open the shared project.' },
    ])('leaves the open project alone when opening answers $outcome', async ({ outcome, status, error }) => {
        createHost(clone(hostProject));
        opener.outcome = outcome;
        const heads = getHeads(openRoot());

        await connect();

        await vi.waitFor(() => expect(collaborationStore.value?.connectionStatus).toBe(status));
        expect(collaborationStore.value).toMatchObject({ isEnabled: false, error });
        expect(getHeads(openRoot())).toEqual(heads);
        // The opener reports its own failures.
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('leaves the open project alone when the host goes away while it is being received', async () => {
        const host = createHost(clone(hostProject));
        host.hold();
        const heads = getHeads(openRoot());
        await connect();

        fromHost({ type: 'peer-leave', peerId: 'host-peer' });

        const message = 'Could not join: the connection to the host was lost. Your project was not changed.';
        await vi.waitFor(() => expect(collaborationStore.value?.error).toBe(message));
        expect(getHeads(openRoot())).toEqual(heads);
        expect(opener.open).not.toHaveBeenCalled();
    });

    it('leaves the open project alone when the user leaves while receiving', async () => {
        const host = createHost(clone(hostProject));
        host.hold();
        const heads = getHeads(openRoot());
        await connect();

        await leaveSession();
        host.resume();
        await Promise.resolve();

        expect(collaborationStore.value?.isEnabled).toBe(false);
        expect(getHeads(openRoot())).toEqual(heads);
        expect(opener.open).not.toHaveBeenCalled();
    });
});
