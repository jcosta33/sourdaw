import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    clearHandlerRegistry,
    getHandlerMap,
    macroStore,
    registerHandlerMap,
    undoStore,
} from '#/modules/Command/stores';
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
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { sidechainStore } from '#/modules/Routing/stores';
import { sendTargetStripProjection } from '#/modules/Routing/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { defaultTrackState, trackStore, type Track } from '../../../stores/trackStore';
import { ArrangementEventBus, setArrangementEventBus } from '../../../useCases/arrangementEventBus';
import { createTrack } from '../../../useCases/createTrack';
import { deviceFactoryPresetSources } from '../../../useCases/deviceFactoryPresetSources';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { setTrackStoreState } from '../../../useCases/setTrackStoreState';

const notifyUserMock = vi.hoisted(() => vi.fn());
vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: notifyUserMock,
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    getAudioContext: vi.fn(() => ({ currentTime: 0, sampleRate: 48000 })),
    getAudioDevices: vi.fn(() => Promise.resolve([])),
    getTrackStrip: vi.fn(() => undefined),
    initializeTrackStripFromSnapshot: vi.fn(() => ({ acceptance: 'accepted', application: 'applied' })),
    applyRuntimeGraphDelta: vi.fn(() => ({
        acceptance: 'accepted',
        application: 'applied',
        correlation: { appRevision: 0, projectRevision: 'test' },
        runtimeRevision: 1,
    })),
    deactivateTrackStrip: vi.fn(),
    updateDeviceParam: vi.fn(),
    setSendGain: vi.fn(),
    updateTrackSends: vi.fn(),
    setSidechainRoute: vi.fn(),
    removeSidechainRoute: vi.fn(),
}));

class NoopArrangementEventBus extends ArrangementEventBus {
    async emit(): Promise<void> {}
}

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

const COMP_DEVICE = {
    id: 'comp-1',
    name: 'Compressor',
    type: 'builtin-compressor',
    bypassed: false,
    parameterValues: { 'comp-auto-makeup': 1, threshold: -12 },
};

const EQ_DEVICE = {
    id: 'eq-1',
    name: 'EQ',
    type: 'builtin-eq',
    bypassed: false,
    parameterValues: { frequency: 1000 },
};

const SC_DEVICE = {
    id: 'sc-comp-1',
    name: 'Sidechain Comp',
    type: 'builtin-sidechain-compressor',
    bypassed: false,
    parameterValues: { threshold: -18 },
};

function seedTracks(): void {
    const audioTrack: Track = {
        ...createTrack({ id: 't-audio', name: 'Audio', kind: 'audio', withoutDefaultDevice: true }),
        devices: [structuredClone(COMP_DEVICE), structuredClone(EQ_DEVICE)],
        sends: [],
    };
    const midiTrack: Track = {
        ...createTrack({ id: 't-midi', name: 'MIDI', kind: 'midi', withoutDefaultDevice: true }),
        devices: [structuredClone(SC_DEVICE)],
        sends: [],
    };
    const busTrack: Track = createTrack({ id: 't-bus', name: 'Bus', kind: 'bus', withoutDefaultDevice: true });
    setTrackStoreState({ ...defaultTrackState, tracks: [audioTrack, midiTrack, busTrack] });
    sidechainStore.set({ routes: [] });
    flushAutomergeStorageWrites();
}

const AUDIO_BEFORE_TOPOLOGY = {
    id: 't-audio',
    kind: 'audio' as const,
    devices: [
        { id: 'comp-1', type: 'builtin-compressor', parameterIds: ['comp-auto-makeup', 'threshold'] },
        { id: 'eq-1', type: 'builtin-eq', parameterIds: ['frequency'] },
    ],
};

const MIDI_BEFORE_TOPOLOGY = {
    id: 't-midi',
    kind: 'midi' as const,
    devices: [{ id: 'sc-comp-1', type: 'builtin-sidechain-compressor', parameterIds: ['threshold'] }],
};

