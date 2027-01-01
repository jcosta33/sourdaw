import { logger } from '#/infra/logger/appLogger';
import { getAssetTransfer } from '#/modules/Collaboration/useCases';
import { getVersionedCommandBatchCommitProof } from '#/modules/Command/useCases';

import { type ExecutableRuntimeAction } from '../../models/ExecutableRuntimeAction';

import { preparedStemImportCleanup } from './discardPreparedStemImportResources';
import { preparedStemImportResources } from './registerPreparedStemImportResources';

import type { PendingActionResourceLease } from '../../stores/pendingActionConfirmationStore/types';

type PreparedStemRecovery = Parameters<typeof preparedStemImportResources.protect>[0]['recovery'];

type StemImportConfirmationResourceLeaseInput =
    | {
          actions: readonly ExecutableRuntimeAction[];
          kind: 'registered';
          recovery: PreparedStemRecovery | undefined;
          runId: string;
      }
    | {
          actions: readonly ExecutableRuntimeAction[];
          kind: 'durable-promotion';
          recoveryId: string | undefined;
          runId: string | undefined;
      }
    | null;

function resolveStemImportConfirmationResourceLeaseInput(
    first: string | readonly ExecutableRuntimeAction[],
    second?: string | readonly ExecutableRuntimeAction[],
    third?: string | PreparedStemRecovery
): StemImportConfirmationResourceLeaseInput {
    if (typeof first === 'string') {
        if (!Array.isArray(second)) {
            return null;
        }
        const recovery = typeof third === 'object' ? third : undefined;
        return {
            actions: second,
            kind: 'registered',
            recovery,
            runId: first,
        };
    }
    return {
        actions: first,
        kind: 'durable-promotion',
        recoveryId: typeof second === 'string' ? second : undefined,
        runId: typeof third === 'string' ? third : undefined,
    };
}

function reportPreparedStemImportResourceReleaseFailure(error: unknown): void {
    logger.error(
        new Error('Prepared stem import resource cleanup failed after confirmation release', {
            cause: error,
        })
    );
}

function getDurablePromotionBindings(stems: readonly { assetHash?: string; assetLeaseId?: string }[]) {
    return stems.map((stem) => {
        if (!stem.assetLeaseId || !stem.assetHash) {
            throw new Error('Prepared stem durable asset binding is incomplete');
        }
        return { leaseId: stem.assetLeaseId, expectedHash: stem.assetHash };
    });
}

type StemImportActionStem = Extract<ExecutableRuntimeAction, { type: 'importStemSet' }>['payload']['stems'][number];

function partitionDurableStemLease(
    stems: readonly StemImportActionStem[],
    recoveryId: string | undefined,
    actions: ExecutableRuntimeAction[]
): ReturnType<NonNullable<PendingActionResourceLease['partitionPreparedStems']>> {
    const selected = actions.flatMap((action) => (action.type === 'importStemSet' ? action.payload.stems : []));
    const remaining = [...stems];
    for (const stem of selected) {
        const index = remaining.findIndex((candidate) => JSON.stringify(candidate) === JSON.stringify(stem));
        if (index < 0) {
            return null;
        }
        remaining.splice(index, 1);
    }
    if (remaining.length === 0) {
        return null;
    }
    const excluded: PendingActionResourceLease = {
        bytes: remaining.reduce((total, stem) => total + stem.sourceBytes + stem.decodedBytes, 0),
        release: preparedStemImportCleanup.createRetryableCleanup(remaining).discard,
    };
    return {
        kept: selected.length === 0 ? null : createDurablePromotionLease(selected, recoveryId, undefined),
        excluded,
    };
}

async function prepareDurableStemPromotion(
    recoveryId: string,
    bindings: ReturnType<typeof getDurablePromotionBindings>,
    commandBatch?: Parameters<typeof getVersionedCommandBatchCommitProof>[0]
): Promise<void> {
    if (!commandBatch) {
        throw new Error('Command batch commit proof input is unavailable for stem promotion recovery');
    }
    const transfer = getAssetTransfer();
    if (!transfer) {
        throw new Error('Asset transfer is unavailable for committed stem promotion recovery');
    }
    const commitProof = await getVersionedCommandBatchCommitProof(commandBatch);
    const prepared = await transfer.prepareDurablePromotionRecovery(recoveryId, bindings, commitProof);
    if (prepared.status === 'failed') {
        throw new Error(`Could not prepare committed stem promotion recovery: ${prepared.reason}`);
    }
}

