import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { isDeviceReleaseAdmitted } from '#/infra/release/deviceReleaseAdmission';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultSoloModeState, soloModeStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import {
    createTrack,
    getAddedDeviceParameterValues,
    persistDevicePatch,
    projectTrackToLiveStrip,
    restoreTrackSnapshot,
    runtimeGraphTopology,
} from '#/modules/Arrangement/useCases';
import {
    configureAudioDeviceRuntimeSink,
    configureRuntimeGraphProjectRevisionValidator,
    configureRuntimeGraphTopologyValidator,
    initEngineDeviceCollaborators,
    readAudioEngine,
} from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry } from '#/modules/Command/stores';
import { registerProductionCommandHandlers } from '#/modules/Command/useCases';
import {
    captureProjectRevision,
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    removeCrdtDoc,
} from '#/modules/CrdtDocument/useCases';
import { ProofPanel } from '#/modules/Proof/presentations/views';
import { sidechainStore } from '#/modules/Routing/stores';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { createMockAudioContext } from '../../../../helpers/__tests__/audioContext.mock';
import { ensureTrackStrips } from '../ensureTrackStrips';
import { startPlayback } from '../transportControls/startPlayback';
import { stopPlayback } from '../transportControls/stopPlayback';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

type EmitDeviceRemoved = Parameters<typeof configureAudioDeviceRuntimeSink>[0]['emitDeviceRemoved'];

fillAudioEngineToken();
const audioEngine = readAudioEngine();

