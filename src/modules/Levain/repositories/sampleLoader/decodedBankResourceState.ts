import type { LevainBankSummary } from '../../models/LevainBankSummary';
import type { MicPositionType } from '../../models/LevainPatch';
import type { SampleLodConfig } from './helpers';
import type { ManifestLegatoTransition, ManifestZone, SampleManifest } from './sampleManifest';

export type DecodedSample = {
    data: Float32Array<SharedArrayBuffer>;
    frameCount: number;
    channels: number;
    sampleRate: number;
};

export type DecodedBankZone = {
    zone: ManifestZone;
    articulationId: number;
};

export type DecodedBank = {
    bankKey: string;
    version: number;
    instrumentId: string;
    files: readonly string[];
    samples: ReadonlyMap<string, DecodedSample>;
    zones: readonly DecodedBankZone[];
    /**
     * Recorded interval samples, if the bank authors any. Their files are
     * decoded alongside the zone files so the engine can be told about them
     * before it needs them. Only recordings for loaded positions (or shared
     * ones with no position) survive; an excluded position's recording is
     * neither decoded nor shipped.
     */
    legatoTransitions: readonly ManifestLegatoTransition[];
    numArticulations: number;
    numMics: number;
    /** Engine-indexed playable note-on positions; null marks a declared mic with no retained note-on zone. */
    micPositions: readonly (MicPositionType | null)[];
    decodedByteLength: number;
};

export type DecodedBankProgress = number | { type: 'activity' };

export type DecodedBankLease = {
    /** The bank remains physically accounted and non-evictable until `release` is called. */
    bank: DecodedBank;
    /** Idempotently ends this consumer's ownership of the decoded PCM. */
    release: () => void;
    /** Report a successful shipment acknowledgement before releasing admission. */
    reportActivity: () => void;
    /** Opt into one exact, ephemeral PCM shipment after this consumer's own work is acknowledged. */
    setSharedShipmentGroup: (group: symbol | undefined) => void;
    /** Report an accepted PCM acknowledgement from this shipment's owner. */
    reportSharedShipmentActivity: () => void;
};

export type LoadDecodedBankInput = {
    manifestUrl: string;
    basePath: string;
    expectedInstrumentId: string;
    lod: SampleLodConfig;
    onProgress?: (progress: DecodedBankProgress) => void;
    /** Told which recordings this load keeps as soon as the manifest is read, before any sample is decoded. */
    onBankSummary?: (summary: LevainBankSummary) => void;
    signal?: AbortSignal;
};

export type DecodedBankResourceDiagnostics = {
    cacheHits: number;
    cacheMisses: number;
    manifestLoads: number;
    sampleLoads: number;
    sampleLoadFailures: number;
    failedBanks: number;
    evictions: number;
    resolvedBanks: number;
    inFlightBanks: number;
    decodedBytes: number;
    activeLeases: number;
    activeSampleLoads: number;
    queuedSampleLoads: number;
};

export type DecodedBankResource = {
    acquire: (input: LoadDecodedBankInput) => Promise<DecodedBankLease>;
    invalidate: (
        input: Pick<LoadDecodedBankInput, 'basePath' | 'expectedInstrumentId' | 'lod' | 'manifestUrl'>
    ) => void;
    clear: () => void;
    getDiagnostics: () => DecodedBankResourceDiagnostics;
};

export type BankEntry = {
    key: string;
    publicationKey: string;
    baseKey: string;
    consumerController: AbortController;
    controller: AbortController;
    consumers: Set<symbol>;
    activeLeases: number;
    decodedBytes: number;
    lastAccess: number;
    listeners: Map<symbol, (progress: DecodedBankProgress) => void>;
    progress: number;
    promise: Promise<DecodedBank> | null;
    samples: Map<string, DecodedSample>;
    retired: boolean;
    state: 'loading' | 'resolved';
};

export type BankAdmission = {
    key: string;
    baseKey: string;
    controller: AbortController;
    granted: PromiseWithResolvers<void>;
    consumers: Map<symbol, LoadDecodedBankInput['onProgress']>;
    shipmentGroups: Map<symbol, { group: symbol; signal: AbortSignal | undefined }>;
};

export type ManifestEntry = {
    controller: AbortController;
    consumers: Set<symbol>;
    promise: Promise<SampleManifest>;
};

