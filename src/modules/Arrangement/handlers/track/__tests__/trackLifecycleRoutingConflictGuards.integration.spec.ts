import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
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
    mutateCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Track } from '../../../models/Track';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { ArrangementEventBus, setArrangementEventBus } from '../../../useCases/arrangementEventBus';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

class NoopArrangementEventBus extends ArrangementEventBus {
    async emit(): Promise<void> {}
}

const notifyUserMock = vi.hoisted(() => vi.fn());
vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: notifyUserMock,
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    getAudioContext: vi.fn(() => ({ currentTime: 0, sampleRate: 48000 })),
    getAudioDevices: vi.fn(() => Promise.resolve([])),
    getTrackAnalyser: vi.fn(() => null),
    getMasterAnalyser: vi.fn(() => null),
    getTrackStrip: vi.fn(() => undefined),
    initializeTrackStripFromSnapshot: vi.fn(() => ({ acceptance: 'accepted', application: 'applied' })),
    rearmCommittedTrackInputMonitoring: vi.fn(async () => undefined),
    removeBusStrip: vi.fn(),
    removeTrackStrip: vi.fn(),
    setTrackOutput: vi.fn(),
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

type RootTracksDoc = { tracks: { tracks: Track[] } };

function seedTracks(tracks: Track[], selectedTrackId: string | null = tracks[0]?.id ?? null): void {
    flushAutomergeStorageWrites();
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('Track lifecycle & routing conflict guards integration test');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    trackStore.set({ tracks, selectedTrackId, ghostClips: [] });
    takeLaneStore.set({ lanes: [] });
    flushAutomergeStorageWrites();
}

function peerMutateTracks(mutate: (tracks: Track[]) => void): void {
    mutateCrdtDoc<RootTracksDoc>({
        id: 'root',
        changeFn: (doc) => {
            mutate(doc.tracks.tracks);
        },
    });
    trackStore.hydrate();
}

function makeStemImportAction(): AppAction {
    return {
        type: 'importStemSet',
        payload: {
            selectionId: 'sel-batch',
            groupName: 'Stems',
            projectTempo: 120,
            folderId: 'stem-folder-batch',
            folderColor: '#336699',
            folderAlternativeId: 'stem-folder-alt',
            stems: [
                {
                    stemId: 'stem-batch',
                    sourceName: 'Kick.wav',
                    role: 'kick',
                    sourceTempo: 120,
                    durationSeconds: 2,
                    sourceBytes: 1024,
                    decodedBytes: 4096,
                    audioBufferId: 'buf-kick',
                    trackId: 'stem-track-batch',
                    trackName: 'Kick Stem',
                    trackGain: 1,
                    trackPan: 0,
                    trackColor: '#ff5500',
                    trackAlternativeId: 'stem-track-alt',
                    clipId: 'stem-clip-batch',
                },
            ],
        },
    };
}

