import { createAssetTransferResumeRepository } from '../../repositories/assetTransferResumeRepository';
import {
    createDurableAssetRepository,
    type DurableAssetFailure,
    type DurableAssetRepository,
    type PrepareDurableAssetOwnerHandoffResult,
    type RebindDurableAssetOwnerResult,
} from '../../repositories/durableAssetRepository';

import {
    type DurableAssetOwnership,
    type DurableOwnerRecoveryAuthority,
    DurableOwnerRecoveryCancelled,
} from './durableAssetOwnership';
import { durableOwnerRegistry } from './durableOwnerRegistry';
import { type AssetTransferState, transferState } from './transferState';
import { assetTransferWire } from './wire';

type DurableOwnerHandoffSourceProgress = {
    previousOwnerId: string;
    status: 'pending' | 'committed';
    reboundHashes: string[];
};

type DurableOwnerHandoffProgress = {
    targetOwnerId: string;
    sources: DurableOwnerHandoffSourceProgress[];
};

type DurableOwnerHandoffSettlement =
    | { status: 'committed'; phase: 'commit'; progress: DurableOwnerHandoffProgress }
    | { status: 'aborted'; phase: 'abort'; progress: DurableOwnerHandoffProgress }
    | {
          status: 'retry-required';
          phase: 'commit' | 'abort';
          error: unknown;
          progress: DurableOwnerHandoffProgress;
      };

type PreparedDurableOwnerHandoff = {
    status: 'prepared' | 'retry-required';
    phase: 'pending' | 'abort';
    previousOwnerId: string;
    ownerId: string;
    progress: DurableOwnerHandoffProgress;
    error?: unknown;
    commit: () => Promise<DurableOwnerHandoffSettlement>;
    abort: () => Promise<DurableOwnerHandoffSettlement>;
};

type HandoffSource = {
    repository: DurableAssetRepository;
    created: boolean;
    abortSettled: boolean;
    progress: DurableOwnerHandoffSourceProgress;
};

type HandoffPhase = 'pending' | 'committing' | 'committed' | 'aborting' | 'aborted';

type PreparedOwnerRebind = {
    state: AssetTransferState;
    nextOwnerId: string;
    sources: HandoffSource[];
    phase: HandoffPhase;
};

type SourceHandoffPreparation = {
    kind: 'sources';
    error: unknown;
    failureReason: DurableAssetFailure['reason'] | null;
};

type OwnerHandoffPreparation = { kind: 'failed'; result: DurableAssetFailure } | SourceHandoffPreparation;

export class DurableOwnerHandoff {
    private readonly state: AssetTransferState;
    private readonly durable: DurableAssetOwnership;

    constructor(state: AssetTransferState, durable: DurableAssetOwnership) {
        this.state = state;
        this.durable = durable;
    }

    /** Journal the exact provisional-to-project handoff before CRDT persistence begins. */
    async prepareDurableOwnerRebind(nextOwnerId: string) {
        return this.durable.runOwnerOperation(async (durableAssets) => {
            const context = createPreparedOwnerRebind(this.state, nextOwnerId);
            const preparation = await prepareHandoffSources(context, durableAssets);
            if (preparation.kind === 'failed') {
                return preparation.result;
            }
            const handoff = this.createPreparedHandoff(context);
            if (preparation.error !== null) {
                return this.settlePreparationFailure(context, preparation, handoff);
            }
            return handoff;
        });
    }

    /** Commit a journaled handoff after CRDT persistence has adopted the project owner. */
    async commitDurableOwnerRebind(nextOwnerId: string): Promise<RebindDurableAssetOwnerResult> {
        return this.commitDurableOwnerRebindTransaction(nextOwnerId, false);
    }

    /** Resume target-keyed owner handoffs only while the exact persisted project load stays authoritative. */
    async resumeDurableOwnerRebindsAfterProjectLoad(authority: DurableOwnerRecoveryAuthority): Promise<void> {
        try {
            await this.durable.runOwnerOperation(() => Promise.resolve(undefined), {
                resumeOwnerRebinds: true,
                resumeRecoveries: true,
                recoveryAuthority: authority,
            });
            if (
                !this.state.disposed &&
                authority.isCurrent() &&
                !authority.signal.aborted &&
                authority.ownerId === this.state.ownerId
            ) {
                await this.state.resumeRepository.expire();
            }
        } catch (error) {
            if (!(error instanceof DurableOwnerRecoveryCancelled)) {
                throw error;
            }
        }
    }

