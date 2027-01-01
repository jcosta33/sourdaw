import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockAudioContext, createMockAudioNode } from '#/helpers/__tests__/audioContext.mock';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { isFaustModule as matchesFaustModule } from '#/modules/PluginHost/useCases';

import { type BuiltinDeviceNode } from '../../models/AudioEngineState';
import { engineDeviceCollaborators } from '../../useCases/engineDeviceCollaborators';
import { externalLatencyRegistry } from '../../useCases/latencyCompensation/compensation/externalLatencyRegistry';
import { setAudioDeviceRuntimeSink } from '../audioDeviceRuntimeSink';
import { type BacteriaNodeResult } from '../BacteriaNode';
import { type FermenterNodeResult } from '../FermenterNode';
import { type GrinderNodeResult } from '../GrinderNode';
import { type ProofNodeResult } from '../ProofNode';
import { findReleasedWasmDescriptor, findWasmDescriptor } from '../wasmDeviceRegistry';

const proofNodeMocks = vi.hoisted(() => ({
    createProofNode: vi.fn(),
    destroy: vi.fn(),
    onLatencyChanged: vi.fn(),
    onMeterData: vi.fn(),
    reorderModules: vi.fn(),
    resetIntegrated: vi.fn(),
    setBypass: vi.fn(),
    setParam: vi.fn(),
}));

vi.mock('../ProofNode', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../ProofNode')>();
    return { ...actual, createProofNode: proofNodeMocks.createProofNode };
});

const fermenterNodeMocks = vi.hoisted(() => ({
    createFermenterNode: vi.fn(),
    allNotesOff: vi.fn(),
    destroy: vi.fn(),
    noteOff: vi.fn(),
    noteOn: vi.fn(),
    onTelemetry: vi.fn(),
    processorLifecycle: vi.fn(() => 'sleep' as const),
    setBypass: vi.fn(),
    setParam: vi.fn(),
    setPatch: vi.fn(),
}));

vi.mock('../FermenterNode', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../FermenterNode')>();
    return { ...actual, createFermenterNode: fermenterNodeMocks.createFermenterNode };
});

const grinderNodeMocks = vi.hoisted(() => ({
    createGrinderNode: vi.fn(),
    reset: vi.fn(),
}));

vi.mock('../GrinderNode', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../GrinderNode')>();
    return { ...actual, createGrinderNode: grinderNodeMocks.createGrinderNode };
});

const bacteriaNodeMocks = vi.hoisted(() => ({
    createBacteriaNode: vi.fn(),
    setModAssignments: vi.fn(),
}));

vi.mock('../BacteriaNode', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../BacteriaNode')>();
    return { ...actual, createBacteriaNode: bacteriaNodeMocks.createBacteriaNode };
});

const REGISTERED_WASM_DEVICE_TYPES = [
    'fermenter',
    'toaster',
    'levain',
    'dutch-oven',
    'gluten',
    'bacteria',
    'grinder',
    'proof',
    'native-scoring',
    'grand-boule',
] as const;

type RegistryAudioContext = ReturnType<typeof createMockAudioContext> & AudioContext;
type RegistryAudioWorkletNode = ReturnType<typeof createMockAudioNode<'audio-worklet'>> & AudioWorkletNode;

