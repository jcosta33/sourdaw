import { raceAbortSignal } from '#/infra/audioWorklet/raceAbortSignal';
import { fetchCompiledWasmModule } from '#/infra/audioWorklet/workletInitShared';

import type { DutchOvenDecay, DutchOvenDecayRequest, DutchOvenDecayWorkerReply } from '../../models/DutchOvenDecay';

const PROOF_CHAMBER_WASM_URL = '/wasm/proof-chamber/proof_chamber_bg.wasm';

function failure(reason: string): Error {
    return new Error(`Dutch Oven decay worker failed: ${reason}`);
}

function abortReason(signal: AbortSignal): Error {
    if (signal.reason instanceof Error) {
        return signal.reason;
    }
    return new DOMException('Dutch Oven decay measurement aborted', 'AbortError');
}

function caughtError(error: unknown): Error {
    if (error instanceof Error) {
        return error;
    }
    return failure(String(error));
}

/**
 * Measure a Dutch Oven's decay in a Worker of its own, terminated once it
 * answers, fails or its signal aborts, which rejects with the signal's reason.
 * A failure is never retried or moved to another thread.
 */
export async function measureDutchOvenDecayInWorker(
    request: DutchOvenDecayRequest,
    signal: AbortSignal
): Promise<DutchOvenDecay> {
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
        function fail(error: Error): void {
            finish();
            reject(error);
        }
        function onAbort(): void {
            fail(abortReason(signal));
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
            fail(caughtError(error));
        }
    });
}
