import type { LicenceInputProjection } from '../dependencyLicenseInputProjection.ts';
import type { WholeEngineCapability } from '../wholeEngineQuantumCapability.ts';
import type { BigIntStats } from 'node:fs';

export const RETENTION_CLASSES = [
    'keep',
    'keep-with-obligations',
    'defer-behind-admission',
    'remove-proven-incompatible',
] as const;

export const REQUIRED_SNAPSHOT_PATHS = [
    'package.json',
    'pnpm-lock.yaml',
    'Cargo.toml',
    'Cargo.lock',
    'src/modules/AiRuntime/repositories/webLlm/webLlmArtifactManifest.generated.json',
    'public/wasm/manifest.json',
] as const;

export const RELEASE_INVENTORY_READ_LIMITS = {
    inventoryBytes: 8 * 1024 * 1024,
    repositoryFileBytes: 64 * 1024 * 1024,
    repositoryAggregateBytes: 512 * 1024 * 1024,
    chunkBytes: 64 * 1024,
} as const;

export const REQUIRED_MARKS = [
    '1176',
    'AC30',
    'Clavinet',
    'CS-80',
    'DX7',
    'Fender',
    'Hammond',
    'JCM',
    'Juno',
    'LA-2A',
    'Leslie',
    'Marshall',
    'Mellotron',
    'Minimoog',
    'Moog',
    'MPC-60',
    'MS-20',
    'Oberheim',
    'OB-X',
    'Prophet',
    'Rhodes',
    'Roland',
    'SEM',
    'SH-101',
    'SSL',
    'Steinway',
    'TB-303',
    'TR-808',
    'TR-909',
    'Vox',
    'Wurlitzer',
    'Yamaha',
] as const;

export const TRADEMARK_NOTICE_PATH = 'public/legal/TRADEMARKS.md';
export const ADAPTED_MIT_SOURCE_PATH = 'crates/daw-dsp/src/toaster/engines/kick_808.rs';
export const ADAPTED_MIT_LICENSE_PATH = 'public/legal/MI-PLAITS-DSP-RS-MIT.txt';
export const ADAPTED_ORIGINAL_MIT_LICENSE_PATH = 'public/legal/MUTABLE-INSTRUMENTS-PLAITS-MIT.txt';
export const ADAPTED_MIT_NOTICE_PATH = 'public/legal/THIRD-PARTY-NOTICES.md';
export const ADAPTED_MIT_COMMIT = '6d3f7a5b84b25ec45d66c9f6be7109474690d795';
export const ADAPTED_ORIGINAL_COMMIT = '99432f2bf443219b3eb77e65e1a18583faad422e';
export const ADAPTED_ORIGINAL_SOURCE_PATH = 'plaits/dsp/drums/analog_bass_drum.h';
export const ADAPTED_ORIGINAL_SOURCE_SHA256 = '46e03e356685b20e7444b6979ad61579d962f4a4a08a748142fdc497ecaa23ea';
export const ADAPTED_MIT_UPSTREAM_PROOF_PATH = 'release/upstream-proofs/mi-plaits-dsp-rs-kick_808.rs';
export const ADAPTED_MIT_LICENSE_PROOF_PATH = 'release/upstream-proofs/mi-plaits-dsp-rs-LICENSE.txt';
export const ADAPTED_ORIGINAL_UPSTREAM_PROOF_PATH = 'release/upstream-proofs/mutable-instruments-analog_bass_drum.h';
export const ADAPTED_MIT_UPSTREAM_SOURCE_SHA256 = 'f70f0fbaf3cfd3bd1a9f8a8577f96159fee3da00358a9572ee355186858be949';
export const ADAPTED_MIT_LICENSE_SHA256 = 'b2ec3cd241dd660bd4de9f07dd94ecce3ee9c696eaf15af7af68eae6ed4af04c';

export const SNAPSHOT_DIGEST_SURFACES: Readonly<Record<string, readonly string[]>> = {
    'pnpm-lock.yaml': ['javascript-dependencies'],
    'Cargo.lock': ['rust-dependencies'],
};