describe('findWasmDescriptor', () => {
    beforeEach(() => {
        proofNodeMocks.createProofNode.mockReset();
        proofNodeMocks.destroy.mockReset();
        proofNodeMocks.onLatencyChanged.mockReset();
        proofNodeMocks.onMeterData.mockReset();
        proofNodeMocks.reorderModules.mockReset();
        proofNodeMocks.resetIntegrated.mockReset();
        proofNodeMocks.setBypass.mockReset();
        proofNodeMocks.setParam.mockReset();
        grinderNodeMocks.createGrinderNode.mockReset();
        grinderNodeMocks.reset.mockReset();
        bacteriaNodeMocks.createBacteriaNode.mockReset();
        bacteriaNodeMocks.setModAssignments.mockReset();
        externalLatencyRegistry.clear();
        setAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
    });

    afterEach(() => {
        setAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        externalLatencyRegistry.clear();
    });

    it('should return the descriptor for each registered WASM device type', () => {
        for (const type of REGISTERED_WASM_DEVICE_TYPES) {
            const desc = findWasmDescriptor(type, matchesFaustModule);
            expect(desc, type).toBeDefined();
            expect(desc!.matches(type, matchesFaustModule)).toBe(true);
        }
    });

    it('keeps transient shaper ahead of Faust and Faust ahead of other descriptors', () => {
        const alwaysMatch = () => true;
        const neverMatch = () => false;
        expect(findWasmDescriptor('transient-shaper', alwaysMatch)).toBe(
            findWasmDescriptor('transient-shaper', neverMatch)
        );
        expect(findWasmDescriptor('fermenter', alwaysMatch)?.runtime.latency.kind).toBe('runtime-dependent');
        expect(findWasmDescriptor('fermenter', neverMatch)?.runtime.latency.kind).not.toBe('runtime-dependent');
    });

    it('should not return a descriptor for unknown device types', () => {
        expect(findWasmDescriptor('unknown-plugin', matchesFaustModule)).toBeUndefined();
        expect(findWasmDescriptor('', matchesFaustModule)).toBeUndefined();
    });

    it('publishes Grand Boule through the released runtime registry', () => {
        expect(findWasmDescriptor('grand-boule', matchesFaustModule)).toBeDefined();
        expect(findReleasedWasmDescriptor('grand-boule', matchesFaustModule)).toBeDefined();
    });

    it('keeps complete owner replay final across several queued Proof targets', async () => {
        const syncProofPatch = vi.fn(() => {
            proofNodeMocks.setParam('input_gain', 3);
            proofNodeMocks.setParam('eq_band1_gain', 6);
            proofNodeMocks.setParam('lim_ceiling', -3);
            proofNodeMocks.setParam('ab_bypass', 0);
        });
        proofNodeMocks.createProofNode.mockResolvedValue(createProofNodeResult());
        setAudioDeviceRuntimeSink({ ...createNoopAudioDeviceRuntimeSink(), syncProofPatch });
        const descriptor = findWasmDescriptor('proof', matchesFaustModule);
        if (!descriptor) {
            throw new Error('Missing actual Proof descriptor');
        }
        const { placeholder, loadPromise } = descriptor.create({
            context: createRegistryAudioContext(),
            collaborators: engineDeviceCollaborators,
            deviceId: 'proof-replay',
            deviceType: 'proof',
            onLoaded: vi.fn(),
        });
        if (!placeholder.controller) {
            throw new Error('Missing loading Proof controller');
        }
        for (const [name, value] of [
            ['input_gain', -9],
            ['eq_band1_gain', -6],
            ['lim_ceiling', -1],
            ['ab_bypass', 1],
        ] as const) {
            placeholder.controller.setParam(name, value);
        }
        await loadPromise;
        const final = new Map(proofNodeMocks.setParam.mock.calls.map(([name, value]) => [name, value]));
        expect([...final]).toEqual([
            ['input_gain', 3],
            ['eq_band1_gain', 6],
            ['lim_ceiling', -3],
            ['ab_bypass', 0],
        ]);
        expect(proofNodeMocks.setParam).toHaveBeenCalledTimes(8);
    });

    it('should apply the validated Proof patch after queued restored flat params', async () => {
        const syncProofPatch = vi.fn(() => {
            proofNodeMocks.setParam('lim_ceiling', -1);
        });
        const registerProofDevice = vi.fn();
        proofNodeMocks.createProofNode.mockResolvedValue(createProofNodeResult());
        setAudioDeviceRuntimeSink({ ...createNoopAudioDeviceRuntimeSink(), registerProofDevice, syncProofPatch });

        const desc = findWasmDescriptor('proof', matchesFaustModule);
        if (!desc) {
            throw new Error('Expected proof descriptor to be registered');
        }

        const { placeholder, loadPromise } = desc.create({
            context: createRegistryAudioContext(),
            collaborators: engineDeviceCollaborators,
            deviceId: 'proof-1',
            deviceType: 'proof',
            onLoaded: vi.fn(),
        });

        if (!placeholder.controller) {
            throw new Error('Expected proof placeholder to expose loading controller');
        }
        expect(placeholder.nativeDspControls).toBe(placeholder.controller);
        placeholder.controller.setParam('lim_ceiling', 0.1);

        await loadPromise;

        expect(registerProofDevice).toHaveBeenCalledTimes(1);
        expect(syncProofPatch).toHaveBeenCalledTimes(1);
        expect(syncProofPatch).toHaveBeenCalledWith('proof-1');
        expect(proofNodeMocks.setParam).toHaveBeenCalledTimes(2);
        expect(proofNodeMocks.setParam).toHaveBeenNthCalledWith(1, 'lim_ceiling', 0.1);
        expect(proofNodeMocks.setParam).toHaveBeenNthCalledWith(2, 'lim_ceiling', -1);
    });

    it('should apply the complete Proof patch after direct flat params are queued', async () => {
        const onLoaded = vi.fn();
        const syncProofPatch = vi.fn(() => {
            proofNodeMocks.setParam('input_gain', 3);
            proofNodeMocks.setParam('lim_ceiling', -0.1);
        });
        proofNodeMocks.createProofNode.mockResolvedValue(createProofNodeResult());
        setAudioDeviceRuntimeSink({ ...createNoopAudioDeviceRuntimeSink(), syncProofPatch });

        const desc = findWasmDescriptor('proof', matchesFaustModule);
        if (!desc) {
            throw new Error('Expected proof descriptor to be registered');
        }

        const { placeholder, loadPromise } = desc.create({
            context: createRegistryAudioContext(),
            collaborators: engineDeviceCollaborators,
            deviceId: 'proof-1',
            deviceType: 'proof',
            onLoaded,
        });

        if (!placeholder.controller) {
            throw new Error('Expected proof placeholder to expose loading controller');
        }
        placeholder.controller.setParam('lim_ceiling', -1.5);

        await loadPromise;

        expect(syncProofPatch).toHaveBeenCalledTimes(1);
        expect(proofNodeMocks.setParam).toHaveBeenCalledTimes(3);
        expect(proofNodeMocks.setParam).toHaveBeenNthCalledWith(1, 'lim_ceiling', -1.5);
        expect(proofNodeMocks.setParam).toHaveBeenNthCalledWith(2, 'input_gain', 3);
        expect(proofNodeMocks.setParam).toHaveBeenNthCalledWith(3, 'lim_ceiling', -0.1);
        expect(onLoaded).toHaveBeenCalledTimes(1);
        const syncCallOrder = syncProofPatch.mock.invocationCallOrder[0];
        const loadedCallOrder = onLoaded.mock.invocationCallOrder[0];
        if (syncCallOrder === undefined || loadedCallOrder === undefined) {
            throw new Error('Expected sync and load call order to be recorded');
        }
        expect(syncCallOrder).toBeLessThan(loadedCallOrder);
    });

    it('should keep the placeholder when patch sync throws and clean up the ready node', async () => {
        const onLoaded = vi.fn();
        const registerProofDevice = vi.fn();
        const unregisterProofDevice = vi.fn();
        const syncProofPatch = vi.fn(() => {
            throw new Error('patch sync failed');
        });
        proofNodeMocks.createProofNode.mockResolvedValue(createProofNodeResult());
        setAudioDeviceRuntimeSink({
            ...createNoopAudioDeviceRuntimeSink(),
            registerProofDevice,
            unregisterProofDevice,
            syncProofPatch,
        });

        const desc = findWasmDescriptor('proof', matchesFaustModule);
        if (!desc) {
            throw new Error('Expected proof descriptor to be registered');
        }

        const { placeholder, loadPromise } = desc.create({
            context: createRegistryAudioContext(),
            collaborators: engineDeviceCollaborators,
            deviceId: 'proof-1',
            deviceType: 'proof',
            onLoaded,
        });

        if (!placeholder.controller) {
            throw new Error('Expected proof placeholder to expose loading controller');
        }
        placeholder.controller.setParam('lim_ceiling', -1.5);

        await loadPromise;

        expect(syncProofPatch).toHaveBeenCalledTimes(1);
        expect(registerProofDevice).toHaveBeenCalledTimes(1);
        expect(unregisterProofDevice).toHaveBeenCalledWith('proof-1');
        expect(onLoaded).not.toHaveBeenCalled();
        expect(proofNodeMocks.onLatencyChanged).not.toHaveBeenCalled();
        expect(proofNodeMocks.onMeterData).not.toHaveBeenCalled();
        expect(proofNodeMocks.destroy).toHaveBeenCalledTimes(1);
        expect(externalLatencyRegistry.has('proof-1')).toBe(false);
        expect(proofNodeMocks.setParam).toHaveBeenCalledTimes(1);
        expect(proofNodeMocks.setParam).toHaveBeenCalledWith('lim_ceiling', -1.5);
    });

    it('should still sync a real in-memory Proof patch when no flat params are queued', async () => {
        const syncProofPatch = vi.fn();
        proofNodeMocks.createProofNode.mockResolvedValue(createProofNodeResult());
        setAudioDeviceRuntimeSink({ ...createNoopAudioDeviceRuntimeSink(), syncProofPatch });

        const desc = findWasmDescriptor('proof', matchesFaustModule);
        if (!desc) {
            throw new Error('Expected proof descriptor to be registered');
        }

        const { loadPromise } = desc.create({
            context: createRegistryAudioContext(),
            collaborators: engineDeviceCollaborators,
            deviceId: 'proof-1',
            deviceType: 'proof',
            onLoaded: vi.fn(),
        });

        await loadPromise;

        expect(syncProofPatch).toHaveBeenCalledTimes(1);
        expect(syncProofPatch).toHaveBeenCalledWith('proof-1');
    });

    it('wires the Fermenter allNotesOff surface into the loaded controller (TrackNode bypass coverage)', async () => {
        // TrackNode.updateBypass releases held voices via controller.allNotesOff
        // on bypass entry. Without this wiring the mechanism silently skips
        // Fermenter and held voices keep sounding through bypass.
        const onLoaded = vi.fn();
        fermenterNodeMocks.createFermenterNode.mockResolvedValue(createFermenterNodeResult());

        const desc = findWasmDescriptor('fermenter', matchesFaustModule);
        if (!desc) {
            throw new Error('Expected fermenter descriptor to be registered');
        }

        const { loadPromise } = desc.create({
            context: createRegistryAudioContext(),
            collaborators: engineDeviceCollaborators,
            deviceId: 'ferm-1',
            deviceType: 'fermenter',
            onLoaded,
        });

        await loadPromise;

        expect(onLoaded).toHaveBeenCalledTimes(1);
        const loadedNode = onLoaded.mock.calls[0]![0] as BuiltinDeviceNode;
        if (!loadedNode.controller?.allNotesOff) {
            throw new Error('Expected loaded fermenter controller to expose allNotesOff');
        }
        loadedNode.controller.allNotesOff();
        expect(fermenterNodeMocks.allNotesOff).toHaveBeenCalledTimes(1);
        expect(loadedNode.processorLifecycle?.()).toBe('sleep');
        expect(fermenterNodeMocks.processorLifecycle).toHaveBeenCalledTimes(1);
    });

    it('starts telemetry only for an accepted Fermenter and releases its owner on disposal', async () => {
        const publish = vi.fn();
        const release = vi.fn();
        const acquireFermenterTelemetry = vi.fn(() => ({ publish, release }));
        setAudioDeviceRuntimeSink({ ...createNoopAudioDeviceRuntimeSink(), acquireFermenterTelemetry });
        const result = createFermenterNodeResult();
        fermenterNodeMocks.onTelemetry.mockClear();
        fermenterNodeMocks.createFermenterNode.mockResolvedValue(result);
        const desc = findWasmDescriptor('fermenter', matchesFaustModule);
        if (!desc) {
            throw new Error('Expected fermenter descriptor');
        }
        const input = {
            context: createRegistryAudioContext(),
            collaborators: engineDeviceCollaborators,
            deviceId: 'ferm-owner',
            deviceType: 'fermenter',
        };
        await desc.create({ ...input, onLoaded: () => false }).loadPromise;
        expect(acquireFermenterTelemetry).not.toHaveBeenCalled();
        expect(result.onTelemetry).not.toHaveBeenCalled();
        const onLoaded = vi.fn<(node: BuiltinDeviceNode) => void>();
        await desc.create({ ...input, onLoaded }).loadPromise;
        expect(acquireFermenterTelemetry).toHaveBeenCalledExactlyOnceWith('ferm-owner');
        expect(result.onTelemetry).toHaveBeenCalledExactlyOnceWith(publish);
        const loaded = onLoaded.mock.calls[0]![0];
        loaded.dispose?.();
        expect(release).toHaveBeenCalledOnce();
    });

    it('releases the returned Fermenter owner if acquisition synchronously destroys the node', async () => {
        let accepted: BuiltinDeviceNode | undefined;
        const release = vi.fn();
        const acquireFermenterTelemetry = vi.fn(() => {
            accepted?.dispose?.();
            return { publish: vi.fn(), release };
        });
        setAudioDeviceRuntimeSink({ ...createNoopAudioDeviceRuntimeSink(), acquireFermenterTelemetry });
        const result = createFermenterNodeResult();
        fermenterNodeMocks.onTelemetry.mockClear();
        fermenterNodeMocks.createFermenterNode.mockResolvedValue(result);
        const desc = findWasmDescriptor('fermenter', matchesFaustModule);
        if (!desc) {
            throw new Error('Expected fermenter descriptor');
        }
        await desc.create({
            context: createRegistryAudioContext(),
            collaborators: engineDeviceCollaborators,
            deviceId: 'ferm-reentrant',
            deviceType: 'fermenter',
            onLoaded: (node) => {
                accepted = node;
            },
        }).loadPromise;
        expect(acquireFermenterTelemetry).toHaveBeenCalledOnce();
        expect(release).toHaveBeenCalledOnce();
        expect(result.onTelemetry).not.toHaveBeenCalled();
    });

    it('wires Grinder reset into the loaded controller', async () => {
        const onLoaded = vi.fn();
        grinderNodeMocks.createGrinderNode.mockResolvedValue(createGrinderNodeResult());

        const desc = findWasmDescriptor('grinder', matchesFaustModule);
        if (!desc) {
            throw new Error('Expected grinder descriptor to be registered');
        }

        const { loadPromise } = desc.create({
            context: createRegistryAudioContext(),
            collaborators: engineDeviceCollaborators,
            deviceId: 'grinder-1',
            deviceType: 'grinder',
            onLoaded,
        });

        await loadPromise;

        expect(onLoaded).toHaveBeenCalledTimes(1);
        const loadedNode = onLoaded.mock.calls[0]![0] as BuiltinDeviceNode;
        if (!loadedNode.controller?.reset) {
            throw new Error('Expected loaded Grinder controller to expose reset');
        }

        loadedNode.controller.reset();

        expect(grinderNodeMocks.reset).toHaveBeenCalledTimes(1);
    });

    it('replays and writes bare Bacteria gain only to bands that inherit it', async () => {
        const parameterValues = { gain: -6, band1_gain: -18 };
        const track = {
            ...createTrack({ id: 'track-1', name: 'Audio', kind: 'audio' }),
            devices: [{ id: 'bacteria-1', name: 'Bacteria', type: 'bacteria', bypassed: false, parameterValues }],
        };
        const original = trackStore.value;
        trackStore.set({ ...defaultTrackState, tracks: [track] });
        try {
            const { result, onLoaded, placeholder, loadPromise } = createBacteriaFixture(track.id);
            placeholder.controller?.setParam('gain', 6);
            await loadPromise;

            const inheriting = ['band0_gain', 'band2_gain', 'band3_gain', 'band4_gain', 'band5_gain'];
            expect(vi.mocked(result.setParam).mock.calls).toEqual(inheriting.map((id) => [id, 6]));
            vi.mocked(result.setParam).mockClear();
            const controller = onLoaded.mock.calls[0]?.[0].controller;
            controller?.setParam('gain', -6);
            controller?.setParam('band1_gain', -15);
            expect(vi.mocked(result.setParam).mock.calls).toEqual([
                ...inheriting.map((id) => [id, -6]),
                ['band1_gain', -15],
            ]);
        } finally {
            trackStore.set(original);
        }
    });

    // Bacteria's structured routing arrives spelled as a patch and must reach
    // BacteriaNode.setModAssignments as one replacement; a patch carrying no
    // table leaves the engine table alone.
    it('routes the Bacteria assignment table through the loaded patch door', async () => {
        const { onLoaded, loadPromise } = createBacteriaFixture();
        await loadPromise;

        expect(onLoaded).toHaveBeenCalledTimes(1);
        const loadedNode = onLoaded.mock.calls[0]![0];
        if (!loadedNode.controller?.setPatch) {
            throw new Error('Expected loaded Bacteria controller to expose setPatch');
        }

        const table = [{ sourceId: 0, targetParam: 16, amount: 50 }];
        loadedNode.controller.setPatch({ modAssignments: table });
        expect(bacteriaNodeMocks.setModAssignments).toHaveBeenCalledWith(table);
        expect(bacteriaNodeMocks.setModAssignments).toHaveBeenCalledTimes(1);

        loadedNode.controller.setPatch({ mix: 0.5 });
        expect(bacteriaNodeMocks.setModAssignments).toHaveBeenCalledTimes(1);
    });
});

