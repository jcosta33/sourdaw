import {
    type Doc,
    type SyncState,
    applyChanges,
    change,
    clone,
    decodeChange,
    decodeSyncMessage,
    encodeSyncMessage,
    generateSyncMessage,
    getAllChanges,
    getHeads,
    getMissingDeps,
    hasHeads,
    init,
    initSyncState,
    load,
    merge,
    receiveSyncMessage,
    save,
} from '@automerge/automerge';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    beginBranchSession,
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    removeCrdtDoc,
    replaceCrdtDocInLineage,
    subscribeToCrdtChanges,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { base64ToBytes, bytesToBase64 } from '#/utils/base64';

import { type PeerMessage } from '../../../models/CollaborationTypes';
import { collaborationStore } from '../../../stores/collaborationStore';
import { AutomergeSync } from '../../automergeSync';
import { peerSyncChannel } from '../../peerSyncChannel';
import { createSession } from '../createSession';
import { joinSession } from '../joinSession';
import { leaveSession } from '../leaveSession';

/**
 * A rejoin where the joiner's first live sync message leaves out one of its own
 * changes because the host's Bloom filter appears to hold it. The later changes
 * then arrive waiting for it. If the receiver drops them, a musician who rejoins
 * loses offline work for good on the other side (here a clip and its note), with
 * no warning, while the two sides go on exchanging messages without end.
 *
 * Nothing about the filter is stood in for: actors and times are fixed, so every
 * change hash is the same on each run, and offline edits are searched until the
 * real protocol gives that false positive. The first cases run the real session
 * runtime against a plain Automerge peer. The rest drive the real AutomergeSync
 * alone, so that a connection can be stopped while changes wait; there the side
 * under test treats the sender as a joiner (it is the host) or as the host (it
 * is the joiner).
 */
type PeerCallbacks = {
    onMessage: (input: { peerId: string; message: PeerMessage }) => void;
    onConnected: (peerId: string) => void;
};

/** One transport. A delivery queued on it is dropped once its test has closed it. */
type Connection = { callbacks: PeerCallbacks; closed: boolean };

type RemoteReceiver = (message: PeerMessage, connection: Connection) => void;

type Side = 'under test' | 'remote';

/** One root sync message, in the order the two sides sent them. */
type TraceLine = { sender: Side; payload: Uint8Array; receiverHoldsWithheld: 'yes' | 'no' | 'not delivered' };

const wire = vi.hoisted(() => ({
    connections: [] as Connection[],
    deliverToRemote: null as RemoteReceiver | null,
    /** What the side under test sent. */
    sent: [] as PeerMessage[],
    remotePeerId: 'host-peer',
    trace: [] as TraceLine[],
    receiverHoldsWithheld: null as ((sender: Side) => boolean) | null,
}));

/**
 * Deliver on a macrotask, so an exchange that never ends cannot starve the
 * timers that stop it. Past `MESSAGE_BOUND` root messages nothing is delivered.
 */
function post(sender: Side, message: PeerMessage, connection: Connection, deliver: () => void): void {
    const payload = rootPayload(message);
    let line: TraceLine | null = null;
    if (payload) {
        line = { sender, payload, receiverHoldsWithheld: 'not delivered' };
        wire.trace.push(line);
        if (wire.trace.length > MESSAGE_BOUND) {
            return;
        }
    }
    setTimeout(() => {
        if (connection.closed) {
            return;
        }
        deliver();
        // Read a turn later, once an accepted message has been published.
        setTimeout(() => {
            if (line && !connection.closed && wire.receiverHoldsWithheld) {
                line.receiverHoldsWithheld = wire.receiverHoldsWithheld(sender) ? 'yes' : 'no';
            }
        }, 0);
    }, 0);
}

vi.mock('../../../repositories/peerConnection', () => ({
    PeerConnectionManager: vi.fn().mockImplementation(function (callbacks: PeerCallbacks) {
        const connection: Connection = { callbacks, closed: false };
        wire.connections.push(connection);
        const send = ({ message }: { peerId: string; message: PeerMessage }): Promise<void> => {
            wire.sent.push(message);
            const deliverToRemote = wire.deliverToRemote;
            post('under test', message, connection, () => deliverToRemote?.(message, connection));
            return Promise.resolve();
        };
        return {
            closeAll: vi.fn(),
            removePeer: vi.fn(),
            broadcastPresence: vi.fn(),
            broadcastCrdtSync: vi.fn(),
            getConnectedPeerIds: () => [wire.remotePeerId],
            sendCrdtSync: send,
            sendCrdtSyncBuffered: send,
            createPeer: () => ({ acceptOffer: () => Promise.resolve('answer-sdp') }),
        };
    }),
}));

