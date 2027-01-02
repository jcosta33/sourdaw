import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    configureAudioDeviceRuntimeSink,
    configureRuntimeGraphProjectRevisionValidator,
    configureRuntimeGraphTopologyValidator,
    initEngineDeviceCollaborators,
    mirrorDeviceChainDelta,
    readAudioEngine,
} from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, redo, undo } from '#/modules/Command/useCases';
import {
    captureProjectRevision,
    createCrdtDoc,
    getCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { FERMENTER_DESCRIPTOR } from '../../../models/PluginDescriptors/FermenterDescriptor';
import { type Device, type Track, trackStore } from '../../../stores/trackStore';
import { createTrack } from '../../../useCases/createTrack';
import { applyDeviceChainRuntimeDelta } from '../../../useCases/device/applyDeviceChainRuntimeDelta';
import { compileReorderDevicesAction } from '../../../useCases/device/compileReorderDevicesAction';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { projectTrackToLiveStrip } from '../../../useCases/projectTrackToLiveStrip';
import { runtimeGraphTopology } from '../../../useCases/runtimeGraphTopology';
import { setTrackOutput } from '../../../useCases/toggleTrackState/setTrackOutput';

// The graph writers, compiler, CRDT, Command history and builtin factories are
// real. Only platform AudioNodes are controlled; there is no WASM substitution.
const audio = await vi.hoisted(async () => {
    const { createMockAudioContext } = await import('#/helpers/__tests__/audioContext.mock');
    const context = createMockAudioContext();
    const edges = new Map<object, Set<unknown>>();
    function recordNode<TNode extends object>(node: TNode): TNode {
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
        return node;
    }
    for (const name of [
        'createGain',
        'createStereoPanner',
        'createAnalyser',
        'createBiquadFilter',
        'createDynamicsCompressor',
        'createDelay',
    ] as const) {
        const factory = context[name].getMockImplementation();
        if (!factory) {
            throw new Error(`Missing controlled platform primitive ${name}`);
        }
        Object.defineProperty(context, name, { value: () => recordNode(factory()) });
    }
    vi.stubGlobal(
        'AudioContext',
        class {
            constructor() {
                return context;
            }
        }
    );
    class MeterWorklet {
        port = { postMessage: vi.fn(), close: vi.fn() };
        connect = vi.fn();
        disconnect = vi.fn();
    }
    vi.stubGlobal('AudioWorkletNode', MeterWorklet);
    return { context, edges, MeterWorklet };
});

// Record the complete native input while still calling the production mirror.
// No physical native session is active here; the native-obligation integration
// suite owns real apply/defer queue and readback proof with its backend double.
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return { ...actual, mirrorDeviceChainDelta: vi.fn(actual.mirrorDeviceChainDelta) };
});

const removed = vi.fn<(payload: { deviceId: string; deviceType: string }) => void>();
let stopProjection: (() => void) | undefined;

function eq(id: string): Device {
    return { id, name: 'EQ', type: 'builtin-eq', bypassed: false, parameterValues: { 'eq-low-gain': 2 } };
}

function currentTrack(): Track {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === 'midi');
    if (!track) {
        throw new Error('Missing authoritative MIDI track');
    }
    return track;
}

function liveIds(): string[] {
    return (
        readAudioEngine()
            .getTrackStrip('midi')
            ?.deviceNodes.map((device) => device.deviceId) ?? []
    );
}

function warmProject(instrumentType = 'builtin-synth'): { track: Track; bus: Track; instrument: Device } {
    const track = createTrack({ id: 'midi', name: 'MIDI', kind: 'midi', withoutDefaultDevice: true });
    const instrument: Device = {
        id: 'synth',
        name: 'Synth',
        type: instrumentType,
        bypassed: false,
        parameterValues: {},
    };
    const compressor: Device = {
        id: 'comp',
        name: 'Compressor',
        type: 'builtin-compressor',
        bypassed: false,
        parameterValues: { threshold: -18 },
    };
    track.devices = [instrument, eq('eq'), compressor];
    const bus = createTrack({ id: 'bus', name: 'Bus', kind: 'bus' });
    bus.devices = [eq('bus-eq')];
    trackStore.set({ tracks: [track, bus], selectedTrackId: track.id });
    flushAutomergeStorageWrites();
    for (const owner of [bus, track]) {
        expect(projectTrackToLiveStrip({ trackId: owner.id })).toMatchObject({
            acceptance: 'accepted',
            application: 'applied',
        });
    }
    expect(liveIds()).toEqual(['eq', 'comp']);
    expect(
        readAudioEngine()
            .getTrackStrip(bus.id)
            ?.deviceNodes.map((device) => device.deviceId)
    ).toEqual(['bus-eq']);
    clearUndoHistory();
    removed.mockClear();
    vi.mocked(mirrorDeviceChainDelta).mockClear();
    return { track: structuredClone(currentTrack()), bus, instrument };
}

