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
import { automationStore } from '#/modules/Automation/stores';
import { setModulationDependencies } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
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
import { LEGACY_MIDI_PROBABILITY_SEED, midiStore } from '#/modules/MIDI/stores';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Track } from '../../../models/Track';
import { trackStore } from '../../../stores/trackStore';
import { ArrangementEventBus, setArrangementEventBus } from '../../../useCases/arrangementEventBus';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const notifyUserMock = vi.hoisted(() => vi.fn());
vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: notifyUserMock,
}));

class NoopArrangementEventBus extends ArrangementEventBus {
    async emit(): Promise<void> {}
}

// Restoring a removed track rebuilds its live strip; jsdom has no audio graph.
// The subject is project truth.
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

type MidiNote = {
    id: string;
    pitch: number;
    startBeat: number;
    duration: number;
    velocity: number;
};

type RootDocument = {
    actionHistory?: unknown;
    tracks: { tracks: Track[] };
    automation: { lanes: ReturnType<typeof lane>[] };
    midi: { notesByClipId: Record<string, MidiNote[]> };
};

type ProjectDocument = Omit<RootDocument, 'actionHistory'>;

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

function clip(id: string, trackId: string, startBeat: number, type: 'audio' | 'midi' = 'audio') {
    return ClipDummy.create({ id, trackId, name: id, startBeat, endBeat: startBeat + 4, type });
}

function dummyTrack(overrides: Partial<Track> & { id: string }): Track {
    const id = overrides.id;
    return TrackDummy.create({
        activeAlternativeId: `alt-${id}`,
        alternatives: [{ id: `alt-${id}`, name: 'Alternative 1', clips: [] }],
        ...overrides,
    });
}

function rootDocument(): RootDocument {
    const doc = getCrdtDoc<RootDocument>('root');
    if (!doc) {
        throw new Error('Expected the root document');
    }
    return doc;
}

/** The whole project as the document holds it; the action log grows with every command. */
function projectDocument(): ProjectDocument {
    const { actionHistory: _actionHistory, ...project }: RootDocument = Automerge.toJS(rootDocument());
    return project;
}

function documentTrackIds(): string[] {
    return projectDocument().tracks.tracks.map((track) => track.id);
}

function findTrack(doc: ProjectDocument, trackId: string): Track {
    const found = doc.tracks.tracks.find((candidate) => candidate.id === trackId);
    if (!found) {
        throw new Error(`Expected the document to hold track ${trackId}`);
    }
    return found;
}

/** A collaborator's write reaching this client: merged into the local root document as the sync route does. */
function applyPeerChange(change: (doc: RootDocument) => void): void {
    const current = rootDocument();
    const peer = Automerge.change(Automerge.clone(current), change);
    replaceCrdtDocInLineage({ id: 'root', doc: Automerge.merge(Automerge.clone(current), peer) });
    projectCrdtToStores();
}

function removeAllTracks(): Promise<void> {
    return executeAppAction({ type: 'removeAllTracks', payload: undefined }, { source: 'manual' });
}

/** Redoes the removal, checks it emptied the project down to the master bus, then undoes it. */
async function redoThenUndo(): Promise<void> {
    await redo();
    expect(documentTrackIds()).toEqual(['master']);
    await undo();
}

