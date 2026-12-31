import { fetchCompiledWasmModule } from '#/infra/audioWorklet/workletInitShared';

import type { DutchOvenDecay, DutchOvenDecayRequest, DutchOvenDecayWorkerReply } from '../../models/DutchOvenDecay';

const PROOF_CHAMBER_WASM_URL = '/wasm/proof-chamber/proof_chamber_bg.wasm';

type PendingMeasurement = {
    request: DutchOvenDecayRequest;
    resolve(decay: DutchOvenDecay): void;
    reject(error: unknown): void;
};

let worker: Worker | null = null;
let waiting: PendingMeasurement | null = null;
let draining = false;

function failure(reason: string): Error {
    return new Error(`Dutch Oven decay worker failed: ${reason}`);
}

function ask(target: Worker, wasmModule: WebAssembly.Module, request: DutchOvenDecayRequest): Promise<DutchOvenDecay> {
    return new Promise((resolve, reject) => {
        target.onmessage = ({ data }: MessageEvent<DutchOvenDecayWorkerReply>): void => {
            if (data.type === 'measured') {
                resolve(data.decay);
                return;
            }
            reject(failure(data.message));
        };
        target.onerror = (event: ErrorEvent): void => {
            reject(failure(event.message || 'it crashed'));
        };
        target.onmessageerror = (): void => {
            reject(failure('it sent an unreadable message'));
        };
        target.postMessage({ ...request, wasmModule });
    });
}

async function measure(request: DutchOvenDecayRequest): Promise<DutchOvenDecay> {
    const wasmModule = await fetchCompiledWasmModule(PROOF_CHAMBER_WASM_URL);
    worker ??= new Worker(new URL('../../workers/dutchOvenDecayWorker.ts', import.meta.url), { type: 'module' });
    return ask(worker, wasmModule, request);
}

async function drain(): Promise<void> {
    if (draining) {
        return;
    }
    draining = true;
    while (waiting) {
        const next = waiting;
        waiting = null;
        try {
            next.resolve(await measure(next.request));
        } catch (error) {
            // A trapped wasm instance cannot be trusted again, so the next request starts a fresh one.
            worker?.terminate();
            worker = null;
            next.reject(error);
        }
    }
    draining = false;
}

/**
 * Measure a Dutch Oven's decay in its Worker, one request at a time and the
 * newest next: a request still waiting when another arrives rejects with an
 * `AbortError`. A failure rejects its own request and is never retried or
 * moved to another thread.
 */
export function measureDutchOvenDecayInWorker(request: DutchOvenDecayRequest): Promise<DutchOvenDecay> {
    return new Promise((resolve, reject) => {
        waiting?.reject(new DOMException('A newer decay measurement replaced this one', 'AbortError'));
        waiting = { request, resolve, reject };
        void drain();
    });
}