    private createPreparedHandoff(context: PreparedOwnerRebind): PreparedDurableOwnerHandoff {
        return {
            status: 'prepared',
            phase: 'pending',
            previousOwnerId: this.state.ownerId,
            ownerId: context.nextOwnerId,
            progress: copyHandoffProgress(context),
            commit: () => durableOwnerRegistry.runDurableOwnerOperation(() => this.commitOwnerHandoff(context)),
            abort: () => this.abortOwnerHandoff(context),
        };
    }

    private async commitOwnerHandoff(context: PreparedOwnerRebind): Promise<DurableOwnerHandoffSettlement> {
        if (context.phase === 'aborted' || context.phase === 'aborting') {
            return {
                status: 'retry-required',
                phase: 'abort',
                error: new Error('Durable asset owner handoff was already aborted'),
                progress: copyHandoffProgress(context),
            };
        }
        if (context.phase === 'committed') {
            return { status: 'committed', phase: 'commit', progress: copyHandoffProgress(context) };
        }
        context.phase = 'committing';
        for (const source of context.sources) {
            if (source.progress.status === 'committed') {
                continue;
            }
            let committed: RebindDurableAssetOwnerResult;
            try {
                committed = await source.repository.commitOwnerRebind(context.nextOwnerId);
            } catch (error) {
                return {
                    status: 'retry-required',
                    phase: 'commit',
                    error,
                    progress: copyHandoffProgress(context),
                };
            }
            if (committed.status === 'failed') {
                return {
                    status: 'retry-required',
                    phase: 'commit',
                    error: new Error(`Durable asset owner rebind failed: ${committed.reason}`),
                    progress: copyHandoffProgress(context),
                };
            }
            source.progress.status = 'committed';
            source.progress.reboundHashes = [...committed.reboundHashes];
            durableOwnerRegistry.rebindLiveStageRecoveries(committed.previousOwnerId, context.nextOwnerId);
        }
        context.phase = 'committed';
        if (!context.state.disposed) {
            this.installReboundDurableOwner(context.nextOwnerId);
        }
        return { status: 'committed', phase: 'commit', progress: copyHandoffProgress(context) };
    }

    private async abortOwnerHandoff(context: PreparedOwnerRebind): Promise<DurableOwnerHandoffSettlement> {
        if (context.phase === 'committing' || context.phase === 'committed') {
            return {
                status: 'retry-required',
                phase: 'commit',
                error: new Error('Durable asset owner handoff commit already started'),
                progress: copyHandoffProgress(context),
            };
        }
        if (context.phase === 'aborted') {
            return { status: 'aborted', phase: 'abort', progress: copyHandoffProgress(context) };
        }
        context.phase = 'aborting';
        const result = await durableOwnerRegistry.runDurableOwnerOperation(() => rollbackCreatedRebinds(context));
        if (result.status === 'aborted') {
            context.phase = 'aborted';
        } else {
            context.phase = 'aborting';
        }
        return result;
    }

    private async settlePreparationFailure(
        context: PreparedOwnerRebind,
        preparation: SourceHandoffPreparation,
        handoff: PreparedDurableOwnerHandoff
    ) {
        // Preparation already runs under this transfer's durable-owner
        // serialization. Re-entering the global owner operation here
        // would wait on itself and strand rollback forever.
        const rollback = await rollbackCreatedRebinds(context);
        if (rollback.status === 'aborted') {
            if (preparation.failureReason) {
                return { status: 'failed' as const, reason: preparation.failureReason };
            }
            if (preparation.error instanceof Error) {
                throw preparation.error;
            }
            throw new Error(assetTransferWire.describeError(preparation.error));
        }
        return {
            ...handoff,
            status: 'retry-required' as const,
            phase: 'abort' as const,
            error: preparation.error,
            progress: rollback.progress,
        };
    }

    private commitDurableOwnerRebindTransaction(
        nextOwnerId: string,
        allowDisposed: boolean
    ): Promise<RebindDurableAssetOwnerResult> {
        return this.durable.runOwnerOperation(
            async (durableAssets) => {
                const previousOwnerId = this.state.ownerId;
                const reboundHashes = new Set<string>();
                for (const source of [durableAssets, ...this.state.durableOwnerHandoffSources.values()]) {
                    const result = await source.commitOwnerRebind(nextOwnerId);
                    if (result.status === 'failed') {
                        return result;
                    }
                    durableOwnerRegistry.rebindLiveStageRecoveries(result.previousOwnerId, nextOwnerId);
                    for (const hash of result.reboundHashes) {
                        reboundHashes.add(hash);
                    }
                }
                if (this.state.disposed) {
                    return {
                        status: 'rebound',
                        previousOwnerId,
                        ownerId: nextOwnerId,
                        reboundHashes: [...reboundHashes],
                    };
                }
                this.installReboundDurableOwner(nextOwnerId);
                return {
                    status: 'rebound',
                    previousOwnerId,
                    ownerId: nextOwnerId,
                    reboundHashes: [...reboundHashes],
                };
            },
            { allowDisposed }
        );
    }

