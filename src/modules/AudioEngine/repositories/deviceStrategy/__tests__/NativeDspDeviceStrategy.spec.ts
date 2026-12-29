import { describe, it, expect, vi } from 'vitest';

import { type Device } from '../../../models/TrackViewTypes';
import { prepareOfflineWorkletPlans } from '../../offlineScheduler/prepareOfflineWorkletPlans';
import { NativeDspDeviceStrategy, createNativeDspStrategy } from '../NativeDspDeviceStrategy';

// --- factory tests: mock every engine node creator + predicate so the device-
// type dispatch table in createNativeDspStrategy can be exercised per branch.
const { creators } = vi.hoisted(() => {
    const nodeMock = { workletNode: {} as AudioWorkletNode, ready: Promise.resolve({}) };
    const createEffect = (
        _ctx: BaseAudioContext,
        _url?: string,
        _signal?: AbortSignal,
        _target?: unknown,
        _onFault?: (message: string) => void
    ) => Promise.resolve(nodeMock);
    const creators = {
        createFermenterNode: vi.fn((_ctx?: BaseAudioContext, _wasmUrl?: string, _onFault?: (message: string) => void) =>
            Promise.resolve(nodeMock)
        ),
        createToasterNode: vi.fn(() => Promise.resolve(nodeMock)),
        createLevainNode: vi.fn((_ctx?: BaseAudioContext, _wasmUrl?: string, _onFault?: (message: string) => void) =>
            Promise.resolve(nodeMock)
        ),
        createCrumbsNode: vi.fn((_ctx?: BaseAudioContext, _wasmUrl?: string, _onFault?: (message: string) => void) =>
            Promise.resolve(nodeMock)
        ),
        createGlutenNode: vi.fn(createEffect),
        createBacteriaNode: vi.fn(createEffect),
        createGrinderNode: vi.fn(() => Promise.resolve(nodeMock)),
        createProofNode: vi.fn(createEffect),
        createProofChamberNode: vi.fn(() => Promise.resolve(nodeMock)),
        createScoringNode: vi.fn(() => Promise.resolve(nodeMock)),
        createGrandBouleNode: vi.fn(
            (_ctx?: BaseAudioContext, _wasmUrl?: string, _onFault?: (message: string) => void) =>
                Promise.resolve(nodeMock)
        ),
        createCrustNode: vi.fn(
            (
                _ctx: BaseAudioContext,
                _url?: string,
                _signal?: AbortSignal,
                _target?: unknown,
                _onFault?: (message: string) => void,
                _registerOfflinePlan?: (
                    node: AudioWorkletNode,
                    admit: (signal: AbortSignal) => Promise<void>
                ) => () => void
            ) => Promise.resolve(nodeMock)
        ),
        createKneadNode: vi.fn(() => Promise.resolve(nodeMock)),
    };
    return { creators };
});