export const OWNER_VISUAL_ASSET_PATHS = [
    'public/favicon.ico',
    'public/icon-192.png',
    'public/icon-transparent.png',
    'public/icon.png',
    'public/logo-parts/**',
    'sourdaw.png',
    'build/icons/**',
] as const;

export const DDSP_TFJS_LEGAL_PATHS = [
    'public/legal/Apache-2.0.txt',
    'public/legal/Magenta.js-NOTICE.txt',
    'public/legal/TensorFlow.js-NOTICE.txt',
    'public/legal/seedrandom-MIT.txt',
    'public/legal/THIRD-PARTY-NOTICES.md',
] as const;

export const DDSP_TFJS_APPLICATION_RUNTIME_PATHS = [
    'src/modules/BrowserAi/models/InferenceRequest.ts',
    'src/modules/BrowserAi/repositories/inferenceWorkerBridge.ts',
    'src/modules/BrowserAi/repositories/inferenceWorkerBridge/readDdspArtifacts.ts',
    'src/modules/BrowserAi/repositories/inferenceWorkerBridge/types.ts',
    'src/modules/BrowserAi/repositories/inferenceWorkerBridge/workerTransport.ts',
    'src/modules/BrowserAi/services/computeDdspSessionKey.ts',
    'src/modules/BrowserAi/workers/tfjsInferenceWorker.ts',
    'src/modules/BrowserAi/workers/tfjsInferenceWorkerRuntime.ts',
    'src/modules/BrowserAi/workers/tfjs/artifactSchema.ts',
    'src/modules/BrowserAi/workers/tfjs/sessions.ts',
    'src/modules/BrowserAi/workers/tfjs/webGpuAdmission.ts',
] as const;

export const DDSP_TFJS_RUNTIME_PATHS = [
    'package.json',
    'pnpm-lock.yaml',
    ...DDSP_TFJS_LEGAL_PATHS,
    ...DDSP_TFJS_APPLICATION_RUNTIME_PATHS,
] as const;

export const DDSP_ADMISSION_DECISION_PATH = '.agents/decisions/0035-admit-direct-magenta-ddsp-checkpoint-downloads.md';
export const DDSP_WITHHOLD_DECISION_PATH =
    '.agents/decisions/0077-withhold-ddsp-checkpoints-unverified-weight-license.md';
export const DDSP_ARTIFACT_MANIFEST_PATH = 'src/modules/BrowserAi/models/DdspArtifactManifest.ts';
export const DDSP_ADMISSION_SOURCE_PATH = 'src/infra/release/modelReleaseAdmission.ts';
export const DDSP_MODEL_ENFORCEMENT_PATHS = [
    'src/modules/BrowserAi/repositories/modelDownloadManager.ts',
    'src/modules/BrowserAi/useCases/downloadDdspInstrument.ts',
    'src/modules/BrowserAi/repositories/stageDdspInstrumentGeneration.ts',
    'src/modules/BrowserAi/repositories/publishDdspInstrumentGeneration.ts',
    'src/modules/BrowserAi/repositories/checkDdspInstrumentReady.ts',
    'src/modules/BrowserAi/repositories/cleanupUnpublishedDdspGeneration.ts',
    'src/modules/BrowserAi/repositories/ddspGenerationStorageSupport.ts',
    'src/modules/BrowserAi/repositories/modelStorageWorkerBridge.ts',
    'src/modules/BrowserAi/repositories/withDdspInstrumentLock.ts',
    'src/modules/BrowserAi/workers/modelStorageWorker.ts',
    'src/modules/BrowserAi/workers/modelStorageWorkerRuntime.ts',
    'src/modules/BrowserAi/workers/modelStorage/locks.ts',
    'src/modules/BrowserAi/workers/modelStorage/reads.ts',
    'src/modules/BrowserAi/workers/modelStorage/writes.ts',
    DDSP_ADMISSION_SOURCE_PATH,
    'src/modules/BrowserAi/models/DdspInstrumentCatalog.ts',
    'src/modules/BrowserAi/presentations/views/ModelManagerPanel.tsx',
    'src/modules/BrowserAi/repositories/removeDdspInstrumentGenerations.ts',
    'src/modules/BrowserAi/useCases/downloadModel.ts',
    'src/modules/BrowserAi/useCases/initBrowserAi.ts',
    'src/modules/BrowserAi/useCases/removeDdspInstrument.ts',
    'src/modules/BrowserAi/useCases/removeModel.ts',
    'src/modules/BrowserAi/useCases/renderDdspInstrument.ts',
] as const;