beforeEach(async () => {
    fillAudioEngineToken();
    fillActionDispatchRegisteredPorts();
    vi.clearAllMocks();
    vi.stubGlobal('AudioWorkletNode', audio.MeterWorklet);
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('nodeless runtime projection');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    registerProjectSlotProjections();
    stopProjection = setupProjectionBridge();
    projectCrdtToStores();
    trackStore.set({ tracks: [], selectedTrackId: null });
    transportStore.set({ ...defaultTransportState, isPlaying: false, isRecording: false });
    flushAutomergeStorageWrites();
    clearHandlerRegistry();
    registerHandlerMap(getArrangementHandlers());
    clearUndoHistory();
    readAudioEngine().resetGraph();
    configureRuntimeGraphProjectRevisionValidator((revision) => revision === captureProjectRevision());
    configureRuntimeGraphTopologyValidator(runtimeGraphTopology.matchesCurrentProject);
    configureAudioDeviceRuntimeSink({ ...createNoopAudioDeviceRuntimeSink(), emitDeviceRemoved: removed });
    initEngineDeviceCollaborators();
    await readAudioEngine().initialize();
});

afterEach(() => {
    readAudioEngine().resetGraph();
    configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
    configureRuntimeGraphProjectRevisionValidator(null);
    configureRuntimeGraphTopologyValidator(null);
    readAudioEngine().setUseCaseDeviceCollaborators(null);
    clearUndoHistory();
    clearHandlerRegistry();
    stopProjection?.();
    stopProjection = undefined;
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
    removeCrdtDoc('revision-change');
    vi.restoreAllMocks();
});

describe.each(['builtin-synth', 'builtin-drum-kit'])('%s alongside persistent runtime devices', (instrumentType) => {
    it('routes a warm Synth/EQ/compressor strip to a verified bus through the actual output writer', () => {
        const { track, bus } = warmProject(instrumentType);
        expect(setTrackOutput(track.id, bus.id)).toBe(true);
        expect(currentTrack().outputId).toBe(bus.id);
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['synth', 'eq', 'comp']);
        const source = readAudioEngine().getTrackStrip(track.id);
        const target = readAudioEngine().getTrackStrip(bus.id);
        expect(source?.outputId).toBe(bus.id);
        expect(audio.edges.get(source!.carrierGate)?.has(target!.gainNode)).toBe(true);
        expect(liveIds()).toEqual(['eq', 'comp']);
    });

    it('reorders real persistent effects around Synth and retains full project/native chains through Undo and Redo', async () => {
        const { track } = warmProject(instrumentType);
        const before = readAudioEngine().getTrackStrip(track.id);
        const eqNode = before?.deviceNodes[0];
        const compNode = before?.deviceNodes[1];
        if (!before || !eqNode || !compNode) {
            throw new Error('Expected both real persistent effect nodes before reorder');
        }
        const action = compileReorderDevicesAction(track.id, 'comp', 'eq');
        if (!action) {
            throw new Error('Expected a legal compiled rack reorder');
        }
        await expect(executeAppAction(action)).resolves.toBeUndefined();
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['synth', 'comp', 'eq']);
        expect(readAudioEngine().getTrackStrip(track.id)?.deviceNodes).toEqual([compNode, eqNode]);
        expect(readAudioEngine().getTrackStrip(track.id)?.faderNode).toBe(before?.faderNode);
        expect(audio.edges.get(before.gainNode)?.has(compNode.inputNode)).toBe(true);
        expect(audio.edges.get(compNode.outputNode)?.has(eqNode.inputNode)).toBe(true);
        expect(audio.edges.get(eqNode.outputNode)?.has(before.preFaderTap)).toBe(true);
        expect(
            vi
                .mocked(mirrorDeviceChainDelta)
                .mock.calls.at(-1)?.[0]
                .after.devices.map((device) => device.id)
        ).toEqual(['synth', 'comp', 'eq']);
        expect(removed).not.toHaveBeenCalled();
        await undo();
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['synth', 'eq', 'comp']);
        expect(liveIds()).toEqual(['eq', 'comp']);
        expect(audio.edges.get(before.gainNode)?.has(eqNode.inputNode)).toBe(true);
        expect(audio.edges.get(eqNode.outputNode)?.has(compNode.inputNode)).toBe(true);
        await redo();
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['synth', 'comp', 'eq']);
        expect(liveIds()).toEqual(['comp', 'eq']);
    });

    it('restores a mixed Synth/effect preset chain with actual constructors and complete native input', async () => {
        const { track, instrument } = warmProject(instrumentType);
        const oldNodes = readAudioEngine().getTrackStrip(track.id)?.deviceNodes;
        await expect(
            executeAppAction({
                type: 'restorePresetDeviceChain',
                payload: {
                    trackId: track.id,
                    expectedBefore: runtimeGraphTopology.createNode(track),
                    expectedFrozen: false,
                    replacementDevices: [instrument, eq('replacement-eq')],
                },
            })
        ).resolves.toBeUndefined();
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['synth', 'replacement-eq']);
        expect(liveIds()).toEqual(['replacement-eq']);
        const replacement = readAudioEngine().getTrackStrip(track.id)?.deviceNodes[0];
        expect(replacement?.nodes).toHaveLength(3);
        expect(replacement?.nodes[0]).toHaveProperty('gain.value', 2);
        const strip = readAudioEngine().getTrackStrip(track.id);
        if (!strip || !replacement) {
            throw new Error('Expected the constructed replacement and owning strip');
        }
        expect(audio.edges.get(strip.gainNode)?.has(replacement.inputNode)).toBe(true);
        expect(audio.edges.get(replacement.outputNode)?.has(strip.preFaderTap)).toBe(true);
        expect(
            readAudioEngine()
                .getDeviceReadinessDiagnostics()
                .devices.find((device) => device.deviceId === replacement.deviceId)
        ).toMatchObject({ status: 'ready', failureStage: null });
        expect(replacement).not.toBe(oldNodes?.[0]);
        expect(removed.mock.calls.map(([payload]) => payload.deviceId)).toEqual(['eq', 'comp']);
        expect(
            vi
                .mocked(mirrorDeviceChainDelta)
                .mock.calls.at(-1)?.[0]
                .after.devices.map((device) => device.id)
        ).toEqual(['synth', 'replacement-eq']);
    });
});

