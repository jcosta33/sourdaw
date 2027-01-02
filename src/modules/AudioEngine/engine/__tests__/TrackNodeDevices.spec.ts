import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { createMockAudioContext, createMockAudioNode } from '#/helpers/__tests__/audioContext.mock';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { isFaustModule as matchesFaustModule } from '#/modules/PluginHost/useCases';

import { type BuiltinDeviceNode, type SendNode } from '../../models/AudioEngineState';
import { createEngineDeviceCollaborators } from '../../repositories/webAudioEngine/createEngineDeviceCollaborators';
import {
    deviceParameterRuntimeWriteOwners,
    deviceParameterRuntimeWriteSequences,
} from '../../stores/deviceParameterRuntimeWriteOwners';
import { configureAudioDeviceRuntimeSink } from '../../useCases/configureAudioDeviceRuntimeSink';
import { captureDeviceParameterRuntimeWriteAuthority } from '../../useCases/deviceControls/captureDeviceParameterRuntimeWriteAuthority';
import { withDeviceParameterRuntimeWriteOwner } from '../../useCases/deviceControls/withDeviceParameterRuntimeWriteOwner';
import { engineDeviceCollaborators } from '../../useCases/engineDeviceCollaborators';
import { createDeviceReadinessDiagnostics, type DeviceContentLoadOutcome } from '../deviceReadinessDiagnostics';
import { RuntimeGraphMutationFailure, RuntimeGraphMutationRejected, TrackNode, type TrackNodeDeps } from '../TrackNode';

import type { RuntimeGraphDeltaDevice, RuntimeGraphDeviceChainDelta } from '../../models/RuntimeGraphDelta';

const mocks = vi.hoisted(() => ({
    hasSharedArrayBuffer: vi.fn(() => true),
    findReleasedWasmDescriptor: vi.fn(),
    loggerDebug: vi.fn(),
    setPluginParameter: vi.fn<(input: unknown) => Promise<void>>(() => Promise.resolve()),
    setPluginBypass: vi.fn<(input: unknown) => Promise<void>>(() => Promise.resolve()),
}));

vi.mock('#/utils/capabilities', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/utils/capabilities')>()),
    hasSharedArrayBuffer: mocks.hasSharedArrayBuffer,
}));

