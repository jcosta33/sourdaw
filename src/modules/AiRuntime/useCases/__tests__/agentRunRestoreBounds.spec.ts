import { beforeEach, describe, expect, it } from 'vitest';

import { readPersistedAgentRunText } from '../../__tests__/readPersistedAgentRunText';
import {
    type AgentRunBatchSchedule,
    type AgentRunBulkSetBatchSchedule,
    type AgentRunPlan,
    type AgentRunScope,
} from '../../models/AgentRun';
import {
    MAX_COLLECTION_LENGTH,
    MAX_PLAN_APPLICATION_TOOL_RECEIPTS,
    MAX_PLAN_CAPABILITIES,
} from '../../models/AgentRunPlanBounds';
import { APPLICATION_TOOL_RECEIPT_MAX_BYTES, type ApplicationToolReceipt } from '../../models/ApplicationOwnedTool';
import { MAX_METRIC_GOAL_STATE_BYTES } from '../../models/MetricGoalAdmission';
import { agentRunLifecycle } from '../agentRunLifecycle';

import {
    RUN_ID,
    budgets,
    createRun,
    decodeReloadedRun,
    grants,
    ids,
    liveRun,
    planRecord,
    scope,
} from './agentRunBoundsFixture';

const STORAGE_KEY = 'sourdaw-agent-runs';

function storedRunSnapshot(): Record<string, string | null> {
    const storage = window.localStorage;
    const keys = [STORAGE_KEY];
    for (let index = 0; index < storage.length; index++) {
        const key = storage.key(index);
        if (key?.startsWith(`${STORAGE_KEY}:`)) {
            keys.push(key);
        }
    }
    const snapshot = Object.fromEntries(keys.map((key) => [key, storage.getItem(key)]));
    expect(snapshot[`${STORAGE_KEY}:index`]).toBeTruthy();
    expect(snapshot[`${STORAGE_KEY}:run:${RUN_ID}`]).toBeTruthy();
    return snapshot;
}

function reloadedRun() {
    return decodeReloadedRun(readPersistedAgentRunText());
}

const BOUND = MAX_COLLECTION_LENGTH;

function schedule(
    sliceCount: number,
    extra: Partial<AgentRunBulkSetBatchSchedule> = {},
    targetIds: string[] = ['track-1']
): AgentRunBatchSchedule {
    return {
        kind: 'bulk-set',
        schemaVersion: 1,
        scheduleId: 'schedule-1',
        position: 1,
        total: sliceCount,
        totalCommands: sliceCount,
        interactionMode: 'apply',
        trustCeiling: null,
        serializedProviderProposal: null,
        slices: Array.from({ length: sliceCount }, (_, index) => ({
            position: index + 1,
            commandCount: 1,
            targetIds,
            serializedSlice: `slice-${String(index)}`,
        })),
        ...extra,
    };
}

function protections(
    facts: Partial<{ unchanged: number; controls: number; clauses: number; operations: number; exceptions: number }>
) {
    const clauseCount = facts.clauses ?? 1;
    return {
        request: 'x'.repeat(clauseCount + 1),
        facts: {
            protectedUnchanged: ids('protected', facts.unchanged ?? 1).map((id) => ({ id, name: id })),
            protectedControls: ids('control', facts.controls ?? 1).map((trackId) => ({
                trackId,
                operations: ids('operation', facts.operations ?? 1),
                exceptOperations: ids('exception', facts.exceptions ?? 1),
            })),
        },
        resolvedTrackClauses: Array.from({ length: clauseCount }, (_, index) => ({ start: index, end: index + 1 })),
    };
}

type PlanWithRow = {
    field: string;
    plan: (count: number) => AgentRunPlan;
    kept: (plan: AgentRunPlan | null) => unknown;
};

function withSchedule(next: (count: number) => AgentRunBatchSchedule): PlanWithRow['plan'] {
    return (count) => ({ ...liveRun().plan, batchSchedule: next(count) });
}

