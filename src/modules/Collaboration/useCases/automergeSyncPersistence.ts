import { getHeads, type Doc } from '@automerge/automerge';

import { logger } from '#/infra/logger/appLogger';
import { DOC_PREFIX_ROOT, getCrdtDoc, runCrdtPersistenceBarrier } from '#/modules/CrdtDocument/useCases';
import { readSettledProjectId } from '#/modules/Project/stores';

import {
    type AcceptedSyncProgress,
    type AutomergeSyncHooks,
    type ExactRootPersistenceResult,
    type PersistCurrentProject,
    type PersistenceBarrierResult,
    type RetainedSyncTransition,
    type RootPersistenceExecutionHolder,
    type RootPersistenceExecutionResult,
    type RootPersistencePreparationResult,
    type RootPersistenceRequest,
    type SyncPersistencePreparation,
    type SyncPersistenceTransition,
    type TransitionSettlementResult,
} from './automergeSyncContracts';
import { automergeSyncRules } from './automergeSyncProtocolRules';
import { syncTransitionRetry } from './automergeSyncTransitionRetry';

const {
    getSyncPersistenceFailure,
    getSyncTransitionFailure,
    retainStartedSyncTransition,
    retainSyncTransition,
    retryRetainedAbortTransitions,
    throwSyncRetryFailuresIfAny,
} = syncTransitionRetry;

export type AutomergeSyncPersistenceDeps = {
    hooks: AutomergeSyncHooks;
    getGeneration(): number;
    scheduleAcceptedSyncProgress(input: AcceptedSyncProgress): void;
};

/**
 * The durable half of a received root sync: it alone owns the persistence
 * barrier, prepared owner-handoff transitions, pending persistence tasks,
 * retained transitions and teardown retry. It never reads or mutates sync
 * protocol state; the protocol hands it accepted work and progress is a
 * callback, not a reverse import.
 */
export class AutomergeSyncPersistence {
    private persistenceTail = Promise.resolve();
    private persistenceBarrierCount = 0;
    private pendingPersistenceTasks = new Set<Promise<void>>();
    private retainedTransitions = new Map<SyncPersistenceTransition, RetainedSyncTransition>();
    private lastPersistenceFailure: { error: Error; durable: unknown } | null = null;
    private teardownSettlement: Promise<void> | null = null;
    private deps: AutomergeSyncPersistenceDeps;
    constructor(deps: AutomergeSyncPersistenceDeps) {
        this.deps = deps;
    }
    /** Wait for every received persistence attempt and report its durable outcome. */
    async flushPersistence(): Promise<{ status: 'settled' } | { status: 'retry-required'; error: unknown }> {
        for (;;) {
            const tasks = [...this.pendingPersistenceTasks];
            await Promise.allSettled(tasks);
            await Promise.resolve();
            if (this.pendingPersistenceTasks.size === 0) {
                break;
            }
        }
        if (this.lastPersistenceFailure || this.retainedTransitions.size > 0) {
            return {
                status: 'retry-required',
                error: this.lastPersistenceFailure?.error ?? new Error('Durable collaboration handoff requires retry'),
            };
        }
        return { status: 'settled' };
    }

    /** Retry unresolved persistence and handoff work against the current outgoing root. */
    settleDurableTeardown(): Promise<void> {
        if (this.teardownSettlement) {
            return this.teardownSettlement;
        }
        const settlement = this.settlePersistenceForTeardown();
        this.teardownSettlement = settlement;
        void settlement.then(
            () => this.clearTeardownSettlement(settlement),
            () => this.clearTeardownSettlement(settlement)
        );
        return settlement;
    }

    private clearTeardownSettlement(settlement: Promise<void>): undefined {
        if (this.teardownSettlement === settlement) {
            this.teardownSettlement = null;
        }
        return undefined;
    }

    /** Whether an inbound sync must wait for the current root persistence barrier. */
    isReceiveBlocked(): boolean {
        return this.persistenceBarrierCount > 0;
    }

    /** Continue an accepted-sync delivery after the current barrier tail settles. */
    whenReceiveBarrierDrained(): Promise<void> {
        return this.persistenceTail;
    }

