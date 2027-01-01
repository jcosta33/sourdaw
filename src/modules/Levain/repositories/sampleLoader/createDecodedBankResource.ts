import { createDecodedBankAdmission } from './decodedBankAdmission';
import { createDecodedBankLease } from './decodedBankLease';
import { createDecodedBankManifest } from './decodedBankManifest';
import {
    DEFAULT_MAX_CONCURRENT_SAMPLE_LOADS,
    DEFAULT_MAX_DECODED_BYTES,
    createDecodedBankResourceState,
    decodedBankResourceSupport,
    type DecodedBankLease,
    type DecodedBankResource,
    type DecodedSample,
} from './decodedBankResourceState';
import { fetchAndDecode } from './fetchAndDecode';
import { parseSampleManifest } from './sampleManifest';
import { summarizeManifestBank } from './summarizeManifestBank';

import type { SampleManifest } from './sampleManifest';

export type {
    DecodedBank,
    DecodedBankLease,
    DecodedBankProgress,
    DecodedBankResource,
    DecodedBankResourceDiagnostics,
    DecodedBankZone,
    DecodedSample,
    LoadDecodedBankInput,
} from './decodedBankResourceState';

const { createAbortError, createCacheBaseKey, createCacheKey } = decodedBankResourceSupport;

type CreateDecodedBankResourceInput = {
    maxDecodedBytes?: number;
    maxConcurrentSampleLoads?: number;
    loadManifest?: (url: string, signal: AbortSignal) => Promise<SampleManifest>;
    loadSample?: (url: string, signal: AbortSignal) => Promise<DecodedSample>;
};

async function loadManifestFromNetwork(url: string, signal: AbortSignal): Promise<SampleManifest> {
    const response = await fetch(url, { signal });
    if (!response.ok) {
        throw new Error(`Failed to fetch manifest: ${url} (${response.status})`);
    }
    return parseSampleManifest(await response.json());
}

export function createDecodedBankResource({
    maxDecodedBytes = DEFAULT_MAX_DECODED_BYTES,
    maxConcurrentSampleLoads = DEFAULT_MAX_CONCURRENT_SAMPLE_LOADS,
    loadManifest = loadManifestFromNetwork,
    loadSample = fetchAndDecode,
}: CreateDecodedBankResourceInput = {}): DecodedBankResource {
    if (!Number.isFinite(maxDecodedBytes) || maxDecodedBytes <= 0) {
        throw new RangeError('maxDecodedBytes must be greater than zero');
    }
    if (!Number.isInteger(maxConcurrentSampleLoads) || maxConcurrentSampleLoads <= 0) {
        throw new RangeError('maxConcurrentSampleLoads must be a positive integer');
    }

    const state = createDecodedBankResourceState({
        maxDecodedBytes,
        maxConcurrentSampleLoads,
        loadManifest,
        loadSample,
    });
    const manifest = createDecodedBankManifest(state);
    const admission = createDecodedBankAdmission(state);
    const leaseOperations = createDecodedBankLease(state, admission);

    return {
        async acquire(input): Promise<DecodedBankLease> {
            if (input.signal?.aborted) {
                throw createAbortError();
            }

            const baseKey = createCacheBaseKey(input);
            const expectedBaseEpoch = state.baseEpochs.get(baseKey) ?? 0;
            const expectedClearEpoch = state.clearEpoch;
            const manifestConsumer = manifest.registerPendingManifestConsumer(baseKey);
            let loadedManifest: SampleManifest;
            try {
                loadedManifest = await manifest.loadValidatedManifest(input, manifestConsumer.signal);
            } finally {
                manifest.releasePendingManifestConsumer(baseKey, manifestConsumer);
            }
            if (
                input.signal?.aborted ||
                state.clearEpoch !== expectedClearEpoch ||
                (state.baseEpochs.get(baseKey) ?? 0) !== expectedBaseEpoch
            ) {
                throw createAbortError();
            }
            input.onBankSummary?.(summarizeManifestBank(loadedManifest, input.lod));

            const key = createCacheKey(baseKey, loadedManifest);
            // Waiting cohorts own admission requests, never cached PCM that a predecessor must evict.
            const admissionRequest = await admission.acquireAdmission(key, baseKey, input);
            try {
                if (
                    input.signal?.aborted ||
                    state.clearEpoch !== expectedClearEpoch ||
                    (state.baseEpochs.get(baseKey) ?? 0) !== expectedBaseEpoch
                ) {
                    throw createAbortError();
                }
                const entry = leaseOperations.selectCacheEntry(baseKey, key, input, loadedManifest);
                const lease = await leaseOperations.consumeEntry(key, entry, input);
                return Object.freeze({
                    bank: lease.bank,
                    reportActivity: admissionRequest.reportActivity,
                    setSharedShipmentGroup: admissionRequest.setSharedShipmentGroup,
                    reportSharedShipmentActivity: admissionRequest.reportSharedShipmentActivity,
                    release(): void {
                        admissionRequest.release();
                        lease.release();
                    },
                });
            } catch (error) {
                admissionRequest.release();
                throw error;
            }
        },
        invalidate(input): void {
            const baseKey = createCacheBaseKey(input);
            state.baseEpochs.set(baseKey, (state.baseEpochs.get(baseKey) ?? 0) + 1);
            admission.invalidateAdmissionsForBase(baseKey);
            manifest.abortPendingManifestConsumersForBase(baseKey);
            admission.removeCurrentBankForBase(baseKey);
        },
        clear(): void {
            admission.beginClear();
            manifest.abortAllPendingManifestConsumers();
            admission.removeAllEntries();
            manifest.abortManifestEntries();
            admission.clearAdmissionLookups();
            manifest.clearManifestEntries();
            state.baseEpochs.clear();
            manifest.clearPendingManifestConsumers();
            admission.finishClear();
        },
        getDiagnostics() {
            return leaseOperations.getDiagnostics();
        },
    };
}