function publishAfter(after: Track, bus: Track): void {
    trackStore.set({ tracks: [after, bus], selectedTrackId: after.id });
    flushAutomergeStorageWrites();
}

function outputDelta(track: Track, bus: Track) {
    return {
        schemaVersion: 1,
        command: 'set-track-output',
        correlation: {
            appRevision: readAudioEngine().getRuntimeGraphRevision(),
            projectRevision: captureProjectRevision(),
        },
        nodes: [runtimeGraphTopology.createWebAudioNode(track), runtimeGraphTopology.createWebAudioNode(bus)],
        edges: [{ kind: 'output', sourceId: track.id, targetId: bus.id }],
        parameters: [],
    };
}

describe('persistent runtime identity and failure boundaries', () => {
    it.each(['id', 'type', 'parameters', 'instance', 'target parameters'] as const)(
        'refuses a real live %s mismatch before changing output',
        (mismatch) => {
            const { track, bus } = warmProject();
            const strip = readAudioEngine().getTrackStrip(mismatch === 'target parameters' ? bus.id : track.id);
            const device = strip?.deviceNodes[0];
            if (!device) {
                throw new Error('Expected the real persistent node for the mismatch fixture');
            }
            if (mismatch === 'id') {
                device.deviceId = 'foreign-eq';
            } else if (mismatch === 'type') {
                device.type = 'builtin-filter';
            } else if (mismatch === 'instance') {
                device.externalInstanceId = 'foreign-instance';
            } else {
                device.parameterIds = ['foreign-parameter'];
            }
            const source = readAudioEngine().getTrackStrip(track.id);
            const destination = readAudioEngine().getTrackStrip(bus.id);
            expect(readAudioEngine().applyRuntimeGraphDelta(outputDelta(track, bus))).toMatchObject({
                acceptance: 'rejected',
                application: 'not-applied',
                reason: expect.stringContaining('does not match'),
            });
            expect(source?.outputId).toBe('master');
            expect(audio.edges.get(source!.carrierGate)?.has(destination!.gainNode)).toBe(false);
        }
    );

    it.each(['runtime', 'project', 'topology', 'duplicate owner', 'ABA'] as const)(
        'retains %s output authority instead of letting projection discharge a stale delta',
        (state) => {
            const { track, bus } = warmProject();
            const delta = outputDelta(track, bus);
            if (state === 'runtime') {
                readAudioEngine().ensureTrackStrip('another');
            } else if (state === 'project') {
                createCrdtDoc('revision-change');
            } else if (state === 'topology') {
                publishAfter({ ...track, devices: track.devices.slice(0, 2) }, bus);
            } else if (state === 'duplicate owner') {
                trackStore.set({ tracks: [track, bus, { ...track, name: 'Duplicate owner' }], selectedTrackId: null });
                flushAutomergeStorageWrites();
            } else {
                const oldStrip = readAudioEngine().getTrackStrip(track.id);
                readAudioEngine().removeTrackStrip(track.id);
                const rebuilt = projectTrackToLiveStrip({ trackId: track.id });
                if (rebuilt?.acceptance !== 'accepted' || rebuilt.application !== 'applied') {
                    throw new Error(`Expected ABA strip rebuild to apply, got ${JSON.stringify(rebuilt)}`);
                }
                if (readAudioEngine().getTrackStrip(track.id) === oldStrip) {
                    throw new Error('Expected ABA strip rebuild to replace the strip instance');
                }
            }
            expect(readAudioEngine().applyRuntimeGraphDelta(delta)).toMatchObject({
                acceptance: 'rejected',
                application: 'not-applied',
            });
            expect(readAudioEngine().getTrackStrip(track.id)?.outputId).toBe('master');
        }
    );

    it('does not announce a retained device id as removed when replacement rebuilds its physical node', () => {
        const { track, bus, instrument } = warmProject();
        const oldEq = readAudioEngine().getTrackStrip(track.id)?.deviceNodes[0];
        const after = { ...track, devices: [instrument, eq('eq')] };
        publishAfter(after, bus);
        expect(applyDeviceChainRuntimeDelta({ before: track, after, operation: 'replace-device-chain' })).toMatchObject(
            { acceptance: 'accepted', application: 'applied' }
        );
        expect(liveIds()).toEqual(['eq']);
        expect(readAudioEngine().getTrackStrip(track.id)?.deviceNodes[0]).not.toBe(oldEq);
        expect(removed.mock.calls.map(([payload]) => payload.deviceId)).toEqual(['comp']);
        expect(
            vi
                .mocked(mirrorDeviceChainDelta)
                .mock.calls.at(-1)?.[0]
                .after.devices.map((device) => device.id)
        ).toEqual(['synth', 'eq']);
    });

    it.each(['unknown device', 'physical constructor failure'] as const)(
        'reports actual partial replacement for %s and withholds the native mirror',
        (failure) => {
            const { track, bus, instrument } = warmProject();
            let replacement = eq('replacement-eq');
            if (failure === 'unknown device') {
                replacement = { ...replacement, type: 'unregistered-physical-device' };
            } else {
                vi.spyOn(audio.context, 'createBiquadFilter').mockImplementationOnce(() => {
                    throw new Error('Physical Biquad constructor rejected');
                });
            }
            const after = { ...track, devices: [instrument, replacement] };
            publishAfter(after, bus);
            expect(
                applyDeviceChainRuntimeDelta({ before: track, after, operation: 'replace-device-chain' })
            ).toMatchObject({
                acceptance: 'accepted',
                application: 'needs-reconcile',
                reason: expect.stringContaining('partially changed'),
            });
            expect(currentTrack().devices.map((device) => device.id)).toEqual(['synth', 'replacement-eq']);
            expect(liveIds()).toEqual([]);
            expect(removed.mock.calls.map(([payload]) => payload.deviceId)).toEqual(['eq', 'comp']);
            expect(mirrorDeviceChainDelta).not.toHaveBeenCalled();
        }
    );

    it('keeps instrument-only Web Audio discharge while forwarding the complete native chain', () => {
        const { track, bus, instrument } = warmProject();
        const drum: Device = { ...instrument, id: 'drum', type: 'builtin-drum-kit', name: 'Drums' };
        const after = { ...track, devices: [instrument, drum, ...track.devices.slice(1)] };
        publishAfter(after, bus);
        const writer = vi.spyOn(readAudioEngine(), 'applyRuntimeGraphDelta');
        expect(applyDeviceChainRuntimeDelta({ before: track, after, operation: 'add-device' })).toMatchObject({
            acceptance: 'superseded',
            application: 'discharged',
        });
        expect(writer).not.toHaveBeenCalled();
        expect(liveIds()).toEqual(['eq', 'comp']);
        expect(
            vi
                .mocked(mirrorDeviceChainDelta)
                .mock.calls.at(-1)?.[0]
                .after.devices.map((device) => device.id)
        ).toEqual(['synth', 'drum', 'eq', 'comp']);
    });
});

