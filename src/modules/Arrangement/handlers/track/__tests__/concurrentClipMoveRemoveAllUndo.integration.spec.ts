import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { captureAgentProjectInspectionState } from '#/app/captureCommandBatchPreflightState';
import { initInputMonitoringProjectAccess } from '#/app/initInputMonitoringProjectAccess';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { automationStore } from '#/modules/Automation/stores';
import { setModulationDependencies } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    agentProjectInspectionPort,
    createCrdtDoc,
    findAutomergeProjectConflicts,
    getCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDocInLineage,
    resetCrdtProjectAuthority,
    sanitizeIncomingCrdtDocument,
} from '#/modules/CrdtDocument/useCases';
import { LEGACY_MIDI_PROBABILITY_SEED, midiStore } from '#/modules/MIDI/stores';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Track } from '../../../models/Track';
import { gainEnvelopeStore } from '../../../stores/gainEnvelopeStore';
import { trackStore } from '../../../stores/trackStore';
import { warpStateStore } from '../../../stores/warpStates';
import { ArrangementEventBus, setArrangementEventBus } from '../../../useCases/arrangementEventBus';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

const notifyUserMock = vi.hoisted(() => vi.fn());
vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: notifyUserMock,
}));

class NoopArrangementEventBus extends ArrangementEventBus {
    async emit(): Promise<void> {}
}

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

const LOSING_TRACK_ACTOR = 'f'.repeat(64);
const WINNING_TRACK_ACTOR = '1'.repeat(64);

type AutomationLane = NonNullable<typeof automationStore.value>['lanes'][number];

type RootDocument = {
    actionHistory?: unknown;
    tracks: { tracks: Track[]; selectedTrackId: string | null };
    automation: { lanes: AutomationLane[] };
    midi: {
        probabilitySeed?: string;
        notesByClipId: Record<
            string,
            { id: string; pitch: number; startBeat: number; duration: number; velocity: number }[]
        >;
        ccByClipId: Record<string, unknown>;
        pitchBendByClipId: Record<string, unknown>;
    };
};

type ProjectDocument = Omit<RootDocument, 'actionHistory'>;

function rootDocument(): Automerge.Doc<RootDocument> {
    const doc = getCrdtDoc<RootDocument>('root');
    if (!doc) {
        throw new Error('Expected the root document');
    }
    return doc;
}

function projectDocument(): ProjectDocument {
    const { actionHistory: _actionHistory, ...project }: RootDocument = Automerge.toJS(rootDocument());
    return project;
}

function makeTrack(overrides: Partial<Track> & { id: string }): Track {
    return TrackDummy.create({
        activeAlternativeId: `alt-${overrides.id}`,
        alternatives: [{ id: `alt-${overrides.id}`, name: 'Alternative 1', clips: [] }],
        ...overrides,
    });
}

function clipLane(id: string, trackId: string, clipId: string): AutomationLane {
    return {
        id,
        trackId,
        clipId,
        parameterId: 'gain',
        parameterName: 'Clip Gain',
        points: [{ id: 'pt-1', beat: 0, value: 0.5, curve: 'linear', tension: 0 }],
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: 0,
        maxValue: 1,
    };
}

function trackIdsHoldingClip(clipId: string): string[] {
    return (trackStore.value?.tracks ?? [])
        .filter((track) => track.clips.some((clip) => clip.id === clipId))
        .map((track) => track.id);
}