vi.mock('../../../engine/FermenterNode', () => ({
    isFermenterDevice: (t: string) => t === 'fermenter',
    createFermenterNode: creators.createFermenterNode,
}));
vi.mock('../../../engine/ToasterNode', () => ({
    isToasterDevice: (t: string) => t === 'toaster',
    createToasterNode: creators.createToasterNode,
}));
vi.mock('../../../engine/LevainNode', () => ({
    isLevainDevice: (t: string) => t === 'levain',
    createLevainNode: creators.createLevainNode,
}));
vi.mock('../../../engine/CrumbsNode', () => ({
    isCrumbsDevice: (t: string) => t === 'builtin-crumbs',
    createCrumbsNode: creators.createCrumbsNode,
}));
vi.mock('../../../engine/GlutenNode', () => ({
    isGlutenDevice: (t: string) => t === 'gluten',
    createGlutenNode: creators.createGlutenNode,
}));
vi.mock('../../../engine/CrustNode', () => ({
    isCrustDevice: (t: string) => t === 'crust',
    createCrustNode: creators.createCrustNode,
}));
vi.mock('../../../engine/BacteriaNode', () => ({
    isBacteriaDevice: (t: string) => t === 'bacteria',
    createBacteriaNode: creators.createBacteriaNode,
}));
vi.mock('../../../engine/GrinderNode', () => ({
    isGrinderDevice: (t: string) => t === 'grinder',
    createGrinderNode: creators.createGrinderNode,
}));
vi.mock('../../../engine/ProofNode', () => ({
    isProofDevice: (t: string) => t === 'proof',
    createProofNode: creators.createProofNode,
}));
vi.mock('../../../engine/ProofChamberNode', () => ({
    isProofChamberDevice: (t: string) => t === 'dutch-oven',
    createProofChamberNode: creators.createProofChamberNode,
}));
vi.mock('../../../engine/ScoringNode', () => ({
    isScoringDevice: (t: string) => t === 'native-scoring',
    createScoringNode: creators.createScoringNode,
}));
vi.mock('../../../engine/GrandBouleNode', () => ({
    isGrandBouleDevice: (t: string) => t === 'grand-boule',
    createGrandBouleNode: creators.createGrandBouleNode,
}));
vi.mock('../../../engine/CrustNode', () => ({
    isCrustDevice: (t: string) => t === 'crust',
    createCrustNode: creators.createCrustNode,
}));
vi.mock('../../../engine/KneadNode', () => ({
    isKneadDevice: (t: string) => t === 'knead',
    createKneadNode: creators.createKneadNode,
}));

type NativeDspNode = ConstructorParameters<typeof NativeDspDeviceStrategy>[0];

