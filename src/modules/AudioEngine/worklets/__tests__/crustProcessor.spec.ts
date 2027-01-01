import { afterEach, describe, expect, it, vi } from 'vitest';

import { LATENCY_REPORT_MESSAGE_TYPE, REPORT_LATENCY_MESSAGE_TYPE } from '../../models/OfflineLatencyReport';
import { createGrowableMemory, installWorkletGlobals, type GrowableMemory } from '../../testing/wasmViewGrowthHarness';

type CrustProcessorLike = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
};

const { registry } = installWorkletGlobals<CrustProcessorLike>();
const memory: GrowableMemory = createGrowableMemory(64 * 1024);
const rawAutomationExportNames = [
    'crustinstance_get_sat_mix_automation_ptr',
    'crustinstance_process_with_sat_mix_automation',
] as const;
const rawAutomationExports: Record<(typeof rawAutomationExportNames)[number], (() => number) | undefined> = {
    crustinstance_get_sat_mix_automation_ptr: () => 0,
    crustinstance_process_with_sat_mix_automation: () => 0,
};
const paramCalls: Array<{ name: string; value: number }> = [];

class CrustInstanceMock {
    get_input_left_ptr(): number {
        throw new Error('Crust test render trap');
    }

    get_input_right_ptr(): number {
        return 512;
    }
    get_right_ptr(): number {
        return 1536;
    }
    process(_frames: number): number {
        return 1024;
    }
    get_sat_mix_automation_ptr(): number {
        return 4096;
    }
    process_with_sat_mix_automation(_frames: number, _offset: number): number {
        return 1024;
    }

    set_param(name: string, value: number): void {
        paramCalls.push({ name, value });
    }

    get_latency_samples(): number {
        return 10 + paramCalls.length;
    }
}

vi.mock('../../wasm/daw_dsp.js', () => ({
    initSync: vi.fn(() => ({ memory, ...rawAutomationExports })),
    CrustInstance: CrustInstanceMock,
}));

const MINIMAL_WASM_MODULE = new WebAssembly.Module(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));

async function loadProcessor(options: Record<string, unknown> = {}): Promise<CrustProcessorLike> {
    await import('../crustProcessor');
    const Ctor = registry.get('crust-processor');
    if (!Ctor) {
        throw new Error('crust-processor was not registered');
    }
    return new Ctor({ processorOptions: { wasmModule: MINIMAL_WASM_MODULE, ...options } });
}

function send(proc: CrustProcessorLike, data: unknown): void {
    proc.port.onmessage?.({ data });
}

function initializeControl(proc: CrustProcessorLike): void {
    send(proc, {
        schemaVersion: 1,
        command: 'initialize-fallback-control',
        target: {
            trackId: 'track-1',
            deviceId: 'crust-1',
            deviceType: 'crust',
            parameterIds: [
                'gain',
                'ceiling',
                'style',
                'algorithm',
                'lookahead',
                'attack',
                'release',
                'attackAuto',
                'releaseAuto',
                'channelLinkTransient',
                'channelLinkRelease',
                'truePeak',
                'oversampling',
                'satEnabled',
                'satAlgorithm',
                'satDrive',
                'satMix',
                'deltaListen',
                'unityGain',
                'multiBand',
                'crossover1',
                'crossover2',
                'scHpfEnabled',
                'scHpfFreq',
                'stereoMode',
                'dither',
                'outputBitDepth',
                'bypass',
                'resetTruePeak',
                'resetLoudness',
            ],
        },
        correlation: { workletGeneration: 1 },
    });
}

function control(
    parameterId: string,
    value: number,
    controlSequence: number,
    scheduling: { targetFrame: number | null; deadlineFrame: number | null } = {
        targetFrame: null,
        deadlineFrame: null,
    }
): Record<string, unknown> {
    return {
        schemaVersion: 1,
        command: 'set-fallback-param',
        target: { trackId: 'track-1', deviceId: 'crust-1', deviceType: 'crust', parameterId },
        value,
        correlation: { workletGeneration: 1, controlSequence },
        scheduling,
    };
}

