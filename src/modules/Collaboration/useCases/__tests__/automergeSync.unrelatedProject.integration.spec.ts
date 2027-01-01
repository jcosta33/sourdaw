import {
    type Doc,
    change,
    clone,
    generateSyncMessage,
    getHeads,
    init,
    initSyncState,
    receiveSyncMessage,
} from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    persistCrdtProject,
    removeCrdtDoc,
} from '#/modules/CrdtDocument/useCases';
import { base64ToBytes, bytesToBase64 } from '#/utils/base64';

import { type PeerId, type PeerMessage } from '../../models/CollaborationTypes';
import { AutomergeSync } from '../automergeSync';

import { createPeerSyncMessages } from './peerSyncHandshake';

vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    persistCrdtProject: vi.fn().mockResolvedValue(undefined),
}));

type RootDocument = {
    tracks?: { tracks: { id: string; name: string; clips?: { id: string; assetHash: string }[] }[] };
};

function liveRoot(): Doc<RootDocument> {
    const doc = getCrdtDoc<RootDocument>('root');
    if (!doc) {
        throw new Error('Expected a live root document');
    }
    return doc;
}

function trackNames(doc: Doc<RootDocument>): string[] {
    return (doc.tracks?.tracks ?? []).map((track) => track.name);
}

/** A project created on its own, so it shares no history with the local one. */
function createSeparateProject(names: readonly string[]): Doc<RootDocument> {
    return change(init<RootDocument>(), (draft) => {
        draft.tracks = { tracks: names.map((name) => ({ id: `peer-${name}`, name })) };
    });
}

function writeLocalProject(): void {
    mutateCrdtDoc<RootDocument>({
        id: 'root',
        changeFn: (draft) => {
            draft.tracks = {
                tracks: [
                    { id: 'local-master', name: 'Master' },
                    { id: 'local-drums', name: 'Drums' },
                ],
            };
        },
    });
}

function createSync() {
    const onUnrelatedProject = vi.fn<(input: { peerId: PeerId }) => void>();
    const sendCrdtSync = vi.fn<(input: { peerId: PeerId; message: PeerMessage }) => void>();
    const sync = new AutomergeSync(
        { getConnectedPeerIds: () => ['peer', 'bystander'], sendCrdtSync },
        { onUnrelatedProject }
    );
    return { sync, onUnrelatedProject, sendCrdtSync };
}

async function deliver(sync: AutomergeSync, messages: readonly string[]): Promise<void> {
    for (const syncMessageBase64 of messages) {
        sync.receiveSync({ peerId: 'peer', docId: 'root', syncMessageBase64 });
    }
    await sync.flushPersistence();
}