describe('Fermenter sparse project controls with a Yeast device', () => {
    it('preserves the physical node through a parameter write, add, remove, Undo and Redo', async () => {
        const track = createTrack({ id: 'midi', name: 'MIDI', kind: 'midi', withoutDefaultDevice: true });
        track.devices = [
            { id: 'fermenter', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
        ];
        trackStore.set({ tracks: [track], selectedTrackId: track.id });
        flushAutomergeStorageWrites();
        expect(projectTrackToLiveStrip({ trackId: track.id })).toMatchObject({
            acceptance: 'accepted',
            application: 'applied',
        });
        const strip = readAudioEngine().getTrackStrip(track.id);
        const node = strip?.deviceNodes[0];
        if (!strip || !node) {
            throw new Error('Expected the initialized Fermenter runtime node');
        }
        if (!node.parameterIds) {
            throw new Error('Expected Fermenter runtime parameter IDs');
        }
        const initialIds = [...node.parameterIds];
        const expectPhysicalNode = () => {
            const nodes = readAudioEngine().getTrackStrip(track.id)?.deviceNodes;
            expect(nodes).toHaveLength(1);
            expect(nodes?.[0]).toBe(node);
            expect(nodes?.[0]?.parameterIds).toEqual(initialIds);
        };
        expect(initialIds).toEqual(runtimeGraphTopology.createWebAudioNode(track).devices[0]?.parameterIds);
        // The browser receipt exercises the real preset writer. This controlled
        // platform test seeds its resulting sparse project state before the
        // registered device mutation, without claiming ready WASM execution.
        const current = currentTrack();
        trackStore.set({
            tracks: [{ ...current, devices: [{ ...current.devices[0]!, parameterValues: { ampAttack: 0.003 } }] }],
            selectedTrackId: current.id,
        });
        flushAutomergeStorageWrites();
        expect(currentTrack().devices[0]?.parameterValues.ampAttack).toBe(0.003);
        expectPhysicalNode();
        await expect(
            executeAppAction({
                type: 'addDevice',
                payload: { trackId: track.id, deviceId: 'yeast', deviceType: 'yeast' },
            })
        ).resolves.toBeUndefined();
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['fermenter', 'yeast']);
        expectPhysicalNode();
        await expect(
            executeAppAction({ type: 'removeDevice', payload: { deviceId: 'yeast' } })
        ).resolves.toBeUndefined();
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['fermenter']);
        expectPhysicalNode();
        await undo();
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['fermenter', 'yeast']);
        expectPhysicalNode();
        await redo();
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['fermenter']);
        expectPhysicalNode();
    });

    it('rejects a genuinely divergent Fermenter physical chain when adding Yeast', async () => {
        const track = createTrack({ id: 'midi', name: 'MIDI', kind: 'midi', withoutDefaultDevice: true });
        track.devices = [
            { id: 'fermenter', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
        ];
        trackStore.set({ tracks: [track], selectedTrackId: track.id });
        flushAutomergeStorageWrites();
        expect(projectTrackToLiveStrip({ trackId: track.id })).toMatchObject({
            acceptance: 'accepted',
            application: 'applied',
        });
        const node = readAudioEngine().getTrackStrip(track.id)?.deviceNodes[0];
        if (!node) {
            throw new Error('Expected the initialized Fermenter runtime node');
        }
        node.parameterIds = ['foreign-parameter'];
        transportStore.set({ ...defaultTransportState, isPlaying: true });
        const failure: unknown = await executeAppAction({
            type: 'addDevice',
            payload: { trackId: track.id, deviceId: 'yeast', deviceType: 'yeast' },
        }).then(
            () => {
                throw new Error('Expected committed runtime failure');
            },
            (error: unknown) => error
        );
        expect(failure).toMatchObject({ name: 'AppActionCommittedError' });
        if (!(failure instanceof Error) || !(failure.cause instanceof AggregateError)) {
            throw new TypeError('Expected an aggregate post-commit failure');
        }
        expect(failure.cause.errors).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    name: 'RuntimeDeviceDeltaPostCommitError',
                    outcome: {
                        acceptance: 'rejected',
                        application: 'not-applied',
                        reason: 'Live source strip does not match the compiled device-chain delta during playback. Stop playback and retry to rebuild the track strip from the project.',
                    },
                }),
            ])
        );
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['fermenter', 'yeast']);
        expect(readAudioEngine().getTrackStrip(track.id)?.deviceNodes[0]?.parameterIds).toEqual(['foreign-parameter']);
    });
});