    private installReboundDurableOwner(nextOwnerId: string): void {
        transferState.invalidateUnfinishedTransfers(this.state);
        this.state.unsubscribeInvalidation?.();
        this.state.ownerId = nextOwnerId;
        this.state.resumeRepository = createAssetTransferResumeRepository(nextOwnerId);
        this.state.durableAssets = createDurableAssetRepository(nextOwnerId);
        this.state.durableOwnerHandoffSources.clear();
        this.state.ownerRecoveryPending = true;
        this.state.durableStagingReady = true;
        this.state.unsubscribeInvalidation = transferState.subscribeDurableAssetInvalidation(this.state);
    }
}

function createPreparedOwnerRebind(state: AssetTransferState, nextOwnerId: string): PreparedOwnerRebind {
    return { state, nextOwnerId, sources: [], phase: 'pending' };
}

function copyHandoffProgress(context: PreparedOwnerRebind): DurableOwnerHandoffProgress {
    return {
        targetOwnerId: context.nextOwnerId,
        sources: context.sources.map(({ progress }) => ({
            ...progress,
            reboundHashes: [...progress.reboundHashes],
        })),
    };
}

async function prepareHandoffSource(
    context: PreparedOwnerRebind,
    repository: DurableAssetRepository
): Promise<PrepareDurableAssetOwnerHandoffResult> {
    const prepared = await repository.prepareOwnerRebind(context.nextOwnerId);
    if (prepared.status !== 'failed') {
        let status: 'pending' | 'committed' = 'pending';
        if (prepared.previousOwnerId === context.nextOwnerId) {
            status = 'committed';
        }
        context.sources.push({
            repository,
            created: prepared.created,
            abortSettled: false,
            progress: {
                previousOwnerId: prepared.previousOwnerId,
                status,
                reboundHashes: [],
            },
        });
    }
    return prepared;
}

async function prepareHandoffSources(
    context: PreparedOwnerRebind,
    durableAssets: DurableAssetRepository
): Promise<OwnerHandoffPreparation> {
    const preparation: { error: unknown; failureReason: DurableAssetFailure['reason'] | null } = {
        error: null,
        failureReason: null,
    };
    try {
        const current = await prepareHandoffSource(context, durableAssets);
        if (current.status === 'failed') {
            return { kind: 'failed', result: current };
        }
        for (const source of context.state.durableOwnerHandoffSources.values()) {
            const incoming = await source.resumeOwnerRebinds(undefined, durableOwnerRegistry.rebindLiveStageRecoveries);
            if (incoming.status === 'failed') {
                preparation.failureReason = 'owner-handoff-conflict';
                preparation.error = new Error(`Durable asset owner handoff recovery failed: ${incoming.reason}`);
                break;
            }
            const prepared = await prepareHandoffSource(context, source);
            if (prepared.status === 'failed') {
                preparation.failureReason = prepared.reason;
                preparation.error = new Error(`Durable asset owner handoff preparation failed: ${prepared.reason}`);
                break;
            }
        }
    } catch (error) {
        preparation.error = error;
    }
    return {
        kind: 'sources',
        error: preparation.error,
        failureReason: preparation.failureReason,
    };
}

async function rollbackCreatedRebinds(context: PreparedOwnerRebind): Promise<DurableOwnerHandoffSettlement> {
    const failures: unknown[] = [];
    for (const source of context.sources.toReversed()) {
        if (!source.created || source.abortSettled || source.progress.status === 'committed') {
            continue;
        }
        try {
            const aborted = await source.repository.abortOwnerRebind(context.nextOwnerId);
            if (aborted.status === 'failed') {
                failures.push(new Error(`Durable asset owner handoff abort failed: ${aborted.reason}`));
            } else {
                source.abortSettled = true;
            }
        } catch (error) {
            failures.push(error);
        }
    }
    if (failures.length > 0) {
        let error: unknown = failures[0];
        if (failures.length !== 1) {
            error = new AggregateError(failures, 'Durable asset owner handoff rollback failed');
        }
        return { status: 'retry-required', phase: 'abort', error, progress: copyHandoffProgress(context) };
    }
    return { status: 'aborted', phase: 'abort', progress: copyHandoffProgress(context) };
}
