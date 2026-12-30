import { getObjectId } from '@automerge/automerge';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    defaultTrackState,
    resolveEligibleDeviceWriteTarget,
    sanitizeTrackSnapshot,
    trackStore,
    type TrackStoreState,
} from '#/modules/Arrangement/stores';
import {
    getPluginById,
    projectTrackToLiveStrip,
    runtimeGraphTopology,
} from '#/modules/Arrangement/useCases';
import {
    captureDeviceParameterRuntimeWriteAuthority,
    configureAudioDeviceRuntimeSink,
    configureRuntimeGraphProjectRevisionValidator,
    configureRuntimeGraphTopologyValidator,
    initEngineDeviceCollaborators,
    readAudioEngine,
} from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import {
    createAutomationLane,
    recordAutomationValue,
    setAutomationRecordingDependencies,
    startAutomationRecording,
    stopAutomationRecording,
} from '#/modules/Automation/useCases';
import { clearHandlerRegistry } from '#/modules/Command/stores';
import {
    captureUndoHistory,
    clearUndoHistory,
    executeUserAppAction,
    reconcileSessionUndoForProject,
    redo,
    registerProductionCommandHandlers,
    stampSessionUndoWitness,
    undo,
} from '#/modules/Command/useCases';
import {
    captureDurableDocumentWitness,
    captureProjectRevision,
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    transactSnapshot,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import { defaultTransportState, playheadClockRef, transportStore } from '#/modules/Transport/stores';
import { setPlayback, stopPlayback } from '#/modules/Transport/useCases';

import { getProofPatchParameterValues } from '../../../services/getProofPatchParameterValues';
import { getProofState, proofStore, updateProofMeters } from '../../../stores/proofStore';
import { proofLimiterCeiling } from '../../../useCases/proofParamBridge/proofLimiterCeiling';
import { registerProofDevice } from '../../../useCases/proofParamBridge/registerProofDevice';
import { syncFullPatch } from '../../../useCases/proofParamBridge/syncFullPatch';
import { unregisterProofDevice } from '../../../useCases/proofParamBridge/unregisterProofDevice';
import { PROOF_PRESETS } from '../../../useCases/proofPresets';
import { resetProofForProject } from '../../../useCases/resetProofForProject';
import { selectProofPatch } from '../../../useCases/selectProofPatch';
import { ProofPanel } from '../ProofPanel';

const audioEngine = vi.hoisted(() => ({ updateDeviceParam: vi.fn(), updateDevicePatch: vi.fn() }));
const PROJECT_ID = 'proof-disclosure-view';
const SESSION_KEY = 'sourdaw-undo-session';

function registerHandlers(): void {
    clearHandlerRegistry();
    registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
    reconcileSessionUndoForProject({ projectId: PROJECT_ID, captureWitness: captureDurableDocumentWitness });
}

let recordingContext: AudioContext;

function getRecordingContext(): AudioContext {
    return recordingContext;
}

function getNoCompensationDelay(): number {
    return 0;
}

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        captureDeviceParameterRuntimeWriteAuthority: vi.fn(actual.captureDeviceParameterRuntimeWriteAuthority),
        updateDeviceParam: audioEngine.updateDeviceParam,
        updateDevicePatch: audioEngine.updateDevicePatch,
    };
});

function projectParameter(deviceId: string, parameter: string): number | undefined {
    return trackStore.value?.tracks.flatMap((track) => track.devices).find((device) => device.id === deviceId)
        ?.parameterValues?.[parameter];
}

function documentParameter(deviceId: string, parameter: string): number | undefined {
    return getCrdtDoc<{ tracks: Pick<TrackStoreState, 'tracks'> }>('root')
        ?.tracks.tracks.flatMap((track) => track.devices)
        .find((device) => device.id === deviceId)?.parameterValues?.[parameter];
}

function seedProofParameters(parameterValues: Record<string, number>): void {
    const project = trackStore.value;
    if (!project) {
        throw new Error('Missing the Proof fixture project');
    }
    trackStore.set({
        ...project,
        tracks: project.tracks.map((track) => ({
            ...track,
            devices: track.devices.map((device) => {
                if (device.id !== 'a') {
                    return device;
                }
                return { ...device, parameterValues, deviceState: { version: 1, data: { disclosureTier: 'shape' } } };
            }),
        })),
    });
    flushAutomergeStorageWrites();
}

function expectProofParameters(parameterValues: Record<string, number>): void {
    const raw = getCrdtDoc<{ tracks: Pick<TrackStoreState, 'tracks'> }>('root');
    for (const tracks of [trackStore.value?.tracks, raw?.tracks.tracks]) {
        const device = tracks?.[0]?.devices.find(({ id }) => id === 'a');
        expect(device?.parameterValues).toEqual(parameterValues);
        expect(device?.deviceState).toEqual({ version: 1, data: { disclosureTier: 'shape' } });
        expect(tracks?.[0]?.devices.find(({ id }) => id === 'b')?.parameterValues).toEqual({ lim_ceiling: -4 });
    }
}

async function seedSentinel(): Promise<void> {
    await executeUserAppAction({
        type: 'setDeviceParameter',
        payload: { deviceId: 'b', paramId: 'lim_ceiling', value: -4 },
    });
}

async function pressProofSlider(
    name: string,
    initialValue: number,
    nextValue: number,
    parameter: string
): Promise<void> {
    const slider = screen.getByRole('slider', { name });
    expect(Number(slider.getAttribute('aria-valuenow'))).toBeCloseTo(initialValue, 12);
    audioEngine.updateDeviceParam.mockClear();
    fireEvent.keyDown(slider, { key: 'ArrowUp' });
    await waitFor(() => {
        const observedValue = Number(slider.getAttribute('aria-valuenow'));
        expect(observedValue).toBeCloseTo(nextValue, 12);
        expect(projectParameter('a', parameter)).toBe(observedValue);
        expect(documentParameter('a', parameter)).toBe(observedValue);
        expect(audioEngine.updateDeviceParam.mock.calls.map((args) => args.slice(0, 4))).toContainEqual([
            'track',
            'a',
            parameter,
            observedValue,
        ]);
    });
}

function selectSection(name: string): void {
    const group = screen.getByRole('group', { name: 'Proof editor sections' });
    fireEvent.click(within(group).getByRole('button', { name }));
    expect(within(group).getByRole('button', { name })).toHaveAttribute('aria-pressed', 'true');
}

function chooseTarget(value: string): void {
    fireEvent.change(screen.getByRole('combobox', { name: 'Target' }), { target: { value } });
}

function choosePreset(value: string): void {
    fireEvent.change(screen.getByRole('combobox', { name: 'Preset' }), { target: { value } });
}

function beginCeilingDrag(slider: HTMLElement): void {
    Object.defineProperties(slider, {
        setPointerCapture: { configurable: true, value: vi.fn() },
        releasePointerCapture: { configurable: true, value: vi.fn() },
    });
    fireEvent.pointerDown(slider, { button: 0, pointerId: 1, clientY: 100 });
}

function beginMasterCeilingPreview(): HTMLElement {
    const ceiling = screen.getByRole('slider', { name: 'Master limiter ceiling' });
    beginCeilingDrag(ceiling);
    fireEvent.pointerMove(ceiling, { pointerId: 1, clientY: 130 });
    expect(getProofState('a').patch.limCeiling).toBeLessThan(-1);
    return ceiling;
}

