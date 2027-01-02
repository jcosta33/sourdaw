import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { initInputMonitoringProjectAccess } from '#/app/initInputMonitoringProjectAccess';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { automationStore, modulationStore } from '#/modules/Automation/stores';
import { setModulationDependencies } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDocInLineage,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { sidechainStore } from '#/modules/Routing/stores';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore, type Track } from '../../../stores/trackStore';
import { ArrangementEventBus, setArrangementEventBus } from '../../../useCases/arrangementEventBus';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

class NoopArrangementEventBus extends ArrangementEventBus {
    async emit(): Promise<void> {}
}

// Removing and restoring a track tears down and rebuilds engine state that jsdom
// has no audio graph for. The subject is project truth.
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    getAudioContext: vi.fn(() => ({ currentTime: 0, sampleRate: 48000 })),
    getAudioDevices: vi.fn(() => Promise.resolve([])),
    getTrackAnalyser: vi.fn(() => null),
    getMasterAnalyser: vi.fn(() => null),
    initializeTrackStripFromSnapshot: vi.fn(() => ({ acceptance: 'accepted', application: 'applied' })),
    wireSidechainRoute: vi.fn(),
    unwireSidechainRoute: vi.fn(),
}));

vi.mock('../../../useCases/projectTrackToLiveStrip', () => ({
    projectTrackToLiveStrip: vi.fn(),
}));

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

type RootDocument = {
    actionHistory?: unknown;
    tracks: { tracks: Pick<Track, 'id' | 'name' | 'outputId' | 'sends'>[] };
    automation: { lanes: ReturnType<typeof lane>[] };
    takeLanes?: { lanes: { id: string }[] };
    sidechainRoutes?: { routes: { id: string }[] };
    modulation?: { modulators: { id: string; mappings: { targetTrackId: string; targetParamId: string }[] }[] };
};

function lane(id: string, trackId: string) {
    return {
        id,
        trackId,
        parameterId: `param-${id}`,
        parameterName: id,
        points: [],
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: 0,
        maxValue: 1,
    };
}

function route(id: string, sourceTrackId: string, targetTrackId: string) {
    return {
        id,
        sourceTrackId,
        targetTrackId,
        targetDeviceId: `device-${id}`,
        targetParameterId: 'sidechain',
        gain: 1,
        tap: 'pre-fader' as const,
    };
}

function mapping(targetTrackId: string, targetParamId: string) {
    return { targetTrackId, targetDeviceId: `device-${targetTrackId}`, targetParamId, amount: 0.5 };
}

function modulator(id: string, trackId: string, mappings: ReturnType<typeof mapping>[]) {
    return {
        id,
        name: id,
        trackId,
        kind: 'lfo' as const,
        config: {
            kind: 'lfo' as const,
            waveform: 'sine' as const,
            rate: 1,
            sync: false,
            phase: 0,
            depth: 0.5,
        },
        mappings,
        enabled: true,
    };
}

function dummyTrack(overrides: Partial<Track> & { id: string }): Track {
    const id = overrides.id;
    return TrackDummy.create({
        activeAlternativeId: `alt-${id}`,
        alternatives: [{ id: `alt-${id}`, name: 'Alternative 1', clips: [] }],
        ...overrides,
    });
}

function seedTracks(...trackIds: string[]): void {
    trackStore.set({
        tracks: trackIds.map((id) => dummyTrack({ id, name: id, kind: 'audio' })),
        selectedTrackId: null,
        ghostClips: [],
    });
    flushAutomergeStorageWrites();
}

/** Seeds lanes named after their owning track: `a2` belongs to track `a`. */
function seedLanes(...laneIds: string[]): void {
    automationStore.set({ lanes: laneIds.map((id) => lane(id, id.slice(0, 1))) });
    flushAutomergeStorageWrites();
}

function rootDocument(): RootDocument {
    const doc = getCrdtDoc<RootDocument>('root');
    if (!doc) {
        throw new Error('Expected the root document');
    }
    return doc;
}

/** The raw document as plain data, without the audit trail an undo only marks. */
function projectDocument(): Omit<RootDocument, 'actionHistory'> {
    const { actionHistory: _actionHistory, ...project }: RootDocument = Automerge.toJS(rootDocument());
    return project;
}

/** The lane ids in the raw document and in its store projection. */
function laneOrder() {
    return {
        document: rootDocument().automation.lanes.map((entry) => entry.id),
        store: automationStore.value?.lanes.map((entry) => entry.id),
    };
}

function inBoth(...laneIds: string[]) {
    return { document: laneIds, store: laneIds };
}