function createBacteriaFixture(trackId?: string) {
    const descriptor = findWasmDescriptor('bacteria', matchesFaustModule);
    if (!descriptor) {
        throw new Error('Expected Bacteria descriptor to be registered');
    }
    const result = createBacteriaNodeResult();
    const onLoaded = vi.fn<(node: BuiltinDeviceNode) => void>();
    bacteriaNodeMocks.createBacteriaNode.mockResolvedValue(result);
    const load = descriptor.create({
        context: createRegistryAudioContext(),
        collaborators: engineDeviceCollaborators,
        trackId,
        deviceId: 'bacteria-1',
        deviceType: 'bacteria',
        onLoaded,
    });
    return { ...load, result, onLoaded };
}

function createBacteriaNodeResult(): BacteriaNodeResult {
    return {
        connect: vi.fn(),
        destroy: vi.fn(),
        disconnect: vi.fn(),
        onLatencyChanged: vi.fn(),
        onMeterData: vi.fn(),
        ready: Promise.resolve({ latency: 0 }),
        reset: vi.fn(),
        setBypass: vi.fn(),
        setModAssignments: bacteriaNodeMocks.setModAssignments,
        setParam: vi.fn(),
        workletNode: createRegistryAudioWorkletNode(),
    };
}

function createRegistryAudioContext(): AudioContext {
    return createMockAudioContext() as RegistryAudioContext;
}

