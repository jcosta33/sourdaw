import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { initInputMonitoringProjectAccess } from '#/app/initInputMonitoringProjectAccess';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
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
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';

import { createTrack, type Track } from '../../../models/Track';
import { trackStore } from '../../../stores/trackStore';
import { getVisibleTimelineTracks } from '../../../transformers/getVisibleTimelineTracks';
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

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    getAudioContext: vi.fn(() => ({ currentTime: 0, sampleRate: 48000 })),
    getAudioDevices: vi.fn(() => Promise.resolve([])),
    getTrackAnalyser: vi.fn(() => null),
    getTrackStrip: vi.fn(),
    getMasterAnalyser: vi.fn(() => null),
    initializeTrackStripFromSnapshot: vi.fn(() => ({ acceptance: 'accepted', application: 'applied' })),
}));

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function makeTrack(id: string, name: string, kind: Track['kind'] = 'audio', parentId?: string): Track {
    return createTrack({ id, name, kind, parentId });
}

describe('groupTracks / ungroupTracks undo/redo integration (issue #7415)', () => {
    beforeEach(() => {
        notifyUserMock.mockClear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('group tracks integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        initInputMonitoringProjectAccess();
        setArrangementEventBus(new NoopArrangementEventBus());
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        trackStore.set({
            tracks: [
                makeTrack('t1', 'Kick'),
                makeTrack('t2', 'Bass'),
                makeTrack('t3', 'Snare'),
                makeTrack('master', 'Master', 'master'),
            ],
            selectedTrackId: 't1',
            ghostClips: [],
        });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('creates a visible folder named Drums, reparents t1 and t3, hides them when collapsed, and undoes/redoes in 1 step', async () => {
        await executeAppAction(
            { type: 'groupTracks', payload: { trackIds: ['t1', 't3'], name: 'Drums' } },
            { source: 'manual' }
        );

        const afterGroup = trackStore.value!.tracks;
        const folder = afterGroup.find((track) => track.kind === 'folder');
        expect(folder).toBeDefined();
        expect(folder!.name).toBe('Drums');
        expect(afterGroup.map((track) => track.id)).toEqual([folder!.id, 't1', 't3', 't2', 'master']);
        expect(afterGroup.find((track) => track.id === 't1')!.parentId).toBe(folder!.id);
        expect(afterGroup.find((track) => track.id === 't3')!.parentId).toBe(folder!.id);
        expect(afterGroup.find((track) => track.id === 't2')!.parentId).toBeNull();

        const collapsedTracks = afterGroup.map((track) =>
            track.id === folder!.id ? { ...track, collapsed: true } : track
        );
        expect(getVisibleTimelineTracks(collapsedTracks).map((track) => track.id)).toEqual([folder!.id, 't2']);

        const undoResult = await undo();
        expect(undoResult).toEqual({ headConsumed: true });
        expect(trackStore.value!.tracks.map((track) => track.id)).toEqual(['t1', 't2', 't3', 'master']);
        expect(trackStore.value!.tracks.find((track) => track.id === 't1')!.parentId).toBeNull();
        expect(trackStore.value!.tracks.find((track) => track.id === 't3')!.parentId).toBeNull();

        await redo();
        const afterRedo = trackStore.value!.tracks;
        expect(afterRedo.map((track) => track.id)).toEqual([folder!.id, 't1', 't3', 't2', 'master']);
        expect(afterRedo.find((track) => track.id === 't1')!.parentId).toBe(folder!.id);
        expect(afterRedo.find((track) => track.id === 't3')!.parentId).toBe(folder!.id);

        const secondUndoResult = await undo();
        expect(secondUndoResult).toEqual({ headConsumed: true });
        expect(trackStore.value!.tracks.map((track) => track.id)).toEqual(['t1', 't2', 't3', 'master']);
        expect(trackStore.value!.tracks.find((track) => track.id === 't1')!.parentId).toBeNull();
        expect(trackStore.value!.tracks.find((track) => track.id === 't3')!.parentId).toBeNull();
    });

    it('dissolves the folder on ungroupTracks and undoes/redoes in 1 step', async () => {
        await executeAppAction(
            { type: 'groupTracks', payload: { trackIds: ['t1', 't3'], name: 'Drums' } },
            { source: 'manual' }
        );
        const folderId = trackStore.value!.tracks.find((track) => track.kind === 'folder')!.id;
        trackStore.set({ ...trackStore.value!, selectedTrackId: folderId });

        await executeAppAction({ type: 'ungroupTracks', payload: { groupId: folderId } }, { source: 'manual' });

        const afterUngroup = trackStore.value!;
        expect(afterUngroup.tracks.find((track) => track.id === folderId)).toBeUndefined();
        expect(afterUngroup.tracks.find((track) => track.id === 't1')!.parentId).toBeNull();
        expect(afterUngroup.tracks.find((track) => track.id === 't3')!.parentId).toBeNull();
        expect(afterUngroup.selectedTrackId).toBe('t1');

        const undoResult = await undo();
        expect(undoResult).toEqual({ headConsumed: true });
        expect(trackStore.value!.tracks.find((track) => track.id === folderId)?.name).toBe('Drums');
        expect(trackStore.value!.tracks.find((track) => track.id === 't1')!.parentId).toBe(folderId);
        expect(trackStore.value!.tracks.find((track) => track.id === 't3')!.parentId).toBe(folderId);

        await redo();
        expect(trackStore.value!.tracks.find((track) => track.id === folderId)).toBeUndefined();
        expect(trackStore.value!.tracks.find((track) => track.id === 't1')!.parentId).toBeNull();
        expect(trackStore.value!.tracks.find((track) => track.id === 't3')!.parentId).toBeNull();
    });

    it('refuses ungroupTracks for a folder that holds devices or clips', async () => {
        const folderWithDevice: Track = {
            ...makeTrack('f-dev', 'FX Folder', 'folder'),
            devices: [{ id: 'd1', name: 'Comp', type: 'builtin-compressor', bypassed: false, parameterValues: {} }],
        };
        trackStore.set({
            tracks: [
                folderWithDevice,
                makeTrack('c1', 'Child', 'audio', 'f-dev'),
                makeTrack('master', 'Master', 'master'),
            ],
            selectedTrackId: 'f-dev',
            ghostClips: [],
        });

        await executeAppAction({ type: 'ungroupTracks', payload: { groupId: 'f-dev' } }, { source: 'manual' });

        expect(trackStore.value!.tracks.find((track) => track.id === 'f-dev')).toBeDefined();
        expect(trackStore.value!.tracks.find((track) => track.id === 'c1')!.parentId).toBe('f-dev');
    });

    it('refuses ungroupTracks for a folder that holds clips', async () => {
        const folderWithClip: Track = {
            ...makeTrack('f-clip', 'Clip Folder', 'folder'),
            clips: [{ id: 'clip-1' } as Track['clips'][number]],
        };
        trackStore.set({
            tracks: [
                folderWithClip,
                makeTrack('c1', 'Child', 'audio', 'f-clip'),
                makeTrack('master', 'Master', 'master'),
            ],
            selectedTrackId: 'f-clip',
            ghostClips: [],
        });

        await executeAppAction({ type: 'ungroupTracks', payload: { groupId: 'f-clip' } }, { source: 'manual' });

        expect(trackStore.value!.tracks.find((track) => track.id === 'f-clip')).toBeDefined();
        expect(trackStore.value!.tracks.find((track) => track.id === 'c1')!.parentId).toBe('f-clip');
    });

    it('excludes the master track when grouping', async () => {
        await executeAppAction(
            { type: 'groupTracks', payload: { trackIds: ['t1', 'master'], name: 'Bus' } },
            { source: 'manual' }
        );

        const folder = trackStore.value!.tracks.find((track) => track.kind === 'folder');
        expect(folder).toBeDefined();
        expect(trackStore.value!.tracks.find((track) => track.id === 't1')!.parentId).toBe(folder!.id);
        expect(trackStore.value!.tracks.find((track) => track.id === 'master')!.parentId).toBeNull();
    });

    it('preserves non-default folder mix and state properties across ungroup and undo', async () => {
        const customFolder: Track = {
            ...makeTrack('f-mix', 'Drums', 'folder'),
            muted: true,
            soloed: true,
            gain: 0.42,
            pan: -0.35,
            soloSafe: true,
            automationMode: 'touch',
            followChordTrack: true,
        };
        trackStore.set({
            tracks: [customFolder, makeTrack('c1', 'Kick', 'audio', 'f-mix'), makeTrack('master', 'Master', 'master')],
            selectedTrackId: 'f-mix',
            ghostClips: [],
        });

        await executeAppAction({ type: 'ungroupTracks', payload: { groupId: 'f-mix' } }, { source: 'manual' });
        expect(trackStore.value!.tracks.find((track) => track.id === 'f-mix')).toBeUndefined();

        const undoResult = await undo();
        expect(undoResult).toEqual({ headConsumed: true });
        expect(trackStore.value!.tracks.find((track) => track.id === 'f-mix')).toMatchObject({
            muted: true,
            soloed: true,
            gain: 0.42,
            pan: -0.35,
            soloSafe: true,
            automationMode: 'touch',
            followChordTrack: true,
        });
        expect(trackStore.value!.tracks.find((track) => track.id === 'c1')!.parentId).toBe('f-mix');
    });
});
