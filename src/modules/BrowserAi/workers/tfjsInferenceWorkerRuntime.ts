import { type WorkerRequest, type WorkerResponse } from '../models/InferenceRequest';

import { type TfjsWorkerRuntime } from './tfjs/artifactSchema';
import { createTfjsWorkerSessionRuntime, type TfjsWorkerSessionRuntime } from './tfjs/sessions';

export type { TfjsWorkerModel, TfjsWorkerRuntime, TfjsWorkerTensor } from './tfjs/artifactSchema';
export { requireHardwareWebGpu, type VerifiedWebGpuDevice } from './tfjs/webGpuAdmission';

type CreateTfjsInferenceRequestHandlerInput = {
    initializeTfjs: () => Promise<TfjsWorkerRuntime>;
    postResponse: (response: WorkerResponse, transfer?: Transferable[]) => void;
};

/** Testable DDSP worker state machine; the worker shell only adapts real TensorFlow.js objects. */
export function createTfjsInferenceRequestHandler(input: CreateTfjsInferenceRequestHandlerInput): {
    dispose: () => Promise<void>;
    handleRequest: (request: WorkerRequest) => Promise<void>;
} {
    const sessions: TfjsWorkerSessionRuntime = createTfjsWorkerSessionRuntime(input);

    async function handleRequest(request: WorkerRequest): Promise<void> {
        if (request.type === 'cancel-request') {
            sessions.cancelRequest(request.requestId);
            return;
        }
        if (request.type === 'dispose-worker') {
            await sessions.dispose();
            input.postResponse({ type: 'worker-disposed', requestId: request.requestId });
            return;
        }
        if (request.type === 'release-ddsp-session') {
            await sessions.releaseSession(request.sessionKey);
            input.postResponse({
                type: 'ddsp-session-released',
                requestId: request.requestId,
                sessionKey: request.sessionKey,
            });
            return;
        }
        if (request.type === 'get-status') {
            input.postResponse({
                type: 'status',
                requestId: request.requestId,
                loadedModels: sessions.getLoadedSessionKeys(),
                memoryUsageBytes: 0,
            });
            return;
        }
        if (request.type !== 'create-ddsp-session' && request.type !== 'run-ddsp-inference') {
            if ('requestId' in request) {
                input.postResponse({
                    type: 'error',
                    requestId: request.requestId,
                    error: `Unsupported TF.js request: ${request.type}`,
                });
            }
            return;
        }
        await sessions.execute(request);
    }

    function dispose(): Promise<void> {
        return sessions.dispose();
    }

    return { dispose, handleRequest };
}
