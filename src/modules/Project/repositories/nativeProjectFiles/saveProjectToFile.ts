import { logger } from '#/infra/logger/appLogger';
import {
    abortExportFiles,
    appendExportFile,
    beginExportFile,
    commitExportFiles,
    sealExportFile,
} from '#/utils/desktopBridge';

import { type PortableBundleByteSink } from '../../models/PortableProjectBundle';

import { isNativeAvailable } from './helpers';

const MAX_EXPORT_CHUNK_BYTES = 512 * 1024;

class ExportWriteStaleError extends Error {
    override readonly name = 'ExportWriteStaleError';
}

/**
 * Stream a portable `.sourdaw` project bundle to the native filesystem using
 * the desktop export transaction (`begin -> append <= 512 KiB -> seal -> commit`).
 */
export async function saveProjectToFile(
    path: string,
    writeBundle: (sink: PortableBundleByteSink, checkContinue: () => void) => Promise<void>,
    shouldWrite: () => boolean
): Promise<'written' | 'rejected-stale'> {
    if (!isNativeAvailable()) {
        throw new Error('Sourdaw desktop bridge is not available');
    }
    if (!shouldWrite()) {
        return 'rejected-stale';
    }
    const token = await beginExportFile(path);
    function checkContinue(): void {
        if (!shouldWrite()) {
            throw new ExportWriteStaleError('Project export became stale during native write');
        }
    }
    let committed = false;
    try {
        checkContinue();
        await writeBundle(async (chunk) => {
            checkContinue();
            for (let start = 0; start < chunk.byteLength; start += MAX_EXPORT_CHUNK_BYTES) {
                checkContinue();
                const end = Math.min(start + MAX_EXPORT_CHUNK_BYTES, chunk.byteLength);
                const slice = start === 0 && end === chunk.byteLength ? chunk : chunk.subarray(start, end);
                await appendExportFile(token, slice);
                checkContinue();
            }
        }, checkContinue);
        checkContinue();
        await sealExportFile(token);
        checkContinue();
        await commitExportFiles([token]);
        committed = true;
        return 'written';
    } catch (error) {
        if (!committed) {
            try {
                await abortExportFiles([token]);
            } catch (abortError) {
                logger.warn('[saveProjectToFile] Failed to abort native export transaction', { path, abortError });
            }
        }
        if (error instanceof ExportWriteStaleError) {
            return 'rejected-stale';
        }
        throw error;
    }
}