describe('Proof cumulative disclosure in project truth', () => {
    beforeEach(async () => {
        fillAudioEngineToken();
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        configureAutomergeStoragePort(null);
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => {} });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        resetCrdtProjectAuthority(PROJECT_ID);
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearUndoHistory();
        sessionStorage.removeItem(SESSION_KEY);
        registerHandlers();
        audioEngine.updateDeviceParam.mockClear();
        audioEngine.updateDevicePatch.mockClear();
        automationStore.set({ lanes: [] });
        transportStore.set(defaultTransportState);
        proofStore.set({ a: getProofState('a'), b: getProofState('b') });
        trackStore.set({
            ...defaultTrackState,
            tracks: sanitizeTrackSnapshot({
                tracks: [
                    {
                        id: 'track',
                        name: 'Mastering',
                        kind: 'audio',
                        devices: [
                            { id: 'a', name: 'Proof A', type: 'proof', bypassed: false, parameterValues: {} },
                            { id: 'b', name: 'Proof B', type: 'proof', bypassed: false, parameterValues: {} },
                        ],
                    },
                ],
            }).tracks,
        });
        flushAutomergeStorageWrites();
    });
    afterEach(() => {
        cleanup();
        unregisterProofDevice('a');
        stopAutomationRecording();
        transportStore.set(defaultTransportState);
        resetProofForProject();
        clearHandlerRegistry();
        trackStore.set({ ...defaultTrackState, tracks: [] });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        clearUndoHistory();
        sessionStorage.removeItem(SESSION_KEY);
        configureAutomergeStoragePort(null);
    });

    function initializeMasterPlayback() {
        const project = trackStore.value;
        if (!project) {
            throw new Error('Missing the Proof fixture project');
        }

        trackStore.set({
            ...project,
            tracks: [
                {
                    ...project.tracks[0]!,
                    id: 'master-track',
                    name: 'Master',
                    kind: 'master',
                    devices: [
                        { id: 'a', name: 'Proof', type: 'proof', bypassed: false, parameterValues: {} },
                        { id: 'c', name: 'Crust', type: 'crust', bypassed: false, parameterValues: {} },
                    ],
                },
            ],
        });
        flushAutomergeStorageWrites();
        configureRuntimeGraphProjectRevisionValidator((revision) => revision === captureProjectRevision());
        configureRuntimeGraphTopologyValidator(runtimeGraphTopology.matchesCurrentProject);
        initEngineDeviceCollaborators();
        expect(projectTrackToLiveStrip({ trackId: 'master-track' })).toMatchObject({
            acceptance: 'accepted',
            application: 'applied',
        });

        const engine = readAudioEngine();
        const strip = engine.getTrackStrip('master-track');
        if (!strip) {
            throw new Error('Missing the initialized master strip');
        }
        const nodes = strip.deviceNodes.slice();
        expect(nodes.map((node) => node.deviceId)).toEqual(['a', 'c']);
        return { engine, strip, nodes };
    }

    async function expectMasterPlayback(fixture: ReturnType<typeof initializeMasterPlayback>): Promise<void> {
        const { engine, strip, nodes } = fixture;
        const track = trackStore.value?.tracks.find((candidate) => candidate.id === 'master-track');
        if (!track) {
            throw new Error('Missing the master track');
        }
        const compiledDevices = runtimeGraphTopology.createWebAudioNode(track).devices;
        const compiledIds = compiledDevices.map((node) => node.parameterIds);
        expect(compiledIds).toEqual(nodes.map((node) => node.parameterIds));

        const generation = playheadClockRef.generation;
        setPlayback(true);
        await waitFor(() => {
            expect(transportStore.value?.isPlaying).toBe(true);
            expect(playheadClockRef.generation).toBeGreaterThan(generation);
        });
        expect(engine.getTrackStrip('master-track')).toBe(strip);
        expect(strip.deviceNodes).toHaveLength(nodes.length);
        for (const [index, node] of nodes.entries()) {
            expect(strip.deviceNodes[index]).toBe(node);
        }
        expect(strip.deviceNodes.map((node) => node.parameterIds)).toEqual(compiledIds);
    }

    async function releaseMasterPlayback(): Promise<void> {
        await stopPlayback();
        configureRuntimeGraphProjectRevisionValidator(null);
        configureRuntimeGraphTopologyValidator(null);
        readAudioEngine().resetGraph();
        readAudioEngine().setUseCaseDeviceCollaborators(null);
        transportStore.set(defaultTransportState);
    }

    it('admits playback after selecting the master Proof target alongside Crust', async () => {
        const fixture = initializeMasterPlayback();
        try {
            await selectProofPatch('a', { kind: 'target', target: 'broadcast' });
            flushAutomergeStorageWrites();
            const projected = trackStore.value?.tracks.find((track) => track.id === 'master-track')?.devices[0];
            const persisted = getCrdtDoc<{ tracks: Pick<TrackStoreState, 'tracks'> }>('root')
                ?.tracks.tracks.find((track) => track.id === 'master-track')?.devices[0];
            expect(projected?.parameterValues).toMatchObject({ target_mode: 3, target_lufs: -23 });
            expect(persisted?.parameterValues).toMatchObject({ target_mode: 3, target_lufs: -23 });
            await expectMasterPlayback(fixture);
        } finally {
            await releaseMasterPlayback();
        }
    });

    it('admits playback with an untouched master Proof and Crust', async () => {
        const fixture = initializeMasterPlayback();
        try {
            expect(fixture.nodes.map((node) => node.deviceId)).toEqual(['a', 'c']);
            await expectMasterPlayback(fixture);
        } finally {
            await releaseMasterPlayback();
        }
    });

    it('replays a limiter lookahead keyboard edit through project history', async () => {
        seedProofParameters({ lim_lookahead: 5 });
        render(<ProofPanel deviceId="a" />);
        selectSection('Limiter');
        const lookahead = screen.getByRole('slider', { name: 'Limiter lookahead' });
        const before = captureUndoHistory();

        fireEvent.keyDown(lookahead, { key: 'End' });
        await waitFor(() => expect(documentParameter('a', 'lim_lookahead')).toBe(10));
        expect(captureUndoHistory().past).toHaveLength(before.past.length + 1);

        await act(() => undo());
        expect(documentParameter('a', 'lim_lookahead')).toBe(5);
        expect(projectParameter('a', 'lim_lookahead')).toBe(5);
        expect(lookahead).toHaveAttribute('aria-valuenow', '5');

        await act(() => redo());
        expect(documentParameter('a', 'lim_lookahead')).toBe(10);
        expect(projectParameter('a', 'lim_lookahead')).toBe(10);
        expect(lookahead).toHaveAttribute('aria-valuenow', '10');
    });

    it('commits one lookahead drag and cancels a later preview without history', async () => {
        seedProofParameters({ lim_lookahead: 5, lim_ceiling: -1 });
        render(<ProofPanel deviceId="a" />);
        selectSection('Limiter');
        const lookahead = screen.getByRole('slider', { name: 'Limiter lookahead' });
        const before = captureUndoHistory();

        beginCeilingDrag(lookahead);
        fireEvent.pointerMove(lookahead, { pointerId: 1, clientY: 70 });
        const preview = Number(lookahead.getAttribute('aria-valuenow'));
        expect(preview).toBeGreaterThan(5);
        expect(documentParameter('a', 'lim_lookahead')).toBe(5);
        expect(captureUndoHistory()).toEqual(before);
        fireEvent.pointerUp(lookahead, { pointerId: 1 });
        await waitFor(() => expect(documentParameter('a', 'lim_lookahead')).toBe(preview));
        expect(projectParameter('a', 'lim_lookahead')).toBe(preview);
        expect(captureUndoHistory().past).toHaveLength(before.past.length + 1);

        beginCeilingDrag(lookahead);
        fireEvent.pointerMove(lookahead, { pointerId: 1, clientY: 70 });
        expect(Number(lookahead.getAttribute('aria-valuenow'))).toBeGreaterThan(preview);
        fireEvent.pointerCancel(lookahead, { pointerId: 1 });
        fireEvent.pointerUp(lookahead, { pointerId: 1 });
        expect(lookahead).toHaveAttribute('aria-valuenow', String(preview));
        expect(documentParameter('a', 'lim_lookahead')).toBe(preview);
        expect(captureUndoHistory().past).toHaveLength(before.past.length + 1);

        await act(() => undo());
        expect(documentParameter('a', 'lim_lookahead')).toBe(5);
        await act(() => redo());
        expect(documentParameter('a', 'lim_lookahead')).toBe(preview);
    });

    it('settles a lookahead edit before a subsequent ceiling edit', async () => {
        seedProofParameters({ lim_lookahead: 5, lim_ceiling: -1 });
        render(<ProofPanel deviceId="a" />);
        selectSection('Limiter');
        const lookahead = screen.getByRole('slider', { name: 'Limiter lookahead' });
        const ceiling = screen.getByRole('slider', { name: 'Limiter ceiling' });
        const before = captureUndoHistory();

        fireEvent.keyDown(lookahead, { key: 'End' });
        fireEvent.keyDown(ceiling, { key: 'ArrowUp' });
        await waitFor(() => expect(captureUndoHistory().past).toHaveLength(before.past.length + 2));
        expect(documentParameter('a', 'lim_lookahead')).toBe(10);
        expect(documentParameter('a', 'lim_ceiling')).toBeCloseTo(-0.9);

        await act(() => undo());
        expect(documentParameter('a', 'lim_ceiling')).toBe(-1);
        expect(documentParameter('a', 'lim_lookahead')).toBe(10);
        await act(() => undo());
        expect(documentParameter('a', 'lim_lookahead')).toBe(5);
    });

    it('carries a held lookahead preview into the first bridge and restores a sparse row on Undo', async () => {
        render(<ProofPanel deviceId="a" />);
        selectSection('Limiter');
        const lookahead = screen.getByRole('slider', { name: 'Limiter lookahead' });
        const before = captureUndoHistory();

        beginCeilingDrag(lookahead);
        fireEvent.pointerMove(lookahead, { pointerId: 1, clientY: 70 });
        const preview = Number(lookahead.getAttribute('aria-valuenow'));
        expect(preview).toBeGreaterThan(5);
        const previewWrite = audioEngine.updateDeviceParam.mock.calls.at(-1);
        expect(previewWrite).toEqual(['track', 'a', 'lim_lookahead', preview, expect.any(Symbol)]);

        audioEngine.updateDeviceParam.mockClear();
        act(() => {
            registerProofDevice({ deviceId: 'a', bridge: { reorderModules: vi.fn(), resetIntegrated: vi.fn() } });
            syncFullPatch('a');
        });
        expect(audioEngine.updateDeviceParam.mock.calls).toContainEqual(previewWrite);
        expect(documentParameter('a', 'lim_lookahead')).toBeUndefined();
        expect(captureUndoHistory()).toEqual(before);

        fireEvent.pointerUp(lookahead, { pointerId: 1 });
        await waitFor(() => expect(documentParameter('a', 'lim_lookahead')).toBe(preview));
        expect(captureUndoHistory().past).toHaveLength(before.past.length + 1);
        await act(() => undo());
        expect(documentParameter('a', 'lim_lookahead')).toBeUndefined();
        expect(projectParameter('a', 'lim_lookahead')).toBeUndefined();
        expect(lookahead).toHaveAttribute('aria-valuenow', '5');
        await act(() => redo());
        expect(documentParameter('a', 'lim_lookahead')).toBe(preview);
        expect(lookahead).toHaveAttribute('aria-valuenow', String(preview));
    });

    it.each([
        { prior: {}, target: 'streaming', targetLufs: -14 },
        { prior: { target_mode: 1 }, target: 'streaming', targetLufs: -14 },
        { prior: { target_lufs: -18 }, target: 'streaming', targetLufs: -14 },
        { prior: { target_mode: 5, target_lufs: -18 }, target: 'custom', targetLufs: -18 },
    ])('replays a target pair from the raw prior row $prior', async ({ prior, target, targetLufs }) => {
        const initial = Object.fromEntries(Object.entries({ ...prior, lim_ceiling: -3 }));
        seedProofParameters(initial);
        await seedSentinel();
        const baseline = captureUndoHistory();
        render(<ProofPanel deviceId="a" />);

        audioEngine.updateDeviceParam.mockClear();
        chooseTarget('broadcast');
        await waitFor(() => expectProofParameters({ ...initial, target_mode: 3, target_lufs: -23 }));
        expect(captureUndoHistory().past).toHaveLength(2);
        expect(getProofState('a').patch).toMatchObject({ target: 'broadcast', targetLufs: -23, limCeiling: -3 });

        await act(() => undo());
        expectProofParameters(initial);
        expect(getProofState('a').patch).toMatchObject({ target, targetLufs, limCeiling: -3 });
        expect(captureUndoHistory().past).toEqual(baseline.past);

        await act(() => redo());
        expectProofParameters({ ...initial, target_mode: 3, target_lufs: -23 });
        expect(getProofState('a').patch).toMatchObject({ target: 'broadcast', targetLufs: -23, limCeiling: -3 });
        expect(screen.getByRole('combobox', { name: 'Target' })).toHaveValue('broadcast');
        expect(audioEngine.updateDeviceParam).not.toHaveBeenCalled();
        expect(audioEngine.updateDevicePatch).not.toHaveBeenCalled();
    });

    it('replays every preset field over sparse project values on the same Proof device', async () => {
        const initial = {
            lim_ceiling: -3,
            target_mode: 3,
            dyn_band0_ratio: 5,
            chain_order_0: 3,
            chain_order_1: 1,
            chain_order_2: 2,
            chain_order_3: 0,
            chain_order_4: 4,
            unrelated_parameter: 41,
        };
        seedProofParameters(initial);
        await seedSentinel();
        const baseline = captureUndoHistory();
        const reorderModules = vi.fn();
        registerProofDevice({ deviceId: 'a', bridge: { reorderModules, resetIntegrated: vi.fn() } });
        render(<ProofPanel deviceId="a" />);
        const originalPatch = getProofState('a').patch;
        const choice = screen.getByRole('combobox', { name: 'Preset' });
        const factory = PROOF_PRESETS.find(({ id }) => id === 'club');
        if (!factory) {
            throw new Error('Missing the Club / DJ factory preset');
        }
        fireEvent.click(screen.getByRole('button', { name: 'A/B compare' }));
        const expected = { ...getProofPatchParameterValues(factory.patch), unrelated_parameter: 41 };
        audioEngine.updateDeviceParam.mockClear();
        choosePreset('club');
        await waitFor(() => expectProofParameters(expected));
        expect(captureUndoHistory().past).toHaveLength(2);
        expect(getProofState('a').patch).toEqual(factory.patch);
        expect(choice).toHaveValue('club');
        expect(reorderModules).toHaveBeenLastCalledWith(factory.patch.chainOrder);

        audioEngine.updateDeviceParam.mockClear();
        await act(() => undo());
        expectProofParameters(initial);
        expect(getProofState('a').patch).toEqual(originalPatch);
        expect(choice).not.toHaveValue('club');
        expect(reorderModules).toHaveBeenLastCalledWith(originalPatch.chainOrder);
        expect(audioEngine.updateDevicePatch).toHaveBeenLastCalledWith('track', 'a', {
            chain_order_0: 3,
            chain_order_1: 1,
            chain_order_2: 2,
            chain_order_3: 0,
            chain_order_4: 4,
        });
        expect(audioEngine.updateDeviceParam.mock.calls.map((args) => args.slice(0, 4))).toEqual(
            expect.arrayContaining([
                ['track', 'a', 'ab_bypass', 1],
                ['track', 'a', 'lim_ceiling', -3],
                ['track', 'a', 'dyn_band0_ratio', 5],
                ['track', 'a', 'dyn_band0_threshold', originalPatch.dynBands[0]?.threshold],
            ])
        );
        expect(captureUndoHistory().past).toEqual(baseline.past);

        await act(() => redo());
        expectProofParameters(expected);
        expect(getProofState('a').patch).toEqual(factory.patch);
        expect(choice).toHaveValue('club');
        expect(reorderModules).toHaveBeenLastCalledWith(factory.patch.chainOrder);
    });

    it('writes the missing leaf when the displayed default target is picked', async () => {
        seedProofParameters({ target_mode: 0 });
        await seedSentinel();
        render(<ProofPanel deviceId="a" />);

        const streaming = screen.getByRole('combobox', { name: 'Target' });
        expect(streaming).toHaveValue('streaming');
        fireEvent.click(screen.getByRole('button', { name: 'Apply target' }));
        await waitFor(() => expectProofParameters({ target_mode: 0, target_lufs: -14 }));
        expect(captureUndoHistory().past).toHaveLength(2);

        await act(() => undo());
        expectProofParameters({ target_mode: 0 });
        expect(streaming).toHaveValue('streaming');
    });

    it('reapplies a selected preset and leaves a saved custom Target untouched', async () => {
        render(<ProofPanel deviceId="a" />);
        choosePreset('streaming');
        await waitFor(() => expect(screen.getByRole('combobox', { name: 'Preset' })).toHaveValue('streaming'));
        audioEngine.updateDeviceParam.mockClear();
        fireEvent.click(screen.getByRole('button', { name: 'Apply preset' }));
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith('track', 'a', 'lim_ceiling', -1)
        );
        expect(getProofState('a').patch.presetId).toBe('streaming');

        seedProofParameters({ target_mode: 5, target_lufs: -18 });
        act(() => proofStore.set({}));
        await waitFor(() => expect(screen.getByRole('combobox', { name: 'Target' })).toHaveValue('custom'));
        expect(screen.getByRole('button', { name: 'Apply target' })).toBeDisabled();
        expect(projectParameter('a', 'target_lufs')).toBe(-18);
        expect(screen.getByLabelText('Target loudness')).toHaveTextContent('-18.0 LUFS');
    });

    it('recovers explicit preset identity through target Undo and the saved session history', async () => {
        render(<ProofPanel deviceId="a" />);
        const preset = screen.getByRole('combobox', { name: 'Preset' });
        const target = screen.getByRole('combobox', { name: 'Target' });
        choosePreset('streaming');
        await waitFor(() => expect(preset).toHaveValue('streaming'));
        const history = captureUndoHistory();
        expect(history.past).toHaveLength(1);

        audioEngine.updateDeviceParam.mockClear();
        await act(() => selectProofPatch('a', { kind: 'preset', presetId: 'streaming' }));
        expect(preset).toHaveValue('streaming');
        expect(captureUndoHistory()).toEqual(history);
        expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith('track', 'a', 'lim_ceiling', -1);
        await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Apply target' })));
        expect(preset).toHaveValue('streaming');
        expect(captureUndoHistory()).toEqual(history);

        chooseTarget('broadcast');
        await waitFor(() => expect(target).toHaveValue('broadcast'));
        expect(preset).not.toHaveValue('streaming');
        expect(getProofState('a').patch.name).toBe('Streaming Master');
        expect(captureUndoHistory().past).toHaveLength(2);
        stampSessionUndoWitness();
        expect(sessionStorage.getItem(SESSION_KEY)).toContain('setProofPatchSelection');
        registerHandlers();
        expect(captureUndoHistory().past).toHaveLength(2);

        await act(() => undo());
        expect(preset).toHaveValue('streaming');
        expect(target).toHaveValue('streaming');
        expect(getProofState('a').patch.name).toBe('Streaming Master');
        stampSessionUndoWitness();
        registerHandlers();
        expect(captureUndoHistory().future).toHaveLength(1);

        await act(() => redo());
        expect(preset).not.toHaveValue('streaming');
        expect(target).toHaveValue('broadcast');
        expect(getProofState('a').patch.name).toBe('Streaming Master');

        chooseTarget('streaming');
        await waitFor(() => expect(target).toHaveValue('streaming'));
        expect(preset).not.toHaveValue('streaming');
        const numericallyEqual = captureUndoHistory();
        choosePreset('streaming');
        await waitFor(() => expect(preset).toHaveValue('streaming'));
        expect(captureUndoHistory()).toEqual(numericallyEqual);
    });

    it('orders a pending ceiling release, target pick, and factory pick before replay', async () => {
        render(<ProofPanel deviceId="a" />);
        const entered = Promise.withResolvers<void>();
        const held = Promise.withResolvers<void>();
        const barrier = transactSnapshot(async () => {
            entered.resolve();
            await held.promise;
        });
        await entered.promise;
        try {
            const ceiling = beginMasterCeilingPreview();
            const preview = getProofState('a').patch.limCeiling;
            chooseTarget('broadcast');
            choosePreset('club');
            expect(captureUndoHistory().past).toEqual([]);
            expect(documentParameter('a', 'lim_ceiling')).toBeUndefined();
            held.resolve();
            await barrier;
            await waitFor(() => expect(getProofState('a').patch.presetId).toBe('club'));
            fireEvent.pointerUp(ceiling, { pointerId: 1 });

            expect(captureUndoHistory().past).toMatchObject([
                { action: { type: 'setDeviceParameter', payload: { paramId: 'lim_ceiling', value: preview } } },
                {
                    action: {
                        type: 'setProofPatchSelection',
                        payload: { selection: { kind: 'target', target: 'broadcast' } },
                    },
                },
                {
                    action: {
                        type: 'setProofPatchSelection',
                        payload: { selection: { kind: 'preset', presetId: 'club' } },
                    },
                },
            ]);
            await act(() => undo());
            expect(getProofState('a').patch).toMatchObject({
                target: 'broadcast',
                targetLufs: -23,
                limCeiling: preview,
            });
            expect(documentParameter('a', 'lim_ceiling')).toBe(preview);
            await act(() => undo());
            expect(getProofState('a').patch).toMatchObject({
                target: 'streaming',
                targetLufs: -14,
                limCeiling: preview,
            });
            expect(documentParameter('a', 'target_mode')).toBeUndefined();
            await act(() => undo());
            expect(documentParameter('a', 'lim_ceiling')).toBeUndefined();
            expect(ceiling).toHaveAttribute('aria-valuenow', '-1');
        } finally {
            held.resolve();
            await barrier;
        }
    });

    it.each([{ kind: 'target' }, { kind: 'preset' }])(
        'does not retarget a waiting $kind choice to a replacement with the same ID',
        async ({ kind }) => {
            const device = () => getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks[0]?.devices[0];
            const original = device();
            const originalIdentity = original && getObjectId(original);
            if (!original || !originalIdentity) {
                throw new Error('Missing the original Proof owner');
            }
            const replacement = { ...structuredClone(original), parameterValues: { lim_ceiling: -3 } };
            render(<ProofPanel deviceId="a" />);
            const entered = Promise.withResolvers<void>();
            const held = Promise.withResolvers<void>();
            const barrier = transactSnapshot(async (snapshotTransaction) => {
                entered.resolve();
                await held.promise;
                mutateCrdtDoc<{ tracks: TrackStoreState }>({
                    id: 'root',
                    snapshotTransaction,
                    changeFn: (doc) => {
                        const track = doc.tracks.tracks[0];
                        if (!track) {
                            throw new Error('Missing the Proof track');
                        }
                        track.devices.splice(0, 1, replacement);
                    },
                });
                trackStore.hydrate();
            });
            await entered.promise;
            try {
                const ceiling = beginMasterCeilingPreview();
                if (kind === 'preset') {
                    fireEvent.pointerUp(ceiling, { pointerId: 1 });
                }
                if (kind === 'target') {
                    chooseTarget('broadcast');
                } else {
                    choosePreset('club');
                }
                const settlement = proofLimiterCeiling.settlement('a');
                if (!settlement) {
                    throw new Error('Expected a held ceiling release');
                }
                await act(async () => {
                    held.resolve();
                    await barrier;
                    await settlement.done;
                });
                const committedDevice = device();
                expect(committedDevice).toEqual(replacement);
                expect(committedDevice && getObjectId(committedDevice)).not.toBe(originalIdentity);
                expect(captureUndoHistory().past).toEqual([]);
                expect(getProofState('a').patch.target).toBe('streaming');
                expect(getProofState('a').patch.presetId).toBeUndefined();
            } finally {
                held.resolve();
                await barrier;
            }
        }
    );

    it('discards a still-held ceiling when selecting a preset and ignores the late terminal event', async () => {
        render(<ProofPanel deviceId="a" />);
        const ceiling = beginMasterCeilingPreview();
        choosePreset('club');
        await waitFor(() => expect(getProofState('a').patch.presetId).toBe('club'));

        fireEvent.pointerUp(ceiling, { pointerId: 1 });
        expect(captureUndoHistory().past).toHaveLength(1);
        expect(documentParameter('a', 'lim_ceiling')).toBe(-0.5);
        await act(() => undo());
        expect(documentParameter('a', 'lim_ceiling')).toBeUndefined();
        expect(ceiling).toHaveAttribute('aria-valuenow', '-1');
    });

    it('replays a target without retiring a ceiling preview acquired afterward', async () => {
        render(<ProofPanel deviceId="a" />);
        chooseTarget('broadcast');
        await waitFor(() => expect(captureUndoHistory().past).toHaveLength(1));
        const ceiling = beginMasterCeilingPreview();
        const preview = getProofState('a').patch.limCeiling;
        audioEngine.updateDeviceParam.mockClear();
        audioEngine.updateDevicePatch.mockClear();

        await act(() => undo());
        expect(ceiling).toHaveAttribute('aria-valuenow', String(preview));
        expect(documentParameter('a', 'lim_ceiling')).toBeUndefined();
        expect(audioEngine.updateDeviceParam).not.toHaveBeenCalled();
        expect(audioEngine.updateDevicePatch).not.toHaveBeenCalled();
        fireEvent.pointerUp(ceiling, { pointerId: 1 });
        await waitFor(() => expect(documentParameter('a', 'lim_ceiling')).toBe(preview));
        expect(captureUndoHistory().past).toMatchObject([
            { action: { type: 'setDeviceParameter', payload: { paramId: 'lim_ceiling', value: preview } } },
        ]);
    });

    it.each([
        { kind: 'target', target: 'broadcast' },
        { kind: 'preset', presetId: 'club' },
    ] as const)('refuses a waiting $kind change after a peer changes its captured target', async (selection) => {
        seedProofParameters({ target_mode: 1, target_lufs: -9, lim_ceiling: -3 });
        await seedSentinel();
        const initialHistory = captureUndoHistory();
        render(<ProofPanel deviceId="a" />);
        const initialPatch = getProofState('a').patch;
        const entered = Promise.withResolvers<void>();
        const held = Promise.withResolvers<void>();
        const barrier = transactSnapshot(async (snapshotTransaction) => {
            entered.resolve();
            await held.promise;
            mutateCrdtDoc<{ tracks: TrackStoreState }>({
                id: 'root',
                snapshotTransaction,
                changeFn: (doc) => {
                    const device = doc.tracks.tracks[0]?.devices[0];
                    if (!device) {
                        throw new Error('Missing the Proof owner');
                    }
                    device.parameterValues.target_mode = 4;
                    device.parameterValues.target_lufs = -16;
                },
            });
            trackStore.hydrate();
        });
        await entered.promise;
        try {
            const pending = selectProofPatch('a', selection);
            await act(async () => {
                held.resolve();
                await barrier;
                await pending;
            });
            expectProofParameters({ target_mode: 4, target_lufs: -16, lim_ceiling: -3 });
            expect(captureUndoHistory()).toEqual(initialHistory);
            expect(getProofState('a').patch).toBe(initialPatch);
            expect(audioEngine.updateDeviceParam).not.toHaveBeenCalledWith(
                'track',
                'a',
                expect.any(String),
                expect.any(Number)
            );
        } finally {
            held.resolve();
            await barrier;
        }
    });

    it('groups macro controls and taps in the saved signal order', () => {
        seedProofParameters({
            chain_order_0: 3,
            chain_order_1: 1,
            chain_order_2: 2,
            chain_order_3: 0,
            chain_order_4: 4,
        });
        render(<ProofPanel deviceId="a" />);
        const macros = screen.getByRole('region', { name: 'Macros controls' });
        const groups = within(macros)
            .getAllByRole('group')
            .filter((group) => group.getAttribute('aria-label')?.endsWith(' stage'));
        expect(groups.map((group) => group.getAttribute('aria-label'))).toEqual([
            'Exciter stage',
            'Dynamics stage',
            'Imager stage',
            'EQ stage',
            'Limiter stage',
        ]);
        for (const stage of ['Exciter', 'Dynamics', 'Imager', 'EQ', 'Limiter']) {
            const group = within(macros).getByRole('group', { name: `${stage} stage` });
            expect(within(group).getByLabelText(`After ${stage} peak left`)).toBeVisible();
            expect(within(group).getByLabelText(`After ${stage} peak right`)).toBeVisible();
        }
        for (const [stage, slider] of [
            ['Exciter', 'Exciter Drive'],
            ['Dynamics', 'Dynamics Threshold'],
            ['Imager', 'Imager Width'],
        ] as const) {
            const group = within(macros).getByRole('group', { name: `${stage} stage` });
            expect(within(group).getByRole('button', { name: `${stage} module` })).toHaveAttribute(
                'aria-pressed',
                String(stage !== 'Exciter')
            );
            expect(within(group).getByRole('slider', { name: slider })).toBeVisible();
        }
        expect(screen.getByText('Maximum true peak since reset')).toBeVisible();
        expect(screen.getByRole('slider', { name: 'Master limiter ceiling' })).toBeVisible();
    });

    it('offers named sections without writing history and replays legacy depth independently', async () => {
        seedProofParameters({});
        render(<ProofPanel deviceId="a" />);
        const history = captureUndoHistory();
        const patch = getProofState('a').patch;
        const sections = ['Macros', 'EQ', 'Dynamics', 'Imager', 'Exciter', 'Limiter', 'Signal Chain', 'Metering'];
        for (const section of sections) {
            selectSection(section);
            expect(screen.getByRole('region', { name: `${section} controls` })).toBeVisible();
            expect(getProofState('a').patch).toBe(patch);
            expect(captureUndoHistory()).toEqual(history);
        }
        await act(async () => {
            await executeUserAppAction({
                type: 'setDeviceState',
                payload: { deviceId: 'a', state: { version: 1, data: { disclosureTier: 'route' } } },
            });
        });
        expect(getProofState('a').uiLevel).toBe(4);
        await act(() =>
            executeUserAppAction({
                type: 'setDeviceState',
                payload: { deviceId: 'a', state: { version: 1, data: { disclosureTier: 'shape' } } },
            })
        );
        expect(getProofState('a').uiLevel).toBe(2);
        await act(() =>
            executeUserAppAction({
                type: 'setDeviceState',
                payload: { deviceId: 'a', state: { version: 1, data: { disclosureTier: 'route' } } },
            })
        );
        expect(getProofState('a').uiLevel).toBe(4);
        selectSection('EQ');
        expect(screen.getByRole('slider', { name: 'EQ Low Cut frequency' })).toBeVisible();
    });

    it('resets section selection when replacing the device while retaining restored ceiling', async () => {
        seedProofParameters({ lim_ceiling: -1.1 });
        const panel = render(<ProofPanel deviceId="a" />);
        selectSection('Signal Chain');
        panel.rerender(<ProofPanel deviceId="b" />);
        expect(screen.getByRole('button', { name: 'Macros' })).toHaveAttribute('aria-pressed', 'true');
        panel.rerender(<ProofPanel deviceId="a" />);
        expect(screen.getByRole('button', { name: 'Macros' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('slider', { name: 'Master limiter ceiling' })).toHaveAttribute('aria-valuenow', '-1.1');
    });

    it('restores independent legacy depth and sound after cache reset without a bridge', async () => {
        const project = trackStore.value;
        if (!project) {
            throw new Error('Missing project');
        }
        trackStore.set({
            ...project,
            tracks: project.tracks.map((track) => ({
                ...track,
                devices: track.devices.map((device) => ({
                    ...device,
                    deviceState: { version: 1, data: { disclosureTier: device.id === 'a' ? 'lab' : 'shape' } },
                    parameterValues: { lim_ceiling: device.id === 'a' ? -1.1 : -3 },
                })),
            })),
        });
        flushAutomergeStorageWrites();
        act(() => proofStore.set({}));
        const panel = render(<ProofPanel deviceId="a" />);
        expect(getProofState('a').uiLevel).toBe(5);
        expect(screen.getByRole('slider', { name: 'Master limiter ceiling' })).toHaveAttribute('aria-valuenow', '-1.1');
        selectSection('EQ');
        act(() => proofStore.set({}));
        expect(getProofState('a').uiLevel).toBe(5);
        expect(screen.getByRole('slider', { name: 'Master limiter ceiling' })).toHaveAttribute('aria-valuenow', '-1.1');
        expect(screen.getByRole('slider', { name: 'EQ Low Cut frequency' })).toBeVisible();
        panel.unmount();
        const restored = render(<ProofPanel deviceId="b" />);
        expect(getProofState('b').uiLevel).toBe(2);
        expect(screen.getByRole('slider', { name: 'Master limiter ceiling' })).toHaveAttribute('aria-valuenow', '-3');
        restored.rerender(<ProofPanel deviceId="a" />);
        expect(getProofState('a').uiLevel).toBe(5);
        expect(screen.getByRole('slider', { name: 'Master limiter ceiling' })).toHaveAttribute('aria-valuenow', '-1.1');
        expect(trackStore.value?.tracks[0]?.devices.map((device) => device.deviceState)).toEqual([
            { version: 1, data: { disclosureTier: 'lab' } },
            { version: 1, data: { disclosureTier: 'shape' } },
        ]);
    });

    it('projects numeric legacy depth without changing sound or tap state', async () => {
        render(<ProofPanel deviceId="a" />);
        const instance = getProofState('a');
        act(() =>
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) => ({
                    ...track,
                    devices: track.devices.map((device) =>
                        device.id === 'a' ? { ...device, deviceState: { version: 1, data: { uiLevel: 4 } } } : device
                    ),
                })),
            })
        );
        expect(getProofState('a').uiLevel).toBe(4);
        expect(getProofState('a').patch).toBe(instance.patch);
        expect(getProofState('a').tapPeaks).toBe(instance.tapPeaks);
        expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual({ version: 1, data: { uiLevel: 4 } });
        selectSection('Signal Chain');
        expect(screen.getByRole('group', { name: 'Signal Chain Order' })).toBeVisible();
    });

    it('announces one loudness warning across sections', async () => {
        updateProofMeters('a', { ...getProofState('a'), integratedLufs: -4 });
        render(<ProofPanel deviceId="a" />);
        for (const section of [
            'Macros',
            'EQ',
            'Dynamics',
            'Imager',
            'Exciter',
            'Limiter',
            'Signal Chain',
            'Metering',
        ]) {
            selectSection(section);
            expect(screen.getByRole('alert')).toHaveTextContent(/LUFS/);
        }
    });

    it('groups comparison controls with timed readings and routes both resets to the shared meter reset', () => {
        const resetIntegrated = vi.fn();
        registerProofDevice({ deviceId: 'a', bridge: { reorderModules: vi.fn(), resetIntegrated } });
        updateProofMeters('a', {
            ...getProofState('a'),
            inputLufs: -18,
            outputLufs: -14,
            integratedLufs: -15,
            truePeakDb: -2,
            lra: 4,
        });
        const history = captureUndoHistory();
        render(<ProofPanel deviceId="a" />);
        const desk = within(screen.getByRole('region', { name: 'Listening comparison' }));
        expect(desk.getByRole('button', { name: 'A/B compare' })).toBeVisible();
        expect(desk.getByRole('slider', { name: 'Master limiter ceiling' })).toBeVisible();
        expect(desk.getByText('Ceiling -1.0 dBTP')).toBeVisible();
        expect(
            desk.getByText('With Proof enabled: A dry at chain input, input and output gain bypassed · B wet')
        ).toBeVisible();
        expect(desk.getByText('400 ms · before input gain')).toBeVisible();
        expect(desk.getByText('400 ms output')).toBeVisible();
        expect(desk.getByText('Since reset · held in A')).toBeVisible();
        expect(desk.getByText('Maximum true peak since reset')).toBeVisible();
        expect(desk.getByText('In', { exact: true }).parentElement).toHaveTextContent('-18.0 LUFS');
        expect(desk.getByText('Out', { exact: true }).parentElement).toHaveTextContent('-14.0 LUFS');
        expect(desk.getByText('Integrated', { exact: true }).parentElement).toHaveTextContent('-15.0 LUFS');
        expect(desk.getByText('Peak', { exact: true }).parentElement).toHaveTextContent('-2.0 dBTP');
        expect(desk.getByText('LRA · since reset', { exact: true }).parentElement).toHaveTextContent('4.0 LU');
        act(() =>
            updateProofMeters('a', {
                ...getProofState('a'),
                inputLufs: -20,
                outputLufs: -16,
                integratedLufs: -17,
                truePeakDb: -3,
                lra: 5,
            })
        );
        expect(desk.getByText('In', { exact: true }).parentElement).toHaveTextContent('-20.0 LUFS');
        expect(desk.getByText('Out', { exact: true }).parentElement).toHaveTextContent('-16.0 LUFS');
        expect(desk.getByText('Integrated', { exact: true }).parentElement).toHaveTextContent('-17.0 LUFS');
        expect(desk.getByText('Peak', { exact: true }).parentElement).toHaveTextContent('-3.0 dBTP');
        expect(desk.getByText('LRA · since reset', { exact: true }).parentElement).toHaveTextContent('5.0 LU');
        const compare = desk.getByRole('button', { name: 'A/B compare' });
        fireEvent.click(compare);
        expect(compare).toHaveAttribute('aria-pressed', 'true');
        expect(compare).toHaveTextContent('A / dry');
        expect(audioEngine.updateDeviceParam.mock.calls.map((args) => args.slice(0, 4))).toContainEqual([
            'track',
            'a',
            'ab_bypass',
            1,
        ]);
        fireEvent.click(desk.getByRole('button', { name: 'Reset meters (Integrated, Peak and LRA)' }));
        expect(resetIntegrated).toHaveBeenCalledOnce();
        selectSection('Metering');
        fireEvent.click(
            within(screen.getByRole('region', { name: 'Metering controls' })).getByRole('button', {
                name: 'Reset Integrated, Peak & LRA',
            })
        );
        expect(resetIntegrated).toHaveBeenCalledTimes(2);
        expect(captureUndoHistory()).toEqual(history);
        expect(projectParameter('a', 'ab_bypass')).toBeUndefined();
        expect(documentParameter('a', 'ab_bypass')).toBeUndefined();
    });

    it('keeps A/B compare runtime-only through the rendered wet/dry round-trip', async () => {
        // Covers the runtime-only wet/dry round-trip. The retained Proof panel
        // E2E continues to exercise application mount, device routing and saved
        // disclosure integration.
        render(<ProofPanel deviceId="a" />);
        const compare = screen.getByRole('button', { name: 'A/B compare' });

        expect(compare).toHaveAttribute('aria-pressed', 'false');
        expect(compare).toHaveTextContent('B / wet');
        expect(getProofState('a').abBypass).toBe(false);

        fireEvent.click(compare);
        await waitFor(() => {
            expect(compare).toHaveAttribute('aria-pressed', 'true');
            expect(compare).toHaveTextContent('A / dry');
            expect(getProofState('a').abBypass).toBe(true);
        });

        fireEvent.click(compare);
        await waitFor(() => {
            expect(compare).toHaveAttribute('aria-pressed', 'false');
            expect(compare).toHaveTextContent('B / wet');
            expect(getProofState('a').abBypass).toBe(false);
        });

        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues).toEqual({});
        expect(
            getCrdtDoc<{ tracks: Pick<TrackStoreState, 'tracks'> }>('root')?.tracks.tracks[0]?.devices[0]
                ?.parameterValues
        ).toEqual({});
    });

    it('routes every Build module toggle to its own patch and persisted parameter', async () => {
        // Covers each Build module's on/off patch and persisted parameter. The
        // application-level add/open/state witness remains in the Proof panel E2E.
        render(<ProofPanel deviceId="a" />);

        const modules = [
            { label: 'EQ', key: 'eqBypassed', parameter: 'eq_bypass', initial: false },
            { label: 'Dynamics', key: 'dynBypassed', parameter: 'dyn_bypass', initial: false },
            { label: 'Imager', key: 'imgBypassed', parameter: 'img_bypass', initial: false },
            { label: 'Exciter', key: 'excBypassed', parameter: 'exc_bypass', initial: true },
            { label: 'Limiter', key: 'limBypassed', parameter: 'lim_bypass', initial: false },
        ] as const;
        for (const module of modules) {
            selectSection(module.label);
            const controls = screen.getByRole('region', { name: `${module.label} controls` });
            const toggle = within(controls).getByRole('button', { name: `${module.label} module` });
            const initialPatch = getProofState('a').patch;
            const initialParameters = trackStore.value?.tracks[0]?.devices[0]?.parameterValues;
            expect(initialPatch[module.key]).toBe(module.initial);
            expect(toggle).toHaveAttribute('aria-pressed', String(!module.initial));
            expect(toggle).toHaveTextContent(module.initial ? 'OFF' : 'ON');

            const bypassed = !module.initial;
            fireEvent.click(toggle);
            await waitFor(() => {
                expect(getProofState('a').patch[module.key]).toBe(bypassed);
                expect(toggle).toHaveAttribute('aria-pressed', String(!bypassed));
                expect(toggle).toHaveTextContent(bypassed ? 'OFF' : 'ON');
                expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues?.[module.parameter]).toBe(
                    bypassed ? 1 : 0
                );
            });

            const currentPatch = getProofState('a').patch;
            for (const other of modules) {
                expect(currentPatch[other.key]).toBe(other.key === module.key ? bypassed : initialPatch[other.key]);
            }
            const currentParameters = trackStore.value?.tracks[0]?.devices[0]?.parameterValues;
            expect(currentParameters).toMatchObject({ ...initialParameters, [module.parameter]: bypassed ? 1 : 0 });
            expect(trackStore.value?.tracks[0]?.devices[1]?.parameterValues).toEqual({});

            fireEvent.click(toggle);
            await waitFor(() => {
                expect(getProofState('a').patch[module.key]).toBe(module.initial);
                expect(toggle).toHaveAttribute('aria-pressed', String(!module.initial));
                expect(toggle).toHaveTextContent(module.initial ? 'OFF' : 'ON');
                expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues?.[module.parameter]).toBe(
                    module.initial ? 1 : 0
                );
            });
            const restoredPatch = getProofState('a').patch;
            for (const other of modules) {
                expect(restoredPatch[other.key]).toBe(initialPatch[other.key]);
            }
        }
    });

    it('updates the Build Dynamics Sub threshold and ratio controls independently', async () => {
        // Covers the first Dynamics-band threshold and ratio keyboard values
        // through the real ProofDynSection.
        render(<ProofPanel deviceId="a" />);
        selectSection('Dynamics');

        const initial = getProofState('a').patch;
        await pressProofSlider('Dynamics Sub threshold', -20, -19.5, 'dyn_band0_threshold');
        expect(getProofState('a').patch.dynBands[0]?.threshold).toBe(-19.5);
        expect(getProofState('a').patch.dynBands[0]?.ratio).toBe(initial.dynBands[0]?.ratio);
        expect(projectParameter('b', 'dyn_band0_threshold')).toBeUndefined();

        await pressProofSlider('Dynamics Sub ratio', 2, 2.5, 'dyn_band0_ratio');
        expect(getProofState('a').patch.dynBands[0]?.ratio).toBe(2.5);
        expect(getProofState('a').patch.dynBands[0]?.threshold).toBe(-19.5);
        expect(getProofState('a').patch.dynBands[1]).toEqual(initial.dynBands[1]);
    });

    it('updates the Build EQ Low Cut gain and frequency independently', async () => {
        // Covers the Low Cut gain and frequency keyboard values through the
        // real ProofEqSection.
        render(<ProofPanel deviceId="a" />);
        selectSection('EQ');

        const initial = getProofState('a').patch;
        await pressProofSlider('EQ Low Cut gain', 0, 0.5, 'eq_band0_gain');
        expect(getProofState('a').patch.eqBands[0]?.gain).toBe(0.5);
        expect(projectParameter('b', 'eq_band0_gain')).toBeUndefined();

        await pressProofSlider('EQ Low Cut frequency', 30, 31, 'eq_band0_freq');
        expect(getProofState('a').patch.eqBands[0]?.freq).toBe(31);
        expect(getProofState('a').patch.eqBands[0]?.gain).toBe(0.5);
        expect(getProofState('a').patch.eqBands[1]).toEqual(initial.eqBands[1]);
    });

    it('updates the Low-Mid width and Hi-Mid drive with linked bands intact', async () => {
        // Covers the Low-Mid width and Hi-Mid drive writes through the real
        // controls; no audio output is claimed.
        render(<ProofPanel deviceId="a" />);
        selectSection('Imager');

        const initial = getProofState('a').patch;
        await pressProofSlider('Imager Low-Mid width', 0.8, 0.81, 'img_width1');
        expect(getProofState('a').patch.imgBandWidth).toEqual([0, 0.81, 1, 1.3]);
        expect(projectParameter('b', 'img_width1')).toBeUndefined();

        selectSection('Exciter');
        await pressProofSlider('Exciter Hi-Mid drive', 0.2, 0.21, 'exc_band2_drive');
        expect(getProofState('a').patch.excBands[2]?.drive).toBe(0.21);
        expect(getProofState('a').patch.excBands[2]?.enabled).toBe(initial.excBands[2]?.enabled);
        expect(getProofState('a').patch.excBands[0]).toEqual(initial.excBands[0]);
    });

    it.each([undefined, -1, -3])('replays a held ceiling from prior value %s on the same panel', async (previous) => {
        const initialParams: Record<string, number> = previous === undefined ? {} : { lim_ceiling: previous };
        const state = trackStore.value;
        if (!state) {
            throw new Error('Missing the Proof fixture project');
        }
        trackStore.set({
            ...state,
            tracks: state.tracks.map((track) => ({
                ...track,
                automationMode: 'touch',
                devices: track.devices.map((device) =>
                    device.id === 'a' ? { ...device, parameterValues: initialParams } : device
                ),
            })),
        });
        flushAutomergeStorageWrites();
        await executeUserAppAction({
            type: 'setDeviceParameter',
            payload: { deviceId: 'b', paramId: 'lim_ceiling', value: -4 },
        });
        const before = captureUndoHistory();
        expect(before.past).toHaveLength(1);
        render(<ProofPanel deviceId="a" />);
        selectSection('Limiter');
        const ceiling = screen.getByRole('slider', { name: /^Master limiter ceiling$/ });
        const sliders = [ceiling, screen.getByRole('slider', { name: /^Limiter ceiling$/ })];
        const assertDisplay = (value: number): void => {
            for (const slider of sliders) {
                expect(Number(slider.getAttribute('aria-valuenow'))).toBeCloseTo(value, 12);
            }
        };
        const assertCanonical = (value: number | undefined): void => {
            const projected = trackStore.value?.tracks[0]?.devices;
            const raw = getCrdtDoc<{ tracks: Pick<TrackStoreState, 'tracks'> }>('root')?.tracks.tracks[0]?.devices;
            for (const devices of [projected, raw]) {
                const params = devices?.find((device) => device.id === 'a')?.parameterValues;
                if (!params) {
                    throw new Error('Missing the addressed Proof parameter row');
                }
                expect(Object.hasOwn(params, 'lim_ceiling')).toBe(value !== undefined);
                expect(params).toEqual(value === undefined ? {} : { lim_ceiling: value });
                expect(devices?.find((device) => device.id === 'b')?.parameterValues).toEqual({ lim_ceiling: -4 });
            }
        };
        const descriptorDefault = getPluginById('proof')?.parameters.find(
            ({ id }) => id === 'lim_ceiling'
        )?.defaultValue;
        expect(descriptorDefault).toBe(-1);
        assertDisplay(previous ?? -1);
        assertCanonical(previous);
        const ceilingLane = createAutomationLane('track', 'a:lim_ceiling', 'Ceiling', -12, 0);
        const sentinelLane = createAutomationLane('track', 'b:input_gain', 'Other device input');
        automationStore.set({ lanes: [ceilingLane, sentinelLane] });
        const context = new AudioContext();
        recordingContext = context;
        setAutomationRecordingDependencies({
            getAudioContext: getRecordingContext,
            getCompensationDelay: getNoCompensationDelay,
        });
        transportStore.set({ ...defaultTransportState, isPlaying: true });
        startAutomationRecording();
        recordAutomationValue('track', 'b:input_gain', 0.7, 1);
        audioEngine.updateDeviceParam.mockClear();
        beginCeilingDrag(ceiling);
        function preview(clientY: number, precedingValue: number): number {
            fireEvent.pointerMove(ceiling, { pointerId: 1, clientY });
            const sample = getProofState('a').patch.limCeiling;
            expect(sample).toBeLessThan(precedingValue);
            assertDisplay(sample);
            assertCanonical(previous);
            expect(captureUndoHistory()).toEqual(before);
            return sample;
        }
        const firstSample = preview(110, previous ?? -1);
        await act(() =>
            executeUserAppAction(
                {
                    type: 'renameTrack',
                    payload: { trackId: 'track', name: 'Renamed while held' },
                },
                { skipUndo: true }
            )
        );
        expect(trackStore.value?.tracks[0]?.name).toBe('Renamed while held');
        assertDisplay(firstSample);
        const lastSample = preview(130, firstSample);
        expect(audioEngine.updateDeviceParam.mock.calls.map((args) => args.slice(0, 3))).toEqual([
            ['track', 'a', 'lim_ceiling'],
            ['track', 'a', 'lim_ceiling'],
        ]);
        audioEngine.updateDeviceParam.mockClear();
        fireEvent.pointerUp(ceiling, { pointerId: 1 });
        await waitFor(() => expect(captureUndoHistory().past).toHaveLength(before.past.length + 1));
        expect(captureUndoHistory().past[0]).toEqual(before.past[0]);
        expect(captureUndoHistory().past.at(-1)).toMatchObject({
            kind: 'action',
            action: {
                type: 'setDeviceParameter',
                payload: {
                    deviceId: 'a',
                    paramId: 'lim_ceiling',
                    value: lastSample,
                    automationRecordingPolicy: 'suppressed',
                },
            },
        });
        assertCanonical(lastSample);
        assertDisplay(lastSample);
        expect(audioEngine.updateDeviceParam.mock.calls.map((args) => args.slice(0, 4))).toEqual([
            ['track', 'a', 'lim_ceiling', lastSample],
        ]);

        audioEngine.updateDeviceParam.mockClear();
        await act(() => undo());
        assertCanonical(previous);
        assertDisplay(previous ?? -1);
        expect(captureUndoHistory().past).toEqual(before.past);
        expect(audioEngine.updateDeviceParam.mock.calls.map((args) => args.slice(0, 4))).toEqual([
            ['track', 'a', 'lim_ceiling', previous ?? -1],
        ]);

        audioEngine.updateDeviceParam.mockClear();
        await act(() => redo());
        assertCanonical(lastSample);
        assertDisplay(lastSample);
        expect(captureUndoHistory().past).toHaveLength(before.past.length + 1);
        expect(audioEngine.updateDeviceParam.mock.calls.map((args) => args.slice(0, 4))).toEqual([
            ['track', 'a', 'lim_ceiling', lastSample],
        ]);
        act(() => stopAutomationRecording());
        expect(automationStore.value?.lanes.map(({ parameterId, points }) => ({ parameterId, points }))).toEqual([
            { parameterId: 'a:lim_ceiling', points: [] },
            { parameterId: 'b:input_gain', points: [{ beat: 1, value: 0.7, curve: 'linear', tension: 0 }] },
        ]);
    });

    it('carries a held ceiling into its first runtime registration and replays its one history entry', async () => {
        render(<ProofPanel deviceId="a" />);
        const ceiling = beginMasterCeilingPreview();
        const preview = getProofState('a').patch.limCeiling;
        const baselineHistory = captureUndoHistory();
        const previewWrite = audioEngine.updateDeviceParam.mock.calls.at(-1);
        expect(previewWrite).toEqual(['track', 'a', 'lim_ceiling', preview, expect.any(Symbol)]);
        expect(documentParameter('a', 'lim_ceiling')).toBeUndefined();
        audioEngine.updateDeviceParam.mockClear();

        act(() => {
            registerProofDevice({ deviceId: 'a', bridge: { reorderModules: vi.fn(), resetIntegrated: vi.fn() } });
            syncFullPatch('a');
        });
        const mountedWhileHeld = Number(ceiling.getAttribute('aria-valuenow'));
        const registrationWrite = audioEngine.updateDeviceParam.mock.calls.find(([, , key]) => key === 'lim_ceiling');
        expect(documentParameter('a', 'lim_ceiling')).toBeUndefined();
        expect(captureUndoHistory()).toEqual(baselineHistory);

        selectSection('EQ');
        expect(screen.getByRole('region', { name: 'EQ controls' })).toBeVisible();
        expect(getProofState('a').patch.limCeiling).toBe(preview);
        const device = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks[0]?.devices[0];
        expect(device?.deviceState).toBeUndefined();
        expect(ceiling).toHaveAttribute('aria-valuenow', String(preview));
        expect(captureUndoHistory()).toEqual(baselineHistory);
        fireEvent.pointerUp(ceiling, { pointerId: 1 });
        await waitFor(() => expect(documentParameter('a', 'lim_ceiling')).toBe(preview));
        expect(projectParameter('a', 'lim_ceiling')).toBe(preview);
        expect(captureUndoHistory().past).toHaveLength(baselineHistory.past.length + 1);
        expect(mountedWhileHeld).toBe(preview);
        expect(registrationWrite).toEqual(previewWrite);
        expect(Number(ceiling.getAttribute('aria-valuenow'))).toBe(preview);

        await act(() => undo());
        expect(documentParameter('a', 'lim_ceiling')).toBeUndefined();
        expect(projectParameter('a', 'lim_ceiling')).toBeUndefined();
        expect(ceiling).toHaveAttribute('aria-valuenow', '-1');
        await act(() => redo());
        expect(documentParameter('a', 'lim_ceiling')).toBe(preview);
        expect(projectParameter('a', 'lim_ceiling')).toBe(preview);
        expect(Number(ceiling.getAttribute('aria-valuenow'))).toBe(preview);
    });

    it('retires an old ceiling drag when a registered Proof bridge is replaced', async () => {
        registerProofDevice({ deviceId: 'a', bridge: { reorderModules: vi.fn(), resetIntegrated: vi.fn() } });
        render(<ProofPanel deviceId="a" />);
        const ceiling = beginMasterCeilingPreview();
        act(() => {
            registerProofDevice({ deviceId: 'a', bridge: { reorderModules: vi.fn(), resetIntegrated: vi.fn() } });
            syncFullPatch('a');
        });
        expect(ceiling).toHaveAttribute('aria-valuenow', '-1');
        audioEngine.updateDeviceParam.mockClear();
        await act(async () => {
            fireEvent.pointerUp(ceiling, { pointerId: 1 });
        });
        expect(audioEngine.updateDeviceParam).not.toHaveBeenCalled();
        expect(documentParameter('a', 'lim_ceiling')).toBeUndefined();
        expect(projectParameter('a', 'lim_ceiling')).toBeUndefined();
        expect(captureUndoHistory().past).toEqual([]);
    });

    it('settles successive ceiling releases before the bypass write waiting on them', async () => {
        render(<ProofPanel deviceId="a" />);
        selectSection('Macros');
        const entered = Promise.withResolvers<void>();
        const held = Promise.withResolvers<void>();
        const barrier = transactSnapshot(async () => {
            entered.resolve();
            await held.promise;
        });
        await entered.promise;
        const writes: (number | undefined)[] = [];
        const unsubscribe = trackStore.subscribe(() => {
            if (projectParameter('a', 'eq_bypass') === 1) {
                writes.push(projectParameter('a', 'lim_ceiling'));
            }
        });
        try {
            const ceiling = beginMasterCeilingPreview();
            const first = getProofState('a').patch.limCeiling;
            fireEvent.pointerUp(ceiling, { pointerId: 1 });
            fireEvent.keyDown(ceiling, { key: 'Home' });
            fireEvent.click(screen.getByRole('button', { name: 'EQ module' }));
            expect(projectParameter('a', 'eq_bypass')).toBeUndefined();
            expect(captureUndoHistory().past).toEqual([]);
            held.resolve();
            await barrier;
            await waitFor(() => expect(documentParameter('a', 'eq_bypass')).toBe(1));
            expect(writes[0]).toBe(-12);
            expect(captureUndoHistory().past).toMatchObject([
                { action: { type: 'setDeviceParameter', payload: { paramId: 'lim_ceiling', value: first } } },
                { action: { type: 'setDeviceParameter', payload: { paramId: 'lim_ceiling', value: -12 } } },
            ]);
        } finally {
            held.resolve();
            await barrier;
            unsubscribe();
        }
    });

    it('refuses a ceiling preview when the eligible owner projection is stale', async () => {
        seedProofParameters({ lim_ceiling: -1 });
        await seedSentinel();
        const history = captureUndoHistory();
        const readDevice = () => getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks[0]?.devices[0];
        render(<ProofPanel deviceId="a" />);
        mutateCrdtDoc<{ tracks: TrackStoreState }>({
            id: 'root',
            changeFn: (doc) => {
                const device = doc.tracks.tracks[0]?.devices[0];
                if (!device) {
                    throw new Error('Missing the Proof device');
                }
                device.deviceState = { version: 1, data: { disclosureTier: 'lab' } };
            },
        });
        const published = structuredClone(readDevice());
        expect(published?.deviceState).toEqual({ version: 1, data: { disclosureTier: 'lab' } });
        expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual({
            version: 1,
            data: { disclosureTier: 'shape' },
        });
        expect(resolveEligibleDeviceWriteTarget('a').status).toBe('eligible');

        const ceiling = screen.getByRole('slider', { name: 'Master limiter ceiling' });
        vi.mocked(captureDeviceParameterRuntimeWriteAuthority).mockClear();
        audioEngine.updateDeviceParam.mockClear();
        await act(async () => {
            beginCeilingDrag(ceiling);
            fireEvent.pointerMove(ceiling, { pointerId: 1, clientY: 130 });
            fireEvent.pointerUp(ceiling, { pointerId: 1 });
            await proofLimiterCeiling.settlement('a')?.done;
        });

        expect(captureDeviceParameterRuntimeWriteAuthority).not.toHaveBeenCalled();
        expect(audioEngine.updateDeviceParam).not.toHaveBeenCalled();
        expect(ceiling).toHaveAttribute('aria-valuenow', '-1');
        expect(projectParameter('a', 'lim_ceiling')).toBe(-1);
        expect(readDevice()).toEqual(published);
        expect(documentParameter('b', 'lim_ceiling')).toBe(-4);
        expect(captureUndoHistory()).toEqual(history);
    });

    it.each(['before release', 'during admission'] as const)(
        'refuses a held ceiling release on an identical replacement published %s',
        async (phase) => {
            const parameters = { input_gain: 2 };
            seedProofParameters(parameters);
            await seedSentinel();
            const baseline = captureUndoHistory();
            const device = () => getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks[0]?.devices[0];
            const original = device();
            const originalIdentity = original && getObjectId(original);
            if (!original || !originalIdentity) {
                throw new Error('Missing the original Proof owner');
            }
            const replacement = structuredClone(original);

            render(<ProofPanel deviceId="a" />);
            const entered = Promise.withResolvers<void>();
            const held = Promise.withResolvers<void>();
            const barrier = transactSnapshot(async (snapshotTransaction) => {
                entered.resolve();
                await held.promise;
                mutateCrdtDoc<{ tracks: TrackStoreState }>({
                    id: 'root',
                    snapshotTransaction,
                    changeFn: (doc) => {
                        const track = doc.tracks.tracks[0];
                        if (!track) {
                            throw new Error('Missing the Proof track');
                        }
                        track.devices.splice(0, 1, replacement);
                    },
                });
                trackStore.hydrate();
            });
            await entered.promise;
            try {
                // The mocked engine accepts the preview under this receipt.
                const runtime = {
                    owner: Symbol('preview receipt'),
                    isCurrent: () => true,
                    canCommit: () => true,
                    release: vi.fn(),
                };
                vi.mocked(captureDeviceParameterRuntimeWriteAuthority).mockReturnValueOnce(runtime);
                audioEngine.updateDeviceParam.mockClear();
                const ceiling = beginMasterCeilingPreview();
                const previewValue = Number(ceiling.getAttribute('aria-valuenow'));
                expect(audioEngine.updateDeviceParam.mock.calls).toEqual([
                    ['track', 'a', 'lim_ceiling', previewValue, runtime.owner],
                ]);
                if (phase === 'before release') {
                    await act(async () => {
                        held.resolve();
                        await barrier;
                    });
                }
                audioEngine.updateDeviceParam.mockClear();
                fireEvent.pointerUp(ceiling, { pointerId: 1 });
                const settlement = proofLimiterCeiling.settlement('a');
                if (!settlement) {
                    throw new Error('Expected the held ceiling to wait on the snapshot');
                }
                await act(async () => {
                    held.resolve();
                    await barrier;
                    await settlement.done;
                });

                const committedDevice = device();
                expect(committedDevice && getObjectId(committedDevice)).not.toBe(originalIdentity);
                expect(committedDevice).toEqual(replacement);
                expectProofParameters(parameters);
                expect(captureUndoHistory()).toEqual(baseline);
                expect(ceiling).toHaveAttribute('aria-valuenow', '-1');
                expect(audioEngine.updateDeviceParam.mock.calls).toEqual([
                    ['track', 'a', 'lim_ceiling', -1, runtime.owner],
                ]);
                expect(runtime.release).toHaveBeenCalledOnce();

                await pressProofSlider('Master limiter ceiling', -1, -0.9, 'lim_ceiling');
                const editedValue = Number(ceiling.getAttribute('aria-valuenow'));
                expectProofParameters({ ...parameters, lim_ceiling: editedValue });
                expect(captureUndoHistory().past).toHaveLength(baseline.past.length + 1);
                await act(() => undo());
                expectProofParameters(parameters);
                expect(captureUndoHistory().past).toEqual(baseline.past);
                expect(ceiling).toHaveAttribute('aria-valuenow', '-1');
                await act(() => redo());
                expectProofParameters({ ...parameters, lim_ceiling: editedValue });
                expect(ceiling).toHaveAttribute('aria-valuenow', String(editedValue));
            } finally {
                held.resolve();
                await barrier;
            }
        }
    );

    it('refuses the held release and its waiting bypass when the owner freezes during admission', async () => {
        render(<ProofPanel deviceId="a" />);
        selectSection('Macros');
        const entered = Promise.withResolvers<void>();
        const held = Promise.withResolvers<void>();
        const barrier = transactSnapshot(async (snapshotTransaction) => {
            entered.resolve();
            await held.promise;
            mutateCrdtDoc<{ tracks: TrackStoreState }>({
                id: 'root',
                snapshotTransaction,
                changeFn: (doc) => {
                    const track = doc.tracks.tracks[0];
                    if (!track) {
                        throw new Error('Missing the Proof owner');
                    }
                    track.frozen = true;
                },
            });
            trackStore.hydrate();
        });
        await entered.promise;
        try {
            const ceiling = beginMasterCeilingPreview();
            fireEvent.click(screen.getByRole('button', { name: 'EQ module' }));
            const settlement = proofLimiterCeiling.settlement('a');
            if (!settlement) {
                throw new Error('Expected the limiter action to wait on the open snapshot');
            }
            await act(async () => {
                held.resolve();
                await barrier;
                await settlement.done;
            });
            fireEvent.pointerUp(ceiling, { pointerId: 1 });
            expect(trackStore.value?.tracks[0]?.frozen).toBe(true);
            expect(projectParameter('a', 'lim_ceiling')).toBeUndefined();
            expect(documentParameter('a', 'eq_bypass')).toBeUndefined();
            expect(captureUndoHistory().past).toEqual([]);
            expect(ceiling).toHaveAttribute('aria-valuenow', '-1');
        } finally {
            held.resolve();
            await barrier;
        }
    });

    it('restores just the held preview when the mounted panel switches devices', () => {
        const panel = render(<ProofPanel deviceId="a" />);
        const ceiling = beginMasterCeilingPreview();
        panel.rerender(<ProofPanel deviceId="b" />);
        fireEvent.pointerUp(ceiling, { pointerId: 1 });
        expect(getProofState('a').patch.limCeiling).toBe(-1);
        expect(getProofState('b').patch.limCeiling).toBe(-1);
        expect(captureUndoHistory().past).toEqual([]);
        expect(documentParameter('a', 'lim_ceiling')).toBeUndefined();
        expect(documentParameter('b', 'lim_ceiling')).toBeUndefined();
    });

    it('settles a held ceiling once when its panel closes', async () => {
        const panel = render(<ProofPanel deviceId="a" />);
        beginMasterCeilingPreview();
        const preview = getProofState('a').patch.limCeiling;
        panel.unmount();
        await waitFor(() => expect(captureUndoHistory().past).toHaveLength(1));
        expect(documentParameter('a', 'lim_ceiling')).toBe(preview);
    });

    it('writes the Check, Mission, and Build limiter ceiling surfaces through their rendered controls', async () => {
        // Covers the Check and Build limiter-ceiling widget surfaces. Keep the
        // Mission E2E as the application-level browser keyboard witness.
        render(<ProofPanel deviceId="a" />);

        await pressProofSlider('Master limiter ceiling', -1, -0.9, 'lim_ceiling');
        expect(getProofState('a').patch.limCeiling).toBeCloseTo(-0.9, 12);
        expect(projectParameter('b', 'lim_ceiling')).toBeUndefined();

        selectSection('Macros');
        await pressProofSlider('Master limiter ceiling', -0.9, -0.8, 'lim_ceiling');
        expect(getProofState('a').patch.limCeiling).toBeCloseTo(-0.8, 12);

        selectSection('Limiter');
        await pressProofSlider('Limiter ceiling', -0.8, -0.7, 'lim_ceiling');
        expect(getProofState('a').patch.limCeiling).toBeCloseTo(-0.7, 12);
        expect(documentParameter('b', 'lim_ceiling')).toBeUndefined();
    });
});
