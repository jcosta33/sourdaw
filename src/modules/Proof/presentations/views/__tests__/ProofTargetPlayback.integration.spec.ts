import { createElement } from 'react';

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerLiveMidiInputPorts } from '#/app/registerLiveMidiInputPorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore, type TrackStoreState } from '#/modules/Arrangement/stores';
import { createTrack, projectTrackToLiveStrip, runtimeGraphTopology } from '#/modules/Arrangement/useCases';
import {
    configureAudioDeviceRuntimeSink,
    configureRuntimeGraphProjectRevisionValidator,
    configureRuntimeGraphTopologyValidator,
    initEngineDeviceCollaborators,
    readAudioEngine,
} from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    reconcileSessionUndoForProject,
    registerProductionCommandHandlers,
} from '#/modules/Command/useCases';
import {
    captureDurableDocumentWitness,
    captureProjectRevision,
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { setWebMidiRuntimeEventBus } from '#/modules/MIDI/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import { defaultTransportState, playheadClockRef, transportStore } from '#/modules/Transport/stores';
import { setPlayback, stopPlayback } from '#/modules/Transport/useCases';

import { createMockAudioContext } from '../../../../../helpers/__tests__/audioContext.mock';
import { resetProofForProject } from '../../../useCases/resetProofForProject';
import { ProofPanel } from '../ProofPanel';

vi.mock('#/infra/audioWorklet/workletInitShared', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/infra/audioWorklet/workletInitShared')>();
    return {
        ...actual,
        ensureWorkletRegistered: vi.fn().mockResolvedValue(undefined),
        fetchWasmModule: vi.fn().mockResolvedValue({
            module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
            commit: vi.fn(),
            release: vi.fn(),
        }),
    };
});

fillAudioEngineToken();

