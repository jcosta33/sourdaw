/**
 * An offline render resolves a latent device's latency from a throwaway engine
 * before it builds anything, and aligns every other strip to it. If the
 * render's own instance of that device then fails to build, the file would not
 * contain the device the others were aligned to (#7673). Each failure runs
 * through the real Gluten node and its real processor on the shipped wasm; only
 * the worklet port's answer, the registration and the clock are steered.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ensureWorkletRegistered } from '#/infra/audioWorklet/workletInitShared';

import { isOfflineCompensatedDeviceDroppedError } from '../../errors/OfflineCompensatedDeviceDroppedError';
import { createLatencyReport, isLatencyReportRequest } from '../../models/OfflineLatencyReport';
import { type Device } from '../../models/TrackViewTypes';
import { importWorkletProcessor } from '../../testing/importWorkletProcessor';
import { shippedWasmModule } from '../../testing/shippedWasmModules';
import { installWorkletGlobals } from '../../testing/wasmViewGrowthHarness';
import { buildDeviceChain } from '../buildDeviceChain';

vi.mock('#/infra/audioWorklet/workletInitShared', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/infra/audioWorklet/workletInitShared')>()),
    ensureWorkletRegistered: vi.fn(() => Promise.resolve()),
    fetchWasmModule: () =>
        Promise.resolve({
            module: shippedWasmModule('/wasm/daw-dsp/daw_dsp_bg.wasm'),
            commit: vi.fn(),
            release: vi.fn(),
        }),
}));

type Processor = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
};

type LatencyAnswer = 'processor' | 'no-engine' | 'silence';

const { registry } = installWorkletGlobals<Processor>();
const SAMPLE_RATE = 48_000;
/** Gluten at 5 ms lookahead reads 240 frames off the shipped engine at 48 kHz. */
const GLUTEN_FRAMES = 240;
const GLUTEN_MS = (GLUTEN_FRAMES / SAMPLE_RATE) * 1000;

let latencyAnswer: LatencyAnswer = 'processor';

function fakeAudioParam() {
    return { value: 0, setTargetAtTime: vi.fn(), setValueAtTime: vi.fn(), cancelScheduledValues: vi.fn() };
}

/** An `AudioWorkletNode` whose port hands each message to the real processor, in order. */
class SimulatedAudioWorkletNode {
    readonly numberOfInputs = 1;
    readonly connect = vi.fn();
    readonly disconnect = vi.fn();
    readonly parameters = new Map([['gain', fakeAudioParam()]]);
    readonly port: MessagePort;

    constructor(_ctx: BaseAudioContext, name: string, options: AudioWorkletNodeOptions) {
        const Processor = registry.get(name);
        if (!Processor) {
            throw new Error(`${name} is not registered`);
        }
        const processor = new Processor({ processorOptions: options.processorOptions });
        const listeners = new Set<(event: MessageEvent) => void>();
        const deliver = (data: unknown): void => {
            const event = { data } as MessageEvent;
            port.onmessage?.(event);
            for (const listener of [...listeners]) {
                listener(event);
            }
        };
        const port = {
            onmessage: null as ((event: MessageEvent) => void) | null,
            postMessage: (data: unknown) => {
                if (isLatencyReportRequest(data) && latencyAnswer !== 'processor') {
                    if (latencyAnswer === 'no-engine') {
                        deliver(createLatencyReport(null));
                    }
                    return;
                }
                processor.port.onmessage?.({ data });
            },
            addEventListener: (_type: string, listener: (event: MessageEvent) => void) => listeners.add(listener),
            removeEventListener: (_type: string, listener: (event: MessageEvent) => void) => listeners.delete(listener),
            close: vi.fn(),
        };
        processor.port.postMessage.mockImplementation(deliver);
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
    vi.stubGlobal('sampleRate', SAMPLE_RATE);
    await importWorkletProcessor('gluten-processor');
});

afterAll(() => {
    vi.unstubAllGlobals();
});

beforeEach(() => {
    latencyAnswer = 'processor';
});

afterEach(() => {
    vi.useRealTimers();
});

function gluten(lookahead: number): Device {
    return {
        id: `gluten-${lookahead}`,
        name: 'Gluten',
        type: 'gluten',
        bypassed: false,
        parameterValues: { lookahead },
    };
}

type Failure = {
    name: string;
    cause: string;
    arrange: () => void;
    /** Moves the clock where the failure is a timeout. */
    settle: () => Promise<void>;
};

const FAILURES: readonly Failure[] = [
    {
        name: 'construction rejects',
        cause: 'worklet module failed to register',
        arrange: () => {
            vi.mocked(ensureWorkletRegistered).mockRejectedValueOnce(new Error('worklet module failed to register'));
        },
        settle: () => Promise.resolve(),
    },
    {
        name: 'the processor reports no healthy engine',
        cause: 'gluten reported no latency: its engine is not running',
        arrange: () => {
            latencyAnswer = 'no-engine';
        },
        settle: () => Promise.resolve(),
    },
    {
        name: 'the latency request times out',
        cause: 'gluten did not report its latency within 10000 ms',
        arrange: () => {
            latencyAnswer = 'silence';
            vi.useFakeTimers();
        },
        settle: async () => {
            await vi.advanceTimersByTimeAsync(10_000);
        },
    },
];

