import {
    type DdspSettings,
    type DdspStoredArtifact,
    type WorkerRequest,
    type WorkerResponse,
} from '../../models/InferenceRequest';
import { MODEL_STORAGE_TRANSFER_TYPE } from '../../models/ModelStorageWorkerProtocol';

import {
    collectPredictionTensors,
    parseModelJson,
    parseSettings,
    validateArtifactSet,
    validateOutputShape,
    type TfjsModelArtifacts,
    type TfjsWorkerModel,
    type TfjsWorkerRuntime,
    type TfjsWorkerTensor,
} from './artifactSchema';

type CreateTfjsWorkerSessionRuntimeInput = {
    initializeTfjs: () => Promise<TfjsWorkerRuntime>;
    postResponse: (response: WorkerResponse, transfer?: Transferable[]) => void;
};

type CreateDdspSessionRequest = Extract<WorkerRequest, { type: 'create-ddsp-session' }>;
type RunDdspInferenceRequest = Extract<WorkerRequest, { type: 'run-ddsp-inference' }>;
type DdspInferenceRequest = CreateDdspSessionRequest | RunDdspInferenceRequest;

type DdspSession = {
    model: TfjsWorkerModel;
    settings: DdspSettings;
};

type SessionLoad = {
    artifacts: DdspStoredArtifact[];
    controller: AbortController;
    promise: Promise<DdspSession>;
    sessionKey: string;
    subscribers: Set<string>;
};

type ActiveRequest = {
    controller: AbortController;
    sessionKey: string;
    settled: Promise<void>;
    settle: () => void;
};

type TfjsSessionState = {
    activeRequests: Map<string, ActiveRequest>;
    closedPorts: WeakSet<MessagePort>;
    disposed: boolean;
    disposedModels: WeakSet<TfjsWorkerModel>;
    disposedTensors: WeakSet<TfjsWorkerTensor>;
    disposePromise: Promise<void> | undefined;
    inFlightSessionLoads: Set<SessionLoad>;
    input: CreateTfjsWorkerSessionRuntimeInput;
    modelReleases: Map<string, Promise<void>>;
    sessionLoads: Map<string, SessionLoad>;
    sessions: Map<string, DdspSession>;
    tfPromise: Promise<TfjsWorkerRuntime> | undefined;
};

export type TfjsWorkerSessionRuntime = {
    cancelRequest: (requestId: string) => void;
    dispose: () => Promise<void>;
    execute: (request: DdspInferenceRequest) => Promise<void>;
    getLoadedSessionKeys: () => string[];
    releaseSession: (sessionKey: string) => Promise<void>;
};

const DDSP_NATIVE_SAMPLE_RATE = 16_000;

function abortError(): Error {
    const error = new Error('DDSP request cancelled');
    error.name = 'AbortError';
    return error;
}

function throwIfAborted(signal: AbortSignal): void {
    if (signal.aborted) {
        throw abortError();
    }
}

function asError(value: unknown): Error {
    return value instanceof Error ? value : new Error(String(value));
}

function closePort(state: TfjsSessionState, port: MessagePort): void {
    if (state.closedPorts.has(port)) {
        return;
    }
    state.closedPorts.add(port);
    port.onmessage = null;
    port.onmessageerror = null;
    port.close();
}

function closeArtifactPorts(state: TfjsSessionState, artifacts: readonly DdspStoredArtifact[]): void {
    for (const artifact of artifacts) {
        closePort(state, artifact.modelDataPort);
    }
}

function disposeModel(state: TfjsSessionState, model: TfjsWorkerModel): void {
    if (state.disposedModels.has(model)) {
        return;
    }
    state.disposedModels.add(model);
    model.dispose();
}

function disposeTensor(state: TfjsSessionState, tensor: TfjsWorkerTensor): void {
    if (state.disposedTensors.has(tensor)) {
        return;
    }
    state.disposedTensors.add(tensor);
    tensor.dispose();
}

function disposeCachedSessions(state: TfjsSessionState): void {
    for (const session of state.sessions.values()) {
        disposeModel(state, session.model);
    }
    state.sessions.clear();
}

function getTfjs(state: TfjsSessionState): Promise<TfjsWorkerRuntime> {
    state.tfPromise ??= state.input.initializeTfjs().catch((error: unknown) => {
        state.tfPromise = undefined;
        throw error;
    });
    return state.tfPromise;
}

function requireWebgpu(tf: TfjsWorkerRuntime): 'webgpu' {
    const backend = tf.getBackend();
    if (backend !== 'webgpu') {
        throw new Error(`DDSP requires the webgpu TF.js backend; runtime selected ${backend || 'none'}`);
    }
    return backend;
}