function seedSparseFermenterTrack(warm: boolean) {
    const track = createTrack({ id: 'midi', name: 'MIDI', kind: 'midi', withoutDefaultDevice: true });
    const instrument: Device = {
        id: 'fermenter',
        name: 'Fermenter',
        type: 'fermenter',
        bypassed: false,
        parameterValues: {},
    };
    track.devices = [instrument];
    trackStore.set({ tracks: [track], selectedTrackId: track.id });
    flushAutomergeStorageWrites();
    if (warm) {
        const projected = projectTrackToLiveStrip({ trackId: track.id });
        if (projected?.acceptance !== 'accepted' || projected.application !== 'applied') {
            throw new Error(`Expected warm Fermenter strip initialization, got ${JSON.stringify(projected)}`);
        }
    }
    const strip = readAudioEngine().getTrackStrip(track.id);
    const node = strip?.deviceNodes[0];
    if (warm && (!strip || !node)) {
        throw new Error('Expected the projected Fermenter loading node');
    }

    trackStore.set({
        tracks: [{ ...currentTrack(), devices: [{ ...instrument, parameterValues: { ampAttack: 0.003 } }] }],
        selectedTrackId: track.id,
    });
    flushAutomergeStorageWrites();
    if (!warm && readAudioEngine().getTrackStrip(track.id) !== undefined) {
        throw new Error('Expected cold Fermenter track to have no live strip');
    }
    clearUndoHistory();
    removed.mockClear();
    vi.mocked(mirrorDeviceChainDelta).mockClear();
    return { track, strip, node };
}

function expectSparseFermenterProject(effectType?: string): void {
    const expectedDevices = [{ id: 'fermenter', type: 'fermenter' }];
    if (effectType !== undefined) {
        expectedDevices.push({ id: 'effect', type: effectType });
    }
    const committed = getCrdtDoc<{ tracks?: { tracks: Track[] } }>('root')?.tracks?.tracks.find(
        (track) => track.id === 'midi'
    );
    for (const track of [committed, currentTrack()]) {
        expect(track?.devices.map(({ id, type }) => ({ id, type }))).toEqual(expectedDevices);
        expect(track?.devices[0]?.parameterValues).toEqual({ ampAttack: 0.003 });
    }
}

