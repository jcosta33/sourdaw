import { type DdspArtifact } from '../../models/DdspArtifactManifest';
import { type WorkerRequest, type WorkerResponse } from '../../models/InferenceRequest';

export type PendingRequest = {
    resolve: (value: WorkerResponse) => void;
    reject: (reason: unknown) => void;
};

export type WorkerState = {
    worker: Worker | null;
    pendingRequests: Map<string, PendingRequest>;
    initialized: boolean;
};

export type LoadSessionInput =
    | { modelId: string; modelData: ArrayBuffer }
    | { modelId: string; modelDataPort: MessagePort };

export type RunKokoroInput = {
    requestId: string;
    inputIds: BigInt64Array;
    style: Float32Array;
    speed: number;
};

export type RunDiffSingerInput = Extract<WorkerRequest, { type: 'run-diffsinger-phrase' }>;

export type RunDdspInput = Extract<WorkerRequest, { type: 'run-ddsp-inference' }>;

export type LoadDdspSessionInput = {
    artifactVersion: string;
    artifacts: readonly DdspArtifact[];
    instrumentId: string;
    requestId?: string;
};
