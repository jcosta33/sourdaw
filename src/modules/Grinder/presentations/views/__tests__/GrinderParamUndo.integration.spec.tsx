import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    DOC_PREFIX_ROOT,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    subscribeToCrdtChanges,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';

import { DEFAULT_PATCH } from '../../../models/GrinderPatch';
import { parseGrinderNamFile } from '../../../services/parseGrinderNamFile';
import { grinderNeuralLibraryStore } from '../../../stores/grinderNeuralLibraryStore';
import { getGrinderState, grinderStore } from '../../../stores/grinderStore';
import { grinderNeuralHydration } from '../../../useCases/grinderNeuralHydrationState';
import { paramBatcher } from '../../../useCases/grinderParamBridge/helpers';
import { setGrinderParamWithAudio } from '../../../useCases/grinderParamBridge/setGrinderParamWithAudio';
import { reconcileGrinderNeuralModelsFromProject } from '../../../useCases/reconcileGrinderNeuralModelsFromProject';
import { GrinderPanel } from '../GrinderPanel';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

registerDeviceEnginePorts();

vi.mock('../../../useCases/restoreGrinderNeuralLibrary', () => ({
    restoreGrinderNeuralLibrary: vi.fn(async () => undefined),
}));

const SAMPLE_NAM_DOCUMENT = {
    architecture: 'Linear',
    version: '0.5.4',
    sample_rate: 48_000,
    config: { receptive_field: 2, bias: false },
    weights: [0.25, -0.5],
};

