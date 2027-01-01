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

function prepareTransferableBytes(bytes: Uint8Array): ArrayBuffer {
    if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
        return bytes.buffer;
    }
    return new Uint8Array(bytes).buffer;
}

function toError(error: unknown): Error {
    if (error instanceof Error) {
        return error;
    }
    return new Error(String(error));
}

function invalidResponse(): Error {
    return new Error('Invalid DAWproject ZIP extraction worker response');
}

const RESERVED_ENTRY_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false;
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function decodeEntries(value: unknown): Record<string, Uint8Array<ArrayBuffer>> {
    if (
        typeof value !== 'object' ||
        value === null ||
        Array.isArray(value) ||
        Object.getPrototypeOf(value) !== Object.prototype
    ) {
        throw invalidResponse();
    }
    const entries: Record<string, Uint8Array<ArrayBuffer>> = {};
    for (const [path, buffer] of Object.entries(value)) {
        if (RESERVED_ENTRY_KEYS.has(path) || !(buffer instanceof ArrayBuffer)) {
            throw invalidResponse();
        }
        entries[path] = new Uint8Array(buffer);
    }
    return entries;
}

function decodeResponse(response: unknown): Record<string, Uint8Array<ArrayBuffer>> {
    if (!isPlainRecord(response) || !Object.hasOwn(response, 'type')) {
        throw invalidResponse();
    }
    if (response.type === 'error' && Object.hasOwn(response, 'message') && typeof response.message === 'string') {
        throw new ZipArchiveError(response.message);
    }
    if (response.type !== 'success' || !Object.hasOwn(response, 'entries')) {
        throw invalidResponse();
    }
    return decodeEntries(response.entries);
}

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

        const transferableBytes = prepareTransferableBytes(bytes);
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
            try {
                const entries = decodeResponse(event.data);
                finish(() => resolve({ entries }));
            } catch (error) {
                finish(() => reject(toError(error)));
            }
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
            finish(() => reject(toError(error)));
        }
    });
}