export const DDSP_MODEL_PATHS = [
    DDSP_ADMISSION_DECISION_PATH,
    DDSP_WITHHOLD_DECISION_PATH,
    'electron/protocol.ts',
    'vercel.json',
    'public/legal/THIRD-PARTY-NOTICES.md',
    'src/modules/BrowserAi/models/DdspArtifactManifest.ts',
    ...DDSP_MODEL_ENFORCEMENT_PATHS,
] as const;

export const REQUIRED_COMPONENT_PATHS: Readonly<Record<string, readonly string[]>> = {
    'rave-models': [
        'src/modules/BrowserAi/handlers/rave/**',
        'src/modules/BrowserAi/stores/rave.ts',
        'src/modules/BrowserAi/useCases/getRaveHandlers.ts',
        'src/modules/BrowserAi/useCases/initRaveModels.ts',
        'src/modules/BrowserAi/useCases/rave/**',
    ],
};

export type RetentionClass = (typeof RETENTION_CLASSES)[number];

export type ReleaseSurface = {
    id: string;
    kind: string;
    retention: RetentionClass;
    owner: string;
    releaseModes: string[];
    paths: string[];
    sources: string[];
    revisions: string[];
    digests: string[];
    licenses: string[];
    productSurfaces: string[];
    evidence: string[];
    obligations: string[];
};

export type SurfaceContract = Pick<ReleaseSurface, 'kind' | 'paths' | 'sources' | 'revisions' | 'digests' | 'licenses'>;
export type TrademarkSurfaceContract = Omit<SurfaceContract, 'paths'>;

export type ExternalReference = {
    file: string;
    value: string;
    templateSha256?: string;
};

export type ReleaseInventory = {
    schemaVersion: number;
    surfaces: ReleaseSurface[];
    snapshots: Array<{ path: string; projection?: LicenceInputProjection; sha256: string }>;
    externalReferences: Array<ExternalReference & { surface: string }>;
    marks: Array<{ value: string; paths: string[] }>;
};

export type RepositorySnapshot = {
    releaseFiles: string[];
    externalReferences: ExternalReference[];
    fileDigests: Record<string, string>;
    /** The digest of each `LICENCE_PROJECTED_SNAPSHOT_PATHS` file's licence-input projection. */
    snapshotProjectionDigests: Record<string, string>;
    markPaths: Record<string, string[]>;
};

export type RepositorySnapshotFileReader = {
    open?: (path: string, flags: number) => number;
    noFollowFlag?: () => unknown;
    read?: (descriptor: number, buffer: Buffer, offset: number, length: number, position: number) => number;
    fileByteLimit?: number;
    aggregateByteLimit?: number;
};

export type DistributedWasmArtifactCensus = {
    textArtifacts: string[];
    wasmArtifacts: string[];
};

export type ReleaseInventoryCheckReceipt = {
    validatedSurfaceIds: string[];
    wholeEngineCapability: WholeEngineCapability;
};

export type ProjectLicensePreflight = (root: string, inventoryContents?: string) => void;
export type OpenRepositoryRegularFile = {
    descriptor: number;
    opened: BigIntStats;
};

export type RepositoryReadBudget = {
    remaining: number;
};

export class RepositoryFileReadLimitError extends Error {
    readonly kind: 'file' | 'aggregate';

    constructor(kind: 'file' | 'aggregate') {
        super(`repository ${kind} byte limit exceeded`);
        this.kind = kind;
    }
}
