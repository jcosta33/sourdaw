/**
 * ONNX Inference Worker — handles DiffSinger and Kokoro TTS via onnxruntime-web.
 *
 * Bundled as a separate chunk by Vite via the `?worker` import in inferenceWorkerBridge.ts.
 * Always initialized when browser AI features are active.
 *
 * Design:
 * - ONNX sessions are created per model and cached by modelId
 * - LRU eviction applied when total weight memory exceeds 1 GB
 * - Progress events emitted per pipeline stage
 * - Audio buffers transferred via Transferable (zero-copy)
 */

import { type WorkerRequest, type WorkerResponse } from '../models/InferenceRequest';

import { mapOrtOutputsToTensorData, runDiffSingerPhrase, runKokoroOnnx, tensorDataToOrt } from './onnx/pipelines';
import {
    abortActiveRequest,
    beginActiveRequest,
    getCachedSession,
    getOrt,
    getOrCreateSession,
    getSessionStatus,
    receiveModelData,
    releaseSession,
    type OrtTensor,
} from './onnx/sessions';

type CreateSessionRequest = Extract<WorkerRequest, { type: 'create-session' }>;
type CreateSessionFromModelPortRequest = Extract<WorkerRequest, { type: 'create-session-from-model-port' }>;
type RunInferenceRequest = Extract<WorkerRequest, { type: 'run-inference' }>;
type RunKokoroTtsRequest = Extract<WorkerRequest, { type: 'run-kokoro-tts' }>;
type RunDiffSingerPhraseRequest = Extract<WorkerRequest, { type: 'run-diffsinger-phrase' }>;

async function handleCreateSession(request: CreateSessionRequest): Promise<void> {
    const activeRequest = beginActiveRequest(request.requestId, request.modelId);
    try {
        const entry = await getOrCreateSession(
            request.modelId,
            request.modelData,
            request.requestId,
            activeRequest.controller.signal
        );
        if (activeRequest.controller.signal.aborted) {
            throw new Error(`Session creation was cancelled: ${request.modelId}`);
        }
        const response: WorkerResponse = {
            type: 'session-created',
            requestId: request.requestId,
            modelId: request.modelId,
            executionProviders: entry.executionProviders,
        };
        self.postMessage(response);
    } catch (error) {
        const response: WorkerResponse = { type: 'error', requestId: request.requestId, error: String(error) };
        self.postMessage(response);
    } finally {
        activeRequest.finish();
    }
}

async function handleCreateSessionFromModelPort(request: CreateSessionFromModelPortRequest): Promise<void> {
    const activeRequest = beginActiveRequest(request.requestId, request.modelId);
    try {
        const modelData = await receiveModelData(request.modelDataPort, activeRequest.controller.signal);
        const entry = await getOrCreateSession(
            request.modelId,
            modelData,
            request.requestId,
            activeRequest.controller.signal
        );
        if (activeRequest.controller.signal.aborted) {
            throw new Error(`Session creation was cancelled: ${request.modelId}`);
        }
        const response: WorkerResponse = {
            type: 'session-created',
            requestId: request.requestId,
            modelId: request.modelId,
            executionProviders: entry.executionProviders,
        };
        self.postMessage(response);
    } catch (error) {
        const response: WorkerResponse = { type: 'error', requestId: request.requestId, error: String(error) };
        self.postMessage(response);
    } finally {
        activeRequest.finish();
    }
}

async function handleRunInference(request: RunInferenceRequest): Promise<void> {
    const entry = getCachedSession(request.modelId);
    if (!entry) {
        const response: WorkerResponse = {
            type: 'error',
            requestId: request.requestId,
            error: `Session not found: ${request.modelId}`,
        };
        self.postMessage(response);
        return;
    }
    try {
        const ort = await getOrt();
        entry.lastUsedAt = Date.now();
        const feeds: Record<string, OrtTensor> = Object.fromEntries(
            Object.entries(request.feeds).map(([key, td]) => [key, tensorDataToOrt(ort, td)] as const)
        );
        const outputs = await entry.session.run(feeds);
        const resultOutputs = mapOrtOutputsToTensorData(outputs);
        const response: WorkerResponse = {
            type: 'inference-result',
            requestId: request.requestId,
            outputs: resultOutputs,
        };
        self.postMessage(response);
    } catch (error) {
        const response: WorkerResponse = { type: 'error', requestId: request.requestId, error: String(error) };
        self.postMessage(response);
    }
}

async function handleKokoroTts(request: RunKokoroTtsRequest): Promise<void> {
    try {
        const progressMsg: WorkerResponse = {
            type: 'inference-progress',
            requestId: request.requestId,
            stage: 'Synthesizing speech',
            progress: 0.1,
        };
        self.postMessage(progressMsg);

        const audio = await runKokoroOnnx(request.requestId, request.inputIds, request.style, request.speed);
        const response: WorkerResponse = {
            type: 'tts-result',
            requestId: request.requestId,
            audio,
            // Kokoro ONNX outputs 24 kHz PCM
            samplingRate: 24000,
        };
        self.postMessage(response, [audio.buffer]);
    } catch (error) {
        const response: WorkerResponse = { type: 'error', requestId: request.requestId, error: String(error) };
        self.postMessage(response);
    }
}

async function handleDiffSingerPhrase(request: RunDiffSingerPhraseRequest): Promise<void> {
    try {
        const progressMsg: WorkerResponse = {
            type: 'inference-progress',
            requestId: request.requestId,
            stage: 'Preparing sessions',
            progress: 0.02,
        };
        self.postMessage(progressMsg);

        // All sessions must have been pre-loaded via 'create-session' messages
        const audio = await runDiffSingerPhrase(request.requestId, request);
        const response: WorkerResponse = {
            type: 'diffsinger-result',
            requestId: request.requestId,
            audio,
        };
        self.postMessage(response, [audio.buffer]);
    } catch (error) {
        const response: WorkerResponse = { type: 'error', requestId: request.requestId, error: String(error) };
        self.postMessage(response);
    }
}

self.onmessage = async (event: MessageEvent<WorkerRequest>): Promise<void> => {
    const req = event.data;

    if (req.type === 'cancel-request') {
        abortActiveRequest(req.requestId);
        return;
    }

    if (req.type === 'create-session') {
        await handleCreateSession(req);
        return;
    }

    if (req.type === 'create-session-from-model-port') {
        await handleCreateSessionFromModelPort(req);
        return;
    }

    if (req.type === 'run-inference') {
        await handleRunInference(req);
        return;
    }

    if (req.type === 'release-session') {
        await releaseSession(req.modelId);
        return;
    }

    if (req.type === 'get-status') {
        // Answer from the LIVE sessionCache — never a stale snapshot. Callers that
        // skip re-loading a session rely on this reflecting LRU eviction.
        const status = getSessionStatus();
        const response: WorkerResponse = {
            type: 'status',
            requestId: req.requestId,
            loadedModels: status.loadedModels,
            memoryUsageBytes: status.memoryUsageBytes,
        };
        self.postMessage(response);
        return;
    }

    if (req.type === 'run-kokoro-tts') {
        await handleKokoroTts(req);
        return;
    }

    if (req.type === 'run-diffsinger-phrase') {
        await handleDiffSingerPhrase(req);
        return;
    }
};