function seedArrangement(): void {
    midiStore.set({
        probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
        notesByClipId: {
            'clip-keys': [{ id: 'note-1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }],
        },
        ccByClipId: {},
        pitchBendByClipId: {},
    });
    flushAutomergeStorageWrites();
    trackStore.set({
        tracks: [
            dummyTrack({
                id: 'keys',
                name: 'Keys',
                kind: 'midi',
                clips: [clip('clip-keys', 'keys', 0, 'midi')],
            }),
            dummyTrack({ id: 'drums', name: 'Drums', kind: 'audio', clips: [clip('clip-drums', 'drums', 0)] }),
            dummyTrack({ id: 'bus', name: 'Bus', kind: 'bus' }),
            dummyTrack({ id: 'master', name: 'Master', kind: 'master' }),
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
    flushAutomergeStorageWrites();
    automationStore.set({ lanes: [lane('lane-keys', 'keys'), lane('lane-drums', 'drums')] });
    flushAutomergeStorageWrites();
}

const collaboratorEdits = [
    {
        edit: 'an automation lane a collaborator added',
        change: () =>
            applyPeerChange((doc) => {
                doc.automation.lanes.push(lane('lane-peer', 'keys'));
            }),
        read: (doc: ProjectDocument) => doc.automation.lanes.map((entry) => entry.id),
        expected: ['lane-keys', 'lane-drums', 'lane-peer'],
    },
    {
        edit: 'a track name a collaborator changed',
        change: () =>
            applyPeerChange((doc) => {
                findTrack(doc, 'keys').name = 'Keys (collaborator)';
            }),
        read: (doc: ProjectDocument) => findTrack(doc, 'keys').name,
        expected: 'Keys (collaborator)',
    },
    {
        edit: 'a clip a collaborator added',
        change: () =>
            applyPeerChange((doc) => {
                findTrack(doc, 'drums').clips.push(clip('clip-peer', 'drums', 8));
            }),
        read: (doc: ProjectDocument) => findTrack(doc, 'drums').clips.map((entry) => entry.id),
        expected: ['clip-drums', 'clip-peer'],
    },
    {
        edit: 'a whole track a collaborator added',
        change: () =>
            applyPeerChange((doc) => {
                doc.tracks.tracks.push(dummyTrack({ id: 'peer', name: 'Peer', kind: 'audio' }));
            }),
        read: (doc: ProjectDocument) => doc.tracks.tracks.map((entry) => entry.id),
        expected: ['keys', 'drums', 'bus', 'master', 'peer'],
    },
];

describe('removeAllTracks redo snapshot after a collaborator edit', () => {
    beforeEach(() => {
        notifyUserMock.mockClear();
        fillAudioEngineToken();
        fillCrdtDocumentRegisteredPorts();
        initInputMonitoringProjectAccess();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('remove all tracks redo snapshot integration');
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
        seedArrangement();
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it.each(collaboratorEdits)('keeps $edit through redo and undo', async ({ change, read, expected }) => {
        await removeAllTracks();
        await undo();
        change();
        const beforeRedo = projectDocument();
        expect(read(beforeRedo)).toEqual(expected);

        await redoThenUndo();

        expect(projectDocument()).toEqual(beforeRedo);
    });

    it('keeps the MIDI notes and track output a collaborator changed through redo and undo', async () => {
        await removeAllTracks();
        await undo();
        applyPeerChange((doc) => {
            const notes = doc.midi.notesByClipId['clip-keys'];
            const first = notes?.[0];
            if (!notes || !first) {
                throw new Error('Expected the document to hold the clip-keys notes');
            }
            first.velocity = 64;
            notes.push({ id: 'note-peer', pitch: 67, startBeat: 1, duration: 2, velocity: 90 });
            findTrack(doc, 'drums').outputId = 'bus';
        });
        const beforeRedo = projectDocument();
        expect(beforeRedo.midi.notesByClipId['clip-keys']).toMatchObject([
            { id: 'note-1', velocity: 64 },
            { id: 'note-peer', pitch: 67 },
        ]);
        expect(findTrack(beforeRedo, 'drums').outputId).toBe('bus');

        await redoThenUndo();

        expect(projectDocument()).toEqual(beforeRedo);
    });

    it('keeps the edits a collaborator made before each of two redos', async () => {
        await removeAllTracks();
        await undo();
        applyPeerChange((doc) => {
            findTrack(doc, 'keys').name = 'Keys (collaborator)';
        });
        await redoThenUndo();
        applyPeerChange((doc) => {
            findTrack(doc, 'drums').clips.push(clip('clip-peer', 'drums', 8));
        });
        const beforeSecondRedo = projectDocument();
        expect(findTrack(beforeSecondRedo, 'keys').name).toBe('Keys (collaborator)');
        expect(findTrack(beforeSecondRedo, 'drums').clips.map((entry) => entry.id)).toEqual([
            'clip-drums',
            'clip-peer',
        ]);

        await redoThenUndo();

        expect(projectDocument()).toEqual(beforeSecondRedo);
    });

    it('leaves only the master track when a collaborator deleted every other track before the redo', async () => {
        await removeAllTracks();
        await undo();
        applyPeerChange((doc) => {
            for (let index = doc.tracks.tracks.length - 1; index >= 0; index--) {
                if (doc.tracks.tracks[index]?.kind !== 'master') {
                    doc.tracks.tracks.splice(index, 1);
                }
            }
        });
        expect(documentTrackIds()).toEqual(['master']);

        await redo();
        expect(notifyUserMock).toHaveBeenCalledWith(expect.stringContaining('Cannot redo'), 'warning');
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect(undoHistoryStore.value?.future).toMatchObject([{ action: { type: 'removeAllTracks' } }]);

        await undo();

        expect(documentTrackIds()).toEqual(['master']);
    });

    it('keeps a track a collaborator deleted before the redo absent, and restores the rest', async () => {
        await removeAllTracks();
        await undo();
        applyPeerChange((doc) => {
            const index = doc.tracks.tracks.findIndex((candidate) => candidate.id === 'keys');
            if (index < 0) {
                throw new Error('Expected the document to hold track keys');
            }
            doc.tracks.tracks.splice(index, 1);
        });
        expect(documentTrackIds()).toEqual(['drums', 'bus', 'master']);

        await redoThenUndo();

        expect(documentTrackIds()).toEqual(['drums', 'bus', 'master']);
    });

    it('returns the original project after undo, redo and undo with no collaborator edit', async () => {
        const original = projectDocument();
        expect(documentTrackIds()).toEqual(['keys', 'drums', 'bus', 'master']);

        await removeAllTracks();
        expect(documentTrackIds()).toEqual(['master']);
        await undo();
        expect(projectDocument()).toEqual(original);

        await redoThenUndo();

        expect(projectDocument()).toEqual(original);
    });
});