    /** Serialize one received-sync persistence task after the current tail and track it. */
    persistAfterTail(task: () => Promise<void>): void {
        const persistence = this.persistenceTail.then(task);
        this.trackPersistenceTask(persistence);
    }

    retainFailure(error: unknown, durable: unknown): void {
        this.lastPersistenceFailure = { error: automergeSyncRules.toError(error), durable };
    }

    clearFailure(): void {
        this.lastPersistenceFailure = null;
    }

    /** Append one accepted root sync's durable work behind the current barrier tail. */
    queueRootPersistence(request: RootPersistenceRequest): void {
        this.persistenceBarrierCount += 1;
        const execution: RootPersistenceExecutionHolder = {};
        const task = this.runRootPersistence(request, execution).finally(() => {
            this.persistenceBarrierCount -= 1;
            if (execution.value?.retryAgainstNewerRoot && request.generation === this.deps.getGeneration()) {
                request.retryAgainstNewerRoot?.();
            }
        });
        this.trackPersistenceTask(task);
    }

    private async settlePersistenceForTeardown(): Promise<void> {
        const drained = await this.flushPersistence();
        if (drained.status === 'settled') {
            return;
        }
        await this.retryDurableObligations();
    }

    private trackPersistenceTask(task: Promise<void>): void {
        this.pendingPersistenceTasks.add(task);
        void task.then(
            () => this.pendingPersistenceTasks.delete(task),
            () => this.pendingPersistenceTasks.delete(task)
        );
        this.persistenceTail = task.then(
            () => undefined,
            () => undefined
        );
    }

    private async retryDurableObligations(): Promise<void> {
        const failures: unknown[] = [];
        await retryRetainedAbortTransitions(this.retainedTransitions, failures);
        const commitTransitions = Array.from(this.retainedTransitions).filter(
            ([, retained]) => retained.settlement === 'commit'
        );
        if (commitTransitions.length === 0 && !this.lastPersistenceFailure) {
            throwSyncRetryFailuresIfAny(failures, 'Durable collaboration handoff rollback failed');
            return;
        }
        const root = this.getTeardownRoot(failures);
        const teardown = await this.persistRetriedTeardownRoot(root, failures);
        await this.retryCommitTransitions(commitTransitions, { ...teardown, failures });
        this.lastPersistenceFailure = null;
        throwSyncRetryFailuresIfAny(failures, 'Durable collaboration handoff failed');
    }

    private getTeardownRoot(failures: unknown[]): Doc<Record<string, unknown>> {
        const root = getCrdtDoc<Record<string, unknown>>(DOC_PREFIX_ROOT);
        if (!root) {
            failures.push(
                this.lastPersistenceFailure?.error ?? new Error('Current project root is unavailable for teardown')
            );
            if (failures.length === 1) {
                throw failures[0];
            }
            throw new AggregateError(failures, 'Durable collaboration teardown failed');
        }
        return root;
    }

    private async persistRetriedTeardownRoot(
        root: Doc<Record<string, unknown>>,
        failures: unknown[]
    ): Promise<{ expectedRootHeads: string[]; projectId: string | undefined }> {
        const expectedRootHeads = getHeads(root).map(String).toSorted();
        const projectId = readSettledProjectId(root.projectMeta);
        const persistence = await runCrdtPersistenceBarrier(async ({ persistCurrentProject }) => {
            await persistCurrentProject(expectedRootHeads);
        });
        const persistenceFailure = getSyncPersistenceFailure(persistence);
        if (persistenceFailure) {
            this.retainFailure(persistenceFailure, persistence.durable);
            failures.push(persistenceFailure);
            throwSyncRetryFailuresIfAny(failures, 'Durable collaboration teardown failed');
        }
        if (
            persistence.status !== 'settled' ||
            persistence.mode !== 'exact' ||
            !automergeSyncRules.haveSameHeads(persistence.expectedRootHeads, expectedRootHeads)
        ) {
            failures.push(new Error('Exact CRDT persistence did not reserve the outgoing project root'));
            throwSyncRetryFailuresIfAny(failures, 'Durable collaboration teardown failed');
        }
        return { expectedRootHeads, projectId };
    }

