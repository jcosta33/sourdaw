import { logger } from '#/infra/logger/appLogger';
import { releasePreviewAudioBuffer } from '#/modules/AudioEngine/useCases';
import { getAssetTransfer } from '#/modules/Collaboration/useCases';

type PreparedStemResource = {
    audioBufferId: string;
    assetHash?: string;
    assetLeaseId?: string;
};

function getCleanupRecoveryId(bindings: readonly { leaseId: string }[]): string {
    return `stem-cleanup:${JSON.stringify(bindings.map((binding) => binding.leaseId).toSorted())}`;
}

function getPrimaryFailureMessage(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }
    if (typeof error === 'string') {
        return error;
    }
    return 'Prepared stem import failed';
}

async function discardPreparedStemImportResources(
    stems: readonly PreparedStemResource[],
    promotionRecoveryId?: string,
    releasedBuffers?: Set<string>
): Promise<void> {
    const cleanup = await prepareDiscardPreparedStemImportResources(stems, promotionRecoveryId, releasedBuffers);
    if (!cleanup) {
        return;
    }
    const completed = await cleanup.assetTransfer.completeDurableCleanupRecovery(cleanup.recoveryId);
    if (completed.status === 'failed') {
        throw new Error(`Prepared stem resource cleanup remains pending: ${completed.reason}`);
    }
}

function partitionPreparedStemLeases(stems: readonly PreparedStemResource[]) {
    const bindings: Array<{ leaseId: string; expectedHash: string }> = [];
    const legacyLeaseIds: string[] = [];
    for (const stem of stems) {
        if (!stem.assetLeaseId) {
            continue;
        }
        if (!stem.assetHash) {
            legacyLeaseIds.push(stem.assetLeaseId);
            continue;
        }
        bindings.push({ leaseId: stem.assetLeaseId, expectedHash: stem.assetHash });
    }
    return { bindings, legacyLeaseIds };
}

function getRequiredAssetTransfer(bindings: readonly { leaseId: string }[], legacyLeaseIds: readonly string[]) {
    const assetTransfer = getAssetTransfer();
    if (!assetTransfer) {
        const missingLeaseId = bindings[0]?.leaseId ?? legacyLeaseIds[0] ?? 'unknown';
        throw new Error(`Asset transfer is unavailable for staged lease cleanup: ${missingLeaseId}`);
    }
    return assetTransfer;
}

async function prepareDiscardPreparedStemImportResources(
    stems: readonly PreparedStemResource[],
    promotionRecoveryId?: string,
    releasedBuffers?: Set<string>
) {
    for (const stem of stems) {
        if (releasedBuffers?.has(stem.audioBufferId)) {
            continue;
        }
        releasePreviewAudioBuffer(stem.audioBufferId);
        releasedBuffers?.add(stem.audioBufferId);
    }
    const { bindings, legacyLeaseIds } = partitionPreparedStemLeases(stems);
    if (bindings.length === 0 && legacyLeaseIds.length === 0) {
        return null;
    }
    const assetTransfer = getRequiredAssetTransfer(bindings, legacyLeaseIds);
    for (const leaseId of legacyLeaseIds) {
        assetTransfer.releaseStagedAsset(leaseId);
    }
    if (bindings.length === 0) {
        return null;
    }
    const recoveryId = promotionRecoveryId ?? getCleanupRecoveryId(bindings);
    let prepared;
    if (promotionRecoveryId) {
        prepared = await assetTransfer.transitionDurablePromotionRecoveryToCleanup(recoveryId, bindings);
    } else {
        prepared = await assetTransfer.prepareDurableCleanupRecovery(recoveryId, bindings);
    }
    if (prepared.status === 'failed') {
        throw new Error(`Could not preserve prepared stem cleanup: ${prepared.reason}`);
    }
    return { assetTransfer, recoveryId };
}

/** Preserve the primary operation outcome after durable cleanup ownership is recorded. */
async function discardPreparedStemImportResourcesBestEffort(
    stems: readonly PreparedStemResource[],
    promotionRecoveryId?: string,
    primaryError?: unknown,
    releasedBuffers?: Set<string>
): Promise<void> {
    let cleanup: Awaited<ReturnType<typeof prepareDiscardPreparedStemImportResources>>;
    try {
        cleanup = await prepareDiscardPreparedStemImportResources(stems, promotionRecoveryId, releasedBuffers);
    } catch (cleanupError) {
        if (primaryError !== undefined) {
            throw new AggregateError([primaryError, cleanupError], getPrimaryFailureMessage(primaryError), {
                cause: cleanupError,
            });
        }
        throw cleanupError;
    }
    if (!cleanup) {
        return;
    }
    try {
        const completed = await cleanup.assetTransfer.completeDurableCleanupRecovery(cleanup.recoveryId);
        if (completed.status === 'failed') {
            throw new Error(`Prepared stem resource cleanup remains pending: ${completed.reason}`);
        }
    } catch (error) {
        logger.error(new Error('Prepared stem resource cleanup remains retryable', { cause: error }));
    }
}

function createRetryableCleanup(stems: readonly PreparedStemResource[], promotionRecoveryId?: string) {
    const releasedBuffers = new Set<string>();
    return {
        discard: () => discardPreparedStemImportResources(stems, promotionRecoveryId, releasedBuffers),
        discardBestEffort: () =>
            discardPreparedStemImportResourcesBestEffort(stems, promotionRecoveryId, undefined, releasedBuffers),
    };
}

export const preparedStemImportCleanup = {
    createRetryableCleanup,
    discard: discardPreparedStemImportResources,
    discardBestEffort: discardPreparedStemImportResourcesBestEffort,
} as const;
