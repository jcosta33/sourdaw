import { beforeEach, describe, expect, it } from 'vitest';

import { AGENT_CONTEXT_SCHEMA_VERSION } from '../../models/AgentContext';
import {
    type AgentRunPendingEffectRecovery,
    type AgentRunPreparedStemImportRecoveryCapsule,
} from '../../models/AgentRun';
import { MAX_PLAN_APPLICATION_TOOL_RECEIPTS, MAX_PLAN_CAPABILITIES } from '../../models/AgentRunPlanBounds';
import { APPLICATION_TOOL_RECEIPT_MAX_BYTES, type ApplicationToolReceipt } from '../../models/ApplicationOwnedTool';
import { MISSING_EXACT_CHECKPOINT_RECOVERY_REASON } from '../../models/GetPendingEffectRecoveryPolicy';
import { agentRunLifecycle } from '../../useCases/agentRunLifecycle';
import { persistAgentRunState, readAgentRunState, sanitizeAgentRunState } from '../agentRunStore';
import { selectAgentRunPendingEffectRecoveries } from '../selectAgentRunPendingEffectRecoveries';

const grants = {
    allowedOperationPrefixes: ['copyMidiArticulations'],
    create: false,
    delete: false,
    routing: false,
    tempo: false,
    master: false,
    file: false,
    audioUpload: false,
    remoteGeneration: false,
    autoCommit: false,
};

const pointTargetScope = {
    targetIds: ['clip-chorus-two'],
    targetRanges: [{ startBeat: 4, endBeat: 4 }],
    protectedTargetIds: ['clip-chorus-one'],
    protectedRanges: [{ startBeat: 0, endBeat: 4 }],
};

const commandBatchAuthority = {
    projectId: 'project-1',
    baseRevision: 'revision-1',
    scope: pointTargetScope,
    grants,
    budgets: {
        maxCommands: 1,
        maxCreatedTracks: 0,
        maxDeletedObjects: 0,
        maxAffectedTracks: 1,
        maxAffectedClips: 0,
        maxAutomationPoints: 0,
        maxImportedAssets: 0,
        maxRenderJobs: 0,
    },
};

function createPreparedStemRecoveryCapsule(index: number): AgentRunPreparedStemImportRecoveryCapsule {
    return {
        schemaVersion: 1,
        runId: `evicted-run-${String(index)}`,
        batchId: `prepared-batch-${String(index)}`,
        serializedCommandBatch: `serialized-batch-${String(index)}`,
        resources: [
            {
                audioBufferId: `prepared-buffer-${String(index)}`,
                assetLeaseId: `prepared-lease-${String(index)}`,
            },
        ],
        status: 'pending',
        lastError: null,
        manualRepairRequiredAt: null,
    };
}