vi.mock('../wasmDeviceRegistry', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../wasmDeviceRegistry')>()),
    findReleasedWasmDescriptor: mocks.findReleasedWasmDescriptor,
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { debug: mocks.loggerDebug, warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

// A hosted external plugin reaches its native instance only through this IPC.
vi.mock('#/modules/PluginHost/useCases', () => ({
    captureExternalPluginAttachment: () => null,
    setPluginParameter: mocks.setPluginParameter,
    setPluginBypass: mocks.setPluginBypass,
    // The wasm device registry and the Faust device resolver read the barrel's
    // Faust half at module scope; no device under test is a Faust module, so it
    // answers "not one of mine" and its builders are never reached.
    isFaustModule: () => false,
    getFaustModuleLatencyMs: () => 0,
    compileFaustDSP: () => Promise.reject(new Error('unexpected Faust compile')),
    createFaustNode: () => Promise.reject(new Error('unexpected Faust node')),
}));

type MockContext = ReturnType<typeof createMockAudioContext>;
type WorkletParamStub = { setTargetAtTime: ReturnType<typeof vi.fn> };

const workletInstances: Array<{
    processorName: string | undefined;
    port: { postMessage: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
    parameters: Map<string, WorkletParamStub>;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
}> = [];

class FakeAudioWorkletNode {
    port = { postMessage: vi.fn(), close: vi.fn(), onmessage: null };
    parameters = new Map<string, WorkletParamStub>([
        ['threshold', { setTargetAtTime: vi.fn() }],
        ['attack', { setTargetAtTime: vi.fn() }],
        ['release', { setTargetAtTime: vi.fn() }],
    ]);
    connect = vi.fn();
    disconnect = vi.fn();
    processorName: string | undefined;

    constructor(_context?: unknown, processorName?: string) {
        this.processorName = processorName;
        workletInstances.push(this);
    }
}

function makeDeps(ctx: MockContext, overrides?: Partial<TrackNodeDeps>): TrackNodeDeps {
    const slot = createEngineDeviceCollaborators(matchesFaustModule);
    slot.setUseCaseCollaborators(engineDeviceCollaborators);
    return {
        context: ctx as unknown as AudioContext,
        masterGainNode: ctx.createGain() as unknown as GainNode,
        getBusGainNode: vi.fn(() => undefined),
        getTrackGainNode: vi.fn(() => undefined),
        getSendsForTrack: vi.fn(() => []),
        pendingDevicePromises: new Set(),
        readinessDiagnostics: createDeviceReadinessDiagnostics(),
        collaborators: slot.collaborators,
        ...overrides,
    };
}

function pushControllerDevice(
    track: TrackNode,
    overrides?: Partial<BuiltinDeviceNode>
): { node: ReturnType<typeof createMockAudioNode<'gain'>>; controller: NonNullable<BuiltinDeviceNode['controller']> } {
    const node = createMockAudioNode('gain');
    const controller = {
        setParam: vi.fn(),
        setPatch: vi.fn(),
        scheduleParam: vi.fn(),
        keyOn: vi.fn(),
        keyOff: vi.fn(),
        setBypass: vi.fn(),
        destroy: vi.fn(),
    };
    track.strip.deviceNodes.push({
        deviceId: 'dev-1',
        type: 'test-device',
        nodes: [node],
        inputNode: node,
        outputNode: node,
        controller,
        ...overrides,
    });
    return { node, controller };
}

function installDeferredWasmDevice({
    deviceId = 'wasm-1',
    deviceType = 'levain',
    controller,
    beforeLoaded,
    requiresContent = true,
}: {
    deviceId?: string;
    deviceType?: string;
    controller?: BuiltinDeviceNode['controller'];
    beforeLoaded?: (finalDn: BuiltinDeviceNode) => void;
    requiresContent?: boolean;
} = {}) {
    type DeferredGeneration = {
        load: PromiseWithResolvers<void>;
        onLoaded: (finalDn: BuiltinDeviceNode) => void;
        onContentLoadSettled?: (outcome: DeviceContentLoadOutcome) => void;
        onContentProgress?: (epoch: number, progress: number | { type: 'activity' }) => void;
        onRuntimeFailure?: (failedDn: BuiltinDeviceNode, replacementDn: BuiltinDeviceNode) => boolean;
        onRuntimeRecovery?: (replacementDn: BuiltinDeviceNode) => void;
        placeholder: BuiltinDeviceNode;
        signal?: AbortSignal;
        trackId?: string;
        deviceId: string;
        deviceType: string;
        parameterIds: readonly string[];
    };
    const generations: DeferredGeneration[] = [];
    const getGeneration = (index = generations.length - 1): DeferredGeneration => {
        const generation = generations[index];
        if (!generation) {
            throw new Error(`expected deferred device generation ${index}`);
        }
        return generation;
    };
    mocks.findReleasedWasmDescriptor.mockImplementation((requestedDeviceType: string) => {
        if (requestedDeviceType !== deviceType) {
            return undefined;
        }
        return {
            requiresContent,
            matches: () => true,
            create: (deps: {
                onLoaded: (finalDn: BuiltinDeviceNode) => void;
                onContentLoadSettled?: (outcome: DeviceContentLoadOutcome) => void;
                onContentProgress?: (epoch: number, progress: number | { type: 'activity' }) => void;
                onRuntimeFailure?: (failedDn: BuiltinDeviceNode, replacementDn: BuiltinDeviceNode) => boolean;
                onRuntimeRecovery?: (replacementDn: BuiltinDeviceNode) => void;
                signal?: AbortSignal;
                trackId?: string;
                deviceId: string;
                deviceType: string;
                parameterIds?: readonly string[];
            }) => {
                const placeholderNode = createMockAudioNode('gain');
                const placeholder: BuiltinDeviceNode = {
                    deviceId,
                    type: deviceType,
                    nodes: [placeholderNode],
                    inputNode: placeholderNode,
                    outputNode: placeholderNode,
                    controller,
                };
                const load = Promise.withResolvers<void>();
                generations.push({
                    load,
                    onLoaded: deps.onLoaded,
                    onContentLoadSettled: deps.onContentLoadSettled,
                    onContentProgress: deps.onContentProgress,
                    onRuntimeFailure: deps.onRuntimeFailure,
                    onRuntimeRecovery: deps.onRuntimeRecovery,
                    placeholder,
                    signal: deps.signal,
                    trackId: deps.trackId,
                    deviceId: deps.deviceId,
                    deviceType: deps.deviceType,
                    parameterIds: deps.parameterIds ?? [],
                });
                return { placeholder, loadPromise: load.promise };
            },
        };
    });
    return {
        get generationCount(): number {
            return generations.length;
        },
        get placeholder(): BuiltinDeviceNode {
            return getGeneration().placeholder;
        },
        get signal(): AbortSignal | undefined {
            return getGeneration().signal;
        },
        controlTarget(generationIndex?: number): {
            trackId?: string;
            deviceId: string;
            deviceType: string;
            parameterIds: readonly string[];
        } {
            const generation = getGeneration(generationIndex);
            return {
                trackId: generation.trackId,
                deviceId: generation.deviceId,
                deviceType: generation.deviceType,
                parameterIds: generation.parameterIds,
            };
        },
        resolve(finalDn: BuiltinDeviceNode, generationIndex?: number): void {
            const generation = getGeneration(generationIndex);
            beforeLoaded?.(finalDn);
            generation.onLoaded(finalDn);
        },
        fail(finalDn: BuiltinDeviceNode, generationIndex?: number): void {
            const generation = getGeneration(generationIndex);
            if (!generation.onRuntimeFailure) {
                throw new Error('expected the deferred descriptor to capture onRuntimeFailure');
            }
            const replaced = generation.onRuntimeFailure(finalDn, generation.placeholder);
            if (replaced) {
                generation.onRuntimeRecovery?.(generation.placeholder);
            }
        },
        settle(generationIndex?: number): void {
            getGeneration(generationIndex).load.resolve();
        },
        progress(epoch: number, progress: number | { type: 'activity' }, generationIndex?: number): void {
            const callback = getGeneration(generationIndex).onContentProgress;
            if (!callback) {
                throw new Error('expected content progress callback');
            }
            callback(epoch, progress);
        },
        settleContent(outcome: DeviceContentLoadOutcome, generationIndex?: number): void {
            const generation = getGeneration(generationIndex);
            if (!generation.onContentLoadSettled) {
                throw new Error('expected the deferred descriptor to capture onContentLoadSettled');
            }
            generation.onContentLoadSettled(outcome);
        },
    };
}

function createLoadedDevice(deviceId = 'wasm-1') {
    const node = createMockAudioNode('gain');
    const controller = { setParam: vi.fn(), setBypass: vi.fn(), destroy: vi.fn() };
    const dispose = vi.fn();
    const device: BuiltinDeviceNode = {
        deviceId,
        type: 'levain',
        nodes: [node],
        inputNode: node,
        outputNode: node,
        controller,
        dispose,
    };
    return { device, node, controller, dispose };
}

function captureFailure(effect: () => void): unknown {
    try {
        effect();
    } catch (error) {
        return error;
    }
    throw new Error('expected a disposal failure');
}

describe('TrackNode — metering, devices, sends, and teardown', () => {
    let ctx: MockContext;

    beforeEach(() => {
        vi.clearAllMocks();
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        workletInstances.length = 0;
        mocks.hasSharedArrayBuffer.mockReturnValue(true);
        mocks.findReleasedWasmDescriptor.mockReturnValue(undefined);
        mocks.setPluginParameter.mockReset();
        mocks.setPluginParameter.mockResolvedValue(undefined);
        mocks.setPluginBypass.mockReset();
        mocks.setPluginBypass.mockResolvedValue(undefined);
        vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode);
        vi.stubGlobal(
            'SharedArrayBuffer',
            class extends ArrayBuffer {
                constructor(length: number) {
                    super(length);
                }
            }
        );
        ctx = createMockAudioContext();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    describe('getPeakLevel', () => {
        it('reads and resets the SAB meter slot', () => {
            const track = new TrackNode('t1', makeDeps(ctx));
            expect(track.strip.meterNode).not.toBeNull();

            track.strip.meterBuffer[0] = 0.5;

            expect(track.getPeakLevel()).toBe(0.5);
            // Read-and-reset: the slot is consumed.
            expect(track.strip.meterBuffer[0]).toBe(0);
            expect(track.getPeakLevel()).toBe(0);
        });

        it('falls back to per-channel analyser peaks when SharedArrayBuffer is unavailable', () => {
            mocks.hasSharedArrayBuffer.mockReturnValue(false);
            const track = new TrackNode('t1', makeDeps(ctx));

            expect(track.strip.meterNode).toBeNull();
            // Without the meter worklet the pan node feeds panLawGain, which feeds the strip analyser.
            expect(
                (track.strip.panNode as unknown as ReturnType<typeof createMockAudioNode<'stereo-panner'>>).connect
            ).toHaveBeenCalledWith(track.strip.panLawGain);
            expect(
                (track.strip.panLawGain as unknown as ReturnType<typeof createMockAudioNode<'gain'>>).connect
            ).toHaveBeenCalledWith(track.strip.analyserNode);
            // Creation order: the strip analyser, then the two fallback channel
            // analysers (#5035: one per channel, so no mono down-mix).
            const [, leftAnalyser, rightAnalyser] = ctx.createAnalyser.mock.results.map((result) => result.value);
            leftAnalyser.getFloatTimeDomainData.mockImplementation((buffer: Float32Array) => {
                buffer.fill(0);
                buffer[0] = 0.3;
                buffer[5] = -0.7;
            });
            rightAnalyser.getFloatTimeDomainData.mockImplementation((buffer: Float32Array) => {
                buffer.fill(0);
                buffer[0] = 0.4;
            });

            // The louder channel's peak, not the average of the two.
            expect(track.getPeakLevel()).toBeCloseTo(0.7, 6);
        });
    });

    describe('device parameter routing', () => {
        it('updatePatch forwards to controllers that support patches and ignores those that do not', () => {
            const track = new TrackNode('t1', makeDeps(ctx));
            const { controller } = pushControllerDevice(track);

            track.updatePatch('dev-1', { osc: 'saw' });
            expect(controller.setPatch).toHaveBeenCalledWith({ osc: 'saw' });

            track.strip.deviceNodes[0]!.controller = { setParam: vi.fn() };
            expect(() => track.updatePatch('dev-1', { osc: 'square' })).not.toThrow();
            expect(() => track.updatePatch('ghost', {})).not.toThrow();
        });

        it('scheduleParam prefers a native scheduleParam and falls back to a sample-frame hint', () => {
            const track = new TrackNode('t1', makeDeps(ctx));
            const { controller } = pushControllerDevice(track);

            track.scheduleParam('dev-1', 'cutoff', 0.4, 1.5);
            expect(controller.scheduleParam).toHaveBeenCalledWith('cutoff', 0.4, 1.5);
            expect(controller.setParam).not.toHaveBeenCalled();

            // MessagePort devices schedule via setParam's sample-frame third arg.
            const setParam = vi.fn();
            track.strip.deviceNodes[0]!.controller = { setParam };
            track.scheduleParam('dev-1', 'cutoff', 0.4, 1.5);
            // 1.5s at the 48 kHz mock context = frame 72000.
            expect(setParam).toHaveBeenCalledWith('cutoff', 0.4, 72_000);
        });

        it('routes key events to the device controller and tolerates devices without key handlers', () => {
            const track = new TrackNode('t1', makeDeps(ctx));
            const { controller } = pushControllerDevice(track);

            track.scheduleDeviceKeyOn('dev-1', 64, 100, 0.25);
            expect(controller.keyOn).toHaveBeenCalledWith(0, 64, 100, 0.25);

            track.scheduleDeviceKeyOff('dev-1', 64, 0, 0.75);
            expect(controller.keyOff).toHaveBeenCalledWith(0, 64, 0, 0.75);

            track.strip.deviceNodes[0]!.controller = { setParam: vi.fn() };
            expect(() => track.scheduleDeviceKeyOn('dev-1', 64, 100)).not.toThrow();
            expect(() => track.scheduleDeviceKeyOff('ghost', 64, 0)).not.toThrow();
        });
    });

    describe('removeDevice', () => {
        it('destroys the controller, disconnects its nodes, and rewires the chain', () => {
            const onDeviceRemoved = vi.fn();
            const track = new TrackNode('t1', makeDeps(ctx, { onDeviceRemoved }));
            const { node, controller } = pushControllerDevice(track);
            track.rebuildChain();
            const gainNode = track.strip.gainNode as unknown as ReturnType<typeof createMockAudioNode<'gain'>>;
            gainNode.connect.mockClear();

            track.removeDevice('dev-1');

            expect(controller.destroy).toHaveBeenCalledTimes(1);
            expect(node.disconnect).toHaveBeenCalled();
            expect(track.strip.deviceNodes).toHaveLength(0);
            expect(onDeviceRemoved).toHaveBeenCalledWith('t1', expect.objectContaining({ deviceId: 'dev-1' }));
            // With no devices the dry path reconnects gain → preFaderTap.
            expect(gainNode.connect).toHaveBeenCalledWith(track.strip.preFaderTap);
        });

        it('reports needs-reconcile truth when removal changed the live strip before rebuild failure', () => {
            const onDeviceRemoved = vi.fn();
            const track = new TrackNode('t1', makeDeps(ctx, { onDeviceRemoved }));
            const { node, controller } = pushControllerDevice(track);
            vi.spyOn(track, 'rebuildChain').mockImplementationOnce(() => {
                throw new Error('removal graph rebuild failed');
            });

            let failure: unknown;
            try {
                track.removeDevice('dev-1');
            } catch (error) {
                failure = error;
            }

            expect(failure).toBeInstanceOf(RuntimeGraphMutationFailure);
            if (!(failure instanceof RuntimeGraphMutationFailure)) {
                throw new TypeError('Expected a runtime graph mutation failure');
            }
            expect(failure.mutation).toMatchObject({
                application: 'needs-reconcile',
                reason: expect.stringContaining('removed'),
            });
            expect(track.strip.deviceNodes).toHaveLength(0);
            expect(onDeviceRemoved).toHaveBeenCalledWith('t1', expect.objectContaining({ deviceId: 'dev-1' }));
            expect(controller.destroy).toHaveBeenCalledTimes(1);
            expect(node.disconnect).toHaveBeenCalled();
        });

        it('uses dispose for factory devices without a controller and ignores unknown ids', () => {
            const track = new TrackNode('t1', makeDeps(ctx));
            const node = createMockAudioNode('gain');
            const dispose = vi.fn();
            track.strip.deviceNodes.push({
                deviceId: 'dev-raw',
                type: 'builtin-gain',
                nodes: [node],
                inputNode: node,
                outputNode: node,
                dispose,
            });

            track.removeDevice('dev-raw');
            expect(dispose).toHaveBeenCalledTimes(1);
            expect(track.strip.deviceNodes).toHaveLength(0);

            expect(() => track.removeDevice('ghost')).not.toThrow();
        });

        it.each(['builtin-autopan', 'builtin-chorus', 'builtin-flanger', 'builtin-phaser', 'builtin-tremolo'])(
            'stops sources and disconnects each %s graph node exactly once',
            (deviceType) => {
                const track = new TrackNode('t1', makeDeps(ctx));
                track.addDevice('modulation-1', deviceType);
                const device = track.strip.deviceNodes[0];
                if (!device) {
                    throw new Error(`Expected ${deviceType} to be published`);
                }
                const oscillators = device.nodes.filter((node) => typeof Reflect.get(node, 'stop') === 'function');
                for (const node of device.nodes) {
                    vi.mocked(node.disconnect).mockClear();
                }

                track.removeDevice('modulation-1');

                expect(oscillators.length).toBeGreaterThan(0);
                for (const oscillator of oscillators) {
                    expect(Reflect.get(oscillator, 'stop')).toHaveBeenCalledTimes(1);
                }
                for (const node of device.nodes) {
                    expect(node.disconnect).toHaveBeenCalledTimes(1);
                }
            }
        );
    });

    describe('applyDeviceChain device-chain projection', () => {
        function topologyDevice(id: string, type: string): RuntimeGraphDeltaDevice {
            return { id, type, parameterIds: [] };
        }

        function chainDelta(
            operation: 'reorder-device' | 'replace-device-chain',
            before: readonly RuntimeGraphDeltaDevice[],
            after: readonly RuntimeGraphDeltaDevice[]
        ): RuntimeGraphDeviceChainDelta {
            return {
                schemaVersion: 1,
                command: 'replace-track-device-chain',
                correlation: { appRevision: 0, projectRevision: 'projection-probe' },
                operation,
                before: { id: 't1', kind: 'midi', devices: before },
                after: { id: 't1', kind: 'midi', devices: after },
                parameters: [],
            };
        }

        it('reorders only the live persistent slots of a full chain holding a scheduled Synth', () => {
            const track = new TrackNode('t1', makeDeps(ctx));
            track.addDevice('eq', 'builtin-eq');
            track.addDevice('comp', 'builtin-compressor');
            const [eqNode, compNode] = track.strip.deviceNodes;
            if (!eqNode || !compNode) {
                throw new Error('Expected both persistent effect nodes before reorder');
            }
            // The compiler ships complete project chains; the scheduled Synth
            // has no Web Audio slot, so only the effects own live nodes.
            const before = [
                topologyDevice('synth', 'builtin-synth'),
                topologyDevice('eq', 'builtin-eq'),
                topologyDevice('comp', 'builtin-compressor'),
            ];
            const after = [
                topologyDevice('synth', 'builtin-synth'),
                topologyDevice('comp', 'builtin-compressor'),
                topologyDevice('eq', 'builtin-eq'),
            ];

            expect(track.applyDeviceChain(chainDelta('reorder-device', before, after))).toBe(true);

            expect(track.strip.deviceNodes).toEqual([compNode, eqNode]);
            expect(track.strip.deviceNodes.map((device) => device.deviceId)).toEqual(['comp', 'eq']);
        });

        it.each(['builtin-synth', 'builtin-drum-kit'])(
            'builds only the persistent slots of a mixed %s replacement chain in the requested order',
            (instrumentType) => {
                const track = new TrackNode('t1', makeDeps(ctx));
                track.addDevice('eq', 'builtin-eq');
                track.addDevice('comp', 'builtin-compressor');
                const [oldEq, oldComp] = track.strip.deviceNodes;
                const before = [
                    topologyDevice('synth', instrumentType),
                    topologyDevice('eq', 'builtin-eq'),
                    topologyDevice('comp', 'builtin-compressor'),
                ];
                const after = [
                    topologyDevice('synth', instrumentType),
                    topologyDevice('replacement-eq', 'builtin-eq'),
                    topologyDevice('replacement-comp', 'builtin-compressor'),
                ];

                expect(track.applyDeviceChain(chainDelta('replace-device-chain', before, after))).toBe(true);

                const live = track.strip.deviceNodes;
                expect(live.map((device) => device.deviceId)).toEqual(['replacement-eq', 'replacement-comp']);
                expect(live.map((device) => device.type)).toEqual(['builtin-eq', 'builtin-compressor']);
                expect(live.some((device) => device.type === instrumentType)).toBe(false);
                expect(live).not.toContain(oldEq);
                expect(live).not.toContain(oldComp);
            }
        );
    });

    describe('MIDI FX bookkeeping', () => {
        it('adds, updates, bypasses, and removes MIDI FX records on the strip', () => {
            const track = new TrackNode('t1', makeDeps(ctx));

            track.addMidiFx('fx-1', 'arp');
            track.addMidiFx('fx-2', 'velocity');
            expect(track.strip.midiFxNodes).toEqual([
                { id: 'fx-1', type: 'arp', bypassed: false, parameterValues: {} },
                { id: 'fx-2', type: 'velocity', bypassed: false, parameterValues: {} },
            ]);

            track.updateMidiFxParam('fx-1', 'rate', 8);
            expect(track.strip.midiFxNodes[0]!.parameterValues).toEqual({ rate: 8 });

            track.updateMidiFxBypass('fx-2', true);
            expect(track.strip.midiFxNodes[1]!.bypassed).toBe(true);

            // Unknown ids are ignored without throwing.
            expect(() => track.updateMidiFxParam('ghost', 'rate', 1)).not.toThrow();
            expect(() => track.updateMidiFxBypass('ghost', true)).not.toThrow();

            track.removeMidiFx('fx-1');
            expect(track.strip.midiFxNodes.map((fx) => fx.id)).toEqual(['fx-2']);
        });
    });

    describe('send reconnection', () => {
        it('delegates live route reconciliation to the graph owner after a rebuild', () => {
            const reconnectRoutingForTrack = vi.fn();
            const track = new TrackNode('t1', makeDeps(ctx, { reconnectRoutingForTrack }));

            track.rebuildChain();

            expect(reconnectRoutingForTrack).toHaveBeenCalledWith('t1');
        });

        it('taps pre-fader sends off the pre-fader send gate and post-fader sends off the post-fader send gate', () => {
            const busGain = createMockAudioNode('gain');
            const preFaderSend = {
                sourceTrackId: 't1',
                busId: 'bus-1',
                preFader: true,
                gainNode: createMockAudioNode('gain') as unknown as GainNode,
                sourceNode: createMockAudioNode('gain'),
                level: 0.5,
                soloGated: false,
            } satisfies SendNode;
            const postFaderSend = {
                sourceTrackId: 't1',
                busId: 'bus-1',
                preFader: false,
                gainNode: createMockAudioNode('gain') as unknown as GainNode,
                sourceNode: createMockAudioNode('gain'),
                level: 0.5,
                soloGated: false,
            } satisfies SendNode;
            const orphanSend = {
                sourceTrackId: 't1',
                busId: 'missing-bus',
                preFader: false,
                gainNode: createMockAudioNode('gain') as unknown as GainNode,
                sourceNode: createMockAudioNode('gain'),
                level: 0.5,
                soloGated: false,
            } satisfies SendNode;
            const deps = makeDeps(ctx, {
                getSendsForTrack: vi.fn(() => [preFaderSend, postFaderSend, orphanSend]),
                getBusGainNode: vi.fn((id: string) => (id === 'bus-1' ? (busGain as unknown as GainNode) : undefined)),
            });
            const track = new TrackNode('t1', deps);

            track.rebuildChain();

            const preFaderTap = track.strip.preFaderTap as unknown as ReturnType<typeof createMockAudioNode<'gain'>>;
            const preFaderSendGate = track.strip.preFaderSendGate as unknown as ReturnType<
                typeof createMockAudioNode<'gain'>
            >;
            const postFaderSendGate = track.strip.postFaderSendGate as unknown as ReturnType<
                typeof createMockAudioNode<'gain'>
            >;
            const carrierGate = track.strip.carrierGate as unknown as ReturnType<typeof createMockAudioNode<'gain'>>;
            const analyser = track.strip.analyserNode as unknown as ReturnType<typeof createMockAudioNode<'analyser'>>;
            // Both taps sit behind the native-carrier gates, and post-fader
            // sends sit off postFaderSendGate so carrierGate can mute direct
            // output independently during send-fed return solo.
            expect(preFaderSendGate.connect).toHaveBeenCalledWith(preFaderSend.gainNode);
            expect(postFaderSendGate.connect).toHaveBeenCalledWith(postFaderSend.gainNode);
            expect(carrierGate.connect).not.toHaveBeenCalledWith(postFaderSend.gainNode);
            expect(preFaderTap.connect).not.toHaveBeenCalledWith(preFaderSend.gainNode);
            expect(analyser.connect).not.toHaveBeenCalledWith(postFaderSend.gainNode);

            const preFaderSendGain = preFaderSend.gainNode as unknown as ReturnType<typeof createMockAudioNode<'gain'>>;
            const orphanSendGain = orphanSend.gainNode as unknown as ReturnType<typeof createMockAudioNode<'gain'>>;
            expect(preFaderSendGain.connect).toHaveBeenCalledWith(busGain);
            // A send whose bus is gone is re-tapped but not connected anywhere.
            expect(orphanSendGain.connect).not.toHaveBeenCalled();
        });
    });

    describe('output routing', () => {
        it('routes the carrier gate into the adjustment bus when one is active for the track', () => {
            const adjustmentBus = createMockAudioNode('gain');
            const deps = makeDeps(ctx, {
                getAdjustmentBusForTrack: vi.fn(() => adjustmentBus as unknown as AudioNode),
            });
            const track = new TrackNode('t1', deps);

            const carrierGate = track.strip.carrierGate as unknown as ReturnType<typeof createMockAudioNode<'gain'>>;
            expect(carrierGate.connect).toHaveBeenCalledWith(adjustmentBus);
            expect(carrierGate.connect).not.toHaveBeenCalledWith(deps.masterGainNode);
        });

        it('keeps an active adjustment bus as the live edge when its declared output changes', () => {
            const adjustmentBus = createMockAudioNode('gain');
            const targetBus = createMockAudioNode('gain');
            const deps = makeDeps(ctx, {
                getAdjustmentBusForTrack: vi.fn(() => adjustmentBus as unknown as AudioNode),
                getBusGainNode: vi.fn(() => targetBus as unknown as GainNode),
            });
            const track = new TrackNode('t1', deps);
            const carrierGate = track.strip.carrierGate as unknown as ReturnType<typeof createMockAudioNode<'gain'>>;
            vi.mocked(carrierGate.connect).mockClear();
            vi.mocked(carrierGate.disconnect).mockClear();

            track.setOutput('target-bus');

            expect(track.strip.outputId).toBe('target-bus');
            expect(track.getDefaultDestination()).toBe(targetBus);
            expect(carrierGate.disconnect).not.toHaveBeenCalled();
            expect(carrierGate.connect).not.toHaveBeenCalled();
        });

        it('falls back from bus to track target to master when resolving the default destination', () => {
            const trackTarget = createMockAudioNode('gain');
            const deps = makeDeps(ctx, {
                getBusGainNode: vi.fn(() => undefined),
                getTrackGainNode: vi.fn((id: string) =>
                    id === 't-target' ? (trackTarget as unknown as GainNode) : undefined
                ),
            });
            const track = new TrackNode('t1', deps);

            track.setOutput('t-target');
            expect(track.getDefaultDestination()).toBe(trackTarget);

            track.setOutput('nowhere');
            expect(track.getDefaultDestination()).toBe(deps.masterGainNode);

            track.setOutput('hw_out');
            expect(track.getDefaultDestination()).toBe(deps.masterGainNode);
        });
    });

    describe('grouped Grinder controls', () => {
        const deviceId = 'grinder-1';
        const preset = {
            parameters: [{ parameterId: 'gain', value: 7 }],
            overrides: [],
            neural: { neuralModelMode: 'builtin' },
        };

        it('keeps the preset between the scalar and patch writes queued around it during loading', async () => {
            const track = new TrackNode('t1', makeDeps(ctx));
            const pendingController = { setParam: vi.fn(), setPatch: vi.fn() };
            const deferred = installDeferredWasmDevice({
                deviceId,
                deviceType: 'grinder',
                controller: pendingController,
                requiresContent: false,
            });
            expect(track.addDevice(deviceId, 'grinder')).toBe(true);
            const ready = Promise.withResolvers<void>();
            const controller = {
                setParam: vi.fn(),
                setPatch: vi.fn(),
                applyGrinderPreset: vi.fn(() => ready.promise),
            };
            const node = createMockAudioNode('gain');
            const builtIn: BuiltinDeviceNode = {
                deviceId,
                type: 'grinder',
                inputNode: node,
                outputNode: node,
                nodes: [node],
                controller,
            };

            track.updateParam(deviceId, 'gain', 2);
            const applied = track.applyGrinderPreset(deviceId, preset);
            track.updatePatch(deviceId, { neuralModelMode: 'builtin' });
            track.updateParam(deviceId, 'gain', 4);
            expect(pendingController.setParam).not.toHaveBeenCalled();
            expect(pendingController.setPatch).not.toHaveBeenCalled();
            deferred.resolve(builtIn);
            deferred.settle();

            expect(controller.setParam.mock.calls).toEqual([
                ['gain', 2],
                ['gain', 4],
            ]);
            expect(controller.applyGrinderPreset).toHaveBeenCalledExactlyOnceWith(preset);
            expect(controller.setPatch).toHaveBeenCalledAfter(controller.applyGrinderPreset);
            expect(controller.setParam.mock.invocationCallOrder[0]).toBeLessThan(
                controller.applyGrinderPreset.mock.invocationCallOrder[0]!
            );
            expect(controller.setParam.mock.invocationCallOrder[1]).toBeGreaterThan(
                controller.setPatch.mock.invocationCallOrder[0]!
            );
            ready.resolve();
            await applied;
        });

        it('applies directly to the running Grinder and refuses a late reply from a replaced controller', async () => {
            const complete = vi.fn();
            const pending = vi.fn(() => true);
            const begin = vi.fn(() => complete);
            const captureParameterWriteReceipt = vi.fn(() => ({ pending, begin }));
            const deps = makeDeps(ctx);
            const track = new TrackNode('t1', {
                ...deps,
                collaborators: { ...deps.collaborators, captureParameterWriteReceipt },
            });
            const reply = Promise.withResolvers<void>();
            const controller = { setParam: vi.fn(), applyGrinderPreset: vi.fn(() => reply.promise) };
            pushControllerDevice(track, { deviceId, type: 'grinder', controller });

            const installing = track.applyGrinderPreset(deviceId, preset);
            expect(captureParameterWriteReceipt).toHaveBeenCalledExactlyOnceWith('t1', deviceId, 'gain');
            expect(controller.applyGrinderPreset).toHaveBeenCalledExactlyOnceWith(preset);
            expect(pending).toHaveBeenCalledBefore(begin);
            expect(complete).not.toHaveBeenCalled();

            const original = track.strip.deviceNodes[0];
            if (!original) {
                throw new Error('The Grinder fixture is missing');
            }
            const replace = { setParam: vi.fn(), applyGrinderPreset: vi.fn(async () => {}) };
            track.strip.deviceNodes[0] = { ...original, controller: replace };
            reply.resolve();
            await expect(installing).rejects.toThrow('Grinder was replaced during preset installation');
            expect(complete).not.toHaveBeenCalled();
            expect(replace.applyGrinderPreset).not.toHaveBeenCalled();
        });

        it('refuses a queued preset when the track is disposed before loading finishes', async () => {
            const track = new TrackNode('t1', makeDeps(ctx));
            const deferred = installDeferredWasmDevice({ deviceId, deviceType: 'grinder', requiresContent: false });
            expect(track.addDevice(deviceId, 'grinder')).toBe(true);
            const applied = track.applyGrinderPreset(deviceId, preset);
            track.dispose();
            deferred.settle();

            await expect(applied).rejects.toThrow('Grinder was replaced before its preset could be applied');
        });
    });

    // The native engine hosts and sounds an external plugin, so Web Audio keeps
    // only a pass-through where the two-clock audio relay used to be. What is
    // left to prove is that nothing is constructed or awaited for it, and that
    // its parameter and bypass control traffic still reaches the instance.
    describe('hosted external plugin', () => {
        it('builds no relay worklet and is ready the moment it is added', () => {
            const track = new TrackNode('t1', makeDeps(ctx));
            const meterWorkletCount = workletInstances.length;

            const added = track.addDevice('ext-1', 'external-plugin', 'inst-1');

            expect(added).toBe(true);
            expect(workletInstances).toHaveLength(meterWorkletCount);
            // No pending load registered, so nothing has to settle first.
            expect(track.getDeviceLoadState('ext-1')).toBe('ready');
            const device = track.strip.deviceNodes.find((candidate) => candidate.deviceId === 'ext-1');
            if (!device) {
                throw new Error('expected the external-plugin device on the strip');
            }
            // One pass-through node standing in for the plugin, in and out.
            expect(device.nodes).toHaveLength(1);
            expect(device.inputNode).toBe(device.outputNode);
        });

        it('forwards a numeric parameter name to the hosted instance as that parameter id', () => {
            const track = new TrackNode('t1', makeDeps(ctx));
            track.addDevice('ext-1', 'external-plugin', 'inst-1');

            track.updateParam('ext-1', '12', 0.6);

            expect(mocks.setPluginParameter).toHaveBeenCalledWith({
                instanceId: 'inst-1',
                paramId: 12,
                value: 0.6,
            });
        });

        it('queues a bypass toggle thrown while the previous send is still out, newest value last', async () => {
            const pending: PromiseWithResolvers<void>[] = [];
            mocks.setPluginBypass.mockImplementation(() => {
                const deferred = Promise.withResolvers<void>();
                pending.push(deferred);
                return deferred.promise;
            });
            const track = new TrackNode('t1', makeDeps(ctx));
            track.addDevice('ext-1', 'external-plugin', 'inst-1');

            track.updateBypass('ext-1', true);
            track.updateBypass('ext-1', false);

            // Single-flight: the second toggle waits rather than racing the first
            // onto the engine mutex, where the two could land in either order.
            expect(mocks.setPluginBypass).toHaveBeenCalledTimes(1);
            expect(mocks.setPluginBypass).toHaveBeenLastCalledWith({ instanceId: 'inst-1', bypassed: true });

            pending[0]!.resolve();
            await vi.waitFor(() => {
                expect(mocks.setPluginBypass).toHaveBeenCalledTimes(2);
            });
            expect(mocks.setPluginBypass).toHaveBeenLastCalledWith({ instanceId: 'inst-1', bypassed: false });
        });

        it('revokes queued and retained controls when a hosted instance is removed', async () => {
            const first = Promise.withResolvers<void>();
            const successorSent = Promise.withResolvers<void>();
            mocks.setPluginBypass.mockReturnValueOnce(first.promise).mockImplementation((input) => {
                if (typeof input === 'object' && input !== null && 'bypassed' in input && input.bypassed === true) {
                    successorSent.resolve();
                }
                return Promise.resolve();
            });
            const track = new TrackNode('t1', makeDeps(ctx));
            track.addDevice('ext-1', 'external-plugin', 'inst-1');
            const old = track.strip.deviceNodes.find((device) => device.deviceId === 'ext-1')?.controller;
            if (!old) {
                throw new Error('expected hosted controller');
            }
            track.updateBypass('ext-1', true);
            track.updateBypass('ext-1', false);
            track.removeDevice('ext-1');
            track.addDevice('ext-1', 'external-plugin', 'inst-1');
            old.setBypass?.(false);
            old.setParam('12', 0.4);
            track.updateParam('ext-1', '12', 0.6);
            track.updateBypass('ext-1', true);
            first.resolve();
            await successorSent.promise;
            expect(mocks.setPluginBypass.mock.calls).toEqual([
                [{ instanceId: 'inst-1', bypassed: true }],
                [{ instanceId: 'inst-1', bypassed: true }],
            ]);
            expect(mocks.setPluginParameter).toHaveBeenCalledTimes(1);
            expect(mocks.setPluginParameter).toHaveBeenCalledWith({ instanceId: 'inst-1', paramId: 12, value: 0.6 });
        });

        it('orders a successor for the same instance without blocking another instance', async () => {
            const first = Promise.withResolvers<void>();
            mocks.setPluginBypass.mockReturnValueOnce(first.promise);
            const track = new TrackNode('t1', makeDeps(ctx));
            track.addDevice('ext-1', 'external-plugin', 'inst-1');
            track.updateBypass('ext-1', true);
            const device = { id: 'ext-1', type: 'external-plugin', externalInstanceId: 'inst-1', parameterIds: [] };
            track.applyDeviceChain({
                schemaVersion: 1,
                command: 'replace-track-device-chain',
                correlation: { appRevision: 0, projectRevision: 'projection-probe' },
                operation: 'replace-device-chain',
                before: { id: 't1', kind: 'midi', devices: [device] },
                after: { id: 't1', kind: 'midi', devices: [device] },
                parameters: [],
            });
            track.updateBypass('ext-1', false);
            track.addDevice('ext-2', 'external-plugin', 'inst-2');
            track.updateBypass('ext-2', true);
            expect(mocks.setPluginBypass.mock.calls).toEqual([
                [{ instanceId: 'inst-1', bypassed: true }],
                [{ instanceId: 'inst-2', bypassed: true }],
            ]);
            first.resolve();
            await vi.waitFor(() => expect(mocks.setPluginBypass).toHaveBeenCalledTimes(3));
            expect(mocks.setPluginBypass).toHaveBeenLastCalledWith({ instanceId: 'inst-1', bypassed: false });
        });

        it('continues the bypass queue after a refused request', async () => {
            const first = Promise.withResolvers<void>();
            mocks.setPluginBypass.mockReturnValueOnce(first.promise);
            const track = new TrackNode('t1', makeDeps(ctx));
            track.addDevice('ext-1', 'external-plugin', 'inst-1');
            track.updateBypass('ext-1', true);
            track.updateBypass('ext-1', false);
            first.reject(new Error('refused'));
            await vi.waitFor(() => expect(mocks.setPluginBypass).toHaveBeenCalledTimes(2));
            expect(mocks.setPluginBypass).toHaveBeenLastCalledWith({ instanceId: 'inst-1', bypassed: false });
        });

        it('accepts the unsigned parameter id endpoints and refuses values outside them', () => {
            const track = new TrackNode('t1', makeDeps(ctx));
            track.addDevice('ext-1', 'external-plugin', 'inst-1');
            for (const id of [
                '0',
                '2147483647',
                '2147483648',
                '4294967295',
                '-2147483648',
                '-1',
                '4294967296',
                '3.5',
            ]) {
                track.updateParam('ext-1', id, 0.5);
            }
            expect(mocks.setPluginParameter.mock.calls).toEqual([
                [{ instanceId: 'inst-1', paramId: 0, value: 0.5 }],
                [{ instanceId: 'inst-1', paramId: 2147483647, value: 0.5 }],
                [{ instanceId: 'inst-1', paramId: 2147483648, value: 0.5 }],
                [{ instanceId: 'inst-1', paramId: 4294967295, value: 0.5 }],
            ]);
        });

        it('issues no control IPC for a device that names no plugin instance', () => {
            const track = new TrackNode('t1', makeDeps(ctx));
            track.addDevice('ext-orphan', 'external-plugin');

            track.updateParam('ext-orphan', '3', 0.5);
            track.updateBypass('ext-orphan', true);

            expect(mocks.setPluginParameter).not.toHaveBeenCalled();
            expect(mocks.setPluginBypass).not.toHaveBeenCalled();
        });
    });

    describe('sidechain compressor device', () => {
        it('creates a two-input worklet whose params are scheduled with ms→s conversion for attack/release', () => {
            const track = new TrackNode('t1', makeDeps(ctx));
            const meterWorkletCount = workletInstances.length;

            track.addDevice('sc-1', 'builtin-sidechain-compressor');

            expect(workletInstances).toHaveLength(meterWorkletCount + 1);
            const device = track.strip.deviceNodes.find((candidate) => candidate.deviceId === 'sc-1');
            if (!device?.controller) {
                throw new Error('expected the sidechain compressor device with controller');
            }

            const workletNode = workletInstances[workletInstances.length - 1]!;
            device.controller.setParam('sc-comp-attack', 30);
            expect(workletNode.parameters.get('attack')!.setTargetAtTime).toHaveBeenCalledWith(
                0.03,
                ctx.currentTime,
                0.01
            );

            device.controller.setParam('sc-comp-release', 250);
            expect(workletNode.parameters.get('release')!.setTargetAtTime).toHaveBeenCalledWith(
                0.25,
                ctx.currentTime,
                0.01
            );

            device.controller.setParam('sc-comp-threshold', -20);
            expect(workletNode.parameters.get('threshold')!.setTargetAtTime).toHaveBeenCalledWith(
                -20,
                ctx.currentTime,
                0.01
            );

            // Unknown params are dropped without touching any AudioParam.
            expect(() => device.controller!.setParam('sc-comp-ghost', 1)).not.toThrow();

            device.controller.setBypass?.(true);
            expect(device.bypassed).toBe(true);
        });
    });

    describe('addDevice guards and async wasm loads', () => {
        it('records synchronous node, graph, and playable readiness', () => {
            const readinessDiagnostics = createDeviceReadinessDiagnostics();
            const track = new TrackNode('t1', makeDeps(ctx, { readinessDiagnostics }));

            track.addDevice('gain-1', 'builtin-gain');

            expect(readinessDiagnostics.snapshot()).toMatchObject({
                counts: { requested: 1, nodeReady: 1, graphReady: 1, playableReady: 1 },
                devices: [{ deviceId: 'gain-1', deviceType: 'builtin-gain', status: 'ready' }],
            });
        });

        it('rolls back a synchronous device whose graph cannot be connected so the id remains retryable', () => {
            const readinessDiagnostics = createDeviceReadinessDiagnostics();
            const track = new TrackNode('t1', makeDeps(ctx, { readinessDiagnostics }));
            vi.spyOn(track, 'rebuildChain').mockImplementationOnce(() => {
                throw new Error('graph connection failed');
            });

            expect(() => track.addDevice('gain-1', 'builtin-gain')).toThrow('graph connection failed');

            expect(track.strip.deviceNodes).toHaveLength(0);
            expect(track.getDeviceLoadState('gain-1')).toBe('failed');

            expect(() => track.addDevice('gain-1', 'builtin-gain')).not.toThrow();
            expect(track.strip.deviceNodes.map((device) => device.deviceId)).toEqual(['gain-1']);
            expect(track.getDeviceLoadState('gain-1')).toBe('ready');
        });

        it('preserves both errors and reports needs-reconcile when synchronous add rollback cannot restore the graph', () => {
            const readinessDiagnostics = createDeviceReadinessDiagnostics();
            const track = new TrackNode('t1', makeDeps(ctx, { readinessDiagnostics }));
            const rebuildError = new Error('device graph rebuild failed');
            const rollbackError = new Error('device graph rollback failed');
            vi.spyOn(track, 'rebuildChain')
                .mockImplementationOnce(() => {
                    throw rebuildError;
                })
                .mockImplementationOnce(() => {
                    throw rollbackError;
                });

            let failure: unknown;
            try {
                track.addDevice('gain-1', 'builtin-gain');
            } catch (error) {
                failure = error;
            }

            expect(failure).toBeInstanceOf(RuntimeGraphMutationFailure);
            if (!(failure instanceof RuntimeGraphMutationFailure)) {
                throw new TypeError('Expected a runtime graph mutation failure');
            }
            expect(failure.cause).toBe(rebuildError);
            expect(failure.rollbackError).toBe(rollbackError);
            expect(failure.mutation).toMatchObject({
                application: 'needs-reconcile',
                reason: expect.stringContaining('added'),
            });
            expect(track.strip.deviceNodes).toHaveLength(0);
            expect(track.getDeviceLoadState('gain-1')).toBe('failed');
        });

        it('retries a retired Crumbs slot after a reversible refusal and awaits content readiness', async () => {
            const deferred = installDeferredWasmDevice({
                deviceId: 'crumbs',
                deviceType: 'builtin-crumbs',
                requiresContent: true,
            });
            const diagnostics = createDeviceReadinessDiagnostics();
            const track = new TrackNode('t1', makeDeps(ctx, { readinessDiagnostics: diagnostics }));
            track.addDevice('crumbs', 'builtin-crumbs');
            const old = createLoadedDevice('crumbs');
            old.device.type = 'builtin-crumbs';
            deferred.resolve(old.device, 0);
            await Promise.resolve();
            deferred.settleContent('ready', 0);
            deferred.settle(0);
            expect(track.getDeviceLoadState('crumbs')).toBe('ready');
            const neighbourNode = createMockAudioNode('gain');
            const neighbour = {
                deviceId: 'other',
                type: 'builtin-gain',
                nodes: [neighbourNode],
                inputNode: neighbourNode,
                outputNode: neighbourNode,
            };
            track.strip.deviceNodes.push(neighbour);
            const token = Symbol('root');
            track.retireCrumbsWorklets(token);
            const slot = track.strip.deviceNodes[0];
            const add = vi.spyOn(track, 'addDevice').mockReturnValueOnce(false);
            expect(() => track.rehydrateRetiredCrumbsWorklets(token)).toThrow(RuntimeGraphMutationRejected);
            expect(track.strip.deviceNodes).toEqual([slot, neighbour]);
            expect(old.controller.destroy).toHaveBeenCalledOnce();
            add.mockRestore();
            expect(track.rehydrateRetiredCrumbsWorklets(token)).toEqual(['crumbs']);
            expect(deferred.generationCount).toBe(2);
            expect(track.strip.deviceNodes[0]).not.toBe(slot);
            expect(track.strip.deviceNodes[0]?.deviceId).toBe('crumbs');
            expect(track.strip.deviceNodes[1]).toBe(neighbour);
            expect(track.getDeviceLoadState('crumbs')).toBe('pending');
            const replacement = createLoadedDevice('crumbs');
            replacement.device.type = 'builtin-crumbs';
            deferred.resolve(replacement.device, 1);
            await Promise.resolve();
            expect(track.getDeviceLoadState('crumbs')).toBe('pending');
            deferred.settleContent('ready', 1);
            deferred.settle(1);
            expect(track.strip.deviceNodes[0]).toBe(replacement.device);
            expect(track.strip.deviceNodes[0]?.outputNode).toBe(replacement.node);
            expect(track.strip.deviceNodes[1]).toBe(neighbour);
            expect(track.getDeviceLoadState('crumbs')).toBe('ready');
            expect(track.rehydrateRetiredCrumbsWorklets(token)).toEqual([]);
            expect(old.controller.destroy).toHaveBeenCalledOnce();
        });

        it('keeps the new same-id Crumbs owner when old content callbacks arrive late', async () => {
            const deferred = installDeferredWasmDevice({ deviceId: 'crumbs', deviceType: 'builtin-crumbs' });
            const readinessDiagnostics = createDeviceReadinessDiagnostics();
            const track = new TrackNode('t1', makeDeps(ctx, { readinessDiagnostics }));
            const settled = vi.spyOn(readinessDiagnostics, 'markContentSettled');
            const progress = vi.spyOn(readinessDiagnostics, 'markContentProgress');
            track.addDevice('crumbs', 'builtin-crumbs');
            const oldSignal = deferred.signal;
            const token = Symbol('root');
            track.retireCrumbsWorklets(token);
            expect(track.rehydrateRetiredCrumbsWorklets(token)).toEqual(['crumbs']);
            const newSignal = deferred.signal;
            expect(oldSignal?.aborted).toBe(true);
            expect(newSignal?.aborted).toBe(false);
            const replacement = createLoadedDevice('crumbs').device;
            deferred.resolve(replacement, 1);
            await Promise.resolve();
            const before = readinessDiagnostics.snapshot();
            settled.mockClear();
            progress.mockClear();
            deferred.settleContent('failed', 0);
            deferred.progress(0, 0.5, 0);
            expect(settled).not.toHaveBeenCalled();
            expect(progress).not.toHaveBeenCalled();
            const late = createLoadedDevice('crumbs');
            deferred.resolve(late.device, 0);
            expect(late.dispose).toHaveBeenCalledOnce();
            expect(track.strip.deviceNodes[0]).toBe(replacement);
            expect(readinessDiagnostics.snapshot()).toEqual(before);
            vi.spyOn(readinessDiagnostics, 'getLoadState').mockReturnValueOnce(null);
            expect(track.getDeviceLoadState('crumbs')).toBe('ready');
            deferred.progress(0, 0.5, 1);
            expect(progress).toHaveBeenCalledOnce();
            deferred.settleContent('ready', 1);
            expect(settled).toHaveBeenCalledOnce();
            deferred.settle(0);
            deferred.settle(1);
            expect(track.getDeviceLoadState('crumbs')).toBe('ready');
        });

        it('records async processor and graph readiness before content readiness', async () => {
            const deferred = installDeferredWasmDevice({ requiresContent: true });
            const readinessDiagnostics = createDeviceReadinessDiagnostics();
            const track = new TrackNode('t1', makeDeps(ctx, { readinessDiagnostics }));

            track.addDevice('wasm-1', 'levain');
            expect(readinessDiagnostics.snapshot().devices[0]?.status).toBe('node-pending');
            expect(track.getDeviceLoadState('wasm-1')).toBe('pending');

            deferred.resolve(createLoadedDevice().device);
            expect(readinessDiagnostics.snapshot().devices[0]?.status).toBe('graph-pending');
            expect(track.getDeviceLoadState('wasm-1')).toBe('pending');
            await Promise.resolve();
            expect(readinessDiagnostics.snapshot().devices[0]?.status).toBe('content-pending');
            expect(track.getDeviceLoadState('wasm-1')).toBe('pending');

            deferred.settleContent('ready');
            expect(track.getDeviceLoadState('wasm-1')).toBe('ready');
            expect(readinessDiagnostics.snapshot()).toMatchObject({
                counts: { requested: 1, nodeReady: 1, graphReady: 1, contentReady: 1, playableReady: 1 },
                devices: [{ deviceId: 'wasm-1', deviceType: 'levain', status: 'ready' }],
            });
        });

        it('makes a content-free async device playable after its graph rebuild', async () => {
            const deferred = installDeferredWasmDevice({ deviceType: 'fermenter', requiresContent: false });
            const readinessDiagnostics = createDeviceReadinessDiagnostics();
            const track = new TrackNode('t1', makeDeps(ctx, { readinessDiagnostics }));

            track.addDevice('wasm-1', 'fermenter');
            deferred.resolve(createLoadedDevice().device);
            await Promise.resolve();

            expect(readinessDiagnostics.snapshot()).toMatchObject({
                counts: { requested: 1, nodeReady: 1, graphReady: 1, playableReady: 1 },
                devices: [{ deviceId: 'wasm-1', deviceType: 'fermenter', status: 'ready' }],
            });
        });

        it('restores the loading bypass when a promoted async node cannot join the graph', async () => {
            const deferred = installDeferredWasmDevice({ deviceType: 'fermenter', requiresContent: false });
            const readinessDiagnostics = createDeviceReadinessDiagnostics();
            const onDeviceRemoved = vi.fn();
            const track = new TrackNode('t1', makeDeps(ctx, { readinessDiagnostics, onDeviceRemoved }));
            track.addDevice('wasm-1', 'fermenter');
            vi.spyOn(track, 'rebuildChain').mockImplementationOnce(() => {
                throw new Error('promoted graph failed');
            });
            const loaded = createLoadedDevice();

            deferred.resolve(loaded.device);
            await Promise.resolve();

            expect(track.strip.deviceNodes[0]).toBe(deferred.placeholder);
            expect(track.getDeviceLoadState('wasm-1')).toBe('failed');
            expect(deferred.signal?.aborted).toBe(true);
            expect(onDeviceRemoved).toHaveBeenCalledWith('t1', loaded.device);
            expect(loaded.controller.destroy).toHaveBeenCalledTimes(1);
            expect(loaded.dispose).not.toHaveBeenCalled();
            expect(readinessDiagnostics.snapshot().devices).toMatchObject([
                { deviceId: 'wasm-1', status: 'failed', failureStage: 'graph' },
            ]);
        });

        it('records an unsupported device request as a node-stage failure', () => {
            const readinessDiagnostics = createDeviceReadinessDiagnostics();
            const track = new TrackNode('t1', makeDeps(ctx, { readinessDiagnostics }));

            track.addDevice('mystery-1', 'mystery-device');

            expect(readinessDiagnostics.snapshot()).toMatchObject({
                counts: { requested: 1, failed: 1 },
                devices: [{ deviceId: 'mystery-1', status: 'failed', failureStage: 'node' }],
            });

            track.removeDevice('mystery-1');
            expect(readinessDiagnostics.snapshot().devices).toEqual([]);
        });

        it('records a synchronous descriptor construction failure without retaining a pending token', () => {
            const readinessDiagnostics = createDeviceReadinessDiagnostics();
            mocks.findReleasedWasmDescriptor.mockReturnValue({
                requiresContent: false,
                matches: () => true,
                create: () => {
                    throw new Error('construction failed');
                },
            });
            const track = new TrackNode('t1', makeDeps(ctx, { readinessDiagnostics }));

            expect(() => track.addDevice('wasm-1', 'fermenter')).toThrow('construction failed');

            expect(readinessDiagnostics.snapshot()).toMatchObject({
                counts: { requested: 1, failed: 1 },
                devices: [{ deviceId: 'wasm-1', status: 'failed', failureStage: 'node' }],
            });
            expect(track.strip.deviceNodes).toHaveLength(0);

            track.dispose();
            expect(readinessDiagnostics.snapshot().devices).toEqual([]);
        });

        it('records a loaded-node promotion failure instead of leaving the device node-pending', () => {
            const deferred = installDeferredWasmDevice();
            const readinessDiagnostics = createDeviceReadinessDiagnostics();
            const onDeviceLoaded = vi.fn(() => {
                throw new Error('route connection failed');
            });
            let track: TrackNode;
            const onDeviceRemoved = vi.fn(() => {
                expect(track.strip.deviceNodes[0]).toBe(deferred.placeholder);
            });
            track = new TrackNode('t1', makeDeps(ctx, { readinessDiagnostics, onDeviceLoaded, onDeviceRemoved }));
            track.addDevice('wasm-1', 'levain');
            const loaded = createLoadedDevice();

            expect(() => deferred.resolve(loaded.device)).toThrow('route connection failed');

            expect(track.getDeviceLoadState('wasm-1')).toBe('failed');
            expect(readinessDiagnostics.snapshot()).toMatchObject({
                counts: { requested: 1, failed: 1 },
                devices: [{ deviceId: 'wasm-1', status: 'failed', failureStage: 'node' }],
            });
            expect(onDeviceRemoved).toHaveBeenCalledWith('t1', loaded.device);
            expect(loaded.dispose).toHaveBeenCalledTimes(1);
        });

        it('aborts an async generation when its placeholder graph cannot be connected', () => {
            const deferred = installDeferredWasmDevice();
            const pendingDevicePromises = new Set<Promise<unknown>>();
            const readinessDiagnostics = createDeviceReadinessDiagnostics();
            const track = new TrackNode('t1', makeDeps(ctx, { pendingDevicePromises, readinessDiagnostics }));
            vi.spyOn(track, 'rebuildChain').mockImplementationOnce(() => {
                throw new Error('placeholder graph failed');
            });

            expect(() => track.addDevice('wasm-1', 'levain')).toThrow('placeholder graph failed');

            expect(deferred.signal?.aborted).toBe(true);
            expect(pendingDevicePromises.size).toBe(0);
            expect(readinessDiagnostics.snapshot()).toMatchObject({
                counts: { requested: 1, failed: 1 },
                devices: [{ deviceId: 'wasm-1', status: 'failed', failureStage: 'graph' }],
            });

            track.dispose();
            expect(readinessDiagnostics.snapshot().devices).toEqual([]);
        });

        it('reports needs-reconcile when a pending placeholder cannot restore its graph after add failure', () => {
            const deferred = installDeferredWasmDevice();
            const pendingDevicePromises = new Set<Promise<unknown>>();
            const track = new TrackNode('t1', makeDeps(ctx, { pendingDevicePromises }));
            const rebuildError = new Error('placeholder graph rebuild failed');
            const rollbackError = new Error('placeholder graph rollback failed');
            vi.spyOn(track, 'rebuildChain')
                .mockImplementationOnce(() => {
                    throw rebuildError;
                })
                .mockImplementationOnce(() => {
                    throw rollbackError;
                });

            let failure: unknown;
            try {
                track.addDevice('wasm-1', 'levain');
            } catch (error) {
                failure = error;
            }

            expect(failure).toBeInstanceOf(RuntimeGraphMutationFailure);
            if (!(failure instanceof RuntimeGraphMutationFailure)) {
                throw new TypeError('Expected a runtime graph mutation failure');
            }
            expect(failure.cause).toBe(rebuildError);
            expect(failure.rollbackError).toBe(rollbackError);
            expect(failure.mutation).toMatchObject({ application: 'needs-reconcile' });
            expect(deferred.signal?.aborted).toBe(true);
            expect(pendingDevicePromises.size).toBe(0);
            expect(track.strip.deviceNodes).toHaveLength(0);
        });

        it('refuses to add the same device id twice', () => {
            const track = new TrackNode('t1', makeDeps(ctx));

            track.addDevice('gain-1', 'builtin-gain');
            track.addDevice('gain-1', 'builtin-gain');

            expect(track.strip.deviceNodes).toHaveLength(1);
            expect(mocks.loggerDebug).toHaveBeenCalledWith(expect.stringContaining('already exists'));
        });

        it('inserts a restored device after its nearest live project predecessor', () => {
            const track = new TrackNode('t1', makeDeps(ctx));
            track.addDevice('first', 'builtin-gain');
            track.addDevice('last', 'builtin-gain');

            track.addDevice('middle', 'builtin-gain', undefined, ['first']);

            expect(track.strip.deviceNodes.map((device) => device.deviceId)).toEqual(['first', 'middle', 'last']);
        });

        it('preserves project order when unsupported predecessors have no live node', () => {
            mocks.findReleasedWasmDescriptor.mockReturnValue(undefined);
            const track = new TrackNode('t1', makeDeps(ctx));
            track.addDevice('last', 'builtin-gain');
            track.addDevice('unsupported', 'mystery-device');

            track.addDevice('middle', 'builtin-gain', undefined, ['unsupported']);

            expect(track.strip.deviceNodes.map((device) => device.deviceId)).toEqual(['middle', 'last']);
        });

        it('adds nothing when the type has no factory and no wasm descriptor', () => {
            mocks.findReleasedWasmDescriptor.mockReturnValue(undefined);
            const track = new TrackNode('t1', makeDeps(ctx));

            track.addDevice('mystery-1', 'mystery-device');

            expect(track.strip.deviceNodes).toHaveLength(0);
        });

        it('changes runtime ownership only after a ready controller accepts an actual write', () => {
            const track = new TrackNode('t1', makeDeps(ctx));
            const loaded = createLoadedDevice();
            loaded.device.parameterIds = ['gain'];
            track.strip.deviceNodes.push(loaded.device);
            const preview = captureDeviceParameterRuntimeWriteAuthority('t1', 'wasm-1', 'gain');
            withDeviceParameterRuntimeWriteOwner('t1', 'wasm-1', 'gain', preview.owner, () =>
                track.updateParam('wasm-1', 'gain', 0.25)
            );
            expect(preview.isCurrent()).toBe(true);
            loaded.controller.setParam.mockImplementationOnce(() => {
                throw new Error('refused');
            });
            expect(() => track.updateParam('wasm-1', 'gain', 0.8)).toThrow('refused');
            expect(preview.isCurrent()).toBe(true);
            track.updateParam('missing', 'gain', 0.8);
            expect(preview.isCurrent()).toBe(true);
            track.updateParam('wasm-1', 'gain', 0.25);
            expect(preview.isCurrent()).toBe(false);
        });

        it('does not let an outer controller return overtake a newer effective nested write', () => {
            const track = new TrackNode('t1', makeDeps(ctx));
            const loaded = createLoadedDevice();
            track.strip.deviceNodes.push(loaded.device);
            const preview = captureDeviceParameterRuntimeWriteAuthority('t1', 'wasm-1', 'gain');
            loaded.controller.setParam.mockImplementationOnce(() => {
                withDeviceParameterRuntimeWriteOwner('t1', 'wasm-1', 'gain', undefined, () =>
                    track.updateParam('wasm-1', 'gain', 0.8)
                );
            });
            withDeviceParameterRuntimeWriteOwner('t1', 'wasm-1', 'gain', preview.owner, () =>
                track.updateParam('wasm-1', 'gain', 0.25)
            );
            expect(preview.isCurrent()).toBe(false);
            expect(loaded.controller.setParam.mock.calls).toEqual([
                ['gain', 0.25],
                ['gain', 0.8],
            ]);
        });

        it('waits for a descriptor-owned placeholder to publish its replay before changing ownership', () => {
            const queued: Array<[string, number]> = [];
            const deferred = installDeferredWasmDevice({
                controller: {
                    setParam: (name, value) => {
                        queued.push([name, value]);
                    },
                },
                beforeLoaded: (node) => {
                    for (const [name, value] of queued) {
                        node.controller?.setParam(name, value);
                    }
                },
            });
            const track = new TrackNode('t1', makeDeps(ctx));
            track.addDevice('wasm-1', 'levain');
            const earlier = captureDeviceParameterRuntimeWriteAuthority('t1', 'wasm-1', 'gain');
            withDeviceParameterRuntimeWriteOwner('t1', 'wasm-1', 'gain', earlier.owner, () =>
                track.updateParam('wasm-1', 'gain', 0.25)
            );
            expect(earlier.isCurrent()).toBe(true);
            const loaded = createLoadedDevice();
            deferred.resolve(loaded.device);
            expect(loaded.controller.setParam.mock.calls).toEqual([['gain', 0.25]]);
            expect(earlier.isCurrent()).toBe(true);
            track.updateParam('wasm-1', 'gain', 0.8);
            expect(earlier.isCurrent()).toBe(false);
        });

        it('retains an applied stamp but fences restoration and settlement behind a later queued write', () => {
            const track = new TrackNode('t1', makeDeps(ctx));
            const original = createLoadedDevice();
            track.strip.deviceNodes.push(original.device);
            const preview = captureDeviceParameterRuntimeWriteAuthority('t1', 'wasm-1', 'gain');
            withDeviceParameterRuntimeWriteOwner('t1', 'wasm-1', 'gain', preview.owner, () =>
                track.updateParam('wasm-1', 'gain', 0.25)
            );
            track.strip.deviceNodes.length = 0;
            const deferred = installDeferredWasmDevice();
            track.addDevice('wasm-1', 'levain');
            const appliedSequence = deviceParameterRuntimeWriteSequences.get(JSON.stringify(['t1', 'wasm-1', 'gain']));
            track.updateParam('wasm-1', 'gain', 0.8);
            expect(preview.isCurrent()).toBe(true);
            expect(deviceParameterRuntimeWriteOwners.get('t1')?.get('wasm-1')?.get('gain')).toBe(preview.owner);
            expect(deviceParameterRuntimeWriteSequences.get(JSON.stringify(['t1', 'wasm-1', 'gain']))).toBe(
                appliedSequence
            );
            expect(preview.canCommit()).toBe(false);
            const loaded = createLoadedDevice();
            deferred.resolve(loaded.device);
            expect(loaded.controller.setParam).toHaveBeenCalledWith('gain', 0.8);
            expect(preview.isCurrent()).toBe(false);
        });

        it.each(['generic', 'descriptor-owned'] as const)(
            'preserves a later ownerless queued write when an obsolete %s preview cancels',
            (route) => {
                const queued = new Map<string, number>();
                const options: Parameters<typeof installDeferredWasmDevice>[0] = {};
                if (route === 'descriptor-owned') {
                    options.controller = {
                        setParam: (name, value) => {
                            queued.set(name, value);
                        },
                    };
                    options.beforeLoaded = (node) => {
                        for (const [name, value] of queued) {
                            node.controller?.setParam(name, value);
                        }
                    };
                }
                const deferred = installDeferredWasmDevice(options);
                const track = new TrackNode('t1', makeDeps(ctx));
                track.addDevice('wasm-1', 'levain');
                const preview = captureDeviceParameterRuntimeWriteAuthority('t1', 'wasm-1', 'gain');
                withDeviceParameterRuntimeWriteOwner('t1', 'wasm-1', 'gain', preview.owner, () =>
                    track.updateParam('wasm-1', 'gain', 0.25)
                );
                track.updateParam('wasm-1', 'gain', 0.8);
                const obsoleteCurrent = preview.isCurrent();
                if (obsoleteCurrent) {
                    track.updateParam('wasm-1', 'gain', 0.1);
                }
                preview.release();
                const loaded = createLoadedDevice();
                deferred.resolve(loaded.device);

                expect(loaded.controller.setParam.mock.calls).toEqual([['gain', 0.8]]);
                expect(obsoleteCurrent).toBe(false);
                expect(preview.canCommit()).toBe(false);
            }
        );

        it.each(['ownerless', 'owned'] as const)(
            'refuses obsolete settlement after a later %s queued producer replaces its preview',
            (producer) => {
                installDeferredWasmDevice();
                const track = new TrackNode('t1', makeDeps(ctx));
                track.addDevice('wasm-1', 'levain');
                const preview = captureDeviceParameterRuntimeWriteAuthority('t1', 'wasm-1', 'gain');
                withDeviceParameterRuntimeWriteOwner('t1', 'wasm-1', 'gain', preview.owner, () =>
                    track.updateParam('wasm-1', 'gain', 0.25)
                );
                const newer = captureDeviceParameterRuntimeWriteAuthority('t1', 'wasm-1', 'gain');
                withDeviceParameterRuntimeWriteOwner(
                    't1',
                    'wasm-1',
                    'gain',
                    producer === 'owned' ? newer.owner : undefined,
                    () => track.updateParam('wasm-1', 'gain', 0.8)
                );

                expect(preview.isCurrent()).toBe(false);
                expect(preview.canCommit()).toBe(false);
                preview.release();
                expect(newer.canCommit()).toBe(producer === 'owned');
            }
        );

        it('clears obsolete pending cancellation authority after a later ready producer effectively writes', () => {
            installDeferredWasmDevice();
            const track = new TrackNode('t1', makeDeps(ctx));
            track.addDevice('wasm-1', 'levain');
            const preview = captureDeviceParameterRuntimeWriteAuthority('t1', 'wasm-1', 'gain');
            withDeviceParameterRuntimeWriteOwner('t1', 'wasm-1', 'gain', preview.owner, () =>
                track.updateParam('wasm-1', 'gain', 0.25)
            );
            track.removeDevice('wasm-1');
            const loaded = createLoadedDevice();
            track.strip.deviceNodes.push(loaded.device);
            const newer = captureDeviceParameterRuntimeWriteAuthority('t1', 'wasm-1', 'gain');
            withDeviceParameterRuntimeWriteOwner('t1', 'wasm-1', 'gain', newer.owner, () =>
                track.updateParam('wasm-1', 'gain', 0.8)
            );

            expect(preview.isCurrent()).toBe(false);
            expect(preview.canCommit()).toBe(false);
            expect(newer.isCurrent()).toBe(true);
            expect(newer.canCommit()).toBe(true);
        });

        it('retains the newer queued producer when a descriptor controller reenters its write route', () => {
            const queued = new Map<string, number>();
            const track = new TrackNode('t1', makeDeps(ctx));
            const preview = captureDeviceParameterRuntimeWriteAuthority('t1', 'wasm-1', 'gain');
            const newer = captureDeviceParameterRuntimeWriteAuthority('t1', 'wasm-1', 'gain');
            const deferred = installDeferredWasmDevice({
                controller: {
                    setParam: (name, value) => {
                        queued.set(name, value);
                        if (value === 0.25) {
                            withDeviceParameterRuntimeWriteOwner('t1', 'wasm-1', 'gain', newer.owner, () =>
                                track.updateParam('wasm-1', 'gain', 0.8)
                            );
                        }
                    },
                },
                beforeLoaded: (node) => {
                    for (const [name, value] of queued) {
                        node.controller?.setParam(name, value);
                    }
                },
            });
            track.addDevice('wasm-1', 'levain');
            withDeviceParameterRuntimeWriteOwner('t1', 'wasm-1', 'gain', preview.owner, () =>
                track.updateParam('wasm-1', 'gain', 0.25)
            );
            expect(preview.canCommit()).toBe(false);
            expect(newer.canCommit()).toBe(true);
            const loaded = createLoadedDevice();
            deferred.resolve(loaded.device);

            expect(loaded.controller.setParam.mock.calls).toEqual([['gain', 0.8]]);
            expect(preview.isCurrent()).toBe(false);
            expect(newer.isCurrent()).toBe(true);
        });

        it('retains a newer write reentered synchronously while replaying a generic placeholder promotion', () => {
            const deferred = installDeferredWasmDevice();
            const track = new TrackNode('t1', makeDeps(ctx));
            track.addDevice('wasm-1', 'levain');
            const preview = captureDeviceParameterRuntimeWriteAuthority('t1', 'wasm-1', 'gain');
            const newer = captureDeviceParameterRuntimeWriteAuthority('t1', 'wasm-1', 'gain');
            const sequenceKey = JSON.stringify(['t1', 'wasm-1', 'gain']);
            withDeviceParameterRuntimeWriteOwner('t1', 'wasm-1', 'gain', preview.owner, () =>
                track.updateParam('wasm-1', 'gain', 0.25)
            );

            const loaded = createLoadedDevice();
            let reentered = false;
            let sequenceBeforeReentrant: number | undefined;
            let sequenceAfterReentrant: number | undefined;
            let previewCanCommitDuringReplay: boolean | undefined;
            let newerCanCommitDuringReplay: boolean | undefined;
            loaded.controller.setParam.mockImplementation((_name: string, value: number) => {
                if (value === 0.25 && !reentered) {
                    reentered = true;
                    sequenceBeforeReentrant = deviceParameterRuntimeWriteSequences.get(sequenceKey);
                    withDeviceParameterRuntimeWriteOwner('t1', 'wasm-1', 'gain', newer.owner, () =>
                        track.updateParam('wasm-1', 'gain', 0.8)
                    );
                    sequenceAfterReentrant = deviceParameterRuntimeWriteSequences.get(sequenceKey);
                    previewCanCommitDuringReplay = preview.canCommit();
                    newerCanCommitDuringReplay = newer.canCommit();
                }
            });

            deferred.resolve(loaded.device);

            expect(sequenceAfterReentrant).toBe(sequenceBeforeReentrant);
            expect(previewCanCommitDuringReplay).toBe(false);
            expect(newerCanCommitDuringReplay).toBe(true);
            expect(loaded.controller.setParam.mock.calls).toEqual([
                ['gain', 0.25],
                ['gain', 0.8],
            ]);
            expect(preview.isCurrent()).toBe(false);
            expect(newer.isCurrent()).toBe(true);
            expect(newer.canCommit()).toBe(true);

            track.updateParam('wasm-1', 'gain', 0.9);
            expect(loaded.controller.setParam.mock.calls).toEqual([
                ['gain', 0.25],
                ['gain', 0.8],
                ['gain', 0.9],
            ]);
        });

        it('replays pending Fermenter patches between scalar writes and forwards ready patches directly', () => {
            const deferred = installDeferredWasmDevice({ deviceType: 'fermenter', requiresContent: false });
            const track = new TrackNode('t1', makeDeps(ctx));
            const patch = { filter_cutoff: 5000, macro0: 0.3 };
            const readyPatch = { filter_cutoff: 7000, macro0: 0.8 };
            const forwarded: (['param', string, number] | ['patch', Record<string, unknown>])[] = [];
            const loaded = createLoadedDevice();
            loaded.device.type = 'fermenter';
            loaded.device.controller = {
                ...loaded.controller,
                ready: true,
                setParam: (name, value) => forwarded.push(['param', name, value]),
                setPatch: (value) => forwarded.push(['patch', value]),
            };

            track.addDevice('wasm-1', 'fermenter');
            track.updateParam('wasm-1', 'filterCutoff', 1000);
            track.updatePatch('wasm-1', patch);
            track.updateParam('wasm-1', 'filterCutoff', 9000);
            expect(forwarded).toEqual([]);

            deferred.resolve(loaded.device);
            expect(forwarded).toEqual([
                ['param', 'filterCutoff', 1000],
                ['patch', patch],
                ['param', 'filterCutoff', 9000],
            ]);

            track.updatePatch('wasm-1', readyPatch);
            expect(forwarded).toEqual([
                ['param', 'filterCutoff', 1000],
                ['patch', patch],
                ['param', 'filterCutoff', 9000],
                ['patch', readyPatch],
            ]);
        });

        it('discards a pending Fermenter patch when the same device ID is replaced', () => {
            const oldGeneration = installDeferredWasmDevice({ deviceType: 'fermenter', requiresContent: false });
            const track = new TrackNode('t1', makeDeps(ctx));
            const oldPatch = { filter_cutoff: 1000, macro0: 0.2 };
            const newPatch = { filter_cutoff: 8000, macro0: 0.7 };
            const oldDevice = createLoadedDevice();
            const oldSetPatch = vi.fn();
            oldDevice.device.type = 'fermenter';
            oldDevice.device.controller = { ...oldDevice.controller, ready: true, setPatch: oldSetPatch };

            track.addDevice('wasm-1', 'fermenter');
            track.updatePatch('wasm-1', oldPatch);
            track.removeDevice('wasm-1');

            const newGeneration = installDeferredWasmDevice({ deviceType: 'fermenter', requiresContent: false });
            const newDevice = createLoadedDevice();
            const newSetPatch = vi.fn();
            newDevice.device.type = 'fermenter';
            newDevice.device.controller = { ...newDevice.controller, ready: true, setPatch: newSetPatch };
            track.addDevice('wasm-1', 'fermenter');
            track.updatePatch('wasm-1', newPatch);
            expect(oldSetPatch).not.toHaveBeenCalled();
            expect(newSetPatch).not.toHaveBeenCalled();

            oldGeneration.resolve(oldDevice.device);
            expect(oldDevice.dispose).toHaveBeenCalledOnce();
            newGeneration.resolve(newDevice.device);
            expect(oldSetPatch).not.toHaveBeenCalled();
            expect(newSetPatch).toHaveBeenCalledExactlyOnceWith(newPatch);
        });

        it('preserves ordering of reentered scheduled, param, and bypass writes during queued replay', () => {
            const deferred = installDeferredWasmDevice();
            const track = new TrackNode('t1', makeDeps(ctx));
            track.addDevice('wasm-1', 'levain');
            track.updateParam('wasm-1', 'gain', 0.25);

            const loaded = createLoadedDevice();
            let reentered = false;
            loaded.controller.setParam.mockImplementation((name: string, value: number) => {
                if (name === 'gain' && value === 0.25 && !reentered) {
                    reentered = true;
                    track.scheduleParam('wasm-1', 'tone', 0.4, 0.5);
                    track.updateParam('wasm-1', 'drive', 0.6);
                    track.updateBypass('wasm-1', true);
                }
            });

            deferred.resolve(loaded.device);

            expect(loaded.controller.setParam.mock.calls).toEqual([
                ['gain', 0.25],
                ['tone', 0.4, 24_000],
                ['drive', 0.6],
            ]);
            expect(loaded.controller.setBypass).toHaveBeenCalledWith(true);
            expect(loaded.device.bypassed).toBe(true);
        });

        it('applies a reentrant updateParam inside onDeviceLoaded directly to finalDn with applied receipt', () => {
            const deferred = installDeferredWasmDevice();
            const preview = captureDeviceParameterRuntimeWriteAuthority('t1', 'wasm-1', 'gain');
            const postSwap = captureDeviceParameterRuntimeWriteAuthority('t1', 'wasm-1', 'gain');
            const sequenceKey = JSON.stringify(['t1', 'wasm-1', 'gain']);
            let sequenceBeforeOnLoaded: number | undefined;
            const track = new TrackNode(
                't1',
                makeDeps(ctx, {
                    onDeviceLoaded: () => {
                        sequenceBeforeOnLoaded = deviceParameterRuntimeWriteSequences.get(sequenceKey);
                        withDeviceParameterRuntimeWriteOwner('t1', 'wasm-1', 'gain', postSwap.owner, () =>
                            track.updateParam('wasm-1', 'gain', 0.9)
                        );
                    },
                })
            );
            track.addDevice('wasm-1', 'levain');
            withDeviceParameterRuntimeWriteOwner('t1', 'wasm-1', 'gain', preview.owner, () =>
                track.updateParam('wasm-1', 'gain', 0.25)
            );

            const loaded = createLoadedDevice();
            deferred.resolve(loaded.device);

            expect(loaded.controller.setParam.mock.calls).toEqual([
                ['gain', 0.25],
                ['gain', 0.9],
            ]);
            expect(preview.isCurrent()).toBe(false);
            expect(postSwap.isCurrent()).toBe(true);
            expect(deviceParameterRuntimeWriteSequences.get(sequenceKey)).toBeGreaterThan(sequenceBeforeOnLoaded ?? -1);
        });

        it.each(['dispose', 'removeDevice'] as const)(
            'stops remaining queued writes and rejects finalDn on mid-replay %s',
            (action) => {
                const deferred = installDeferredWasmDevice();
                const onDeviceLoaded = vi.fn();
                const track = new TrackNode('t1', makeDeps(ctx, { onDeviceLoaded }));
                track.addDevice('wasm-1', 'levain');
                track.updateParam('wasm-1', 'gain', 0.25);
                track.updateParam('wasm-1', 'tone', 0.5);
                track.updateParam('wasm-1', 'drive', 0.75);

                const loaded = createLoadedDevice();
                loaded.controller.setParam.mockImplementation((name: string, value: number) => {
                    if (name === 'gain' && value === 0.25) {
                        if (action === 'dispose') {
                            track.dispose();
                        } else {
                            track.removeDevice('wasm-1');
                        }
                    }
                });

                deferred.resolve(loaded.device);

                expect(loaded.controller.setParam.mock.calls).toEqual([['gain', 0.25]]);
                expect(loaded.dispose).toHaveBeenCalledTimes(1);
                expect(loaded.node.disconnect).toHaveBeenCalled();
                expect(track.strip.deviceNodes).toEqual([]);
                expect(onDeviceLoaded).not.toHaveBeenCalled();
            }
        );

        it('throws, rolls back to placeholder, marks failed, and destroys finalDn on unbounded self-reentry', () => {
            const deferred = installDeferredWasmDevice();
            const track = new TrackNode('t1', makeDeps(ctx));
            track.addDevice('wasm-1', 'levain');
            track.updateParam('wasm-1', 'gain', 0.25);

            const loaded = createLoadedDevice();
            loaded.controller.setParam.mockImplementation(() => {
                track.updateParam('wasm-1', 'gain', 0.8);
            });

            expect(() => deferred.resolve(loaded.device)).toThrow('exceeded maximum reentrant promotion replay passes');
            expect(track.strip.deviceNodes[0]).toBe(deferred.placeholder);
            expect(track.getDeviceLoadState('wasm-1')).toBe('failed');
            expect(loaded.dispose).toHaveBeenCalledTimes(1);
        });

        it('rejects a trailing queued Grinder preset when an earlier replayed write throws', async () => {
            const deferred = installDeferredWasmDevice({
                deviceId: 'grinder-1',
                deviceType: 'grinder',
                controller: { setParam: vi.fn(), setPatch: vi.fn() },
                requiresContent: false,
            });
            const track = new TrackNode('t1', makeDeps(ctx));
            track.addDevice('grinder-1', 'grinder');
            track.updateParam('grinder-1', 'gain', 0.25);
            const preset = {
                parameters: [{ parameterId: 'gain', value: 0.7 }],
                overrides: [],
                neural: { neuralModelMode: 'builtin' },
            };
            const presetPromise = track.applyGrinderPreset('grinder-1', preset);

            const node = createMockAudioNode('gain');
            const controller = {
                setParam: vi.fn(() => {
                    throw new Error('param replay failed');
                }),
                setPatch: vi.fn(),
                applyGrinderPreset: vi.fn(async () => {}),
            };
            const loaded: BuiltinDeviceNode = {
                deviceId: 'grinder-1',
                type: 'grinder',
                nodes: [node],
                inputNode: node,
                outputNode: node,
                controller,
            };

            expect(() => deferred.resolve(loaded)).toThrow('param replay failed');
            await expect(presetPromise).rejects.toThrow('Grinder was replaced before its preset could be applied');
            expect(controller.applyGrinderPreset).not.toHaveBeenCalled();
        });

        it('applies Grinder patch and preset writes from onDeviceLoaded directly to finalDn', async () => {
            const deferred = installDeferredWasmDevice({
                deviceId: 'grinder-1',
                deviceType: 'grinder',
                controller: { setParam: vi.fn(), setPatch: vi.fn() },
                requiresContent: false,
            });
            const preset = {
                parameters: [{ parameterId: 'gain', value: 0.7 }],
                overrides: [],
                neural: { neuralModelMode: 'builtin' },
            };
            let presetPromise: Promise<void> | undefined;
            const track = new TrackNode(
                't1',
                makeDeps(ctx, {
                    onDeviceLoaded: () => {
                        track.updatePatch('grinder-1', { neuralModelMode: 'builtin' });
                        presetPromise = track.applyGrinderPreset('grinder-1', preset);
                    },
                })
            );
            track.addDevice('grinder-1', 'grinder');

            const node = createMockAudioNode('gain');
            const controller = {
                setParam: vi.fn(),
                setPatch: vi.fn(),
                applyGrinderPreset: vi.fn(async () => {}),
            };
            const loaded: BuiltinDeviceNode = {
                deviceId: 'grinder-1',
                type: 'grinder',
                nodes: [node],
                inputNode: node,
                outputNode: node,
                controller,
            };

            deferred.resolve(loaded);

            expect(controller.setPatch).toHaveBeenCalledExactlyOnceWith({ neuralModelMode: 'builtin' });
            expect(controller.applyGrinderPreset).toHaveBeenCalledExactlyOnceWith(preset);
            await expect(presetPromise).resolves.toBeUndefined();
        });

        it('keeps a same-id successor pending when replay replaces the device and then throws', () => {
            const generationA = installDeferredWasmDevice();
            const track = new TrackNode('t1', makeDeps(ctx));
            track.addDevice('wasm-1', 'levain');
            track.updateParam('wasm-1', 'gain', 0.25);

            let generationB: ReturnType<typeof installDeferredWasmDevice> | undefined;
            const loadedA = createLoadedDevice();
            loadedA.controller.setParam.mockImplementation(() => {
                track.removeDevice('wasm-1');
                generationB = installDeferredWasmDevice();
                track.addDevice('wasm-1', 'levain');
                throw new Error('replay failed after replacement');
            });

            expect(() => generationA.resolve(loadedA.device)).toThrow('replay failed after replacement');
            if (!generationB) {
                throw new Error('expected generation B to be installed');
            }
            expect(generationB.signal?.aborted).toBe(false);
            expect(track.strip.deviceNodes).toEqual([generationB.placeholder]);
            expect(track.getDeviceLoadState('wasm-1')).toBe('pending');
            expect(loadedA.dispose).toHaveBeenCalledTimes(1);
        });

        it('does not stamp or leak pending ownership for an unapplied write reentered by setBypass on a descriptor-owned placeholder', () => {
            const queued: Array<[string, number]> = [];
            const deferred = installDeferredWasmDevice({
                controller: {
                    setParam: (name, value) => {
                        queued.push([name, value]);
                    },
                },
                beforeLoaded: (node) => {
                    for (const [name, value] of queued) {
                        node.controller?.setParam(name, value);
                    }
                },
            });
            const track = new TrackNode('t1', makeDeps(ctx));
            track.addDevice('wasm-1', 'levain');
            const initial = captureDeviceParameterRuntimeWriteAuthority('t1', 'wasm-1', 'gain');
            const sequenceKey = JSON.stringify(['t1', 'wasm-1', 'gain']);
            withDeviceParameterRuntimeWriteOwner('t1', 'wasm-1', 'gain', initial.owner, () =>
                track.updateParam('wasm-1', 'gain', 0.25)
            );
            track.updateBypass('wasm-1', true);

            const loaded = createLoadedDevice();
            let sequenceBeforeReentry: number | undefined;
            let sequenceAfterReentry: number | undefined;
            let newer: ReturnType<typeof captureDeviceParameterRuntimeWriteAuthority> | undefined;
            let otherParam: ReturnType<typeof captureDeviceParameterRuntimeWriteAuthority> | undefined;
            loaded.controller.setBypass.mockImplementation(() => {
                sequenceBeforeReentry = deviceParameterRuntimeWriteSequences.get(sequenceKey);
                newer = captureDeviceParameterRuntimeWriteAuthority('t1', 'wasm-1', 'gain');
                otherParam = captureDeviceParameterRuntimeWriteAuthority('t1', 'wasm-1', 'tone');
                withDeviceParameterRuntimeWriteOwner('t1', 'wasm-1', 'gain', newer.owner, () =>
                    track.updateParam('wasm-1', 'gain', 0.8)
                );
                withDeviceParameterRuntimeWriteOwner('t1', 'wasm-1', 'tone', otherParam.owner, () =>
                    track.updateParam('wasm-1', 'tone', 0.4)
                );
                sequenceAfterReentry = deviceParameterRuntimeWriteSequences.get(sequenceKey);
            });

            deferred.resolve(loaded.device);

            expect(loaded.controller.setBypass).toHaveBeenCalledWith(true);
            expect(loaded.controller.setParam.mock.calls).toEqual([['gain', 0.25]]);
            expect(sequenceAfterReentry).toBe(sequenceBeforeReentry);
            expect(deviceParameterRuntimeWriteSequences.get(sequenceKey)).toBe(sequenceBeforeReentry);
            expect(newer?.isCurrent()).toBe(false);
            expect(otherParam?.isCurrent()).toBe(false);
            expect(initial.canCommit()).toBe(true);
        });

        it('does not remove or destroy finalDn twice when onDeviceLoaded removes it and then throws', () => {
            const deferred = installDeferredWasmDevice({ requiresContent: false });
            const onDeviceRemoved = vi.fn();
            const track = new TrackNode(
                't1',
                makeDeps(ctx, {
                    onDeviceRemoved,
                    onDeviceLoaded: () => {
                        track.removeDevice('wasm-1');
                        throw new Error('onDeviceLoaded failed after remove');
                    },
                })
            );
            track.addDevice('wasm-1', 'levain');
            const loaded = createLoadedDevice();

            expect(() => deferred.resolve(loaded.device)).toThrow('onDeviceLoaded failed after remove');
            expect(onDeviceRemoved).toHaveBeenCalledTimes(1);
            expect(loaded.controller.destroy).toHaveBeenCalledTimes(1);
            expect(loaded.dispose).not.toHaveBeenCalled();
            expect(track.strip.deviceNodes).toEqual([]);
        });

        it('retains cancellable pending ownership without displacing a current effective producer', () => {
            const deferred = installDeferredWasmDevice();
            const track = new TrackNode('t1', makeDeps(ctx));
            track.addDevice('wasm-1', 'levain');
            const preview = captureDeviceParameterRuntimeWriteAuthority('t1', 'wasm-1', 'gain');
            withDeviceParameterRuntimeWriteOwner('t1', 'wasm-1', 'gain', preview.owner, () =>
                track.updateParam('wasm-1', 'gain', 0.25)
            );
            expect(preview.isCurrent()).toBe(true);
            const loaded = createLoadedDevice();
            deferred.resolve(loaded.device);
            expect(loaded.controller.setParam).toHaveBeenCalledWith('gain', 0.25);
            expect(preview.isCurrent()).toBe(true);
        });

        it('replays placeholder parameter writes once and in order when a wasm device resolves', async () => {
            const deferred = installDeferredWasmDevice();
            const pendingDevicePromises = new Set<Promise<unknown>>();
            const onDeviceLoaded = vi.fn();
            const track = new TrackNode('t1', makeDeps(ctx, { pendingDevicePromises, onDeviceLoaded }));

            track.addDevice('wasm-1', 'levain');
            expect(mocks.findReleasedWasmDescriptor).toHaveBeenCalledWith('levain', expect.any(Function));
            track.updateParam('wasm-1', 'gain', 0.25);
            track.updateParam('wasm-1', 'tone', 0.75);
            track.updateBypass('wasm-1', true);

            expect(track.strip.deviceNodes[0]).toBe(deferred.placeholder);
            expect(track.getDeviceLoadState('wasm-1')).toBe('pending');
            expect(pendingDevicePromises.size).toBe(1);

            const loaded = createLoadedDevice();
            deferred.resolve(loaded.device);
            expect(track.strip.deviceNodes[0]).toBe(loaded.device);
            expect(loaded.controller.setParam.mock.calls).toEqual([
                ['gain', 0.25],
                ['tone', 0.75],
            ]);
            expect(loaded.controller.setBypass).toHaveBeenCalledWith(true);
            expect(loaded.device.bypassed).toBe(true);
            expect(onDeviceLoaded).toHaveBeenCalledWith('t1', loaded.device);
            expect(track.getDeviceLoadState('wasm-1')).toBe('pending');
            deferred.settleContent('ready');
            expect(track.getDeviceLoadState('wasm-1')).toBe('pending');
            await Promise.resolve();
            expect(track.getDeviceLoadState('wasm-1')).toBe('ready');

            deferred.settle();
            await Promise.resolve();
            await Promise.resolve();
            expect(pendingDevicePromises.size).toBe(0);
        });

        it('preserves scheduled placeholder order while coalescing only immediate runs on promotion', () => {
            const deferred = installDeferredWasmDevice();
            const track = new TrackNode('t1', makeDeps(ctx));

            track.addDevice('wasm-1', 'levain');
            track.updateParam('wasm-1', 'drive', 0.2);
            track.updateParam('wasm-1', 'drive', 0.8);
            track.scheduleParam('wasm-1', 'tone', 0.3, 0);
            track.updateParam('wasm-1', 'tone', 0.7);

            const loaded = createLoadedDevice();
            deferred.resolve(loaded.device);

            expect(loaded.controller.setParam.mock.calls).toEqual([
                ['drive', 0.8],
                ['tone', 0.3, 0],
                ['tone', 0.7],
            ]);
        });

        it('preserves A/B/A immediate placeholder writes on promotion', () => {
            const deferred = installDeferredWasmDevice();
            const track = new TrackNode('t1', makeDeps(ctx));

            track.addDevice('wasm-1', 'levain');
            track.updateParam('wasm-1', 'drive', 0.1);
            track.updateParam('wasm-1', 'tone', 0.2);
            track.updateParam('wasm-1', 'drive', 0.9);

            const loaded = createLoadedDevice();
            deferred.resolve(loaded.device);

            expect(loaded.controller.setParam.mock.calls).toEqual([
                ['drive', 0.1],
                ['tone', 0.2],
                ['drive', 0.9],
            ]);
        });

        it('reports exactly one owner-owned graph mutation when an async placeholder promotes and rebuilds', async () => {
            const deferred = installDeferredWasmDevice({ requiresContent: false });
            const onAsyncRuntimeGraphMutation = vi.fn();
            const track = new TrackNode('t1', makeDeps(ctx, { onAsyncRuntimeGraphMutation }));
            track.addDevice('wasm-1', 'levain');

            deferred.resolve(createLoadedDevice().device);
            await Promise.resolve();

            expect(onAsyncRuntimeGraphMutation).toHaveBeenCalledTimes(1);
            expect(onAsyncRuntimeGraphMutation).toHaveBeenCalledWith(
                expect.objectContaining({ application: 'applied' })
            );
        });

        it('reports reconciliation truth after a promoted async node rebuild fails and rolls back', async () => {
            const deferred = installDeferredWasmDevice({ requiresContent: false });
            const onAsyncRuntimeGraphMutation = vi.fn();
            const track = new TrackNode('t1', makeDeps(ctx, { onAsyncRuntimeGraphMutation }));
            track.addDevice('wasm-1', 'levain');
            vi.spyOn(track, 'rebuildChain').mockImplementationOnce(() => {
                throw new Error('promoted graph failed');
            });

            deferred.resolve(createLoadedDevice().device);
            await Promise.resolve();

            expect(onAsyncRuntimeGraphMutation).toHaveBeenNthCalledWith(
                1,
                expect.objectContaining({ application: 'applied' })
            );
            expect(onAsyncRuntimeGraphMutation).toHaveBeenNthCalledWith(
                2,
                expect.objectContaining({ application: 'needs-reconcile' })
            );
        });

        it('reports a settled descriptor-owned placeholder that never loaded as failed', async () => {
            const deferred = installDeferredWasmDevice({ controller: { setParam: vi.fn() } });
            const readinessDiagnostics = createDeviceReadinessDiagnostics();
            const track = new TrackNode('t1', makeDeps(ctx, { readinessDiagnostics }));

            track.addDevice('wasm-1', 'levain');
            expect(track.getDeviceLoadState('wasm-1')).toBe('pending');

            deferred.settle();
            await Promise.resolve();
            await Promise.resolve();

            expect(track.getDeviceLoadState('wasm-1')).toBe('failed');
            expect(readinessDiagnostics.snapshot()).toMatchObject({
                counts: { requested: 1, failed: 1 },
                devices: [{ deviceId: 'wasm-1', status: 'failed', failureStage: 'node' }],
            });
        });

        it('recovers a terminally failed loaded device once and preserves its bypass', async () => {
            const parameterIds = Object.freeze(['drive', 'neuralCustomInputDrive']);
            const deferred = installDeferredWasmDevice({ deviceId: 'grinder-1', deviceType: 'grinder' });
            const readinessDiagnostics = createDeviceReadinessDiagnostics();
            const onAsyncRuntimeGraphMutation = vi.fn();
            const track = new TrackNode('t1', makeDeps(ctx, { readinessDiagnostics, onAsyncRuntimeGraphMutation }));
            track.addDevice('first', 'builtin-gain');
            track.addDevice('grinder-1', 'grinder', undefined, ['first'], parameterIds);
            track.addDevice('last', 'builtin-gain');
            const loaded = createLoadedDevice('grinder-1');
            deferred.resolve(loaded.device);
            deferred.settleContent('ready');
            deferred.settle();
            await Promise.resolve();
            await Promise.resolve();
            expect(track.getDeviceLoadState('grinder-1')).toBe('ready');
            track.updateBypass('grinder-1', true);

            deferred.fail(loaded.device);
            await Promise.resolve();

            expect(deferred.generationCount).toBe(2);
            expect(track.strip.deviceNodes.map((device) => device.deviceId)).toEqual(['first', 'grinder-1', 'last']);
            expect(track.strip.deviceNodes[1]).toBe(deferred.placeholder);
            expect(track.getDeviceLoadState('grinder-1')).toBe('pending');
            expect(deferred.controlTarget(1)).toEqual({
                trackId: 't1',
                deviceId: 'grinder-1',
                deviceType: 'grinder',
                parameterIds,
            });
            expect(onAsyncRuntimeGraphMutation.mock.calls.map(([mutation]) => mutation.application)).toEqual([
                'applied',
                'needs-reconcile',
                'needs-reconcile',
            ]);

            const recovered = createLoadedDevice('grinder-1');
            deferred.resolve(recovered.device);
            deferred.settleContent('ready');
            deferred.settle();
            await Promise.resolve();
            await Promise.resolve();

            expect(track.strip.deviceNodes.map((device) => device.deviceId)).toEqual(['first', 'grinder-1', 'last']);
            expect(track.strip.deviceNodes[1]).toBe(recovered.device);
            expect(track.getDeviceLoadState('grinder-1')).toBe('ready');
            expect(recovered.controller.setBypass).toHaveBeenCalledWith(true);

            deferred.fail(recovered.device);
            await Promise.resolve();

            expect(deferred.generationCount).toBe(2);
            expect(track.strip.deviceNodes[1]).toBe(deferred.placeholder);
            expect(track.getDeviceLoadState('grinder-1')).toBe('failed');
            const diagnostics = readinessDiagnostics.snapshot();
            const failedDevice = diagnostics.devices.find((device) => device.deviceId === 'grinder-1');
            // Both synchronous gains and both content-settled grinder generations became playable.
            expect(diagnostics.counts).toMatchObject({ requested: 4, playableReady: 4, failed: 2 });
            expect(failedDevice).toMatchObject({ deviceId: 'grinder-1', status: 'failed', failureStage: 'runtime' });
        });

        it('cancels queued runtime recovery when the failed slot is removed', async () => {
            const deferred = installDeferredWasmDevice();
            const track = new TrackNode('t1', makeDeps(ctx));
            track.addDevice('wasm-1', 'levain');
            const loaded = createLoadedDevice();
            deferred.resolve(loaded.device);
            deferred.settle();
            await Promise.resolve();
            await Promise.resolve();

            deferred.fail(loaded.device);
            track.removeDevice('wasm-1');
            await Promise.resolve();

            expect(deferred.generationCount).toBe(1);
            expect(track.strip.deviceNodes).toEqual([]);
        });

        it('keeps a live device with failed content observable until removal', () => {
            const deferred = installDeferredWasmDevice({ deviceType: 'builtin-crumbs' });
            const readinessDiagnostics = createDeviceReadinessDiagnostics();
            const track = new TrackNode('t1', makeDeps(ctx, { readinessDiagnostics }));
            track.addDevice('wasm-1', 'builtin-crumbs');
            deferred.resolve(createLoadedDevice().device);

            deferred.settleContent('failed');

            expect(track.getDeviceLoadState('wasm-1')).toBe('failed');
            expect(readinessDiagnostics.snapshot()).toMatchObject({
                counts: { requested: 1, failed: 1 },
                devices: [{ deviceId: 'wasm-1', status: 'failed', failureStage: 'content' }],
            });
            expect(deferred.signal?.aborted).toBe(false);

            track.removeDevice('wasm-1');
            expect(deferred.signal?.aborted).toBe(true);
            expect(readinessDiagnostics.snapshot().devices).toEqual([]);
        });

        it('marks a timed-out descriptor load failed and rejects its late result', () => {
            const deferred = installDeferredWasmDevice({ controller: { setParam: vi.fn() } });
            const pendingDevicePromises = new Set<Promise<unknown>>();
            const readinessDiagnostics = createDeviceReadinessDiagnostics();
            const track = new TrackNode('t1', makeDeps(ctx, { pendingDevicePromises, readinessDiagnostics }));
            track.addDevice('wasm-1', 'levain');

            track.timeoutPendingDeviceLoads(pendingDevicePromises);

            expect(track.getDeviceLoadState('wasm-1')).toBe('failed');
            expect(pendingDevicePromises.size).toBe(0);
            expect(deferred.signal?.aborted).toBe(true);
            expect(readinessDiagnostics.snapshot()).toMatchObject({
                counts: { requested: 1, failed: 1 },
                devices: [{ deviceId: 'wasm-1', status: 'failed', failureStage: 'node' }],
            });
            const loaded = createLoadedDevice();
            deferred.resolve(loaded.device);
            expect(loaded.dispose).toHaveBeenCalledTimes(1);
        });

        it('aborts a timed-out content load after publishing its node', async () => {
            const deferred = installDeferredWasmDevice({ deviceType: 'builtin-crumbs' });
            const readinessDiagnostics = createDeviceReadinessDiagnostics();
            const pendingDevicePromises = new Set<Promise<unknown>>();
            const track = new TrackNode('t1', makeDeps(ctx, { pendingDevicePromises, readinessDiagnostics }));
            track.addDevice('wasm-1', 'builtin-crumbs');
            const loaded = createLoadedDevice();
            deferred.resolve(loaded.device);
            await Promise.resolve();

            track.timeoutPendingDeviceLoads(pendingDevicePromises);
            await Promise.resolve();

            expect(deferred.signal?.aborted).toBe(true);
            expect(track.strip.deviceNodes[0]).toBe(deferred.placeholder);
            expect(loaded.controller.destroy).toHaveBeenCalledTimes(1);
            expect(loaded.dispose).not.toHaveBeenCalled();
            expect(readinessDiagnostics.snapshot()).toMatchObject({
                counts: { requested: 1, failed: 1 },
                devices: [{ deviceId: 'wasm-1', status: 'failed', failureStage: 'content' }],
            });
        });

        it('keeps a same-id replacement installed by the rollback mutation callback', async () => {
            const generationA = installDeferredWasmDevice({ deviceType: 'builtin-crumbs' });
            const readinessDiagnostics = createDeviceReadinessDiagnostics();
            const pendingDevicePromises = new Set<Promise<unknown>>();
            let track: TrackNode;
            let generationB: ReturnType<typeof installDeferredWasmDevice> | undefined;
            const onAsyncRuntimeGraphMutation: NonNullable<TrackNodeDeps['onAsyncRuntimeGraphMutation']> = (
                mutation
            ) => {
                if (mutation.application !== 'needs-reconcile' || generationB) {
                    return;
                }
                track.removeDevice('wasm-1');
                generationB = installDeferredWasmDevice({ deviceType: 'builtin-crumbs' });
                track.addDevice('wasm-1', 'builtin-crumbs');
            };
            track = new TrackNode(
                't1',
                makeDeps(ctx, { pendingDevicePromises, readinessDiagnostics, onAsyncRuntimeGraphMutation })
            );
            track.addDevice('wasm-1', 'builtin-crumbs');
            const loadedA = createLoadedDevice();
            generationA.resolve(loadedA.device);
            await Promise.resolve();
            const capturedPromises = new Set(pendingDevicePromises);

            track.timeoutPendingDeviceLoads(capturedPromises);

            if (!generationB) {
                throw new Error('Expected the rollback mutation callback to install generation B');
            }
            expect(generationA.signal?.aborted).toBe(true);
            expect(loadedA.controller.destroy).toHaveBeenCalledOnce();
            expect(loadedA.dispose).not.toHaveBeenCalled();
            expect(generationB.signal?.aborted).toBe(false);
            expect(track.strip.deviceNodes).toEqual([generationB.placeholder]);
            expect(readinessDiagnostics.snapshot().devices).toMatchObject([
                { deviceId: 'wasm-1', status: 'node-pending' },
            ]);

            const loadedB = createLoadedDevice();
            generationB.resolve(loadedB.device);
            generationB.settleContent('ready');
            generationB.settle();
            await Promise.resolve();
            await Promise.resolve();

            expect(generationB.signal?.aborted).toBe(false);
            expect(loadedB.controller.destroy).not.toHaveBeenCalled();
            expect(track.strip.deviceNodes).toEqual([loadedB.device]);
            expect(readinessDiagnostics.snapshot().devices).toMatchObject([
                { deviceId: 'wasm-1', status: 'ready', failureStage: null },
            ]);
        });

        it('finds the captured node again when the rollback mutation callback shifts its slot', async () => {
            const deferred = installDeferredWasmDevice({ deviceType: 'builtin-crumbs' });
            const readinessDiagnostics = createDeviceReadinessDiagnostics();
            const pendingDevicePromises = new Set<Promise<unknown>>();
            let track: TrackNode;
            let inserted = false;
            const onAsyncRuntimeGraphMutation: NonNullable<TrackNodeDeps['onAsyncRuntimeGraphMutation']> = (
                mutation
            ) => {
                if (mutation.application !== 'needs-reconcile' || inserted) {
                    return;
                }
                inserted = true;
                track.addDevice('prefix', 'builtin-gain', undefined, []);
            };
            track = new TrackNode(
                't1',
                makeDeps(ctx, { pendingDevicePromises, readinessDiagnostics, onAsyncRuntimeGraphMutation })
            );
            track.addDevice('wasm-1', 'builtin-crumbs');
            const loaded = createLoadedDevice();
            deferred.resolve(loaded.device);
            await Promise.resolve();
            const capturedPromises = new Set(pendingDevicePromises);

            track.timeoutPendingDeviceLoads(capturedPromises);
            await Promise.resolve();

            expect(deferred.signal?.aborted).toBe(true);
            expect(loaded.controller.destroy).toHaveBeenCalledOnce();
            expect(loaded.dispose).not.toHaveBeenCalled();
            expect(track.strip.deviceNodes.map((device) => device.deviceId)).toEqual(['prefix', 'wasm-1']);
            expect(track.strip.deviceNodes[1]).toBe(deferred.placeholder);
            expect(readinessDiagnostics.snapshot().devices).toMatchObject([
                { deviceId: 'prefix', status: 'ready', failureStage: null },
                { deviceId: 'wasm-1', status: 'failed', failureStage: 'content' },
            ]);
        });

        it('classifies a timeout before the published node joins the graph', () => {
            const deferred = installDeferredWasmDevice({ deviceType: 'builtin-crumbs' });
            const readinessDiagnostics = createDeviceReadinessDiagnostics();
            const pendingDevicePromises = new Set<Promise<unknown>>();
            const track = new TrackNode('t1', makeDeps(ctx, { pendingDevicePromises, readinessDiagnostics }));
            track.addDevice('wasm-1', 'builtin-crumbs');
            deferred.resolve(createLoadedDevice().device);

            track.timeoutPendingDeviceLoads(pendingDevicePromises);

            expect(deferred.signal?.aborted).toBe(true);
            expect(readinessDiagnostics.snapshot()).toMatchObject({
                counts: { requested: 1, failed: 1 },
                devices: [{ deviceId: 'wasm-1', status: 'failed', failureStage: 'graph' }],
            });
        });

        it('preserves the descriptor-owned Proof parameter barrier', () => {
            const pendingParams: Array<[string, number]> = [];
            const order: string[] = [];
            const deferred = installDeferredWasmDevice({
                deviceId: 'proof-1',
                deviceType: 'proof',
                controller: { setParam: (name, value) => pendingParams.push([name, value]) },
                beforeLoaded: (finalDn) => {
                    for (const [name, value] of pendingParams) {
                        finalDn.controller?.setParam(name, value);
                    }
                    order.push('syncProofPatch');
                },
            });
            const track = new TrackNode('t1', makeDeps(ctx));
            track.addDevice('proof-1', 'proof');
            track.updateParam('proof-1', 'lim_ceiling', -1.5);
            const loaded = createLoadedDevice('proof-1');
            loaded.controller.setParam.mockImplementation(() => order.push('queuedParam'));

            deferred.resolve(loaded.device);

            expect(order).toEqual(['queuedParam', 'syncProofPatch']);
        });

        it('invalidates a removed placeholder and destroys its late wasm result', async () => {
            const deferred = installDeferredWasmDevice();
            const pendingDevicePromises = new Set<Promise<unknown>>();
            const onDeviceLoaded = vi.fn();
            const onAsyncRuntimeGraphMutation = vi.fn();
            const readinessDiagnostics = createDeviceReadinessDiagnostics();
            const track = new TrackNode(
                't1',
                makeDeps(ctx, {
                    pendingDevicePromises,
                    onDeviceLoaded,
                    onAsyncRuntimeGraphMutation,
                    readinessDiagnostics,
                })
            );
            track.addDevice('wasm-1', 'levain');
            const scheduleRebuild = vi.spyOn(track, 'scheduleRebuildChain');

            track.removeDevice('wasm-1');

            expect(track.strip.deviceNodes).toHaveLength(0);
            expect(pendingDevicePromises.size).toBe(0);
            const loaded = createLoadedDevice();
            deferred.resolve(loaded.device);
            expect(loaded.dispose).toHaveBeenCalledTimes(1);
            expect(loaded.controller.destroy).not.toHaveBeenCalled();
            expect(loaded.node.disconnect).toHaveBeenCalled();
            expect(scheduleRebuild).not.toHaveBeenCalled();
            expect(onDeviceLoaded).not.toHaveBeenCalled();
            expect(onAsyncRuntimeGraphMutation).not.toHaveBeenCalled();
            expect(readinessDiagnostics.snapshot()).toMatchObject({
                counts: { requested: 1, cancelled: 1 },
                devices: [],
            });

            deferred.settle();
            await Promise.resolve();
        });

        it('rejects a late wasm completion after disposal reported an early strip fault', async () => {
            const deferred = installDeferredWasmDevice();
            const pendingDevicePromises = new Set<Promise<unknown>>();
            const readinessDiagnostics = createDeviceReadinessDiagnostics();
            const onDeviceLoaded = vi.fn();
            const onAsyncRuntimeGraphMutation = vi.fn();
            const track = new TrackNode(
                't1',
                makeDeps(ctx, {
                    pendingDevicePromises,
                    readinessDiagnostics,
                    onDeviceLoaded,
                    onAsyncRuntimeGraphMutation,
                })
            );
            track.addDevice('wasm-1', 'levain');
            const capturedPromises = [...pendingDevicePromises];
            expect(capturedPromises).toHaveLength(1);
            const scheduleRebuild = vi.spyOn(track, 'scheduleRebuildChain');
            const fault = new Error('strip disconnect failed');
            vi.mocked(track.strip.preFaderTap.disconnect).mockImplementationOnce(() => {
                throw fault;
            });

            expect(captureFailure(() => track.dispose())).toBe(fault);

            expect(deferred.signal?.aborted).toBe(true);
            expect(pendingDevicePromises.size).toBe(0);
            expect(readinessDiagnostics.snapshot().devices).toEqual([]);
            const loaded = createLoadedDevice();
            deferred.resolve(loaded.device);
            deferred.settle();
            await Promise.all(capturedPromises);

            expect(loaded.dispose).toHaveBeenCalledTimes(1);
            expect(loaded.controller.destroy).not.toHaveBeenCalled();
            expect(loaded.node.disconnect).toHaveBeenCalledTimes(1);
            expect(track.strip.deviceNodes).toEqual([]);
            expect(scheduleRebuild).not.toHaveBeenCalled();
            expect(onDeviceLoaded).not.toHaveBeenCalled();
            expect(onAsyncRuntimeGraphMutation).not.toHaveBeenCalled();
            expect(pendingDevicePromises.size).toBe(0);
            expect(readinessDiagnostics.snapshot()).toMatchObject({
                counts: { requested: 1, cancelled: 1 },
                devices: [],
            });
        });

        it('aborts every pending generation and clears ownership when readiness cancellation throws', async () => {
            const first = installDeferredWasmDevice({ deviceId: 'wasm-1' });
            const pendingDevicePromises = new Set<Promise<unknown>>();
            const readinessDiagnostics = createDeviceReadinessDiagnostics();
            const onDeviceLoaded = vi.fn();
            const onAsyncRuntimeGraphMutation = vi.fn();
            const track = new TrackNode(
                't1',
                makeDeps(ctx, {
                    pendingDevicePromises,
                    readinessDiagnostics,
                    onDeviceLoaded,
                    onAsyncRuntimeGraphMutation,
                })
            );
            track.addDevice('wasm-1', 'levain');
            const second = installDeferredWasmDevice({ deviceId: 'wasm-2' });
            track.addDevice('wasm-2', 'levain');
            const capturedPromises = [...pendingDevicePromises];
            expect(capturedPromises).toHaveLength(2);
            const fault = new Error('readiness cancellation failed');
            const cancel = vi.spyOn(readinessDiagnostics, 'cancel').mockImplementationOnce(() => {
                throw fault;
            });
            const scheduleRebuild = vi.spyOn(track, 'scheduleRebuildChain');

            expect(captureFailure(() => track.dispose())).toBe(fault);

            expect(first.signal?.aborted).toBe(true);
            expect(second.signal?.aborted).toBe(true);
            expect(cancel).toHaveBeenCalledTimes(4);
            expect(pendingDevicePromises.size).toBe(0);
            expect(readinessDiagnostics.snapshot().devices).toEqual([]);
            const loadedFirst = createLoadedDevice('wasm-1');
            const loadedSecond = createLoadedDevice('wasm-2');
            first.resolve(loadedFirst.device);
            second.resolve(loadedSecond.device);
            first.settle();
            second.settle();
            await Promise.all(capturedPromises);

            for (const loaded of [loadedFirst, loadedSecond]) {
                expect(loaded.dispose).toHaveBeenCalledTimes(1);
                expect(loaded.node.disconnect).toHaveBeenCalledTimes(1);
            }
            expect(track.strip.deviceNodes).toEqual([]);
            expect(pendingDevicePromises.size).toBe(0);
            expect(readinessDiagnostics.snapshot().devices).toEqual([]);
            expect(scheduleRebuild).not.toHaveBeenCalled();
            expect(onDeviceLoaded).not.toHaveBeenCalled();
            expect(onAsyncRuntimeGraphMutation).not.toHaveBeenCalled();
        });

        it('does not report or resurrect an async device after its track node is disposed', () => {
            const deferred = installDeferredWasmDevice();
            const onAsyncRuntimeGraphMutation = vi.fn();
            const track = new TrackNode('t1', makeDeps(ctx, { onAsyncRuntimeGraphMutation }));
            track.addDevice('wasm-1', 'levain');
            track.dispose();
            const loaded = createLoadedDevice();

            deferred.resolve(loaded.device);

            expect(track.strip.deviceNodes).toEqual([]);
            expect(loaded.dispose).toHaveBeenCalledTimes(1);
            expect(onAsyncRuntimeGraphMutation).not.toHaveBeenCalled();
        });

        it('does not report a second mutation when an already-promoted generation repeats its completion', async () => {
            const deferred = installDeferredWasmDevice({ requiresContent: false });
            const onAsyncRuntimeGraphMutation = vi.fn();
            const track = new TrackNode('t1', makeDeps(ctx, { onAsyncRuntimeGraphMutation }));
            track.addDevice('wasm-1', 'levain');
            deferred.resolve(createLoadedDevice().device);
            await Promise.resolve();
            const mutationCount = onAsyncRuntimeGraphMutation.mock.calls.length;
            const duplicate = createLoadedDevice();

            deferred.resolve(duplicate.device);

            expect(duplicate.dispose).toHaveBeenCalledTimes(1);
            expect(onAsyncRuntimeGraphMutation).toHaveBeenCalledTimes(mutationCount);
        });

        it('keeps same-id replacement readiness when a removed generation resolves late', async () => {
            const oldGeneration = installDeferredWasmDevice();
            const pendingDevicePromises = new Set<Promise<unknown>>();
            const readinessDiagnostics = createDeviceReadinessDiagnostics();
            const onAsyncRuntimeGraphMutation = vi.fn();
            const track = new TrackNode(
                't1',
                makeDeps(ctx, { pendingDevicePromises, readinessDiagnostics, onAsyncRuntimeGraphMutation })
            );
            track.addDevice('wasm-1', 'levain');

            track.removeDevice('wasm-1');
            const newGeneration = installDeferredWasmDevice();
            track.addDevice('wasm-1', 'levain');
            const newDevice = createLoadedDevice();
            newGeneration.resolve(newDevice.device);
            await Promise.resolve();
            const mutationsAfterCurrentPromotion = onAsyncRuntimeGraphMutation.mock.calls.length;

            expect(readinessDiagnostics.snapshot()).toMatchObject({
                counts: { requested: 2 },
                devices: [{ deviceId: 'wasm-1', status: 'content-pending' }],
            });

            const oldDevice = createLoadedDevice();
            oldGeneration.resolve(oldDevice.device);

            expect(oldDevice.dispose).toHaveBeenCalledTimes(1);
            expect(oldDevice.node.disconnect).toHaveBeenCalled();
            expect(track.strip.deviceNodes).toEqual([newDevice.device]);
            expect(onAsyncRuntimeGraphMutation).toHaveBeenCalledTimes(mutationsAfterCurrentPromotion);
            expect(readinessDiagnostics.snapshot().devices).toMatchObject([
                { deviceId: 'wasm-1', status: 'content-pending' },
            ]);

            newGeneration.settleContent('ready');
            expect(readinessDiagnostics.snapshot().devices).toMatchObject([{ deviceId: 'wasm-1', status: 'ready' }]);

            oldGeneration.settle();
            newGeneration.settle();
            await Promise.resolve();
        });
    });

    describe('dispose', () => {
        it('disconnects a failed controller device and still releases later devices', () => {
            const track = new TrackNode('t1', makeDeps(ctx));
            const dispose = vi.fn();
            const first = pushControllerDevice(track, { deviceId: 'first', dispose });
            const second = pushControllerDevice(track, { deviceId: 'second' });
            const additionalNode = createMockAudioNode('gain');
            track.strip.deviceNodes[0]!.nodes.push(additionalNode);
            const fault = new Error('controller destroy failed');
            vi.mocked(first.controller.destroy!).mockImplementationOnce(() => {
                throw fault;
            });
            first.node.disconnect.mockImplementationOnce(() => {
                throw new Error('already detached');
            });

            expect(captureFailure(() => track.dispose())).toBe(fault);

            expect(first.controller.destroy).toHaveBeenCalledTimes(1);
            expect(dispose).not.toHaveBeenCalled();
            expect(first.node.disconnect).toHaveBeenCalledTimes(1);
            expect(additionalNode.disconnect).toHaveBeenCalledTimes(1);
            expect(second.controller.destroy).toHaveBeenCalledTimes(1);
            expect(second.node.disconnect).toHaveBeenCalledTimes(1);
            expect(track.strip.deviceNodes).toEqual([]);
            track.dispose();
            expect(first.controller.destroy).toHaveBeenCalledTimes(1);
            expect(second.controller.destroy).toHaveBeenCalledTimes(1);
        });

        it('disconnects a failed dispose-only device and reports later release faults in order', () => {
            const track = new TrackNode('t1', makeDeps(ctx));
            const dispose = vi.fn();
            const first = pushControllerDevice(track, { deviceId: 'first', controller: undefined, dispose });
            const second = pushControllerDevice(track, { deviceId: 'second' });
            const firstFault = new Error('factory dispose failed');
            const secondFault = new Error('controller destroy failed');
            dispose.mockImplementationOnce(() => {
                throw firstFault;
            });
            vi.mocked(second.controller.destroy!).mockImplementationOnce(() => {
                throw secondFault;
            });

            const failure = captureFailure(() => track.dispose());

            expect(failure).toBeInstanceOf(AggregateError);
            expect((failure as AggregateError).errors).toEqual([firstFault, secondFault]);
            expect((failure as AggregateError).errors[0]).toBe(firstFault);
            expect((failure as AggregateError).errors[1]).toBe(secondFault);
            expect(first.node.disconnect).toHaveBeenCalledTimes(1);
            expect(second.node.disconnect).toHaveBeenCalledTimes(1);
            expect(track.strip.deviceNodes).toEqual([]);
        });

        it('tears down strip nodes, closes the meter port, and destroys devices', () => {
            const track = new TrackNode('t1', makeDeps(ctx));
            const { node, controller } = pushControllerDevice(track);
            const meterNode = workletInstances[0]!;

            track.dispose();

            expect(meterNode.port.postMessage).toHaveBeenCalledWith({ type: 'shutdown' });
            expect(meterNode.port.close).toHaveBeenCalledTimes(1);
            expect(meterNode.disconnect).toHaveBeenCalled();
            expect(controller.destroy).toHaveBeenCalledTimes(1);
            expect(node.disconnect).toHaveBeenCalled();
            const gainNode = track.strip.gainNode as unknown as ReturnType<typeof createMockAudioNode<'gain'>>;
            expect(gainNode.disconnect).toHaveBeenCalled();
        });
    });
});