describe('master Proof target playback', () => {
    let restoreAudioPlatform: () => void;

    function installAudioPlatform(): void {
        const context = readAudioEngine().context;
        const originalProperties = Object.getOwnPropertyDescriptors(context);
        restoreAudioPlatform = () => {
            for (const key of Object.keys(Object.getOwnPropertyDescriptors(context))) {
                const original = originalProperties[key];
                if (original) {
                    Object.defineProperty(context, key, original);
                } else {
                    Reflect.deleteProperty(context, key);
                }
            }
        };
        const platform = createMockAudioContext();
        const factories = [
            'createGain',
            'createStereoPanner',
            'createAnalyser',
            'createBiquadFilter',
            'createDelay',
        ] as const;
        for (const name of factories) {
            const factory = platform[name].getMockImplementation();
            if (!factory) {
                throw new Error(`Missing platform primitive ${name}`);
            }
            Object.defineProperty(context, name, { configurable: true, value: factory });
        }
        const WorkletNode = globalThis.AudioWorkletNode;
        vi.stubGlobal(
            'AudioWorkletNode',
            class extends WorkletNode {
                constructor(...args: ConstructorParameters<typeof WorkletNode>) {
                    super(...args);
                    this.port.close = vi.fn();
                    queueMicrotask(() => {
                        this.port.onmessage?.(new MessageEvent('message', { data: { type: 'ready' } }));
                    });
                }
            }
        );
    }

    beforeEach(async () => {
        fillAudioEngineToken();
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        registerDeviceEnginePorts();
        registerLiveMidiInputPorts();
        setWebMidiRuntimeEventBus({ eventBus: { emit: () => Promise.resolve(), on: () => () => {} } });
        vi.stubGlobal(
            'Worker',
            class {
                onmessage: ((event: MessageEvent) => void) | null = null;
                postMessage = vi.fn();
                terminate = vi.fn();
                addEventListener = vi.fn();
                removeEventListener = vi.fn();
            }
        );
        installAudioPlatform();
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        configureAutomergeStoragePort(null);
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => {} });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        resetCrdtProjectAuthority('master-proof-playback');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearUndoHistory();
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        reconcileSessionUndoForProject({
            projectId: 'master-proof-playback',
            captureWitness: captureDurableDocumentWitness,
        });
        transportStore.set(defaultTransportState);
        const master = createTrack({
            id: 'master-track',
            name: 'Master',
            kind: 'master',
            withoutDefaultDevice: true,
        });
        master.devices = [
            { id: 'a', name: 'Proof', type: 'proof', bypassed: false, parameterValues: {} },
            { id: 'c', name: 'Crust', type: 'crust', bypassed: false, parameterValues: {} },
        ];
        trackStore.set({ ...defaultTrackState, tracks: [master] });
        flushAutomergeStorageWrites();
    });

    afterEach(async () => {
        await releaseMasterPlayback();
        cleanup();
        resetProofForProject();
        clearHandlerRegistry();
        clearUndoHistory();
        trackStore.set({ ...defaultTrackState, tracks: [] });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        vi.unstubAllGlobals();
        restoreAudioPlatform();
    });

    async function initializeMasterPlayback() {
        configureRuntimeGraphProjectRevisionValidator((revision) => revision === captureProjectRevision());
        configureRuntimeGraphTopologyValidator(runtimeGraphTopology.matchesCurrentProject);
        initEngineDeviceCollaborators();
        const initialization = projectTrackToLiveStrip({ trackId: 'master-track' });
        expect(initialization, JSON.stringify(initialization)).toMatchObject({
            acceptance: 'accepted',
            application: 'applied',
        });
        await vi.waitFor(() => {
            const diagnostics = readAudioEngine().getDeviceReadinessDiagnostics();
            for (const deviceId of ['a', 'c']) {
                expect(diagnostics.devices.find((device) => device.deviceId === deviceId)?.status).toBe('ready');
            }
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

    async function expectMasterPlayback(fixture: Awaited<ReturnType<typeof initializeMasterPlayback>>): Promise<void> {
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
        await vi.waitFor(() => {
            expect(transportStore.value?.isPlaying).toBe(true);
            expect(playheadClockRef.generation).toBeGreaterThan(generation);
            expect(playheadClockRef.hold).toBeNull();
        });
        expect(engine.getTrackStrip('master-track')).toBe(strip);
        expect(strip.deviceNodes).toHaveLength(nodes.length);
        for (const [index, node] of nodes.entries()) {
            expect(strip.deviceNodes[index]).toBe(node);
        }
        expect(strip.deviceNodes.map((node) => node.parameterIds)).toEqual(compiledIds);
    }

    async function releaseMasterPlayback(): Promise<void> {
        try {
            await stopPlayback();
        } finally {
            configureRuntimeGraphProjectRevisionValidator(null);
            configureRuntimeGraphTopologyValidator(null);
            readAudioEngine().resetGraph();
            readAudioEngine().setUseCaseDeviceCollaborators(null);
            transportStore.set(defaultTransportState);
        }
    }

    it('admits playback after selecting the master Proof target alongside Crust', async () => {
        const fixture = await initializeMasterPlayback();
        render(createElement(ProofPanel, { deviceId: 'a' }));
        const targets = within(screen.getByRole('radiogroup', { name: 'Target' }));
        fireEvent.click(targets.getByRole('radio', { name: /^Broadcast/ }));
        await vi.waitFor(() => {
            const device = trackStore.value?.tracks.find((track) => track.id === 'master-track')?.devices[0];
            expect(device?.parameterValues).toMatchObject({ target_mode: 3, target_lufs: -23 });
        });
        flushAutomergeStorageWrites();
        const projected = trackStore.value?.tracks.find((track) => track.id === 'master-track')?.devices[0];
        const persisted = getCrdtDoc<{ tracks: Pick<TrackStoreState, 'tracks'> }>('root')?.tracks.tracks.find(
            (track) => track.id === 'master-track'
        )?.devices[0];
        expect(projected?.parameterValues).toMatchObject({ target_mode: 3, target_lufs: -23 });
        expect(persisted?.parameterValues).toMatchObject({ target_mode: 3, target_lufs: -23 });
        await expectMasterPlayback(fixture);
    });

    it('admits playback with an untouched master Proof and Crust', async () => {
        const fixture = await initializeMasterPlayback();
        expect(fixture.nodes.map((node) => node.deviceId)).toEqual(['a', 'c']);
        await expectMasterPlayback(fixture);
    });
});