async function readArtifact(
    state: TfjsSessionState,
    artifact: DdspStoredArtifact,
    signal: AbortSignal
): Promise<ArrayBuffer> {
    return new Promise((resolve, reject) => {
        const port = artifact.modelDataPort;
        let settled = false;
        const finish = (result: { bytes: ArrayBuffer } | { error: unknown }): void => {
            if (settled) {
                return;
            }
            settled = true;
            signal.removeEventListener('abort', onAbort);
            closePort(state, port);
            if ('bytes' in result) {
                if (result.bytes.byteLength !== artifact.sizeBytes) {
                    reject(new Error(`DDSP artifact transfer size drifted: ${artifact.path}`));
                } else {
                    resolve(result.bytes);
                }
            } else {
                reject(asError(result.error));
            }
        };
        const onAbort = (): void => finish({ error: abortError() });
        port.onmessage = (
            event: MessageEvent<{ message?: string; modelData?: ArrayBuffer; type?: string } | undefined>
        ) => {
            const message = event.data;
            if (message?.type === MODEL_STORAGE_TRANSFER_TYPE.modelData && message.modelData !== undefined) {
                finish({ bytes: message.modelData });
            } else {
                finish({ error: new Error(message?.message ?? `Unable to read DDSP artifact: ${artifact.path}`) });
            }
        };
        port.onmessageerror = () => finish({ error: new Error(`DDSP artifact port is unreadable: ${artifact.path}`) });
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) {
            onAbort();
            return;
        }
        try {
            port.start();
        } catch (error) {
            finish({ error });
        }
    });
}

function createSessionLoad(state: TfjsSessionState, request: CreateDdspSessionRequest): SessionLoad {
    validateArtifactSet(request.artifacts);
    const controller = new AbortController();
    const load: SessionLoad = {
        artifacts: request.artifacts,
        controller,
        sessionKey: request.sessionKey,
        subscribers: new Set(),
        promise: Promise.resolve().then(async () => {
            let loadedModel: TfjsWorkerModel | undefined;
            try {
                const byPath = new Map(load.artifacts.map((artifact) => [artifact.path, artifact]));
                const modelArtifact = byPath.get('model.json');
                const shardArtifact = byPath.get('group1-shard1of1.bin');
                const settingsArtifact = byPath.get('settings.json');
                if (!modelArtifact || !shardArtifact || !settingsArtifact) {
                    throw new Error('DDSP artifact manifest is incomplete');
                }
                const tf = await getTfjs(state);
                requireWebgpu(tf);
                throwIfAborted(controller.signal);
                const modelJson = parseModelJson(await readArtifact(state, modelArtifact, controller.signal));
                const weightData = await readArtifact(state, shardArtifact, controller.signal);
                const settings = parseSettings(await readArtifact(state, settingsArtifact, controller.signal));
                throwIfAborted(controller.signal);
                const modelArtifacts: TfjsModelArtifacts = {
                    modelTopology: modelJson.modelTopology,
                    weightData,
                    weightSpecs: modelJson.weightsManifest.flatMap(({ weights }) => weights),
                };
                if (modelJson.convertedBy !== undefined) {
                    modelArtifacts.convertedBy = modelJson.convertedBy;
                }
                if (modelJson.format !== undefined) {
                    modelArtifacts.format = modelJson.format;
                }
                if (modelJson.generatedBy !== undefined) {
                    modelArtifacts.generatedBy = modelJson.generatedBy;
                }
                loadedModel = await tf.loadGraphModel({ load: () => Promise.resolve(modelArtifacts) });
                throwIfAborted(controller.signal);
                requireWebgpu(tf);
                if (state.disposed || load.subscribers.size === 0) {
                    throw abortError();
                }
                const session = { model: loadedModel, settings };
                state.sessions.set(load.sessionKey, session);
                loadedModel = undefined;
                return session;
            } finally {
                if (loadedModel) {
                    disposeModel(state, loadedModel);
                }
                closeArtifactPorts(state, load.artifacts);
                state.inFlightSessionLoads.delete(load);
                if (state.sessionLoads.get(load.sessionKey) === load) {
                    state.sessionLoads.delete(load.sessionKey);
                }
            }
        }),
    };
    state.inFlightSessionLoads.add(load);
    state.sessionLoads.set(request.sessionKey, load);
    return load;
}

