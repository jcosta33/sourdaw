import { beforeEach, describe, expect, it } from 'vitest';

import { readPersistedAgentRunText } from '../../__tests__/readPersistedAgentRunText';
import {
    AGENT_RUN_MAX_TEXT_LENGTH,
    MAX_AUDIBLE_CLAIM_METRICS,
    type AgentRunDecision,
    type AgentRunDecisionResume,
    type AgentRunError,
    type AgentRunMeasuredAudibleMetric,
} from '../../models/AgentRun';
import { readAgentRunState } from '../../stores/agentRunStore';
import { agentRunLifecycle } from '../agentRunLifecycle';

import {
    RUN_ID,
    budgets,
    createRun,
    decodeReloadedRun,
    grants,
    liveRun,
    planRecord,
    scope,
} from './agentRunBoundsFixture';

const RESUME_RUN_ID = 'resume-run';

function decisionWith(overrides: Partial<AgentRunDecision>): AgentRunDecision {
    return {
        decisionId: 'decision-1',
        capabilitySchemaIdentity: 'schema-1',
        proposalIdentity: 'proposal-1',
        budgets,
        revision: 'revision-1',
        scope,
        grants,
        alternatives: [{ id: 'alternative-1', label: 'Keep it', changesAuthority: false }],
        reason: 'A choice is needed.',
        selectedAlternativeId: null,
        resumeAttemptId: null,
        ...overrides,
    };
}

function resumeWith(overrides: Partial<AgentRunDecisionResume>): AgentRunDecisionResume {
    return {
        sourceRunId: 'source-run',
        decisionId: 'decision-1',
        selectedAlternativeId: 'alternative-1',
        selectedAlternative: { id: 'alternative-1', label: 'Keep it', changesAuthority: false },
        proposalIdentity: 'proposal-1',
        capabilitySchemaIdentity: 'schema-1',
        revision: 'revision-1',
        scope,
        grants,
        budgets,
        ...overrides,
    };
}

function errorWith(overrides: Partial<AgentRunError>): AgentRunError {
    return {
        code: 'restore-shape',
        message: 'An error was recorded.',
        occurredAt: 5,
        retriable: false,
        workId: null,
        category: 'internal',
        related: { targetIds: [], commandIds: [], workIds: [], receiptIdentities: [], artifactIds: [] },
        remediation: { retry: 'never', userAction: 'none', compensation: 'not-needed' },
        cause: { kind: 'known-domain', source: 'spec' },
        ...overrides,
    };
}

function metric(index: number): AgentRunMeasuredAudibleMetric {
    return {
        targetId: `track-${String(index)}`,
        targetKind: 'track',
        range: { startBeat: 0, endBeat: 4, sectionId: null },
        metricId: 'loudness',
        baseline: { value: -20, unit: 'LUFS' },
        preview: { value: -18, unit: 'LUFS' },
        delta: { value: 2, unit: 'LU' },
    };
}

function measuredClaim(metrics: number) {
    return {
        status: 'measured' as const,
        revision: 'revision-1',
        batchContentHash: 'hash-1',
        metrics: Array.from({ length: metrics }, (_, index) => metric(index)),
    };
}

type Row = { name: string; write: () => unknown; refusal: string };

const keepMessage = (field: string) =>
    `the run cannot keep ${field} as written because reading it back would drop or change it`;
const WHOLE_RUN_MESSAGE = 'the run cannot be written because reading it back would drop it';

