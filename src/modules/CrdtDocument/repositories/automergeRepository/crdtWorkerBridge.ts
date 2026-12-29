import { type Heads } from '@automerge/automerge';

import { logger } from '#/infra/logger/appLogger';

import { type DocId } from '../../models/CrdtDocumentTypes';
import { type EncodedIncrementalFrames } from '../../models/IncrementalPersistenceEncoding';

// ── CRDT Worker ───────────────────────────────────────────────────────────────
// Heavy Automerge WASM ops (load + loadIncremental loops, merge) run in a
// background Worker so the main thread stays responsive during project open
// and collaboration patch ingestion.

export type WorkerResponse =
    | { id: number; type: 'loaded'; compacted: [string, Uint8Array][]; rootId: string; unreadableDocIds?: string[] }
    | { id: number; type: 'merged'; compacted: [string, Uint8Array][]; mergedDocIds: string[]; newDocIds: string[] }
    | { id: number; type: 'compacted'; bundle: [string, Uint8Array][] }
    | { id: number; type: 'compactStale'; reason: string }
    | { id: number; type: 'incrementalsEncoded'; documents: EncodedIncrementalFrames[] }
    | { id: number; type: 'checkpointRootMediaInspected'; audioBufferIds: string[] }
    | { id: number; type: 'error'; message: string };

type PendingWorkerRequest = {
    resolve: (response: WorkerResponse) => void;
    reject: (reason: Error) => void;
};

type CrdtWorkerInstance = {
    worker: Worker;
    pending: Map<number, PendingWorkerRequest>;
    failed: boolean;
    handleMessage: (event: MessageEvent) => void;
    handleFatalError: (event: ErrorEvent | MessageEvent) => void;
};

// §135.3 — Worker + next-id coalesced into a single holder.
//
// CC-8: `shadowHeads` records the per-document heads of the worker's document
// replica — i.e. what the worker last materialised and this repository then
// installed verbatim. It is the only warrant for asking the worker to re-encode
// (`compactShadow`) instead of encoding on the main thread. `null` means "no
// trustworthy replica": a fresh or crashed worker, or a decode whose result was
// never installed here.
const crdtWorkerState: {
    instance: CrdtWorkerInstance | null;
    nextId: number;
    shadowHeads: Map<DocId, Heads> | null;
} = {
    instance: null,
    nextId: 0,
    shadowHeads: null,
};

function readCrdtWorkerShadowHeads(): Map<DocId, Heads> | null {
    return crdtWorkerState.shadowHeads;
}

function writeCrdtWorkerShadowHeads(heads: Map<DocId, Heads>): void {
    crdtWorkerState.shadowHeads = heads;
}

function clearCrdtWorkerShadowHeads(): void {
    crdtWorkerState.shadowHeads = null;
}

function failCrdtWorker(instance: CrdtWorkerInstance, error: Error): void {
    if (instance.failed) {
        return;
    }

    instance.failed = true;
    // The replica died with the worker; a replacement worker starts empty.
    crdtWorkerState.shadowHeads = null;
    if (crdtWorkerState.instance === instance) {
        crdtWorkerState.instance = null;
    }

    instance.worker.removeEventListener('message', instance.handleMessage);
    instance.worker.removeEventListener('error', instance.handleFatalError);
    instance.worker.removeEventListener('messageerror', instance.handleFatalError);
    try {
        instance.worker.terminate();
    } catch (terminationError) {
        logger.warn('[AutomergeRepository] Failed to terminate crashed CRDT worker:', terminationError);
    }

    const pending = Array.from(instance.pending.values());
    instance.pending.clear();
    for (const request of pending) {
        request.reject(error);
    }
}

function createCrdtWorkerInstance(): CrdtWorkerInstance {
    const worker = new Worker(new URL('../../workers/crdtWorker.ts', import.meta.url), { type: 'module' });
    let instance: CrdtWorkerInstance;

    function handleMessage(event: MessageEvent): void {
        if (instance.failed) {
            return;
        }

        const data = event.data as WorkerResponse;
        const request = instance.pending.get(data.id);
        if (!request) {
            return;
        }

        instance.pending.delete(data.id);
        if (data.type === 'error') {
            request.reject(new Error(data.message));
        } else {
            request.resolve(data);
        }
    }
    function handleFatalError(event: ErrorEvent | MessageEvent): void {
        let message = 'crdt worker postMessage failed';
        if (event instanceof ErrorEvent) {
            message = event.message;
        }
        failCrdtWorker(instance, new Error(`crdtWorker crashed: ${message}`));
    }

    instance = {
        worker,
        pending: new Map(),
        failed: false,
        handleMessage,
        handleFatalError,
    };
    worker.addEventListener('message', handleMessage);
    worker.addEventListener('error', handleFatalError);
    worker.addEventListener('messageerror', handleFatalError);
    return instance;
}

function getCrdtWorkerInstance(): CrdtWorkerInstance {
    if (!crdtWorkerState.instance) {
        // A newly spawned worker holds no replica yet.
        crdtWorkerState.shadowHeads = null;
        crdtWorkerState.instance = createCrdtWorkerInstance();
    }
    return crdtWorkerState.instance;
}

function invokeWorker(
    msg: Record<string, unknown>,
    options?: { transfer: Transferable[]; signal: AbortSignal }
): Promise<WorkerResponse> {
    let disconnectAbort: (() => void) | undefined;
    const response = new Promise<WorkerResponse>((resolve, reject) => {
        let instance: CrdtWorkerInstance;
        try {
            instance = getCrdtWorkerInstance();
            options?.signal.throwIfAborted();
        } catch (error) {
            if (error instanceof Error) {
                reject(error);
            } else {
                reject(new Error(String(error)));
            }
            return;
        }

        const id = crdtWorkerState.nextId++;
        instance.pending.set(id, { resolve, reject });
        function abortWorkerRequest(): void {
            instance.pending.delete(id);
            reject(new DOMException('Incremental encoding aborted', 'AbortError'));
        }
        try {
            if (options) {
                const { signal, transfer } = options;
                signal.addEventListener('abort', abortWorkerRequest, { once: true });
                disconnectAbort = () => signal.removeEventListener('abort', abortWorkerRequest);
                instance.worker.postMessage({ ...msg, id }, transfer);
            } else {
                instance.worker.postMessage({ ...msg, id });
            }
        } catch (error) {
            let message: string;
            if (error instanceof Error) {
                message = error.message;
            } else {
                message = String(error);
            }
            failCrdtWorker(instance, new Error(`crdtWorker postMessage failed: ${message}`, { cause: error }));
        }
    });
    if (!options) {
        return response;
    }
    return response.finally(() => disconnectAbort?.());
}

export const crdtWorkerBridge = Object.freeze({
    readCrdtWorkerShadowHeads,
    writeCrdtWorkerShadowHeads,
    clearCrdtWorkerShadowHeads,
    invokeWorker,
});