describe.each(['builtin-chorus', 'builtin-phaser'])('%s after a sparse Fermenter loading node', (effectType) => {
    it.each([false, true])(
        'inserts the effect with live strip %s and restores the path through Undo and Redo',
        async (warm) => {
            const before = seedSparseFermenterTrack(warm);
            expectSparseFermenterProject();
            await expect(
                executeAppAction({
                    type: 'addDevice',
                    payload: { trackId: before.track.id, deviceId: 'effect', deviceType: effectType },
                })
            ).resolves.toBeUndefined();
            const strip = readAudioEngine().getTrackStrip(before.track.id);
            const instrument = strip?.deviceNodes[0];
            if (!strip || !instrument) {
                throw new Error('Expected the retained Fermenter loading node and strip');
            }
            expect(before.strip).toBe(warm ? strip : undefined);
            expect(before.node).toBe(warm ? instrument : undefined);
            expect(instrument.type).toBe('fermenter');
            if (!instrument.parameterIds) {
                throw new Error('Expected Fermenter runtime parameter IDs');
            }
            const parameterIds = [...instrument.parameterIds];
            const declaredParameterIds = FERMENTER_DESCRIPTOR.parameters
                .map(({ id }) => id)
                .sort((left, right) => left.localeCompare(right));
            expect(parameterIds).toEqual(declaredParameterIds);

            const expectInsertedPath = () => {
                expectSparseFermenterProject(effectType);
                expect(readAudioEngine().getTrackStrip(before.track.id)).toBe(strip);
                expect(liveIds()).toEqual(['fermenter', 'effect']);
                expect(strip.deviceNodes[0]).toBe(instrument);
                expect(instrument.parameterIds).toEqual(parameterIds);
                const effect = strip.deviceNodes[1];
                if (!effect) {
                    throw new Error('Expected the constructed modulation effect');
                }
                expect(effect.type).toBe(effectType);
                expect(audio.edges.get(strip.gainNode)).toEqual(new Set([instrument.inputNode]));
                expect(audio.edges.get(instrument.outputNode)).toEqual(new Set([effect.inputNode]));
                expect(audio.edges.get(effect.outputNode)).toEqual(new Set([strip.preFaderTap]));
                return effect;
            };
            const inserted = expectInsertedPath();

            await undo();
            expectSparseFermenterProject();
            expect(readAudioEngine().getTrackStrip(before.track.id)).toBe(strip);
            expect(strip.deviceNodes).toEqual([instrument]);
            expect(instrument.parameterIds).toEqual(parameterIds);
            expect(audio.edges.get(strip.gainNode)).toEqual(new Set([instrument.inputNode]));
            expect(audio.edges.get(instrument.outputNode)).toEqual(new Set([strip.preFaderTap]));
            expect(audio.edges.get(inserted.outputNode)).toEqual(new Set());

            await redo();
            expectInsertedPath();
        }
    );
});

describe('modulation insertion source authority', () => {
    it('commits Phaser but rejects its runtime insertion when Fermenter parameter IDs diverge', async () => {
        const { track, strip, node } = seedSparseFermenterTrack(true);
        if (!strip || !node) {
            throw new Error('Expected the projected Fermenter loading node');
        }
        node.parameterIds = ['foreign-parameter'];
        transportStore.set({ ...defaultTransportState, isPlaying: true });
        const failure: unknown = await executeAppAction({
            type: 'addDevice',
            payload: { trackId: track.id, deviceId: 'effect', deviceType: 'builtin-phaser' },
        }).then(
            () => {
                throw new Error('Expected committed runtime failure');
            },
            (error: unknown) => error
        );
        expect(failure).toMatchObject({ name: 'AppActionCommittedError' });
        if (!(failure instanceof Error) || !(failure.cause instanceof AggregateError)) {
            throw new TypeError('Expected an aggregate post-commit failure');
        }
        expect(failure.cause.errors).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    name: 'RuntimeDeviceDeltaPostCommitError',
                    outcome: {
                        acceptance: 'rejected',
                        application: 'not-applied',
                        reason: 'Live source strip does not match the compiled device-chain delta during playback. Stop playback and retry to rebuild the track strip from the project.',
                    },
                }),
            ])
        );
        expectSparseFermenterProject('builtin-phaser');
        expect(readAudioEngine().getTrackStrip(track.id)).toBe(strip);
        expect(strip.deviceNodes).toEqual([node]);
        expect(node.parameterIds).toEqual(['foreign-parameter']);
        expect(audio.edges.get(strip.gainNode)).toEqual(new Set([node.inputNode]));
        expect(audio.edges.get(node.outputNode)).toEqual(new Set([strip.preFaderTap]));
        expect(mirrorDeviceChainDelta).not.toHaveBeenCalled();
    });
});