    private async retryCommitTransitions(
        transitions: readonly [SyncPersistenceTransition, RetainedSyncTransition][],
        context: { expectedRootHeads: string[]; projectId: string | undefined; failures: unknown[] }
    ): Promise<void> {
        for (const [transition, retained] of transitions) {
            const currentRoot = getCrdtDoc<Record<string, unknown>>(DOC_PREFIX_ROOT);
            const currentProjectId = currentRoot ? readSettledProjectId(currentRoot.projectMeta) : undefined;
            if (
                !context.projectId ||
                retained.projectId !== context.projectId ||
                currentProjectId !== context.projectId ||
                !currentRoot ||
                !automergeSyncRules.haveSameHeads(context.expectedRootHeads, getHeads(currentRoot))
            ) {
                context.failures.push(
                    new Error('Prepared asset owner handoff no longer matches the outgoing project owner')
                );
                continue;
            }
            try {
                const result = await transition.commit();
                const failure = getSyncTransitionFailure(result);
                if (failure) {
                    context.failures.push(failure);
                    continue;
                }
                this.retainedTransitions.delete(transition);
            } catch (error) {
                context.failures.push(error);
            }
        }
    }

    private async settleTransitionAbort(
        transition: SyncPersistenceTransition | undefined
    ): Promise<TransitionSettlementResult> {
        if (!transition) {
            return { status: 'settled' };
        }
        try {
            const failure = getSyncTransitionFailure(await transition.abort());
            return failure ? { status: 'failed', error: failure } : { status: 'settled' };
        } catch (error) {
            return { status: 'failed', error: automergeSyncRules.toError(error) };
        }
    }

    private async prepareRootPersistence(request: RootPersistenceRequest): Promise<RootPersistencePreparationResult> {
        if (request.generation !== this.deps.getGeneration()) {
            return { status: 'declined', retryAgainstNewerRoot: false };
        }
        let prepared: SyncPersistencePreparation | undefined;
        try {
            prepared = await this.deps.hooks.prepareSyncPersistence?.({
                peerId: request.peerId,
                docId: request.docId,
                projectId: request.projectId,
                rootHeads: request.rootHeads,
                senderIsHost: request.senderIsHost,
            });
        } catch (error) {
            return { status: 'failed', error: automergeSyncRules.toError(error), retainAbort: false };
        }
        if (prepared?.status === 'failed') {
            return {
                status: 'failed',
                error: new Error(`Durable asset owner handoff preparation failed: ${prepared.reason}`),
                retainAbort: false,
            };
        }
        const transition = prepared;
        if (this.isRetryRequiredAbort(transition)) {
            return this.failPreparedRootAbort(transition);
        }
        if (this.isPreparedRootReady(request)) {
            return { status: 'ready', transition };
        }
        return this.declinePreparedRootTransition(request, transition);
    }

    private isRetryRequiredAbort(
        transition: SyncPersistenceTransition | undefined
    ): transition is SyncPersistenceTransition {
        return transition?.status === 'retry-required' && transition.phase === 'abort';
    }

    private isPreparedRootReady(request: RootPersistenceRequest): boolean {
        return request.generation === this.deps.getGeneration() && request.validateBeforePublication();
    }

    private async failPreparedRootAbort(
        transition: SyncPersistenceTransition
    ): Promise<RootPersistencePreparationResult> {
        const abort = await this.settleTransitionAbort(transition);
        return {
            status: 'failed',
            error: this.preparedTransitionAbortError(transition, abort),
            transition,
            retainAbort: abort.status === 'failed',
        };
    }

    private async declinePreparedRootTransition(
        request: RootPersistenceRequest,
        transition: SyncPersistenceTransition | undefined
    ): Promise<RootPersistencePreparationResult> {
        const abort = await this.settleTransitionAbort(transition);
        if (abort.status === 'failed') {
            return { status: 'failed', error: abort.error, transition, retainAbort: true };
        }
        return {
            status: 'declined',
            retryAgainstNewerRoot: request.generation === this.deps.getGeneration(),
        };
    }

