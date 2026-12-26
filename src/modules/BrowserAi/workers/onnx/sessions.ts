import { type OnnxExecutionProvider } from '../../models/InferenceRequest';
import { MODEL_STORAGE_TRANSFER_TYPE, type ModelStorageTransferMessage } from '../../models/ModelStorageWorkerProtocol';

export type OrtInferenceSession = {
    run: (feeds: Record<string, OrtTensor>) => Promise<Record<string, OrtTensor>>;
    release: () => Promise<void>;
};

export type OrtTensor = {
    data: Float32Array | BigInt64Array | Int32Array | Uint8Array;
    dims: number[];
    /**
     * Releases the tensor's backing memory (GPU buffer or WASM heap allocation).
     * Present on every onnxruntime-web Tensor; optional here because tensors we
     * construct via `new ort.Tensor(...)` and those returned from `session.run()`
     * are the same runtime type, and disposal is a best-effort cleanup.
     */
    dispose?: () => void;
};

export type OrtModule = {
    InferenceSession: {
        create: (data: ArrayBuffer, options?: { executionProviders?: string[] }) => Promise<OrtInferenceSession>;
    };
    Tensor: new (
        type: string,
        data: ArrayBuffer | Float32Array | BigInt64Array | Int32Array | Uint8Array,
        dims: number[]
    ) => OrtTensor;
    env: { wasm: { numThreads: number }; logLevel: string };
};

export type SessionEntry = {
    session: OrtInferenceSession;
    modelId: string;
    executionProviders: OnnxExecutionProvider[];
    sizeBytes: number;
    lastUsedAt: number;
};

type SessionLoad = {
    modelId: string;
    controller: AbortController;
    subscribers: Set<string | symbol>;
    promise: Promise<SessionEntry>;
};

type ActiveRequest = {
    modelId: string;
    controller: AbortController;
};

export type ActiveRequestHandle = {
    controller: AbortController;
    finish: () => void;
};

const SESSION_MEMORY_BUDGET = 1024 * 1024 * 1024; // 1 GB

const sessionCache: Map<string, SessionEntry> = new Map();
const sessionLoads = new Map<string, SessionLoad>();
const activeRequests = new Map<string, ActiveRequest>();
let totalMemoryBytes = 0;
// Cache the in-flight import PROMISE (not just the resolved module): self.onmessage
// async chains interleave at every await, so two concurrent first messages could
// otherwise both pass the `if (ortModule)` guard, double-import onnxruntime-web, and
// configure ort.env twice. Coalescing on the promise makes the import-and-configure
// happen exactly once.
let ortPromise: Promise<OrtModule> | null = null;

function asError(value: unknown): Error {
    return value instanceof Error ? value : new Error(String(value));
}

function isAborted(controller: AbortController): boolean {
    return controller.signal.aborted;
}

function selectWasmThreads(): number {
    if (typeof crossOriginIsolated === 'undefined' || !crossOriginIsolated) {
        return 1;
    }
    const hardwareConcurrency: unknown = Reflect.get(navigator, 'hardwareConcurrency');
    if (typeof hardwareConcurrency === 'number') {
        return hardwareConcurrency;
    }
    return 4;
}

async function loadAndConfigureOrt(): Promise<OrtModule> {
    // Dynamic import keeps onnxruntime-web out of the main bundle
    // eslint-disable-next-line sourdaw/no-type-assertion-escape -- onnxruntime-web module shape diverges from OrtModule structural subset; double cast required
    const ort = (await import('onnxruntime-web')) as unknown as OrtModule;
    // Multi-threaded WASM requires SharedArrayBuffer which is only available
    // when crossOriginIsolated is true. IIFE workers (forced by Rolldown)
    // are not cross-origin isolated, so fall back to single-threaded.
    ort.env.wasm.numThreads = selectWasmThreads();
    // Suppress "Some nodes were not assigned to the preferred execution providers"
    // warnings — these are informational (ORT moves shape ops to CPU intentionally).
    ort.env.logLevel = 'error';
    return ort;
}