function make_dsp_node(overrides: Partial<NativeDspNode> = {}): NativeDspNode {
    return {
        workletNode: {} as AudioWorkletNode,
        ready: Promise.resolve({}),
        ...overrides,
    };
}
describe('NativeDspDeviceStrategy', () => {
    it('should expose input and output as the worklet node', () => {
        const worklet = {} as AudioWorkletNode;
        const dspNode = make_dsp_node({ workletNode: worklet });
        const strategy = new NativeDspDeviceStrategy(dspNode);

        expect(strategy.node.inputNode).toBe(worklet);
        expect(strategy.node.outputNode).toBe(worklet);
        expect(strategy.node.nodes).toEqual([worklet]);
    });

    it('exposes the underlying processor runtime-failure signals', () => {
        const runtimeFailure = new Promise<never>(() => undefined);
        const runtimeHealthCheck = vi.fn(() => Promise.resolve());
        const strategy = new NativeDspDeviceStrategy(make_dsp_node({ runtimeFailure, runtimeHealthCheck }));

        expect(strategy.runtimeFailure).toBe(runtimeFailure);
        expect(strategy.runtimeHealthCheck).toBe(runtimeHealthCheck);
    });

    it('should forward setParam when the underlying node implements it', () => {
        const setParam = vi.fn();
        const strategy = new NativeDspDeviceStrategy(make_dsp_node({ setParam }));

        strategy.setParam('gain', 0.5);
        expect(setParam).toHaveBeenCalledWith('gain', 0.5);
    });

    it('exposes scheduled parameters only when the node provides the complete capability pair', () => {
        const acceptsScheduledParam = vi.fn((name: string) => name === 'mix');
        const scheduleParam = vi.fn();
        const segments = [{ startFrame: 0, endFrame: 128, startValue: 0.2, endValue: 0.8 }];
        const strategy = new NativeDspDeviceStrategy(make_dsp_node({ acceptsScheduledParam, scheduleParam }));

        expect(strategy.acceptsScheduledParam?.('mix')).toBe(true);
        strategy.scheduleParam?.('mix', segments);

        expect(acceptsScheduledParam).toHaveBeenCalledWith('mix');
        expect(scheduleParam).toHaveBeenCalledWith('mix', segments);

        const partial = new NativeDspDeviceStrategy(make_dsp_node({ scheduleParam }));
        expect(partial.acceptsScheduledParam).toBeUndefined();
        expect(partial.scheduleParam).toBeUndefined();
    });

    it('forwards Toaster pad output and dry-ownership controls', () => {
        const connectPadOutput = vi.fn();
        const disconnectPadOutput = vi.fn();
        const setPadDryRouted = vi.fn();
        const strategy = new NativeDspDeviceStrategy(
            make_dsp_node({ connectPadOutput, disconnectPadOutput, setPadDryRouted })
        );
        const destination = {} as AudioNode;

        strategy.connectPadOutput(3, destination);
        strategy.disconnectPadOutput(3, destination);
        strategy.setPadDryRouted(3, true);

        expect(connectPadOutput).toHaveBeenCalledWith(3, destination);
        expect(disconnectPadOutput).toHaveBeenCalledWith(3, destination);
        expect(setPadDryRouted).toHaveBeenCalledWith(3, true);
    });

    it('should not throw when setParam is missing', () => {
        const strategy = new NativeDspDeviceStrategy(make_dsp_node());
        expect(() => strategy.setParam('x', 1)).not.toThrow();
    });

    it('should forward setBypass, noteOn, noteOff, and destroy when present', () => {
        const setBypass = vi.fn();
        const noteOn = vi.fn();
        const noteOff = vi.fn();
        const destroy = vi.fn();
        const strategy = new NativeDspDeviceStrategy(
            make_dsp_node({
                setBypass,
                noteOn,
                noteOff,
                destroy,
            })
        );

        strategy.setBypass(true);
        strategy.noteOn({ noteOrPad: 60, velocity: 100 });
        strategy.noteOn({ noteOrPad: 60, velocity: 100, midiNote: 72, sampleFrame: 480, channel: 3 });
        strategy.noteOff({ noteOrPad: 60, sampleFrame: 960 });
        strategy.destroy();

        expect(setBypass).toHaveBeenCalledWith(true);
        expect(noteOn).toHaveBeenNthCalledWith(1, { noteOrPad: 60, velocity: 100 });
        expect(noteOn).toHaveBeenNthCalledWith(2, {
            noteOrPad: 60,
            velocity: 100,
            midiNote: 72,
            sampleFrame: 480,
            channel: 3,
        });
        expect(noteOff).toHaveBeenCalledWith({ noteOrPad: 60, sampleFrame: 960 });
        expect(destroy).toHaveBeenCalled();
    });

    it('should not throw when optional methods are missing', () => {
        const strategy = new NativeDspDeviceStrategy(make_dsp_node());
        const destination = {} as AudioNode;
        expect(() => strategy.setBypass(false)).not.toThrow();
        expect(() => strategy.noteOn({ noteOrPad: 0, velocity: 0 })).not.toThrow();
        expect(() => strategy.noteOff({ noteOrPad: 0 })).not.toThrow();
        expect(() => strategy.connectPadOutput(0, destination)).not.toThrow();
        expect(() => strategy.disconnectPadOutput(0, destination)).not.toThrow();
        expect(() => strategy.setPadDryRouted(0, false)).not.toThrow();
        expect(() => strategy.destroy()).not.toThrow();
    });

    it('resolveOfflineAutomation returns null when no schedule capability, and a binding when accepted', () => {
        // No scheduleParam at all → null.
        const bare = new NativeDspDeviceStrategy(make_dsp_node());
        expect(bare.resolveOfflineAutomation('mix')).toBeNull();

        // Schedule present but parameter not accepted → null.
        const acceptsScheduledParam = vi.fn((name: string) => name === 'mix');
        const scheduleParam = vi.fn();
        const partial = new NativeDspDeviceStrategy(make_dsp_node({ acceptsScheduledParam, scheduleParam }));
        expect(partial.resolveOfflineAutomation('other')).toBeNull();

        // Accepted → returns a segments binding whose apply forwards to scheduleParam.
        const ok = new NativeDspDeviceStrategy(make_dsp_node({ acceptsScheduledParam, scheduleParam }));
        const binding = ok.resolveOfflineAutomation('mix');
        expect(binding?.kind).toBe('segments');
        const segments = [{ startFrame: 0, endFrame: 128, startValue: 0, endValue: 1 }];
        if (binding?.kind === 'segments') {
            binding.apply(segments);
        }
        expect(scheduleParam).toHaveBeenCalledWith('mix', segments);
    });

    it('resolves an AudioParam-owning node to its exact audioParam identity and null otherwise', () => {
        const audioParam = {} as AudioParam;
        const offlineAutomationParam = vi.fn((name: string) => (name === 'gain' ? audioParam : null));
        const strategy = new NativeDspDeviceStrategy(make_dsp_node({ offlineAutomationParam }));

        const binding = strategy.resolveOfflineAutomation('gain');

        expect(binding?.kind).toBe('audioParam');
        if (binding?.kind !== 'audioParam') {
            throw new Error('Expected an audioParam binding');
        }
        expect(binding.targets).toHaveLength(1);
        expect(binding.targets[0]?.audioParam).toBe(audioParam);
        expect(binding.targets[0]?.scale).toBe(1);
        expect(binding.targets[0]?.offset).toBe(0);
        expect(strategy.resolveOfflineAutomation('bright')).toBeNull();
        expect(offlineAutomationParam).toHaveBeenCalledWith('gain');
        expect(offlineAutomationParam).toHaveBeenCalledWith('bright');
    });

    it('prefers segments when both capabilities accept the same name and falls back to audioParam for others', () => {
        const audioParam = {} as AudioParam;
        const acceptsScheduledParam = vi.fn((name: string) => name === 'mix');
        const scheduleParam = vi.fn();
        const offlineAutomationParam = vi.fn((name: string) => (name === 'mix' || name === 'gain' ? audioParam : null));
        const strategy = new NativeDspDeviceStrategy(
            make_dsp_node({
                acceptsScheduledParam,
                scheduleParam,
                offlineAutomationParam,
            })
        );

        const segments = strategy.resolveOfflineAutomation('mix');
        expect(segments?.kind).toBe('segments');
        expect(offlineAutomationParam).not.toHaveBeenCalled();
        const segmentList = [{ startFrame: 0, endFrame: 128, startValue: 0, endValue: 1 }];
        if (segments?.kind === 'segments') {
            segments.apply(segmentList);
        }
        expect(scheduleParam).toHaveBeenCalledWith('mix', segmentList);

        const fallback = strategy.resolveOfflineAutomation('gain');
        expect(fallback?.kind).toBe('audioParam');
        if (fallback?.kind !== 'audioParam') {
            throw new Error('Expected an audioParam fallback binding');
        }
        expect(fallback.targets).toHaveLength(1);
        expect(fallback.targets[0]?.audioParam).toBe(audioParam);
        expect(fallback.targets[0]?.scale).toBe(1);
        expect(fallback.targets[0]?.offset).toBe(0);
        expect(strategy.resolveOfflineAutomation('unknown')).toBeNull();
        expect(offlineAutomationParam.mock.calls.map(([name]) => name)).toEqual(['gain', 'unknown']);
        expect(scheduleParam).toHaveBeenCalledTimes(1);
    });
});

