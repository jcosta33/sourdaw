import { type Doc, change, clone, getHeads, init } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    persistCrdtProject,
    removeCrdtDoc,
} from '#/modules/CrdtDocument/useCases';
import { transportStore } from '#/modules/Transport/stores';

import { type PeerId, type PeerMessage } from '../../models/CollaborationTypes';
import { AutomergeSync } from '../automergeSync';

import { createPeerSyncMessages } from './peerSyncHandshake';

vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    persistCrdtProject: vi.fn().mockResolvedValue(undefined),
}));

type RootDocument = { tracks?: { tracks: { id: string; name: string }[] } };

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

    it('keeps the host recording, and its project, when a peer with another project joins', async () => {
        writeLocalProject();
        const idle = transportStore.value!;
        transportStore.set({ ...idle, isPlaying: true, isRecording: true });
        const headsBefore = getHeads(liveRoot());
        const { sync, onUnrelatedProject } = createSync();

        await deliver(sync, createPeerSyncMessages({ remote: createSeparateProject(['Master']), local: liveRoot() }));

        expect(onUnrelatedProject).toHaveBeenCalledTimes(1);
        expect(transportStore.value).toMatchObject({ isPlaying: true, isRecording: true });
        expect(getHeads(liveRoot())).toEqual(headsBefore);
        transportStore.set(idle);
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