async function waitForSession(
    state: TfjsSessionState,
    load: SessionLoad,
    requestId: string,
    signal: AbortSignal
): Promise<DdspSession> {
    load.subscribers.add(requestId);
    try {
        return await new Promise<DdspSession>((resolve, reject) => {
            const onAbort = (): void => reject(abortError());
            signal.addEventListener('abort', onAbort, { once: true });
            void load.promise.then(
                (session) => {
                    signal.removeEventListener('abort', onAbort);
                    resolve(session);
                    return undefined;
                },
                (error: unknown) => {
                    signal.removeEventListener('abort', onAbort);
                    reject(asError(error));
                    return undefined;
                }
            );
        });
    } finally {
        load.subscribers.delete(requestId);
        if (load.subscribers.size === 0 && state.sessionLoads.get(load.sessionKey) === load) {
            load.controller.abort();
        }
    }
}

async function createSession(
    state: TfjsSessionState,
    request: CreateDdspSessionRequest,
    signal: AbortSignal
): Promise<void> {
    const existing = state.sessions.get(request.sessionKey);
    if (existing) {
        closeArtifactPorts(state, request.artifacts);
        const backend = requireWebgpu(await getTfjs(state));
        throwIfAborted(signal);
        state.input.postResponse({
            type: 'session-created',
            requestId: request.requestId,
            sessionKey: request.sessionKey,
            backend,
            modelFrameLength: existing.settings.modelMaxFrameLength,
            settings: existing.settings,
        });
        return;
    }
    let load = state.sessionLoads.get(request.sessionKey);
    if (load?.controller.signal.aborted) {
        load = undefined;
    }
    if (load) {
        closeArtifactPorts(state, request.artifacts);
    } else {
        try {
            load = createSessionLoad(state, request);
        } catch (error) {
            closeArtifactPorts(state, request.artifacts);
            throw error;
        }
    }
    const session = await waitForSession(state, load, request.requestId, signal);
    throwIfAborted(signal);
    state.input.postResponse({
        type: 'session-created',
        requestId: request.requestId,
        sessionKey: request.sessionKey,
        backend: requireWebgpu(await getTfjs(state)),
        modelFrameLength: session.settings.modelMaxFrameLength,
        settings: session.settings,
    });
}

function requireInferenceSession(state: TfjsSessionState, sessionKey: string): DdspSession {
    const session = state.sessions.get(sessionKey);
    if (!session) {
        throw new Error(`DDSP session not found: ${sessionKey}`);
    }
    return session;
}

function validateInferenceFeatures(request: RunDdspInferenceRequest, session: DdspSession): void {
    if (
        request.f0Hz.length !== request.loudnessDb.length ||
        request.f0Hz.length !== session.settings.modelMaxFrameLength
    ) {
        throw new Error('DDSP input tensors must match the checkpoint model frame length');
    }
    if (!request.f0Hz.every(Number.isFinite) || !request.loudnessDb.every(Number.isFinite)) {
        throw new TypeError('DDSP input tensors must contain only finite values');
    }
}

async function runInference(
    state: TfjsSessionState,
    request: RunDdspInferenceRequest,
    signal: AbortSignal
): Promise<void> {
    const session = requireInferenceSession(state, request.sessionKey);
    validateInferenceFeatures(request, session);
    const tf = await getTfjs(state);
    const backend = requireWebgpu(tf);
    throwIfAborted(signal);
    let pitch: TfjsWorkerTensor | undefined;
    let loudness: TfjsWorkerTensor | undefined;
    let outputs: TfjsWorkerTensor[] = [];
    try {
        pitch = tf.tensor1d(request.f0Hz);
        loudness = tf.tensor1d(request.loudnessDb);
        const prediction = collectPredictionTensors(session.model.predict({ f0_hz: pitch, loudness_db: loudness }));
        outputs = prediction.tensors;
        if (!prediction.valid) {
            throw new Error('DDSP model returned an invalid tensor map');
        }
        if (outputs.length !== 1 || outputs[0] === undefined) {
            throw new Error('DDSP model must return exactly one audio tensor');
        }
        const values = await outputs[0].data();
        throwIfAborted(signal);
        validateOutputShape(outputs[0], values.length);
        const audio = Float32Array.from(values, Number);
        if (!audio.every(Number.isFinite)) {
            throw new TypeError('DDSP model returned non-finite audio');
        }
        state.input.postResponse(
            {
                type: 'ddsp-result',
                requestId: request.requestId,
                audio,
                nativeSampleRate: DDSP_NATIVE_SAMPLE_RATE,
                backend,
            },
            [audio.buffer]
        );
    } finally {
        if (pitch) {
            disposeTensor(state, pitch);
        }
        if (loudness) {
            disposeTensor(state, loudness);
        }
        for (const output of outputs) {
            disposeTensor(state, output);
        }
    }
}