const refused: Row[] = [
    {
        name: 'a decision with an empty decisionId',
        write: () => agentRunLifecycle.recordDecision({ runId: RUN_ID, decision: decisionWith({ decisionId: '' }) }),
        refusal: keepMessage('run.decision'),
    },
    {
        name: 'a decision with an empty alternative label',
        write: () =>
            agentRunLifecycle.recordDecision({
                runId: RUN_ID,
                decision: decisionWith({ alternatives: [{ id: 'alternative-1', label: '', changesAuthority: false }] }),
            }),
        refusal: WHOLE_RUN_MESSAGE,
    },
    {
        name: 'a resume with an empty selectedAlternative label',
        write: () =>
            agentRunLifecycle.create({
                runId: RESUME_RUN_ID,
                request: 'Resume.',
                mode: 'plan',
                createdRevision: 'revision-1',
                resume: resumeWith({
                    selectedAlternative: { id: 'alternative-1', label: '', changesAuthority: false },
                }),
            }),
        refusal: keepMessage('run.resume'),
    },
    {
        name: 'a resume whose selectedAlternative id matches no alternative',
        write: () =>
            agentRunLifecycle.create({
                runId: RESUME_RUN_ID,
                request: 'Resume.',
                mode: 'plan',
                createdRevision: 'revision-1',
                resume: resumeWith({
                    selectedAlternative: { id: 'alternative-2', label: 'Other', changesAuthority: false },
                }),
            }),
        refusal: keepMessage('run.resume'),
    },
    {
        name: 'an error whose related list holds an empty id',
        write: () =>
            agentRunLifecycle.recordError({
                runId: RUN_ID,
                error: errorWith({
                    related: { targetIds: [''], commandIds: [], workIds: [], receiptIdentities: [], artifactIds: [] },
                }),
            }),
        refusal: keepMessage('run.errors'),
    },
    {
        name: 'an error with an empty message',
        write: () => agentRunLifecycle.recordError({ runId: RUN_ID, error: errorWith({ message: '' }) }),
        refusal: WHOLE_RUN_MESSAGE,
    },
    {
        name: 'a plan with an empty summary',
        write: () =>
            agentRunLifecycle.recordPlan({
                ...planRecord(liveRun().plan),
                summary: '',
                plan: { ...liveRun().plan, summary: '' },
            }),
        refusal: WHOLE_RUN_MESSAGE,
    },
    {
        name: 'a budget limit key longer than the text bound',
        write: () =>
            agentRunLifecycle.recordPlan({
                ...planRecord(liveRun().plan),
                budgets: { limits: { ['k'.repeat(AGENT_RUN_MAX_TEXT_LENGTH + 1)]: 1 }, consumed: {} },
            }),
        refusal: WHOLE_RUN_MESSAGE,
    },
    {
        name: 'a prepared stem import with no resources',
        write: () =>
            agentRunLifecycle.recordPreparedStemImportRecovery({
                runId: RUN_ID,
                recordedAt: 60,
                recovery: { schemaVersion: 1, batchId: 'batch-1', serializedCommandBatch: 'batch', resources: [] },
            }),
        refusal: keepMessage('run.preparedStemImports'),
    },
    {
        name: 'an audible claim listing more metrics than the reader keeps',
        write: () =>
            agentRunLifecycle.recordPlan({
                ...planRecord(liveRun().plan),
                audibleClaim: measuredClaim(MAX_AUDIBLE_CLAIM_METRICS + 1),
            }),
        refusal: WHOLE_RUN_MESSAGE,
    },
];

describe('every agent run write refuses a shape the restore reader would drop or change', () => {
    beforeEach(() => {
        agentRunLifecycle.clear();
        createRun();
    });

    it.each(refused)('refuses $name and persists nothing', async (row) => {
        const before = structuredClone(readAgentRunState());
        const storedBefore = readPersistedAgentRunText();

        await expect(Promise.resolve().then(row.write)).rejects.toThrow(row.refusal);

        expect(readAgentRunState()).toEqual(before);
        expect(readPersistedAgentRunText()).toBe(storedBefore);
    });

    it('admits a one-character id and a one-character label and reads them back unchanged', () => {
        agentRunLifecycle.recordDecision({
            runId: RUN_ID,
            decision: decisionWith({
                decisionId: 'd',
                alternatives: [{ id: 'a', label: 'k', changesAuthority: false }],
            }),
        });
        agentRunLifecycle.recordError({
            runId: RUN_ID,
            error: errorWith({
                related: { targetIds: ['t'], commandIds: [], workIds: [], receiptIdentities: [], artifactIds: [] },
            }),
        });
        agentRunLifecycle.recordPlan({
            ...planRecord(liveRun().plan),
            audibleClaim: measuredClaim(MAX_AUDIBLE_CLAIM_METRICS),
        });

        const reloaded = decodeReloadedRun(readPersistedAgentRunText());

        expect(reloaded.decision?.decisionId).toBe('d');
        expect(reloaded.errors[0]?.related?.targetIds).toEqual(['t']);
        expect(reloaded.errors[0]?.category).toBe('internal');
        expect(reloaded.plan?.expectedImpact.audible).toMatchObject({
            status: 'measured',
            metrics: expect.arrayContaining([expect.anything()]) as unknown,
        });
    });

    it('admits a resume whose selected alternative matches and reads it back', () => {
        agentRunLifecycle.create({
            runId: RESUME_RUN_ID,
            request: 'Resume.',
            mode: 'plan',
            createdRevision: 'revision-1',
            resume: resumeWith({}),
        });

        expect(agentRunLifecycle.get(RESUME_RUN_ID)?.resume?.selectedAlternative.label).toBe('Keep it');
        expect(readPersistedAgentRunText()).toContain('alternative-1');
    });
});
