import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    type WebGpuProbeRequest,
    type WebGpuProbeResponse,
    WebGpuProbeTimeoutError,
} from '../../models/WebGpuProbe';
import { probeWebGpuUsability } from '../probeWebGpuUsability';

type FakeWorker = {
    url: string;
    options: WorkerOptions;
    onmessage: ((event: MessageEvent<WebGpuProbeResponse>) => void) | null;
    onerror: ((event: ErrorEvent) => void) | null;
    postMessage: ReturnType<typeof vi.fn<(message: WebGpuProbeRequest) => void>>;
    terminate: ReturnType<typeof vi.fn>;
};

const OriginalWorker = globalThis.Worker;
let installedWorkers: FakeWorker[] = [];
let postMessageError: Error | null = null;
let constructorError: Error | null = null;

beforeEach(() => {
    installedWorkers = [];
    postMessageError = null;
    constructorError = null;
    class WorkerStub {
        url: string;
        options: WorkerOptions;
        onmessage: ((event: MessageEvent<WebGpuProbeResponse>) => void) | null = null;
        onerror: ((event: ErrorEvent) => void) | null = null;
        postMessage = vi.fn<(message: WebGpuProbeRequest) => void>(() => {
            if (postMessageError) {
                throw postMessageError;
            }
        });
        terminate = vi.fn();

        constructor(url: string | URL, options: WorkerOptions) {
            if (constructorError) {
                throw constructorError;
            }
            this.url = String(url);
            this.options = options;
            installedWorkers.push(this);
        }
    }
    globalThis.Worker = WorkerStub as unknown as typeof Worker;
});

afterEach(() => {
    globalThis.Worker = OriginalWorker;
    vi.useRealTimers();
});

function installedWorker(): FakeWorker {
    const worker = installedWorkers.at(-1);
    if (!worker) {
        throw new Error('WebGPU probe worker was not constructed');
    }
    return worker;
}