describe('device, preset, and template conflict guards integration', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        fillAudioEngineToken();
        deviceFactoryPresetSources.configure([]);
        sendTargetStripProjection.configure(vi.fn());
        notifyUserMock.mockClear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('device preset conflict guards');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        setArrangementEventBus(new NoopArrangementEventBus());
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        seedTracks();
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        sidechainStore.set({ routes: [] });
        setTrackStoreState({ ...defaultTrackState, tracks: [] });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('keeps the 7 non-conflict/non-replay handlers unflagged', () => {
        const unflaggedTypes: readonly AppAction['type'][] = [
            'loadTrackTemplate',
            'loadExternalPlugin',
            'setDeviceState',
            'setExternalPluginState',
            'savePreset',
            'deleteTrackTemplate',
            'saveTrackTemplate',
        ];
        for (const actionType of unflaggedTypes) {
            const handler = getHandlerMap()[actionType];
            expect(handler, `expected handler for ${actionType}`).toBeDefined();
            expect(handler?.canReportConflict, `${actionType} must stay unflagged`).toBe(false);
        }
    });

    it('commits and undoes send actions inside requireCompensation batches, and conflicts when diverged', async () => {
        const addAction: AppAction = {
            type: 'addSend',
            payload: { trackId: 't-audio', busId: 't-bus', level: 0.5, preFader: false, expectedAbsent: true },
        };
        const addResult = await executeAppActionBatch([addAction], { requireCompensation: true });
        expect(addResult.status).toBe('committed');
        expect(trackStore.value?.tracks[0]?.sends).toEqual([{ busId: 't-bus', level: 0.5, preFader: false }]);

        const dupAdd = await executeAppActionBatch([addAction], { requireCompensation: true });
        expect(dupAdd.status).toBe('rejected');
        expect(dupAdd.status === 'rejected' ? dupAdd.reason : '').toContain('is not compensable');
        expect((await executeAppActionBatch([addAction], { requireCompensation: false })).status).toBe('conflicted');

        const setAction: AppAction = {
            type: 'setSend',
            payload: {
                trackId: 't-audio',
                busId: 't-bus',
                level: 0.25,
                preFader: true,
                expectedLevel: 0.5,
                expectedPreFader: false,
            },
        };
        expect((await executeAppActionBatch([setAction], { requireCompensation: true })).status).toBe('committed');
        expect(trackStore.value?.tracks[0]?.sends).toEqual([{ busId: 't-bus', level: 0.25, preFader: true }]);

        const staleSet = await executeAppActionBatch([setAction], { requireCompensation: true });
        expect(staleSet.status).toBe('conflicted');

        const removeAction: AppAction = {
            type: 'removeSend',
            payload: { trackId: 't-audio', busId: 't-bus', expectedLevel: 0.25, expectedPreFader: true },
        };
        expect((await executeAppActionBatch([removeAction], { requireCompensation: true })).status).toBe('committed');
        expect(trackStore.value?.tracks[0]?.sends).toEqual([]);

        const staleRemove = await executeAppActionBatch([removeAction], { requireCompensation: true });
        expect(staleRemove.status).toBe('rejected');
        expect(staleRemove.status === 'rejected' ? staleRemove.reason : '').toContain('is not compensable');
        expect((await executeAppActionBatch([removeAction], { requireCompensation: false })).status).toBe('conflicted');

        expect((await undo()).headConsumed).toBe(true);
        expect(trackStore.value?.tracks[0]?.sends).toEqual([{ busId: 't-bus', level: 0.25, preFader: true }]);
        expect((await undo()).headConsumed).toBe(true);
        expect(trackStore.value?.tracks[0]?.sends).toEqual([{ busId: 't-bus', level: 0.5, preFader: false }]);
        expect((await undo()).headConsumed).toBe(true);
        expect(trackStore.value?.tracks[0]?.sends).toEqual([]);
    });

    it('refuses removeSend redo when a collaborator changed the restored send', async () => {
        await executeAppAction({ type: 'addSend', payload: { trackId: 't-audio', busId: 't-bus', level: 0.4 } });
        await executeAppAction({ type: 'removeSend', payload: { trackId: 't-audio', busId: 't-bus' } });
        expect(trackStore.value?.tracks[0]?.sends).toEqual([]);

        expect((await undo()).headConsumed).toBe(true);
        expect(trackStore.value?.tracks[0]?.sends).toEqual([{ busId: 't-bus', level: 0.4, preFader: false }]);

        // Collaborator edits the restored send level before redo runs.
        const current = trackStore.value!;
        setTrackStoreState({
            ...current,
            tracks: current.tracks.map((track) =>
                track.id === 't-audio' ? { ...track, sends: [{ busId: 't-bus', level: 0.9, preFader: false }] } : track
            ),
        });

        await redo();
        expect(notifyUserMock).toHaveBeenCalledWith(expect.stringContaining('project state has changed'), 'warning');
        expect(undoStore.value?.future).toHaveLength(1);
        expect(trackStore.value?.tracks[0]?.sends).toEqual([{ busId: 't-bus', level: 0.9, preFader: false }]);
    });

    it('guards sidechain batches and refuses undo/redo after targetTrack deletion', async () => {
        const addRoute: AppAction = {
            type: 'addSidechainRoute',
            payload: {
                sourceTrackId: 't-audio',
                targetTrackId: 't-midi',
                routeId: 'sc-route-1',
                targetDeviceId: 'sc-comp-1',
                targetParameterId: 'threshold',
                gain: 0.7,
            },
        };
        expect((await executeAppActionBatch([addRoute], { requireCompensation: true })).status).toBe('committed');
        expect(sidechainStore.value?.routes).toHaveLength(1);

        const removeRoute: AppAction = {
            type: 'removeSidechainRoute',
            payload: {
                sourceTrackId: 't-audio',
                targetTrackId: 't-midi',
                routeId: 'sc-route-1',
                targetDeviceId: 'sc-comp-1',
                targetParameterId: 'threshold',
                gain: 0.7,
            },
        };
        const staleRemoveRoute: AppAction = {
            type: 'removeSidechainRoute',
            payload: {
                sourceTrackId: 't-audio',
                targetTrackId: 't-midi',
                routeId: 'sc-route-1',
                targetDeviceId: 'sc-comp-1',
                targetParameterId: 'threshold',
                gain: 0.1,
            },
        };
        expect((await executeAppActionBatch([staleRemoveRoute], { requireCompensation: true })).status).toBe(
            'conflicted'
        );
        expect((await executeAppActionBatch([removeRoute], { requireCompensation: true })).status).toBe('committed');
        expect(sidechainStore.value?.routes).toEqual([]);

        // Undo remove -> route restored; undo add -> route removed.
        expect((await undo()).headConsumed).toBe(true);
        expect(sidechainStore.value?.routes).toHaveLength(1);
        expect((await undo()).headConsumed).toBe(true);
        expect(sidechainStore.value?.routes).toEqual([]);

        // Collaborator deletes target track before redo of addSidechainRoute.
        setTrackStoreState({
            ...trackStore.value!,
            tracks: trackStore.value!.tracks.filter((track) => track.id !== 't-midi'),
        });
        flushAutomergeStorageWrites();
        await redo();
        expect(notifyUserMock).toHaveBeenCalledWith(expect.stringContaining('project state has changed'), 'warning');
        expect(sidechainStore.value?.routes).toEqual([]);
        expect(undoStore.value?.future.length).toBeGreaterThan(0);
    });

    it('accepts guarded reorderDevices and loadPreset inside requireCompensation batches and round-trips undo/redo', async () => {
        const reorder: AppAction = {
            type: 'reorderDevices',
            payload: {
                trackId: 't-audio',
                deviceId: 'comp-1',
                targetIndex: 1,
                expectedBefore: AUDIO_BEFORE_TOPOLOGY,
            },
        };
        const reorderResult = await executeAppActionBatch([reorder], { requireCompensation: true });
        expect(reorderResult).toEqual(expect.objectContaining({ status: 'committed' }));
        expect(trackStore.value?.tracks[0]?.devices.map((device) => device.id)).toEqual(['eq-1', 'comp-1']);

        const staleReorder = await executeAppActionBatch([reorder], { requireCompensation: true });
        expect(staleReorder.status).toBe('conflicted');
        expect(staleReorder.status === 'conflicted' ? staleReorder.reason : '').not.toContain(
            'Action compensation is not guarded inside an atomic batch'
        );

        const loadPreset: AppAction = {
            type: 'loadPreset',
            payload: {
                presetId: 'fermenter-default',
                trackId: 't-midi',
                expectedBefore: MIDI_BEFORE_TOPOLOGY,
                expectedFrozen: false,
                devices: [
                    {
                        id: 'fermenter-1',
                        name: 'Fermenter',
                        type: 'fermenter',
                        bypassed: false,
                        parameterValues: {},
                    },
                ],
            },
        };
        const presetResult = await executeAppActionBatch([loadPreset], { requireCompensation: true });
        expect(presetResult).toEqual(expect.objectContaining({ status: 'committed' }));
        expect(trackStore.value?.tracks[1]?.devices.map((device) => device.id)).toEqual(['fermenter-1']);

        const stalePreset = await executeAppActionBatch([loadPreset], { requireCompensation: true });
        expect(stalePreset.status).toBe('rejected');
        expect(stalePreset.status === 'rejected' ? stalePreset.reason : '').toContain('is not compensable');
        expect((await executeAppActionBatch([loadPreset], { requireCompensation: false })).status).toBe('conflicted');

        // Undo loadPreset -> restores original sidechain comp; redo -> reapplies fermenter.
        expect((await undo()).headConsumed).toBe(true);
        expect(trackStore.value?.tracks[1]?.devices.map((device) => device.id)).toEqual(['sc-comp-1']);
        await redo();
        expect(trackStore.value?.tracks[1]?.devices.map((device) => device.id)).toEqual(['fermenter-1']);

        // Undo loadPreset then reorderDevices -> restores original audio device order.
        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(trackStore.value?.tracks[0]?.devices.map((device) => device.id)).toEqual(['comp-1', 'eq-1']);
        await redo();
        expect(trackStore.value?.tracks[0]?.devices.map((device) => device.id)).toEqual(['eq-1', 'comp-1']);
    });

    it('conflicts loadPreset in a requireCompensation batch when only expectedFrozen diverged', async () => {
        const frozenMismatch: AppAction = {
            type: 'loadPreset',
            payload: {
                presetId: 'fermenter-default',
                trackId: 't-midi',
                expectedBefore: MIDI_BEFORE_TOPOLOGY,
                expectedFrozen: true,
                devices: [
                    {
                        id: 'fermenter-1',
                        name: 'Fermenter',
                        type: 'fermenter',
                        bypassed: false,
                        parameterValues: {},
                    },
                ],
            },
        };

        const result = await executeAppActionBatch([frozenMismatch], { requireCompensation: true });
        expect(result.status).toBe('conflicted');
        expect(result.status === 'conflicted' ? result.reason : '').not.toContain(
            'Action compensation is not guarded inside an atomic batch'
        );
        expect(trackStore.value?.tracks[1]?.devices.map((device) => device.id)).toEqual(['sc-comp-1']);
    });

    it('steps over a conflicted send entry during undo (#2881) to undo loadPreset and reorderDevices', async () => {
        await executeAppAction({ type: 'addSend', payload: { trackId: 't-audio', busId: 't-bus', level: 0.4 } });
        await executeAppAction({
            type: 'reorderDevices',
            payload: {
                trackId: 't-audio',
                deviceId: 'comp-1',
                targetIndex: 1,
                expectedBefore: AUDIO_BEFORE_TOPOLOGY,
            },
        });
        await executeAppAction({
            type: 'loadPreset',
            payload: {
                presetId: 'fermenter-default',
                trackId: 't-midi',
                expectedBefore: MIDI_BEFORE_TOPOLOGY,
                expectedFrozen: false,
                devices: [
                    {
                        id: 'fermenter-1',
                        name: 'Fermenter',
                        type: 'fermenter',
                        bypassed: false,
                        parameterValues: {},
                    },
                ],
            },
        });
        await executeAppAction({ type: 'setSend', payload: { trackId: 't-audio', busId: 't-bus', level: 0.7 } });

        // Collaborator edits the send so the head setSend inverse conflicts.
        const current = trackStore.value!;
        setTrackStoreState({
            ...current,
            tracks: current.tracks.map((track) =>
                track.id === 't-audio' ? { ...track, sends: [{ busId: 't-bus', level: 0.95, preFader: false }] } : track
            ),
        });

        expect(await undo()).toEqual({ headConsumed: false });
        expect(trackStore.value?.tracks[1]?.devices.map((device) => device.id)).toEqual(['sc-comp-1']);
        expect(undoStore.value?.past[undoStore.value.past.length - 1]?.label).toBe('Set send level');
        expect(undoStore.value?.future.map((entry) => entry.label)).toEqual(['Load preset "Fermenter"']);

        expect(await undo()).toEqual({ headConsumed: false });
        expect(trackStore.value?.tracks[0]?.devices.map((device) => device.id)).toEqual(['comp-1', 'eq-1']);
        expect(undoStore.value?.past[undoStore.value.past.length - 1]?.label).toBe('Set send level');
        expect(undoStore.value?.future.map((entry) => entry.label)).toEqual([
            'Reorder devices',
            'Load preset "Fermenter"',
        ]);
    });

    it('steps over a conflicted reorderDevices entry during redo (#2878) to redo loadPreset', async () => {
        await executeAppAction({
            type: 'reorderDevices',
            payload: {
                trackId: 't-audio',
                deviceId: 'comp-1',
                targetIndex: 1,
                expectedBefore: AUDIO_BEFORE_TOPOLOGY,
            },
        });
        await executeAppAction({
            type: 'loadPreset',
            payload: {
                presetId: 'fermenter-default',
                trackId: 't-midi',
                expectedBefore: MIDI_BEFORE_TOPOLOGY,
                expectedFrozen: false,
                devices: [
                    {
                        id: 'fermenter-1',
                        name: 'Fermenter',
                        type: 'fermenter',
                        bypassed: false,
                        parameterValues: {},
                    },
                ],
            },
        });

        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(undoStore.value?.future.map((entry) => entry.label)).toEqual([
            'Reorder devices',
            'Load preset "Fermenter"',
        ]);

        // Collaborator alters audio track chain so reorderDevices conflicts on redo.
        const current = trackStore.value!;
        setTrackStoreState({
            ...current,
            tracks: current.tracks.map((track) =>
                track.id === 't-audio' ? { ...track, devices: [structuredClone(EQ_DEVICE)] } : track
            ),
        });

        await redo();
        expect(trackStore.value?.tracks[1]?.devices.map((device) => device.id)).toEqual(['fermenter-1']);
        expect(undoStore.value?.future.map((entry) => entry.label)).toEqual(['Reorder devices']);
        expect(trackStore.value?.tracks[0]?.devices.map((device) => device.id)).toEqual(['eq-1']);
    });
});