describe('CrustProcessor latency report', () => {
    afterEach(() => vi.restoreAllMocks());

    it('reports a bounded process fault once and copies the first dry block', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init' });
        const getInputLeft = vi.spyOn(CrustInstanceMock.prototype, 'get_input_left_ptr');
        proc.port.postMessage.mockClear();
        const input = [new Float32Array(128).fill(0.5), new Float32Array(128).fill(0.25)];
        const output = [new Float32Array(128), new Float32Array(128)];

        proc.process([input], [output]);
        expect(output).toEqual(input);
        proc.process([input], [output]);
        expect(getInputLeft).toHaveBeenCalledOnce();
        expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith({
            type: 'error',
            message: 'Audio processor failed',
            code: 'process-failed',
            frame: 0,
        });
    });

    it('answers null before an engine exists', async () => {
        const proc = await loadProcessor();

        send(proc, { type: REPORT_LATENCY_MESSAGE_TYPE });

        expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith({
            type: LATENCY_REPORT_MESSAGE_TYPE,
            latency: null,
        });
    });

    it('answers null once the processor has faulted', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init' });
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        send(proc, {
            get type(): string {
                throw new Error('wasm trap');
            },
        });
        proc.port.postMessage.mockClear();

        send(proc, { type: REPORT_LATENCY_MESSAGE_TYPE });

        expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith({
            type: LATENCY_REPORT_MESSAGE_TYPE,
            latency: null,
        });
    });

    it('answers with the latency the engine holds after the parameters posted before the request', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init' });
        initializeControl(proc);
        paramCalls.length = 0;
        send(proc, control('ceiling', -1, 1));
        send(proc, control('gain', 3, 2));
        proc.port.postMessage.mockClear();

        send(proc, { type: REPORT_LATENCY_MESSAGE_TYPE });

        expect(paramCalls).toHaveLength(2);
        expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith({
            type: LATENCY_REPORT_MESSAGE_TYPE,
            latency: 12,
        });
    });
});

describe('CrustProcessor control protocol', () => {
    it('forwards a target-bound loudness reset through the runtime parameter bridge', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init' });
        initializeControl(proc);
        paramCalls.length = 0;

        send(proc, control('resetLoudness', 1, 1));

        expect(paramCalls).toEqual([{ name: 'reset_loudness', value: 1 }]);
    });

    it('rejects the legacy raw parameter message before it reaches WASM', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init' });
        paramCalls.length = 0;

        send(proc, { type: 'param', name: 'ceiling', value: -1 });

        expect(paramCalls).toEqual([]);
    });

    it('accepts only an in-order immediate envelope with its initialized target', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init' });
        initializeControl(proc);
        paramCalls.length = 0;

        send(proc, control('ceiling', -1, 1));
        send(proc, control('unknown', 0.5, 2));
        send(proc, {
            ...control('ceiling', -2, 2),
            target: { trackId: 'track-1', deviceId: 'forged', deviceType: 'crust', parameterId: 'ceiling' },
        });
        send(proc, control('ceiling', -3, 1));
        send(proc, control('ceiling', -4, 2, { targetFrame: 128, deadlineFrame: 256 }));
        send(proc, { ...control('ceiling', -5, 2), value: Number.NaN });

        expect(paramCalls).toEqual([{ name: 'ceiling', value: -1 }]);
    });
});

