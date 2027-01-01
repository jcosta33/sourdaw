import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { configureAudioEngineRuntime } from '#/app/configureAudioEngineRuntime';
import { configureDeviceRuntimeSink } from '#/app/configureDeviceRuntimeSink';
import { configureOfflineRenderProjections } from '#/app/configureOfflineRenderProjections';
import { registerCommandPorts } from '#/app/registerCommandPorts';
import { eventBus } from '#/app/registerDependencies';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerKernelPorts } from '#/app/registerKernelPorts';
import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { createMockAudioContext, MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';
import { createOfflineWorkletRenderHarness } from '#/helpers/__tests__/offlineWorkletRenderHarness';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import {
    getAddedDeviceParameterValues,
    normalizeTrack,
    setArrangementEventBus,
    setTrackStoreState,
} from '#/modules/Arrangement/useCases';
import { registerCrdtStorageRuntime } from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import {
    applyImportedProjectData,
    buildProjectData,
    setProjectIdentityTransitionDependencies,
} from '#/modules/Project/useCases';

import { audioBufferCache } from '../../stores/audioBufferCache';
import { clearRuntimeCachedAudioBuffers } from '../../useCases/clearRuntimeCachedAudioBuffers';
import { readAudioEngine } from '../../useCases/engineAccess/readAudioEngine';
import { getCachedAudioBuffer } from '../../useCases/getCachedAudioBuffer';
import { prepareCachedAudioBuffersFromIdb } from '../../useCases/prepareCachedAudioBuffersFromIdb';
import { renderOffline } from '../../useCases/renderOffline';

const RATE = 48_000;
const FRAMES = 24_000;
const BUFFER_ID = 'bacteria-synthetic-tone';

const workletGlobals = ['currentFrame', 'sampleRate'] as const;
let originalDescriptors: Array<PropertyDescriptor | undefined>;

beforeEach(() => {
    originalDescriptors = workletGlobals.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
});

afterEach(() => {
    vi.unstubAllGlobals();
    for (const [index, key] of workletGlobals.entries()) {
        const descriptor = originalDescriptors[index];
        if (descriptor) {
            Object.defineProperty(globalThis, key, descriptor);
        } else {
            Reflect.deleteProperty(globalThis, key);
        }
    }
});

function makeTone(): AudioBuffer {
    const buffer = createMockAudioContext().createBuffer(2, FRAMES, RATE);
    for (let frame = 0; frame < FRAMES; frame++) {
        const tone = Math.sin((2 * Math.PI * 100 * frame) / RATE);
        buffer.getChannelData(0)[frame] = 0.3 * tone;
        buffer.getChannelData(1)[frame] = -0.17 * tone;
    }
    return buffer;
}

function savedTracks() {
    const defaults = getAddedDeviceParameterValues('bacteria');
    if (!defaults) {
        throw new Error('Bacteria must be available');
    }
    return [0, 1].flatMap((mode) =>
        [false, true].map((corrected) => {
            const id = `bacteria-${mode}-${corrected}`;
            const values: Record<string, number> = {
                ...defaults,
                mix: 1,
                bandCount: 2,
                globalRouting: 1,
                crossoverMode: mode,
                crossoverFreq1: 200,
                band0_gain: -24,
                band1_gain: 0,
            };
            if (!corrected) {
                delete values.linearCrossoverRevision;
            }
            return normalizeTrack({
                id,
                name: id,
                kind: 'audio',
                gain: 1,
                clips: [
                    {
                        id: `${id}-clip`,
                        trackId: id,
                        name: 'Synthetic tone',
                        startBeat: 0,
                        endBeat: 1,
                        type: 'audio',
                        audioBufferId: BUFFER_ID,
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                        gain: 1,
                        color: '#fff',
                        locked: false,
                        muted: false,
                    },
                ],
                devices: [
                    {
                        id: `${id}-device`,
                        name: 'Bacteria',
                        type: 'bacteria',
                        bypassed: false,
                        parameterValues: values,
                    },
                ],
            });
        })
    );
}

function energy(samples: Float32Array): number {
    return samples.slice(2048, 8192).reduce((sum, sample) => sum + sample * sample, 0);
}

function difference(left: Float32Array, right: Float32Array): number {
    let sum = 0;
    for (let frame = 2048; frame < 8192; frame++) {
        sum += ((left[frame] ?? 0) - (right[frame] ?? 0)) ** 2;
    }
    return sum;
}

describe('Bacteria saved crossover audio', () => {
    it('renders the saved linear revision through the offline device graph and preserves LR4', async () => {
        const harness = createOfflineWorkletRenderHarness();
        harness.installWorkletGlobals({ sampleRate: RATE });
        await import('../bacteriaProcessor');
        const wasmPath = resolve(process.cwd(), 'public/wasm/daw-dsp/daw_dsp_bg.wasm');
        const bytes = new Uint8Array(readFileSync(wasmPath));
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(bytes))
        );
        vi.stubGlobal('AudioContext', createMockAudioContext);
        vi.stubGlobal('AudioBuffer', MockAudioBuffer);
        vi.stubGlobal('OfflineAudioContext', harness.OfflineAudioContext);
        vi.stubGlobal('indexedDB', new IDBFactory());
        vi.stubGlobal('IDBKeyRange', IDBKeyRange);
        class LiveWorkletNode {
            port = {
                postMessage: vi.fn(),
                onmessage: null as ((event: MessageEvent) => void) | null,
                close: vi.fn(),
            };
            connect = vi.fn();
            disconnect = vi.fn();

            constructor() {
                queueMicrotask(() => this.port.onmessage?.(new MessageEvent('message', { data: { type: 'ready' } })));
            }
        }
        vi.stubGlobal('AudioWorkletNode', LiveWorkletNode);
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        registerCrdtStorageRuntime();
        setArrangementEventBus(eventBus);
        registerProjectSlotProjections();
        registerKernelPorts();
        registerDeviceEnginePorts();
        registerProjectLifecycle();
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        registerSupportingServicePorts();
        configureOfflineRenderProjections();
        registerCommandPorts();
        configureDeviceRuntimeSink();
        fillAudioEngineToken();
        configureAudioEngineRuntime();
        projectStore.set({ ...defaultProjectStoreState, loading: false, initialized: true });
        setTrackStoreState({ ...defaultTrackState, tracks: savedTracks() });
        const built = await buildProjectData();
        if (!built) {
            throw new Error('Project save failed');
        }
        const projectBytes = new TextEncoder().encode(JSON.stringify(built.data));
        const disk: unknown = JSON.parse(new TextDecoder().decode(projectBytes));
        const originalTone = makeTone();
        expect(
            await applyImportedProjectData({
                data: disk,
                decodedAudioBuffers: { [BUFFER_ID]: originalTone },
                outgoingProject: 'discard',
            })
        ).toBe(true);
        expect(projectStore.value?.projectId).toBe(built.data.meta.projectId);
        expect(projectStore.value?.identityPersistencePending).not.toBe(true);
        await clearRuntimeCachedAudioBuffers();
        expect(getCachedAudioBuffer({ bufferId: BUFFER_ID })).toBeNull();
        const prepared = await prepareCachedAudioBuffersFromIdb({
            audioContext: createMockAudioContext(),
            bufferIds: [BUFFER_ID],
        });
        expect(prepared?.publish()).toBe(1);
        const restoredTone = getCachedAudioBuffer({ bufferId: BUFFER_ID });
        if (!restoredTone) {
            throw new Error('Stored synthetic audio did not reopen');
        }
        expect(restoredTone.numberOfChannels).toBe(originalTone.numberOfChannels);
        expect(restoredTone.length).toBe(originalTone.length);
        expect(restoredTone.sampleRate).toBe(originalTone.sampleRate);
        for (let channel = 0; channel < originalTone.numberOfChannels; channel++) {
            const expected = originalTone.getChannelData(channel);
            expect(restoredTone.getChannelData(channel).every((sample, frame) => sample === expected[frame])).toBe(
                true
            );
        }
        const tracks = trackStore.value?.tracks;
        if (!tracks) {
            throw new Error('Project did not reopen');
        }
        const revisions = tracks.map((track) => track.devices[0]?.parameterValues.linearCrossoverRevision);
        expect(revisions).toEqual([undefined, 2, undefined, 2]);
        expect(tracks.map((track) => track.devices[0]?.parameterValues.crossoverMode)).toEqual([0, 0, 1, 1]);
        for (const track of tracks) {
            expect(track.devices[0]?.parameterValues).toMatchObject({
                crossoverFreq1: 200,
                globalRouting: 1,
                band0_gain: -24,
                band1_gain: 0,
            });
        }

        const engine = readAudioEngine();
        try {
            await engine.initialize();
            const constructionChoices: unknown[] = [];
            const ObservedWorkletNode = new Proxy(harness.AudioWorkletNode, {
                construct(target, args, newTarget) {
                    if (args[1] === 'bacteria-processor') {
                        const options: AudioWorkletNodeOptions | undefined = args[2];
                        constructionChoices.push(options?.processorOptions?.correctedLinearCrossover);
                    }
                    return Reflect.construct(target, args, newTarget);
                },
            });
            vi.stubGlobal('AudioWorkletNode', ObservedWorkletNode);
            const rendered: Float32Array[] = [];
            for (const track of tracks) {
                const warnings: string[] = [];
                setTrackStoreState({ ...defaultTrackState, tracks: [track] });
                const buffer = await renderOffline({
                    durationBeats: 1,
                    sampleRate: RATE,
                    onWarning: (warning) => warnings.push(warning),
                });
                expect(warnings).toEqual([]);
                const channel = buffer.getChannelData(0);
                expect(channel.every(Number.isFinite)).toBe(true);
                rendered.push(channel);
            }
            expect(constructionChoices).toEqual([false, true, false, true]);
            const [lr4Legacy, lr4Corrected, linearLegacy, linearCorrected] = rendered;
            if (!lr4Legacy || !lr4Corrected || !linearLegacy || !linearCorrected) {
                throw new Error('Missing rendered crossover');
            }
            expect(energy(lr4Legacy)).toBeGreaterThan(0.01);
            expect(energy(linearLegacy)).toBeGreaterThan(0.01);
            expect(energy(linearCorrected)).toBeGreaterThan(0.01);
            expect(difference(lr4Legacy, lr4Corrected)).toBeLessThan(1e-8);
            const firstTrack = tracks[0];
            if (!firstTrack) {
                throw new Error('Missing bypass control track');
            }
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [
                    { ...firstTrack, devices: firstTrack.devices.map((device) => ({ ...device, bypassed: true })) },
                ],
            });
            const dry = await renderOffline({ durationBeats: 1, sampleRate: RATE });
            expect(energy(dry.getChannelData(0))).toBeGreaterThan(0.01);
            expect(difference(lr4Legacy, dry.getChannelData(0))).toBeGreaterThan(0.01);
            expect(difference(linearLegacy, linearCorrected)).toBeGreaterThan(0.01);
        } finally {
            setTrackStoreState({ ...defaultTrackState, tracks });
            engine.resetGraph();
            audioBufferCache.clear();
        }
    });
});
