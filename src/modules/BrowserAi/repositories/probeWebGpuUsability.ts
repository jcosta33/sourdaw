import {
    type WebGpuProbeObservation,
    type WebGpuProbeRequest,
    type WebGpuProbeResult,
    WebGpuProbeTimeoutError,
} from '../models/WebGpuProbe';

const WEBGPU_PROBE_TIMEOUT_MS = 10_000;

let inFlightProbe: Promise<WebGpuProbeObservation> | null = null;

function isWebGpuProbeResult(value: unknown): value is WebGpuProbeResult {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const status: unknown = Reflect.get(value, 'status');
    if (status === 'supported') {
        return true;
    }
    if (status !== 'unavailable') {
        return false;
    }
    const reason: unknown = Reflect.get(value, 'reason');
    return (
        reason === 'missing-surface' ||
        reason === 'adapter-unavailable' ||
        reason === 'fallback-adapter' ||
        reason === 'device-unavailable'
    );
}

export function probeWebGpuUsability(): Promise<WebGpuProbeObservation> {
    if (inFlightProbe !== null) {
        return inFlightProbe;
    }

    let worker: Worker;
    try {
        worker = new Worker(new URL('../workers/webGpuProbeWorker.ts', import.meta.url), { type: 'module' });
    } catch (error) {
        return Promise.reject(error);
    }

    const state = { settled: false };
    const probe = new Promise<WebGpuProbeObservation>((resolve, reject) => {
        let timeout: ReturnType<typeof setTimeout> | undefined;

        const finish = (): boolean => {
            if (state.settled) {
                return false;
            }
            state.settled = true;
            if (timeout !== undefined) {
                clearTimeout(timeout);
            }
            worker.onmessage = null;
            worker.onerror = null;
            worker.terminate();
            inFlightProbe = null;
            return true;
        };

        worker.onmessage = (event: MessageEvent<unknown>): void => {
            const response = event.data;
            const result: unknown =
                typeof response === 'object' && response !== null ? Reflect.get(response, 'result') : null;
            const workerCrossOriginIsolated: unknown =
                typeof response === 'object' && response !== null
                    ? Reflect.get(response, 'workerCrossOriginIsolated')
                    : null;
            if (
                typeof response !== 'object' ||
                response === null ||
                Reflect.get(response, 'type') !== 'webgpu-probe-result' ||
                !isWebGpuProbeResult(result) ||
                typeof workerCrossOriginIsolated !== 'boolean'
            ) {
                if (finish()) {
                    reject(new TypeError('WebGPU probe worker returned an invalid response'));
                }
                return;
            }
            if (finish()) {
                resolve({ webGpu: result, crossOriginIsolated: workerCrossOriginIsolated, workerAvailable: true });
            }
        };
        worker.onerror = (): void => {
            if (finish()) {
                reject(new Error('WebGPU probe worker failed'));
            }
        };

        timeout = setTimeout(() => {
            if (finish()) {
                reject(new WebGpuProbeTimeoutError());
            }
        }, WEBGPU_PROBE_TIMEOUT_MS);

        const request: WebGpuProbeRequest = { type: 'probe-webgpu' };
        try {
            worker.postMessage(request);
        } catch (error) {
            if (finish()) {
                reject(error);
            }
        }
    });

    if (!state.settled) {
        inFlightProbe = probe;
    }

    return probe;
}