function seedProject(): void {
    midiStore.set({
        probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
        notesByClipId: {
            'clip-midi': [{ id: 'note-1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }],
        },
        ccByClipId: {},
        pitchBendByClipId: {},
    });
    flushAutomergeStorageWrites();
    gainEnvelopeStore.set({
        envelopes: {
            'clip-1': {
                clipId: 'clip-1',
                enabled: true,
                points: [{ id: 'env-1', beatOffset: 0.5, gainDb: -3 }],
            },
        },
    });
    flushAutomergeStorageWrites();
    warpStateStore.set({
        states: {
            'clip-1': {
                enabled: true,
                stretchMode: 'repitch',
                originalTempo: 120,
                markers: [{ id: 'wm-1', originalBeat: 0, warpedBeat: 0, origin: 'user' }],
            },
        },
    });
    flushAutomergeStorageWrites();
    automationStore.set({
        lanes: [clipLane('lane-clip-1', 'drums', 'clip-1')],
    });
    flushAutomergeStorageWrites();
    trackStore.set({
        tracks: [
            makeTrack({
                id: 'drums',
                name: 'Drums',
                kind: 'audio',
                clips: [ClipDummy.create({ id: 'clip-1', trackId: 'drums', name: 'Clip 1', startBeat: 0, endBeat: 4 })],
            }),
            makeTrack({
                id: 'keys',
                name: 'Keys',
                kind: 'midi',
                clips: [
                    ClipDummy.create({
                        id: 'clip-midi',
                        trackId: 'keys',
                        name: 'MIDI Clip',
                        type: 'midi',
                        startBeat: 0,
                        endBeat: 4,
                    }),
                ],
            }),
            makeTrack({ id: 'loops', name: 'Loops', kind: 'audio', clips: [] }),
            makeTrack({ id: 'perc', name: 'Perc', kind: 'audio', clips: [] }),
            makeTrack({ id: 'master', name: 'Master', kind: 'master', outputId: 'hw_out' }),
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
    flushAutomergeStorageWrites();
}

async function runPeerMove(
    baseDoc: Automerge.Doc<RootDocument>,
    actor: string,
    targetTrackId: string,
    startBeat: number,
    mode: 'moveClip' | 'moveClips' = 'moveClip',
    beforeMove?: (doc: Automerge.Doc<RootDocument>) => Automerge.Doc<RootDocument>
): Promise<Automerge.Doc<RootDocument>> {
    clearUndoHistory();
    resetActionReplayAuthority();
    const cloned = Automerge.clone(baseDoc, { actor });
    replaceCrdtDocInLineage({ id: 'root', doc: beforeMove ? beforeMove(cloned) : cloned });
    projectCrdtToStores({ resetProjections: true });
    if (mode === 'moveClips') {
        await executeAppAction(
            {
                type: 'moveClips',
                payload: { moves: [{ clipId: 'clip-1', trackId: targetTrackId, startBeat }], ripple: false },
            },
            { source: 'manual' }
        );
    } else {
        await executeAppAction(
            { type: 'moveClip', payload: { clipId: 'clip-1', trackId: targetTrackId, startBeat } },
            { source: 'manual' }
        );
    }
    flushAutomergeStorageWrites();
    return Automerge.clone(rootDocument());
}

async function removeAllUndoRedoUndo(): Promise<void> {
    clearUndoHistory();
    resetActionReplayAuthority();
    await executeAppAction({ type: 'removeAllTracks', payload: undefined }, { source: 'manual' });
    expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['master']);
    await undo();
    expect(notifyUserMock).not.toHaveBeenCalledWith(expect.stringContaining('Cannot undo'), expect.anything());
    await redo();
    expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['master']);
    await undo();
    expect(notifyUserMock).not.toHaveBeenCalledWith(expect.stringContaining('Cannot undo'), expect.anything());
}

describe('#9035 concurrent cross-track clip move convergence and removeAllTracks undo', () => {
    beforeEach(() => {
        notifyUserMock.mockClear();
        fillAudioEngineToken();
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        initInputMonitoringProjectAccess();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('concurrent clip move integration');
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
        seedProject();
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        agentProjectRepairStateStore.set(null);
        fillCrdtDocumentRegisteredPorts();
    });

    it('Route A: converges across peer merge orders, retargets clip automation, survives undo/redo, and does not resurrect', async () => {
        const baseDoc = Automerge.clone(rootDocument());
        const docA = await runPeerMove(baseDoc, LOSING_TRACK_ACTOR, 'perc', 4, 'moveClip', (doc) =>
            Automerge.change(doc, (draft) => {
                // Advance docA's Lamport clock past docB's so raw Automerge LWW on
                // lane.trackId picks the losing track ('perc') while 'loops' wins clip-1.
                const perc = draft.tracks.tracks.find((track) => track.id === 'perc');
                if (perc) {
                    perc.notes = 'peer-a';
                }
            })
        );
        const docB = await runPeerMove(baseDoc, WINNING_TRACK_ACTOR, 'loops', 8);

        const rawAB = Automerge.merge(Automerge.clone(docA), Automerge.clone(docB));
        expect(rawAB.automation.lanes.find((lane) => lane.id === 'lane-clip-1')?.trackId).toBe('perc');

        const settledAB = sanitizeIncomingCrdtDocument(
            Automerge.merge(Automerge.clone(docA), Automerge.clone(docB))
        ) as Automerge.Doc<RootDocument>;
        const settledBA = sanitizeIncomingCrdtDocument(
            Automerge.merge(Automerge.clone(docB), Automerge.clone(docA))
        ) as Automerge.Doc<RootDocument>;

        const mergedSettled = Automerge.merge(Automerge.clone(settledAB), Automerge.clone(settledBA));
        expect(
            findAutomergeProjectConflicts({ document: mergedSettled }).filter((c) => c.path[0] === 'tracks')
        ).toEqual([]);
        expect(Automerge.toJS(settledAB).tracks).toEqual(Automerge.toJS(settledBA).tracks);
        expect(Automerge.toJS(settledAB).automation).toEqual(Automerge.toJS(settledBA).automation);
        expect(Automerge.toJS(mergedSettled).tracks).toEqual(Automerge.toJS(settledAB).tracks);
        expect(Automerge.toJS(mergedSettled).automation).toEqual(Automerge.toJS(settledAB).automation);
        expect(settledAB.automation.lanes.find((lane) => lane.id === 'lane-clip-1')?.trackId).toBe('loops');
        expect(settledBA.automation.lanes.find((lane) => lane.id === 'lane-clip-1')?.trackId).toBe('loops');

        agentProjectInspectionPort.setProvider(captureAgentProjectInspectionState);
        replaceCrdtDocInLineage({ id: 'root', doc: mergedSettled });
        projectCrdtToStores();

        expect(agentProjectRepairStateStore.value).toBeNull();
        expect(trackIdsHoldingClip('clip-1')).toEqual(['loops']);

        const convergedBeforeRemoveAll = projectDocument();
        await removeAllUndoRedoUndo();

        expect(projectDocument()).toEqual(convergedBeforeRemoveAll);
        expect(midiStore.value?.notesByClipId['clip-midi']).toEqual([
            { id: 'note-1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 },
        ]);
        expect(gainEnvelopeStore.value?.envelopes['clip-1']?.points).toEqual([
            { id: 'env-1', beatOffset: 0.5, gainDb: -3 },
        ]);
        expect(warpStateStore.value?.states['clip-1']).toMatchObject({
            enabled: true,
            stretchMode: 'repitch',
            originalTempo: 120,
        });
        expect(automationStore.value?.lanes.find((lane) => lane.id === 'lane-clip-1')?.trackId).toBe('loops');

        await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-1' } }, { source: 'manual' });
        flushAutomergeStorageWrites();
        projectCrdtToStores();
        expect(trackIdsHoldingClip('clip-1')).toEqual([]);
        expect(agentProjectRepairStateStore.value).toBeNull();
    });

    it('Route B: direct merged doc projection deduplicates unsettled merge without clip automation and undo/redo succeed', async () => {
        automationStore.set({ lanes: [] });
        flushAutomergeStorageWrites();

        const baseDoc = Automerge.clone(rootDocument());
        const docA = await runPeerMove(baseDoc, LOSING_TRACK_ACTOR, 'perc', 4);
        const docB = await runPeerMove(baseDoc, WINNING_TRACK_ACTOR, 'loops', 8);
        const merged = Automerge.merge(docA, docB);

        fillCrdtDocumentRegisteredPorts();
        agentProjectRepairStateStore.set(null);
        replaceCrdtDocInLineage({ id: 'root', doc: merged });
        projectCrdtToStores();

        expect(trackIdsHoldingClip('clip-1')).toEqual(['loops']);
        await removeAllUndoRedoUndo();
        expect(trackIdsHoldingClip('clip-1')).toEqual(['loops']);
    });

    it('Route C: concurrent moveClips settles cleanly under real inspection and survives undo/redo', async () => {
        const baseDoc = Automerge.clone(rootDocument());
        const docA = await runPeerMove(baseDoc, LOSING_TRACK_ACTOR, 'perc', 4, 'moveClips', (doc) =>
            Automerge.change(doc, (draft) => {
                const perc = draft.tracks.tracks.find((track) => track.id === 'perc');
                if (perc) {
                    perc.notes = 'peer-a';
                }
            })
        );
        const docB = await runPeerMove(baseDoc, WINNING_TRACK_ACTOR, 'loops', 8, 'moveClips');

        const rawMerged = Automerge.merge(Automerge.clone(docA), Automerge.clone(docB));
        expect(rawMerged.automation.lanes.find((lane) => lane.id === 'lane-clip-1')?.trackId).toBe('perc');

        const settled = sanitizeIncomingCrdtDocument(rawMerged) as Automerge.Doc<RootDocument>;
        agentProjectInspectionPort.setProvider(captureAgentProjectInspectionState);
        replaceCrdtDocInLineage({ id: 'root', doc: settled });
        projectCrdtToStores();

        expect(agentProjectRepairStateStore.value).toBeNull();
        expect(trackIdsHoldingClip('clip-1')).toEqual(['loops']);
        await removeAllUndoRedoUndo();
        expect(trackIdsHoldingClip('clip-1')).toEqual(['loops']);
        expect(automationStore.value?.lanes.find((lane) => lane.id === 'lane-clip-1')?.trackId).toBe('loops');
    });

    it('settles concurrent moveClip and alternative switch with live clip winning over inactive alternative', async () => {
        trackStore.set({
            tracks: (trackStore.value?.tracks ?? []).map((track) => {
                if (track.id !== 'drums') {
                    return track;
                }
                return {
                    ...track,
                    alternatives: [
                        { id: 'alt-drums', name: 'Alternative 1', clips: [] },
                        { id: 'alt-drums-2', name: 'Alternative 2', clips: [] },
                    ],
                };
            }),
            selectedTrackId: null,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();

        const baseDoc = Automerge.clone(rootDocument());
        const movedDoc = await runPeerMove(baseDoc, WINNING_TRACK_ACTOR, 'perc', 4);

        clearUndoHistory();
        resetActionReplayAuthority();
        replaceCrdtDocInLineage({ id: 'root', doc: Automerge.clone(baseDoc, { actor: LOSING_TRACK_ACTOR }) });
        projectCrdtToStores({ resetProjections: true });
        await executeAppAction(
            { type: 'switchTrackAlternative', payload: { trackId: 'drums', alternativeId: 'alt-drums-2' } },
            { source: 'manual' }
        );
        flushAutomergeStorageWrites();
        const switchedDoc = Automerge.clone(rootDocument());

        const settled = sanitizeIncomingCrdtDocument(
            Automerge.merge(switchedDoc, movedDoc)
        ) as Automerge.Doc<RootDocument>;
        agentProjectInspectionPort.setProvider(captureAgentProjectInspectionState);
        replaceCrdtDocInLineage({ id: 'root', doc: settled });
        projectCrdtToStores();

        expect(agentProjectRepairStateStore.value).toBeNull();
        expect(trackIdsHoldingClip('clip-1')).toEqual(['perc']);
        const drums = trackStore.value?.tracks.find((track) => track.id === 'drums');
        expect(drums?.alternatives.find((alt) => alt.id === 'alt-drums')?.clips).toEqual([]);
        await removeAllUndoRedoUndo();
        expect(trackIdsHoldingClip('clip-1')).toEqual(['perc']);
    });

    it('settles concurrent moves of the same clip to the same track at different beats', async () => {
        const baseDoc = Automerge.clone(rootDocument());
        const docA = await runPeerMove(baseDoc, LOSING_TRACK_ACTOR, 'perc', 4);
        const docB = await runPeerMove(baseDoc, WINNING_TRACK_ACTOR, 'perc', 8);

        const settled = sanitizeIncomingCrdtDocument(Automerge.merge(docA, docB)) as Automerge.Doc<RootDocument>;
        agentProjectInspectionPort.setProvider(captureAgentProjectInspectionState);
        replaceCrdtDocInLineage({ id: 'root', doc: settled });
        projectCrdtToStores();

        expect(agentProjectRepairStateStore.value).toBeNull();
        const perc = trackStore.value?.tracks.find((track) => track.id === 'perc');
        expect(perc?.clips.filter((clip) => clip.id === 'clip-1')).toHaveLength(1);
        await removeAllUndoRedoUndo();
        expect(
            trackStore.value?.tracks.find((track) => track.id === 'perc')?.clips.filter((c) => c.id === 'clip-1')
        ).toHaveLength(1);
    });

    it('preserves active alternative stale snapshot when moving a clip to a later-sorting track (#8460/#8517)', async () => {
        const staleClip = ClipDummy.create({
            id: 'clip-1',
            trackId: 'drums',
            name: 'Clip 1',
            startBeat: 0,
            endBeat: 4,
        });
        trackStore.set({
            tracks: [
                makeTrack({
                    id: 'drums',
                    name: 'Drums',
                    kind: 'audio',
                    clips: [staleClip],
                    alternatives: [{ id: 'alt-drums', name: 'Alternative 1', clips: [staleClip] }],
                }),
                makeTrack({ id: 'zebra', name: 'Zebra', kind: 'audio', clips: [] }),
                makeTrack({ id: 'master', name: 'Master', kind: 'master', outputId: 'hw_out' }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();

        await executeAppAction(
            { type: 'moveClip', payload: { clipId: 'clip-1', trackId: 'zebra', startBeat: 8 } },
            { source: 'manual' }
        );
        flushAutomergeStorageWrites();

        const settled = sanitizeIncomingCrdtDocument(Automerge.clone(rootDocument())) as Automerge.Doc<RootDocument>;
        expect(settled.tracks.tracks.find((track) => track.id === 'zebra')?.clips.map((c) => c.id)).toEqual(['clip-1']);
        expect(
            settled.tracks.tracks
                .find((track) => track.id === 'drums')
                ?.alternatives.find((alt) => alt.id === 'alt-drums')
                ?.clips.map((c) => c.id)
        ).toEqual(['clip-1']);

        replaceCrdtDocInLineage({ id: 'root', doc: settled });
        projectCrdtToStores();
        expect(trackIdsHoldingClip('clip-1')).toEqual(['zebra']);
        expect(
            trackStore.value?.tracks
                .find((track) => track.id === 'drums')
                ?.alternatives.find((alt) => alt.id === 'alt-drums')
                ?.clips.map((c) => c.id)
        ).toEqual(['clip-1']);
    });
});
