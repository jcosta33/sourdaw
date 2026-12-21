import { change, clone, from, getHeads, merge, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    configureAutomergeStoragePort,
    countPendingAutomergeStorageWrites,
    flushAutomergeStorageWrites,
    resetAutomergeStorageProjections,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';

import { createTrack, type Clip, type Track } from '../../models/Track';
import { trackStore, type TrackStoreState } from '../trackStore';

type RootDocument = Record<string, unknown> & { tracks?: { tracks: Track[] } };
type TestPort = NonNullable<Parameters<typeof configureAutomergeStoragePort>[0]>;

function createDocumentPort(initial: RootDocument) {
    let doc: Doc<RootDocument> = from<RootDocument>(initial);
    const port: TestPort = {
        getDoc: () => doc,
        getDocHeads: () => getHeads(doc),
        getSemanticMessage: () => undefined,
        hasDoc: (docId: string) => docId === 'root',
        mutateDoc: ({ changeFn }) => {
            doc = change(doc, (draft) => changeFn(draft));
        },
    };
    return {
        port,
        document: () => doc,
        applyPeerChange: (changeFn: (draft: RootDocument) => void): void => {
            const peer = change(clone(doc), (draft) => changeFn(draft));
            doc = merge(clone(doc), peer);
        },
        readTrack: (id: string): Track | undefined =>
            structuredClone(doc.tracks?.tracks.find((track) => track.id === id)),
    };
}

function legacyVcaTrack(): Track {
    const vca = createTrack({ id: 'track-legacy-vca', name: 'Legacy VCA', kind: 'audio' });
    Object.defineProperty(vca, 'kind', { value: 'vca', configurable: true, enumerable: true, writable: true });
    return vca;
}

function seedLegacyVcaPending(document: ReturnType<typeof createDocumentPort>): void {
    const state = readTracks();
    const tracks = structuredClone(state.tracks);
    const vca = document.readTrack('track-legacy-vca');
    if (!vca) {
        throw new Error('Expected the legacy vca track in the document');
    }
    tracks.splice(1, 0, vca);
    trackStore.set({ ...state, tracks });
}

function baselineDoc(): RootDocument {
    return {
        tracks: {
            tracks: [
                createTrack({ id: 'track-drums', name: 'Drums', kind: 'audio' }),
                createTrack({ id: 'track-bass', name: 'Bass', kind: 'audio' }),
            ],
        },
    };
}

function audioClip(id: string): Clip {
    return {
        id,
        trackId: 'track-drums',
        name: 'Pending clip',
        startBeat: 0,
        endBeat: 4,
        type: 'audio',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ffffff',
        locked: false,
        muted: false,
    };
}

function readTracks(): TrackStoreState {
    const state = trackStore.value;
    if (!state) {
        throw new Error('Expected the track store to hold a value');
    }
    return state;
}

function trackById(id: string): Track {
    const track = readTracks().tracks.find((candidate) => candidate.id === id);
    if (!track) {
        throw new Error(`Expected track ${id}`);
    }
    return track;
}

beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    configureAutomergeStoragePort(null);
});

afterEach(() => {
    vi.unstubAllGlobals();
    flushAutomergeStorageWrites();
    resetAutomergeStorageProjections('root');
    configureAutomergeStoragePort(null);
});