describe('agentRunStore', () => {
    beforeEach(() => {
        agentRunLifecycle.clear();
    });

    describe('application verification receipt identity', () => {
        const receipt: ApplicationToolReceipt = {
            schema: 'sourdaw.application-tool-receipt',
            schemaVersion: 1,
            callId: 'actual-receipt',
            toolName: 'analysis.measure',
            turn: 1,
            revision: 'revision-1',
            status: 'success',
            data: {},
            summary: 'Measured preview.',
            warnings: [],
            error: null,
        };
        function recorded(overrides: Readonly<Record<string, unknown>>) {
            agentRunLifecycle.create({
                runId: 'receipt-run',
                request: 'Preview the proposal.',
                mode: 'plan',
                createdRevision: 'revision-1',
            });
            agentRunLifecycle.recordPlan({
                runId: 'receipt-run',
                summary: 'Preview the proposal.',
                commandIds: [],
                serializedBatchIdentity: null,
                revision: 'revision-1',
                scope: pointTargetScope,
                grants,
                budgets: { limits: {}, consumed: {} },
                applicationToolReceipts: [receipt],
            });
            const state = readAgentRunState();
            const run = state.runs[0];
            if (run?.plan === null || run?.plan === undefined) {
                throw new Error('Expected a persisted actual run plan.');
            }
            return {
                ...state,
                runs: [{ ...run, plan: { ...run.plan, applicationToolReceipts: [{ ...receipt, ...overrides }] } }],
            };
        }
        it.each([
            { label: 'legacy provider receipt', turn: 1 },
            { label: 'explicit application verification', turn: 0, origin: 'application-verification' },
        ])('round-trips the $label without changing its turn or identity', ({ label: _label, ...overrides }) => {
            const state = sanitizeAgentRunState(recorded(overrides));
            expect(state.runs).toHaveLength(1);
            expect(state.runs[0]?.plan?.applicationToolReceipts).toEqual([{ ...receipt, ...overrides }]);
            persistAgentRunState(state);
            expect(readAgentRunState().runs[0]?.plan?.applicationToolReceipts).toEqual([{ ...receipt, ...overrides }]);
        });
        it.each([
            { label: 'untagged turn zero', turn: 0 },
            { label: 'unknown origin', turn: 0, origin: 'provider' },
            { label: 'forged unknown positive origin', turn: 1, origin: 'provider' },
            { label: 'wrong tool', turn: 0, toolName: 'project.query', origin: 'application-verification' },
            {
                label: 'wrong tool with positive turn',
                turn: 1,
                toolName: 'project.query',
                origin: 'application-verification',
            },
            { label: 'negative turn', turn: -1, origin: 'application-verification' },
        ])('rejects $label before it can persist', ({ label: _label, ...overrides }) => {
            expect(sanitizeAgentRunState(recorded(overrides)).runs).toHaveLength(0);
        });
        it.each([
            { value: undefined, expected: undefined },
            { value: '{"schemaVersion":1}', expected: '{"schemaVersion":1}' },
            { value: 'x'.repeat(APPLICATION_TOOL_RECEIPT_MAX_BYTES + 1), expected: undefined },
        ])('bounds optional settlement storage without rewriting the receipts: $expected', ({ value, expected }) => {
            const state = recorded({});
            const run = state.runs[0];
            if (run?.plan === null || run?.plan === undefined) {
                throw new TypeError('Expected the recorded plan.');
            }
            const hydrated = sanitizeAgentRunState({
                ...state,
                runs: [{ ...run, plan: { ...run.plan, terminalMeasurementSettlement: value } }],
            });
            expect(hydrated.runs[0]?.plan?.terminalMeasurementSettlement).toBe(expected);
            expect(hydrated.runs[0]?.plan?.applicationToolReceipts).toEqual([receipt]);
            persistAgentRunState(hydrated);
            expect(readAgentRunState().runs[0]?.plan?.terminalMeasurementSettlement).toBe(expected);
        });

        function withPlan(patch: (plan: NonNullable<ReturnType<typeof recorded>['runs'][number]['plan']>) => object) {
            const state = recorded({});
            const run = state.runs[0];
            if (run?.plan === null || run?.plan === undefined) {
                throw new TypeError('Expected the recorded plan.');
            }
            return { ...state, runs: [{ ...run, plan: { ...run.plan, ...patch(run.plan) } }] };
        }
        const receipts = (count: number) =>
            Array.from({ length: count }, (_, index) => ({
                ...receipt,
                callId: `goal-measure-${String(index)}`,
                turn: 0,
                origin: 'application-verification' as const,
            }));
        const capabilities = (count: number) =>
            Array.from({ length: count }, (_, index) => ({
                id: `analysis.measure-${String(index)}`,
                source: 'application-tool-catalog' as const,
                prerequisite: 'Application tool analysis.measure returned success.',
                status: 'available' as const,
            }));

        // A vibe run's batch previews each append their receipts, and one capability per receipt, to its
        // plan, so both lists outgrow the 256 every other collection keeps.
        it.each([
            {
                label: 'verification receipts',
                field: 'applicationToolReceipts',
                bound: MAX_PLAN_APPLICATION_TOOL_RECEIPTS,
                items: receipts,
            },
            { label: 'capabilities', field: 'capabilities', bound: MAX_PLAN_CAPABILITIES, items: capabilities },
        ] as const)('round-trips a plan holding as many $label as its bound', ({ field, bound, items }) => {
            expect(bound).toBeGreaterThan(256);
            const state = sanitizeAgentRunState(withPlan(() => ({ [field]: items(bound) })));
            expect(state.runs[0]?.plan?.[field]).toHaveLength(bound);
            persistAgentRunState(state);
            expect(readAgentRunState().runs[0]?.plan?.[field]).toEqual(items(bound));
        });
        it.each([
            {
                label: 'verification receipts',
                field: 'applicationToolReceipts',
                bound: MAX_PLAN_APPLICATION_TOOL_RECEIPTS,
                items: receipts,
            },
            { label: 'capabilities', field: 'capabilities', bound: MAX_PLAN_CAPABILITIES, items: capabilities },
        ] as const)('refuses a plan holding one more of its $label than its bound', ({ field, bound, items }) => {
            const state = withPlan(() => ({ [field]: items(bound + 1) }));
            expect(sanitizeAgentRunState(state).runs).toHaveLength(0);
            expect(() => persistAgentRunState(state)).toThrow('outside the persistent schema bounds');
        });
    });

    it('keeps the owning run when legacy context evidence is discarded', () => {
        agentRunLifecycle.create({
            runId: 'legacy-context-run',
            request: 'Resume this run after an application update.',
            mode: 'plan',
            createdRevision: 'revision-1',
            createdAt: 1,
        });
        agentRunLifecycle.recordContextEvidence({
            runId: 'legacy-context-run',
            evidence: {
                schemaVersion: AGENT_CONTEXT_SCHEMA_VERSION,
                revision: 'revision-1',
                selection: { trackId: null, clipId: null, clipIds: [] },
                grants: null,
                budgets: null,
                included: {
                    receiptCount: 0,
                    capabilitySchemaCount: 0,
                    validationFailures: { total: 0, retained: 0, omitted: 0 },
                    measurementCount: 0,
                    trackCount: 0,
                },
                snapshot: {
                    identity: 'snapshot-1',
                    tempo: 120,
                    timeSignature: [4, 4],
                    masterGain: 1,
                    masterGainDb: 0,
                    selectedTrack: null,
                    selectableTargets: [],
                    automationLanes: [],
                    sections: [],
                    targetCount: 0,
                    truncated: false,
                },
                delta: { mode: 'full', baseRevision: null, currentRevision: 'revision-1' },
            },
        });
        const stored = readAgentRunState();
        const run = stored.runs[0];
        if (!run?.contextEvidence) {
            throw new Error('Expected the run to persist current context evidence');
        }

        const sanitized = sanitizeAgentRunState({
            ...stored,
            runs: [
                {
                    ...run,
                    contextEvidence: { ...run.contextEvidence, schemaVersion: 1 },
                },
            ],
        });

        expect(sanitized.runs).toHaveLength(1);
        expect(sanitized.runs[0]).toMatchObject({
            runId: 'legacy-context-run',
            request: 'Resume this run after an application update.',
            contextEvidence: null,
        });
    });

    it('persists point target ranges in root, plan, and decision scope records', () => {
        agentRunLifecycle.create({
            runId: 'point-target-run',
            request: 'Copy a single articulation onset.',
            mode: 'macro',
            createdRevision: 'revision-1',
            scope: pointTargetScope,
            grants,
            budgets: { limits: {}, consumed: {} },
            createdAt: 1,
        });
        agentRunLifecycle.recordPlan({
            runId: 'point-target-run',
            summary: 'Copy the selected articulation onset.',
            commandIds: ['copy-midi-articulations'],
            serializedBatchIdentity: 'batch-1',
            revision: 'revision-1',
            scope: pointTargetScope,
            grants,
            budgets: { limits: {}, consumed: {} },
            recordedAt: 2,
        });
        agentRunLifecycle.recordDecision({
            runId: 'point-target-run',
            decision: {
                decisionId: 'decision-1',
                capabilitySchemaIdentity: 'capability-1',
                proposalIdentity: 'proposal-1',
                budgets: { limits: {}, consumed: {} },
                revision: 'revision-1',
                scope: pointTargetScope,
                grants,
                alternatives: [],
                reason: 'The exact source and target notes are unambiguous.',
                selectedAlternativeId: null,
                resumeAttemptId: null,
            },
            recordedAt: 3,
        });

        const run = agentRunLifecycle.get('point-target-run');
        expect(run?.scope.targetRanges).toEqual([{ startBeat: 4, endBeat: 4 }]);
        expect(run?.plan?.scope.targetRanges).toEqual([{ startBeat: 4, endBeat: 4 }]);
        expect(run?.decision?.scope.targetRanges).toEqual([{ startBeat: 4, endBeat: 4 }]);
    });

    it('rejects point protected ranges and negative target ranges', () => {
        expect(() =>
            agentRunLifecycle.create({
                runId: 'point-protected-run',
                request: 'Reject a point protected range.',
                mode: 'macro',
                createdRevision: 'revision-1',
                scope: {
                    ...pointTargetScope,
                    protectedRanges: [{ startBeat: 4, endBeat: 4 }],
                },
                grants,
                budgets: { limits: {}, consumed: {} },
                createdAt: 1,
            })
        ).toThrow('the run cannot be written because reading it back would drop it');

        expect(() =>
            agentRunLifecycle.create({
                runId: 'negative-target-run',
                request: 'Reject a negative target range.',
                mode: 'macro',
                createdRevision: 'revision-1',
                scope: {
                    ...pointTargetScope,
                    targetRanges: [{ startBeat: -1, endBeat: 0 }],
                },
                grants,
                budgets: { limits: {}, consumed: {} },
                createdAt: 1,
            })
        ).toThrow('the run cannot be written because reading it back would drop it');
        expect(agentRunLifecycle.get('point-protected-run')).toBeNull();
        expect(agentRunLifecycle.get('negative-target-run')).toBeNull();
    });

    it('rejects malformed and duplicate prepared-stem recovery capsules', () => {
        const capsule = createPreparedStemRecoveryCapsule(0);
        const emptyState = { schemaVersion: 1, runs: [] };

        expect(
            sanitizeAgentRunState({
                ...emptyState,
                preparedStemImportRecoveryLedger: [capsule, capsule],
            })
        ).toEqual(emptyState);
        expect(
            sanitizeAgentRunState({
                ...emptyState,
                preparedStemImportRecoveryLedger: [
                    capsule,
                    {
                        ...createPreparedStemRecoveryCapsule(1),
                        resources: capsule.resources,
                    },
                ],
            })
        ).toEqual(emptyState);
        expect(
            sanitizeAgentRunState({
                ...emptyState,
                preparedStemImportRecoveryLedger: [
                    {
                        ...capsule,
                        status: 'manual-repair',
                        lastError: null,
                        manualRepairRequiredAt: null,
                    },
                ],
            })
        ).toEqual(emptyState);
    });

    it('refuses a new unresolved capsule instead of evicting recovery at capacity', () => {
        const admittedCapsules = Array.from({ length: 256 }, (_, index) => createPreparedStemRecoveryCapsule(index));
        const emptyState = { schemaVersion: 1, runs: [] };

        expect(
            sanitizeAgentRunState({
                ...emptyState,
                preparedStemImportRecoveryLedger: admittedCapsules,
            })
        ).toEqual({
            ...emptyState,
            preparedStemImportRecoveryLedger: admittedCapsules,
        });
        expect(
            sanitizeAgentRunState({
                ...emptyState,
                preparedStemImportRecoveryLedger: [
                    ...admittedCapsules,
                    createPreparedStemRecoveryCapsule(admittedCapsules.length),
                ],
            })
        ).toEqual(emptyState);

        persistAgentRunState({
            schemaVersion: 1,
            runs: [],
            preparedStemImportRecoveryLedger: admittedCapsules,
        });

        expect(() =>
            persistAgentRunState({
                ...readAgentRunState(),
                preparedStemImportRecoveryLedger: [
                    ...admittedCapsules,
                    createPreparedStemRecoveryCapsule(admittedCapsules.length),
                ],
            })
        ).toThrow('Agent run prepared-stem recovery ledger reached its persistent capacity');
        expect(readAgentRunState().preparedStemImportRecoveryLedger).toHaveLength(256);
        expect(readAgentRunState().preparedStemImportRecoveryLedger?.[0]).toEqual(admittedCapsules[0]);
    });

    it('anchors a stored run without an active-since field from the phase it was persisted in', () => {
        agentRunLifecycle.create({
            runId: 'stored-executing-run',
            request: 'Resume an executing run from storage.',
            mode: 'macro',
            createdRevision: 'revision-1',
            budgets: { limits: {}, consumed: {} },
            createdAt: 10,
        });
        agentRunLifecycle.transitionPhase({ runId: 'stored-executing-run', phase: 'planning', transitionedAt: 11 });
        agentRunLifecycle.transitionPhase({ runId: 'stored-executing-run', phase: 'executing', transitionedAt: 12 });
        agentRunLifecycle.create({
            runId: 'stored-parked-run',
            request: 'Resume a parked run from storage.',
            mode: 'macro',
            createdRevision: 'revision-1',
            budgets: { limits: {}, consumed: {} },
            createdAt: 20,
        });
        agentRunLifecycle.transitionPhase({ runId: 'stored-parked-run', phase: 'planning', transitionedAt: 21 });
        agentRunLifecycle.transitionPhase({
            runId: 'stored-parked-run',
            phase: 'waiting-for-approval',
            transitionedAt: 22,
        });

        const stored = readAgentRunState();
        const hydrated = sanitizeAgentRunState({
            ...stored,
            runs: stored.runs.map(({ activeSince: _absent, ...run }) => run),
        });

        expect(hydrated.runs).toEqual([
            expect.objectContaining({ runId: 'stored-executing-run', phase: 'executing', activeSince: 10 }),
            expect.objectContaining({ runId: 'stored-parked-run', phase: 'waiting-for-approval', activeSince: null }),
        ]);
        expect(hydrated.runs[0]?.activeSince).toBe(hydrated.runs[0]?.createdAt);
    });

    it('hydrates legacy reconcile pending-effect recoveries as manual non-actionable guidance', () => {
        agentRunLifecycle.create({
            runId: 'legacy-run',
            request: 'Recover a legacy pending external effect.',
            mode: 'macro',
            createdRevision: 'revision-1',
            scope: pointTargetScope,
            grants,
            budgets: { limits: {}, consumed: {} },
            createdAt: 1,
        });
        const legacyRecovery = {
            runId: 'legacy-run',
            checkpoint: 'durable',
            batchId: 'batch-legacy',
            effects: [
                {
                    commandId: 'command-add-device',
                    kind: 'external-effect',
                    operation: 'addDevice',
                    reason: 'Runtime graph follow-up remained pending.',
                    remediation: 'reconcile',
                    state: 'pending',
                },
            ],
            receiptIdentity: '1:legacy-run:batch-legacy:partially-committed',
            recovery: 'reconcile-batch',
            serializedBatch: 'serialized-batch',
            authority: commandBatchAuthority,
            lastError: null,
        } satisfies AgentRunPendingEffectRecovery;

        persistAgentRunState({
            ...readAgentRunState(),
            pendingEffectRecoveryLedger: [legacyRecovery],
        });

        const hydratedState = readAgentRunState();
        expect(hydratedState.pendingEffectRecoveryLedger?.[0]).toMatchObject({
            recovery: 'manual-repair',
            lastError: MISSING_EXACT_CHECKPOINT_RECOVERY_REASON,
        });
        expect(selectAgentRunPendingEffectRecoveries(hydratedState)).toEqual([
            expect.objectContaining({
                runId: 'legacy-run',
                batchId: 'batch-legacy',
                recovery: 'manual-repair',
                lastError: MISSING_EXACT_CHECKPOINT_RECOVERY_REASON,
                effects: legacyRecovery.effects,
            }),
        ]);
    });

    describe('readProviderUsage round-trip', () => {
        function buildRunWithValidProviderUsage(runId: string) {
            agentRunLifecycle.create({
                runId,
                request: 'set the tempo',
                mode: 'plan',
                createdRevision: null,
                requestedRoute: 'cloud',
            });
            agentRunLifecycle.recordProviderUsage({
                runId,
                usage: {
                    provider: 'anthropic',
                    model: 'model-1',
                    inputTokens: 10,
                    outputTokens: 5,
                    provenance: 'provider-reported',
                    strictToolSchemas: true,
                    cacheWriteInputTokens: 8,
                },
            });
            const state = readAgentRunState();
            expect(state.runs).toHaveLength(1);
            expect(state.runs[0]?.providerUsage[0]).toMatchObject({
                strictToolSchemas: true,
                cacheWriteInputTokens: 8,
            });
            return state;
        }

        /** Corrupts the one field under test on the persisted-shape clone, off the store's own valid state, never a hand-built fixture. */
        function corruptFirstRunProviderUsageField(
            state: ReturnType<typeof readAgentRunState>,
            key: string,
            value: unknown
        ) {
            const clone = structuredClone(state) as unknown as {
                runs: Array<{ providerUsage: Array<Record<string, unknown>> }>;
            };
            const usage = clone.runs[0]?.providerUsage[0];
            if (usage === undefined) {
                throw new Error('Expected a provider-usage entry to corrupt');
            }
            usage[key] = value;
            return clone;
        }

        it('drops the whole run when a provider-usage entry carries a non-boolean strictToolSchemas', () => {
            const validState = buildRunWithValidProviderUsage('usage-run-strict');

            const corrupted = corruptFirstRunProviderUsageField(validState, 'strictToolSchemas', 'yes');

            expect(sanitizeAgentRunState(corrupted).runs).toHaveLength(0);
        });

        it('drops the whole run when a provider-usage entry carries a malformed cacheWriteInputTokens', () => {
            const validState = buildRunWithValidProviderUsage('usage-run-cache-write');

            const corrupted = corruptFirstRunProviderUsageField(validState, 'cacheWriteInputTokens', -1);

            expect(sanitizeAgentRunState(corrupted).runs).toHaveLength(0);
        });
    });
});
