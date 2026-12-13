import { ZipArchiveError, type ZipExtractionLimits } from '#/infra/archive/extractGuardedZip';

import { type DawProjectZipWorkerPhase, type DawProjectZipWorkerRequest } from '../models/DawProjectZipWorkerProtocol';

type ExtractDawProjectZipEntriesInput = {
    bytes: Uint8Array;
    phase: DawProjectZipWorkerPhase;
    restrictLimits: Partial<ZipExtractionLimits>;
    signal?: AbortSignal;
};

type ExtractDawProjectZipEntriesOutput = Promise<{
    entries: Record<string, Uint8Array<ArrayBuffer>>;
}>;

const EXTRACTION_TIMEOUT_MS = 120_000;

/** Runs guarded extraction off the main thread, with one worker per phase. */
export function extractDawProjectZipEntries({
    bytes,
    phase,
    restrictLimits,
    signal,
}: ExtractDawProjectZipEntriesInput): ExtractDawProjectZipEntriesOutput {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
        }

        const transferableBytes =
            bytes.buffer instanceof ArrayBuffer &&
            bytes.byteOffset === 0 &&
            bytes.byteLength === bytes.buffer.byteLength
                ? bytes.buffer
                : new Uint8Array(bytes).buffer;
        const worker = new Worker(new URL('../workers/dawProjectZipWorker.ts', import.meta.url), { type: 'module' });
        let settled = false;
        const timeout = setTimeout(() => {
            finish(() => reject(new Error('DAWproject ZIP extraction worker timed out')));
        }, EXTRACTION_TIMEOUT_MS);

        function finish(callback: () => void): void {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timeout);
            worker.onmessage = null;
            worker.onerror = null;
            worker.onmessageerror = null;
            signal?.removeEventListener('abort', onAbort);
            worker.terminate();
            callback();
        }

        function onAbort(): void {
            finish(() => reject(new DOMException('Aborted', 'AbortError')));
        }

        worker.onmessage = (event: MessageEvent<unknown>) => {
            const response = event.data;
            if (typeof response !== 'object' || response === null || !('type' in response)) {
                finish(() => reject(new Error('Invalid DAWproject ZIP extraction worker response')));
                return;
            }
            if (response.type === 'error' && 'message' in response && typeof response.message === 'string') {
                finish(() => reject(new ZipArchiveError(response.message)));
                return;
            }
            if (
                response.type !== 'success' ||
                !('entries' in response) ||
                typeof response.entries !== 'object' ||
                response.entries === null ||
                Array.isArray(response.entries) ||
                Object.getPrototypeOf(response.entries) !== Object.prototype
            ) {
                finish(() => reject(new Error('Invalid DAWproject ZIP extraction worker response')));
                return;
            }
            const entries: Record<string, Uint8Array<ArrayBuffer>> = {};
            for (const [path, buffer] of Object.entries(response.entries)) {
                if (!(buffer instanceof ArrayBuffer)) {
                    finish(() => reject(new Error('Invalid DAWproject ZIP extraction worker response')));
                    return;
                }
                entries[path] = new Uint8Array(buffer);
            }
            finish(() => resolve({ entries }));
        };
        worker.onerror = (event) => {
            finish(() => reject(new Error(event.message || 'DAWproject ZIP extraction worker failed')));
        };
        worker.onmessageerror = () => {
            finish(() => reject(new Error('DAWproject ZIP extraction worker returned an unreadable response')));
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        const request: DawProjectZipWorkerRequest = { bytes: transferableBytes, phase, restrictLimits };
        try {
            worker.postMessage(request, [transferableBytes]);
        } catch (error) {
            finish(() => reject(error instanceof Error ? error : new Error(String(error))));
        }
    });
}