export function getOrt(): Promise<OrtModule> {
    // Reset the cache on failure so a later message can retry the import — without
    // this, one transient import error would poison every subsequent inference.
    ortPromise ??= loadAndConfigureOrt().catch((error: unknown) => {
        ortPromise = null;
        throw error;
    });
    return ortPromise;
}

function selectExecutionProviders(): OnnxExecutionProvider[] {
    if (typeof navigator !== 'undefined' && 'gpu' in navigator) {
        return ['webgpu', 'wasm'];
    }
    // Safety net — feature should have been disabled at the UI level
    console.warn('[OnnxWorker] WebGPU unavailable — falling back to WASM only');
    return ['wasm'];
}

async function createSessionWithProviderTruth(
    ort: OrtModule,
    modelData: ArrayBuffer
): Promise<Pick<SessionEntry, 'session' | 'executionProviders'>> {
    const candidates = selectExecutionProviders();
    let lastError: unknown;

    // ONNX Runtime filters unavailable providers from a multi-provider request
    // internally, but its public session object does not expose the filtered list.
    // Request one provider at a time so a successful create is decisive evidence
    // for the provider identity reported across the worker boundary.
    for (const provider of candidates) {
        try {
            const session = await ort.InferenceSession.create(modelData, { executionProviders: [provider] });
            return { session, executionProviders: [provider] };
        } catch (error) {
            lastError = error;
            console.warn(`[OnnxWorker] ${provider} session creation failed: ${String(error)}`);
        }
    }

    throw new Error(`No ONNX execution provider could create the session: ${String(lastError)}`);
}

async function evictLru(): Promise<void> {
    while (totalMemoryBytes > SESSION_MEMORY_BUDGET && sessionCache.size > 0) {
        let oldest: [string, SessionEntry] | null = null;
        for (const entry of sessionCache.entries()) {
            if (!oldest || entry[1].lastUsedAt < oldest[1].lastUsedAt) {
                oldest = entry;
            }
        }
        if (!oldest) {
            break;
        }
        const [id, entry] = oldest;
        // Remove from the cache and adjust accounting BEFORE awaiting release():
        // a concurrent getOrCreateSession touching this modelId during the await
        // must not find (and hand back) a session that is being released.
        sessionCache.delete(id);
        totalMemoryBytes -= entry.sizeBytes;
        await entry.session.release();
    }
}

function waitForSession(load: SessionLoad, requestId?: string, signal?: AbortSignal): Promise<SessionEntry> {
    const subId = requestId ?? Symbol();
    load.subscribers.add(subId);

    if (signal?.aborted) {
        load.subscribers.delete(subId);
        if (load.subscribers.size === 0) {
            load.controller.abort();
            if (sessionLoads.get(load.modelId) === load) {
                sessionLoads.delete(load.modelId);
            }
        }
        return Promise.reject(new Error(`Session creation was cancelled: ${load.modelId}`));
    }

    return new Promise<SessionEntry>((resolve, reject) => {
        const onAbort = (): void => {
            cleanup();
            load.subscribers.delete(subId);
            if (load.subscribers.size === 0) {
                load.controller.abort();
                if (sessionLoads.get(load.modelId) === load) {
                    sessionLoads.delete(load.modelId);
                }
            }
            reject(new Error(`Session creation was cancelled: ${load.modelId}`));
        };

        const cleanup = (): void => {
            signal?.removeEventListener('abort', onAbort);
        };

        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }

        load.promise.then(
            (entry) => {
                cleanup();
                load.subscribers.delete(subId);
                resolve(entry);
                return undefined;
            },
            (error: unknown) => {
                cleanup();
                load.subscribers.delete(subId);
                reject(asError(error));
                return undefined;
            }
        );
    });
}

