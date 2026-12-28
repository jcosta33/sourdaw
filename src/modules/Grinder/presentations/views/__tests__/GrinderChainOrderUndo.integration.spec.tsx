import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, sanitizeTrackSnapshot, type Track, trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import {
    configureAudioDeviceRuntimeSink,
    initEngineDeviceCollaborators,
    readAudioEngine,
} from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore, undoStepStore } from '#/modules/Command/stores';
import {
    captureUndoHistory,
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
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';

import { DEFAULT_PATCH } from '../../../models/GrinderPatch';
import { grinderNeuralLibraryStore } from '../../../stores/grinderNeuralLibraryStore';
import { grinderStore } from '../../../stores/grinderStore';
import { GrinderPanel } from '../GrinderPanel';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

registerDeviceEnginePorts();

vi.mock('../../../useCases/restoreGrinderNeuralLibrary', () => ({
    restoreGrinderNeuralLibrary: vi.fn(async () => undefined),
}));

describe('Grinder chain order undo in the mounted editor', () => {
    async function mountEditor(pedal_parameters: Record<string, number>) {
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Grinder chain order undo');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        grinderStore.set({
            a: { patch: { ...DEFAULT_PATCH, uiSection: 'drive' }, basePatch: DEFAULT_PATCH },
        });
        grinderNeuralLibraryStore.set({
            hydrated: true,
            loading: false,
            importing: false,
            error: null,
            restoreError: null,
            entries: [],
        });
        trackStore.set({
            ...defaultTrackState,
            tracks: sanitizeTrackSnapshot({
                tracks: [
                    {
                        id: 'track',
                        name: 'Guitar',
                        kind: 'audio',
                        devices: [
                            {
                                id: 'a',
                                name: 'Grinder A',
                                type: 'grinder',
                                bypassed: false,
                                parameterValues: pedal_parameters,
                            },
                        ],
                    },
                    { id: 'other', name: 'Keys', kind: 'audio', devices: [] },
                ],
            }).tracks,
        });
        flushAutomergeStorageWrites();

        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);

        const wire = vi.spyOn(readAudioEngine(), 'setUseCaseDeviceCollaborators');
        initEngineDeviceCollaborators();
        const collaborators = wire.mock.calls[0]?.[0];
        if (!collaborators) {
            throw new Error('Missing AudioEngine parameter receipt wiring');
        }
        vi.spyOn(readAudioEngine(), 'updateDeviceParam').mockImplementation((trackId, deviceId, paramId) => {
            const complete = collaborators.captureParameterWriteReceipt(trackId, deviceId, paramId).begin();
            complete();
        });
    }

    afterEach(() => {
        cleanup();
        clearUndoHistory();
        resetActionReplayAuthority();
        readAudioEngine().setUseCaseDeviceCollaborators(null);
        vi.restoreAllMocks();
        clearHandlerRegistry();
        trackStore.set({ ...defaultTrackState, tracks: [] });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        grinderStore.set({});
    });

    function rawGrinderParameterValues(): Record<string, number> {
        flushAutomergeStorageWrites();
        const doc = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root');
        const device = doc?.tracks.tracks
            .find((track) => track.id === 'track')
            ?.devices.find((item) => item.id === 'a');
        if (!device) {
            throw new Error('Grinder is missing from the raw project');
        }
        return device.parameterValues;
    }

    it('undoes a Move left before an earlier rename, redoes it, then undoes a Move right in order', async () => {
        await mountEditor({
            preCompressorOrder: 0,
            preCompressorEnabled: 1,
            preOverdriveOrder: 1,
            preOverdriveEnabled: 1,
        });
        render(<GrinderPanel deviceId="a" />);
        expect(await screen.findByText('1 Compressor')).toBeInTheDocument();
        expect(screen.getByText('2 Overdrive')).toBeInTheDocument();

        await executeAppAction({ type: 'renameTrack', payload: { trackId: 'other', name: 'Renamed' } });
        expect(trackStore.value?.tracks.find((track) => track.id === 'other')?.name).toBe('Renamed');
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(undoStepStore.value?.pastSteps.at(-1)?.label).toBe('Rename track to "Renamed"');

        const before_move = captureUndoHistory();
        fireEvent.click(screen.getByRole('button', { name: 'Move Overdrive left' }));
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(2));
        expect(captureUndoHistory().past.slice(0, before_move.past.length)).toEqual(before_move.past);
        expect(undoStepStore.value?.pastSteps.at(-1)?.label).toBe('Move Grinder Overdrive left');
        expect(await screen.findByText('1 Overdrive')).toBeInTheDocument();
        expect(screen.getByText('2 Compressor')).toBeInTheDocument();
        expect(rawGrinderParameterValues()).toMatchObject({
            preCompressorOrder: 1,
            preOverdriveOrder: 0,
            preDistortionOrder: 2,
            preFuzzOrder: 3,
        });
        expect(await screen.findByText('3 Distortion')).toBeInTheDocument();
        expect(screen.getByText('4 Fuzz')).toBeInTheDocument();
        expect(trackStore.value?.tracks.find((track) => track.id === 'other')?.name).toBe('Renamed');

        await act(undo);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(undoStepStore.value?.pastSteps).toHaveLength(1);
        expect(undoStepStore.value?.pastSteps.at(-1)?.label).toBe('Rename track to "Renamed"');
        expect(await screen.findByText('1 Compressor')).toBeInTheDocument();
        expect(rawGrinderParameterValues()).toMatchObject({
            preCompressorOrder: 0,
            preOverdriveOrder: 1,
        });
        expect(rawGrinderParameterValues()).not.toHaveProperty('preDistortionOrder');
        expect(rawGrinderParameterValues()).not.toHaveProperty('preFuzzOrder');
        expect(screen.queryByText('3 Distortion')).not.toBeInTheDocument();
        expect(screen.queryByText('4 Fuzz')).not.toBeInTheDocument();
        expect(trackStore.value?.tracks.find((track) => track.id === 'other')?.name).toBe('Renamed');

        await act(redo);
        expect(undoStepStore.value?.pastSteps).toHaveLength(2);
        expect(await screen.findByText('1 Overdrive')).toBeInTheDocument();
        expect(await screen.findByText('3 Distortion')).toBeInTheDocument();
        expect(screen.getByText('4 Fuzz')).toBeInTheDocument();
        expect(rawGrinderParameterValues()).toMatchObject({
            preDistortionOrder: 2,
            preFuzzOrder: 3,
        });

        fireEvent.click(screen.getByRole('button', { name: 'Move Overdrive right' }));
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(3));
        expect(undoStepStore.value?.pastSteps.at(-1)?.label).toBe('Move Grinder Overdrive right');
        expect(await screen.findByText('1 Compressor')).toBeInTheDocument();
        expect(rawGrinderParameterValues()).toMatchObject({
            preCompressorOrder: 0,
            preOverdriveOrder: 1,
        });

        await act(undo);
        expect(undoStepStore.value?.pastSteps).toHaveLength(2);
        expect(await screen.findByText('1 Overdrive')).toBeInTheDocument();

        await act(undo);
        expect(undoStepStore.value?.pastSteps).toHaveLength(1);
        expect(await screen.findByText('1 Compressor')).toBeInTheDocument();
        expect(trackStore.value?.tracks.find((track) => track.id === 'other')?.name).toBe('Renamed');

        await act(undo);
        expect(undoStepStore.value?.pastSteps).toHaveLength(0);
        expect(trackStore.value?.tracks.find((track) => track.id === 'other')?.name).toBe('Keys');
    });

    it('undoes a chain move whose swapped order keys were absent and redoes the written order', async () => {
        await mountEditor({ preCompressorEnabled: 1, preOverdriveEnabled: 1 });
        render(<GrinderPanel deviceId="a" />);
        expect(await screen.findByText('1 Compressor')).toBeInTheDocument();
        expect(screen.getByText('2 Overdrive')).toBeInTheDocument();
        expect(rawGrinderParameterValues()).not.toHaveProperty('preCompressorOrder');

        await executeAppAction({ type: 'renameTrack', payload: { trackId: 'other', name: 'Renamed' } });
        fireEvent.click(screen.getByRole('button', { name: 'Move Overdrive left' }));
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(2));
        expect(undoStepStore.value?.pastSteps.at(-1)?.label).toBe('Move Grinder Overdrive left');
        expect(await screen.findByText('1 Overdrive')).toBeInTheDocument();
        expect(screen.getByText('2 Compressor')).toBeInTheDocument();
        expect(rawGrinderParameterValues()).toMatchObject({
            preCompressorOrder: 1,
            preOverdriveOrder: 0,
            preDistortionOrder: 2,
            preFuzzOrder: 3,
        });

        await act(undo);
        expect(undoStepStore.value?.pastSteps).toHaveLength(1);
        expect(undoStepStore.value?.pastSteps.at(-1)?.label).toBe('Rename track to "Renamed"');
        expect(await screen.findByText('1 Compressor')).toBeInTheDocument();
        expect(screen.getByText('2 Overdrive')).toBeInTheDocument();
        const restored_orders = rawGrinderParameterValues();
        expect(restored_orders).not.toHaveProperty('preCompressorOrder');
        expect(restored_orders).not.toHaveProperty('preOverdriveOrder');
        expect(restored_orders).not.toHaveProperty('preDistortionOrder');
        expect(restored_orders).not.toHaveProperty('preFuzzOrder');
        expect(trackStore.value?.tracks.find((track) => track.id === 'other')?.name).toBe('Renamed');

        await act(redo);
        expect(undoStepStore.value?.pastSteps).toHaveLength(2);
        expect(await screen.findByText('1 Overdrive')).toBeInTheDocument();
        expect(rawGrinderParameterValues()).toMatchObject({
            preCompressorOrder: 1,
            preOverdriveOrder: 0,
            preDistortionOrder: 2,
            preFuzzOrder: 3,
        });

        await act(undo);
        expect(undoStepStore.value?.pastSteps).toHaveLength(1);
        expect(await screen.findByText('1 Compressor')).toBeInTheDocument();
        await act(undo);
        expect(undoStepStore.value?.pastSteps).toHaveLength(0);
        expect(trackStore.value?.tracks.find((track) => track.id === 'other')?.name).toBe('Keys');
    });
});
