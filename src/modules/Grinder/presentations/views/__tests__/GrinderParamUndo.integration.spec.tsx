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

    async function drainAsyncTasks(): Promise<void> {
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 0));
        });
    }

    async function assertContinuousKnobDrag(input: {
        name: RegExp | string;
        paramId: string;
        pointerId: number;
        startValue: number;
        midY: number;
        midValue: number;
        endY: number;
        endValue: number;
        expectedStepCount: number;
    }): Promise<void> {
        const knob = screen.getByRole('slider', { name: input.name });
        prepareKnobDrag(knob);
        audioParamWrites = [];

        fireEvent.pointerDown(knob, { button: 0, pointerId: input.pointerId, clientY: 100 });
        fireEvent.pointerMove(knob, { pointerId: input.pointerId, clientY: input.midY });
        expect(knob).toHaveAttribute('aria-valuenow', String(input.midValue));
        expect(undoStepStore.value?.pastSteps).toHaveLength(input.expectedStepCount - 1);
        expect(rawValues()).not.toHaveProperty(input.paramId);

        fireEvent.pointerMove(knob, { pointerId: input.pointerId, clientY: input.endY });
        expect(knob).toHaveAttribute('aria-valuenow', String(input.endValue));
        expect(audioParamWrites).toEqual([
            ['track', 'a', input.paramId, input.midValue],
            ['track', 'a', input.paramId, input.endValue],
        ]);

        audioParamWrites = [];
        fireEvent.pointerUp(knob, { pointerId: input.pointerId });
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(input.expectedStepCount));
        expect(rawValues()).toMatchObject({ [input.paramId]: input.endValue });
        expect(audioParamWrites).toEqual([['track', 'a', input.paramId, input.endValue]]);

        audioParamWrites = [];
        await act(undo);
        expect(trackStore.value?.tracks[0]?.devices.map((d) => d.id)).toEqual(['a']);
        expect(rawValues()).not.toHaveProperty(input.paramId);
        expect(knob).toHaveAttribute('aria-valuenow', String(input.startValue));
        expect(audioParamWrites).toEqual([['track', 'a', input.paramId, input.startValue]]);

        audioParamWrites = [];
        await act(redo);
        expect(rawValues()).toMatchObject({ [input.paramId]: input.endValue });
        expect(knob).toHaveAttribute('aria-valuenow', String(input.endValue));
        expect(audioParamWrites).toEqual([['track', 'a', input.paramId, input.endValue]]);
    }

    it('previews continuous drags transiently and commits one undoable step on release across tone, gain, lab, cab, drive, and neural', async () => {
        await mountRig([{ id: 'a' }], 'amp');
        render(<GrinderPanel deviceId="a" />);
        const sections = screen.getByRole('group', { name: 'Grinder sections' });

        await assertContinuousKnobDrag({
            name: 'Bass',
            paramId: 'bass',
            pointerId: 1,
            startValue: 5,
            midY: 85,
            midValue: 6,
            endY: 70,
            endValue: 7,
            expectedStepCount: 1,
        });

        await assertContinuousKnobDrag({
            name: /^Gain$/,
            paramId: 'gain',
            pointerId: 2,
            startValue: 5,
            midY: 85,
            midValue: 6,
            endY: 70,
            endValue: 7,
            expectedStepCount: 2,
        });

        fireEvent.click(within(sections).getByRole('button', { name: 'Power & Gate' }));
        await assertContinuousKnobDrag({
            name: 'Sag',
            paramId: 'sagAmount',
            pointerId: 3,
            startValue: 0.4,
            midY: 85,
            midValue: 0.5,
            endY: 70,
            endValue: 0.6,
            expectedStepCount: 3,
        });

        fireEvent.click(within(sections).getByRole('button', { name: 'Cabinet' }));
        await assertContinuousKnobDrag({
            name: 'Mic 1 distance',
            paramId: 'mic1Distance',
            pointerId: 4,
            startValue: 0.2,
            midY: 85,
            midValue: 0.3,
            endY: 70,
            endValue: 0.4,
            expectedStepCount: 4,
        });

        fireEvent.click(within(sections).getByRole('button', { name: 'Pedals' }));
        await assertContinuousKnobDrag({
            name: 'Overdrive Drive',
            paramId: 'preOverdriveDrive',
            pointerId: 5,
            startValue: 2.8,
            midY: 85,
            midValue: 3.8,
            endY: 70,
            endValue: 4.8,
            expectedStepCount: 5,
        });

        fireEvent.click(within(sections).getByRole('button', { name: 'Neural' }));
        await assertContinuousKnobDrag({
            name: 'Blend',
            paramId: 'neuralMix',
            pointerId: 6,
            startValue: 1,
            midY: 115,
            midValue: 0.9,
            endY: 130,
            endValue: 0.8,
            expectedStepCount: 6,
        });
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
        fireEvent.pointerUp(bassKnob, { pointerId: 1 });
        await drainAsyncTasks();

        expect(undoStepStore.value?.pastSteps).toHaveLength(0);
        expect(captureUndoHistory().past).toHaveLength(0);
        expect(rawValues()).not.toHaveProperty('bass');
        expect(audioParamWrites).toEqual([
            ['track', 'a', 'bass', 7],
            ['track', 'a', 'bass', 5],
        ]);
    });

    it('restores preview without creating an undo step on pointerCancel', async () => {
        await mountRig([{ id: 'a' }], 'amp');
        render(<GrinderPanel deviceId="a" />);
        const bassKnob = screen.getByRole('slider', { name: 'Bass' });
        prepareKnobDrag(bassKnob);

        fireEvent.pointerDown(bassKnob, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(bassKnob, { pointerId: 1, clientY: 70 });
        expect(bassKnob).toHaveAttribute('aria-valuenow', '7');
        expect(audioParamWrites).toEqual([['track', 'a', 'bass', 7]]);

        fireEvent.pointerCancel(bassKnob, { pointerId: 1 });
        await drainAsyncTasks();

        expect(bassKnob).toHaveAttribute('aria-valuenow', '5');
        expect(audioParamWrites).toEqual([
            ['track', 'a', 'bass', 7],
            ['track', 'a', 'bass', 5],
        ]);
        expect(undoStepStore.value?.pastSteps).toHaveLength(0);
        expect(captureUndoHistory().past).toHaveLength(0);
        expect(rawValues()).not.toHaveProperty('bass');
    });

    it('commits discrete switches and choices as undoable steps and preserves Capture engineMode across Undo and Redo', async () => {
        await mountRig([{ id: 'a' }], 'amp');
        render(<GrinderPanel deviceId="a" />);
        const sections = screen.getByRole('group', { name: 'Grinder sections' });
        let stepCount = 0;

        fireEvent.click(screen.getByRole('button', { name: 'Bright' }));
        stepCount += 1;
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(stepCount));
        expect(rawValues().bright).toBe(1);
        expect(screen.getByRole('button', { name: 'Bright' })).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(screen.getByRole('button', { name: '6L6' }));
        stepCount += 1;
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(stepCount));
        expect(rawValues().powerTubeType).toBe(0);
        expect(screen.getByRole('button', { name: '6L6' })).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(screen.getByRole('button', { name: /^Clean Twin/ }));
        stepCount += 1;
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(stepCount));
        expect(rawValues().ampModel).toBe(0);

        fireEvent.click(screen.getByRole('button', { name: 'Clean', pressed: false }));
        stepCount += 1;
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(stepCount));
        expect(rawValues().channel).toBe(0);

        fireEvent.click(within(sections).getByRole('button', { name: 'Cabinet' }));
        fireEvent.click(screen.getByRole('button', { name: 'Cab Enabled' }));
        stepCount += 1;
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(stepCount));
        expect(rawValues().cabEnabled).toBe(0);

        fireEvent.click(screen.getByRole('button', { name: '2x12 Open' }));
        stepCount += 1;
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(stepCount));
        expect(rawValues().cabIrSlot).toBe(1);

        fireEvent.click(screen.getByRole('button', { name: 'Parametric' }));
        stepCount += 1;
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(stepCount));
        expect(rawValues().cabType).toBe(1);

        fireEvent.click(screen.getByRole('button', { name: 'Parallel' }));
        stepCount += 1;
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(stepCount));
        expect(rawValues().routingMode).toBe(1);

        fireEvent.click(within(sections).getByRole('button', { name: 'Power & Gate' }));
        fireEvent.click(screen.getByRole('button', { name: 'Gate Off' }));
        stepCount += 1;
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(stepCount));
        expect(rawValues().gateEnabled).toBe(1);

        fireEvent.click(within(sections).getByRole('button', { name: 'Pedals' }));
        const overdriveCard = screen.getByText('Overdrive').parentElement;
        if (!overdriveCard) {
            throw new Error('Missing Overdrive toggle row');
        }
        fireEvent.click(within(overdriveCard).getByRole('button'));
        stepCount += 1;
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(stepCount));
        expect(rawValues().preOverdriveEnabled).toBe(1);

        // Neural engineMode: Circuit (0) -> Capture (1) -> Circuit (0) -> Undo -> Redo -> Undo
        fireEvent.click(within(sections).getByRole('button', { name: 'Neural' }));
        fireEvent.click(screen.getByRole('button', { name: /^Capture / }));
        stepCount += 1;
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(stepCount));
        expect(rawValues().engineMode).toBe(1);
        expect(rawValues()).not.toHaveProperty('neuralEnabled');

        fireEvent.click(screen.getByRole('button', { name: /^Circuit / }));
        stepCount += 1;
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(stepCount));
        expect(rawValues().engineMode).toBe(0);

        audioParamWrites = [];
        await act(undo);
        expect(rawValues().engineMode).toBe(1);
        expect(rawValues()).not.toHaveProperty('neuralEnabled');
        expect(getGrinderState('a').patch.engineMode).toBe('capture');
        expect(audioParamWrites).toEqual([['track', 'a', 'engineMode', 1]]);

        audioParamWrites = [];
        await act(redo);
        expect(rawValues().engineMode).toBe(0);
        expect(rawValues()).not.toHaveProperty('neuralEnabled');
        expect(getGrinderState('a').patch.engineMode).toBe('circuit');
        expect(audioParamWrites).toEqual([['track', 'a', 'engineMode', 0]]);

        audioParamWrites = [];
        await act(undo);
        expect(rawValues().engineMode).toBe(1);
        expect(getGrinderState('a').patch.engineMode).toBe('capture');
        expect(audioParamWrites).toEqual([['track', 'a', 'engineMode', 1]]);

        // Undo Capture back to absent engineMode
        audioParamWrites = [];
        await act(undo);
        expect(rawValues()).not.toHaveProperty('engineMode');
        expect(getGrinderState('a').patch.engineMode).toBe('circuit');
        expect(audioParamWrites).toEqual([['track', 'a', 'engineMode', 0]]);

        // Undo preOverdriveEnabled & Redo back
        fireEvent.click(within(sections).getByRole('button', { name: 'Pedals' }));
        const odCardForUndo = screen.getByText('Overdrive').parentElement;
        if (!odCardForUndo) {
            throw new Error('Missing Overdrive toggle row');
        }
        audioParamWrites = [];
        await act(undo);
        expect(rawValues()).not.toHaveProperty('preOverdriveEnabled');
        expect(within(odCardForUndo).getByRole('button')).toHaveAttribute('aria-pressed', 'false');
        expect(audioParamWrites).toEqual([['track', 'a', 'preOverdriveEnabled', 0]]);
        await act(redo);
        expect(rawValues().preOverdriveEnabled).toBe(1);
        expect(within(odCardForUndo).getByRole('button')).toHaveAttribute('aria-pressed', 'true');
        await act(undo);

        // Undo gateEnabled
        fireEvent.click(within(sections).getByRole('button', { name: 'Power & Gate' }));
        audioParamWrites = [];
        await act(undo);
        expect(rawValues()).not.toHaveProperty('gateEnabled');
        expect(screen.getByRole('button', { name: 'Gate Off' })).toHaveAttribute('aria-pressed', 'false');
        expect(audioParamWrites).toEqual([['track', 'a', 'gateEnabled', 0]]);

        // Undo routingMode, cabType, cabIrSlot, cabEnabled
        fireEvent.click(within(sections).getByRole('button', { name: 'Cabinet' }));
        await act(undo);
        expect(rawValues()).not.toHaveProperty('routingMode');
        await act(undo);
        expect(rawValues()).not.toHaveProperty('cabType');
        await act(undo);
        expect(rawValues()).not.toHaveProperty('cabIrSlot');
        expect(screen.getByRole('button', { name: '4x12 Tight' })).toHaveAttribute('aria-pressed', 'true');
        await act(undo);
        expect(rawValues()).not.toHaveProperty('cabEnabled');
        expect(screen.getByRole('button', { name: 'Cab Enabled' })).toHaveAttribute('aria-pressed', 'true');

        // Undo channel, ampModel, powerTubeType, bright
        fireEvent.click(within(sections).getByRole('button', { name: 'Amp' }));
        await act(undo);
        expect(rawValues()).not.toHaveProperty('channel');
        await act(undo);
        expect(rawValues()).not.toHaveProperty('ampModel');
        await act(undo);
        expect(rawValues()).not.toHaveProperty('powerTubeType');
        expect(screen.getByRole('button', { name: 'EL34' })).toHaveAttribute('aria-pressed', 'true');
        audioParamWrites = [];
        await act(undo);
        expect(rawValues()).not.toHaveProperty('bright');
        expect(screen.getByRole('button', { name: 'Bright' })).toHaveAttribute('aria-pressed', 'false');
        expect(audioParamWrites).toEqual([['track', 'a', 'bright', 0]]);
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
        fireEvent.keyUp(odDriveKnob, { key: 'ArrowUp' });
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

        audioParamWrites = [];
        fireEvent.click(screen.getByRole('button', { name: /^Clean Twin/ }));
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(1));
        expect(rawValues()).toMatchObject({ ampModel: 0, gain: 3, channel: 0, master: 6 });
        expect(getGrinderState('a').patch).toMatchObject({ name: 'Clean Twin', ampModel: 'clean-twin', gain: 3 });
        expect(audioParamWrites).toEqual(
            expect.arrayContaining([
                ['track', 'a', 'ampModel', 0],
                ['track', 'a', 'gain', 3],
                ['track', 'a', 'channel', 0],
                ['track', 'a', 'master', 6],
            ])
        );

        audioParamWrites = [];
        await act(undo);
        expect(trackStore.value?.tracks[0]?.devices.map((d) => d.id)).toEqual(['a']);
        expect(rawValues()).not.toHaveProperty('ampModel');
        expect(rawValues()).not.toHaveProperty('gain');
        expect(getGrinderState('a').patch).toMatchObject({ ampModel: 'crunch-jcm', gain: 5 });
        expect(audioParamWrites).toEqual(
            expect.arrayContaining([
                ['track', 'a', 'ampModel', 1],
                ['track', 'a', 'gain', 5],
                ['track', 'a', 'channel', 1],
                ['track', 'a', 'master', 5],
            ])
        );

        audioParamWrites = [];
        await act(redo);
        expect(rawValues()).toMatchObject({ ampModel: 0, gain: 3, channel: 0, master: 6 });
        expect(getGrinderState('a').patch).toMatchObject({ ampModel: 'clean-twin', gain: 3 });
        expect(audioParamWrites).toEqual(
            expect.arrayContaining([
                ['track', 'a', 'ampModel', 0],
                ['track', 'a', 'gain', 3],
            ])
        );

        // Load Live Rig, recall Drive, Undo Drive back to Live Rig base, Redo Drive, then Clean -> Undo -> Redo
        fireEvent.click(screen.getByRole('button', { name: /^Live Rig/ }));
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(2));
        expect(getGrinderState('a').patch).toMatchObject({ name: 'Live Rig', gain: 6 });

        const snapshotsSection = screen.getByText('Snapshots').parentElement!;
        audioParamWrites = [];
        fireEvent.click(within(snapshotsSection).getByRole('button', { name: /^Drive$/ }));
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(3));
        expect(rawValues()).toMatchObject({ gain: 7, preOverdriveEnabled: 1 });
        expect(within(snapshotsSection).getByRole('button', { name: /^Drive$/ })).toHaveAttribute('aria-pressed', 'true');
        expect(audioParamWrites).toEqual([
            ['track', 'a', 'gain', 7],
            ['track', 'a', 'preOverdriveEnabled', 1],
        ]);

        audioParamWrites = [];
        await act(undo);
        expect(rawValues()).toMatchObject({ gain: 6 });
        expect(rawValues()).not.toHaveProperty('preOverdriveEnabled');
        expect(getGrinderState('a').patch.gain).toBe(6);
        expect(within(snapshotsSection).getByRole('button', { name: /^Drive$/ })).toHaveAttribute(
            'aria-pressed',
            'false'
        );
        expect(audioParamWrites).toEqual(
            expect.arrayContaining([
                ['track', 'a', 'gain', 6],
                ['track', 'a', 'preOverdriveEnabled', 0],
            ])
        );

        audioParamWrites = [];
        await act(redo);
        expect(rawValues()).toMatchObject({ gain: 7, preOverdriveEnabled: 1 });
        expect(within(snapshotsSection).getByRole('button', { name: /^Drive$/ })).toHaveAttribute('aria-pressed', 'true');
        expect(audioParamWrites).toEqual([
            ['track', 'a', 'gain', 7],
            ['track', 'a', 'preOverdriveEnabled', 1],
        ]);

        audioParamWrites = [];
        fireEvent.click(within(snapshotsSection).getByRole('button', { name: /^Clean$/ }));
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(4));
        expect(rawValues()).toMatchObject({ gain: 3, preOverdriveEnabled: 0 });
        expect(within(snapshotsSection).getByRole('button', { name: /^Clean$/ })).toHaveAttribute('aria-pressed', 'true');
        expect(audioParamWrites).toEqual([
            ['track', 'a', 'gain', 3],
            ['track', 'a', 'preOverdriveEnabled', 0],
        ]);

        audioParamWrites = [];
        await act(undo);
        expect(rawValues()).toMatchObject({ gain: 7, preOverdriveEnabled: 1 });
        expect(getGrinderState('a').patch.gain).toBe(7);
        expect(within(snapshotsSection).getByRole('button', { name: /^Drive$/ })).toHaveAttribute('aria-pressed', 'true');
        expect(audioParamWrites).toEqual(
            expect.arrayContaining([
                ['track', 'a', 'gain', 7],
                ['track', 'a', 'preOverdriveEnabled', 1],
            ])
        );

        audioParamWrites = [];
        await act(redo);
        expect(rawValues()).toMatchObject({ gain: 3, preOverdriveEnabled: 0 });
        expect(getGrinderState('a').patch.gain).toBe(3);
        expect(within(snapshotsSection).getByRole('button', { name: /^Clean$/ })).toHaveAttribute('aria-pressed', 'true');
        expect(audioParamWrites).toEqual([
            ['track', 'a', 'gain', 3],
            ['track', 'a', 'preOverdriveEnabled', 0],
        ]);
    });

    it('commits built-in voice selections from absent slot 0 and across slots with Undo/Redo engine sync', async () => {
        await mountRig([{ id: 'a' }], 'neural');
        render(<GrinderPanel deviceId="a" />);

        // First edit: Factory Amp A (slot 0) from absent {} -> Undo back to {} -> Redo
        fireEvent.click(screen.getByRole('button', { name: /Factory Amp A/ }));
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(1));
        expect(rawValues()).not.toHaveProperty('neuralModelMode');
        expect(rawValues()).toMatchObject({ neuralModelSlot: 0 });
        expect(getGrinderState('a').patch).toMatchObject({
            neuralModelSource: 'builtin',
            neuralModelId: 'factory-amp-a',
        });
        await waitFor(() =>
            expect(audioPatchWrites).toContainEqual(['track', 'a', { neuralModelMode: 'builtin', neuralModelSlot: 0 }])
        );

        audioPatchWrites = [];
        await act(undo);
        expect(rawValues()).not.toHaveProperty('neuralModelSlot');
        expect(rawValues()).toEqual({});
        expect(getGrinderState('a').patch).toMatchObject({
            neuralModelSource: 'builtin',
            neuralModelId: DEFAULT_PATCH.neuralModelId,
        });
        await waitFor(() =>
            expect(audioPatchWrites).toContainEqual(['track', 'a', { neuralModelMode: 'builtin', neuralModelSlot: 0 }])
        );

        audioPatchWrites = [];
        await act(redo);
        expect(rawValues()).toMatchObject({ neuralModelSlot: 0 });
        expect(getGrinderState('a').patch.neuralModelId).toBe('factory-amp-a');
        await waitFor(() =>
            expect(audioPatchWrites).toContainEqual(['track', 'a', { neuralModelMode: 'builtin', neuralModelSlot: 0 }])
        );

        // Builtin-to-builtin: Factory Rig B (slot 1) -> Vintage Stack C (slot 2) -> Undo -> Redo
        audioPatchWrites = [];
        fireEvent.click(screen.getByRole('button', { name: /Factory Rig B/ }));
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(2));
        expect(rawValues()).not.toHaveProperty('neuralModelMode');
        expect(rawValues()).toMatchObject({ neuralModelSlot: 1, neuralPlacement: 1 });
        expect(getGrinderState('a').patch).toMatchObject({
            neuralModelSource: 'builtin',
            neuralModelId: 'factory-rig-b',
        });
        await waitFor(() =>
            expect(audioPatchWrites).toContainEqual(['track', 'a', { neuralModelMode: 'builtin', neuralModelSlot: 1 }])
        );

        audioPatchWrites = [];
        fireEvent.click(screen.getByRole('button', { name: /Vintage Stack C/ }));
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(3));
        expect(rawValues()).toMatchObject({ neuralModelSlot: 2, neuralPlacement: 0 });
        await waitFor(() =>
            expect(audioPatchWrites).toContainEqual(['track', 'a', { neuralModelMode: 'builtin', neuralModelSlot: 2 }])
        );

        audioPatchWrites = [];
        await act(undo);
        expect(rawValues()).toMatchObject({ neuralModelSlot: 1, neuralPlacement: 1 });
        await waitFor(() =>
            expect(audioPatchWrites).toContainEqual(['track', 'a', { neuralModelMode: 'builtin', neuralModelSlot: 1 }])
        );

        audioPatchWrites = [];
        await act(redo);
        expect(rawValues()).toMatchObject({ neuralModelSlot: 2, neuralPlacement: 0 });
        await waitFor(() =>
            expect(audioPatchWrites).toContainEqual(['track', 'a', { neuralModelMode: 'builtin', neuralModelSlot: 2 }])
        );
    });

    it('commits imported NAM capture from absent {} cleanly and reverts between Factory Rig B and Lead Capture', async () => {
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

        // First import from absent {} -> Undo deletes all neuralCustom* keys -> Redo restores
        fireEvent.click(screen.getByRole('button', { name: /Lead Capture/ }));
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(1));
        expect(rawValues()).toMatchObject({
            neuralModelMode: 1,
            neuralCustomTier: 2,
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
        expect(rawValues()).toEqual({});
        expect(Object.keys(rawValues()).some((key) => key.startsWith('neuralCustom'))).toBe(false);
        expect(getGrinderState('a').patch).toMatchObject({
            neuralModelSource: 'builtin',
            neuralModelId: DEFAULT_PATCH.neuralModelId,
        });
        await waitFor(() =>
            expect(audioPatchWrites).toContainEqual(['track', 'a', { neuralModelMode: 'builtin', neuralModelSlot: 0 }])
        );

        audioPatchWrites = [];
        await act(redo);
        expect(rawValues()).toMatchObject({
            neuralModelMode: 1,
            neuralCustomTier: 2,
            neuralCustomModelDigest0: expect.any(Number),
        });
        expect(getGrinderState('a').patch).toMatchObject({
            neuralModelSource: 'imported',
            neuralModelId: entry.id,
        });
        await waitFor(() =>
            expect(audioPatchWrites.at(-1)?.[2]).toMatchObject({
                neuralModelMode: 'imported',
                modelJson: expect.any(String),
            })
        );

        // Undo back to {}, select Factory Rig B, then select Lead Capture, Undo back to Factory Rig B, Redo
        await act(undo);
        fireEvent.click(screen.getByRole('button', { name: /Factory Rig B/ }));
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(1));
        expect(rawValues()).not.toHaveProperty('neuralModelMode');
        expect(rawValues()).toMatchObject({ neuralModelSlot: 1, neuralPlacement: 1 });
        expect(getGrinderState('a').patch).toMatchObject({
            neuralModelSource: 'builtin',
            neuralModelId: 'factory-rig-b',
        });

        audioPatchWrites = [];
        audioParamWrites = [];
        fireEvent.click(screen.getByRole('button', { name: /Lead Capture/ }));
        await waitFor(() => expect(undoStepStore.value?.pastSteps).toHaveLength(2));
        expect(rawValues()).toMatchObject({
            neuralModelMode: 1,
            neuralCustomTier: 2,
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
        expect(rawValues()).not.toHaveProperty('neuralModelMode');
        expect(rawValues()).toMatchObject({ neuralModelSlot: 1, neuralPlacement: 1 });
        expect(getGrinderState('a').patch).toMatchObject({
            neuralModelSource: 'builtin',
            neuralModelId: 'factory-rig-b',
        });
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