describe('Crust offline Sat Mix automation', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.stubGlobal('currentFrame', 0);
    });

    function plan(
        segments: unknown = [
            { startFrame: 133, endFrame: 136, startValue: 20, endValue: 50 },
            { startFrame: 136, endFrame: 136, startValue: 70, endValue: 70 },
            { startFrame: 136, endFrame: 138, startValue: 60, endValue: 0 },
        ]
    ) {
        return {
            type: 'admit-crust-offline-automation',
            schemaVersion: 1,
            workletGeneration: 7,
            parameter: 'satMix',
            horizon: 512,
            segments,
        };
    }

    async function offline() {
        const proc = await loadProcessor({ offline: true, horizon: 512, workletGeneration: 7 });
        send(proc, { type: 'init' });
        proc.port.postMessage.mockClear();
        return proc;
    }

    function block(proc: CrustProcessorLike) {
        const input = [new Float32Array(128), new Float32Array(128)];
        const output = [new Float32Array(128), new Float32Array(128)];
        proc.process([input], [output]);
    }

    it('stamps an off-grid plan on the corrected frame clock in one whole-block call', async () => {
        vi.stubGlobal('currentFrame', 0);
        const proc = await offline();
        vi.spyOn(CrustInstanceMock.prototype, 'get_input_left_ptr').mockReturnValue(0);
        const fixed = vi.spyOn(CrustInstanceMock.prototype, 'process');
        const scheduled = vi.spyOn(CrustInstanceMock.prototype, 'process_with_sat_mix_automation');
        const pointer = vi.spyOn(CrustInstanceMock.prototype, 'get_sat_mix_automation_ptr');
        send(proc, plan());
        expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'crust-offline-automation-ready' });
        expect(pointer).toHaveBeenCalledOnce();
        block(proc);
        expect(fixed).toHaveBeenCalledExactlyOnceWith(128);
        expect(scheduled).not.toHaveBeenCalled();
        block(proc); // raw currentFrame intentionally remains zero
        expect(scheduled).toHaveBeenCalledExactlyOnceWith(128, 5);
        expect(pointer).toHaveBeenCalledOnce();
        const values = new Float32Array(memory.buffer, 4096, 128);
        expect(Array.from(values.slice(5, 13))).toEqual([20, 30, 40, 60, 30, 0, 0, 0]);
    });

    it('accepts a restated seed and stamps its ramp', async () => {
        vi.stubGlobal('currentFrame', 0);
        const proc = await offline();
        vi.spyOn(CrustInstanceMock.prototype, 'get_input_left_ptr').mockReturnValue(0);
        const scheduled = vi.spyOn(CrustInstanceMock.prototype, 'process_with_sat_mix_automation');
        send(proc, plan([{ startFrame: 0, endFrame: 2, startValue: 20, endValue: 60, restatesSeed: true }]));
        expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'crust-offline-automation-ready' });
        block(proc);
        expect(scheduled).toHaveBeenCalledExactlyOnceWith(128, 0);
        expect(Array.from(new Float32Array(memory.buffer, 4096, 4))).toEqual([20, 40, 60, 60]);
    });

    it.each([
        ['stale generation', { ...plan(), workletGeneration: 8 }],
        [
            'false restated seed',
            plan([{ startFrame: 0, endFrame: 1, startValue: 0, endValue: 1, restatesSeed: false }]),
        ],
        ['unknown segment property', plan([{ startFrame: 0, endFrame: 1, startValue: 0, endValue: 1, extra: true }])],
        ['unknown envelope property', { ...plan(), extra: true }],
        ['negative mix', plan([{ startFrame: 0, endFrame: 1, startValue: -1, endValue: 1 }])],
        ['mix above 100', plan([{ startFrame: 0, endFrame: 1, startValue: 0, endValue: 101 }])],
        ['frame beyond horizon', plan([{ startFrame: 0, endFrame: 513, startValue: 0, endValue: 1 }])],
        ['malformed segment', plan([null])],
        [
            'overlapping segments',
            plan([
                { startFrame: 1, endFrame: 5, startValue: 0, endValue: 10 },
                { startFrame: 4, endFrame: 6, startValue: 10, endValue: 20 },
            ]),
        ],
    ])('refuses %s without a ready receipt', async (_label, request) => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const proc = await offline();
        send(proc, request);
        expect(proc.port.postMessage).not.toHaveBeenCalledWith({ type: 'crust-offline-automation-ready' });
        expect(proc.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });

    it.each([
        ['non-array segments', plan(null), 'Crust offline automation admission refused'],
        [
            'nonnumeric segment field',
            plan([{ startFrame: 0, endFrame: 1, startValue: '20', endValue: 30 }]),
            'Invalid Crust offline automation segment',
        ],
    ])('refuses %s with a type error', async (_label, request, message) => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const proc = await offline();
        send(proc, request);
        expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'error', message });
        expect(log).toHaveBeenCalledWith('CrustProcessor error:', expect.any(TypeError));
    });

    it.each(rawAutomationExportNames)(
        'refuses admission before rendering when raw export %s is missing',
        async (missingExport) => {
            vi.spyOn(console, 'error').mockImplementation(() => undefined);
            const original = rawAutomationExports[missingExport];
            rawAutomationExports[missingExport] = undefined;
            try {
                const proc = await offline();
                const fixed = vi.spyOn(CrustInstanceMock.prototype, 'process');
                send(proc, plan());
                expect(proc.port.postMessage).not.toHaveBeenCalledWith({ type: 'crust-offline-automation-ready' });
                expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith(
                    expect.objectContaining({ type: 'error', message: 'Crust offline automation admission refused' })
                );
                expect(fixed).not.toHaveBeenCalled();
            } finally {
                rawAutomationExports[missingExport] = original;
            }
        }
    );

    it.each(['get_sat_mix_automation_ptr', 'process_with_sat_mix_automation'] as const)(
        'refuses admission when %s is missing',
        async (missingMethod) => {
            vi.spyOn(console, 'error').mockImplementation(() => undefined);
            const proc = await offline();
            const fixed = vi.spyOn(CrustInstanceMock.prototype, 'process');
            const descriptor = Object.getOwnPropertyDescriptor(CrustInstanceMock.prototype, missingMethod);
            if (!descriptor) {
                throw new Error(`Missing test fixture method ${missingMethod}`);
            }
            Object.defineProperty(CrustInstanceMock.prototype, missingMethod, { ...descriptor, value: undefined });
            try {
                send(proc, plan());
                expect(proc.port.postMessage).not.toHaveBeenCalledWith({ type: 'crust-offline-automation-ready' });
                expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith(
                    expect.objectContaining({ type: 'error' })
                );
                expect(fixed).not.toHaveBeenCalled();
            } finally {
                Object.defineProperty(CrustInstanceMock.prototype, missingMethod, descriptor);
            }
        }
    );

    it('refuses a duplicate and a plan after rendering starts', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const proc = await offline();
        send(proc, plan());
        proc.port.postMessage.mockClear();
        send(proc, plan());
        expect(proc.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
        const late = await offline();
        vi.spyOn(CrustInstanceMock.prototype, 'get_input_left_ptr').mockReturnValue(0);
        block(late);
        late.port.postMessage.mockClear();
        send(late, plan());
        expect(late.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });

    it('ignores the private command on a healthy live processor', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init' });
        proc.port.postMessage.mockClear();
        send(proc, plan());
        send(proc, { type: REPORT_LATENCY_MESSAGE_TYPE });
        expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith({
            type: LATENCY_REPORT_MESSAGE_TYPE,
            latency: 10 + paramCalls.length,
        });
    });
});
