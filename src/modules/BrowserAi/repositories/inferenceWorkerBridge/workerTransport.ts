import { type WorkerRequest, type WorkerResponse } from '../../models/InferenceRequest';
import { updateActiveRenderProgress } from '../../stores/inferenceProgressStore';

import { type WorkerState } from './types';

function toError(reason: unknown, fallback: string): Error {
    if (reason instanceof Error) {
        return reason;
    }
    return new Error(typeof reason === 'string' && reason ? reason : fallback);
}

function createAbortError(): DOMException {
    return new DOMException('Render cancelled', 'AbortError');
}

function throwIfAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted) {
        throw createAbortError();
    }
}

function stopWorkerWithCallback(
    state: WorkerState,
    stoppedWorker: Worker,
    onWorkerStopped: (state: WorkerState) => void
): void {
    stoppedWorker.onmessage = null;
    stoppedWorker.onerror = null;
    stoppedWorker.onmessageerror = null;
    stoppedWorker.terminate();
    if (state.worker === stoppedWorker) {
        state.worker = null;
        state.initialized = false;
    }
    onWorkerStopped(state);
}

function resetWorkerWithCallback(
    state: WorkerState,
    failedWorker: Worker,
    reason: Error,
    onWorkerStopped: (state: WorkerState) => void
): void {
    if (state.worker !== failedWorker) {
        return;
    }
    for (const { reject } of state.pendingRequests.values()) {
        reject(reason);
    }
    state.pendingRequests.clear();
    stopWorkerWithCallback(state, failedWorker, onWorkerStopped);
}

function createMessageHandlerWithCallback(
    state: WorkerState,
    worker: Worker,
    onWorkerStopped: (state: WorkerState) => void
): (event: MessageEvent<WorkerResponse>) => void {
    return (event: MessageEvent<WorkerResponse>): void => {
        const msg = event.data;

        if (msg.type === 'worker-fatal-error') {
            resetWorkerWithCallback(state, worker, new Error(msg.error), onWorkerStopped);
            return;
        }

        // Progress events don't resolve a pending request
        if (msg.type === 'inference-progress') {
            updateActiveRenderProgress({
                requestId: msg.requestId,
                stage: msg.stage,
                progress: msg.progress,
            });
            return;
        }

        const requestId = 'requestId' in msg ? msg.requestId : '';
        const pending = state.pendingRequests.get(requestId);
        if (!pending) {
            return;
        }

        state.pendingRequests.delete(requestId);

        if (msg.type === 'error') {
            pending.reject(new Error(msg.error));
        } else {
            pending.resolve(msg);
        }
    };
}

function installFailureHandlersWithCallback(
    state: WorkerState,
    worker: Worker,
    label: string,
    onWorkerStopped: (state: WorkerState) => void
): void {
    worker.onerror = (event) => {
        resetWorkerWithCallback(
            state,
            worker,
            new Error(event.message || `${label} inference worker failed`),
            onWorkerStopped
        );
    };
    worker.onmessageerror = () => {
        resetWorkerWithCallback(
            state,
            worker,
            new Error(`${label} inference worker returned an unreadable response`),
            onWorkerStopped
        );
    };
}

type WorkerRequestTarget = {
    worker: Worker;
    state: WorkerState;
    onWorkerStopped: (state: WorkerState) => void;
};

function sendWorkerRequest(
    { worker, state, onWorkerStopped }: WorkerRequestTarget,
    request: WorkerRequest,
    transferable?: Transferable[]
): Promise<WorkerResponse> {
    return new Promise<WorkerResponse>((resolve, reject) => {
        const requestId = 'requestId' in request ? request.requestId : '';
        if (requestId) {
            state.pendingRequests.set(requestId, { resolve, reject });
        }
        try {
            if (transferable && transferable.length > 0) {
                worker.postMessage(request, transferable);
            } else {
                worker.postMessage(request);
            }
        } catch (error) {
            for (const item of transferable ?? []) {
                if (item instanceof MessagePort) {
                    item.close();
                }
            }
            resetWorkerWithCallback(state, worker, toError(error, 'Inference worker request failed'), onWorkerStopped);
            return;
        }
        // For fire-and-forget messages (no requestId), resolve immediately
        if (!requestId) {
            resolve({ type: 'status', requestId: '', loadedModels: [], memoryUsageBytes: 0 });
        }
    });
}

/** Create lifecycle and request-transport helpers bound to a worker-stop callback. */
export function createInferenceWorkerTransport(onWorkerStopped: (state: WorkerState) => void) {
    function stopWorker(state: WorkerState, stoppedWorker: Worker): void {
        stopWorkerWithCallback(state, stoppedWorker, onWorkerStopped);
    }

    function resetWorkerAfterFailure(state: WorkerState, failedWorker: Worker, reason: Error): void {
        resetWorkerWithCallback(state, failedWorker, reason, onWorkerStopped);
    }

    function createMessageHandler(state: WorkerState, worker: Worker): (event: MessageEvent<WorkerResponse>) => void {
        return createMessageHandlerWithCallback(state, worker, onWorkerStopped);
    }

    function installFailureHandlers(state: WorkerState, worker: Worker, label: string): void {
        installFailureHandlersWithCallback(state, worker, label, onWorkerStopped);
    }

    function sendRequest(
        worker: Worker,
        state: WorkerState,
        request: WorkerRequest,
        transferable?: Transferable[]
    ): Promise<WorkerResponse> {
        return sendWorkerRequest({ worker, state, onWorkerStopped }, request, transferable);
    }

    return {
        toError,
        createAbortError,
        throwIfAborted,
        stopWorker,
        resetWorkerAfterFailure,
        createMessageHandler,
        installFailureHandlers,
        sendRequest,
    };
}