function createDurablePromotionLease(
    stems: readonly StemImportActionStem[],
    recoveryId: string | undefined,
    runId: string | undefined
): DurablePromotionLease {
    let released = false;
    let releaseInFlight: Promise<void> | null = null;
    const bindings = recoveryId ? getDurablePromotionBindings(stems) : [];
    const cleanup = preparedStemImportCleanup.createRetryableCleanup(stems, recoveryId);
    if (runId) {
        preparedStemImportResources.release({ runId, stems });
    }
    let prepareForCommit:
        ((commandBatch?: Parameters<typeof getVersionedCommandBatchCommitProof>[0]) => Promise<void>) | undefined;
    let commit: (() => Promise<void>) | undefined;
    let retain: (() => Promise<void>) | undefined;
    if (recoveryId) {
        prepareForCommit = (commandBatch) => prepareDurableStemPromotion(recoveryId, bindings, commandBatch);
        commit = async () => {
            const transfer = getAssetTransfer();
            if (!transfer) {
                throw new Error('Asset transfer is unavailable for committed stem promotion recovery');
            }
            const committed = await transfer.commitDurablePromotionRecovery(recoveryId);
            if (committed.status === 'failed') {
                throw new Error(`Could not commit stem promotion recovery: ${committed.reason}`);
            }
        };
        retain = async () => {
            const transfer = getAssetTransfer();
            if (!transfer) {
                throw new Error('Asset transfer is unavailable for committed stem promotion recovery');
            }
            const completed = await transfer.completeDurablePromotionRecovery(recoveryId);
            if (completed.status === 'failed') {
                throw new Error(`Committed stem promotion remains pending: ${completed.reason}`);
            }
            if (completed.status === 'missing') {
                for (const binding of bindings) {
                    const reopened = await transfer.reopenDurableAsset(binding.expectedHash);
                    if (reopened.status === 'failed') {
                        throw new Error(`Committed stem promotion proof is unavailable: ${reopened.reason}`);
                    }
                }
            }
        };
    }
    return {
        bytes: stems.reduce((total, stem) => total + stem.sourceBytes + stem.decodedBytes, 0),
        partitionPreparedStems: (actions) => partitionDurableStemLease(stems, recoveryId, actions),
        prepareForCommit,
        commit,
        release: async () => {
            if (released) {
                return;
            }
            releaseInFlight ??= (async () => {
                await cleanup.discard();
                released = true;
            })().finally(() => {
                releaseInFlight = null;
            });
            await releaseInFlight;
        },
        releaseBestEffort: cleanup.discardBestEffort,
        retain,
    };
}

type DurablePromotionLease = {
    bytes: number;
    partitionPreparedStems: NonNullable<PendingActionResourceLease['partitionPreparedStems']>;
    prepareForCommit:
        ((commandBatch?: Parameters<typeof getVersionedCommandBatchCommitProof>[0]) => Promise<void>) | undefined;
    commit: (() => Promise<void>) | undefined;
    release: () => Promise<void>;
    releaseBestEffort: () => Promise<void>;
    retain: (() => Promise<void>) | undefined;
    protect?: undefined;
    transfer?: undefined;
};

type RegisteredStemImportLease = {
    bytes: number;
    protect: () => void;
    retain: () => void;
    transfer: () => void;
    release: () => void;
    releaseBestEffort: () => Promise<void>;
    prepareForCommit?: undefined;
    commit?: undefined;
};

type StemImportConfirmationResourceLease = DurablePromotionLease | RegisteredStemImportLease;

export function createStemImportConfirmationResourceLease(
    first: string | readonly ExecutableRuntimeAction[],
    second?: string | readonly ExecutableRuntimeAction[],
    third?: string | PreparedStemRecovery
): StemImportConfirmationResourceLease | undefined {
    const input = resolveStemImportConfirmationResourceLeaseInput(first, second, third);
    if (!input) {
        return undefined;
    }
    const { actions } = input;
    const stems = actions.flatMap((action) => (action.type === 'importStemSet' ? action.payload.stems : []));
    if (stems.length === 0) {
        return undefined;
    }

    if (input.kind === 'registered') {
        const { recovery, runId } = input;
        return {
            bytes: stems.reduce((total, stem) => total + stem.sourceBytes + stem.decodedBytes, 0),
            protect: () => preparedStemImportResources.protect({ runId, stems, recovery }),
            retain: () => preparedStemImportResources.retainForRecovery({ runId, stems, recovery }),
            transfer: () => preparedStemImportResources.release({ runId, stems }),
            release: () => {
                void preparedStemImportResources
                    .discard({ runId, stems })
                    .catch(reportPreparedStemImportResourceReleaseFailure);
            },
            releaseBestEffort: async () => {
                try {
                    await preparedStemImportResources.discard({ runId, stems });
                } catch (error) {
                    reportPreparedStemImportResourceReleaseFailure(error);
                }
            },
        };
    }

    return createDurablePromotionLease(stems, input.recoveryId, input.runId);
}
