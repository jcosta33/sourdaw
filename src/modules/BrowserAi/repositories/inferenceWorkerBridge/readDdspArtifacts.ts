import { type DdspStoredArtifact } from '../../models/InferenceRequest';
import { modelStorageWorkerBridge } from '../modelStorageWorkerBridge';

import { type LoadDdspSessionInput } from './types';

const DDSP_ARTIFACT_PATHS = ['model.json', 'group1-shard1of1.bin', 'settings.json'] as const;

function validateDdspArtifacts(artifacts: LoadDdspSessionInput['artifacts']): void {
    const paths = artifacts.map(({ path }) => path);
    if (
        paths.length !== DDSP_ARTIFACT_PATHS.length ||
        new Set(paths).size !== paths.length ||
        !DDSP_ARTIFACT_PATHS.every((path) => paths.includes(path))
    ) {
        throw new Error('DDSP artifact manifest is incomplete');
    }
}

async function waitForAbortableModelRead(
    read: Promise<MessagePort | null>,
    signal: AbortSignal | undefined,
    errors: { createAbortError: () => DOMException; toError: (reason: unknown, fallback: string) => Error }
): Promise<MessagePort | null> {
    if (signal === undefined) {
        return read;
    }
    if (signal.aborted) {
        void read.then(
            (port) => {
                port?.close();
                return undefined;
            },
            () => undefined
        );
        throw errors.createAbortError();
    }
    return new Promise((resolve, reject) => {
        let aborted = false;

        function cancel(): void {
            aborted = true;
            reject(errors.createAbortError());
        }

        signal.addEventListener('abort', cancel, { once: true });
        void read.then(
            (port) => {
                signal.removeEventListener('abort', cancel);
                if (aborted) {
                    port?.close();
                    return undefined;
                }
                resolve(port);
                return undefined;
            },
            (error: unknown) => {
                signal.removeEventListener('abort', cancel);
                if (!aborted) {
                    reject(errors.toError(error, 'Model read failed'));
                }
                return undefined;
            }
        );
    });
}

/** Validate and stream verified DDSP checkpoint artifacts from model storage. */
export async function readDdspArtifacts(
    input: LoadDdspSessionInput,
    signal: AbortSignal | undefined,
    errors: { createAbortError: () => DOMException; toError: (reason: unknown, fallback: string) => Error }
): Promise<DdspStoredArtifact[]> {
    const { artifactVersion, artifacts, instrumentId } = input;
    validateDdspArtifacts(artifacts);
    const storedArtifacts: DdspStoredArtifact[] = [];
    try {
        for (const artifact of artifacts) {
            if (signal?.aborted) {
                throw errors.createAbortError();
            }
            const modelDataPort = await waitForAbortableModelRead(
                modelStorageWorkerBridge.readModel({
                    family: 'ddsp',
                    modelId: `${instrumentId}/${artifactVersion}/${artifact.path}`,
                    expectedSizeBytes: artifact.sizeBytes,
                    expectedSha256: artifact.sha256,
                }),
                signal,
                errors
            );
            if (modelDataPort === null) {
                throw new Error(`Verified DDSP artifact is missing: ${artifact.path}`);
            }
            storedArtifacts.push({
                path: artifact.path,
                sizeBytes: artifact.sizeBytes,
                sha256: artifact.sha256,
                modelDataPort,
            });
        }
        if (signal?.aborted) {
            throw errors.createAbortError();
        }
        return storedArtifacts;
    } catch (error) {
        for (const artifact of storedArtifacts) {
            artifact.modelDataPort.close();
        }
        throw error;
    }
}
