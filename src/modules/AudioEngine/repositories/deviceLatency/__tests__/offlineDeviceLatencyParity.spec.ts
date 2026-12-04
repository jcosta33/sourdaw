/**
 * The latency an offline render compensates a latent built-in device by is the
 * latency that device's own offline instance reports once its setup landed
 * (#7639). The capture's throwaway engine and the render's processor receive
 * the same writes through the same translation, so for every parameter set
 * and sample rate the two figures agree, and both equal the shipped engine's.
 *
 * Both sides run the shipped wasm. The render side is the real strategy: the
 * device's node wrapper posting to its real processor through a port that
 * delivers in order, exactly what an `OfflineAudioContext` provides.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { isOfflineDeviceLatencyMismatchError } from '../../../errors/OfflineDeviceLatencyMismatchError';
import { type LatentBuiltinDeviceType } from '../../../models/LatentBuiltinDevices';
import { listOfflineReplayedParameters } from '../../../models/OfflineParamReplay';
import { type Device } from '../../../models/TrackViewTypes';
import grinderAudioParamContract from '../../../services/grinderAudioParamContract.json';
import { importWorkletProcessor, type WorkletProcessorName } from '../../../testing/importWorkletProcessor';
import { shippedWasmModule } from '../../../testing/shippedWasmModules';
import { installWorkletGlobals } from '../../../testing/wasmViewGrowthHarness';
import { buildDeviceChain } from '../../../useCases/buildDeviceChain';
import { createNativeDspStrategy } from '../../deviceStrategy/NativeDspDeviceStrategy';
import { measureLatentDeviceLatency } from '../measureLatentDeviceLatency';

const WASM_URL_BY_BUNDLE: Readonly<Record<string, string>> = {
    'daw-dsp': '/wasm/daw-dsp/daw_dsp_bg.wasm',
    'proof-chamber': '/wasm/proof-chamber/proof_chamber_bg.wasm',
};

vi.mock('#/infra/audioWorklet/workletInitShared', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/infra/audioWorklet/workletInitShared')>()),
    ensureWorkletRegistered: vi.fn(() => Promise.resolve()),
    fetchCompiledWasmModule: (url: string) => Promise.resolve(shippedWasmModule(url)),
    fetchWasmModule: ({ bundleId }: { bundleId: string }) =>
        Promise.resolve({
            module: shippedWasmModule(WASM_URL_BY_BUNDLE[bundleId] ?? ''),
            commit: vi.fn(),
            release: vi.fn(),
        }),
}));

type Processor = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
};

const PROCESSORS: readonly WorkletProcessorName[] = [
    'grinder-processor',
    'gluten-processor',
    'crust-processor',
    'bacteria-processor',
    'proof-processor',
    'knead-processor',
    'proof-chamber-processor',
];

const { registry } = installWorkletGlobals<Processor>();
/** Every message each simulated node posted to its processor, one list per node, in construction order. */
const sentByNode: unknown[][] = [];

function fakeAudioParam() {
    return { value: 0, setTargetAtTime: vi.fn(), setValueAtTime: vi.fn(), cancelScheduledValues: vi.fn() };
}

/** An `AudioWorkletNode` whose port hands each message to the real processor, in order. */
class SimulatedAudioWorkletNode {
    readonly numberOfInputs = 1;
    readonly connect = vi.fn();
    readonly disconnect = vi.fn();
    readonly parameters = new Map(grinderAudioParamContract.map(({ name }) => [name, fakeAudioParam()]));
    readonly port: MessagePort;