    private preparedTransitionAbortError(
        transition: SyncPersistenceTransition,
        abort: TransitionSettlementResult
    ): Error {
        let failure = transition.error ?? undefined;
        if (failure === undefined && abort.status === 'failed') {
            failure = abort.error;
        }
        if (failure === undefined) {
            failure = new Error('Durable asset owner handoff preparation failed');
        }
        return automergeSyncRules.toError(failure);
    }

    private async persistExactRoot(
        request: RootPersistenceRequest,
        persistCurrentProject: PersistCurrentProject
    ): Promise<ExactRootPersistenceResult> {
        const persisted = await persistCurrentProject(request.rootHeads);
        const failure = getSyncPersistenceFailure(persisted);
        if (failure) {
            return { status: 'failed', error: failure, durable: persisted.durable };
        }
        if (
            persisted.status !== 'settled' ||
            persisted.mode !== 'exact' ||
            !automergeSyncRules.haveSameHeads(persisted.expectedRootHeads, request.rootHeads)
        ) {
            return {
                status: 'failed',
                error: new Error('Exact CRDT persistence did not reserve the synchronized project root'),
                durable: persisted.durable,
            };
        }
        const currentRoot = getCrdtDoc<Record<string, unknown>>(DOC_PREFIX_ROOT);
        const currentProjectId = currentRoot ? readSettledProjectId(currentRoot.projectMeta) : undefined;
        if (
            request.generation !== this.deps.getGeneration() ||
            !currentRoot ||
            !automergeSyncRules.haveSameHeads(request.rootHeads, getHeads(currentRoot)) ||
            currentProjectId !== request.projectId
        ) {
            return {
                status: 'failed',
                error: new Error('Collaboration root persistence was superseded before owner handoff'),
                durable: persisted.durable,
            };
        }
        return { status: 'settled', durable: persisted.durable };
    }

    private async settleTransitionCommit(
        transition: SyncPersistenceTransition | undefined
    ): Promise<TransitionSettlementResult> {
        if (!transition) {
            return { status: 'settled' };
        }
        try {
            const failure = getSyncTransitionFailure(await transition.commit());
            return failure ? { status: 'failed', error: failure } : { status: 'settled' };
        } catch (error) {
            return { status: 'failed', error: automergeSyncRules.toError(error) };
        }
    }

    private async executeRootPersistence(
        request: RootPersistenceRequest,
        persistCurrentProject: PersistCurrentProject
    ): Promise<RootPersistenceExecutionResult> {
        const preparation = await this.prepareRootPersistence(request);
        if (preparation.status !== 'ready') {
            return this.failedRootPersistenceStart(request, preparation);
        }
        const transition = preparation.transition;
        let publicationStarted = false;
        let persistenceStarted = false;
        try {
            if (request.publishBeforePersistence) {
                request.publish();
                publicationStarted = true;
            }
            persistenceStarted = true;
            const persistence = await this.persistExactRoot(request, persistCurrentProject);
            if (persistence.status === 'failed') {
                this.retainFailure(persistence.error, persistence.durable);
                retainSyncTransition(this.retainedTransitions, transition, request.projectId, 'commit');
                return this.failedRootPersistence({
                    error: persistence.error,
                    transition,
                    publicationStarted,
                    persistenceStarted,
                    failureStage: 'persist',
                });
            }
            if (!request.publishBeforePersistence) {
                request.publish();
                publicationStarted = true;
            }
            const commit = await this.settleTransitionCommit(transition);
            if (commit.status === 'failed') {
                retainSyncTransition(this.retainedTransitions, transition, request.projectId, 'commit');
                return this.failedRootPersistence({
                    error: commit.error,
                    transition,
                    publicationStarted,
                    persistenceStarted,
                    failureStage: 'post-persist',
                });
            }
            this.lastPersistenceFailure = null;
            this.deps.scheduleAcceptedSyncProgress({
                peerId: request.peerId,
                docId: request.docId,
                documentChanged: request.documentChanged,
                generation: request.generation,
            });
            return {
                status: 'settled',
                transition,
                publicationStarted,
                persistenceStarted,
                retryAgainstNewerRoot: false,
                failureStage: 'post-persist',
            };
        } catch (error) {
            retainStartedSyncTransition(this.retainedTransitions, transition, request.projectId, {
                publicationStarted,
                persistenceStarted,
            });
            return this.failedRootPersistence({
                error: automergeSyncRules.toError(error),
                transition,
                publicationStarted,
                persistenceStarted,
                failureStage: 'persist',
            });
        }
    }