/** The track ids in the raw document and in its store projection. */
function trackOrder() {
    return {
        document: rootDocument().tracks.tracks.map((track) => track.id),
        store: trackStore.value?.tracks.map((track) => track.id),
    };
}

/** A collaborator puts a new track `n` in front of the others. */
function addPeerTrackAtFront(): void {
    const template = Automerge.toJS(rootDocument()).tracks.tracks[0];
    if (!template) {
        throw new Error('Expected a track to copy');
    }
    applyPeerChange((doc) => {
        doc.tracks.tracks.unshift({ ...template, id: 'n', name: 'n' });
    });
}

/** A collaborator deletes these tracks. */
function deletePeerTracks(...trackIds: string[]): void {
    applyPeerChange((doc) => {
        for (const trackId of trackIds) {
            const index = doc.tracks.tracks.findIndex((track) => track.id === trackId);
            doc.tracks.tracks.splice(index, 1);
        }
    });
}

function remove(trackId: string): Promise<void> {
    return executeAppAction({ type: 'removeTrack', payload: { trackId } }, { source: 'manual' });
}

/** Seeds the named buses and a track `a` that sends to some of them, each at its own level. */
function seedSendingTrack({ busIds, sentBusIds }: { busIds: string[]; sentBusIds: string[] }): void {
    const sends = sentBusIds.map((busId, index) => ({ busId, level: (index + 1) / 10, preFader: false }));
    trackStore.set({
        tracks: [
            ...busIds.map((id) => dummyTrack({ id, name: id, kind: 'bus' })),
            dummyTrack({ id: 'a', name: 'a', kind: 'audio', sends }),
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
    flushAutomergeStorageWrites();
}

function sentBusIds() {
    return trackStore.value?.tracks.find((track) => track.id === 'a')?.sends.map((send) => send.busId);
}

async function removeInOneBatch(...trackIds: string[]): Promise<void> {
    const result = await executeAppActionBatch(
        trackIds.map((trackId) => ({ type: 'removeTrack' as const, payload: { trackId } })),
        { groupId: 'remove-together', groupLabel: 'Remove together' }
    );
    expect(result.status).toBe('committed');
}

/** A collaborator's later write, merged into the root document in lineage and re-projected. */
function applyPeerChange(change: (doc: RootDocument) => void): void {
    const current = rootDocument();
    const peer = Automerge.change(Automerge.clone(current), change);
    replaceCrdtDocInLineage({ id: 'root', doc: Automerge.merge(Automerge.clone(current), peer) });
    projectCrdtToStores();
}

describe('removeTrack undo returns removed rows to their places', () => {
    beforeEach(() => {
        fillAudioEngineToken();
        fillCrdtDocumentRegisteredPorts();
        initInputMonitoringProjectAccess();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('remove track undo order integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        projectCrdtToStores();
        setArrangementEventBus(new NoopArrangementEventBus());
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        setModulationDependencies({
            updateDeviceParam: vi.fn(),
            getPluginParamRange: () => ({ min: 0, max: 1, defaultValue: 0.5, automatable: true }),
            quantiseValue: ({ value }) => value,
        });
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('returns a lane to its place on undo, and again after redo', async () => {
        seedTracks('a', 'b');
        seedLanes('a1', 'b1');

        await remove('a');
        expect(laneOrder()).toEqual(inBoth('b1'));
        await undo();
        expect(laneOrder()).toEqual(inBoth('a1', 'b1'));

        await redo();
        expect(laneOrder()).toEqual(inBoth('b1'));
        await undo();
        expect(laneOrder()).toEqual(inBoth('a1', 'b1'));
    });

    it('returns several interleaved lanes to their places', async () => {
        seedTracks('a', 'b', 'c');
        seedLanes('b1', 'a1', 'c1', 'a2', 'b2', 'a3');

        await remove('a');
        await undo();

        expect(laneOrder()).toEqual(inBoth('b1', 'a1', 'c1', 'a2', 'b2', 'a3'));
    });

    it('adds no modulation, sidechain or take-lane slot to a document that had none', async () => {
        seedTracks('a', 'b');
        seedLanes('a1', 'b1');
        const before = projectDocument();
        expect(Object.keys(before)).not.toContain('modulation');
        expect(Object.keys(before)).not.toContain('sidechainRoutes');
        expect(Object.keys(before)).not.toContain('takeLanes');

        await remove('a');
        await undo();

        expect(projectDocument()).toEqual(before);
    });

    it('returns take lanes, sidechain routes, modulators and incoming mappings to their places', async () => {
        seedTracks('a', 'b', 'c');
        seedLanes();
        takeLaneStore.set({
            lanes: ['b', 'a', 'c'].map((trackId) => ({
                id: `take-lane-${trackId}`,
                trackId,
                takes: [],
                activeCompRegions: [],
            })),
        });
        sidechainStore.set({
            routes: [
                route('r1', 'b', 'c'),
                route('r2', 'a', 'b'),
                route('r3', 'c', 'b'),
                route('r4', 'b', 'a'),
                route('r5', 'c', 'c'),
            ],
        });
        modulationStore.set({
            modulators: [
                modulator('m-b', 'b', [
                    mapping('c', 'p1'),
                    mapping('a', 'p1'),
                    mapping('c', 'p2'),
                    mapping('a', 'p2'),
                    mapping('b', 'p1'),
                ]),
                modulator('m-a1', 'a', []),
                modulator('m-c', 'c', [mapping('a', 'p3'), mapping('c', 'p3')]),
                modulator('m-a2', 'a', []),
            ],
        });
        flushAutomergeStorageWrites();
        const before = projectDocument();
        expect(before.takeLanes?.lanes).toHaveLength(3);
        expect(before.sidechainRoutes?.routes).toHaveLength(5);
        expect(before.modulation?.modulators).toHaveLength(4);

        await remove('a');
        expect(rootDocument().modulation?.modulators.map((entry) => entry.id)).toEqual(['m-b', 'm-c']);
        await undo();

        expect(projectDocument()).toEqual(before);
        expect(takeLaneStore.value?.lanes).toEqual(before.takeLanes?.lanes);
        expect(sidechainStore.value?.routes).toEqual(before.sidechainRoutes?.routes);
        expect(modulationStore.value?.modulators).toEqual(before.modulation?.modulators);

        await redo();
        expect(trackOrder()).toEqual({ document: ['b', 'c'], store: ['b', 'c'] });
        await undo();
        expect(projectDocument()).toEqual(before);
    });

    it('returns lanes to their places after a grouped removal of two tracks', async () => {
        seedTracks('a', 'b', 'c');
        seedLanes('a1', 'b1', 'c1', 'a2', 'b2');

        const result = await executeAppActionBatch(
            [
                { type: 'removeTrack', payload: { trackId: 'a' } },
                { type: 'removeTrack', payload: { trackId: 'b' } },
            ],
            { groupId: 'remove-two-tracks', groupLabel: 'Remove 2 tracks' }
        );
        expect(result.status).toBe('committed');
        expect(laneOrder()).toEqual(inBoth('c1'));
        await undo();

        expect(laneOrder()).toEqual(inBoth('a1', 'b1', 'c1', 'a2', 'b2'));
    });

    it('returns every lane to its place after removing all tracks', async () => {
        seedTracks('a', 'b');
        seedLanes('a1', 'b1', 'a2', 'b2');
        const before = projectDocument();

        await executeAppActionBatch([{ type: 'removeAllTracks', payload: undefined }]);
        expect(laneOrder()).toEqual(inBoth());
        await undo();

        expect(laneOrder()).toEqual(inBoth('a1', 'b1', 'a2', 'b2'));
        expect(projectDocument()).toEqual(before);
    });

    it('puts lanes back beside their surviving neighbours after a collaborator edit', async () => {
        seedTracks('a', 'b', 'c');
        seedLanes('b1', 'a1', 'c1', 'a2');

        await remove('a');
        applyPeerChange((doc) => {
            doc.automation.lanes.unshift(lane('p1', 'b'), lane('p2', 'b'));
            const removedIndex = doc.automation.lanes.findIndex((entry) => entry.id === 'b1');
            doc.automation.lanes.splice(removedIndex, 1);
        });
        expect(laneOrder()).toEqual(inBoth('p1', 'p2', 'c1'));
        await undo();

        expect(laneOrder()).toEqual(inBoth('p1', 'p2', 'a1', 'c1', 'a2'));
    });

    it.each([
        { edit: 'adds a track at the front', change: addPeerTrackAtFront, expected: ['n', 'p', 'q', 'a', 'b', 'c'] },
        {
            edit: 'deletes an earlier track',
            change: () => deletePeerTracks('p'),
            expected: ['q', 'a', 'b', 'c'],
        },
        {
            edit: 'deletes every earlier track',
            change: () => deletePeerTracks('p', 'q'),
            expected: ['a', 'b', 'c'],
        },
    ])('puts a track back beside its neighbours after a collaborator $edit', async ({ change, expected }) => {
        seedTracks('p', 'q', 'a', 'b', 'c');

        await remove('a');
        change();
        await undo();

        expect(trackOrder()).toEqual({ document: expected, store: expected });
    });

    it('puts two tracks removed together back beside their neighbours after a collaborator edit', async () => {
        seedTracks('p', 'a', 'q', 'b', 'c');

        await removeInOneBatch('a', 'b');
        addPeerTrackAtFront();
        await undo();

        const expected = ['n', 'p', 'a', 'q', 'b', 'c'];
        expect(trackOrder()).toEqual({ document: expected, store: expected });
    });

    it('keeps send order when a bus is removed together with the track sending to it', async () => {
        seedSendingTrack({ busIds: ['x', 'y'], sentBusIds: ['x', 'y'] });
        const before = projectDocument();

        await removeInOneBatch('x', 'a');
        await undo();

        expect(sentBusIds()).toEqual(['x', 'y']);
        expect(projectDocument()).toEqual(before);
    });

    it('restores shared return sends on surviving MIDI feeders through undo, redo and a second undo', async () => {
        const firstSends = [
            { busId: 'shared-return', level: 0.35, preFader: true },
            { busId: 'other-return', level: 0.15, preFader: false },
        ];
        const secondSends = [
            { busId: 'other-return', level: 0.65, preFader: true },
            { busId: 'shared-return', level: 0.8, preFader: false },
        ];
        trackStore.set({
            tracks: [
                dummyTrack({ id: 'master', name: 'Master', kind: 'master', outputId: 'hw_out' }),
                dummyTrack({
                    id: 'first',
                    name: 'First feeder',
                    kind: 'midi',
                    outputId: 'master',
                    sends: firstSends,
                }),
                dummyTrack({ id: 'shared-return', name: 'Shared return', kind: 'bus', outputId: 'master' }),
                dummyTrack({
                    id: 'second',
                    name: 'Second feeder',
                    kind: 'midi',
                    outputId: 'master',
                    sends: secondSends,
                }),
                dummyTrack({ id: 'other-return', name: 'Other return', kind: 'bus', outputId: 'master' }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();

        const baseline = [
            { id: 'master', outputId: 'hw_out', sends: [] },
            {
                id: 'first',
                outputId: 'master',
                sends: [
                    { busId: 'shared-return', level: 0.35, preFader: true },
                    { busId: 'other-return', level: 0.15, preFader: false },
                ],
            },
            { id: 'shared-return', outputId: 'master', sends: [] },
            {
                id: 'second',
                outputId: 'master',
                sends: [
                    { busId: 'other-return', level: 0.65, preFader: true },
                    { busId: 'shared-return', level: 0.8, preFader: false },
                ],
            },
            { id: 'other-return', outputId: 'master', sends: [] },
        ];
        const removed = [
            { id: 'master', outputId: 'hw_out', sends: [] },
            { id: 'first', outputId: 'master', sends: [{ busId: 'other-return', level: 0.15, preFader: false }] },
            { id: 'second', outputId: 'master', sends: [{ busId: 'other-return', level: 0.65, preFader: true }] },
            { id: 'other-return', outputId: 'master', sends: [] },
        ];

        function expectRouting(expected: Pick<Track, 'id' | 'outputId' | 'sends'>[]): void {
            const documentRouting = rootDocument().tracks.tracks.map(({ id, outputId, sends }) => ({
                id,
                outputId,
                sends,
            }));
            const storeRouting = trackStore.value?.tracks.map(({ id, outputId, sends }) => ({
                id,
                outputId,
                sends,
            }));
            expect(documentRouting).toEqual(expected);
            expect(storeRouting).toEqual(expected);
        }

        expectRouting(baseline);
        await remove('shared-return');
        expectRouting(removed);

        await undo();
        expectRouting(baseline);
        await redo();
        expectRouting(removed);
        await undo();
        expectRouting(baseline);
    });

    it.each([
        ['x', 'z'],
        ['z', 'x'],
    ])('keeps send order when buses %s and %s are removed before their sender', async (first, second) => {
        seedSendingTrack({ busIds: ['x', 'z'], sentBusIds: ['x', 'z'] });
        const before = projectDocument();

        await removeInOneBatch(first, second, 'a');
        await undo();

        expect(sentBusIds()).toEqual(['x', 'z']);
        expect(projectDocument()).toEqual(before);
    });

    it('restores a payload recorded without the captured order: track at its index, lanes at the end', async () => {
        seedTracks('a', 'b');
        seedLanes('a1', 'b1');
        await remove('a');
        const entry = undoHistoryStore.value?.past.at(-1);
        if (entry?.kind !== 'action' || entry.inverseAction?.type !== 'restoreTrack') {
            throw new Error('Expected the removal to record a restoreTrack inverse');
        }
        const { listOrder: _listOrder, ...legacyPayload } = entry.inverseAction.payload;

        await executeAppAction({ type: 'restoreTrack', payload: legacyPayload }, { source: 'manual' });

        expect(laneOrder()).toEqual(inBoth('b1', 'a1'));
        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['a', 'b']);
    });
});
