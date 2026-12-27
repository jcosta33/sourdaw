/**
 * Use case: Download a model to OPFS.
 *
 * Orchestrates the download manager and updates the model registry store.
 * Forwards the caller's progress callback to the download manager.
 */

import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';

import { type ModelDownloadProgressPayload } from '../models/ModelDownloadProgress';
import { getStorageStatus } from '../repositories/getStorageStatus';
import { downloadModel as downloadModelRepo } from '../repositories/modelDownloadManager';
import { setStorageUsed } from '../stores/modelRegistryStore';

type DownloadModelInput = {
    modelId: string;
    family: string;
    url: string;
    sha256?: string;
    sizeBytes: number;
    onProgress?: (payload: ModelDownloadProgressPayload) => void;
};

export const downloadModel = inject({ logger, downloadModelRepo, getStorageStatus })(
    ({ logger, downloadModelRepo, getStorageStatus }) =>
        async function downloadModel({
            modelId,
            family,
            url,
            sha256,
            sizeBytes,
            onProgress,
        }: DownloadModelInput): Promise<void> {
            if (family === 'ddsp') {
                throw new Error('Use the dedicated DDSP instrument download boundary');
            }
            logger.info(`[BrowserAi] Starting download: ${modelId}`);

            await downloadModelRepo({
                spec: { modelId, family, url, sha256, sizeBytes },
                onProgress,
            });

            // Refresh storage usage in store
            const status = await getStorageStatus();
            setStorageUsed(status.usedBytes);

            logger.info(`[BrowserAi] Download complete: ${modelId}`);
        }
);