describe('Grinder parameter, choice, preset, snapshot, and neural undo integration', () => {
    let audioParamWrites: Array<[string, string, string, number]> = [];
    let audioPatchWrites: Array<[string, string, Record<string, unknown>]> = [];
    let unsubscribeCrdtReconcile: (() => void) | null = null;

    async function mountRig(
        devices: Array<{ id: string; parameterValues?: Record<string, number> }> = [{ id: 'a' }],
        initialSection: (typeof DEFAULT_PATCH)['uiSection'] = 'browse'
    ) {
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Grinder param undo');
        grinderNeuralHydration.resetForProject();
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());

        const storeEntries: Record<string, { patch: typeof DEFAULT_PATCH; basePatch: typeof DEFAULT_PATCH }> = {};
        for (const device of devices) {
            storeEntries[device.id] = {
                patch: { ...DEFAULT_PATCH, uiSection: initialSection },
                basePatch: DEFAULT_PATCH,
            };
        }
        grinderStore.set(storeEntries);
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
                        devices: devices.map((device, index) => ({
                            id: device.id,
                            name: `Grinder ${index + 1}`,
                            type: 'grinder',
                            bypassed: false,
                            parameterValues: device.parameterValues ?? {},
                        })),
                    },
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

        audioParamWrites = [];
        audioPatchWrites = [];
        const wire = vi.spyOn(readAudioEngine(), 'setUseCaseDeviceCollaborators');
        initEngineDeviceCollaborators();
        const collaborators = wire.mock.calls[0]?.[0];
        if (!collaborators) {
            throw new Error('Missing AudioEngine parameter receipt wiring');
        }
        vi.spyOn(readAudioEngine(), 'updateDeviceParam').mockImplementation((trackId, deviceId, paramId, value) => {
            const complete = collaborators.captureParameterWriteReceipt(trackId, deviceId, paramId).begin();
            audioParamWrites.push([trackId, deviceId, paramId, value]);
            complete();
        });
        vi.spyOn(readAudioEngine(), 'updateDevicePatch').mockImplementation((trackId, deviceId, patch) => {
            audioPatchWrites.push([trackId, deviceId, patch]);
        });
        unsubscribeCrdtReconcile = subscribeToCrdtChanges((docId) => {
            if (docId === undefined || docId === DOC_PREFIX_ROOT) {
                queueMicrotask(() => reconcileGrinderNeuralModelsFromProject());
            }
        });
    }

    afterEach(() => {
        unsubscribeCrdtReconcile?.();
        unsubscribeCrdtReconcile = null;
        paramBatcher.cancelAll();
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
        grinderNeuralHydration.resetForProject();
        grinderStore.set({});
    });

    function rawValues(deviceId = 'a'): Record<string, number> {
        flushAutomergeStorageWrites();
        const doc = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root');
        const device = doc?.tracks.tracks[0]?.devices.find((candidate) => candidate.id === deviceId);
        if (!device) {
            throw new Error(`Grinder ${deviceId} is missing from raw project`);
        }
        return device.parameterValues;
    }

    function prepareKnobDrag(knob: HTMLElement): void {
        Object.defineProperties(knob, {
            setPointerCapture: { configurable: true, value: vi.fn() },
            releasePointerCapture: { configurable: true, value: vi.fn() },
        });
    }

    it('previews continuous drags transiently and commits one undoable step on release across tone, lab, cab, and drive', async () => {
        await mountRig([{ id: 'a' }], 'amp');
        render(<GrinderPanel deviceId="a" />);
        const sections = screen.getByRole('group', { name: 'Grinder sections' });

        // 1. Tone knob: bass (5 -> 7)
        const bassKnob = screen.getByRole('slider', { name: 'Bass' });
        prepareKnobDrag(bassKnob);
        fireEvent.pointerDown(bassKnob, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(bassKnob, { pointerId: 1, clientY: 85 });
        expect(bassKnob).toHaveAttribute('aria-valuenow', '6');
        expect(undoStepStore.value?.pastSteps).toHaveLength(0);
        expect(rawValues()).not.toHaveProperty('bass');
        expect(audioParamWrites).toEqual([['track', 'a', 'bass', 6]]);

        fireEvent.pointerMove(bassKnob, { pointerId: 1, clientY: 70 });
        fireEvent.pointerUp(bassKnob, { pointerId: 1 });
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(1));
        expect(rawValues()).toMatchObject({ bass: 7 });
        expect(audioParamWrites.at(-1)).toEqual(['track', 'a', 'bass', 7]);

        await act(undo);
        expect(trackStore.value?.tracks[0]?.devices.map((d) => d.id)).toEqual(['a']);
        expect(rawValues()).not.toHaveProperty('bass');
        expect(bassKnob).toHaveAttribute('aria-valuenow', '5');
        expect(audioParamWrites.at(-1)).toEqual(['track', 'a', 'bass', 5]);

        await act(redo);
        expect(rawValues()).toMatchObject({ bass: 7 });
        expect(bassKnob).toHaveAttribute('aria-valuenow', '7');

        // 2. Lab knob: sagAmount (0.4 -> 0.6)
        fireEvent.click(within(sections).getByRole('button', { name: 'Power & Gate' }));
        const sagKnob = screen.getByRole('slider', { name: 'Sag' });
        prepareKnobDrag(sagKnob);
        fireEvent.pointerDown(sagKnob, { button: 0, pointerId: 2, clientY: 100 });
        fireEvent.pointerMove(sagKnob, { pointerId: 2, clientY: 70 });
        expect(sagKnob).toHaveAttribute('aria-valuenow', '0.6');
        expect(undoStepStore.value?.pastSteps).toHaveLength(1);
        fireEvent.pointerUp(sagKnob, { pointerId: 2 });
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(2));
        expect(rawValues()).toMatchObject({ sagAmount: 0.6 });

        await act(undo);
        expect(rawValues()).not.toHaveProperty('sagAmount');
        expect(sagKnob).toHaveAttribute('aria-valuenow', '0.4');
        await act(redo);
        expect(rawValues()).toMatchObject({ sagAmount: 0.6 });

        // 3. Cab mic knob: mic1Distance (0.2 -> 0.4)
        fireEvent.click(within(sections).getByRole('button', { name: 'Cabinet' }));
        const micDistKnob = screen.getByRole('slider', { name: 'Mic 1 distance' });
        prepareKnobDrag(micDistKnob);
        fireEvent.pointerDown(micDistKnob, { button: 0, pointerId: 3, clientY: 100 });
        fireEvent.pointerMove(micDistKnob, { pointerId: 3, clientY: 70 });
        expect(micDistKnob).toHaveAttribute('aria-valuenow', '0.4');
        expect(undoStepStore.value?.pastSteps).toHaveLength(2);
        fireEvent.pointerUp(micDistKnob, { pointerId: 3 });
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(3));
        expect(rawValues()).toMatchObject({ mic1Distance: 0.4 });

        await act(undo);
        expect(rawValues()).not.toHaveProperty('mic1Distance');
        expect(micDistKnob).toHaveAttribute('aria-valuenow', '0.2');
        await act(redo);
        expect(rawValues()).toMatchObject({ mic1Distance: 0.4 });

        // 4. Drive pedal knob: preOverdriveDrive (2.8 -> 4.8)
        fireEvent.click(within(sections).getByRole('button', { name: 'Pedals' }));
        const odDriveKnob = screen.getByRole('slider', { name: 'Overdrive Drive' });
        prepareKnobDrag(odDriveKnob);
        fireEvent.pointerDown(odDriveKnob, { button: 0, pointerId: 4, clientY: 100 });
        fireEvent.pointerMove(odDriveKnob, { pointerId: 4, clientY: 70 });
        expect(odDriveKnob).toHaveAttribute('aria-valuenow', '4.8');
        expect(undoStepStore.value?.pastSteps).toHaveLength(3);
        fireEvent.pointerUp(odDriveKnob, { pointerId: 4 });
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(4));
        expect(rawValues()).toMatchObject({ preOverdriveDrive: 4.8 });

        await act(undo);
        expect(rawValues()).not.toHaveProperty('preOverdriveDrive');
        expect(odDriveKnob).toHaveAttribute('aria-valuenow', '2.8');
        await act(redo);
        expect(rawValues()).toMatchObject({ preOverdriveDrive: 4.8 });
    });

    it('creates no undo step when dragging away and releasing back at the starting value', async () => {
        await mountRig([{ id: 'a' }], 'amp');
        render(<GrinderPanel deviceId="a" />);
        const bassKnob = screen.getByRole('slider', { name: 'Bass' });
        prepareKnobDrag(bassKnob);

        fireEvent.pointerDown(bassKnob, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(bassKnob, { pointerId: 1, clientY: 70 });
        expect(bassKnob).toHaveAttribute('aria-valuenow', '7');
        fireEvent.pointerMove(bassKnob, { pointerId: 1, clientY: 100 });
        expect(bassKnob).toHaveAttribute('aria-valuenow', '5');
        await act(async () => {
            fireEvent.pointerUp(bassKnob, { pointerId: 1 });
        });

        expect(undoStepStore.value?.pastSteps).toHaveLength(0);
        expect(captureUndoHistory().past).toHaveLength(0);
        expect(rawValues()).not.toHaveProperty('bass');
        expect(audioParamWrites.at(-1)).toEqual(['track', 'a', 'bass', 5]);
    });

    it('commits discrete switches and choices as undoable steps and keeps Capture engineMode intact on Undo', async () => {
        await mountRig([{ id: 'a' }], 'amp');
        render(<GrinderPanel deviceId="a" />);
        const sections = screen.getByRole('group', { name: 'Grinder sections' });

        // Amp switches/choices
        fireEvent.click(screen.getByRole('button', { name: 'Bright' }));
        await waitFor(() => expect(rawValues().bright).toBe(1));
        fireEvent.click(screen.getByRole('button', { name: '6L6' }));
        await waitFor(() => expect(rawValues().powerTubeType).toBe(0));
        fireEvent.click(screen.getByRole('button', { name: /^Clean Twin/ }));
        await waitFor(() => expect(rawValues().ampModel).toBe(0));
        fireEvent.click(screen.getByRole('button', { name: 'Clean', pressed: false }));
        await waitFor(() => expect(rawValues().channel).toBe(0));

        // Cab switches/choices
        fireEvent.click(within(sections).getByRole('button', { name: 'Cabinet' }));
        fireEvent.click(screen.getByRole('button', { name: 'Cab Enabled' }));
        await waitFor(() => expect(rawValues().cabEnabled).toBe(0));
        fireEvent.click(screen.getByRole('button', { name: '2x12 Open' }));
        await waitFor(() => expect(rawValues().cabIrSlot).toBe(1));
        fireEvent.click(screen.getByRole('button', { name: 'Parametric' }));
        await waitFor(() => expect(rawValues().cabType).toBe(1));
        fireEvent.click(screen.getByRole('button', { name: 'Parallel' }));
        await waitFor(() => expect(rawValues().routingMode).toBe(1));

        // Lab gate toggle & Drive pedal toggle
        fireEvent.click(within(sections).getByRole('button', { name: 'Power & Gate' }));
        fireEvent.click(screen.getByRole('button', { name: 'Gate Off' }));
        await waitFor(() => expect(rawValues().gateEnabled).toBe(1));

        fireEvent.click(within(sections).getByRole('button', { name: 'Pedals' }));
        fireEvent.click(screen.getAllByRole('button', { name: 'Off' })[1]!);
        await waitFor(() => expect(rawValues().preOverdriveEnabled).toBe(1));

        // Neural engineMode: Circuit (0) -> Capture (1) -> Circuit (0) -> Undo must restore Capture (1), never Hybrid (2)
        fireEvent.click(within(sections).getByRole('button', { name: 'Neural' }));
        const beforeEngine = undoStepStore.value?.pastSteps.length ?? 0;
        fireEvent.click(screen.getByRole('button', { name: /^Capture / }));
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(beforeEngine + 1));
        expect(rawValues().engineMode).toBe(1);
        expect(rawValues()).not.toHaveProperty('neuralEnabled');

        fireEvent.click(screen.getByRole('button', { name: /^Circuit / }));
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(beforeEngine + 2));
        expect(rawValues().engineMode).toBe(0);

        audioParamWrites = [];
        await act(undo);
        expect(rawValues().engineMode).toBe(1);
        expect(rawValues()).not.toHaveProperty('neuralEnabled');
        expect(getGrinderState('a').patch.engineMode).toBe('capture');
        expect(audioParamWrites).toEqual([['track', 'a', 'engineMode', 1]]);
    });

    it('deletes previously undeclared keys from the raw CRDT doc on Undo and restores resting defaults', async () => {
        await mountRig([{ id: 'a' }], 'amp');
        render(<GrinderPanel deviceId="a" />);
        const sections = screen.getByRole('group', { name: 'Grinder sections' });

        expect(rawValues()).not.toHaveProperty('bright');
        fireEvent.click(screen.getByRole('button', { name: 'Bright' }));
        await waitFor(() => expect(rawValues().bright).toBe(1));

        fireEvent.click(within(sections).getByRole('button', { name: 'Power & Gate' }));
        expect(rawValues()).not.toHaveProperty('gateEnabled');
        fireEvent.click(screen.getByRole('button', { name: 'Gate Off' }));
        await waitFor(() => expect(rawValues().gateEnabled).toBe(1));

        fireEvent.click(within(sections).getByRole('button', { name: 'Cabinet' }));
        expect(rawValues()).not.toHaveProperty('cabIrSlot');
        fireEvent.click(screen.getByRole('button', { name: '2x12 Open' }));
        await waitFor(() => expect(rawValues().cabIrSlot).toBe(1));

        fireEvent.click(within(sections).getByRole('button', { name: 'Pedals' }));
        expect(rawValues()).not.toHaveProperty('preOverdriveDrive');
        const odDriveKnob = screen.getByRole('slider', { name: 'Overdrive Drive' });
        fireEvent.keyDown(odDriveKnob, { key: 'ArrowUp' });
        await waitFor(() => expect(rawValues().preOverdriveDrive).toBe(2.9));

        await act(undo);
        expect(rawValues()).not.toHaveProperty('preOverdriveDrive');
        expect(odDriveKnob).toHaveAttribute('aria-valuenow', '2.8');
        expect(audioParamWrites.at(-1)).toEqual(['track', 'a', 'preOverdriveDrive', 2.8]);

        await act(undo);
        expect(rawValues()).not.toHaveProperty('cabIrSlot');
        expect(getGrinderState('a').patch.cabIrId).toBe(DEFAULT_PATCH.cabIrId);
        expect(audioParamWrites.at(-1)).toEqual(['track', 'a', 'cabIrSlot', 0]);

        await act(undo);
        expect(rawValues()).not.toHaveProperty('gateEnabled');
        expect(getGrinderState('a').patch.gateEnabled).toBe(false);
        expect(audioParamWrites.at(-1)).toEqual(['track', 'a', 'gateEnabled', 0]);

        await act(undo);
        expect(rawValues()).not.toHaveProperty('bright');
        expect(getGrinderState('a').patch.bright).toBe(false);
        expect(audioParamWrites.at(-1)).toEqual(['track', 'a', 'bright', 0]);
    });

    it('commits factory presets and snapshot recalls as single undo steps without removing Grinder', async () => {
        await mountRig([{ id: 'a' }], 'browse');
        render(<GrinderPanel deviceId="a" />);

        fireEvent.click(screen.getByRole('button', { name: /^Clean Twin/ }));
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(1));
        expect(rawValues()).toMatchObject({ ampModel: 0, gain: 3, channel: 0, master: 6 });
        expect(getGrinderState('a').patch).toMatchObject({ name: 'Clean Twin', ampModel: 'clean-twin', gain: 3 });

        await act(undo);
        expect(trackStore.value?.tracks[0]?.devices.map((d) => d.id)).toEqual(['a']);
        expect(rawValues()).not.toHaveProperty('ampModel');
        expect(rawValues()).not.toHaveProperty('gain');
        expect(getGrinderState('a').patch).toMatchObject({ ampModel: 'crunch-jcm', gain: 5 });

        await act(redo);
        expect(rawValues()).toMatchObject({ ampModel: 0, gain: 3, channel: 0, master: 6 });
        expect(getGrinderState('a').patch).toMatchObject({ ampModel: 'clean-twin', gain: 3 });

        // Load Live Rig, recall Drive then Clean, Undo -> Drive, Redo -> Clean
        fireEvent.click(screen.getByRole('button', { name: /^Live Rig/ }));
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(2));
        expect(getGrinderState('a').patch).toMatchObject({ name: 'Live Rig', gain: 6 });

        const snapshotsSection = screen.getByText('Snapshots').parentElement!;
        fireEvent.click(within(snapshotsSection).getByRole('button', { name: /^Drive$/ }));
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(3));
        expect(rawValues()).toMatchObject({ gain: 7, preOverdriveEnabled: 1 });
        expect(within(snapshotsSection).getByRole('button', { name: /^Drive$/ })).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(within(snapshotsSection).getByRole('button', { name: /^Clean$/ }));
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(4));
        expect(rawValues()).toMatchObject({ gain: 3, preOverdriveEnabled: 0 });
        expect(within(snapshotsSection).getByRole('button', { name: /^Clean$/ })).toHaveAttribute('aria-pressed', 'true');

        await act(undo);
        expect(rawValues()).toMatchObject({ gain: 7, preOverdriveEnabled: 1 });
        expect(getGrinderState('a').patch.gain).toBe(7);
        expect(within(snapshotsSection).getByRole('button', { name: /^Drive$/ })).toHaveAttribute('aria-pressed', 'true');

        await act(redo);
        expect(rawValues()).toMatchObject({ gain: 3, preOverdriveEnabled: 0 });
        expect(getGrinderState('a').patch.gain).toBe(3);
        expect(within(snapshotsSection).getByRole('button', { name: /^Clean$/ })).toHaveAttribute('aria-pressed', 'true');
    });

    it('commits factory voice and imported NAM capture selections as undoable batches without sending JSON via numeric APIs', async () => {
        const entry = parseGrinderNamFile({
            file_name: 'Lead Capture.nam',
            file_text: JSON.stringify(SAMPLE_NAM_DOCUMENT),
        });
        await mountRig([{ id: 'a' }], 'neural');
        act(() => {
            grinderNeuralLibraryStore.set({
                hydrated: true,
                loading: false,
                importing: false,
                error: null,
                restoreError: null,
                entries: [entry],
            });
        });
        render(<GrinderPanel deviceId="a" />);

        fireEvent.click(screen.getByRole('button', { name: /Factory Rig B/ }));
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(1));
        expect(rawValues()).toMatchObject({ neuralModelMode: 0, neuralModelSlot: 1, neuralPlacement: 1 });
        await waitFor(() =>
            expect(audioPatchWrites).toContainEqual(['track', 'a', { neuralModelMode: 'builtin', neuralModelSlot: 1 }])
        );

        audioPatchWrites = [];
        audioParamWrites = [];
        fireEvent.click(screen.getByRole('button', { name: /Lead Capture/ }));
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(2));
        expect(rawValues()).toMatchObject({
            neuralModelMode: 1,
            neuralCustomTier: 0,
            neuralCustomModelDigest0: expect.any(Number),
        });
        expect(audioParamWrites.every(([, , , value]) => typeof value === 'number' && Number.isFinite(value))).toBe(true);
        await waitFor(() =>
            expect(audioPatchWrites.at(-1)?.[2]).toMatchObject({
                neuralModelMode: 'imported',
                modelJson: expect.any(String),
            })
        );

        audioPatchWrites = [];
        await act(undo);
        expect(rawValues()).toMatchObject({ neuralModelMode: 0, neuralModelSlot: 1 });
        await waitFor(() =>
            expect(audioPatchWrites).toContainEqual(['track', 'a', { neuralModelMode: 'builtin', neuralModelSlot: 1 }])
        );

        audioPatchWrites = [];
        await act(redo);
        expect(rawValues()).toMatchObject({ neuralModelMode: 1 });
        await waitFor(() =>
            expect(audioPatchWrites.at(-1)?.[2]).toMatchObject({
                neuralModelMode: 'imported',
                modelJson: expect.any(String),
            })
        );
    });

    it('isolates edits and undo order across two mounted Grinder devices', async () => {
        await mountRig([{ id: 'a' }, { id: 'b' }], 'amp');
        const viewA = render(<GrinderPanel deviceId="a" />);
        fireEvent.click(within(viewA.container).getByRole('button', { name: 'Bright' }));
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(1));
        expect(rawValues('a').bright).toBe(1);
        expect(rawValues('b')).not.toHaveProperty('bright');

        const viewB = render(<GrinderPanel deviceId="b" />);
        fireEvent.click(within(viewB.container).getByRole('button', { name: 'Bright' }));
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(2));
        expect(rawValues('a').bright).toBe(1);
        expect(rawValues('b').bright).toBe(1);

        await act(undo);
        expect(rawValues('b')).not.toHaveProperty('bright');
        expect(rawValues('a').bright).toBe(1);
        expect(trackStore.value?.tracks[0]?.devices.map((d) => d.id)).toEqual(['a', 'b']);

        await act(undo);
        expect(rawValues('a')).not.toHaveProperty('bright');
        expect(rawValues('b')).not.toHaveProperty('bright');
        expect(trackStore.value?.tracks[0]?.devices.map((d) => d.id)).toEqual(['a', 'b']);
    });

    it('keeps non-UI automation/hardware routes free of undo history entries', async () => {
        const rafQueue: FrameRequestCallback[] = [];
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
            rafQueue.push(callback);
            return rafQueue.length;
        });
        vi.stubGlobal('cancelAnimationFrame', (id: number) => {
            rafQueue[id - 1] = () => {};
        });
        try {
            await mountRig([{ id: 'a' }], 'amp');
            setGrinderParamWithAudio('a', 'bass', 7.5);
            for (const callback of rafQueue.splice(0)) {
                callback(0);
            }
            expect(audioParamWrites).toEqual([['track', 'a', 'bass', 7.5]]);
            expect(undoHistoryStore.value?.past).toHaveLength(0);
            expect(undoStepStore.value?.pastSteps).toHaveLength(0);
        } finally {
            vi.unstubAllGlobals();
        }
    });
});