const collectionRows: Array<PlanWithRow & { bound: number }> = [
    {
        field: 'batchSchedule.slices',
        bound: BOUND,
        plan: withSchedule((count) => schedule(count)),
        kept: (plan) => plan?.batchSchedule?.slices.length,
    },
    {
        field: 'batchSchedule.slices.targetIds',
        bound: BOUND,
        plan: withSchedule((count) => schedule(1, {}, ids('track', count))),
        kept: (plan) => plan?.batchSchedule?.slices[0]?.targetIds.length,
    },
    {
        field: 'batchSchedule.requestProtections.protectedUnchanged',
        bound: BOUND,
        plan: withSchedule((count) => schedule(1, { requestProtections: protections({ unchanged: count }) })),
        kept: (plan) => plan?.batchSchedule?.requestProtections?.facts.protectedUnchanged.length,
    },
    {
        field: 'batchSchedule.requestProtections.protectedControls',
        bound: BOUND,
        plan: withSchedule((count) => schedule(1, { requestProtections: protections({ controls: count }) })),
        kept: (plan) => plan?.batchSchedule?.requestProtections?.facts.protectedControls.length,
    },
    {
        field: 'batchSchedule.requestProtections.protectedControls.operations',
        bound: BOUND,
        plan: withSchedule((count) => schedule(1, { requestProtections: protections({ operations: count }) })),
        kept: (plan) => plan?.batchSchedule?.requestProtections?.facts.protectedControls[0]?.operations.length,
    },
    {
        field: 'batchSchedule.requestProtections.protectedControls.exceptOperations',
        bound: BOUND,
        plan: withSchedule((count) => schedule(1, { requestProtections: protections({ exceptions: count }) })),
        kept: (plan) => plan?.batchSchedule?.requestProtections?.facts.protectedControls[0]?.exceptOperations?.length,
    },
    {
        field: 'batchSchedule.requestProtections.resolvedTrackClauses',
        bound: BOUND,
        plan: withSchedule((count) => schedule(1, { requestProtections: protections({ clauses: count }) })),
        kept: (plan) => plan?.batchSchedule?.requestProtections?.resolvedTrackClauses.length,
    },
];

function planWith(next: (count: number) => Partial<AgentRunPlan>): PlanWithRow['plan'] {
    return (count) => ({ ...liveRun().plan, ...next(count) });
}

function planScopeWith(next: (count: number) => Partial<AgentRunScope>): PlanWithRow['plan'] {
    return planWith((count) => ({ scope: { ...liveRun().plan.scope, ...next(count) } }));
}

function beatRanges(count: number): AgentRunScope['targetRanges'] {
    return Array.from({ length: count }, (_, index) => ({ startBeat: index, endBeat: index + 1 }));
}

function receipt(index: number): ApplicationToolReceipt {
    return {
        schema: 'sourdaw.application-tool-receipt',
        schemaVersion: 1,
        callId: `call-${String(index)}`,
        toolName: 'project.query',
        turn: 1,
        status: 'success',
        revision: null,
        data: null,
        summary: 'Read the project.',
        warnings: [],
        error: null,
    };
}

const planCollectionRows: Array<PlanWithRow & { bound: number }> = [
    {
        field: 'commandIds',
        bound: BOUND,
        plan: planWith((count) => ({ commandIds: ids('command', count) })),
        kept: (plan) => plan?.commandIds.length,
    },
    {
        field: 'applicationToolReceipts',
        bound: MAX_PLAN_APPLICATION_TOOL_RECEIPTS,
        plan: planWith((count) => ({
            applicationToolReceipts: Array.from({ length: count }, (_, index) => receipt(index)),
        })),
        kept: (plan) => plan?.applicationToolReceipts?.length,
    },
    {
        field: 'interpretedConstraints',
        bound: BOUND,
        plan: planWith((count) => ({ interpretedConstraints: ids('constraint', count) })),
        kept: (plan) => plan?.interpretedConstraints.length,
    },
    {
        field: 'scope.targetIds',
        bound: BOUND,
        plan: planScopeWith((count) => ({ targetIds: ids('track', count) })),
        kept: (plan) => plan?.scope.targetIds.length,
    },
    {
        field: 'scope.targetRanges',
        bound: BOUND,
        plan: planScopeWith((count) => ({ targetRanges: beatRanges(count) })),
        kept: (plan) => plan?.scope.targetRanges.length,
    },
    {
        field: 'scope.protectedTargetIds',
        bound: BOUND,
        plan: planScopeWith((count) => ({ protectedTargetIds: ids('track', count) })),
        kept: (plan) => plan?.scope.protectedTargetIds.length,
    },
    {
        field: 'scope.protectedRanges',
        bound: BOUND,
        plan: planScopeWith((count) => ({ protectedRanges: beatRanges(count) })),
        kept: (plan) => plan?.scope.protectedRanges.length,
    },
    {
        field: 'steps',
        bound: BOUND,
        plan: planWith((count) => ({
            steps: ids('step', count).map((id, index) => ({ order: index + 1, actionType: id, description: id })),
        })),
        kept: (plan) => plan?.steps.length,
    },
    {
        field: 'expectedImpact.project',
        bound: BOUND,
        plan: planWith((count) => ({
            expectedImpact: { ...liveRun().plan.expectedImpact, project: ids('impact', count) },
        })),
        kept: (plan) => plan?.expectedImpact.project.length,
    },
    {
        field: 'capabilities',
        bound: MAX_PLAN_CAPABILITIES,
        plan: planWith((count) => ({
            capabilities: ids('capability', count).map((id) => ({
                id,
                prerequisite: id,
                source: 'action-catalog' as const,
                status: 'available' as const,
            })),
        })),
        kept: (plan) => plan?.capabilities.length,
    },
    {
        field: 'risks',
        bound: BOUND,
        plan: planWith((count) => ({ risks: ids('risk', count) })),
        kept: (plan) => plan?.risks.length,
    },
    {
        field: 'approvalPoints',
        bound: BOUND,
        plan: planWith((count) => ({
            approvalPoints: ids('approval', count).map((reason) => ({
                kind: 'command-confirmation' as const,
                reason,
            })),
        })),
        kept: (plan) => plan?.approvalPoints.length,
    },
    {
        field: 'validationStrategy',
        bound: BOUND,
        plan: planWith((count) => ({ validationStrategy: ids('validation', count) })),
        kept: (plan) => plan?.validationStrategy.length,
    },
    {
        field: 'stoppingConditions',
        bound: BOUND,
        plan: planWith((count) => ({ stoppingConditions: ids('stop', count) })),
        kept: (plan) => plan?.stoppingConditions.length,
    },
    {
        field: 'alternatives',
        bound: BOUND,
        plan: planWith((count) => ({
            alternatives: ids('alternative', count).map((id) => ({ id, label: id, changesAuthority: false })),
        })),
        kept: (plan) => plan?.alternatives.length,
    },
];