describe('AutomergeSync separately created projects', () => {
    beforeEach(() => {
        removeCrdtDoc('root');
        createCrdtDoc('root');
        vi.mocked(persistCrdtProject).mockClear();
    });

    afterEach(() => {
        removeCrdtDoc('root');
    });

    it.each([
        { label: 'with its own tracks', names: ['Master', 'Bass'] },
        { label: 'holding only its Master track', names: ['Master'] },
    ])('refuses a separately created project $label without changing the local one', async ({ names }) => {
        writeLocalProject();
        const headsBefore = getHeads(liveRoot());
        const { sync, onUnrelatedProject } = createSync();
        const peer = createSeparateProject(names);
        const [handshake, ...changes] = createPeerSyncMessages({ remote: peer, local: liveRoot() });
        await deliver(sync, [handshake!]);
        vi.mocked(persistCrdtProject).mockClear();

        await deliver(sync, changes);

        expect(onUnrelatedProject).toHaveBeenCalledExactlyOnceWith({ peerId: 'peer' });
        expect(getHeads(liveRoot())).toEqual(headsBefore);
        expect(trackNames(liveRoot())).toEqual(['Master', 'Drums']);
        expect(persistCrdtProject).not.toHaveBeenCalled();

        const editedPeer = change(peer, (draft) => {
            draft.tracks?.tracks.push({ id: 'peer-later', name: 'Later' });
        });
        await deliver(sync, createPeerSyncMessages({ remote: editedPeer, local: liveRoot() }));

        expect(onUnrelatedProject).toHaveBeenCalledTimes(1);
        expect(getHeads(liveRoot())).toEqual(headsBefore);
        expect(trackNames(liveRoot())).toEqual(['Master', 'Drums']);
        expect(persistCrdtProject).not.toHaveBeenCalled();
    });

    it("keeps the host's recorded take when a peer with another project joins", async () => {
        writeLocalProject();
        const take = { id: 'take', assetHash: 'hash-take' };
        mutateCrdtDoc<RootDocument>({
            id: 'root',
            changeFn: (draft) => {
                draft.tracks!.tracks[1]!.clips = [take];
            },
        });
        const headsBefore = getHeads(liveRoot());
        const { sync, onUnrelatedProject } = createSync();

        await deliver(sync, createPeerSyncMessages({ remote: createSeparateProject(['Master']), local: liveRoot() }));

        expect(onUnrelatedProject).toHaveBeenCalledTimes(1);
        expect(liveRoot().tracks?.tracks[1]?.clips).toEqual([take]);
        expect(getHeads(liveRoot())).toEqual(headsBefore);
    });

    it('relays edits between two guests of one project while refusing a third with another', async () => {
        writeLocalProject();
        const guests = new Map<PeerId, ReturnType<typeof createGuest>>();
        const onUnrelatedProject = vi.fn(({ peerId }: { peerId: PeerId }) => host.forgetPeer(peerId));
        const host: AutomergeSync = new AutomergeSync(
            {
                getConnectedPeerIds: () => [...guests.keys()],
                sendCrdtSync: ({ peerId, message }) => {
                    if (message.type === 'crdt-sync') {
                        queueMicrotask(() => guests.get(peerId)!.receive(message.data));
                    }
                },
            },
            { onUnrelatedProject }
        );
        function createGuest(peerId: PeerId, initial: Doc<RootDocument>) {
            let document = initial;
            let syncState = initSyncState();
            function send(): void {
                const [nextSyncState, message] = generateSyncMessage(document, syncState);
                syncState = nextSyncState;
                if (message) {
                    const syncMessageBase64 = bytesToBase64(message);
                    queueMicrotask(() => host.receiveSync({ peerId, docId: 'root', syncMessageBase64 }));
                }
            }
            return {
                get document(): Doc<RootDocument> {
                    return document;
                },
                receive(data: string): void {
                    [document, syncState] = receiveSyncMessage(document, syncState, base64ToBytes(data));
                    send();
                },
                addTrack(name: string): void {
                    document = change(document, (draft) => {
                        draft.tracks!.tracks.push({ id: `peer-${name}`, name });
                    });
                    send();
                },
                join(): void {
                    send();
                },
            };
        }
        const ada = createGuest('ada', clone(liveRoot()));
        const bo = createGuest('bo', clone(liveRoot()));
        const cy = createGuest('cy', createSeparateProject(['Master']));
        guests.set('ada', ada).set('bo', bo).set('cy', cy);
        host.start();
        const sortedNames = (document: Doc<RootDocument>): string[] => trackNames(document).toSorted();

        ada.join();
        bo.join();
        cy.join();
        cy.addTrack('Cy');
        ada.addTrack('Ada');
        bo.addTrack('Bo');

        const related = ['Ada', 'Bo', 'Drums', 'Master'];
        await vi.waitFor(() => {
            expect(sortedNames(liveRoot())).toEqual(related);
            expect(sortedNames(ada.document)).toEqual(related);
            expect(sortedNames(bo.document)).toEqual(related);
            expect(onUnrelatedProject).toHaveBeenCalledExactlyOnceWith({ peerId: 'cy' });
        });

        cy.addTrack('CyLater');
        ada.addTrack('AdaLater');

        const relatedLater = ['Ada', 'AdaLater', 'Bo', 'Drums', 'Master'];
        await vi.waitFor(() => {
            expect(sortedNames(bo.document)).toEqual(relatedLater);
            expect(sortedNames(liveRoot())).toEqual(relatedLater);
            expect(sortedNames(ada.document)).toEqual(relatedLater);
        });
        expect(onUnrelatedProject).toHaveBeenCalledTimes(1);
        await host.flushPersistence();
        host.stop();
    });

    it('sends a refused peer no later local edit while another peer still receives it', async () => {
        writeLocalProject();
        const { sync, onUnrelatedProject, sendCrdtSync } = createSync();
        sync.start();
        await deliver(sync, createPeerSyncMessages({ remote: createSeparateProject(['Master']), local: liveRoot() }));
        expect(onUnrelatedProject).toHaveBeenCalledTimes(1);
        sendCrdtSync.mockClear();

        mutateCrdtDoc<RootDocument>({
            id: 'root',
            changeFn: (draft) => {
                draft.tracks?.tracks.push({ id: 'local-keys', name: 'Keys' });
            },
        });

        await vi.waitFor(() => expect(sendCrdtSync).toHaveBeenCalled());
        expect(sendCrdtSync.mock.calls.map(([input]) => input.peerId)).toEqual(['bystander']);
        sync.stop();
    });

    it('merges the offline edits of both copies of one project', async () => {
        writeLocalProject();
        const peer = change(clone(liveRoot()), (draft) => {
            draft.tracks?.tracks.push({ id: 'peer-bass', name: 'Bass' });
        });
        mutateCrdtDoc<RootDocument>({
            id: 'root',
            changeFn: (draft) => {
                draft.tracks?.tracks.push({ id: 'local-keys', name: 'Keys' });
            },
        });
        const { sync, onUnrelatedProject } = createSync();

        await deliver(sync, createPeerSyncMessages({ remote: peer, local: liveRoot() }));

        expect(trackNames(liveRoot()).toSorted()).toEqual(['Bass', 'Drums', 'Keys', 'Master']);
        expect(onUnrelatedProject).not.toHaveBeenCalled();
    });

    it("accepts a peer's project into an empty local root", async () => {
        expect(getHeads(liveRoot())).toEqual([]);
        const { sync, onUnrelatedProject } = createSync();

        await deliver(
            sync,
            createPeerSyncMessages({ remote: createSeparateProject(['Master', 'Bass']), local: liveRoot() })
        );

        expect(trackNames(liveRoot())).toEqual(['Master', 'Bass']);
        expect(onUnrelatedProject).not.toHaveBeenCalled();
    });
});