function releaseSession(state: TfjsSessionState, sessionKey: string): Promise<void> {
    const priorRelease = state.modelReleases.get(sessionKey);
    const loads = Array.from(state.inFlightSessionLoads).filter((load) => load.sessionKey === sessionKey);
    for (const load of loads) {
        load.controller.abort();
    }
    const matchingRequests = Array.from(state.activeRequests.values()).filter(
        (request) => request.sessionKey === sessionKey
    );
    for (const request of matchingRequests) {
        request.controller.abort();
    }
    const release = (async (): Promise<void> => {
        if (priorRelease) {
            await priorRelease;
        }
        await Promise.allSettled(matchingRequests.map(({ settled }) => settled));
        await Promise.allSettled(loads.map(({ promise }) => promise));
        const session = state.sessions.get(sessionKey);
        if (session) {
            disposeModel(state, session.model);
            state.sessions.delete(sessionKey);
        }
    })();
    const tracked = release.finally(() => {
        if (state.modelReleases.get(sessionKey) === tracked) {
            state.modelReleases.delete(sessionKey);
        }
    });
    state.modelReleases.set(sessionKey, tracked);
    return tracked;
}

function cancelRequest(state: TfjsSessionState, requestId: string): void {
    state.activeRequests.get(requestId)?.controller.abort();
}

function disposeSessionRuntime(state: TfjsSessionState): Promise<void> {
    if (state.disposePromise) {
        return state.disposePromise;
    }
    state.disposed = true;
    const requests = [...state.activeRequests.values()];
    for (const request of requests) {
        request.controller.abort();
    }
    const loads = [...state.inFlightSessionLoads];
    for (const load of loads) {
        load.controller.abort();
        closeArtifactPorts(state, load.artifacts);
    }
    state.disposePromise = Promise.allSettled([
        ...requests.map(({ settled }) => settled),
        ...loads.map(({ promise }) => promise),
        ...state.modelReleases.values(),
    ]).then(() => {
        state.sessionLoads.clear();
        state.inFlightSessionLoads.clear();
        disposeCachedSessions(state);
        return undefined;
    });
    return state.disposePromise;
}

async function executeRequest(state: TfjsSessionState, request: DdspInferenceRequest): Promise<void> {
    if (state.activeRequests.has(request.requestId)) {
        if (request.type === 'create-ddsp-session') {
            closeArtifactPorts(state, request.artifacts);
        }
        state.input.postResponse({ type: 'error', requestId: request.requestId, error: 'Duplicate DDSP request id' });
        return;
    }
    const sessionKey = request.sessionKey;
    const controller = new AbortController();
    let settle = (): void => undefined;
    const settled = new Promise<void>((resolve) => {
        settle = resolve;
    });
    const activeRequest = { controller, sessionKey, settled, settle };
    state.activeRequests.set(request.requestId, activeRequest);
    let createStarted = false;
    try {
        const releasing = state.modelReleases.get(sessionKey);
        if (releasing) {
            await releasing;
        }
        throwIfAborted(controller.signal);
        if (state.disposed) {
            throw new Error('TF.js worker is disposed');
        }
        if (request.type === 'create-ddsp-session') {
            createStarted = true;
            await createSession(state, request, controller.signal);
        } else {
            await runInference(state, request, controller.signal);
        }
    } catch (error) {
        if (request.type === 'create-ddsp-session' && !createStarted) {
            closeArtifactPorts(state, request.artifacts);
        }
        state.input.postResponse({
            type: 'error',
            requestId: request.requestId,
            error: error instanceof Error ? error.message : String(error),
        });
    } finally {
        if (state.activeRequests.get(request.requestId) === activeRequest) {
            state.activeRequests.delete(request.requestId);
        }
        activeRequest.settle();
    }
}

export function createTfjsWorkerSessionRuntime(input: CreateTfjsWorkerSessionRuntimeInput): TfjsWorkerSessionRuntime {
    const state: TfjsSessionState = {
        activeRequests: new Map(),
        closedPorts: new WeakSet(),
        disposed: false,
        disposedModels: new WeakSet(),
        disposedTensors: new WeakSet(),
        disposePromise: undefined,
        inFlightSessionLoads: new Set(),
        input,
        modelReleases: new Map(),
        sessionLoads: new Map(),
        sessions: new Map(),
        tfPromise: undefined,
    };
    return {
        cancelRequest: (requestId) => cancelRequest(state, requestId),
        dispose: () => disposeSessionRuntime(state),
        execute: (request) => executeRequest(state, request),
        getLoadedSessionKeys: () => [...state.sessions.keys()],
        releaseSession: (sessionKey) => releaseSession(state, sessionKey),
    };
}
