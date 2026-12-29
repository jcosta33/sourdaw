import { change, from, toJS, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { markerStore, trackStore, type MarkerStoreState } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { projectCrdtToStores } from '#/modules/CrdtDocument/useCases';
import { LEGACY_MIDI_PROBABILITY_SEED, midiStore, type MidiStoreState } from '#/modules/MIDI/stores';

import { arrangementStore } from '../../../stores/arrangementStore';
import { resetModuleStoresToDefault } from '../helpers/resetModuleStoresToDefault';

type RootDocument = {
    midi?: MidiStoreState;
    markers?: MarkerStoreState;
    [key: string]: unknown;
};

type TestPort = NonNullable<Parameters<typeof configureAutomergeStoragePort>[0]>;

function createPeer(initialDoc: Doc<RootDocument>): { getDoc: () => Doc<RootDocument>; port: TestPort } {
    let doc = initialDoc;
    return {
        getDoc: () => doc,
        port: {
            getDoc: () => doc,
            getSemanticMessage: () => undefined,
            hasDoc: (docId) => docId === 'root',
            mutateDoc: ({ changeFn }) => {
                doc = change(doc, (draft) => changeFn(draft));
            },
        },
    };
}

function persistedMidiState(): MidiStoreState {
    return {
        probabilitySeed: 0xdecafbad,
        notesByClipId: {
            'persisted-clip': [
                {
                    id: 'persisted-note',
                    pitch: 60,
                    startBeat: 0,
                    duration: 1,
                    velocity: 100,
                    probability: 50,
                },
            ],
        },
        ccByClipId: {},
        pitchBendByClipId: {},
    };
}

function defaultMidiState(): MidiStoreState {
    return {
        probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
        notesByClipId: {},
        ccByClipId: {},
        pitchBendByClipId: {},
        noteCoordinateFormat: 'clip-relative',
    };
}

function readMidiDocument(peer: ReturnType<typeof createPeer>): unknown {
    const midi = peer.getDoc().midi;
    if (midi === undefined) {
        return undefined;
    }
    return JSON.parse(JSON.stringify(midi));
}

function persistedMarkerState(): MarkerStoreState {
    return {
        markers: [{ id: 'persisted-marker', beat: 0, name: 'Horizon', color: 'blue' }],
        sections: [
            {
                id: 'persisted-section',
                startBeat: 0,
                endBeat: 64,
                name: 'Opening Section',
                color: 'purple',
            },
        ],
    };
}

function readMarkerDocument(peer: ReturnType<typeof createPeer>): unknown {
    const markers = peer.getDoc().markers;
    if (markers === undefined) {
        return undefined;
    }
    return JSON.parse(JSON.stringify(markers));
}

function arrangement_snapshot(id: string, tracks: ReturnType<typeof createTrack>[]) {
    return {
        id,
        name: id,
        tracks: { tracks, selectedTrackId: null },
        automation: { lanes: [] },
        midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
    };
}

describe('project-load MIDI hydration', () => {
    const frameCallbacks: FrameRequestCallback[] = [];

    beforeEach(() => {
        fillAudioEngineToken();
        configureAutomergeStoragePort(null);
        registerProjectSlotProjections();
        registerProjectLifecycle();
        flushAutomergeStorageWrites();
        midiStore.set(defaultMidiState());
        flushAutomergeStorageWrites();

        markerStore.set({ markers: [], sections: [] });
        flushAutomergeStorageWrites();
        frameCallbacks.length = 0;
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback): number => {
            frameCallbacks.push(callback);
            return frameCallbacks.length;
        });
        vi.stubGlobal('cancelAnimationFrame', vi.fn());
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        vi.unstubAllGlobals();
    });

    it('preserves persisted MIDI through reset, projection, and the deferred frame', () => {
        const persisted = persistedMidiState();
        const peer = createPeer(from<RootDocument>({ midi: persisted }));
        configureAutomergeStoragePort(peer.port);

        resetModuleStoresToDefault({
            resetGrooveTemplates: false,
            resetMidiState: false,
            resetYeastState: false,
        });
        projectCrdtToStores();

        while (frameCallbacks.length > 0) {
            frameCallbacks.shift()?.(100);
        }

        expect(midiStore.value).toEqual(persisted);
        expect(readMidiDocument(peer)).toEqual(persisted);
    });

    it('clears invalid MIDI routes in an inactive CRDT arrangement snapshot', () => {
        const inactive_destination = createTrack({
            id: 'inactive-destination',
            name: 'Inactive destination',
            kind: 'midi',
        });
        const persisted_arrangements = {
            arrangements: [
                arrangement_snapshot('active', []),
                arrangement_snapshot('inactive', [
                    {
                        ...createTrack({ id: 'inactive-dangling', name: 'Inactive dangling', kind: 'midi' }),
                        midiOutputTrackId: 'missing',
                    },
                    {
                        ...createTrack({ id: 'inactive-valid', name: 'Inactive valid', kind: 'midi' }),
                        midiOutputTrackId: 'inactive-destination',
                    },
                    inactive_destination,
                ]),
            ],
            activeArrangementId: 'active',
        };
        const peer = createPeer(from<RootDocument>({ arrangements: persisted_arrangements }));
        configureAutomergeStoragePort(peer.port);

        resetModuleStoresToDefault({
            resetGrooveTemplates: false,
            resetMidiState: false,
            resetYeastState: false,
        });
        projectCrdtToStores();

        while (frameCallbacks.length > 0) {
            frameCallbacks.shift()?.(100);
        }

        const inactive = arrangementStore.value?.arrangements.find((snapshot) => snapshot.id === 'inactive');
        expect(inactive?.tracks.tracks.map((track) => [track.id, track.midiOutputTrackId])).toEqual([
            ['inactive-dangling', null],
            ['inactive-valid', 'inactive-destination'],
            ['inactive-destination', null],
        ]);
    });

    it('preserves persisted arrangement sections through reset, projection, and the deferred frame', () => {
        const persisted = persistedMarkerState();
        const peer = createPeer(from<RootDocument>({ markers: persisted }));
        configureAutomergeStoragePort(peer.port);

        resetModuleStoresToDefault({
            resetGrooveTemplates: false,
            resetMidiState: false,
            resetYeastState: false,
        });
        projectCrdtToStores({ resetProjections: true });

        while (frameCallbacks.length > 0) {
            frameCallbacks.shift()?.(100);
        }

        expect(markerStore.value).toEqual(persisted);
        expect(readMarkerDocument(peer)).toEqual(persisted);
    });

    it('clears structurally invalid persisted MIDI routes when the CRDT track slot is projected', () => {
        const persistedTracks = {
            tracks: [
                { id: 'missing-destination', name: 'Missing destination', kind: 'midi', midiOutputTrackId: 'deleted' },
                { id: 'cycle-a', name: 'Cycle A', kind: 'midi', midiOutputTrackId: 'cycle-b' },
                { id: 'cycle-b', name: 'Cycle B', kind: 'midi', midiOutputTrackId: 'cycle-a' },
                { id: 'cycle-tail', name: 'Cycle tail', kind: 'midi', midiOutputTrackId: 'cycle-a' },
                {
                    id: 'to-disabled',
                    name: 'To disabled',
                    kind: 'midi',
                    midiOutputTrackId: 'disabled-destination',
                },
                {
                    id: 'disabled-destination',
                    name: 'Disabled destination',
                    kind: 'midi',
                    disabled: true,
                    midiOutputTrackId: null,
                },
                { id: 'to-frozen', name: 'To frozen', kind: 'midi', midiOutputTrackId: 'frozen-destination' },
                {
                    id: 'frozen-destination',
                    name: 'Frozen destination',
                    kind: 'midi',
                    frozen: true,
                    freezeState: { status: 'frozen', freezeId: 'fz', frozenBufferId: 'fb' },
                    midiOutputTrackId: null,
                },
                { id: 'valid-source', name: 'Valid source', kind: 'midi', midiOutputTrackId: 'valid-destination' },
                { id: 'valid-destination', name: 'Valid destination', kind: 'midi', midiOutputTrackId: null },
            ],
            selectedTrackId: null,
        };
        const peer = createPeer(from<RootDocument>({ tracks: persistedTracks }));
        configureAutomergeStoragePort(peer.port);

        resetModuleStoresToDefault({
            resetGrooveTemplates: false,
            resetMidiState: false,
            resetYeastState: false,
        });
        projectCrdtToStores({ resetProjections: true });

        const routes = Object.fromEntries(
            (trackStore.value?.tracks ?? []).map((track) => [track.id, track.midiOutputTrackId])
        );
        expect(routes).toEqual({
            'missing-destination': null,
            'cycle-a': null,
            'cycle-b': null,
            'cycle-tail': null,
            'to-disabled': 'disabled-destination',
            'disabled-destination': null,
            'to-frozen': 'frozen-destination',
            'frozen-destination': null,
            'valid-source': 'valid-destination',
            'valid-destination': null,
        });
        // The projection sanitizes its read model; it must not rewrite the
        // loaded CRDT document, and re-projecting gives the same repaired view.
        expect(toJS(peer.getDoc()).tracks).toEqual(persistedTracks);
        projectCrdtToStores({ resetProjections: true });
        expect(
            Object.fromEntries((trackStore.value?.tracks ?? []).map((track) => [track.id, track.midiOutputTrackId]))
        ).toEqual(routes);
    });

    it('projects the deterministic legacy default without writing a missing MIDI slot', () => {
        midiStore.set({
            probabilitySeed: 123,
            notesByClipId: { stale: [] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        flushAutomergeStorageWrites();
        const peer = createPeer(from<RootDocument>({}));
        configureAutomergeStoragePort(peer.port);
        expect(readMidiDocument(peer)).toBeUndefined();

        midiStore.hydrate();

        expect(midiStore.value).toEqual(defaultMidiState());
        expect(readMidiDocument(peer)).toBeUndefined();
    });
});