/** A string of exactly `bytes` UTF-8 bytes made of two-byte characters, so a character count cannot stand in for it. */
function textOfBytes(bytes: number): string {
    return 'é'.repeat(bytes / 2);
}

const byteRows: Array<PlanWithRow & { bound: number; write: (bytes: number) => AgentRunPlan }> = [
    {
        field: 'metricGoalState',
        bound: MAX_METRIC_GOAL_STATE_BYTES,
        write: (bytes) => ({ ...liveRun().plan, metricGoalState: textOfBytes(bytes) }),
        plan: () => liveRun().plan,
        kept: (plan) => plan?.metricGoalState?.length,
    },
    {
        field: 'batchSchedule.metricGoalState',
        bound: MAX_METRIC_GOAL_STATE_BYTES,
        write: (bytes) => ({
            ...liveRun().plan,
            batchSchedule: schedule(1, { metricGoalState: textOfBytes(bytes) }),
        }),
        plan: () => liveRun().plan,
        kept: (plan) => plan?.batchSchedule?.metricGoalState?.length,
    },
    {
        field: 'terminalMeasurementSettlement',
        bound: APPLICATION_TOOL_RECEIPT_MAX_BYTES,
        write: (bytes) => ({ ...liveRun().plan, terminalMeasurementSettlement: textOfBytes(bytes) }),
        plan: () => liveRun().plan,
        kept: (plan) => plan?.terminalMeasurementSettlement?.length,
    },
];