describe('trackStore pending rebase over a peer change', () => {
    it('keeps a pending gain edit when a peer renames the same track', () => {
        const document = createDocumentPort(baselineDoc());
        configureAutomergeStoragePort(document.port);
        resetAutomergeStorageProjections('root');
        trackStore.hydrate();

        const state = readTracks();
        const tracks = structuredClone(state.tracks);
        const drums = tracks.find((track) => track.id === 'track-drums');
        if (!drums) {
            throw new Error('Expected the drums track');
        }
        drums.gain = 0.25;
        trackStore.set({ ...state, tracks });
        expect(countPendingAutomergeStorageWrites()).toBe(1);

        document.applyPeerChange((draft) => {
            const peerDrums = draft.tracks?.tracks.find((track) => track.id === 'track-drums');
            if (!peerDrums) {
                throw new Error('Expected the drums track');
            }
            peerDrums.name = 'Drums Renamed';
        });
        trackStore.hydrate({ keepLocalRuntimeState: true });

        expect(trackById('track-drums').gain).toBe(0.25);
        expect(trackById('track-drums').name).toBe('Drums Renamed');

        flushAutomergeStorageWrites();
        expect(document.readTrack('track-drums')?.gain).toBe(0.25);
        expect(document.readTrack('track-drums')?.name).toBe('Drums Renamed');
        expect(trackById('track-drums').gain).toBe(0.25);
    });

    it('keeps a pending gain edit when a peer edits a different track', () => {
        const document = createDocumentPort(baselineDoc());
        configureAutomergeStoragePort(document.port);
        resetAutomergeStorageProjections('root');
        trackStore.hydrate();

        const state = readTracks();
        const tracks = structuredClone(state.tracks);
        const drums = tracks.find((track) => track.id === 'track-drums');
        if (!drums) {
            throw new Error('Expected the drums track');
        }
        drums.gain = 0.25;
        trackStore.set({ ...state, tracks });

        document.applyPeerChange((draft) => {
            const bass = draft.tracks?.tracks.find((track) => track.id === 'track-bass');
            if (!bass) {
                throw new Error('Expected the bass track');
            }
            bass.name = 'Sub Bass';
        });
        trackStore.hydrate({ keepLocalRuntimeState: true });

        expect(trackById('track-drums').gain).toBe(0.25);
        expect(trackById('track-bass').name).toBe('Sub Bass');

        flushAutomergeStorageWrites();
        expect(document.readTrack('track-drums')?.gain).toBe(0.25);
        expect(document.readTrack('track-bass')?.name).toBe('Sub Bass');
    });

    it('keeps a pending clip added to a track that a peer renames', () => {
        const document = createDocumentPort(baselineDoc());
        configureAutomergeStoragePort(document.port);
        resetAutomergeStorageProjections('root');
        trackStore.hydrate();

        const state = readTracks();
        const tracks = structuredClone(state.tracks);
        const drums = tracks.find((track) => track.id === 'track-drums');
        if (!drums) {
            throw new Error('Expected the drums track');
        }
        drums.clips = [...drums.clips, audioClip('clip-local')];
        trackStore.set({ ...state, tracks });

        document.applyPeerChange((draft) => {
            const peerDrums = draft.tracks?.tracks.find((track) => track.id === 'track-drums');
            if (!peerDrums) {
                throw new Error('Expected the drums track');
            }
            peerDrums.name = 'Drums Renamed';
        });
        trackStore.hydrate({ keepLocalRuntimeState: true });

        expect(trackById('track-drums').name).toBe('Drums Renamed');
        expect(trackById('track-drums').clips.map((clip) => clip.id)).toContain('clip-local');

        flushAutomergeStorageWrites();
        expect(document.readTrack('track-drums')?.name).toBe('Drums Renamed');
        expect(document.readTrack('track-drums')?.clips.map((clip) => clip.id)).toContain('clip-local');
    });

    it('keeps a filled legacy device parameter visible after merging a peer rename', () => {
        const legacyCompressorValues = {
            'comp-threshold': -18,
            'comp-ratio': 3,
            'comp-attack': 10,
            'comp-release': 100,
            'comp-knee': 6,
            'comp-makeup': 2,
        };
        const baseline = baselineDoc();
        const legacyDrums = baseline.tracks?.tracks.find((track) => track.id === 'track-drums');
        if (!legacyDrums) {
            throw new Error('Expected the drums track');
        }
        legacyDrums.devices = [
            {
                id: 'dev-comp',
                name: 'Compressor',
                type: 'builtin-compressor',
                bypassed: false,
                parameterValues: legacyCompressorValues,
            },
        ];
        const document = createDocumentPort(baseline);
        configureAutomergeStoragePort(document.port);
        resetAutomergeStorageProjections('root');
        trackStore.hydrate();

        function drumsSwitch(): number | undefined {
            return trackById('track-drums').devices[0]?.parameterValues['comp-auto-makeup'];
        }

        expect(drumsSwitch()).toBe(1);
        const state = readTracks();
        const tracks = structuredClone(state.tracks);
        const drums = tracks.find((track) => track.id === 'track-drums');
        if (!drums) {
            throw new Error('Expected the drums track');
        }
        drums.gain = 0.25;
        trackStore.set({ ...state, tracks });

        document.applyPeerChange((draft) => {
            const peerDrums = draft.tracks?.tracks.find((track) => track.id === 'track-drums');
            if (!peerDrums) {
                throw new Error('Expected the drums track');
            }
            peerDrums.name = 'Drums Renamed';
        });
        trackStore.hydrate({ keepLocalRuntimeState: true });

        expect(drumsSwitch()).toBe(1);
        expect(trackById('track-drums').gain).toBe(0.25);
        expect(trackById('track-drums').name).toBe('Drums Renamed');

        flushAutomergeStorageWrites();
        expect(document.readTrack('track-drums')?.devices[0]?.parameterValues).toEqual(legacyCompressorValues);
        expect(drumsSwitch()).toBe(1);
        expect(trackById('track-drums').gain).toBe(0.25);
    });

    it('keeps the document value when a peer changed the same clip field', () => {
        const baseline = baselineDoc();
        const drums = baseline.tracks?.tracks.find((track) => track.id === 'track-drums');
        if (!drums) {
            throw new Error('Expected the drums track');
        }
        drums.clips = [{ ...audioClip('clip-shared'), name: 'Before' }];
        const document = createDocumentPort(baseline);
        configureAutomergeStoragePort(document.port);
        resetAutomergeStorageProjections('root');
        trackStore.hydrate();

        const state = readTracks();
        const tracks = structuredClone(state.tracks);
        const localDrums = tracks.find((track) => track.id === 'track-drums');
        if (!localDrums) {
            throw new Error('Expected the drums track');
        }
        localDrums.clips = localDrums.clips.map((clip) =>
            clip.id === 'clip-shared' ? { ...clip, name: 'Local name' } : clip
        );
        trackStore.set({ ...state, tracks });

        document.applyPeerChange((draft) => {
            const peerClip = draft.tracks?.tracks.find((track) => track.id === 'track-drums')?.clips[0];
            if (!peerClip) {
                throw new Error('Expected the shared clip');
            }
            peerClip.name = 'Peer name';
        });
        trackStore.hydrate({ keepLocalRuntimeState: true });

        expect(trackById('track-drums').clips.find((clip) => clip.id === 'clip-shared')?.name).toBe('Peer name');

        flushAutomergeStorageWrites();
        expect(document.readTrack('track-drums')?.clips.find((clip) => clip.id === 'clip-shared')?.name).toBe(
            'Peer name'
        );
        expect(trackById('track-drums').clips.find((clip) => clip.id === 'clip-shared')?.name).toBe('Peer name');
    });

    it('keeps the written state reference when the settled rebase changes nothing', () => {
        const document = createDocumentPort(baselineDoc());
        configureAutomergeStoragePort(document.port);
        resetAutomergeStorageProjections('root');
        trackStore.hydrate();

        const state = readTracks();
        const pendingTracks = structuredClone(state.tracks);
        const pendingDrums = pendingTracks.find((track) => track.id === 'track-drums');
        if (!pendingDrums) {
            throw new Error('Expected the drums track');
        }
        pendingDrums.gain = 0.5;
        trackStore.set({ ...state, tracks: pendingTracks });

        let written: TrackStoreState | null = null;
        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            const current = readTracks();
            const nextTracks = structuredClone(current.tracks).map((track) => {
                delete track.frozenBufferId;
                delete track.showVariationLanes;
                return track;
            });
            const nextDrums = nextTracks.find((track) => track.id === 'track-drums');
            if (!nextDrums) {
                throw new Error('Expected the drums track');
            }
            nextDrums.name = 'Drums Scoped';
            written = { ...current, tracks: nextTracks };
            trackStore.set(written);
            expect(trackStore.value).toBe(written);
        });
        transaction.abort();
    });

    it('keeps a pending edit on a track the peer reordered', () => {
        const baseline: RootDocument = {
            tracks: {
                tracks: [
                    createTrack({ id: 'track-drums', name: 'Drums', kind: 'audio' }),
                    createTrack({ id: 'track-bass', name: 'Bass', kind: 'audio' }),
                    createTrack({ id: 'track-keys', name: 'Keys', kind: 'audio' }),
                ],
            },
        };
        const document = createDocumentPort(baseline);
        configureAutomergeStoragePort(document.port);
        resetAutomergeStorageProjections('root');
        trackStore.hydrate();

        const state = readTracks();
        const tracks = structuredClone(state.tracks);
        const keys = tracks.find((track) => track.id === 'track-keys');
        if (!keys) {
            throw new Error('Expected the keys track');
        }
        keys.gain = 0.25;
        keys.clips = [...keys.clips, { ...audioClip('clip-keys'), trackId: 'track-keys' }];
        trackStore.set({ ...state, tracks });

        const peerKeys = document.readTrack('track-keys');
        if (!peerKeys) {
            throw new Error('Expected the keys track');
        }
        document.applyPeerChange((draft) => {
            const peerSlot = draft.tracks;
            if (!peerSlot) {
                throw new Error('Expected the peer tracks');
            }
            const keysIndex = peerSlot.tracks.findIndex((track) => track.id === 'track-keys');
            if (keysIndex < 0) {
                throw new Error('Expected the keys track');
            }
            peerSlot.tracks.splice(keysIndex, 1);
            peerSlot.tracks.unshift(peerKeys);
        });
        trackStore.hydrate({ keepLocalRuntimeState: true });

        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['track-keys', 'track-drums', 'track-bass']);
        expect(trackById('track-keys').gain).toBe(0.25);
        expect(trackById('track-keys').clips.some((clip) => clip.id === 'clip-keys')).toBe(true);

        flushAutomergeStorageWrites();
        const rawTracks = document.document().tracks?.tracks ?? [];
        expect(rawTracks.map((track) => track.id)).toEqual(['track-keys', 'track-drums', 'track-bass']);
        expect(rawTracks.find((track) => track.id === 'track-keys')?.gain).toBe(0.25);
        expect(
            rawTracks.find((track) => track.id === 'track-keys')?.clips.some((clip) => clip.id === 'clip-keys')
        ).toBe(true);
    });

    it('keeps the intended selection of a scoped write after the predecessor settles', () => {
        const document = createDocumentPort(baselineDoc());
        configureAutomergeStoragePort(document.port);
        resetAutomergeStorageProjections('root');
        trackStore.hydrate();

        const state = readTracks();
        const tracks = structuredClone(state.tracks);
        const drums = tracks.find((track) => track.id === 'track-drums');
        if (!drums) {
            throw new Error('Expected the drums track');
        }
        drums.gain = 0.5;
        trackStore.set({ ...state, tracks });

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            const current = readTracks();
            const nextTracks = structuredClone(current.tracks);
            const nextDrums = nextTracks.find((track) => track.id === 'track-drums');
            if (!nextDrums) {
                throw new Error('Expected the drums track');
            }
            nextDrums.name = 'Drums Scoped';
            trackStore.set({ ...current, tracks: nextTracks, selectedTrackId: 'track-bass' });
            expect(trackStore.value?.selectedTrackId).toBe('track-bass');
        });
        transaction.abort();
    });

    it('takes the document freeze state whole when a peer changed it', () => {
        const baseline = baselineDoc();
        const drums = baseline.tracks?.tracks.find((track) => track.id === 'track-drums');
        if (!drums) {
            throw new Error('Expected the drums track');
        }
        drums.freezeState = { status: 'stale', freezeId: 'old-freeze' };
        const document = createDocumentPort(baseline);
        configureAutomergeStoragePort(document.port);
        resetAutomergeStorageProjections('root');
        trackStore.hydrate();

        const state = readTracks();
        const tracks = structuredClone(state.tracks);
        const localDrums = tracks.find((track) => track.id === 'track-drums');
        if (!localDrums) {
            throw new Error('Expected the drums track');
        }
        localDrums.freezeState = { status: 'freezing', renderProgress: 0 };
        trackStore.set({ ...state, tracks });

        document.applyPeerChange((draft) => {
            const peerDrums = draft.tracks?.tracks.find((track) => track.id === 'track-drums');
            if (!peerDrums) {
                throw new Error('Expected the drums track');
            }
            peerDrums.freezeState = { status: 'unfrozen' };
        });
        trackStore.hydrate({ keepLocalRuntimeState: true });

        expect(trackById('track-drums').freezeState).toEqual({ status: 'unfrozen' });
    });

    it('keeps a pending nested record change the peer did not touch', () => {
        const document = createDocumentPort(baselineDoc());
        configureAutomergeStoragePort(document.port);
        resetAutomergeStorageProjections('root');
        trackStore.hydrate();

        const state = readTracks();
        const tracks = structuredClone(state.tracks);
        const localDrums = tracks.find((track) => track.id === 'track-drums');
        if (!localDrums) {
            throw new Error('Expected the drums track');
        }
        localDrums.freezeState = { status: 'freezing', renderProgress: 0.25 };
        trackStore.set({ ...state, tracks });

        document.applyPeerChange((draft) => {
            const peerDrums = draft.tracks?.tracks.find((track) => track.id === 'track-drums');
            if (!peerDrums) {
                throw new Error('Expected the drums track');
            }
            peerDrums.name = 'Drums Renamed';
        });
        trackStore.hydrate({ keepLocalRuntimeState: true });

        expect(trackById('track-drums').name).toBe('Drums Renamed');
        expect(trackById('track-drums').freezeState).toEqual({ status: 'freezing', renderProgress: 0.25 });
    });

    it('takes only a conflicted parameter leaf and keeps a disjoint sibling leaf', () => {
        const baseline = baselineDoc();
        const drums = baseline.tracks?.tracks.find((track) => track.id === 'track-drums');
        if (!drums) {
            throw new Error('Expected the drums track');
        }
        drums.devices = [
            {
                id: 'comp',
                name: 'Comp',
                type: 'compressor',
                bypassed: false,
                parameterValues: { threshold: -18, ratio: 3 },
            },
        ];
        const document = createDocumentPort(baseline);
        configureAutomergeStoragePort(document.port);
        resetAutomergeStorageProjections('root');
        trackStore.hydrate();

        const state = readTracks();
        const tracks = structuredClone(state.tracks);
        const localDrums = tracks.find((track) => track.id === 'track-drums');
        const localComp = localDrums?.devices.find((device) => device.id === 'comp');
        if (!localComp) {
            throw new Error('Expected the compressor');
        }
        localComp.parameterValues = { threshold: -15, ratio: 4 };
        trackStore.set({ ...state, tracks });

        document.applyPeerChange((draft) => {
            const peerComp = draft.tracks?.tracks
                .find((track) => track.id === 'track-drums')
                ?.devices.find((device) => device.id === 'comp');
            if (!peerComp) {
                throw new Error('Expected the compressor');
            }
            peerComp.parameterValues.threshold = -12;
        });
        trackStore.hydrate({ keepLocalRuntimeState: true });

        expect(trackById('track-drums').devices.find((device) => device.id === 'comp')?.parameterValues).toEqual({
            threshold: -12,
            ratio: 4,
        });
    });

    it('keeps a legacy dormant vca row at its pending position across a peer rename', () => {
        const initial = baselineDoc();
        initial.tracks!.tracks.splice(1, 0, legacyVcaTrack());
        const document = createDocumentPort(initial);
        configureAutomergeStoragePort(document.port);
        resetAutomergeStorageProjections('root');
        trackStore.hydrate();

        expect(readTracks().tracks.map((track) => track.id)).toEqual(['track-drums', 'track-bass']);
        const state = readTracks();
        const tracks = structuredClone(state.tracks);
        const vca = document.readTrack('track-legacy-vca');
        if (!vca) {
            throw new Error('Expected the legacy vca track in the document');
        }
        tracks.splice(1, 0, vca);
        const localDrums = tracks.find((track) => track.id === 'track-drums');
        if (!localDrums) {
            throw new Error('Expected the drums track');
        }
        localDrums.gain = 0.25;
        trackStore.set({ ...state, tracks });

        document.applyPeerChange((draft) => {
            const peerDrums = draft.tracks?.tracks.find((track) => track.id === 'track-drums');
            if (!peerDrums) {
                throw new Error('Expected the drums track');
            }
            peerDrums.name = 'Drums Renamed';
        });
        trackStore.hydrate({ keepLocalRuntimeState: true });

        expect(readTracks().tracks.map((track) => track.id)).toEqual(['track-drums', 'track-legacy-vca', 'track-bass']);
        expect(trackById('track-drums').gain).toBe(0.25);
        expect(trackById('track-drums').name).toBe('Drums Renamed');
        flushAutomergeStorageWrites();
        expect(document.document().tracks?.tracks.map((track) => track.id)).toEqual([
            'track-drums',
            'track-legacy-vca',
            'track-bass',
        ]);
    });

    it('keeps a peer edit to a legacy dormant vca row while rebasing a pending edit', () => {
        const initial = baselineDoc();
        initial.tracks!.tracks.splice(1, 0, legacyVcaTrack());
        const document = createDocumentPort(initial);
        configureAutomergeStoragePort(document.port);
        resetAutomergeStorageProjections('root');
        trackStore.hydrate();
        seedLegacyVcaPending(document);

        document.applyPeerChange((draft) => {
            const peerVca = draft.tracks?.tracks.find((track) => track.id === 'track-legacy-vca');
            if (!peerVca) {
                throw new Error('Expected the legacy vca track');
            }
            peerVca.name = 'Peer VCA';
        });
        trackStore.hydrate({ keepLocalRuntimeState: true });

        expect(trackById('track-legacy-vca').name).toBe('Peer VCA');
        expect(readTracks().tracks.map((track) => track.id)).toEqual(['track-drums', 'track-legacy-vca', 'track-bass']);
    });

    it('does not resurrect a legacy dormant vca row a peer deleted', () => {
        const initial = baselineDoc();
        initial.tracks!.tracks.splice(1, 0, legacyVcaTrack());
        const document = createDocumentPort(initial);
        configureAutomergeStoragePort(document.port);
        resetAutomergeStorageProjections('root');
        trackStore.hydrate();
        seedLegacyVcaPending(document);

        document.applyPeerChange((draft) => {
            const rows = draft.tracks?.tracks;
            if (!rows) {
                return;
            }
            const index = rows.findIndex((track) => track.id === 'track-legacy-vca');
            if (index >= 0) {
                rows.splice(index, 1);
            }
        });
        trackStore.hydrate({ keepLocalRuntimeState: true });

        expect(readTracks().tracks.map((track) => track.id)).toEqual(['track-drums', 'track-bass']);
        flushAutomergeStorageWrites();
        expect(document.document().tracks?.tracks.map((track) => track.id)).toEqual(['track-drums', 'track-bass']);
    });
});
