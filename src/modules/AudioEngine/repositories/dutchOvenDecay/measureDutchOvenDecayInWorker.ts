import { raceAbortSignal } from '#/infra/audioWorklet/raceAbortSignal';
import { fetchCompiledWasmModule } from '#/infra/audioWorklet/workletInitShared';

import type { DutchOvenDecay, DutchOvenDecayRequest, DutchOvenDecayWorkerReply } from '../../models/DutchOvenDecay';

const PROOF_CHAMBER_WASM_URL = '/wasm/proof-chamber/proof_chamber_bg.wasm';

let newest = new AbortController();

function failure(reason: string): Error {
    return new Error(`Dutch Oven decay worker failed: ${reason}`);
}

async function measure(request: DutchOvenDecayRequest, signal: AbortSignal): Promise<DutchOvenDecay> {
    const wasmModule = await raceAbortSignal(fetchCompiledWasmModule(PROOF_CHAMBER_WASM_URL), signal);
    signal.throwIfAborted();

    return new Promise<DutchOvenDecay>((resolve, reject) => {
        const worker = new Worker(new URL('../../workers/dutchOvenDecayWorker.ts', import.meta.url), {
            type: 'module',
        });

        function finish(): void {
            signal.removeEventListener('abort', onAbort);
            worker.onmessage = null;
            worker.onerror = null;
            worker.onmessageerror = null;
            worker.terminate();
        }
        function fail(error: unknown): void {
            finish();
            reject(error);
        }
        function onAbort(): void {
            fail(signal.reason);
        }

        worker.onmessage = ({ data }: MessageEvent<DutchOvenDecayWorkerReply>): void => {
            if (data.type === 'failed') {
                fail(failure(data.message));
                return;
            }
            finish();
            resolve(data.decay);
        };
        worker.onerror = (event: ErrorEvent): void => {
            fail(failure(event.message || 'it crashed'));
        };
        worker.onmessageerror = (): void => {
            fail(failure('it sent an unreadable message'));
        };
        signal.addEventListener('abort', onAbort, { once: true });

        try {
            worker.postMessage({ ...request, wasmModule });
        } catch (error) {
            fail(error);
        }
    });
}

/**
 * Measure a Dutch Oven's decay in a Worker of its own, terminated once it
 * answers, fails or is replaced, so at most one is ever alive. A newer request
 * cancels this one, which rejects with an `AbortError`. A failure is never
 * retried or moved to another thread.
 */
export function measureDutchOvenDecayInWorker(request: DutchOvenDecayRequest): Promise<DutchOvenDecay> {
    newest.abort(new DOMException('A newer decay measurement replaced this one', 'AbortError'));
    newest = new AbortController();
    return measure(request, newest.signal);
}
