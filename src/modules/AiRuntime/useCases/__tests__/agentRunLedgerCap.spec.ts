import { beforeEach, describe, expect, it } from 'vitest';

import { readPersistedAgentRunText } from '../../__tests__/readPersistedAgentRunText';
import {
    type AgentRunPendingEffectContinuation,
    type AgentRunPendingEffectRecovery,
    type AgentRunPreparedStemImportRecoveryCapsule,
} from '../../models/AgentRun';
import { persistAgentRunState, readAgentRunState } from '../../stores/agentRunStore';
import { agentRunLifecycle } from '../agentRunLifecycle';

import { RUN_ID, createRun, grants, scope } from './agentRunBoundsFixture';

const LEDGER_CAP = 256;

function continuationFor(batchId: string): AgentRunPendingEffectContinuation {
    return {
        batchId,
        effects: [
            {
                commandId: `command-${batchId}`,
                operation: 'renderProjectSections',
                reason: 'The render is pending.',
                state: 'pending',
                kind: 'external-effect',
                remediation: 'manual-repair',
            },
        ],
        receiptIdentity: `receipt-${batchId}`,
        recovery: 'manual-repair',
        serializedBatch: 'batch',
        authority: {
            projectId: 'project-1',
            baseRevision: 'revision-1',
            scope,
            grants,
            budgets: {
                maxCommands: 1,
                maxCreatedTracks: 0,
                maxDeletedObjects: 0,
                maxAffectedTracks: 0,
                maxAffectedClips: 0,
                maxAutomationPoints: 0,
                maxImportedAssets: 0,
                maxRenderJobs: 0,
            },
        },
        lastError: null,
    };
}

function pendingRecovery(index: number): AgentRunPendingEffectRecovery {
    return {
        ...continuationFor(`seeded-${String(index)}`),
        runId: `evicted-run-${String(index)}`,
        checkpoint: 'durable',
    };
}

function preparedCapsule(index: number): AgentRunPreparedStemImportRecoveryCapsule {
    return {
        schemaVersion: 1,
        runId: `evicted-run-${String(index)}`,
        batchId: `prepared-batch-${String(index)}`,
        serializedCommandBatch: 'serialized-batch',
        resources: [{ audioBufferId: `prepared-buffer-${String(index)}`, assetLeaseId: null }],
        status: 'pending',
        lastError: null,
        manualRepairRequiredAt: null,
    };
}

type LedgerCase = {
    name: string;
    seed: () => void;
    append: () => unknown;
    refusal: string;
    ledgerLength: () => number | undefined;
};

const cases: LedgerCase[] = [
    {
        name: 'pending-effect recovery ledger',
        seed: () => {
            persistAgentRunState({
                ...readAgentRunState(),
                pendingEffectRecoveryLedger: Array.from({ length: LEDGER_CAP }, (_, index) => pendingRecovery(index)),
            });
        },
        append: () =>
            agentRunLifecycle.recordPendingEffectContinuation({
                runId: RUN_ID,
                continuation: continuationFor('one-past-the-cap'),
                recordedAt: 50,
            }),
        refusal: 'Agent run pending-effect recovery ledger reached its persistent capacity',
        ledgerLength: () => readAgentRunState().pendingEffectRecoveryLedger?.length,
    },
    {
        name: 'prepared stem import recovery ledger',
        seed: () => {
            agentRunLifecycle.registerTemporaryAsset({
                runId: RUN_ID,
                assetId: 'buffer-1',
                kind: 'import',
                cleanupOwner: 'stem-import-preparation',
            });
            persistAgentRunState({
                ...readAgentRunState(),
                preparedStemImportRecoveryLedger: Array.from({ length: LEDGER_CAP }, (_, index) =>
                    preparedCapsule(index)
                ),
            });
        },
        append: () =>
            agentRunLifecycle.recordPreparedStemImportRecovery({
                runId: RUN_ID,
                recordedAt: 60,
                recovery: {
                    schemaVersion: 1,
                    batchId: 'one-past-the-cap',
                    serializedCommandBatch: 'serialized-batch',
                    resources: [{ audioBufferId: 'buffer-1', assetLeaseId: null }],
                },
            }),
        refusal: 'Agent run prepared-stem recovery ledger reached its persistent capacity',
        ledgerLength: () => readAgentRunState().preparedStemImportRecoveryLedger?.length,
    },
];

describe('a recovery ledger append past the persistent cap', () => {
    beforeEach(() => {
        agentRunLifecycle.clear();
        createRun();
    });

    it.each(cases)('refuses the $name append and keeps the stored state', async (row) => {
        row.seed();
        const before = structuredClone(readAgentRunState());
        const storedBefore = readPersistedAgentRunText();
        expect(row.ledgerLength()).toBe(LEDGER_CAP);

        await expect(Promise.resolve().then(row.append)).rejects.toThrow(row.refusal);

        expect(readAgentRunState()).toEqual(before);
        expect(readPersistedAgentRunText()).toBe(storedBefore);
        expect(row.ledgerLength()).toBe(LEDGER_CAP);
        expect(readAgentRunState().runs.map((run) => run.runId)).toEqual([RUN_ID]);
    });
});