export async function getOrCreateSession(
    modelId: string,
    modelData: ArrayBuffer,
    requestId?: string,
    signal?: AbortSignal
): Promise<SessionEntry> {
    if (signal?.aborted) {
        throw new Error(`Session creation was cancelled: ${modelId}`);
    }

    const cached = sessionCache.get(modelId);
    if (cached) {
        cached.lastUsedAt = Date.now();
        return cached;
    }

    const inFlight = sessionLoads.get(modelId);
    if (inFlight && !inFlight.controller.signal.aborted) {
        return waitForSession(inFlight, requestId, signal);
    }

    const controller = new AbortController();
    const subscribers = new Set<string | symbol>();
    let created: Pick<SessionEntry, 'session' | 'executionProviders'> | undefined;
    let load: SessionLoad | undefined;

    const loadPromise = (async (): Promise<SessionEntry> => {
        try {
            const ort = await getOrt();
            if (controller.signal.aborted) {
                throw new Error('Session creation was cancelled');
            }
            const sizeBytes = modelData.byteLength;
            created = await createSessionWithProviderTruth(ort, modelData);
            if (isAborted(controller) || subscribers.size === 0) {
                throw new Error('Session creation was cancelled');
            }
            const entry: SessionEntry = {
                session: created.session,
                modelId,
                executionProviders: created.executionProviders,
                sizeBytes,
                lastUsedAt: Date.now(),
            };
            sessionCache.set(modelId, entry);
            totalMemoryBytes += sizeBytes;
            created = undefined;
            await evictLru();
            return entry;
        } finally {
            if (sessionLoads.get(modelId) === load) {
                sessionLoads.delete(modelId);
            }
            if (created) {
                await created.session.release();
            }
        }
    })();
    void Promise.allSettled([loadPromise]);

    load = {
        modelId,
        controller,
        subscribers,
        promise: loadPromise,
    };
    sessionLoads.set(modelId, load);

    return waitForSession(load, requestId, signal);
}

export function receiveModelData(port: MessagePort, signal: AbortSignal): Promise<ArrayBuffer> {
    return new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = (): void => {
            signal.removeEventListener('abort', onAbort);
            port.onmessage = null;
            port.onmessageerror = null;
            port.close();
        };
        const succeed = (modelData: ArrayBuffer): void => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            resolve(modelData);
        };
        const fail = (error: Error): void => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            reject(error);
        };
        const onAbort = (): void => {
            fail(new Error('Model data transfer was cancelled'));
        };

        port.onmessage = (event: MessageEvent<ModelStorageTransferMessage>) => {
            const message = event.data;
            if (message.type === MODEL_STORAGE_TRANSFER_TYPE.modelData) {
                succeed(message.modelData);
                return;
            }
            fail(new Error(`${message.name}: ${message.message}`));
        };
        port.onmessageerror = () => {
            fail(new Error('Model storage worker returned unreadable model data'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) {
            onAbort();
            return;
        }
        port.start();
    });
}

export function getCachedSession(modelId: string): SessionEntry | undefined {
    return sessionCache.get(modelId);
}

export function getSessionStatus(): { loadedModels: string[]; memoryUsageBytes: number } {
    return {
        loadedModels: Array.from(sessionCache.keys()),
        memoryUsageBytes: totalMemoryBytes,
    };
}

export function abortActiveRequest(requestId: string): void {
    const activeRequest = activeRequests.get(requestId);
    if (activeRequest) {
        activeRequest.controller.abort();
    }
}

export function beginActiveRequest(requestId: string, modelId: string): ActiveRequestHandle {
    const controller = new AbortController();
    const activeRequest: ActiveRequest = { modelId, controller };
    activeRequests.set(requestId, activeRequest);
    return {
        controller,
        finish: () => {
            if (activeRequests.get(requestId) === activeRequest) {
                activeRequests.delete(requestId);
            }
        },
    };
}

export async function releaseSession(modelId: string): Promise<void> {
    for (const activeRequest of activeRequests.values()) {
        if (activeRequest.modelId === modelId) {
            activeRequest.controller.abort();
        }
    }
    const inFlight = sessionLoads.get(modelId);
    if (inFlight) {
        inFlight.controller.abort();
        sessionLoads.delete(modelId);
    }
    const entry = sessionCache.get(modelId);
    if (entry) {
        // Delete from the cache and adjust accounting BEFORE awaiting release(),
        // so a concurrent getOrCreateSession cannot return the released session.
        sessionCache.delete(modelId);
        totalMemoryBytes -= entry.sizeBytes;
        await entry.session.release();
    }
}