function seedYeastTrack(warm: boolean): { track: Track; yeast: Device } {
    const track = createTrack({ id: 'midi', name: 'MIDI', kind: 'midi', withoutDefaultDevice: true });
    const synth: Device = {
        id: 'synth',
        name: 'Synth',
        type: 'builtin-synth',
        bypassed: false,
        parameterValues: {},
    };
    track.devices = warm ? [synth, eq('eq')] : [synth];
    trackStore.set({ tracks: [track], selectedTrackId: track.id });
    flushAutomergeStorageWrites();
    if (warm) {
        const projected = projectTrackToLiveStrip({ trackId: track.id });
        if (projected?.acceptance !== 'accepted' || projected.application !== 'applied') {
            throw new Error(`Expected warm MIDI strip initialization, got ${JSON.stringify(projected)}`);
        }
        if (liveIds().join(',') !== 'eq') {
            throw new Error(`Expected warm MIDI strip to contain only eq, got ${liveIds().join(',')}`);
        }
    } else if (readAudioEngine().getTrackStrip(track.id) !== undefined) {
        throw new Error('Expected cold MIDI track to have no live strip');
    }
    clearUndoHistory();
    removed.mockClear();
    vi.mocked(mirrorDeviceChainDelta).mockClear();
    const yeast: Device = {
        id: 'yeast',
        name: 'Yeast',
        type: 'yeast',
        bypassed: false,
        parameterValues: { chance: 0.75 },
        deviceState: { version: 1, data: { preset: 'custom-yeast' } },
    };
    return { track: structuredClone(currentTrack()), yeast };
}