describe('restore-only bounds on agent run fields are checked when the run is written', () => {
    beforeEach(() => {
        agentRunLifecycle.clear();
        createRun();
    });

    describe.each([...collectionRows, ...planCollectionRows])('plan $field', ({ field, bound, plan, kept }) => {
        it('refuses one entry past the bound and keeps a run written at it across a reload', () => {
            const storedBefore = storedRunSnapshot();
            const overfull = planRecord(plan(bound + 1));

            expect(agentRunLifecycle.admitPlan(overfull)).toEqual({
                status: 'refused',
                reason: 'collection-bound',
                collection: field,
                bound,
            });
            expect(() => agentRunLifecycle.recordPlan(overfull)).toThrow(
                `the run's plan cannot hold more than ${String(bound)} entries in ${field}`
            );
            expect(storedRunSnapshot()).toEqual(storedBefore);

            const atBound = planRecord(plan(bound));
            expect(agentRunLifecycle.admitPlan(atBound)).toBeNull();
            agentRunLifecycle.recordPlan(atBound);
            expect(kept(reloadedRun().plan)).toBe(kept(liveRun().plan));
            expect(kept(reloadedRun().plan)).toBe(bound);
        });
    });

    describe.each(byteRows)('plan $field', ({ field, bound, write, kept }) => {
        it('refuses a value past its byte bound and keeps one written at it across a reload', () => {
            const storedBefore = storedRunSnapshot();
            const oversized = planRecord(write(bound + 2));

            expect(agentRunLifecycle.admitPlan(oversized)).toEqual({
                status: 'refused',
                reason: 'field-bytes',
                collection: field,
                bound,
            });
            expect(() => agentRunLifecycle.recordPlan(oversized)).toThrow(
                `the run's plan cannot keep ${field} larger than ${String(bound)} bytes`
            );
            expect(storedRunSnapshot()).toEqual(storedBefore);

            const atBound = planRecord(write(bound));
            expect(agentRunLifecycle.admitPlan(atBound)).toBeNull();
            agentRunLifecycle.recordPlan(atBound);
            expect(kept(reloadedRun().plan)).toBe(bound / 2);
        });
    });

    describe('run scope, grants and budgets recorded with the plan', () => {
        const scopeRows = [
            ['targetIds', (count: number) => ({ ...scope, targetIds: ids('track', count) })],
            ['protectedTargetIds', (count: number) => ({ ...scope, protectedTargetIds: ids('track', count) })],
            [
                'targetRanges',
                (count: number) => ({
                    ...scope,
                    targetRanges: Array.from({ length: count }, (_, index) => ({
                        startBeat: index,
                        endBeat: index + 1,
                    })),
                }),
            ],
            [
                'protectedRanges',
                (count: number) => ({
                    ...scope,
                    protectedRanges: Array.from({ length: count }, (_, index) => ({
                        startBeat: index,
                        endBeat: index + 1,
                    })),
                }),
            ],
        ] as const;

        it.each(scopeRows)('refuses run.scope.%s past the bound and keeps it at the bound', (name, build) => {
            const storedBefore = storedRunSnapshot();
            const { plan } = liveRun();
            const overfull = planRecord(plan, { scope: build(BOUND + 1) });

            expect(agentRunLifecycle.admitPlan(overfull)).toEqual({
                status: 'refused',
                reason: 'collection-bound',
                collection: `run.scope.${name}`,
                bound: BOUND,
            });
            expect(() => agentRunLifecycle.recordPlan(overfull)).toThrow(
                `the run cannot hold more than ${String(BOUND)} entries in run.scope.${name}`
            );
            expect(storedRunSnapshot()).toEqual(storedBefore);

            agentRunLifecycle.recordPlan(planRecord(plan, { scope: build(BOUND) }));
            expect(reloadedRun().scope[name]).toHaveLength(BOUND);
        });

        it('refuses run.grants.allowedOperationPrefixes past the bound and keeps it at the bound', () => {
            const storedBefore = storedRunSnapshot();
            const { plan } = liveRun();
            const overfull = planRecord(plan, {
                grants: { ...grants, allowedOperationPrefixes: ids('project.', BOUND + 1) },
            });

            expect(agentRunLifecycle.admitPlan(overfull)).toEqual({
                status: 'refused',
                reason: 'collection-bound',
                collection: 'run.grants.allowedOperationPrefixes',
                bound: BOUND,
            });
            expect(() => agentRunLifecycle.recordPlan(overfull)).toThrow(
                `the run cannot hold more than ${String(BOUND)} entries in run.grants.allowedOperationPrefixes`
            );
            expect(storedRunSnapshot()).toEqual(storedBefore);

            agentRunLifecycle.recordPlan(
                planRecord(plan, { grants: { ...grants, allowedOperationPrefixes: ids('project.', BOUND) } })
            );
            expect(reloadedRun().grants.allowedOperationPrefixes).toHaveLength(BOUND);
        });

        it.each(['limits', 'consumed'] as const)(
            'refuses run.budgets.%s past the bound on its keys and keeps it at the bound',
            (name) => {
                const storedBefore = storedRunSnapshot();
                const { plan, run } = liveRun();
                const held = Object.keys(run.budgets[name]).length;
                const keys = (count: number) =>
                    Object.fromEntries(ids('category', count - held).map((key) => [key, 1]));
                const record = (count: number) => ({
                    ...planRecord(plan),
                    budgets: { limits: {}, consumed: {}, [name]: keys(count) },
                });

                expect(agentRunLifecycle.admitPlan(record(BOUND + 1))).toEqual({
                    status: 'refused',
                    reason: 'collection-bound',
                    collection: `run.budgets.${name}`,
                    bound: BOUND,
                });
                expect(() => agentRunLifecycle.recordPlan(record(BOUND + 1))).toThrow(
                    `the run cannot hold more than ${String(BOUND)} entries in run.budgets.${name}`
                );
                expect(storedRunSnapshot()).toEqual(storedBefore);

                agentRunLifecycle.recordPlan(record(BOUND));
                expect(Object.keys(reloadedRun().budgets[name])).toHaveLength(BOUND);
            }
        );
    });

    describe('budget attempts', () => {
        function attempts(count: number, from = 0) {
            return Array.from({ length: count }, (_, index) => ({
                attemptId: `attempt-${String(from + index)}`,
                category: 'remoteTokens',
                estimate: 1,
                provenance: 'versioned-estimate' as const,
            }));
        }

        it('refuses a reservation that would hold more attempts than the run reads back', () => {
            const storedBefore = storedRunSnapshot();

            expect(agentRunLifecycle.reserveBudgetBatch({ runId: RUN_ID, attempts: attempts(BOUND + 1) })).toEqual({
                status: 'hard-limit-reached',
                reason: 'budgetAttempts',
            });
            expect(storedRunSnapshot()).toEqual(storedBefore);

            expect(agentRunLifecycle.reserveBudgetBatch({ runId: RUN_ID, attempts: attempts(BOUND) })).toEqual({
                status: 'reserved',
            });
            expect(reloadedRun().budgetAttempts).toHaveLength(BOUND);

            const storedFull = storedRunSnapshot();
            expect(agentRunLifecycle.reserveBudgetBatch({ runId: RUN_ID, attempts: attempts(1, BOUND) })).toEqual({
                status: 'hard-limit-reached',
                reason: 'budgetAttempts',
            });
            expect(storedRunSnapshot()).toEqual(storedFull);
        });
    });

    describe('decision', () => {
        function decision(alternativeCount: number) {
            return {
                decisionId: 'decision-1',
                capabilitySchemaIdentity: 'schema-1',
                proposalIdentity: 'proposal-1',
                budgets,
                revision: 'revision-1',
                scope,
                grants,
                alternatives: ids('alternative', alternativeCount).map((id) => ({
                    id,
                    label: id,
                    changesAuthority: false,
                })),
                reason: 'Pick one.',
                selectedAlternativeId: null,
                resumeAttemptId: null,
            };
        }

        it('refuses alternatives past the bound and keeps a decision written at it across a reload', () => {
            const storedBefore = storedRunSnapshot();

            expect(() => agentRunLifecycle.recordDecision({ runId: RUN_ID, decision: decision(BOUND + 1) })).toThrow(
                `the run cannot hold more than ${String(BOUND)} entries in run.decision.alternatives`
            );
            expect(storedRunSnapshot()).toEqual(storedBefore);

            agentRunLifecycle.recordDecision({ runId: RUN_ID, decision: decision(BOUND) });
            expect(reloadedRun().decision?.alternatives).toHaveLength(BOUND);
        });

        it('refuses a decision scope past the bound', () => {
            expect(() =>
                agentRunLifecycle.recordDecision({
                    runId: RUN_ID,
                    decision: { ...decision(1), scope: { ...scope, targetIds: ids('track', BOUND + 1) } },
                })
            ).toThrow(`the run cannot hold more than ${String(BOUND)} entries in run.decision.scope.targetIds`);
        });
    });

    describe('creation', () => {
        const CREATED_RUN_ID = 'created-past-bound-run';

        function create(targetCount: number) {
            return () =>
                agentRunLifecycle.create({
                    runId: CREATED_RUN_ID,
                    request: 'Brighten the vocal.',
                    mode: 'plan',
                    createdRevision: 'revision-1',
                    scope: { ...scope, targetIds: ids('track', targetCount) },
                });
        }

        it('refuses a run created with a scope past the bound and persists nothing', () => {
            const storedBefore = storedRunSnapshot();

            expect(create(BOUND + 1)).toThrow(
                `the run cannot hold more than ${String(BOUND)} entries in run.scope.targetIds`
            );
            expect(agentRunLifecycle.get(CREATED_RUN_ID)).toBeNull();
            expect(storedRunSnapshot()).toEqual(storedBefore);
            expect(agentRunLifecycle.get(RUN_ID)?.runId).toBe(RUN_ID);
        });

        it('admits a run created with a scope at the bound', () => {
            expect(create(BOUND)()).toEqual({ status: 'created' });
            expect(agentRunLifecycle.get(CREATED_RUN_ID)?.scope.targetIds).toHaveLength(BOUND);
        });
    });
});