    constructor(_ctx: BaseAudioContext, name: string, options: AudioWorkletNodeOptions) {
        const Processor = registry.get(name);
        if (!Processor) {
            throw new Error(`${name} is not registered`);
        }
        const processor = new Processor({ processorOptions: options.processorOptions });
        const listeners = new Set<(event: MessageEvent) => void>();
        const sent: unknown[] = [];
        sentByNode.push(sent);
        const port = {
            onmessage: null as ((event: MessageEvent) => void) | null,
            postMessage: (data: unknown) => {
                sent.push(data);
                processor.port.onmessage?.({ data });
            },
            addEventListener: (_type: string, listener: (event: MessageEvent) => void) => listeners.add(listener),
            removeEventListener: (_type: string, listener: (event: MessageEvent) => void) => listeners.delete(listener),
            close: vi.fn(),
        };
        processor.port.postMessage.mockImplementation((data: unknown) => {
            const event = { data } as MessageEvent;
            port.onmessage?.(event);
            for (const listener of [...listeners]) {
                listener(event);
            }
        });
        this.port = port as unknown as MessagePort;
    }
}

/** Stands in for the render's context: the node wrappers take their offline route on `instanceof`. */
class FakeOfflineAudioContext {
    readonly currentTime = 0;
    readonly state = 'running';
    constructor(readonly sampleRate: number) {}
}

beforeAll(async () => {
    vi.stubGlobal('AudioContext', class {});
    vi.stubGlobal('OfflineAudioContext', FakeOfflineAudioContext);
    vi.stubGlobal('AudioWorkletNode', SimulatedAudioWorkletNode);
    for (const name of PROCESSORS) {
        await importWorkletProcessor(name);
    }
});

afterAll(() => {
    vi.unstubAllGlobals();
});

type Row = {
    deviceType: LatentBuiltinDeviceType;
    parameterValues: Record<string, number>;
    /** Frames at 44.1 kHz and at 96 kHz, read off the shipped engine. */
    frames: readonly [number, number];
};

const ROWS: readonly Row[] = [
    { deviceType: 'grinder', parameterValues: {}, frames: [20, 20] },
    { deviceType: 'grinder', parameterValues: { channel: 0 }, frames: [13, 13] },
    { deviceType: 'grinder', parameterValues: { channel: 2, gain: 9 }, frames: [26, 26] },
    { deviceType: 'grinder', parameterValues: { engineMode: 1, neuralPlacement: 1 }, frames: [0, 0] },
    { deviceType: 'grinder', parameterValues: { engineMode: 1, neuralPlacement: 0 }, frames: [7, 7] },
    { deviceType: 'gluten', parameterValues: {}, frames: [0, 0] },
    { deviceType: 'gluten', parameterValues: { lookahead: 5 }, frames: [220, 480] },
    { deviceType: 'gluten', parameterValues: { lookahead: 20 }, frames: [882, 1920] },
    { deviceType: 'crust', parameterValues: {}, frames: [106, 210] },
    { deviceType: 'crust', parameterValues: { lookahead: 1 }, frames: [62, 114] },
    { deviceType: 'crust', parameterValues: { lookahead: 10 }, frames: [459, 978] },
    { deviceType: 'bacteria', parameterValues: {}, frames: [0, 0] },
    { deviceType: 'bacteria', parameterValues: { band0_oversampling: 2 }, frames: [7, 7] },
    { deviceType: 'proof', parameterValues: {}, frames: [220, 480] },
    { deviceType: 'proof', parameterValues: { lim_lookahead: 10 }, frames: [441, 960] },
    { deviceType: 'proof', parameterValues: { eq_linear_phase: 1, lim_lookahead: 1 }, frames: [44, 96] },
    // A/B is never replayed, so a record saved mid-comparison renders the wet chain.
    { deviceType: 'proof', parameterValues: { ab_bypass: 1, lim_lookahead: 10 }, frames: [441, 960] },
    { deviceType: 'knead', parameterValues: {}, frames: [2047, 2047] },
    { deviceType: 'knead', parameterValues: { shift_semitones: 5 }, frames: [2047, 2047] },
    { deviceType: 'dutch-oven', parameterValues: {}, frames: [0, 0] },
    { deviceType: 'dutch-oven', parameterValues: { algorithm: 3 }, frames: [0, 0] },
];

const SAMPLE_RATES = [44_100, 96_000] as const;

function device(row: Row): Device {
    return {
        id: `${row.deviceType}-under-test`,
        name: row.deviceType,
        type: row.deviceType,
        bypassed: false,
        parameterValues: row.parameterValues,
    };
}