describe('createNativeDspStrategy factory dispatch', () => {
    const ctx = {} as BaseAudioContext;

    it.each([
        ['fermenter', 'createFermenterNode'],
        ['toaster', 'createToasterNode'],
        ['levain', 'createLevainNode'],
        ['builtin-crumbs', 'createCrumbsNode'],
        ['gluten', 'createGlutenNode'],
        ['crust', 'createCrustNode'],
        ['bacteria', 'createBacteriaNode'],
        ['grinder', 'createGrinderNode'],
        ['proof', 'createProofNode'],
        ['dutch-oven', 'createProofChamberNode'],
        ['native-scoring', 'createScoringNode'],
        ['grand-boule', 'createGrandBouleNode'],
        ['knead', 'createKneadNode'],
    ] as const)('dispatches %s to the matching node creator', async (type, fnName) => {
        for (const [, fn] of Object.entries(creators)) {
            fn.mockClear();
        }
        const strategy = await createNativeDspStrategy(ctx, {
            type,
            parameterValues: { gain: 0.5 },
        } as unknown as ConstructorParameters<typeof NativeDspDeviceStrategy> extends never
            ? never
            : Parameters<typeof createNativeDspStrategy>[1]);
        expect(strategy).toBeInstanceOf(NativeDspDeviceStrategy);
        expect(creators[fnName]).toHaveBeenCalledTimes(1);
    });

    it.each([2, 3, 2.00000001, undefined])(
        'passes only exact Bacteria creation marker %s to the offline node',
        async (revision) => {
            const parameterValues: Record<string, number> = { mix: 0.5 };
            if (revision !== undefined) {
                parameterValues.linearCrossoverRevision = revision;
            }
            const device: Device = { id: 'b1', name: 'Bacteria', type: 'bacteria', bypassed: false, parameterValues };
            const before = structuredClone(parameterValues);
            await createNativeDspStrategy(ctx, device);
            let expectedTarget;
            if (revision === 2) {
                expectedTarget = {
                    trackId: 'offline-bacteria-track',
                    deviceId: 'offline-bacteria-device',
                    deviceType: 'bacteria',
                    parameterIds: ['linearCrossoverRevision'],
                };
            }
            expect(creators.createBacteriaNode).toHaveBeenLastCalledWith(
                ctx,
                undefined,
                undefined,
                expectedTarget,
                expect.any(Function)
            );
            expect(parameterValues).toEqual(before);
        }
    );

    it('throws when the device type is not a native DSP device', async () => {
        await expect(createNativeDspStrategy(ctx, { type: 'unknown', parameterValues: {} } as never)).rejects.toThrow(
            /Failed to create Native DSP device/
        );
    });

    it('does not hand back a strategy before the device reports ready', async () => {
        let settle: (value: Record<string, unknown>) => void = () => {};
        const ready = new Promise<Record<string, unknown>>((resolve) => {
            settle = resolve;
        });
        creators.createFermenterNode.mockResolvedValueOnce({ workletNode: {} as AudioWorkletNode, ready });

        let built = false;
        const pending = (async () => {
            await createNativeDspStrategy(ctx, { type: 'fermenter', parameterValues: {} } as never);
            built = true;
        })();
        await new Promise((resolve) => setTimeout(resolve, 0));
        const beforeReady = built;

        settle({});
        await pending;

        // Every offline device is built through here, and `renderOffline` starts
        // the render as soon as this resolves. Grand Boule's worklet holds no ring
        // buffer until its own `ready` settles, and a render begun before that is
        // total silence which records zero dropouts — so returning early here is
        // the difference between a correct export and an empty one.
        expect({ beforeReady, afterReady: built }).toEqual({ beforeReady: false, afterReady: true });
    });

    it('destroys the device and rethrows the same error when its latency request rejects', async () => {
        const refusal = new Error('gluten reported no latency: its engine is not running');
        const destroy = vi.fn();
        const refusingDevice = {
            workletNode: {} as AudioWorkletNode,
            ready: Promise.resolve({}),
            destroy,
            requestLatencySamples: vi.fn().mockRejectedValue(refusal),
        };
        creators.createFermenterNode.mockResolvedValueOnce(refusingDevice);
        const device: Device = {
            id: 'fermenter-1',
            name: 'Fermenter',
            type: 'fermenter',
            bypassed: false,
            parameterValues: {},
        };

        const outcome = await createNativeDspStrategy(ctx, device).then(
            () => null,
            (error: unknown) => error
        );

        expect(outcome).toBe(refusal);
        expect(destroy).toHaveBeenCalledTimes(1);
    });

    it('seeds the strategy with the device parameterValues after ready', async () => {
        const setParam = vi.fn();
        const seeded = { workletNode: {} as AudioWorkletNode, ready: Promise.resolve({}), setParam };
        creators.createFermenterNode.mockResolvedValueOnce(seeded);
        await createNativeDspStrategy(ctx, {
            type: 'fermenter',
            parameterValues: { gain: 0.3, mix: 0.7 },
        } as never);
        expect(setParam).toHaveBeenCalledWith('gain', 0.3);
        expect(setParam).toHaveBeenCalledWith('mix', 0.7);
    });

    it('does not replay saved Proof A/B but keeps runtime A/B control available', async () => {
        const setParam = vi.fn();
        const seededProof = { workletNode: {} as AudioWorkletNode, ready: Promise.resolve({}), setParam };
        vi.mocked(creators.createProofNode).mockResolvedValueOnce(seededProof);

        const strategy = await createNativeDspStrategy(ctx, {
            id: 'd-proof',
            name: 'Proof',
            type: 'proof',
            bypassed: false,
            parameterValues: { ab_bypass: 1, lim_ceiling: -6, input_gain: 3 },
        });

        expect(setParam).toHaveBeenCalledWith('lim_ceiling', -6);
        expect(setParam).toHaveBeenCalledWith('input_gain', 3);
        expect(setParam).not.toHaveBeenCalledWith('ab_bypass', 1);
        expect(setParam.mock.calls).toEqual([
            ['lim_ceiling', -6],
            ['input_gain', 3],
        ]);

        strategy.setParam('ab_bypass', 1);
        expect(setParam).toHaveBeenLastCalledWith('ab_bypass', 1);
    });

    it('preserves other devices saved parameter records including an A/B-named entry', async () => {
        const setParam = vi.fn();
        creators.createFermenterNode.mockResolvedValueOnce(make_dsp_node({ setParam }));

        await createNativeDspStrategy(ctx, {
            id: 'd-fermenter',
            name: 'Fermenter',
            type: 'fermenter',
            bypassed: false,
            parameterValues: { ab_bypass: 1, gain: 0.3, activeLayer: 2 },
        });

        expect(setParam.mock.calls).toEqual([
            ['activeLayer', 2],
            ['ab_bypass', 1],
            ['gain', 0.3],
        ]);
    });

    it('seeds a grinder record neuralEnabled before engineMode whatever order the record was drawn in', async () => {
        // Both names write NeuralCapture's single engine_mode; replaying the
        // record in draw order let the boolean simplification overwrite the
        // exact engineMode pick (issue #4141's replay half).
        const setParam = vi.fn();
        const seededGrinder = { workletNode: {} as AudioWorkletNode, ready: Promise.resolve({}), setParam };
        creators.createGrinderNode.mockResolvedValueOnce(seededGrinder);
        await createNativeDspStrategy(ctx, {
            type: 'grinder',
            parameterValues: { engineMode: 1, neuralEnabled: 1, outputGain: 0 },
        } as never);
        expect(setParam.mock.calls).toEqual([
            ['neuralEnabled', 1],
            ['engineMode', 1],
            ['outputGain', 0],
        ]);
    });

    it('binds offline Grinder controls to the captured device and finite numeric keys', async () => {
        const setParam = vi.fn();
        const seededGrinder = {
            workletNode: {} as AudioWorkletNode,
            ready: Promise.resolve({}),
            setParam,
        };
        creators.createGrinderNode.mockResolvedValueOnce(seededGrinder);
        const device: Parameters<typeof createNativeDspStrategy>[1] = {
            id: 'captured-grinder',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: {
                engineMode: 1,
                neuralEnabled: 1,
                neuralModelMode: 1,
                neuralCustomOutputTrim: 0.2,
                invalid: Number.NaN,
            },
        };

        await createNativeDspStrategy(ctx, device);

        expect(creators.createGrinderNode).toHaveBeenLastCalledWith(ctx, undefined, undefined, {
            trackId: 'offline-grinder-track',
            deviceId: 'captured-grinder',
            deviceType: 'grinder',
            parameterIds: ['engineMode', 'neuralEnabled', 'neuralModelMode', 'neuralCustomOutputTrim'],
        });
        expect(setParam.mock.calls.slice(0, 4)).toEqual([
            ['neuralEnabled', 1],
            ['engineMode', 1],
            ['neuralModelMode', 1],
            ['neuralCustomOutputTrim', 0.2],
        ]);
    });

    it.each([
        ['gluten', 'createGlutenNode'],
        ['bacteria', 'createBacteriaNode'],
        ['proof', 'createProofNode'],
    ] as const)('reports %s faults and checks the final quantum before accepting PCM', async (type, creator) => {
        const requestLatencySamples = vi
            .fn()
            .mockResolvedValueOnce(64)
            .mockResolvedValueOnce(64)
            .mockRejectedValueOnce(new Error('faulted engine'));
        const node = { workletNode: {} as AudioWorkletNode, ready: Promise.resolve({}), requestLatencySamples };
        creators[creator].mockResolvedValueOnce(node);
        const strategy = await createNativeDspStrategy(ctx, {
            id: `offline-${type}`,
            name: type,
            type,
            bypassed: false,
            parameterValues: {},
        });
        expect(creators[creator]).toHaveBeenLastCalledWith(ctx, undefined, undefined, undefined, expect.any(Function));
        const report = creators[creator].mock.lastCall?.[4];
        if (!report || !strategy.runtimeHealthCheck) {
            throw new Error('Missing offline failure handling');
        }
        expect(requestLatencySamples).toHaveBeenCalledTimes(1);
        await strategy.runtimeHealthCheck();
        expect(requestLatencySamples).toHaveBeenCalledTimes(2);
        await expect(strategy.runtimeHealthCheck()).rejects.toThrow('faulted engine');
        const rejection = expect(strategy.runtimeFailure).rejects.toThrow('processor crashed');
        report('processor crashed');
        await rejection;
    });

    it('registers Crust’s offline plan and rejects unhealthy renders', async () => {
        class FakeOfflineContext {}
        vi.stubGlobal('OfflineAudioContext', FakeOfflineContext);
        try {
            const offline = new FakeOfflineContext() as OfflineAudioContext;
            const requestLatencySamples = vi
                .fn()
                .mockResolvedValueOnce(64)
                .mockRejectedValueOnce(new Error('faulted Crust engine'));
            const node = { workletNode: {} as AudioWorkletNode, ready: Promise.resolve({}), requestLatencySamples };
            creators.createCrustNode.mockResolvedValueOnce(node);

            const strategy = await createNativeDspStrategy(offline, {
                id: 'offline-crust',
                name: 'Crust',
                type: 'crust',
                bypassed: false,
                parameterValues: {},
            });
            expect(creators.createCrustNode).toHaveBeenLastCalledWith(
                offline,
                undefined,
                undefined,
                undefined,
                expect.any(Function),
                expect.any(Function)
            );
            const [, , , , report, register] = creators.createCrustNode.mock.lastCall ?? [];
            if (!report || !register || !strategy.runtimeHealthCheck) {
                throw new Error('Missing offline Crust admission or fault handling');
            }
            const admit = vi.fn().mockResolvedValue(undefined);
            const unregister = register(node.workletNode, admit);
            const preparation = prepareOfflineWorkletPlans(offline, {
                isCancelled: () => false,
                createCancelError: () => new Error('Bounce cancelled'),
            });
            expect(preparation).toBeInstanceOf(Promise);
            await preparation;
            expect(admit).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
            unregister();

            expect(strategy.offlineLatencySamples).toBe(64);
            await expect(strategy.runtimeHealthCheck()).rejects.toThrow('faulted Crust engine');
            const failure = expect(strategy.runtimeFailure).rejects.toThrow('Crust processor crashed');
            report('Crust processor crashed');
            await failure;
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it.each([
        ['dutch-oven', 'createProofChamberNode'],
        ['native-scoring', 'createScoringNode'],
        ['knead', 'createKneadNode'],
    ] as const)('keeps the %s factory on its context-only constructor', async (type, creator) => {
        const device: Parameters<typeof createNativeDspStrategy>[1] = {
            id: `offline-${type}`,
            name: type,
            type,
            bypassed: false,
            parameterValues: {},
        };

        await createNativeDspStrategy(ctx, device);

        expect(creators[creator]).toHaveBeenLastCalledWith(ctx);
    });

    it('seeds a crust record style before algorithm so the exact pick lands last', async () => {
        // `style` and `algorithm` both write Crust's single algorithm slot; the
        // three-way pick must land before the eight-way one, so a stale record
        // drawn algorithm-first still resolves to the exact pick (issue #4135).
        const setParam = vi.fn();
        const seededCrust = { workletNode: {} as AudioWorkletNode, ready: Promise.resolve({}), setParam };
        creators.createCrustNode.mockResolvedValueOnce(seededCrust);
        await createNativeDspStrategy(ctx, {
            type: 'crust',
            parameterValues: { algorithm: 6, style: 2, gain: 3 },
        } as never);
        expect(setParam.mock.calls).toEqual([
            ['style', 2],
            ['algorithm', 6],
            ['gain', 3],
        ]);
    });

    it('seeds a gluten record with its macros leading ahead of the specific entries', async () => {
        // `style` leads `topology` because the engine's style write is a macro
        // that also selects the style's own topology: replayed first, an
        // explicit `topology` wins and the engine runs the topology the patch
        // stores (#4709).
        const setParam = vi.fn();
        const seededGluten = { workletNode: {} as AudioWorkletNode, ready: Promise.resolve({}), setParam };
        creators.createGlutenNode.mockResolvedValueOnce(seededGluten);
        await createNativeDspStrategy(ctx, {
            type: 'gluten',
            parameterValues: { threshold: -12, style: 2, ratio: 6, topology: 1, amount: 40 },
        } as never);
        expect(setParam.mock.calls).toEqual([
            ['style', 2],
            ['topology', 1],
            ['amount', 40],
            ['threshold', -12],
            ['ratio', 6],
        ]);
    });

    it('turns an offline GrandBoule processor fault into a rejected strategy signal', async () => {
        creators.createGrandBouleNode.mockClear();
        const strategy = await createNativeDspStrategy(ctx, {
            type: 'grand-boule',
            parameterValues: {},
        } as never);
        const onFault = creators.createGrandBouleNode.mock.calls[0]?.[2];
        if (!onFault) {
            throw new Error('GrandBoule factory did not register a runtime-failure callback');
        }

        const rejected = expect(strategy.runtimeFailure).rejects.toThrow('offline processor crashed');
        onFault('offline processor crashed');

        await rejected;
    });

    it.each([
        ['levain', 'createLevainNode'],
        ['builtin-crumbs', 'createCrumbsNode'],
    ] as const)('turns an offline %s processor fault into a rejected strategy signal', async (type, creatorName) => {
        creators[creatorName].mockClear();
        const strategy = await createNativeDspStrategy(ctx, {
            type,
            parameterValues: {},
        } as never);
        const onFault = creators[creatorName].mock.calls[0]?.[2];
        if (!onFault) {
            throw new Error(`${type} factory did not register a runtime-failure callback`);
        }

        const rejected = expect(strategy.runtimeFailure).rejects.toThrow(`${type} processor crashed`);
        onFault(`${type} processor crashed`);

        await rejected;
    });

    it('turns a post-ready offline Fermenter fault into a rejected strategy signal', async () => {
        creators.createFermenterNode.mockClear();
        const strategy = await createNativeDspStrategy(ctx, {
            type: 'fermenter',
            parameterValues: {},
        } as never);
        const onFault = creators.createFermenterNode.mock.calls[0]?.[2];
        if (!onFault) {
            throw new Error('Fermenter factory did not register a runtime-failure callback');
        }

        const rejected = expect(strategy.runtimeFailure).rejects.toThrow('offline processor crashed');
        onFault('offline processor crashed');

        await rejected;
    });

    it('replays crust parameterValues with style before algorithm regardless of object key order', async () => {
        const setParam = vi.fn();
        const seeded = { workletNode: {} as AudioWorkletNode, ready: Promise.resolve({}), setParam };
        creators.createCrustNode.mockResolvedValueOnce(seeded);
        await createNativeDspStrategy(ctx, {
            type: 'crust',
            parameterValues: { algorithm: 6, style: 2 },
        } as never);
        expect(setParam.mock.calls).toEqual([
            ['style', 2],
            ['algorithm', 6],
        ]);
    });
});
