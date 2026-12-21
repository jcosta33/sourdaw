import {
    decodedBankResourceSupport,
    type DecodedBankResourceState,
    type LoadDecodedBankInput,
    type ManifestEntry,
} from './decodedBankResourceState';

import type { SampleManifest } from './sampleManifest';

const { createAbortError, normalizeError } = decodedBankResourceSupport;

function createManifestEntry(state: DecodedBankResourceState, manifestUrl: string): ManifestEntry {
    const controller = new AbortController();
    state.manifestLoads++;
    let promise: Promise<SampleManifest>;
    try {
        const loadManifest = state.loadManifest;
        promise = loadManifest(manifestUrl, controller.signal);
    } catch (error) {
        promise = Promise.reject(normalizeError(error));
    }
    const entry: ManifestEntry = { controller, consumers: new Set(), promise };
    void promise.then(
        () => {
            if (state.manifestEntries.get(manifestUrl) === entry) {
                state.manifestEntries.delete(manifestUrl);
            }
            return undefined;
        },
        () => {
            if (state.manifestEntries.get(manifestUrl) === entry) {
                state.manifestEntries.delete(manifestUrl);
            }
            return undefined;
        }
    );
    return entry;
}

function consumeManifest(
    state: DecodedBankResourceState,
    entry: ManifestEntry,
    manifestUrl: string,
    consumerSignals: readonly AbortSignal[]
): Promise<SampleManifest> {
    const token = Symbol('Levain manifest consumer');
    entry.consumers.add(token);
    return new Promise((resolve, reject) => {
        let settled = false;

        function release(): void {
            for (const signal of consumerSignals) {
                signal.removeEventListener('abort', onAbort);
            }
            entry.controller.signal.removeEventListener('abort', onAbort);
            entry.consumers.delete(token);
            if (entry.consumers.size === 0 && state.manifestEntries.get(manifestUrl) === entry) {
                state.manifestEntries.delete(manifestUrl);
                entry.controller.abort();
            }
        }

        function onAbort(): void {
            if (settled) {
                return;
            }
            settled = true;
            release();
            reject(createAbortError());
        }

        for (const signal of consumerSignals) {
            signal.addEventListener('abort', onAbort, { once: true });
        }
        entry.controller.signal.addEventListener('abort', onAbort, { once: true });
        if (consumerSignals.some((signal) => signal.aborted) || entry.controller.signal.aborted) {
            onAbort();
        }
        void entry.promise.then(
            (manifest) => {
                if (!settled) {
                    settled = true;
                    release();
                    resolve(manifest);
                }
                return undefined;
            },
            (error: unknown) => {
                if (!settled) {
                    settled = true;
                    release();
                    reject(normalizeError(error));
                }
                return undefined;
            }
        );
    });
}

async function loadValidatedManifest(
    state: DecodedBankResourceState,
    input: LoadDecodedBankInput,
    resourceSignal: AbortSignal
): Promise<SampleManifest> {
    let entry = state.manifestEntries.get(input.manifestUrl);
    if (!entry) {
        entry = createManifestEntry(state, input.manifestUrl);
        state.manifestEntries.set(input.manifestUrl, entry);
    }
    const consumerSignals = input.signal ? [input.signal, resourceSignal] : [resourceSignal];
    const manifest = await consumeManifest(state, entry, input.manifestUrl, consumerSignals);
    if (manifest.instrumentId !== input.expectedInstrumentId) {
        throw new TypeError(
            `Levain manifest instrument ${manifest.instrumentId} does not match requested ${input.expectedInstrumentId}`
        );
    }
    return manifest;
}

function registerPendingManifestConsumer(state: DecodedBankResourceState, baseKey: string): AbortController {
    const controller = new AbortController();
    const consumers = state.pendingManifestConsumers.get(baseKey) ?? new Set<AbortController>();
    consumers.add(controller);
    state.pendingManifestConsumers.set(baseKey, consumers);
    return controller;
}

function releasePendingManifestConsumer(
    state: DecodedBankResourceState,
    baseKey: string,
    controller: AbortController
): void {
    const consumers = state.pendingManifestConsumers.get(baseKey);
    if (!consumers) {
        return;
    }
    consumers.delete(controller);
    if (consumers.size === 0) {
        state.pendingManifestConsumers.delete(baseKey);
    }
}

function abortPendingManifestConsumersForBase(state: DecodedBankResourceState, baseKey: string): void {
    for (const controller of state.pendingManifestConsumers.get(baseKey) ?? []) {
        controller.abort();
    }
    state.pendingManifestConsumers.delete(baseKey);
}

function abortAllPendingManifestConsumers(state: DecodedBankResourceState): void {
    for (const consumers of state.pendingManifestConsumers.values()) {
        for (const controller of consumers) {
            controller.abort();
        }
    }
}

function abortManifestEntries(state: DecodedBankResourceState): void {
    for (const entry of state.manifestEntries.values()) {
        entry.controller.abort();
    }
}

function clearManifestEntries(state: DecodedBankResourceState): void {
    state.manifestEntries.clear();
}

function clearPendingManifestConsumers(state: DecodedBankResourceState): void {
    state.pendingManifestConsumers.clear();
}

/**
 * Owns the manifest fetch/validation lifecycle: shared manifest entries,
 * consumer cancellation, and the pending consumers a clear or invalidate
 * aborts.
 */
export function createDecodedBankManifest(state: DecodedBankResourceState) {
    return {
        loadValidatedManifest: (input: LoadDecodedBankInput, resourceSignal: AbortSignal) =>
            loadValidatedManifest(state, input, resourceSignal),
        registerPendingManifestConsumer: (baseKey: string) => registerPendingManifestConsumer(state, baseKey),
        releasePendingManifestConsumer: (baseKey: string, controller: AbortController) =>
            releasePendingManifestConsumer(state, baseKey, controller),
        abortPendingManifestConsumersForBase: (baseKey: string) => abortPendingManifestConsumersForBase(state, baseKey),
        abortAllPendingManifestConsumers: () => abortAllPendingManifestConsumers(state),
        abortManifestEntries: () => abortManifestEntries(state),
        clearManifestEntries: () => clearManifestEntries(state),
        clearPendingManifestConsumers: () => clearPendingManifestConsumers(state),
    };
}