describe('probeWebGpuUsability', () => {
    it('runs the one-shot probe in its dedicated module worker', async () => {
        vi.useFakeTimers();
        const result = probeWebGpuUsability();
        const worker = installedWorker();

        expect(worker.url).toContain('webGpuProbeWorker');
        expect(worker.options).toEqual({ type: 'module' });
        expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'probe-webgpu' });

        worker.onmessage?.({
            data: {
                type: 'webgpu-probe-result',
                result: { status: 'supported' },
                workerCrossOriginIsolated: true,
            },
        } as MessageEvent<WebGpuProbeResponse>);

        await expect(result).resolves.toEqual({
            webGpu: { status: 'supported' },
            crossOriginIsolated: true,
            workerAvailable: true,
        });
        expect(worker.terminate).toHaveBeenCalledTimes(1);
        expect(worker.onmessage).toBeNull();
        expect(worker.onerror).toBeNull();

        await vi.advanceTimersByTimeAsync(10_001);

        expect(worker.terminate).toHaveBeenCalledTimes(1);
        expect(worker.onmessage).toBeNull();
        expect(worker.onerror).toBeNull();
    });

    it('preserves an explicit unavailable outcome and terminates the worker', async () => {
        const result = probeWebGpuUsability();
        const worker = installedWorker();

        worker.onmessage?.({
            data: {
                type: 'webgpu-probe-result',
                result: { status: 'unavailable', reason: 'fallback-adapter' },
                workerCrossOriginIsolated: false,
            },
        } as MessageEvent<WebGpuProbeResponse>);

        await expect(result).resolves.toEqual({
            webGpu: { status: 'unavailable', reason: 'fallback-adapter' },
            crossOriginIsolated: false,
            workerAvailable: true,
        });
        expect(worker.terminate).toHaveBeenCalledTimes(1);
    });

    it('rejects invalid worker responses instead of treating them as support', async () => {
        const result = probeWebGpuUsability();
        const worker = installedWorker();

        worker.onmessage?.({
            data: {
                type: 'webgpu-probe-result',
                result: { status: 'available' },
                workerCrossOriginIsolated: true,
            },
        } as unknown as MessageEvent<WebGpuProbeResponse>);

        await expect(result).rejects.toThrow('invalid response');
        expect(worker.terminate).toHaveBeenCalledTimes(1);
    });

    it('rejects a WebGPU verdict that omits the worker isolation fact', async () => {
        const result = probeWebGpuUsability();
        const worker = installedWorker();

        worker.onmessage?.({
            data: { type: 'webgpu-probe-result', result: { status: 'supported' } },
        } as unknown as MessageEvent<WebGpuProbeResponse>);

        await expect(result).rejects.toThrow('invalid response');
        expect(worker.terminate).toHaveBeenCalledTimes(1);
    });

    it('rejects worker failures and terminates the worker', async () => {
        vi.useFakeTimers();
        const result = probeWebGpuUsability();
        const worker = installedWorker();

        worker.onerror?.(new ErrorEvent('error', { error: new Error('worker crashed') }));

        await expect(result).rejects.toThrow('WebGPU probe worker failed');
        expect(worker.terminate).toHaveBeenCalledTimes(1);
        expect(worker.onmessage).toBeNull();
        expect(worker.onerror).toBeNull();

        await vi.advanceTimersByTimeAsync(10_001);

        expect(worker.terminate).toHaveBeenCalledTimes(1);
    });

    it('rejects when the module worker constructor throws before a worker exists', async () => {
        constructorError = new Error('WebGPU probe worker construction failed');

        await expect(probeWebGpuUsability()).rejects.toThrow('WebGPU probe worker construction failed');
        expect(installedWorkers).toHaveLength(0);
    });

    it('cleans up when posting the probe request throws synchronously', async () => {
        vi.useFakeTimers();
        postMessageError = new Error('postMessage refused');

        const result = probeWebGpuUsability();
        const worker = installedWorker();

        await expect(result).rejects.toThrow('postMessage refused');
        expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'probe-webgpu' });
        expect(worker.terminate).toHaveBeenCalledTimes(1);
        expect(worker.onmessage).toBeNull();
        expect(worker.onerror).toBeNull();

        await vi.advanceTimersByTimeAsync(10_001);

        expect(worker.terminate).toHaveBeenCalledTimes(1);
    });

    it('fails closed and terminates a silent worker after the finite probe deadline', async () => {
        vi.useFakeTimers();
        const result = probeWebGpuUsability();
        const worker = installedWorker();
        const rejection = expect(result).rejects.toBeInstanceOf(WebGpuProbeTimeoutError);

        await vi.runAllTimersAsync();

        await rejection;
        await expect(result).rejects.toThrow('WebGPU probe worker timed out');
        expect(worker.terminate).toHaveBeenCalledTimes(1);
        expect(worker.onmessage).toBeNull();
        expect(worker.onerror).toBeNull();
    });

    it('shares one in-flight probe worker for concurrent callers', async () => {
        const first = probeWebGpuUsability();
        const second = probeWebGpuUsability();

        expect(installedWorkers).toHaveLength(1);
        expect(second).toBe(first);

        const worker = installedWorker();
        worker.onmessage?.({
            data: {
                type: 'webgpu-probe-result',
                result: { status: 'supported' },
                workerCrossOriginIsolated: true,
            },
        } as MessageEvent<WebGpuProbeResponse>);

        await expect(first).resolves.toEqual({
            webGpu: { status: 'supported' },
            crossOriginIsolated: true,
            workerAvailable: true,
        });
        await expect(second).resolves.toEqual({
            webGpu: { status: 'supported' },
            crossOriginIsolated: true,
            workerAvailable: true,
        });
    });

    it('starts a fresh worker after a previous probe timed out', async () => {
        vi.useFakeTimers();
        const first = probeWebGpuUsability();
        const firstWorker = installedWorker();
        const firstRejection = expect(first).rejects.toBeInstanceOf(WebGpuProbeTimeoutError);

        await vi.runAllTimersAsync();
        await firstRejection;
        expect(firstWorker.terminate).toHaveBeenCalledTimes(1);

        const second = probeWebGpuUsability();
        expect(installedWorkers).toHaveLength(2);
        const secondWorker = installedWorker();
        secondWorker.onmessage?.({
            data: {
                type: 'webgpu-probe-result',
                result: { status: 'supported' },
                workerCrossOriginIsolated: true,
            },
        } as MessageEvent<WebGpuProbeResponse>);

        await expect(second).resolves.toEqual({
            webGpu: { status: 'supported' },
            crossOriginIsolated: true,
            workerAvailable: true,
        });
        expect(secondWorker.terminate).toHaveBeenCalledTimes(1);
    });
});