vi.mock('../../assetTransfer', () => ({
    AssetTransfer: vi.fn().mockImplementation(function () {
        return { handleMessage: vi.fn(), getAsset: () => undefined, dispose: vi.fn() };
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

const PROJECT_ID = 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa';
const PROJECT_NAME = 'Night Drive';
const BASE_ACTOR = 'aa'.repeat(16);
const HOST_ACTOR = 'bb'.repeat(16);
const JOINER_ACTOR = 'cc'.repeat(16);
const SEARCH_BOUND = 4000;
const SEARCH_TIME_MS = 10_000;
const WAIT = { timeout: 5000 };
/** Far above what a completing exchange needs; a ping-pong exceeds it. */
const MESSAGE_BOUND = 20;

type Note = { id: string; pitch: number; startBeat: number; duration: number; velocity: number };
type Root = {
    projectMeta: { projectId: string; name: string };
    tracks: { tracks: { id: string; name: string; clips: { id: string }[] }[] };
    midi: { notesByClipId: Record<string, Note[]> };
};

type OfflineShape = 'three commits, the first withheld' | 'one commit, withheld';

const SHAPES: OfflineShape[] = ['three commits, the first withheld', 'one commit, withheld'];

function note(id: string): Note {
    return { id, pitch: 60, startBeat: 0, duration: 1, velocity: 100 };
}

function baseProject(): Doc<Root> {
    return change(init<Root>({ actor: BASE_ACTOR }), { time: 0 }, (draft) => {
        draft.projectMeta = { projectId: PROJECT_ID, name: PROJECT_NAME };
        draft.tracks = { tracks: [{ id: 'track-base', name: 'Base', clips: [{ id: 'clip-base' }] }] };
        draft.midi = { notesByClipId: { 'clip-base': [note('note-base')] } };
    });
}

/** Add a track, a clip on it and one note, as three commits. */
function addThreeCommits(document: Doc<Root>, owner: string, time: number): Doc<Root> {
    const withTrack = change(document, { time }, (draft) => {
        draft.tracks.tracks.push({ id: `track-${owner}`, name: owner, clips: [] });
    });
    const withClip = change(withTrack, { time }, (draft) => {
        draft.tracks.tracks.find((track) => track.id === `track-${owner}`)!.clips.push({ id: `clip-${owner}` });
    });
    return change(withClip, { time }, (draft) => {
        draft.midi.notesByClipId[`clip-${owner}`] = [note(`note-${owner}`)];
    });
}

function addOneCommit(document: Doc<Root>, owner: string, time: number): Doc<Root> {
    return change(document, { time }, (draft) => {
        draft.midi.notesByClipId[`clip-${owner}`] = [note(`note-${owner}`)];
    });
}

function changeHashes(document: Doc<Root>): string[] {
    return getAllChanges(document).map((bytes) => decodeChange(bytes).hash);
}

/** The changes the joiner made offline, oldest first. */
function offlineChanges(joiner: Doc<Root>): string[] {
    return changeHashes(joiner).slice(changeHashes(baseProject()).length);
}

type Withheld = 'nothing' | 'the first change only' | 'every change';

/**
 * What a first live message leaves out, judged by what it does to a host. A
 * message bundles its changes, so they are not read out of it. The receiver
 * queues a change whose dependency is missing: it asks for that dependency, and
 * supplying it alone applies what was queued.
 */
function withheldBy(message: Uint8Array, joiner: Doc<Root>, host: Doc<Root>, hostState: SyncState): Withheld {
    const [first, ...later] = offlineChanges(joiner);
    const [received, receivedState] = receiveSyncMessage(clone(host), hostState, message);
    const held = changeHashes(received);

    if (held.includes(first!)) {
        // Each later change depends only on the one before it.
        if (!later.every((hash) => held.includes(hash))) {
            throw new Error('A later change was withheld on its own');
        }
        return 'nothing';
    }

    if (later.some((hash) => held.includes(hash))) {
        throw new Error('A change was applied without the change it depends on');
    }
    const [, reply] = generateSyncMessage(received, receivedState);
    const need = reply ? decodeSyncMessage(reply).need : [];
    const firstBytes = getAllChanges(joiner).find((bytes) => decodeChange(bytes).hash === first)!;
    // `received` still holds the queued changes, so it is not cloned here.
    const [supplied] = applyChanges(received, [firstBytes]);
    const completed = changeHashes(supplied);
    const queued = later.filter((hash) => completed.includes(hash));

    if (queued.length === 0 && later.length > 0) {
        return 'every change';
    }
    if (queued.length !== later.length) {
        throw new Error('A later change was withheld on its own');
    }
    if (!need.includes(first!)) {
        throw new Error('The host did not ask for the withheld change');
    }
    return 'the first change only';
}

/**
 * The exchange a rejoin makes, on plain documents: the joiner receives into an
 * empty document until both are quiet, merges, and makes its first live message.
 */
function rehearseFirstLiveMessage(host: Doc<Root>, own: Doc<Root>) {
    let hostDocument = clone(host);
    let hostState: SyncState = initSyncState();
    let holding: Doc<Root> = init<Root>();
    let holdingState: SyncState = initSyncState();

    for (let round = 0; round < 8; round++) {
        const [nextHoldingState, toHost] = generateSyncMessage(holding, holdingState);
        holdingState = nextHoldingState;
        if (toHost) {
            [hostDocument, hostState] = receiveSyncMessage(hostDocument, hostState, toHost);
        }
        const [nextHostState, toHolding] = generateSyncMessage(hostDocument, hostState);
        hostState = nextHostState;
        if (!toHolding) {
            break;
        }
        [holding, holdingState] = receiveSyncMessage(holding, holdingState, toHolding);
    }

    const [, firstLive] = generateSyncMessage(merge(clone(own), holding), holdingState);
    if (!firstLive) {
        throw new Error('The merged document had nothing to say');
    }
    return { message: firstLive, hostDocument, hostState };
}

type Scenario = {
    host: Doc<Root>;
    joiner: Doc<Root>;
    /** The joiner's change the first live message leaves out. */
    withheld: string;
    /** Every change either side must end with. */
    all: string[];
};

/**
 * Search the joiner's offline edit times for a false positive on its first
 * offline change. With more than one commit a later one must still be carried,
 * so it reaches the host without the change it depends on.
 */
function findScenario(shape: OfflineShape): Scenario {
    const base = baseProject();
    const host = addThreeCommits(clone(base, { actor: HOST_ACTOR }), 'host', 0);
    const addEdits = shape === 'one commit, withheld' ? addOneCommit : addThreeCommits;

    const started = Date.now();

    for (let time = 1; time <= SEARCH_BOUND; time++) {
        if (Date.now() - started > SEARCH_TIME_MS) {
            throw new Error(`No Bloom false positive after ${time - 1} candidates in ${SEARCH_TIME_MS} ms (${shape})`);
        }
        const joiner = addEdits(clone(base, { actor: JOINER_ACTOR }), 'joiner', time);
        const { message, hostDocument, hostState } = rehearseFirstLiveMessage(host, joiner);

        if (withheldBy(message, joiner, hostDocument, hostState) !== 'the first change only') {
            continue;
        }
        const withheld = offlineChanges(joiner)[0]!;
        return { host, joiner, withheld, all: changeHashes(merge(clone(host), clone(joiner))) };
    }

    throw new Error(`No Bloom false positive within ${SEARCH_BOUND} candidate edit times`);
}

function publishOpenProject(): void {
    projectStore.set({
        ...structuredClone(defaultProjectStoreState),
        projectId: PROJECT_ID,
        name: PROJECT_NAME,
        loading: false,
        initialized: true,
        identityMigrationPending: false,
        dirty: false,
    });
}

/** Make `document` the open project of the side under test. */
function openProject(document: Doc<Root>): void {
    removeCrdtDoc('root');
    createCrdtDoc('root');
    replaceCrdtDocInLineage({ id: 'root', doc: clone(document) });
    publishOpenProject();
}

function openRoot(): Doc<Root> {
    return getCrdtDoc<Root>('root')!;
}

function currentConnection(): Connection {
    return wire.connections.at(-1)!;
}

function deliverFromRemote(payload: Uint8Array, connection: Connection): void {
    const message: PeerMessage = { type: 'crdt-sync', docId: 'root', data: bytesToBase64(payload) };
    post('remote', message, connection, () => {
        connection.callbacks.onMessage({ peerId: wire.remotePeerId, message });
    });
}

function rootPayload(message: PeerMessage): Uint8Array | null {
    if (message.type !== 'crdt-sync' || message.docId !== 'root') {
        return null;
    }
    return base64ToBytes(message.data);
}

function rootPayloadsSent(): Uint8Array[] {
    return wire.sent.flatMap((message) => rootPayload(message) ?? []);
}

function createPlainHost(initial: Doc<Root>) {
    let document = initial;
    let syncState: SyncState = initSyncState();
    const sent: Uint8Array[] = [];

    wire.deliverToRemote = (message, connection) => {
        const payload = rootPayload(message);
        if (!payload) {
            return;
        }
        [document, syncState] = receiveSyncMessage(clone(document), syncState, payload);
        const [nextSyncState, reply] = generateSyncMessage(document, syncState);
        syncState = nextSyncState;
        if (reply) {
            sent.push(reply);
            deliverFromRemote(reply, connection);
        }
    };

    return {
        sent,
        get document(): Doc<Root> {
            return document;
        },
    };
}

/**
 * The joiner's steps without the app: receive into an empty document, then
 * merge the open project into it and carry the sync state over.
 */
function createPlainJoiner(own: Doc<Root>) {
    let document: Doc<Root> = init<Root>();
    let syncState: SyncState = initSyncState();
    let merged = false;
    const sent: Uint8Array[] = [];

    function send(connection: Connection): void {
        const [nextSyncState, message] = generateSyncMessage(document, syncState);
        syncState = nextSyncState;
        if (message) {
            sent.push(message);
            deliverFromRemote(message, connection);
        }
    }

    wire.deliverToRemote = (message, connection) => {
        const payload = rootPayload(message);
        if (!payload) {
            return;
        }
        [document, syncState] = receiveSyncMessage(clone(document), syncState, payload);
        send(connection);
        const theirHeads = syncState.theirHeads;
        if (!merged && theirHeads && getHeads(document).length > 0 && hasHeads(document, theirHeads)) {
            merged = true;
            document = merge(clone(own), document);
            send(connection);
        }
    };

    return {
        sent,
        start: send,
        get document(): Doc<Root> {
            return document;
        },
    };
}

/** Join, as far as the host's channel opening. */
async function connectAsJoiner(): Promise<void> {
    const offer = {
        type: 'offer',
        peerId: 'host-peer',
        name: 'Host',
        sessionId: 'session-1',
        sdp: 'offer-sdp',
        pendingPeerId: 'joiner-1',
    };
    await joinSession(btoa(JSON.stringify(offer)), 'Alice');
    currentConnection().callbacks.onConnected('host-peer');
}

/** What keeps the two sides from having converged. */
function gap(scenario: Scenario, host: Doc<Root>, joiner: Doc<Root>) {
    const onHost = changeHashes(host);
    const onJoiner = changeHashes(joiner);
    return {
        hostLacks: scenario.all.filter((hash) => !onHost.includes(hash)),
        joinerLacks: scenario.all.filter((hash) => !onJoiner.includes(hash)),
        sameHeads: getHeads(host).toSorted().join() === getHeads(joiner).toSorted().join(),
    };
}

const CONVERGED = { hostLacks: [], joinerLacks: [], sameHeads: true };

/** The first message made from the merged document names the joiner's newest change as a head. */
function firstLiveMessage(scenario: Scenario, sentByJoiner: Uint8Array[]): Uint8Array {
    const newestOwn = changeHashes(scenario.joiner).at(-1)!;
    const firstLive = sentByJoiner.find((message) => decodeSyncMessage(message).heads.includes(newestOwn));
    if (!firstLive) {
        throw new Error('The joiner sent no message from its merged document');
    }
    return firstLive;
}

/** What the message the side under test really started with leaves out. */
function withheldFromHost(scenario: Scenario, sentByJoiner: Uint8Array[]): Withheld {
    const message = firstLiveMessage(scenario, sentByJoiner);
    return withheldBy(message, scenario.joiner, scenario.host, initSyncState());
}

function asksFor(message: Uint8Array, hash: string): boolean {
    return decodeSyncMessage(message).need.includes(hash);
}

function shortHashes(hashes: string[]): string {
    return hashes.map((hash) => hash.slice(0, 8)).join(' ');
}

function describeExchange(scenario: Scenario): string {
    const lines = wire.trace.map((line, index) => {
        const { heads, need, changes } = decodeSyncMessage(line.payload);
        return [
            `${index + 1}. ${line.sender}`,
            `heads=[${shortHashes(heads)}]`,
            `need=[${shortHashes(need)}]`,
            `changes entries=${changes.length}`,
            `receiver holds withheld=${line.receiverHoldsWithheld}`,
        ].join(' ');
    });
    const header = `withheld=${shortHashes([scenario.withheld])} own=[${shortHashes(offlineChanges(scenario.joiner))}]`;
    return [header, ...lines].join('\n');
}

/** Wait for `check`, and show the exchange if it does not come to pass within the bounds. */
async function waitForExchange(scenario: Scenario, check: () => void): Promise<void> {
    const overBound = () => wire.trace.length > MESSAGE_BOUND;
    try {
        await vi.waitFor(() => {
            if (!overBound()) {
                check();
            }
        }, WAIT);
    } catch (error) {
        throw new Error(`The exchange did not get there\n${describeExchange(scenario)}`, { cause: error });
    }
    if (overBound()) {
        throw new Error(`More than ${MESSAGE_BOUND} root messages\n${describeExchange(scenario)}`);
    }
}

const scenarios = new Map<OfflineShape, Scenario>();

beforeAll(() => {
    for (const shape of SHAPES) {
        scenarios.set(shape, findScenario(shape));
    }
}, 30_000);

describe('a rejoin whose first live message withholds a change', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        wire.sent.length = 0;
        wire.connections.length = 0;
        wire.deliverToRemote = null;
        wire.trace.length = 0;
        wire.receiverHoldsWithheld = null;
    });

    afterEach(async () => {
        await leaveSession({ announceKeptProject: false });
        for (const connection of wire.connections) {
            connection.closed = true;
        }
        wire.deliverToRemote = null;
        removeCrdtDoc('root');
        removeCrdtDoc('__branches__');
    });

    it.each(SHAPES)('the joiner supplies it when the host asks: %s', { timeout: 20_000 }, async (shape) => {
        wire.remotePeerId = 'host-peer';
        const scenario = scenarios.get(shape)!;
        openProject(scenario.joiner);
        const host = createPlainHost(clone(scenario.host));
        wire.receiverHoldsWithheld = (sender) =>
            changeHashes(sender === 'under test' ? host.document : openRoot()).includes(scenario.withheld);

        await connectAsJoiner();
        await waitForExchange(scenario, () => expect(gap(scenario, host.document, openRoot())).toEqual(CONVERGED));

        expect(withheldFromHost(scenario, rootPayloadsSent())).toBe('the first change only');
        expect(host.sent.some((message) => asksFor(message, scenario.withheld))).toBe(true);
        expect(rootPayloadsSent().length + host.sent.length).toBeLessThanOrEqual(MESSAGE_BOUND);
    });

    it('the joiner keeps a request that arrives while it is going live', { timeout: 20_000 }, async () => {
        wire.remotePeerId = 'host-peer';
        const scenario = scenarios.get('three commits, the first withheld')!;
        openProject(scenario.joiner);
        const host = createPlainHost(clone(scenario.host));
        wire.receiverHoldsWithheld = (sender) =>
            changeHashes(sender === 'under test' ? host.document : openRoot()).includes(scenario.withheld);
        const begun = await vi.mocked(beginBranchSession)();
        let finishGoingLive: () => void = () => undefined;
        const goingLive = new Promise<void>((resolve) => {
            finishGoingLive = () => resolve();
        });
        vi.mocked(beginBranchSession).mockImplementationOnce(() => goingLive.then(() => begun));

        await connectAsJoiner();
        await waitForExchange(scenario, () =>
            expect(host.sent.some((message) => asksFor(message, scenario.withheld))).toBe(true)
        );
        expect(collaborationStore.value?.connectionStatus).not.toBe('connected');
        expect(changeHashes(host.document)).not.toContain(scenario.withheld);

        finishGoingLive();
        await waitForExchange(scenario, () => expect(gap(scenario, host.document, openRoot())).toEqual(CONVERGED));

        expect(rootPayloadsSent().length + host.sent.length).toBeLessThanOrEqual(MESSAGE_BOUND);
    });

    it.each(SHAPES)('the host asks for it and keeps what it is given: %s', { timeout: 20_000 }, async (shape) => {
        wire.remotePeerId = 'joiner-peer';
        const scenario = scenarios.get(shape)!;
        openProject(scenario.host);
        const joiner = createPlainJoiner(scenario.joiner);
        wire.receiverHoldsWithheld = (sender) =>
            changeHashes(sender === 'under test' ? joiner.document : openRoot()).includes(scenario.withheld);
        await createSession('Host');

        currentConnection().callbacks.onConnected('joiner-peer');
        joiner.start(currentConnection());
        await waitForExchange(scenario, () => expect(gap(scenario, openRoot(), joiner.document)).toEqual(CONVERGED));

        expect(withheldFromHost(scenario, joiner.sent)).toBe('the first change only');
        expect(rootPayloadsSent().some((message) => asksFor(message, scenario.withheld))).toBe(true);
        expect(rootPayloadsSent().length + joiner.sent.length).toBeLessThanOrEqual(MESSAGE_BOUND);
    });
});

/** The real AutomergeSync over the open root, with its messages left for the test to deliver. */
function createReceiver(senderIsHost: boolean) {
    const inbox: Uint8Array[] = [];
    const onSyncApplied = vi.fn();
    const onUnrelatedProject = vi.fn();
    const sync = new AutomergeSync(
        {
            getConnectedPeerIds: () => ['peer'],
            sendCrdtSync: ({ message }) => {
                const payload = rootPayload(message);
                if (payload) {
                    inbox.push(payload);
                }
            },
        },
        {
            captureSyncAcceptance: () => ({
                accepted: true,
                senderIsHost,
                protectedProjectIdentity: senderIsHost ? undefined : { projectId: PROJECT_ID },
            }),
            prepareSyncPersistence: () => undefined,
            onSyncApplied,
            onUnrelatedProject,
        }
    );

    return {
        sync,
        inbox,
        onSyncApplied,
        onUnrelatedProject,
        deliver(message: Uint8Array): void {
            sync.receiveSync({ peerId: 'peer', docId: 'root', syncMessageBase64: bytesToBase64(message) });
        },
        /** Wait for publication and for the reply it queues. */
        async settle(): Promise<void> {
            await sync.flushPersistence();
            await new Promise<void>((resolve) => setImmediate(resolve));
        },
    };
}

type Receiver = ReturnType<typeof createReceiver>;

/** The sending side's steps on a plain document, as far as a test asks for them. */
function createPeer(own: Doc<Root>) {
    let document: Doc<Root> = init<Root>();
    let syncState: SyncState = initSyncState();
    const sent: Uint8Array[] = [];

    return {
        sent,
        get document(): Doc<Root> {
            return document;
        },
        next(): Uint8Array | null {
            const [nextSyncState, message] = generateSyncMessage(document, syncState);
            syncState = nextSyncState;
            if (message) {
                sent.push(message);
            }
            return message;
        },
        receive(message: Uint8Array): void {
            [document, syncState] = receiveSyncMessage(clone(document), syncState, message);
        },
        mergeOwnProject(): void {
            document = merge(clone(own), document);
        },
        mergeIncoming(incoming: Doc<Root>): void {
            document = merge(clone(incoming), document);
        },
        reconnect(): void {
            syncState = initSyncState();
        },
    };
}

type Peer = ReturnType<typeof createPeer>;

/** Deliver both ways until neither side has anything left to say. */
async function runUntilQuiet(receiver: Receiver, peer: Peer): Promise<void> {
    for (let turn = 0; turn < MESSAGE_BOUND; turn++) {
        const message = peer.next();
        if (message) {
            receiver.deliver(message);
        }
        await receiver.settle();
        const replies = receiver.inbox.splice(0);
        for (const reply of replies) {
            peer.receive(reply);
        }
        if (!message && replies.length === 0) {
            return;
        }
    }
    throw new Error(`Still exchanging after ${MESSAGE_BOUND} turns`);
}

/** Join as far as the first live message, which leaves its later changes waiting. */
async function rejoinUntilChangesWait(receiver: Receiver, peer: Peer): Promise<void> {
    await runUntilQuiet(receiver, peer);
    peer.mergeOwnProject();
    receiver.deliver(peer.next()!);
    await receiver.settle();
}

describe.each([
    { side: 'the host', senderIsHost: false },
    { side: 'the joiner', senderIsHost: true },
])('changes that wait for one withheld from $side', ({ senderIsHost }) => {
    const receivers: Receiver[] = [];

    function receiverFor(document: Doc<Root>): Receiver {
        openProject(document);
        const receiver = createReceiver(senderIsHost);
        receivers.push(receiver);
        return receiver;
    }

    function threeCommitScenario(): Scenario {
        return scenarios.get('three commits, the first withheld')!;
    }

    afterEach(() => {
        for (const receiver of receivers.splice(0)) {
            receiver.sync.stop();
        }
        removeCrdtDoc('root');
    });

    it('leaves the open project, its listeners and its saved form alone, and a reload still completes', async () => {
        const scenario = threeCommitScenario();
        const receiver = receiverFor(scenario.host);
        const liveBefore = openRoot();
        const headsBefore = getHeads(liveBefore);
        const onRepositoryChange = vi.fn();
        const unsubscribe = subscribeToCrdtChanges(onRepositoryChange);
        const peer = createPeer(scenario.joiner);

        await rejoinUntilChangesWait(receiver, peer);
        unsubscribe();

        expect(withheldFromHost(scenario, peer.sent)).toBe('the first change only');
        expect(receiver.inbox.some((message) => asksFor(message, scenario.withheld))).toBe(true);
        expect(openRoot()).toBe(liveBefore);
        expect(getHeads(openRoot())).toEqual(headsBefore);
        expect(onRepositoryChange).not.toHaveBeenCalled();
        expect(receiver.onSyncApplied).not.toHaveBeenCalled();

        const reloaded = load<Root>(save(openRoot()));
        expect(getMissingDeps(reloaded, [])).toEqual([]);
        expect(changeHashes(reloaded)).toEqual(changeHashes(scenario.host));

        receiver.sync.stop();
        const afterReload = receiverFor(reloaded);
        const rejoined = createPeer(scenario.joiner);
        await rejoinUntilChangesWait(afterReload, rejoined);
        await runUntilQuiet(afterReload, rejoined);

        expect(gap(scenario, openRoot(), rejoined.document)).toEqual(CONVERGED);
    });

    it('completes, then sends nothing more', async () => {
        const scenario = threeCommitScenario();
        const receiver = receiverFor(scenario.host);
        const peer = createPeer(scenario.joiner);

        await rejoinUntilChangesWait(receiver, peer);
        await runUntilQuiet(receiver, peer);

        expect(gap(scenario, openRoot(), peer.document)).toEqual(CONVERGED);
        for (let turn = 0; turn < 5; turn++) {
            await receiver.settle();
            expect(receiver.inbox).toEqual([]);
            expect(peer.next()).toBeNull();
        }
    });

    it('forgets them when the connection drops, and completes after a reconnect', async () => {
        const scenario = threeCommitScenario();
        const newest = changeHashes(scenario.joiner).at(-1)!;
        const receiver = receiverFor(scenario.host);
        const peer = createPeer(scenario.joiner);
        await rejoinUntilChangesWait(receiver, peer);

        receiver.sync.removePeer('peer');
        receiver.sync.addPeer('peer');
        peer.reconnect();
        await receiver.settle();
        receiver.inbox.length = 0;
        receiver.deliver(peer.next()!);
        await receiver.settle();

        // A copy still held would ask for the withheld change instead.
        const reply = receiver.inbox.at(-1)!;
        expect(asksFor(reply, newest)).toBe(true);
        expect(asksFor(reply, scenario.withheld)).toBe(false);
        for (const message of receiver.inbox.splice(0)) {
            peer.receive(message);
        }
        await runUntilQuiet(receiver, peer);

        expect(gap(scenario, openRoot(), peer.document)).toEqual(CONVERGED);
    });

    it('keeps a local edit made while they wait, and both sides end with everything', async () => {
        const scenario = threeCommitScenario();
        const receiver = receiverFor(scenario.host);
        const peer = createPeer(scenario.joiner);
        receiver.sync.start();
        await rejoinUntilChangesWait(receiver, peer);

        mutateCrdtDoc<Root>({
            id: 'root',
            changeFn: (draft) => {
                draft.tracks.tracks.push({ id: 'track-local', name: 'Local', clips: [] });
            },
        });
        await runUntilQuiet(receiver, peer);

        expect(gap(scenario, openRoot(), peer.document)).toEqual(CONVERGED);
        for (const document of [openRoot(), peer.document]) {
            const trackIds = document.tracks.tracks.map((track) => track.id);
            expect(trackIds).toContain('track-local');
            expect(trackIds).toContain('track-joiner');
            expect(document.midi.notesByClipId['clip-joiner']).toEqual([note('note-joiner')]);
        }
    });

    it('holds a later applicable change while the changes in its channel still wait', async () => {
        const scenario = threeCommitScenario();
        const receiver = receiverFor(scenario.host);
        const peer = createPeer(scenario.joiner);
        await rejoinUntilChangesWait(receiver, peer);
        const liveBefore = openRoot();
        const headsBefore = getHeads(liveBefore);

        const independent = addThreeCommits(clone(scenario.host, { actor: 'ee'.repeat(16) }), 'independent', 0);
        const newestIndependent = changeHashes(independent).at(-1)!;
        peer.mergeIncoming(independent);
        const message = peer.next();
        expect(message).not.toBeNull();
        // The delivery carries the independent head. Whether its encoded changes
        // also include a held change, none may reach the live document while a
        // dependency is missing.
        const decoded = decodeSyncMessage(message!);
        expect(decoded.changes.length).toBeGreaterThan(0);
        expect(decoded.heads).toContain(newestIndependent);

        receiver.deliver(message!);
        await receiver.settle();

        expect(openRoot()).toBe(liveBefore);
        expect(getHeads(openRoot())).toEqual(headsBefore);
        expect(getMissingDeps(openRoot(), [])).toEqual([]);
        expect(receiver.onSyncApplied).not.toHaveBeenCalled();
        expect(receiver.inbox.some((reply) => asksFor(reply, scenario.withheld))).toBe(true);

        for (const reply of receiver.inbox.splice(0)) {
            peer.receive(reply);
        }
        await runUntilQuiet(receiver, peer);

        const expected = merge(merge(clone(scenario.host), clone(scenario.joiner)), clone(independent));
        expect(changeHashes(openRoot()).toSorted()).toEqual(changeHashes(expected).toSorted());
        expect(changeHashes(peer.document).toSorted()).toEqual(changeHashes(expected).toSorted());
        expect(receiver.onSyncApplied).toHaveBeenCalled();
    });

    it('refuses another project whose later changes arrive first, storing none of it', async () => {
        const origin = change(init<Root>({ actor: 'dd'.repeat(16) }), { time: 0 }, (draft) => {
            draft.projectMeta = { projectId: 'bbbbbbbb-bbbb-8bbb-8bbb-bbbbbbbbbbbb', name: 'Other' };
            draft.tracks = { tracks: [] };
            draft.midi = { notesByClipId: {} };
        });
        const other = addThreeCommits(origin, 'other', 0);
        const [first, ...later] = getAllChanges(other);
        const message = (changes: Uint8Array[]) =>
            encodeSyncMessage({ heads: getHeads(other), need: [], have: [], changes });
        const receiver = receiverFor(threeCommitScenario().host);
        const savedBefore = save(openRoot());

        receiver.deliver(message(later));
        await receiver.settle();

        expect(receiver.onUnrelatedProject).not.toHaveBeenCalled();
        expect(save(openRoot())).toEqual(savedBefore);

        receiver.deliver(message([first!]));
        await receiver.settle();

        expect(receiver.onUnrelatedProject).toHaveBeenCalledExactlyOnceWith({ peerId: 'peer' });
        expect(getMissingDeps(openRoot(), [])).toEqual([]);
        expect(save(openRoot())).toEqual(savedBefore);
    });
});

it('leaves a held copy unused once the live document has moved to another line of history', () => {
    const scenario = scenarios.get('three commits, the first withheld')!;
    const switched = addThreeCommits(clone(baseProject()), 'branch', 1);
    const channel = {
        syncState: initSyncState(),
        waiting: { document: clone(scenario.joiner), liveHeads: getHeads(scenario.host) },
    };

    expect(peerSyncChannel.channelDocument(switched, channel)).toBe(switched);
});