describe('track lifecycle, grouping, and routing conflict guards (#8414 Slice 4e)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        fillAudioEngineToken();
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        setArrangementEventBus(new NoopArrangementEventBus());
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        clearHandlerRegistry();
    });

    it('refuses undo on diverged routing edits even when peer matches replacement and steps over to the prior entry', async () => {
        seedTracks([
            TrackDummy.create({ id: 't1', name: 'Vox', kind: 'audio', inputId: 'in-a', outputId: 'master' }),
            TrackDummy.create({ id: 't2', name: 'Keys', kind: 'midi', midiOutputTrackId: null }),
            TrackDummy.create({ id: 'dest-a', name: 'Synth A', kind: 'midi' }),
            TrackDummy.create({ id: 'bus-a', name: 'Bus A', kind: 'bus' }),
        ]);

        await executeAppAction({ type: 'setTrackOutput', payload: { trackId: 't1', outputId: 'bus-a' } });
        await executeAppAction({ type: 'setTrackInput', payload: { trackId: 't1', inputId: 'in-b' } });
        await executeAppAction({
            type: 'setMidiOutput',
            payload: { trackId: 't2', destinationTrackId: 'dest-a' },
        });
        expect(undoStore.value?.past).toHaveLength(3);

        peerMutateTracks((tracks) => {
            tracks.find((t) => t.id === 't2')!.midiOutputTrackId = null;
        });

        await undo();
        expect(trackStore.value?.tracks.find((t) => t.id === 't2')?.midiOutputTrackId).toBeNull();
        expect(trackStore.value?.tracks.find((t) => t.id === 't1')?.inputId).toBe('in-a');
        expect(trackStore.value?.tracks.find((t) => t.id === 't1')?.outputId).toBe('bus-a');
        expect(undoStore.value?.past).toHaveLength(2);
    });

    it('does not swallow restoreTrackInput, restoreMidiOutput, or restoreTrackGroupMemberships conflicts as no-ops when live matches replacement', async () => {
        seedTracks([
            TrackDummy.create({
                id: 't1',
                name: 'Vox',
                kind: 'audio',
                inputId: 'in-a',
                midiOutputTrackId: null,
                groupId: 'g1',
            }),
            TrackDummy.create({ id: 'dest-a', name: 'Synth A', kind: 'midi' }),
        ]);

        const inputResult = await executeAppActionBatch(
            [
                {
                    type: 'restoreTrackInput',
                    payload: { trackId: 't1', expected: 'in-b', replacement: 'in-a' },
                },
            ],
            { skipUndo: true }
        );
        expect(inputResult.status).toBe('conflicted');

        const midiResult = await executeAppActionBatch(
            [
                {
                    type: 'restoreMidiOutput',
                    payload: { trackId: 't1', expected: 'dest-a', replacement: null },
                },
            ],
            { skipUndo: true }
        );
        expect(midiResult.status).toBe('conflicted');

        const groupResult = await executeAppActionBatch(
            [
                {
                    type: 'restoreTrackGroupMemberships',
                    payload: {
                        expected: [{ trackId: 't1', groupId: null }],
                        replacement: [{ trackId: 't1', groupId: 'g1' }],
                    },
                },
            ],
            { skipUndo: true }
        );
        expect(groupResult.status).toBe('conflicted');
    });

    it('refuses redo for reorderTrack and setTrackOutput when live state diverged', async () => {
        seedTracks([
            TrackDummy.create({ id: 't0', name: 'Zero', kind: 'audio' }),
            TrackDummy.create({ id: 't1', name: 'One', kind: 'audio' }),
            TrackDummy.create({ id: 't2', name: 'Two', kind: 'audio' }),
            TrackDummy.create({ id: 'bus-a', name: 'Bus A', kind: 'bus' }),
        ]);

        await executeAppAction({ type: 'reorderTrack', payload: { trackId: 't0', newIndex: 2 } });
        await executeAppAction({ type: 'setTrackOutput', payload: { trackId: 't1', outputId: 'bus-a' } });
        await undo();
        await undo();
        expect(trackStore.value?.tracks.map((t) => t.id)).toEqual(['t0', 't1', 't2', 'bus-a']);

        const nextTracks = structuredClone(trackStore.value!.tracks);
        const first = nextTracks[0]!;
        const second = nextTracks[1]!;
        nextTracks[0] = second;
        nextTracks[1] = first;
        nextTracks.find((t) => t.id === 't1')!.outputId = 'hw_out';
        trackStore.set({ ...trackStore.value!, tracks: nextTracks });
        flushAutomergeStorageWrites();

        await redo();
        expect(trackStore.value?.tracks.map((t) => t.id)).toEqual(['t1', 't0', 't2', 'bus-a']);
        expect(trackStore.value?.tracks.find((t) => t.id === 't1')?.outputId).toBe('hw_out');
    });

    it('validates multi-step sequential batches for restoreTrackInput and restoreMidiOutput', async () => {
        seedTracks([
            TrackDummy.create({
                id: 't1',
                name: 'Vox',
                kind: 'audio',
                inputId: 'in-a',
                midiOutputTrackId: null,
            }),
            TrackDummy.create({ id: 'midi-1', name: 'Keys', kind: 'midi', midiOutputTrackId: null }),
            TrackDummy.create({ id: 'dest-a', name: 'Synth A', kind: 'midi' }),
            TrackDummy.create({ id: 'dest-b', name: 'Synth B', kind: 'midi' }),
        ]);

        await executeAppAction({ type: 'setTrackInput', payload: { trackId: 't1', inputId: 'in-b' } });
        await executeAppAction({ type: 'setTrackInput', payload: { trackId: 't1', inputId: 'in-c' } });

        const undoInputs = await executeAppActionBatch(
            [
                { type: 'restoreTrackInput', payload: { trackId: 't1', expected: 'in-c', replacement: 'in-b' } },
                { type: 'restoreTrackInput', payload: { trackId: 't1', expected: 'in-b', replacement: 'in-a' } },
            ],
            { groupLabel: 'Undo inputs', skipUndo: true }
        );
        expect(undoInputs.status).toBe('committed');
        expect(trackStore.value?.tracks.find((t) => t.id === 't1')?.inputId).toBe('in-a');

        await executeAppAction({
            type: 'setMidiOutput',
            payload: { trackId: 'midi-1', destinationTrackId: 'dest-a' },
        });
        await executeAppAction({
            type: 'setMidiOutput',
            payload: { trackId: 'midi-1', destinationTrackId: 'dest-b' },
        });

        const undoMidi = await executeAppActionBatch(
            [
                {
                    type: 'restoreMidiOutput',
                    payload: { trackId: 'midi-1', expected: 'dest-b', replacement: 'dest-a' },
                },
                {
                    type: 'restoreMidiOutput',
                    payload: { trackId: 'midi-1', expected: 'dest-a', replacement: null },
                },
            ],
            { groupLabel: 'Undo MIDI out', skipUndo: true }
        );
        expect(undoMidi.status).toBe('committed');
        expect(trackStore.value?.tracks.find((t) => t.id === 'midi-1')?.midiOutputTrackId).toBeNull();
    });

    it('refuses explicit guarded removeAllTracks when a peer added a track', async () => {
        seedTracks([
            TrackDummy.create({ id: 't1', name: 'Kick', kind: 'audio' }),
            TrackDummy.create({ id: 't2', name: 'Snare', kind: 'audio' }),
        ]);

        const peerTrack = TrackDummy.create({ id: 't-peer', name: 'Peer', kind: 'audio' });
        trackStore.set({
            ...trackStore.value!,
            tracks: [...trackStore.value!.tracks, peerTrack],
        });
        flushAutomergeStorageWrites();

        const result = await executeAppActionBatch(
            [{ type: 'removeAllTracks', payload: { expectedTrackIds: ['t1', 't2'] } }],
            { skipUndo: true }
        );
        expect(result.status).toBe('conflicted');
        expect(trackStore.value?.tracks.map((t) => t.id)).toEqual(['t1', 't2', 't-peer']);
    });

    it('passes atomic-batch compensation guard checks for every undoable handler with a describe-time inverse', async () => {
        const cases: Array<{ label: string; setup: () => Track[]; action: AppAction }> = [
            {
                label: 'addTrack',
                setup: () => [TrackDummy.create({ id: 't1', name: 'Kick', kind: 'audio' })],
                action: { type: 'addTrack', payload: { id: 't-added', name: 'Snare', kind: 'audio' } },
            },
            {
                label: 'createBus',
                setup: () => [TrackDummy.create({ id: 't1', name: 'Kick', kind: 'audio' })],
                action: { type: 'createBus', payload: { name: 'Verb', busId: 'bus-added' } },
            },
            {
                label: 'duplicateTrack',
                setup: () => [TrackDummy.create({ id: 't1', name: 'Kick', kind: 'audio' })],
                action: { type: 'duplicateTrack', payload: { trackId: 't1', targetTrackId: 't1-dup' } },
            },
            {
                label: 'removeTrack',
                setup: () => [TrackDummy.create({ id: 't1', name: 'Kick', kind: 'audio' })],
                action: { type: 'removeTrack', payload: { trackId: 't1' } },
            },
            {
                label: 'removeAllTracks',
                setup: () => [TrackDummy.create({ id: 't1', name: 'Kick', kind: 'audio' })],
                action: { type: 'removeAllTracks', payload: undefined },
            },
            {
                label: 'importStemSet',
                setup: () => [TrackDummy.create({ id: 't1', name: 'Kick', kind: 'audio' })],
                action: makeStemImportAction(),
            },
            {
                label: 'reorderTrack',
                setup: () => [
                    TrackDummy.create({ id: 't1', name: 'One', kind: 'audio' }),
                    TrackDummy.create({ id: 't2', name: 'Two', kind: 'audio' }),
                ],
                action: { type: 'reorderTrack', payload: { trackId: 't1', newIndex: 1 } },
            },
            {
                label: 'ungroupTracks',
                setup: () => [
                    TrackDummy.create({ id: 'f1', name: 'Drums', kind: 'folder' }),
                    TrackDummy.create({ id: 't1', name: 'Kick', kind: 'audio', parentId: 'f1' }),
                ],
                action: { type: 'ungroupTracks', payload: { groupId: 'f1' } },
            },
            {
                label: 'foldTrack',
                setup: () => [TrackDummy.create({ id: 'f1', name: 'Drums', kind: 'folder', collapsed: false })],
                action: { type: 'foldTrack', payload: { trackId: 'f1', folded: true } },
            },
            {
                label: 'setTrackOutput',
                setup: () => [
                    TrackDummy.create({ id: 't1', name: 'Kick', kind: 'audio', outputId: 'master' }),
                    TrackDummy.create({ id: 'bus-1', name: 'Bus', kind: 'bus' }),
                ],
                action: { type: 'setTrackOutput', payload: { trackId: 't1', outputId: 'bus-1' } },
            },
            {
                label: 'setTrackInput',
                setup: () => [TrackDummy.create({ id: 't1', name: 'Vox', kind: 'audio', inputId: null })],
                action: { type: 'setTrackInput', payload: { trackId: 't1', inputId: 'in-1' } },
            },
            {
                label: 'setMidiOutput',
                setup: () => [
                    TrackDummy.create({ id: 't1', name: 'Keys', kind: 'midi', midiOutputTrackId: null }),
                    TrackDummy.create({ id: 't2', name: 'Synth', kind: 'midi' }),
                ],
                action: { type: 'setMidiOutput', payload: { trackId: 't1', destinationTrackId: 't2' } },
            },
            {
                label: 'clearMidiOutput',
                setup: () => [
                    TrackDummy.create({ id: 't1', name: 'Keys', kind: 'midi', midiOutputTrackId: 't2' }),
                    TrackDummy.create({ id: 't2', name: 'Synth', kind: 'midi' }),
                ],
                action: { type: 'clearMidiOutput', payload: { trackId: 't1' } },
            },
        ];

        for (const testCase of cases) {
            seedTracks(testCase.setup());
            const result = await executeAppActionBatch([testCase.action], { requireCompensation: true });
            const detail = 'reason' in result ? result.reason : '';
            expect(result.status, `${testCase.label} failed: ${detail}`).toBe('committed');
        }
    });
});