describe('Yeast project-only mutations through registered actions', () => {
    it.each([false, true])(
        'adds, removes, undoes, and redoes Yeast on a MIDI track with live strip %s',
        async (warm) => {
            const { track, yeast } = seedYeastTrack(warm);
            const expectedWebAudio = runtimeGraphTopology.createWebAudioNode(track);
            const expectedLiveIds = warm ? ['eq'] : [];
            const expectedProjectIds = warm ? ['synth', 'eq'] : ['synth'];

            await expect(
                executeAppAction({
                    type: 'addDevice',
                    payload: { trackId: track.id, deviceId: yeast.id, deviceType: 'yeast' },
                })
            ).resolves.toBeUndefined();
            expect(currentTrack().devices.map((device) => device.id)).toEqual([...expectedProjectIds, 'yeast']);
            expect(runtimeGraphTopology.createWebAudioNode(currentTrack())).toEqual(expectedWebAudio);
            expect(liveIds()).toEqual(expectedLiveIds);
            expect(
                vi
                    .mocked(mirrorDeviceChainDelta)
                    .mock.calls.at(-1)?.[0]
                    .after.devices.map((device) => device.id)
            ).toEqual([...expectedProjectIds, 'yeast']);

            await undo();
            expect(currentTrack().devices.map((device) => device.id)).toEqual(expectedProjectIds);
            expect(liveIds()).toEqual(expectedLiveIds);

            await redo();
            expect(currentTrack().devices.map((device) => device.id)).toEqual([...expectedProjectIds, 'yeast']);
            expect(liveIds()).toEqual(expectedLiveIds);

            const current = currentTrack();
            trackStore.set({
                tracks: [
                    {
                        ...current,
                        devices: current.devices.map((device) =>
                            device.id === 'yeast' ? { ...device, deviceState: yeast.deviceState } : device
                        ),
                    },
                ],
                selectedTrackId: current.id,
            });
            flushAutomergeStorageWrites();
            vi.mocked(mirrorDeviceChainDelta).mockClear();

            await expect(
                executeAppAction({ type: 'removeDevice', payload: { deviceId: 'yeast' } })
            ).resolves.toBeUndefined();
            expect(currentTrack().devices.map((device) => device.id)).toEqual(expectedProjectIds);
            expect(liveIds()).toEqual(expectedLiveIds);
            expect(
                vi
                    .mocked(mirrorDeviceChainDelta)
                    .mock.calls.at(-1)?.[0]
                    .after.devices.map((device) => device.id)
            ).toEqual(expectedProjectIds);

            await undo();
            expect(currentTrack().devices.map((device) => device.id)).toEqual([...expectedProjectIds, 'yeast']);
            expect(currentTrack().devices.find((device) => device.id === 'yeast')?.deviceState).toEqual(
                yeast.deviceState
            );
            expect(liveIds()).toEqual(expectedLiveIds);

            await redo();
            expect(currentTrack().devices.map((device) => device.id)).toEqual(expectedProjectIds);
            expect(liveIds()).toEqual(expectedLiveIds);
        }
    );

    it('reorders Yeast and reorders a non-Yeast device past Yeast with Undo and Redo', async () => {
        const { track } = seedYeastTrack(true);
        await expect(
            executeAppAction({
                type: 'addDevice',
                payload: { trackId: track.id, deviceId: 'yeast', deviceType: 'yeast' },
            })
        ).resolves.toBeUndefined();
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['synth', 'eq', 'yeast']);
        clearUndoHistory();
        vi.mocked(mirrorDeviceChainDelta).mockClear();

        const moveYeast = compileReorderDevicesAction(track.id, 'yeast', 'synth');
        if (!moveYeast) {
            throw new Error('Expected a legal reorder moving Yeast');
        }
        await expect(executeAppAction(moveYeast)).resolves.toBeUndefined();
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['yeast', 'synth', 'eq']);
        expect(liveIds()).toEqual(['eq']);
        expect(
            vi
                .mocked(mirrorDeviceChainDelta)
                .mock.calls.at(-1)?.[0]
                .after.devices.map((device) => device.id)
        ).toEqual(['yeast', 'synth', 'eq']);

        await undo();
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['synth', 'eq', 'yeast']);
        await redo();
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['yeast', 'synth', 'eq']);

        const moveEqPastYeast = compileReorderDevicesAction(track.id, 'eq', 'yeast');
        if (!moveEqPastYeast) {
            throw new Error('Expected a legal reorder moving EQ past Yeast');
        }
        await expect(executeAppAction(moveEqPastYeast)).resolves.toBeUndefined();
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['eq', 'yeast', 'synth']);
        expect(liveIds()).toEqual(['eq']);
        await undo();
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['yeast', 'synth', 'eq']);
        await redo();
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['eq', 'yeast', 'synth']);

        const moveSynthToStart = compileReorderDevicesAction(track.id, 'synth', 'eq');
        if (!moveSynthToStart) {
            throw new Error('Expected a legal reorder moving Synth past Yeast');
        }
        await expect(executeAppAction(moveSynthToStart)).resolves.toBeUndefined();
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['synth', 'eq', 'yeast']);
        await undo();
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['eq', 'yeast', 'synth']);
    });

    it('rejects Yeast add/remove when the live strip diverges and keeps Web Audio mismatches strict', async () => {
        const { track } = seedYeastTrack(true);
        const node = readAudioEngine().getTrackStrip(track.id)?.deviceNodes[0];
        if (!node) {
            throw new Error('Expected initialized EQ node');
        }
        node.parameterIds = ['foreign-parameter'];
        transportStore.set({ ...defaultTransportState, isPlaying: true });

        const addFailure: unknown = await executeAppAction({
            type: 'addDevice',
            payload: { trackId: track.id, deviceId: 'yeast', deviceType: 'yeast' },
        }).then(
            () => {
                throw new Error('Expected committed runtime failure on add');
            },
            (error: unknown) => error
        );
        expect(addFailure).toMatchObject({ name: 'AppActionCommittedError' });
        if (!(addFailure instanceof Error) || !(addFailure.cause instanceof AggregateError)) {
            throw new TypeError('Expected aggregate post-commit failure on add');
        }
        expect(addFailure.cause.errors).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    name: 'RuntimeDeviceDeltaPostCommitError',
                    outcome: {
                        acceptance: 'rejected',
                        application: 'not-applied',
                        reason: 'Live source strip does not match the compiled device-chain delta during playback. Stop playback and retry to rebuild the track strip from the project.',
                    },
                }),
            ])
        );
        expect(mirrorDeviceChainDelta).not.toHaveBeenCalled();

        const removeFailure: unknown = await executeAppAction({
            type: 'removeDevice',
            payload: { deviceId: 'yeast' },
        }).then(
            () => {
                throw new Error('Expected committed runtime failure on remove');
            },
            (error: unknown) => error
        );
        expect(removeFailure).toMatchObject({ name: 'AppActionCommittedError' });
        if (!(removeFailure instanceof Error) || !(removeFailure.cause instanceof AggregateError)) {
            throw new TypeError('Expected aggregate post-commit failure on remove');
        }
        expect(removeFailure.cause.errors).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    message: expect.stringContaining(
                        'Live source strip does not match the compiled device-chain delta during playback. Stop playback and retry to rebuild the track strip from the project.'
                    ),
                    cause: expect.objectContaining({
                        message:
                            'Live source strip does not match the compiled device-chain delta during playback. Stop playback and retry to rebuild the track strip from the project.',
                    }),
                }),
            ])
        );
        expect(mirrorDeviceChainDelta).not.toHaveBeenCalled();

        const mismatchDelta = {
            schemaVersion: 1,
            command: 'replace-track-device-chain' as const,
            correlation: {
                appRevision: readAudioEngine().getRuntimeGraphRevision(),
                projectRevision: captureProjectRevision(),
            },
            operation: 'remove-device' as const,
            before: runtimeGraphTopology.createWebAudioNode(currentTrack()),
            after: runtimeGraphTopology.createWebAudioNode(currentTrack()),
            parameters: [],
        };
        expect(readAudioEngine().applyRuntimeGraphDelta(mismatchDelta)).toMatchObject({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: expect.stringContaining('does not match'),
        });
    });
});