// Real TrackNode, createTrackStrips, createRuntimeTrackStripInitialization,
// projectTrackToLiveStrip, and ensureTrackStrips execute without a TrackNode mock.
describe('lazy TrackNode hydration on snapshot initialization', () => {
    const originalContextProperties = Object.getOwnPropertyDescriptors(audioEngine.context);
    let edges: Map<object, Set<unknown>>;
    let platform: ReturnType<typeof createMockAudioContext>;
    let emitDeviceRemoved: ReturnType<typeof vi.fn<EmitDeviceRemoved>>;

    function installTracks(tracks: Track[]): void {
        restoreTrackSnapshot({ tracks, selectedTrackId: null });
        flushAutomergeStorageWrites();
    }

    function installWrappedAudioFactories(): void {
        for (const factoryName of [
            'createGain',
            'createStereoPanner',
            'createAnalyser',
            'createBiquadFilter',
            'createDelay',
        ] as const) {
            const factory = platform[factoryName].getMockImplementation();
            if (!factory) {
                throw new Error(`Missing platform primitive ${factoryName}`);
            }
            Object.defineProperty(audioEngine.context, factoryName, {
                configurable: true,
                value: () => {
                    const node = factory();
                    const destinations = new Set<unknown>();
                    edges.set(node, destinations);
                    Object.defineProperty(node, 'connect', {
                        value: (target: unknown) => {
                            destinations.add(target);
                            return target;
                        },
                    });
                    Object.defineProperty(node, 'disconnect', {
                        value: (target?: unknown) => {
                            if (target === undefined) {
                                destinations.clear();
                            } else {
                                destinations.delete(target);
                            }
                        },
                    });
                    const parameters: { value: number }[] = [];
                    if ('gain' in node) {
                        parameters.push(node.gain);
                    }
                    if ('pan' in node) {
                        parameters.push(node.pan);
                    }
                    for (const parameter of parameters) {
                        for (const method of ['setTargetAtTime', 'setValueAtTime', 'linearRampToValueAtTime']) {
                            Object.defineProperty(parameter, method, {
                                value: (value: number) => {
                                    parameter.value = value;
                                },
                            });
                        }
                    }
                    return node;
                },
            });
        }
    }

    beforeEach(() => {
        fillAudioEngineToken();
        emitDeviceRemoved = vi.fn<EmitDeviceRemoved>();
        configureAudioDeviceRuntimeSink({
            ...createNoopAudioDeviceRuntimeSink(),
            emitDeviceRemoved,
        });
        configureAutomergeStoragePort(null);
        audioEngine.resetGraph();
        const WorkletNode = globalThis.AudioWorkletNode;
        vi.stubGlobal(
            'AudioWorkletNode',
            class extends WorkletNode {
                constructor(...args: ConstructorParameters<typeof WorkletNode>) {
                    super(...args);
                    this.port.close = vi.fn();
                }
            }
        );
        platform = createMockAudioContext();
        edges = new Map();
        installWrappedAudioFactories();
        Object.defineProperty(audioEngine.context, 'currentTime', { configurable: true, value: 0 });
        sidechainStore.set({ routes: [] });
        createCrdtDoc('root');
        configureAutomergeStoragePort({
            getDoc: (id) => getCrdtDoc(id),
            getSemanticMessage: () => undefined,
            hasDoc: (id) => getCrdtDoc(id) !== undefined,
            mutateDoc: ({ docId, changeFn, message, snapshotTransaction, changedKeys }) =>
                mutateCrdtDoc({ id: docId, changeFn, message, snapshotTransaction, localSlots: changedKeys }),
        });
        configureRuntimeGraphProjectRevisionValidator((revision) => revision === captureProjectRevision());
        configureRuntimeGraphTopologyValidator(runtimeGraphTopology.matchesCurrentProject);
        initEngineDeviceCollaborators();
        soloModeStore.set({ ...defaultSoloModeState, soloMode: 'sip' });
        vi.mocked(notifyUser).mockClear();
    });

    afterEach(() => {
        audioEngine.resetGraph();
        sidechainStore.set({ routes: [] });
        configureRuntimeGraphProjectRevisionValidator(null);
        configureRuntimeGraphTopologyValidator(null);
        audioEngine.setUseCaseDeviceCollaborators(null);
        restoreTrackSnapshot({ tracks: [], selectedTrackId: null });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        for (const key of Object.keys(Object.getOwnPropertyDescriptors(audioEngine.context))) {
            const original = originalContextProperties[key];
            if (original) {
                Object.defineProperty(audioEngine.context, key, original);
            } else {
                Reflect.deleteProperty(audioEngine.context, key);
            }
        }
    });

    it('hydrates lazy strips created by setTrackMute and ensureTrackStrip for audio and builtin-synth MIDI tracks idempotently', () => {
        const audioTrack = createTrack({
            id: 'audio-lazy',
            name: 'Audio',
            kind: 'audio',
            withoutDefaultDevice: true,
        });
        audioTrack.gain = 0.65;
        audioTrack.muted = true;
        audioTrack.pan = -25;

        const midiTrack = createTrack({
            id: 'midi-lazy',
            name: 'MIDI',
            kind: 'midi',
        });
        midiTrack.gain = 0.55;
        midiTrack.pan = 35;

        installTracks([audioTrack, midiTrack]);

        // Mimic pre-playback UI/audition lazy strip creation before ensureTrackStrips().
        audioEngine.setTrackMute(audioTrack.id, true);
        audioEngine.ensureTrackStrip(midiTrack.id);
        expect(audioEngine.getTrackStrip(audioTrack.id)?.outputId).toBeUndefined();
        expect(audioEngine.getTrackStrip(midiTrack.id)?.outputId).toBeUndefined();

        expect(ensureTrackStrips().status).toBe('ready');

        const audioStrip = audioEngine.getTrackStrip(audioTrack.id);
        const midiStrip = audioEngine.getTrackStrip(midiTrack.id);
        expect(audioStrip?.outputId).toBe('master');
        expect(audioStrip?.muted).toBe(true);
        expect(audioStrip?.postFaderGain.gain.value).toBe(0);
        expect(audioStrip?.faderNode.gain.value).toBe(0.65);
        expect(audioStrip?.panNode.pan.value).toBe(-0.5);

        expect(midiStrip?.outputId).toBe('master');
        expect(midiStrip?.deviceNodes).toEqual([]);
        expect(midiStrip?.faderNode.gain.value).toBe(0.55);
        expect(midiStrip?.panNode.pan.value).toBe(0.7);

        const revisionAfterFirstRun = audioEngine.getRuntimeGraphRevision();
        expect(ensureTrackStrips().status).toBe('ready');
        expect(audioEngine.getRuntimeGraphRevision()).toBe(revisionAfterFirstRun);
    });

    it('hydrates builtin-eq and binds bus output routing on a pre-existing lazy strip without duplicating devices', () => {
        const bus = createTrack({ id: 'bus-1', name: 'Bus', kind: 'bus', withoutDefaultDevice: true });
        const source = createTrack({
            id: 'source-lazy',
            name: 'Source',
            kind: 'audio',
            withoutDefaultDevice: true,
        });
        source.outputId = bus.id;
        source.devices = [
            {
                id: 'source-eq',
                type: 'builtin-eq',
                name: 'EQ',
                bypassed: false,
                parameterValues: { 'eq-low-gain': 3 },
            },
        ];

        installTracks([source, bus]);

        const lazyStrip = audioEngine.ensureTrackStrip(source.id);
        expect(lazyStrip.outputId).toBeUndefined();
        expect(lazyStrip.deviceNodes).toEqual([]);

        expect(ensureTrackStrips().status).toBe('ready');

        const hydratedSource = audioEngine.getTrackStrip(source.id);
        const busStrip = audioEngine.getTrackStrip(bus.id);
        expect(hydratedSource).toBe(lazyStrip);
        expect(hydratedSource?.outputId).toBe(bus.id);
        expect(hydratedSource?.deviceNodes.map((device) => device.deviceId)).toEqual(['source-eq']);
        expect(edges.get(hydratedSource!.carrierGate)?.has(busStrip!.gainNode)).toBe(true);
        expect(edges.get(hydratedSource!.carrierGate)?.has(audioEngine.masterGainNode)).toBe(false);
    });

    it('hydrates a lazy strip for a Toaster pad child track and binds its pad route', () => {
        const toasterParent = createTrack({
            id: 'toaster-parent',
            name: 'Toaster',
            kind: 'folder',
            withoutDefaultDevice: true,
        });
        toasterParent.devices = [
            {
                id: 'toaster-1',
                type: 'toaster',
                name: 'Toaster',
                bypassed: false,
                parameterValues: {},
            },
        ];
        const padChild = createTrack({
            id: 'toaster-pad-0',
            name: 'Pad 1',
            kind: 'audio',
            parentId: toasterParent.id,
            withoutDefaultDevice: true,
        });
        padChild.outputId = toasterParent.id;
        const secondPadChild = createTrack({
            id: 'toaster-pad-1',
            name: 'Pad 2',
            kind: 'audio',
            parentId: toasterParent.id,
            withoutDefaultDevice: true,
        });
        secondPadChild.outputId = toasterParent.id;

        installTracks([toasterParent, padChild, secondPadChild]);

        const lazyPadStrip = audioEngine.ensureTrackStrip(padChild.id);
        expect(lazyPadStrip.outputId).toBeUndefined();

        expect(ensureTrackStrips().status).toBe('ready');

        const hydratedPad = audioEngine.getTrackStrip(padChild.id);
        const parentStrip = audioEngine.getTrackStrip(toasterParent.id);
        expect(hydratedPad?.outputId).toBe(toasterParent.id);
        expect(edges.get(hydratedPad!.carrierGate)?.has(parentStrip!.gainNode)).toBe(true);

        // Replaying with the same binding stays accepted; reordering children so padIndex shifts
        // proves the pad route was bound to padIndex 0 during hydration.
        expect(projectTrackToLiveStrip({ trackId: padChild.id })).toMatchObject({
            acceptance: 'accepted',
            application: 'applied',
        });

        installTracks([toasterParent, secondPadChild, padChild]);
        expect(projectTrackToLiveStrip({ trackId: padChild.id })).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'Live source strip does not match the compiled initialization snapshot',
        });
    });

    it('does not emit audioDevice.removed when hydrating an unrouted lazy strip rolls back a newly added device on failure', () => {
        const track = createTrack({
            id: 'rollback-lazy',
            name: 'Rollback',
            kind: 'audio',
            withoutDefaultDevice: true,
        });
        track.devices = [
            {
                id: 'gain-1',
                type: 'builtin-gain',
                name: 'Gain',
                bypassed: false,
                parameterValues: {},
            },
            {
                id: 'eq-2',
                type: 'builtin-eq',
                name: 'EQ',
                bypassed: false,
                parameterValues: {},
            },
        ];

        installTracks([track]);

        const lazyStrip = audioEngine.ensureTrackStrip(track.id);
        expect(lazyStrip.outputId).toBeUndefined();

        let deviceIdsObservedBeforeFailure: string[] = [];
        Object.defineProperty(audioEngine.context, 'createBiquadFilter', {
            value: () => {
                deviceIdsObservedBeforeFailure = lazyStrip.deviceNodes.map((device) => device.deviceId);
                throw new Error('physical biquad construction failed');
            },
            configurable: true,
        });

        expect(ensureTrackStrips()).toMatchObject({
            status: 'failed',
            reason: expect.stringContaining('physical biquad construction failed'),
        });
        expect(deviceIdsObservedBeforeFailure).toEqual(['gain-1']);
        expect(emitDeviceRemoved).not.toHaveBeenCalled();
        expect(audioEngine.getTrackStrip(track.id)).toBe(lazyStrip);
        expect(lazyStrip.deviceNodes).toEqual([]);
        expect(lazyStrip.outputId).toBeUndefined();

        // Restoring the platform factory lets the preserved lazy strip hydrate cleanly.
        installWrappedAudioFactories();
        expect(ensureTrackStrips().status).toBe('ready');
        expect(lazyStrip.deviceNodes.map((device) => device.deviceId)).toEqual(['gain-1', 'eq-2']);
        expect(lazyStrip.outputId).toBe('master');
    });

    it.each([
        ['proof', 'eq_bypass', 1, 'output_gain', -6],
        ['crust', 'satAlgorithm', 1, 'satDrive', 6],
        ['grinder', 'gateEnabled', 1, 'gain', 4],
    ])(
        'keeps an initialized %s strip ready after a sparse persisted control write',
        (type, key, value, neighbor, neighborValue) => {
            const track = createTrack({ id: 'source', name: 'Source', kind: 'audio', withoutDefaultDevice: true });
            const defaults = getAddedDeviceParameterValues(type);
            if (!defaults) {
                throw new Error(`No defaults for ${type}`);
            }
            expect(defaults).not.toHaveProperty(key);
            const initialValues = { ...defaults, [neighbor]: neighborValue };
            const expectedValues = { ...initialValues, [key]: value };
            track.devices = [{ id: 'device-1', type, name: type, bypassed: false, parameterValues: initialValues }];
            installTracks([track]);

            expect(ensureTrackStrips().status).toBe('ready');
            const strip = audioEngine.getTrackStrip(track.id);
            expect(strip?.outputId).toBe('master');
            expect(strip?.deviceNodes.map((node) => node.deviceId)).toEqual(['device-1']);
            const liveNode = strip?.deviceNodes[0];
            const originalDevice = runtimeGraphTopology.createWebAudioNode(track).devices[0];
            if (!strip || !liveNode || !originalDevice) {
                throw new Error('Expected an initialized strip and device');
            }
            const liveIds = liveNode.parameterIds;
            expect(originalDevice.parameterIds).toEqual(liveIds);
            expect(ensureTrackStrips().status).toBe('ready');

            persistDevicePatch('device-1', { [key]: value });
            flushAutomergeStorageWrites();
            const updated = trackStore.value?.tracks.find((candidate) => candidate.id === track.id);
            const updatedDevice = updated?.devices[0];
            if (!updated || !updatedDevice) {
                throw new Error('Expected the persisted track and device');
            }
            expect(updatedDevice.parameterValues).toEqual(expectedValues);
            const compiledDevice = runtimeGraphTopology.createWebAudioNode(updated).devices[0];
            if (!compiledDevice) {
                throw new Error('Expected the compiled device');
            }
            const compiledIds = compiledDevice.parameterIds;
            const result = ensureTrackStrips();
            expect({ result, compiledIds, liveIds }).toEqual({
                result: { status: 'ready', externalPluginActivations: [] },
                compiledIds: liveIds,
                liveIds,
            });
            expect(audioEngine.getTrackStrip(track.id)).toBe(strip);
            expect(strip.outputId).toBe('master');
            expect(strip.deviceNodes.map((node) => node.deviceId)).toEqual(['device-1']);
            expect(strip.deviceNodes[0]).toBe(liveNode);
            expect(ensureTrackStrips().status).toBe('ready');
        }
    );

    it.each([false, true])(
        'starts playback with an initialized master Proof and Crust strip after target selection (edited=%s)',
        async (edited) => {
            fillCommandRegisteredPorts();
            fillCrdtDocumentRegisteredPorts();
            clearHandlerRegistry();
            registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));

            const master = createTrack({ id: 'master-track', name: 'Master', kind: 'master' });
            master.devices = [
                { id: 'master-proof', type: 'proof', name: 'Proof', bypassed: false, parameterValues: {} },
                { id: 'master-crust', type: 'crust', name: 'Crust', bypassed: false, parameterValues: {} },
            ];
            installTracks([master]);

            try {
                expect(ensureTrackStrips().status).toBe('ready');
                const strip = audioEngine.getTrackStrip(master.id);
                const nodes = strip?.deviceNodes.slice();
                if (!strip || !nodes) {
                    throw new Error('Expected the initialized master strip');
                }
                expect(nodes.map((node) => node.deviceId)).toEqual(['master-proof', 'master-crust']);
                const liveIds = nodes.map((node) => node.parameterIds);

                if (edited) {
                    render(createElement(ProofPanel, { deviceId: 'master-proof' }));
                    fireEvent.change(screen.getByRole('combobox', { name: 'Target' }), {
                        target: { value: 'broadcast' },
                    });
                    await waitFor(() => {
                        expect(trackStore.value?.tracks.find((track) => track.id === master.id)?.devices[0]?.parameterValues)
                            .toMatchObject({ target_mode: 3, target_lufs: -23 });
                    });
                    flushAutomergeStorageWrites();
                    const updated = trackStore.value?.tracks.find((track) => track.id === master.id);
                    const raw = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root');
                    const persisted = raw?.tracks.tracks.find((track) => track.id === master.id);
                    for (const track of [updated, persisted]) {
                        expect(track?.devices.find((device) => device.id === 'master-proof')?.parameterValues)
                            .toMatchObject({ target_mode: 3, target_lufs: -23 });
                    }
                }

                const updated = trackStore.value?.tracks.find((track) => track.id === master.id);
                if (!updated) {
                    throw new Error('Expected the master track');
                }
                const compiledIds = runtimeGraphTopology.createWebAudioNode(updated).devices.map((node) => node.parameterIds);
                expect(compiledIds).toEqual(liveIds);

                await startPlayback();
                expect(transportStore.value?.isPlaying).toBe(true);
                expect(audioEngine.getTrackStrip(master.id)).toBe(strip);
                expect(strip.deviceNodes).toEqual(nodes);
                expect(strip.deviceNodes.map((node) => node.parameterIds)).toEqual(compiledIds);
            } finally {
                cleanup();
                await stopPlayback();
                transportStore.set(defaultTransportState);
                clearHandlerRegistry();
            }
        }
    );

    it('still rejects an already-initialized empty strip whose store track later gains builtin-eq', () => {
        const track = createTrack({
            id: 'routed-empty',
            name: 'Routed Empty',
            kind: 'audio',
            withoutDefaultDevice: true,
        });
        installTracks([track]);

        expect(projectTrackToLiveStrip({ trackId: track.id })).toMatchObject({
            acceptance: 'accepted',
            application: 'applied',
        });
        const before = audioEngine.getTrackStrip(track.id);
        expect(before?.outputId).toBe('master');

        installTracks([
            {
                ...track,
                devices: [
                    {
                        id: 'late-eq',
                        type: 'builtin-eq',
                        name: 'EQ',
                        bypassed: false,
                        parameterValues: {},
                    },
                ],
            },
        ]);

        expect(ensureTrackStrips()).toMatchObject({
            status: 'failed',
            reason: expect.stringContaining('Live source strip does not match'),
        });
        expect(audioEngine.getTrackStrip(track.id)).toBe(before);
        expect(before?.deviceNodes).toEqual([]);
    });

    it('rejects fresh strip initialization when an admitted device constructs no node, then succeeds when replaced', () => {
        const gainDevice = {
            id: 'gain-1',
            type: 'builtin-gain',
            name: 'Gain',
            bypassed: false,
            parameterValues: {},
        };
        const unbuiltDevice = {
            id: 'missing-2',
            type: 'unbuilt-admitted-device',
            name: 'Unbuilt',
            bypassed: false,
            parameterValues: {},
        };
        const eqDevice = {
            id: 'eq-2',
            type: 'builtin-eq',
            name: 'EQ',
            bypassed: false,
            parameterValues: {},
        };
        const track = createTrack({
            id: 'fresh-admitted-null',
            name: 'Fresh Admitted Null',
            kind: 'audio',
            withoutDefaultDevice: true,
        });
        track.devices = [gainDevice, unbuiltDevice];
        installTracks([track]);

        expect(isDeviceReleaseAdmitted('unbuilt-admitted-device')).toBe(true);

        const expectedReason = `Track ${track.id} could not construct admitted device missing-2 (unbuilt-admitted-device)`;
        expect(projectTrackToLiveStrip({ trackId: track.id })).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: expectedReason,
        });
        expect(audioEngine.getTrackStrip(track.id)).toBeUndefined();
        expect(ensureTrackStrips()).toMatchObject({
            status: 'failed',
            reason: expect.stringContaining(expectedReason),
        });
        expect(audioEngine.getTrackStrip(track.id)).toBeUndefined();
        expect(notifyUser).not.toHaveBeenCalled();

        installTracks([{ ...track, devices: [gainDevice, eqDevice] }]);
        expect(ensureTrackStrips().status).toBe('ready');
        const hydrated = audioEngine.getTrackStrip(track.id);
        expect(hydrated?.deviceNodes.map((device) => device.deviceId)).toEqual(['gain-1', 'eq-2']);
        expect(hydrated?.outputId).toBe('master');
    });

    it('rolls back an unrouted lazy strip and rejects when an admitted device constructs no node, then succeeds when replaced', () => {
        const gainDevice = {
            id: 'gain-1',
            type: 'builtin-gain',
            name: 'Gain',
            bypassed: false,
            parameterValues: {},
        };
        const unbuiltDevice = {
            id: 'missing-2',
            type: 'unbuilt-admitted-device',
            name: 'Unbuilt',
            bypassed: false,
            parameterValues: {},
        };
        const eqDevice = {
            id: 'eq-2',
            type: 'builtin-eq',
            name: 'EQ',
            bypassed: false,
            parameterValues: {},
        };
        const track = createTrack({
            id: 'lazy-admitted-null',
            name: 'Lazy Admitted Null',
            kind: 'audio',
            withoutDefaultDevice: true,
        });
        track.devices = [gainDevice, unbuiltDevice];
        installTracks([track]);

        const lazyStrip = audioEngine.ensureTrackStrip(track.id);
        expect(lazyStrip.outputId).toBeUndefined();
        expect(isDeviceReleaseAdmitted('unbuilt-admitted-device')).toBe(true);

        const expectedReason = `Track ${track.id} could not construct admitted device missing-2 (unbuilt-admitted-device)`;
        expect(projectTrackToLiveStrip({ trackId: track.id })).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: expectedReason,
        });
        expect(audioEngine.getTrackStrip(track.id)).toBe(lazyStrip);
        expect(lazyStrip.deviceNodes).toEqual([]);
        expect(lazyStrip.outputId).toBeUndefined();
        expect(emitDeviceRemoved).not.toHaveBeenCalled();
        expect(ensureTrackStrips()).toMatchObject({
            status: 'failed',
            reason: expect.stringContaining(expectedReason),
        });
        expect(lazyStrip.deviceNodes).toEqual([]);
        expect(lazyStrip.outputId).toBeUndefined();
        expect(emitDeviceRemoved).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();

        installTracks([{ ...track, devices: [gainDevice, eqDevice] }]);
        expect(ensureTrackStrips().status).toBe('ready');
        expect(lazyStrip.deviceNodes.map((device) => device.deviceId)).toEqual(['gain-1', 'eq-2']);
        expect(lazyStrip.outputId).toBe('master');
    });
});