function createRegistryAudioWorkletNode(): AudioWorkletNode {
    return createMockAudioNode('audio-worklet') as RegistryAudioWorkletNode;
}

function createProofNodeResult(): ProofNodeResult {
    return {
        connect: vi.fn(),
        destroy: proofNodeMocks.destroy,
        disconnect: vi.fn(),
        onLatencyChanged: proofNodeMocks.onLatencyChanged,
        onMeterData: proofNodeMocks.onMeterData,
        acceptsScheduledParam: vi.fn(),
        scheduleParam: vi.fn(),
        ready: Promise.resolve({ latency: 0 }),
        reorderModules: proofNodeMocks.reorderModules,
        resetIntegrated: proofNodeMocks.resetIntegrated,
        setBypass: proofNodeMocks.setBypass,
        setParam: proofNodeMocks.setParam,
        workletNode: createRegistryAudioWorkletNode(),
    };
}

function createFermenterNodeResult(): FermenterNodeResult {
    return {
        allNotesOff: fermenterNodeMocks.allNotesOff,
        connect: vi.fn(),
        destroy: fermenterNodeMocks.destroy,
        disconnect: vi.fn(),
        noteExpression: vi.fn(),
        noteOff: fermenterNodeMocks.noteOff,
        noteOn: fermenterNodeMocks.noteOn,
        onTelemetry: fermenterNodeMocks.onTelemetry,
        processorLifecycle: fermenterNodeMocks.processorLifecycle,
        ready: Promise.resolve({}),
        setBypass: fermenterNodeMocks.setBypass,
        setParam: fermenterNodeMocks.setParam,
        setPatch: fermenterNodeMocks.setPatch,
        workletNode: createRegistryAudioWorkletNode(),
    };
}

function createGrinderNodeResult(): GrinderNodeResult {
    return {
        connect: vi.fn(),
        destroy: vi.fn(),
        disconnect: vi.fn(),
        onLatencyChanged: vi.fn(),
        onMeterData: vi.fn(),
        ready: Promise.resolve({ latency: 0 }),
        reset: grinderNodeMocks.reset,
        setBypass: vi.fn(),
        setParam: vi.fn(),
        setPatch: vi.fn(),
        workletNode: createRegistryAudioWorkletNode(),
    };
}