export type SampleTask = {
    run: () => Promise<DecodedSample>;
    resolve: (sample: DecodedSample) => void;
    reject: (error: unknown) => void;
    signal: AbortSignal;
};

export const DEFAULT_MAX_DECODED_BYTES = 384 * 1024 * 1024;
export const DEFAULT_MAX_CONCURRENT_SAMPLE_LOADS = 4;

export type DecodedBankResourceState = {
    maxDecodedBytes: number;
    maxConcurrentSampleLoads: number;
    loadManifest: (url: string, signal: AbortSignal) => Promise<SampleManifest>;
    loadSample: (url: string, signal: AbortSignal) => Promise<DecodedSample>;
    entries: Map<string, BankEntry>;
    currentBankKeys: Map<string, string>;
    manifestEntries: Map<string, ManifestEntry>;
    baseEpochs: Map<string, number>;
    pendingManifestConsumers: Map<string, Set<AbortController>>;
    sampleQueue: SampleTask[];
    bankQueue: BankAdmission[];
    admittedBank: BankAdmission | null;
    clearing: boolean;
    sampleQueueHead: number;
    clearEpoch: number;
    activeSampleLoads: number;
    activeLeases: number;
    decodedBytes: number;
    cacheHits: number;
    cacheMisses: number;
    manifestLoads: number;
    sampleLoads: number;
    sampleLoadFailures: number;
    failedBanks: number;
    evictions: number;
    accessSequence: number;
};

type DecodedBankResourceStateOptions = {
    maxDecodedBytes: number;
    maxConcurrentSampleLoads: number;
    loadManifest: (url: string, signal: AbortSignal) => Promise<SampleManifest>;
    loadSample: (url: string, signal: AbortSignal) => Promise<DecodedSample>;
};

export function createDecodedBankResourceState(options: DecodedBankResourceStateOptions): DecodedBankResourceState {
    return {
        ...options,
        entries: new Map(),
        currentBankKeys: new Map(),
        manifestEntries: new Map(),
        baseEpochs: new Map(),
        pendingManifestConsumers: new Map(),
        sampleQueue: [],
        bankQueue: [],
        admittedBank: null,
        clearing: false,
        sampleQueueHead: 0,
        clearEpoch: 0,
        activeSampleLoads: 0,
        activeLeases: 0,
        decodedBytes: 0,
        cacheHits: 0,
        cacheMisses: 0,
        manifestLoads: 0,
        sampleLoads: 0,
        sampleLoadFailures: 0,
        failedBanks: 0,
        evictions: 0,
        accessSequence: 0,
    };
}

let bankPublicationSequence = 0;

function allocateBankPublicationKey(cacheKey: string): string {
    if (bankPublicationSequence >= Number.MAX_SAFE_INTEGER) {
        throw new Error('Levain decoded-bank publication key capacity exhausted');
    }
    bankPublicationSequence += 1;
    return `${cacheKey}\u0000${bankPublicationSequence}`;
}

function createAbortError(): DOMException {
    return new DOMException('Levain bank load aborted', 'AbortError');
}

function throwIfAborted(signal: AbortSignal): void {
    if (signal.aborted) {
        throw createAbortError();
    }
}

function normalizeError(error: unknown): Error {
    if (error instanceof Error) {
        return error;
    }
    return new Error(String(error));
}

function createCacheBaseKey(
    input: Pick<LoadDecodedBankInput, 'basePath' | 'expectedInstrumentId' | 'lod' | 'manifestUrl'>
): string {
    return [
        input.manifestUrl,
        input.basePath,
        input.expectedInstrumentId,
        input.lod.maxMics.toString(),
        input.lod.maxRoundRobins.toString(),
    ].join('\u0000');
}

function createCacheKey(baseKey: string, manifest: SampleManifest): string {
    return [baseKey, manifest.instrumentId, manifest.version.toString()].join('\u0000');
}

function encodePath(path: string): string {
    return path.split('/').map(encodeURIComponent).join('/');
}

export const decodedBankResourceSupport = {
    allocateBankPublicationKey,
    createAbortError,
    throwIfAborted,
    normalizeError,
    createCacheBaseKey,
    createCacheKey,
    encodePath,
};