type BuildOptions = {
    device?: Device;
    contributesAudio?: boolean;
    figures?: ReadonlyMap<string, number> | null;
    cancellationSignal?: AbortSignal;
};

async function build({ device = gluten(5), contributesAudio, figures, cancellationSignal }: BuildOptions = {}) {
    const ctx = new FakeOfflineAudioContext(SAMPLE_RATE) as unknown as BaseAudioContext;
    const node = { connect: vi.fn(), disconnect: vi.fn() } as unknown as AudioNode;
    const onWarning = vi.fn();
    const deviceLatencyMs = figures === null ? undefined : (figures ?? new Map([[device.id, GLUTEN_MS]]));
    const outcome = buildDeviceChain(ctx, [device], node, node, {
        trackName: 'Guitar',
        contributesAudio,
        deviceLatencyMs,
        cancellationSignal,
        onWarning,
    }).then(
        (entries) => ({ entries, error: undefined }),
        (error: unknown) => ({ entries: undefined, error })
    );
    return { outcome, onWarning };
}

const MISSING_FROM_EXPORT = expect.stringContaining('could not be loaded and is missing from the export');

describe('buildDeviceChain: a device the render compensated by fails to build (#7673)', () => {
    describe.each(FAILURES)('$name', (failure) => {
        it('refuses the render and names the failure as the cause', async () => {
            failure.arrange();
            const { outcome, onWarning } = await build();
            await failure.settle();
            const { entries, error } = await outcome;

            expect(entries).toBeUndefined();
            expect(isOfflineCompensatedDeviceDroppedError(error)).toBe(true);
            expect(error).toMatchObject({
                deviceId: 'gluten-5',
                deviceType: 'gluten',
                compensatedFrames: GLUTEN_FRAMES,
            });
            expect((error as Error).cause).toMatchObject({ message: failure.cause });
            expect((error as Error).message).toContain('No audio was rendered.');
            expect(onWarning).not.toHaveBeenCalledWith(MISSING_FROM_EXPORT);
        });

        it('keeps degrading on a strip that contributes no audio', async () => {
            failure.arrange();
            const { outcome, onWarning } = await build({ contributesAudio: false });
            await failure.settle();

            await expect(outcome).resolves.toEqual({ entries: [], error: undefined });
            expect(onWarning).toHaveBeenCalledWith(MISSING_FROM_EXPORT);
        });

        it('keeps degrading when the render handed no figures', async () => {
            failure.arrange();
            const { outcome, onWarning } = await build({ figures: null });
            await failure.settle();

            await expect(outcome).resolves.toEqual({ entries: [], error: undefined });
            expect(onWarning).toHaveBeenCalledWith(MISSING_FROM_EXPORT);
        });
    });

    it('keeps degrading when the compensated figure rounds to no frames', async () => {
        latencyAnswer = 'no-engine';
        // A nonzero figure under half a frame: the render delays the other strips by no frame for it.
        const underHalfFrameMs = (0.4 / SAMPLE_RATE) * 1000;
        const { outcome, onWarning } = await build({
            device: gluten(0),
            figures: new Map([['gluten-0', underHalfFrameMs]]),
        });

        await expect(outcome).resolves.toEqual({ entries: [], error: undefined });
        expect(onWarning).toHaveBeenCalledWith(MISSING_FROM_EXPORT);
    });

    it('refuses when the compensated figure rounds up to one frame', async () => {
        latencyAnswer = 'no-engine';
        // Over half a frame: the render delays the other strips by one frame for it.
        const overHalfFrameMs = (0.6 / SAMPLE_RATE) * 1000;
        const { outcome, onWarning } = await build({
            device: gluten(0),
            figures: new Map([['gluten-0', overHalfFrameMs]]),
        });
        const { entries, error } = await outcome;

        expect(entries).toBeUndefined();
        expect(isOfflineCompensatedDeviceDroppedError(error)).toBe(true);
        expect(error).toMatchObject({ deviceId: 'gluten-0', compensatedFrames: 1 });
        expect(onWarning).not.toHaveBeenCalledWith(MISSING_FROM_EXPORT);
    });

    it('builds the device with a matching figure and no warning', async () => {
        const { outcome, onWarning } = await build();
        const { entries, error } = await outcome;

        expect(error).toBeUndefined();
        expect(entries).toHaveLength(1);
        expect(onWarning).not.toHaveBeenCalled();
    });

    it('unwinds as a cancelled export, not as the refusal, once the render was cancelled', async () => {
        latencyAnswer = 'no-engine';
        const { outcome } = await build({ cancellationSignal: AbortSignal.abort() });
        const { error } = await outcome;

        expect(error).toMatchObject({ message: 'Export cancelled' });
        expect(isOfflineCompensatedDeviceDroppedError(error)).toBe(false);
    });
});