    private failedRootPersistenceStart(
        request: RootPersistenceRequest,
        preparation: Exclude<RootPersistencePreparationResult, { status: 'ready' }>
    ): RootPersistenceExecutionResult {
        if (preparation.status === 'declined') {
            return {
                status: 'declined',
                publicationStarted: false,
                persistenceStarted: false,
                retryAgainstNewerRoot: preparation.retryAgainstNewerRoot,
                failureStage: 'persist',
            };
        }
        if (preparation.transition && preparation.retainAbort && request.projectId) {
            retainSyncTransition(this.retainedTransitions, preparation.transition, request.projectId, 'abort');
        }
        return this.failedRootPersistence({
            error: preparation.error,
            transition: preparation.transition,
            publicationStarted: false,
            persistenceStarted: false,
            failureStage: 'persist',
        });
    }

    private failedRootPersistence(input: {
        error: Error;
        transition: SyncPersistenceTransition | undefined;
        publicationStarted: boolean;
        persistenceStarted: boolean;
        failureStage: 'persist' | 'post-persist';
    }): RootPersistenceExecutionResult {
        return {
            status: 'failed',
            error: input.error,
            transition: input.transition,
            publicationStarted: input.publicationStarted,
            persistenceStarted: input.persistenceStarted,
            retryAgainstNewerRoot: false,
            failureStage: input.failureStage,
        };
    }

    private reportRootPersistenceResult(
        request: RootPersistenceRequest,
        barrier: PersistenceBarrierResult,
        execution: RootPersistenceExecutionResult | undefined
    ): void {
        if (this.isDeclinedRootBarrier(barrier, execution)) {
            return;
        }
        const failure = getSyncPersistenceFailure(barrier);
        if (!failure) {
            return;
        }
        this.retainReportedTransition(request, execution);
        this.retainReportedFailure(barrier, execution, failure);
        logger.warn(request.failureLabel, failure);
        this.reportPersistenceFailureHook(execution, failure);
    }

    private isDeclinedRootBarrier(
        barrier: PersistenceBarrierResult,
        execution: RootPersistenceExecutionResult | undefined
    ): boolean {
        return barrier.status === 'skipped' && execution?.status === 'declined';
    }

    private retainReportedTransition(
        request: RootPersistenceRequest,
        execution: RootPersistenceExecutionResult | undefined
    ): void {
        if (
            execution?.transition &&
            request.projectId &&
            (execution.publicationStarted || execution.persistenceStarted)
        ) {
            retainSyncTransition(this.retainedTransitions, execution.transition, request.projectId, 'commit');
        }
    }

    private retainReportedFailure(
        barrier: PersistenceBarrierResult,
        execution: RootPersistenceExecutionResult | undefined,
        failure: Error
    ): void {
        if (barrier.status === 'superseded' || (barrier.status === 'skipped' && execution?.status !== 'declined')) {
            this.retainFailure(failure, barrier.durable);
        }
    }

    private reportPersistenceFailureHook(
        execution: RootPersistenceExecutionResult | undefined,
        failure: Error
    ): void {
        if (execution?.failureStage === 'post-persist') {
            this.deps.hooks.onPostPersistError?.(failure);
            return;
        }
        this.deps.hooks.onPersistError?.(failure);
    }

    private async runRootPersistence(
        request: RootPersistenceRequest,
        execution: RootPersistenceExecutionHolder
    ): Promise<void> {
        const barrier = await runCrdtPersistenceBarrier(async ({ persistCurrentProject }) => {
            const result = await this.executeRootPersistence(request, persistCurrentProject);
            execution.value = result;
            if (result.status === 'failed') {
                throw result.error;
            }
        });
        this.reportRootPersistenceResult(request, barrier, execution.value);
    }
}