async function offlineInstanceLatency(row: Row, sampleRate: number): Promise<number | undefined> {
    vi.stubGlobal('sampleRate', sampleRate);
    const ctx = new FakeOfflineAudioContext(sampleRate) as unknown as BaseAudioContext;
    const strategy = await createNativeDspStrategy(ctx, device(row));
    try {
        return strategy.offlineLatencySamples;
    } finally {
        strategy.destroy();
    }
}

describe('offline device latency: capture and render instance agree (#7639)', () => {
    describe.each(SAMPLE_RATES.map((sampleRate, index) => ({ sampleRate, index })))(
        'at $sampleRate Hz',
        ({ sampleRate, index }) => {
            it.each(ROWS.map((row) => [row.deviceType, JSON.stringify(row.parameterValues), row] as const))(
                '%s %s',
                async (_type, _params, row) => {
                    const replayed = listOfflineReplayedParameters(row.deviceType, row.parameterValues);
                    const captured = await measureLatentDeviceLatency(row.deviceType, replayed, sampleRate);
                    const rendered = await offlineInstanceLatency(row, sampleRate);
                    expect({ captured, rendered }).toEqual({
                        captured: row.frames[index],
                        rendered: row.frames[index],
                    });
                }
            );
        }
    );

    it('asks Grinder for its latency only after its offline setup, under its own control target', async () => {
        const row: Row = { deviceType: 'grinder', parameterValues: { channel: 2 }, frames: [26, 26] };
        expect(await offlineInstanceLatency(row, 48_000)).toBe(26);
        const sent = sentByNode.at(-1) ?? [];
        const setup = sent.findIndex(
            (message) => (message as { command?: string }).command === 'complete-offline-grinder-setup'
        );
        expect(setup).toBeGreaterThan(-1);
        expect(sent[setup]).toMatchObject({
            target: { trackId: 'offline-grinder-track', deviceId: 'grinder-under-test', deviceType: 'grinder' },
        });
        expect(sent.at(-1)).toEqual({ type: 'report-latency' });
    });

    /**
     * Grinder's AudioParam controls reach its engine in `process()`, after the
     * latency answer, not in the message handler. The answer still holds because
     * no AudioParam control moves the engine's latency: this row is what keeps
     * the port's ordering argument true for Grinder.
     */
    it.each(SAMPLE_RATES)('no Grinder AudioParam control moves its latency at %i Hz', async (sampleRate) => {
        const reference = await measureLatentDeviceLatency('grinder', [], sampleRate);
        const { GrinderInstance } = await import('../../../wasm/daw_dsp.js');
        const moved = grinderAudioParamContract.flatMap(({ name, minValue, maxValue }) =>
            [minValue, maxValue].flatMap((value) => {
                const engine = new GrinderInstance(sampleRate);
                engine.set_param(name, value);
                const frames = engine.get_latency_samples();
                engine.free();
                return frames === reference ? [] : [{ name, value, frames }];
            })
        );
        expect(reference).toBe(20);
        expect(moved).toEqual([]);
    });

    it('refuses a render whose compensation disagrees with the device it builds', async () => {
        vi.stubGlobal('sampleRate', 48_000);
        const ctx = new FakeOfflineAudioContext(48_000) as unknown as BaseAudioContext;
        const node = { connect: vi.fn(), disconnect: vi.fn() } as unknown as AudioNode;
        const gluten = device({ deviceType: 'gluten', parameterValues: { lookahead: 5 }, frames: [220, 480] });
        const build = (compensatedMs: number) =>
            buildDeviceChain(ctx, [gluten], node, node, {
                deviceLatencyMs: new Map([[gluten.id, compensatedMs]]),
            });
        await expect(build((240 / 48_000) * 1000)).resolves.toHaveLength(1);
        const refusal = await build(0).then(
            () => null,
            (error: unknown) => error
        );
        expect(isOfflineDeviceLatencyMismatchError(refusal)).toBe(true);
        expect(refusal).toMatchObject({ deviceId: gluten.id, compensatedFrames: 0, reportedFrames: 240 });
    });
});
