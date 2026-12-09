import { beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { type RenderProjectSectionJobSnapshot } from '#/modules/AudioRendering/events';
import { getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import {
    type createVerifiedBatchReceipt,
    compileVersionedCommandBatchEnvelope,
    migrateLegacyAppActionToVersionedCommandEnvelope,
    serializeVersionedCommandEnvelope,
} from '#/modules/Command/useCases';

import { MISSING_EXACT_CHECKPOINT_RECOVERY_REASON } from '../../models/GetPendingEffectRecoveryPolicy';
import { readAgentRunState } from '../../stores/agentRunStore';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { prepareAgentRunPendingEffectContinuation } from '../prepareAgentRunPendingEffectContinuation';

type VerifiedBatchReceipt = ReturnType<typeof createVerifiedBatchReceipt>;

const { clear: clearAgentRuns, create: createAgentRun, get: getAgentRun } = agentRunLifecycle;

const job: RenderProjectSectionJobSnapshot = {
    jobId: 'job-continuation-promotion',
    sectionId: 'section-continuation-promotion',
    sectionName: 'Continuation Promotion',
    startBeat: 0,
    endBeat: 8,
    sampleRate: 48_000,
    tailSeconds: 1,
};

function buildCommandBatch(input: { runId: string; batchId: string }) {
    const command = migrateLegacyAppActionToVersionedCommandEnvelope({
        action: { type: 'renderProjectSections', payload: { sectionIds: [job.sectionId], jobs: [job] } },
        expectedEffect: 'Render a section as part of the batch under test.',
        normalizedProjectRevision: 'revision-continuation-base',
    });
    return compileVersionedCommandBatchEnvelope({
        runId: input.runId,
        batchId: input.batchId,
        projectId: 'project-continuation-promotion',
        baseRevision: 'revision-continuation-base',
        intent: 'Exercise prepared pending-effect continuation promotion.',
        commands: [serializeVersionedCommandEnvelope({ ...command, commandId: 'command-continuation-promotion' })],
    });
}

/**
 * Production only ever records `operation: prepared.action.type` (`executeAppActionBatch.ts`), so
 * a pending effect's operation is always a real `AppAction['type']`. Fixtures here use the two the
 * suite needs: a section render, and `addTrack` standing in for any other committed action.
 */
type FixturePendingEffect = {
    commandId: string;
    kind: 'external-effect';
    operation: 'renderProjectSections' | 'addTrack';
    reason: string;
    remediation: 'reconcile' | 'manual-repair';
    state: 'pending';
};

function buildReceipt(input: {
    runId: string;
    batchId: string;
    pendingEffects: readonly FixturePendingEffect[];
}): VerifiedBatchReceipt {
    return {
        schemaVersion: 2,
        contentHash: `sha256:${'0'.repeat(64)}`,
        runId: input.runId,
        batchId: input.batchId,
        outcome: 'partially-committed',
        atomicity: 'durable-atomic-with-non-atomic-effects',
        base: {
            normalizedRevision: 'revision-continuation-base',
            documentIdentityEpoch: null,
            mutationEpoch: null,
            documents: [],
        },
        observedBase: null,
        resulting: null,
        commandOutcomes: [],
        affectedIds: [],
        createdBindings: [],
        warnings: [],
        errors: [],
        pendingEffects: [...input.pendingEffects],
        links: { render: [], analysis: [] },
        compensation: { available: false, commandIds: [] },
        semanticDiff: null,
        modelSummary: 'Fixture receipt for prepareAgentRunPendingEffectContinuation.spec.ts.',
    };
}

describe('prepareAgentRunPendingEffectContinuation', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        clearAgentRuns();
        clearHandlerRegistry();
        registerHandlerMap(getAudioRenderingHandlers());
    });

    it('promotes a generic pending effect without a source revision', () => {
        const runId = 'run-generic-continuation-promotion';
        const batchId = 'batch-generic-continuation-promotion';
        const commandBatch = buildCommandBatch({ runId, batchId });
        const preparedGenericEffect: FixturePendingEffect = {
            commandId: 'command-generic-continuation-promotion',
            kind: 'external-effect',
            operation: 'addTrack',
            reason: 'Post-commit effect has not completed',
            remediation: 'reconcile',
            state: 'pending',
        };
        const promotedGenericEffect: FixturePendingEffect = {
            ...preparedGenericEffect,
            reason: 'Arrangement event bus is offline',
        };
        const prepareReceipt = buildReceipt({ runId, batchId, pendingEffects: [preparedGenericEffect] });
        const promoteReceipt = buildReceipt({ runId, batchId, pendingEffects: [promotedGenericEffect] });
        createAgentRun({
            runId,
            request: 'Add a track through a batch whose bus publication is interrupted.',
            mode: 'apply',
            createdRevision: 'revision-continuation-base',
            createdAt: 1,
        });

        const { promote } = prepareAgentRunPendingEffectContinuation({
            runId,
            receipt: prepareReceipt,
            commandBatch,
            getFinalizedRevision: () => 'revision-finalized',
        });

        expect(() => promote({ receipt: promoteReceipt })).not.toThrow();

        const ledger = readAgentRunState().pendingEffectRecoveryLedger ?? [];
        expect(ledger).toHaveLength(1);
        const [ledgerEntry] = ledger;
        expect(ledgerEntry?.checkpoint).toBe('durable');
        expect(ledgerEntry?.effects).toEqual(promoteReceipt.pendingEffects);
        expect(ledgerEntry?.effects[0]?.reason).toBe('Arrangement event bus is offline');
        expect(ledgerEntry?.recovery).toBe('manual-repair');
        expect(ledgerEntry?.lastError).toBe(MISSING_EXACT_CHECKPOINT_RECOVERY_REASON);
        expect(ledgerEntry ? 'sourceRevision' in ledgerEntry : true).toBe(false);

        const continuations = getAgentRun(runId)?.pendingEffectContinuations ?? [];
        expect(continuations).toHaveLength(1);
        const [continuation] = continuations;
        expect(continuation?.batchId).toBe(batchId);
        expect(continuation?.effects).toEqual(promoteReceipt.pendingEffects);
        expect(continuation?.effects[0]?.reason).toBe('Arrangement event bus is offline');
        expect(continuation?.recovery).toBe('manual-repair');
        expect(continuation ? 'sourceRevision' in continuation : true).toBe(false);
    });

    it('promotes a mixed section-render and generic pending effect without a source revision', () => {
        const runId = 'run-mixed-continuation-promotion';
        const batchId = 'batch-mixed-continuation-promotion';
        const commandBatch = buildCommandBatch({ runId, batchId });
        const renderEffect: FixturePendingEffect = {
            commandId: 'command-mixed-render-continuation-promotion',
            kind: 'external-effect',
            operation: 'renderProjectSections',
            reason: 'Renderer stopped before completion.',
            remediation: 'reconcile',
            state: 'pending',
        };
        const genericEffect: FixturePendingEffect = {
            commandId: 'command-mixed-generic-continuation-promotion',
            kind: 'external-effect',
            operation: 'addTrack',
            reason: 'Arrangement event bus is offline',
            remediation: 'reconcile',
            state: 'pending',
        };
        const receipt = buildReceipt({ runId, batchId, pendingEffects: [renderEffect, genericEffect] });
        createAgentRun({
            runId,
            request: 'Render a section and add a track through one interrupted batch.',
            mode: 'apply',
            createdRevision: 'revision-continuation-base',
            createdAt: 1,
        });

        const { promote } = prepareAgentRunPendingEffectContinuation({
            runId,
            receipt,
            commandBatch,
            getFinalizedRevision: () => 'revision-finalized',
        });

        expect(() => promote({ receipt })).not.toThrow();

        const ledger = readAgentRunState().pendingEffectRecoveryLedger ?? [];
        expect(ledger).toHaveLength(1);
        const [ledgerEntry] = ledger;
        expect(ledgerEntry?.checkpoint).toBe('durable');
        expect(ledgerEntry?.effects).toEqual(receipt.pendingEffects);
        expect(ledgerEntry?.recovery).toBe('manual-repair');
        expect(ledgerEntry ? 'sourceRevision' in ledgerEntry : true).toBe(false);

        const continuations = getAgentRun(runId)?.pendingEffectContinuations ?? [];
        expect(continuations).toHaveLength(1);
        const [continuation] = continuations;
        expect(continuation?.effects).toEqual(receipt.pendingEffects);
        expect(continuation ? 'sourceRevision' in continuation : true).toBe(false);
    });

    it('decides render-only-ness from the promoted receipt, not the prepared one', () => {
        const runId = 'run-promoted-decision-continuation-promotion';
        const batchId = 'batch-promoted-decision-continuation-promotion';
        const commandBatch = buildCommandBatch({ runId, batchId });
        const preparedRenderEffect: FixturePendingEffect = {
            commandId: 'command-promoted-decision-render-continuation-promotion',
            kind: 'external-effect',
            operation: 'renderProjectSections',
            reason: 'Post-commit effect has not completed',
            remediation: 'reconcile',
            state: 'pending',
        };
        const preparedGenericEffect: FixturePendingEffect = {
            commandId: 'command-promoted-decision-generic-continuation-promotion',
            kind: 'external-effect',
            operation: 'addTrack',
            reason: 'Post-commit effect has not completed',
            remediation: 'reconcile',
            state: 'pending',
        };
        const promotedRenderEffect: FixturePendingEffect = {
            ...preparedRenderEffect,
            reason: 'Renderer stopped before completion.',
        };
        const prepareReceipt = buildReceipt({
            runId,
            batchId,
            pendingEffects: [preparedRenderEffect, preparedGenericEffect],
        });
        const promoteReceipt = buildReceipt({ runId, batchId, pendingEffects: [promotedRenderEffect] });
        createAgentRun({
            runId,
            request: 'Render a section through a batch whose checkpoint narrowed after preparation.',
            mode: 'apply',
            createdRevision: 'revision-continuation-base',
            createdAt: 1,
        });

        const { promote } = prepareAgentRunPendingEffectContinuation({
            runId,
            receipt: prepareReceipt,
            commandBatch,
            getFinalizedRevision: () => 'revision-finalized',
        });

        expect(() => promote({ receipt: promoteReceipt })).not.toThrow();

        const ledger = readAgentRunState().pendingEffectRecoveryLedger ?? [];
        expect(ledger).toHaveLength(1);
        const [ledgerEntry] = ledger;
        expect(ledgerEntry?.checkpoint).toBe('durable');
        expect(ledgerEntry?.effects).toEqual(promoteReceipt.pendingEffects);
        expect(ledgerEntry?.sourceRevision).toBe('revision-finalized');
        expect(ledgerEntry?.recovery).toBe('reconcile-batch');

        const continuations = getAgentRun(runId)?.pendingEffectContinuations ?? [];
        expect(continuations).toHaveLength(1);
        const [continuation] = continuations;
        expect(continuation?.effects).toEqual(promoteReceipt.pendingEffects);
        expect(continuation?.sourceRevision).toBe('revision-finalized');
    });

    it('keeps its source revision when every pending effect is a section render', () => {
        const runId = 'run-render-continuation-promotion';
        const batchId = 'batch-render-continuation-promotion';
        const commandBatch = buildCommandBatch({ runId, batchId });
        const renderEffect: FixturePendingEffect = {
            commandId: 'command-render-continuation-promotion',
            kind: 'external-effect',
            operation: 'renderProjectSections',
            reason: 'Renderer stopped before completion.',
            remediation: 'reconcile',
            state: 'pending',
        };
        const receipt = buildReceipt({ runId, batchId, pendingEffects: [renderEffect] });
        createAgentRun({
            runId,
            request: 'Render a section through a batch whose bus publication is interrupted.',
            mode: 'apply',
            createdRevision: 'revision-continuation-base',
            createdAt: 1,
        });

        const { promote } = prepareAgentRunPendingEffectContinuation({
            runId,
            receipt,
            commandBatch,
            getFinalizedRevision: () => 'revision-finalized',
        });

        expect(() => promote({ receipt })).not.toThrow();

        const ledger = readAgentRunState().pendingEffectRecoveryLedger ?? [];
        expect(ledger).toHaveLength(1);
        const [ledgerEntry] = ledger;
        expect(ledgerEntry?.checkpoint).toBe('durable');
        expect(ledgerEntry?.sourceRevision).toBe('revision-finalized');
        expect(ledgerEntry?.recovery).toBe('reconcile-batch');
    });

    it('stays prepared when a section render has no finalized revision', () => {
        const runId = 'run-unfinalized-continuation-promotion';
        const batchId = 'batch-unfinalized-continuation-promotion';
        const commandBatch = buildCommandBatch({ runId, batchId });
        const renderEffect: FixturePendingEffect = {
            commandId: 'command-unfinalized-continuation-promotion',
            kind: 'external-effect',
            operation: 'renderProjectSections',
            reason: 'Renderer stopped before completion.',
            remediation: 'reconcile',
            state: 'pending',
        };
        const receipt = buildReceipt({ runId, batchId, pendingEffects: [renderEffect] });
        createAgentRun({
            runId,
            request: 'Render a section through a batch whose finalized revision is unavailable.',
            mode: 'apply',
            createdRevision: 'revision-continuation-base',
            createdAt: 1,
        });

        const { promote } = prepareAgentRunPendingEffectContinuation({
            runId,
            receipt,
            commandBatch,
            getFinalizedRevision: () => undefined,
        });

        promote({ receipt });

        const ledger = readAgentRunState().pendingEffectRecoveryLedger ?? [];
        expect(ledger).toHaveLength(1);
        expect(ledger[0]?.checkpoint).toBe('prepared');
        expect(getAgentRun(runId)?.pendingEffectContinuations).toEqual([]);
    });
});
