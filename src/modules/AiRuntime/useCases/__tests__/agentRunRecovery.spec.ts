import { parse, stringify } from 'superjson';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readPersistedAgentRunText } from '../../__tests__/readPersistedAgentRunText';
import { MAX_COLLECTION_LENGTH } from '../../models/AgentRunPlanBounds';
import { MISSING_EXACT_CHECKPOINT_RECOVERY_REASON } from '../../models/GetPendingEffectRecoveryPolicy';
import { readAgentRunState, sanitizeAgentRunState } from '../../stores/agentRunStore';
import { selectAgentRunPendingEffectRecoveries } from '../../stores/selectAgentRunPendingEffectRecoveries';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { recoverInterruptedAgentRuns } from '../agentRunRecovery';
import { agentRunWorkLease } from '../agentRunWorkLease';
import { createAgentSagaStep } from '../createAgentSagaStep';
import { recoverAgentRunPendingEffects } from '../recoverAgentRunPendingEffects';
import { recoverRetainedSectionRenderEffects } from '../recoverRetainedSectionRenderEffects';

const commandRecoveryMocks = vi.hoisted(() => ({
    executeVersionedCommandBatchEnvelope: vi.fn(),
    getVersionedCommandBatchIdempotentReplay: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
    executeVersionedCommandBatchEnvelope: commandRecoveryMocks.executeVersionedCommandBatchEnvelope,
    getVersionedCommandBatchIdempotentReplay: commandRecoveryMocks.getVersionedCommandBatchIdempotentReplay,
}));

const {
    clear: clearAgentRuns,
    create: createAgentRun,
    get: getAgentRun,
    recordArtifact: recordAgentRunArtifact,
    recordBatch: recordAgentRunBatch,
    recordCommittedWork: recordAgentRunCommittedWork,
    recordPlan: recordAgentRunPlan,
    recordProviderUsage: recordAgentRunProviderUsage,
    registerTemporaryAsset: registerAgentRunTemporaryAsset,
} = agentRunLifecycle;
const { claim: claimAgentRunWorkLease } = agentRunWorkLease;

function createContinuationAuthority() {
    return {
        projectId: 'project-runtime-recovery',
        baseRevision: 'heads-runtime-base',
        scope: {
            targetIds: ['track-runtime'],
            targetRanges: [{ startBeat: 8, endBeat: 8 }],
            protectedTargetIds: ['master'],
            protectedRanges: [],
        },
        grants: {
            allowedOperationPrefixes: ['setTrackGain'],
            create: false,
            delete: false,
            routing: false,
            tempo: false,
            master: false,
            file: false,
            audioUpload: false,
            remoteGeneration: false,
            autoCommit: true,
        },
        budgets: {
            maxCommands: 2,
            maxCreatedTracks: 0,
            maxDeletedObjects: 0,
            maxAffectedTracks: 1,
            maxAffectedClips: 0,
            maxAutomationPoints: 0,
            maxImportedAssets: 0,
            maxRenderJobs: 0,
        },
    };
}

type RecoveryPendingEffect = {
    commandId: string;
    operation: string;
    reason: string;
    state: 'pending';
} & (
    | { kind: 'runtime-graph'; remediation: 'retry' | 'repair' }
    | { kind: 'external-effect'; remediation: 'reconcile' | 'manual-repair' }
);

function createPendingEffectRecoveryReceipt(input: {
    batchId: string;
    pendingEffects: readonly RecoveryPendingEffect[];
    outcome: 'partially-committed' | 'committed';
    runId?: string;
}) {
    return {
        schemaVersion: 1,
        runId: input.runId ?? 'run-persisted-runtime-effects',
        batchId: input.batchId,
        outcome: input.outcome,
        pendingEffects: input.outcome === 'partially-committed' ? [...input.pendingEffects] : [],
    };
}

function storedAgentRunKeys(): string[] {
    return Array.from({ length: window.localStorage.length }, (_, index) => window.localStorage.key(index) ?? '')
        .filter((key) => key.startsWith('sourdaw-agent-runs'))
        .sort();
}

describe('agent run recovery', () => {
    beforeEach(() => {
        commandRecoveryMocks.executeVersionedCommandBatchEnvelope.mockReset();
        commandRecoveryMocks.getVersionedCommandBatchIdempotentReplay.mockReset();
        clearAgentRuns();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('persists a schema-versioned run and pauses orphaned work without losing committed truth', async () => {
        createAgentRun({
            runId: 'run-recovery',
            request: 'Render the comparison, analyze it, then apply the chosen mix.',
            mode: 'macro',
            createdRevision: 'heads-a',
            requestedRoute: 'auto',
            createdAt: 100,
        });
        recordAgentRunPlan({
            runId: 'run-recovery',
            summary: 'Render, analyze, then apply one command batch.',
            commandIds: ['command-1'],
            serializedBatchIdentity: 'batch-sha-1',
            revision: 'heads-a',
            scope: {
                targetIds: ['track-1'],
                targetRanges: [{ startBeat: 16, endBeat: 32 }],
                protectedTargetIds: ['master'],
                protectedRanges: [],
            },
            grants: {
                allowedOperationPrefixes: ['setTrackGain'],
                create: false,
                delete: false,
                routing: false,
                tempo: false,
                master: false,
                file: false,
                audioUpload: false,
                remoteGeneration: false,
                autoCommit: false,
            },
            budgets: { limits: { maxCommands: 1, maxRenderJobs: 1 }, consumed: { commands: 1 } },
            recordedAt: 105,
        });
        recordAgentRunBatch({
            runId: 'run-recovery',
            batch: {
                batchId: 'batch-1',
                commandIds: ['command-1'],
                status: 'executing',
                receiptIdentity: null,
            },
            recordedAt: 106,
        });
        recordAgentRunArtifact({
            runId: 'run-recovery',
            kind: 'render',
            artifact: { artifactId: 'render-1', workId: 'render-work', status: 'completed', summary: 'Chorus WAV' },
            recordedAt: 107,
        });
        recordAgentRunArtifact({
            runId: 'run-recovery',
            kind: 'analysis',
            artifact: { artifactId: 'analysis-1', workId: 'analysis-1', status: 'pending', summary: null },
            recordedAt: 108,
        });
        recordAgentRunProviderUsage({
            runId: 'run-recovery',
            usage: {
                provider: 'webllm',
                model: 'local-model',
                inputTokens: null,
                outputTokens: null,
                cachedInputTokens: null,
                provenance: 'unavailable',
                routeId: 'webllm:webllm:local-model',
                executor: 'webllm',
                fallbackReason: null,
                disclosure: {
                    requestId: 'request-recovery',
                    categories: ['prompt-text', 'project-context'],
                    retention: {
                        applicationState: 'unknown',
                        abuseMonitoring: 'unknown',
                        promptCache: 'unknown',
                        safetyLegalException: 'unknown',
                        unknown: 'unknown',
                    },
                },
            },
            recordedAt: 109,
        });
        recordAgentRunCommittedWork({
            runId: 'run-recovery',
            workId: 'batch-committed',
            receiptIdentity: 'receipt-committed',
            revertGroupId: 'undo-group-1',
            renderJobIds: ['render-from-receipt'],
            analysisIds: ['analysis-from-receipt'],
            completesRun: false,
            committedAt: 110,
        });
        registerAgentRunTemporaryAsset({
            runId: 'run-recovery',
            assetId: 'render-preview.wav',
            kind: 'render',
            cleanupOwner: 'render-worker',
            createdAt: 120,
        });
        expect(
            claimAgentRunWorkLease({
                runId: 'run-recovery',
                workId: 'analysis-1',
                ownerKind: 'analysis',
                cleanupOwner: 'analysis-worker',
                idempotencyKey: 'analysis-key',
                receiptIdentity: 'analysis-receipt',
                idempotent: true,
                retriable: true,
                claimedAt: 130,
            }).status
        ).toBe('claimed');

        const recovered = await recoverInterruptedAgentRuns({ recoveredAt: 200 });

        expect(recovered).toEqual({ recoveredRunIds: ['run-recovery'] });
        expect(getAgentRun('run-recovery')).toMatchObject({
            schemaVersion: 1,
            phase: 'paused',
            revisions: { created: 'heads-a', planned: 'heads-a' },
            scope: { targetIds: ['track-1'], protectedTargetIds: ['master'] },
            grants: { allowedOperationPrefixes: ['setTrackGain'] },
            budgets: { limits: { maxCommands: 1, maxRenderJobs: 1 }, consumed: { commands: 1 } },
            plan: { commandIds: ['command-1'], serializedBatchIdentity: 'batch-sha-1' },
            batches: [{ batchId: 'batch-1', status: 'executing' }],
            renders: [
                { artifactId: 'render-1', status: 'completed' },
                { artifactId: 'render-from-receipt', workId: 'batch-committed', status: 'completed' },
            ],
            analyses: [
                { artifactId: 'analysis-1', status: 'pending' },
                { artifactId: 'analysis-from-receipt', workId: 'batch-committed', status: 'completed' },
            ],
            modelRoute: {
                requestedRoute: 'auto',
                selectedRouteId: 'webllm:webllm:local-model',
            },
            providerUsage: [
                {
                    attempt: 1,
                    provider: 'webllm',
                    provenance: 'unavailable',
                    routeId: 'webllm:webllm:local-model',
                    disclosure: {
                        requestId: 'request-recovery',
                        categories: ['prompt-text', 'project-context'],
                        retention: {
                            applicationState: 'unknown',
                            abuseMonitoring: 'unknown',
                            promptCache: 'unknown',
                            safetyLegalException: 'unknown',
                            unknown: 'unknown',
                        },
                    },
                },
            ],
            committedWork: [
                {
                    workId: 'batch-committed',
                    receiptIdentity: 'receipt-committed',
                    revertGroupId: 'undo-group-1',
                },
            ],
            manualResume: {
                required: true,
                reason: 'The application restarted before this run finished. Its exact continuation is unavailable; start a new run from the retained request and receipts.',
                workIds: ['analysis-1'],
            },
            temporaryAssets: [
                {
                    assetId: 'render-preview.wav',
                    cleanupOwner: 'render-worker',
                    status: 'cleanup-pending',
                },
            ],
            workLeases: [
                {
                    runId: 'run-recovery',
                    workId: 'analysis-1',
                    ownerKind: 'analysis',
                    cleanupOwner: 'analysis-worker',
                    idempotencyKey: 'analysis-key',
                    receiptIdentity: 'analysis-receipt',
                    terminalState: 'orphaned',
                },
            ],
        });

        const stored = readPersistedAgentRunText();
        expect(stored).toContain('"schemaVersion":1');
        expect(stored).toContain('run-recovery');
        expect(stored).toContain('webllm:webllm:local-model');

        vi.resetModules();
        const { agentRunStore: hydratedAgentRunStore } = await import('../../stores/agentRunStore');
        expect(hydratedAgentRunStore.value?.runs[0]?.providerUsage[0]?.cachedInputTokens).toBeNull();
        expect(hydratedAgentRunStore.value?.runs[0]?.providerUsage[0]?.disclosure).toEqual({
            requestId: 'request-recovery',
            categories: ['prompt-text', 'project-context'],
            retention: {
                applicationState: 'unknown',
                abuseMonitoring: 'unknown',
                promptCache: 'unknown',
                safetyLegalException: 'unknown',
                unknown: 'unknown',
            },
        });
    });

    it('supersedes an artifact of the same identity in place and appends only a new identity', () => {
        createAgentRun({
            runId: 'run-artifact-identity',
            request: 'Render two sections and analyze them.',
            mode: 'macro',
            createdRevision: 'heads-a',
            createdAt: 100,
        });
        const record = (kind: 'render' | 'analysis', artifactId: string, status: 'pending' | 'completed') => {
            recordAgentRunArtifact({
                runId: 'run-artifact-identity',
                kind,
                artifact: {
                    artifactId,
                    workId: 'work-1',
                    status,
                    summary: status === 'completed' ? 'content-address-1' : null,
                },
            });
        };

        record('render', 'render-1', 'pending');
        record('render', 'render-2', 'pending');
        record('render', 'render-1', 'completed');
        record('analysis', 'analysis-1', 'pending');
        record('analysis', 'analysis-2', 'pending');

        expect(getAgentRun('run-artifact-identity')?.renders).toEqual([
            { artifactId: 'render-1', workId: 'work-1', status: 'completed', summary: 'content-address-1' },
            { artifactId: 'render-2', workId: 'work-1', status: 'pending', summary: null },
        ]);
        expect(getAgentRun('run-artifact-identity')?.analyses).toEqual([
            { artifactId: 'analysis-1', workId: 'work-1', status: 'pending', summary: null },
            { artifactId: 'analysis-2', workId: 'work-1', status: 'pending', summary: null },
        ]);
    });

    it('leaves terminal runs unchanged during restart recovery', async () => {
        createAgentRun({
            runId: 'run-complete',
            request: 'Explain the bridge.',
            mode: 'explain',
            createdRevision: 'heads-a',
            createdAt: 100,
        });
        recordAgentRunCommittedWork({
            runId: 'run-complete',
            workId: 'response',
            receiptIdentity: 'response-receipt',
            committedAt: 110,
        });

        await expect(recoverInterruptedAgentRuns({ recoveredAt: 200 })).resolves.toEqual({ recoveredRunIds: [] });
        expect(getAgentRun('run-complete')?.phase).toBe('completed');
    });

    it('rejects cross-kind pending-effect remediations during hydration', () => {
        createAgentRun({
            runId: 'run-invalid-effect-kind',
            request: 'Reject a pending effect whose remediation belongs to another effect kind.',
            mode: 'apply',
            createdRevision: 'heads-invalid-effect-kind',
            createdAt: 100,
        });
        agentRunLifecycle.recordPendingEffectContinuation({
            runId: 'run-invalid-effect-kind',
            continuation: {
                authority: createContinuationAuthority(),
                batchId: 'batch-invalid-effect-kind',
                effects: [
                    {
                        commandId: 'command-invalid-effect-kind',
                        kind: 'runtime-graph',
                        operation: 'setTrackGain',
                        reason: 'runtime graph revision is stale',
                        remediation: 'retry',
                        state: 'pending',
                    },
                ],
                lastError: null,
                receiptIdentity: '1:run-invalid-effect-kind:batch-invalid-effect-kind:partially-committed',
                recovery: 'reconcile-batch',
                serializedBatch: '{"batch":"invalid-effect-kind"}',
            },
            recordedAt: 101,
        });

        const persistedState = readAgentRunState();
        const persistedRun = persistedState.runs[0];
        const continuation = persistedRun?.pendingEffectContinuations[0];
        const effect = continuation?.effects[0];
        if (persistedRun === undefined || continuation === undefined || effect === undefined) {
            throw new Error('Expected the persisted AgentRun fixture to contain its pending effect continuation');
        }
        const crossKindState: unknown = {
            ...persistedState,
            runs: [
                {
                    ...persistedRun,
                    pendingEffectContinuations: [
                        {
                            ...continuation,
                            effects: [{ ...effect, kind: 'runtime-graph', remediation: 'manual-repair' }],
                            recovery: 'manual-repair',
                        },
                    ],
                },
            ],
        };

        expect(sanitizeAgentRunState(crossKindState)).toEqual({
            schemaVersion: persistedState.schemaVersion,
            runs: [],
            pendingEffectRecoveryLedger: persistedState.pendingEffectRecoveryLedger,
        });
    });

    it('keeps an unresolved recovery capsule after ordinary run history evicts its owner', async () => {
        createAgentRun({
            runId: 'run-retained-recovery',
            request: 'Repair the retained runtime graph.',
            mode: 'apply',
            createdRevision: 'heads-retained',
            createdAt: 1,
        });
        const pendingEffect = {
            commandId: 'command-retained-recovery',
            kind: 'runtime-graph' as const,
            operation: 'setTrackGain',
            reason: 'runtime graph repair interrupted',
            remediation: 'repair' as const,
            state: 'pending' as const,
        };
        agentRunLifecycle.recordPendingEffectContinuation({
            runId: 'run-retained-recovery',
            continuation: {
                authority: createContinuationAuthority(),
                batchId: 'batch-retained-recovery',
                effects: [pendingEffect],
                lastError: null,
                receiptIdentity: '1:run-retained-recovery:batch-retained-recovery:partially-committed',
                recovery: 'reconcile-batch',
                serializedBatch: '{"batch":"retained-recovery"}',
            },
            recordedAt: 2,
        });
        for (let index = 0; index < 50; index += 1) {
            createAgentRun({
                runId: `run-history-${String(index)}`,
                request: `Ordinary retained history ${String(index)}`,
                mode: 'plan',
                createdRevision: `heads-history-${String(index)}`,
                createdAt: 10 + index,
            });
        }
        expect(getAgentRun('run-retained-recovery')).toBeNull();
        commandRecoveryMocks.getVersionedCommandBatchIdempotentReplay.mockResolvedValue({
            schemaVersion: 1,
            runId: 'run-retained-recovery',
            batchId: 'batch-retained-recovery',
            outcome: 'committed',
            pendingEffects: [],
        });

        await expect(
            recoverAgentRunPendingEffects({
                runId: 'run-retained-recovery',
                batchId: 'batch-retained-recovery',
            })
        ).resolves.toEqual({ status: 'recovered' });
        expect(commandRecoveryMocks.getVersionedCommandBatchIdempotentReplay).toHaveBeenCalledWith({
            authority: createContinuationAuthority(),
            serialized: '{"batch":"retained-recovery"}',
        });
    });

    it('prunes a prepared capsule when project truth proves its checkpoint never committed', async () => {
        createAgentRun({
            runId: 'run-aborted-recovery',
            request: 'Do not retain recovery for an aborted project write.',
            mode: 'apply',
            createdRevision: 'heads-aborted',
            createdAt: 1,
        });
        agentRunLifecycle.preparePendingEffectContinuation({
            runId: 'run-aborted-recovery',
            continuation: {
                authority: createContinuationAuthority(),
                batchId: 'batch-aborted-recovery',
                effects: [
                    {
                        commandId: 'command-aborted-recovery',
                        kind: 'runtime-graph',
                        operation: 'setTrackGain',
                        reason: 'runtime graph repair interrupted',
                        remediation: 'repair',
                        state: 'pending',
                    },
                ],
                lastError: null,
                receiptIdentity: '1:run-aborted-recovery:batch-aborted-recovery:partially-committed',
                recovery: 'reconcile-batch',
                serializedBatch: '{"batch":"aborted-recovery"}',
            },
        });
        commandRecoveryMocks.getVersionedCommandBatchIdempotentReplay.mockResolvedValue(null);

        await expect(
            recoverAgentRunPendingEffects({
                runId: 'run-aborted-recovery',
                batchId: 'batch-aborted-recovery',
            })
        ).resolves.toEqual({
            status: 'failed',
            reason: 'The durable project checkpoint for this pending-effect continuation is unavailable.',
        });
        expect(readAgentRunState().pendingEffectRecoveryLedger).toBeUndefined();
    });

    it('hydrates generic-only, mixed, and manual pending-effect continuations after restart', async () => {
        createAgentRun({
            runId: 'run-persisted-runtime-effects',
            request: 'Recover the persisted runtime follow-up effects.',
            mode: 'apply',
            createdRevision: 'heads-runtime-base',
            createdAt: 100,
        });
        agentRunLifecycle.transitionPhase({
            runId: 'run-persisted-runtime-effects',
            phase: 'planning',
            revision: 'heads-runtime-base',
            transitionedAt: 101,
        });
        agentRunLifecycle.transitionPhase({
            runId: 'run-persisted-runtime-effects',
            phase: 'executing',
            revision: 'heads-runtime-base',
            transitionedAt: 102,
        });

        const continuationAuthority = createContinuationAuthority();
        const continuations = [
            {
                batchId: 'batch-generic-effect',
                effects: [
                    {
                        commandId: 'command-generic-effect',
                        kind: 'external-effect' as const,
                        operation: 'setTrackGain',
                        reason: 'publication queue unavailable',
                        remediation: 'reconcile' as const,
                        state: 'pending' as const,
                    },
                ],
                recovery: 'reconcile-batch' as const,
                serializedBatch: '{"batch":"generic-effect"}',
            },
            {
                batchId: 'batch-mixed-effects',
                effects: [
                    {
                        commandId: 'command-repair-runtime',
                        kind: 'runtime-graph' as const,
                        operation: 'setTrackGain',
                        reason: 'runtime graph revision is stale',
                        remediation: 'repair' as const,
                        state: 'pending' as const,
                    },
                    {
                        commandId: 'command-reconcile-generic',
                        kind: 'external-effect' as const,
                        operation: 'renderProjectSections',
                        reason: 'publication queue unavailable',
                        remediation: 'reconcile' as const,
                        state: 'pending' as const,
                    },
                ],
                recovery: 'reconcile-batch' as const,
                serializedBatch: '{"batch":"mixed-effects"}',
            },
            {
                batchId: 'batch-manual-effect',
                effects: [
                    {
                        commandId: 'command-manual-effect',
                        kind: 'external-effect' as const,
                        operation: 'renderProjectSections',
                        reason: 'the external renderer cannot prove an exact retry',
                        remediation: 'manual-repair' as const,
                        state: 'pending' as const,
                    },
                ],
                recovery: 'manual-repair' as const,
                serializedBatch: '{"batch":"manual-effect"}',
            },
        ];
        for (const [index, continuation] of continuations.entries()) {
            const partialReceiptIdentity = `1:run-persisted-runtime-effects:${continuation.batchId}:partially-committed`;
            agentRunLifecycle.recordBatch({
                runId: 'run-persisted-runtime-effects',
                batch: {
                    batchId: continuation.batchId,
                    commandIds: continuation.effects.map(({ commandId }) => commandId),
                    status: 'committed',
                    receiptIdentity: partialReceiptIdentity,
                },
                recordedAt: 105 + index,
            });
            agentRunLifecycle.recordCommittedWork({
                runId: 'run-persisted-runtime-effects',
                workId: continuation.batchId,
                receiptIdentity: partialReceiptIdentity,
                completesRun: false,
                committedAt: 106 + index,
            });
            for (const [effectIndex, effect] of continuation.effects.entries()) {
                agentRunLifecycle.recordSagaStep({
                    runId: 'run-persisted-runtime-effects',
                    step: createAgentSagaStep({
                        stepId: `effect:${continuation.batchId}:${effect.commandId}`,
                        order: index * 2 + effectIndex,
                        owner: 'external-effect',
                        workId: continuation.batchId,
                        receiptIdentity: partialReceiptIdentity,
                        state: 'external-pending',
                        relatedArtifactIds: [],
                        updatedAt: 110 + index,
                        compensationAvailable: false,
                    }),
                });
            }
            agentRunLifecycle.recordPendingEffectContinuation({
                runId: 'run-persisted-runtime-effects',
                continuation: {
                    authority: structuredClone(continuationAuthority),
                    batchId: continuation.batchId,
                    effects: structuredClone(continuation.effects),
                    lastError: null,
                    recovery: continuation.recovery,
                    receiptIdentity: partialReceiptIdentity,
                    serializedBatch: continuation.serializedBatch,
                },
                recordedAt: 120 + index,
            });
        }
        agentRunLifecycle.requirePendingEffectManualRepair({
            runId: 'run-persisted-runtime-effects',
            batchId: 'batch-manual-effect',
            reason: 'The retained render requires manual review.',
            requiredAt: 130,
        });

        const persistedBytes = readPersistedAgentRunText();
        expect(persistedBytes).toContain('"pendingEffectContinuations"');
        expect(persistedBytes).toContain('"kind":"external-effect"');
        expect(persistedBytes).toContain('"kind":"runtime-graph"');
        expect(persistedBytes).toContain('"recovery":"manual-repair"');
        expect(persistedBytes).toContain(MISSING_EXACT_CHECKPOINT_RECOVERY_REASON);
        expect(persistedBytes).toContain('"startBeat":8');
        expect(persistedBytes).toContain('"endBeat":8');

        vi.resetModules();

        const replayBySerializedBatch = new Map(
            continuations.map((continuation) => [
                continuation.serializedBatch,
                createPendingEffectRecoveryReceipt({
                    batchId: continuation.batchId,
                    pendingEffects: continuation.effects,
                    outcome: 'partially-committed',
                }),
            ])
        );
        commandRecoveryMocks.getVersionedCommandBatchIdempotentReplay.mockImplementation(
            async ({ serialized }: { serialized: string }) => replayBySerializedBatch.get(serialized) ?? null
        );
        commandRecoveryMocks.executeVersionedCommandBatchEnvelope.mockImplementation(
            async ({ serialized }: { serialized: string }) => {
                const pendingReceipt = replayBySerializedBatch.get(serialized);
                if (pendingReceipt === undefined) {
                    return { status: 'rejected' as const, reason: 'unknown test batch', actions: [] };
                }
                return {
                    status: 'idempotent-replay' as const,
                    actions: [],
                    receipt: createPendingEffectRecoveryReceipt({
                        batchId: pendingReceipt.batchId,
                        pendingEffects: [],
                        outcome: 'committed',
                    }),
                };
            }
        );

        const { agentRunLifecycle: hydratedAgentRunLifecycle } = await import('../agentRunLifecycle');
        const { recoverInterruptedAgentRuns: recoverHydratedAgentRuns } = await import('../agentRunRecovery');
        const { recoverAgentRunPendingEffects } = await import('../recoverAgentRunPendingEffects');

        await expect(recoverHydratedAgentRuns({ recoveredAt: 200 })).resolves.toEqual({
            recoveredRunIds: ['run-persisted-runtime-effects'],
        });
        expect(hydratedAgentRunLifecycle.get('run-persisted-runtime-effects')).toMatchObject({
            phase: 'partially-completed',
            manualResume: { required: false, workIds: [] },
            pendingEffectContinuations: [
                {
                    batchId: 'batch-generic-effect',
                    effects: [expect.objectContaining({ kind: 'external-effect', remediation: 'reconcile' })],
                    recovery: 'manual-repair',
                    serializedBatch: '{"batch":"generic-effect"}',
                    authority: {
                        projectId: 'project-runtime-recovery',
                        scope: { targetRanges: [{ startBeat: 8, endBeat: 8 }] },
                        budgets: { maxCommands: 2, maxAffectedTracks: 1 },
                    },
                    lastError: MISSING_EXACT_CHECKPOINT_RECOVERY_REASON,
                },
                {
                    batchId: 'batch-mixed-effects',
                    effects: [
                        expect.objectContaining({ kind: 'runtime-graph', remediation: 'repair' }),
                        expect.objectContaining({ kind: 'external-effect', remediation: 'reconcile' }),
                    ],
                    recovery: 'manual-repair',
                    serializedBatch: '{"batch":"mixed-effects"}',
                    lastError:
                        'Generic pending-effect recovery cannot execute receipt-bound section renders. The original confirmation is required and may be unavailable after reload.',
                },
                {
                    batchId: 'batch-manual-effect',
                    effects: [expect.objectContaining({ kind: 'external-effect', remediation: 'manual-repair' })],
                    recovery: 'manual-repair',
                    serializedBatch: '{"batch":"manual-effect"}',
                    lastError: 'The retained render requires manual review.',
                },
            ],
            batches: expect.arrayContaining([
                expect.objectContaining({
                    batchId: 'batch-generic-effect',
                    status: 'committed',
                    receiptIdentity: '1:run-persisted-runtime-effects:batch-generic-effect:partially-committed',
                }),
                expect.objectContaining({
                    batchId: 'batch-mixed-effects',
                    status: 'committed',
                    receiptIdentity: '1:run-persisted-runtime-effects:batch-mixed-effects:partially-committed',
                }),
                expect.objectContaining({
                    batchId: 'batch-manual-effect',
                    receiptIdentity: '1:run-persisted-runtime-effects:batch-manual-effect:partially-committed',
                }),
            ]),
            receipts: expect.arrayContaining([
                expect.objectContaining({
                    workId: 'batch-generic-effect',
                    receiptIdentity: '1:run-persisted-runtime-effects:batch-generic-effect:partially-committed',
                }),
                expect.objectContaining({
                    workId: 'batch-mixed-effects',
                    receiptIdentity: '1:run-persisted-runtime-effects:batch-mixed-effects:partially-committed',
                }),
                expect.objectContaining({
                    workId: 'batch-manual-effect',
                    receiptIdentity: '1:run-persisted-runtime-effects:batch-manual-effect:partially-committed',
                }),
            ]),
            committedWork: expect.arrayContaining([
                expect.objectContaining({
                    workId: 'batch-generic-effect',
                    receiptIdentity: '1:run-persisted-runtime-effects:batch-generic-effect:partially-committed',
                }),
                expect.objectContaining({
                    workId: 'batch-mixed-effects',
                    receiptIdentity: '1:run-persisted-runtime-effects:batch-mixed-effects:partially-committed',
                }),
                expect.objectContaining({
                    workId: 'batch-manual-effect',
                    receiptIdentity: '1:run-persisted-runtime-effects:batch-manual-effect:partially-committed',
                }),
            ]),
            saga: {
                steps: expect.arrayContaining([
                    expect.objectContaining({ workId: 'batch-generic-effect', state: 'external-pending' }),
                    expect.objectContaining({ workId: 'batch-mixed-effects', state: 'external-pending' }),
                    expect.objectContaining({ workId: 'batch-manual-effect', state: 'manual-repair', updatedAt: 130 }),
                ]),
            },
        });

        await expect(
            recoverAgentRunPendingEffects({
                runId: 'run-persisted-runtime-effects',
                batchId: 'batch-generic-effect',
            })
        ).resolves.toEqual({ status: 'failed', reason: MISSING_EXACT_CHECKPOINT_RECOVERY_REASON });
        await expect(
            recoverAgentRunPendingEffects({
                runId: 'run-persisted-runtime-effects',
                batchId: 'batch-mixed-effects',
            })
        ).resolves.toEqual({
            status: 'failed',
            reason: 'Generic pending-effect recovery cannot execute receipt-bound section renders. The original confirmation is required and may be unavailable after reload.',
        });
        await expect(
            recoverAgentRunPendingEffects({
                runId: 'run-persisted-runtime-effects',
                batchId: 'batch-manual-effect',
            })
        ).resolves.toEqual({
            status: 'failed',
            reason: 'Generic pending-effect recovery cannot execute receipt-bound section renders. The original confirmation is required and may be unavailable after reload.',
        });

        expect(commandRecoveryMocks.getVersionedCommandBatchIdempotentReplay).toHaveBeenCalledTimes(3);
        expect(commandRecoveryMocks.executeVersionedCommandBatchEnvelope).not.toHaveBeenCalled();
        expect(hydratedAgentRunLifecycle.get('run-persisted-runtime-effects')).toMatchObject({
            phase: 'partially-completed',
            manualResume: { required: false, workIds: [] },
            pendingEffectContinuations: [
                {
                    batchId: 'batch-generic-effect',
                    recovery: 'manual-repair',
                    lastError: MISSING_EXACT_CHECKPOINT_RECOVERY_REASON,
                    effects: [expect.objectContaining({ kind: 'external-effect', remediation: 'reconcile' })],
                },
                {
                    batchId: 'batch-mixed-effects',
                    recovery: 'manual-repair',
                    lastError:
                        'Generic pending-effect recovery cannot execute receipt-bound section renders. The original confirmation is required and may be unavailable after reload.',
                    effects: [
                        expect.objectContaining({ kind: 'runtime-graph', remediation: 'repair' }),
                        expect.objectContaining({
                            kind: 'external-effect',
                            operation: 'renderProjectSections',
                            remediation: 'manual-repair',
                        }),
                    ],
                },
                {
                    batchId: 'batch-manual-effect',
                    recovery: 'manual-repair',
                    lastError:
                        'Generic pending-effect recovery cannot execute receipt-bound section renders. The original confirmation is required and may be unavailable after reload.',
                },
            ],
            batches: expect.arrayContaining([
                expect.objectContaining({
                    batchId: 'batch-generic-effect',
                    receiptIdentity: '1:run-persisted-runtime-effects:batch-generic-effect:partially-committed',
                }),
                expect.objectContaining({
                    batchId: 'batch-mixed-effects',
                    receiptIdentity: '1:run-persisted-runtime-effects:batch-mixed-effects:partially-committed',
                }),
                expect.objectContaining({
                    batchId: 'batch-manual-effect',
                    receiptIdentity: '1:run-persisted-runtime-effects:batch-manual-effect:partially-committed',
                }),
            ]),
            receipts: expect.arrayContaining([
                expect.objectContaining({
                    workId: 'batch-generic-effect',
                    receiptIdentity: '1:run-persisted-runtime-effects:batch-generic-effect:partially-committed',
                }),
                expect.objectContaining({
                    workId: 'batch-mixed-effects',
                    receiptIdentity: '1:run-persisted-runtime-effects:batch-mixed-effects:partially-committed',
                }),
                expect.objectContaining({
                    workId: 'batch-manual-effect',
                    receiptIdentity: '1:run-persisted-runtime-effects:batch-manual-effect:partially-committed',
                }),
            ]),
            committedWork: expect.arrayContaining([
                expect.objectContaining({
                    workId: 'batch-generic-effect',
                    receiptIdentity: '1:run-persisted-runtime-effects:batch-generic-effect:partially-committed',
                }),
                expect.objectContaining({
                    workId: 'batch-mixed-effects',
                    receiptIdentity: '1:run-persisted-runtime-effects:batch-mixed-effects:partially-committed',
                }),
                expect.objectContaining({
                    workId: 'batch-manual-effect',
                    receiptIdentity: '1:run-persisted-runtime-effects:batch-manual-effect:partially-committed',
                }),
            ]),
            saga: {
                steps: expect.arrayContaining([
                    expect.objectContaining({
                        workId: 'batch-generic-effect',
                        receiptIdentity: '1:run-persisted-runtime-effects:batch-generic-effect:partially-committed',
                        state: 'manual-repair',
                    }),
                    expect.objectContaining({
                        workId: 'batch-mixed-effects',
                        receiptIdentity: '1:run-persisted-runtime-effects:batch-mixed-effects:partially-committed',
                        state: 'manual-repair',
                    }),
                    expect.objectContaining({
                        workId: 'batch-manual-effect',
                        state: 'manual-repair',
                    }),
                ]),
            },
        });
    });

    it('never executes a mixed continuation when any durable effect requires manual repair', async () => {
        createAgentRun({
            runId: 'run-mixed-manual-effects',
            request: 'Retain warned render and unrelated external recovery.',
            mode: 'macro',
            createdRevision: 'heads-mixed-manual',
            createdAt: 1,
        });
        const pendingEffects = [
            {
                commandId: 'command-warned-render',
                kind: 'external-effect' as const,
                operation: 'renderProjectSections',
                reason: 'tail truncated',
                remediation: 'manual-repair' as const,
                state: 'pending' as const,
            },
            {
                commandId: 'command-unrelated-effect',
                kind: 'external-effect' as const,
                operation: 'setTrackGain',
                reason: 'publication pending',
                remediation: 'reconcile' as const,
                state: 'pending' as const,
            },
        ];
        agentRunLifecycle.recordPendingEffectContinuation({
            runId: 'run-mixed-manual-effects',
            continuation: {
                authority: createContinuationAuthority(),
                batchId: 'batch-mixed-manual-effects',
                effects: pendingEffects,
                lastError: null,
                recovery: 'reconcile-batch',
                receiptIdentity: '1:run-mixed-manual-effects:batch-mixed-manual-effects:partially-committed',
                serializedBatch: '{"batch":"mixed-manual-effects"}',
            },
        });
        commandRecoveryMocks.getVersionedCommandBatchIdempotentReplay.mockResolvedValue(
            createPendingEffectRecoveryReceipt({
                batchId: 'batch-mixed-manual-effects',
                pendingEffects,
                outcome: 'partially-committed',
                runId: 'run-mixed-manual-effects',
            })
        );

        await expect(
            recoverAgentRunPendingEffects({
                runId: 'run-mixed-manual-effects',
                batchId: 'batch-mixed-manual-effects',
            })
        ).resolves.toEqual({
            status: 'failed',
            reason: 'Generic pending-effect recovery cannot execute receipt-bound section renders. The original confirmation is required and may be unavailable after reload.',
        });
        expect(commandRecoveryMocks.executeVersionedCommandBatchEnvelope).not.toHaveBeenCalled();
        expect(agentRunLifecycle.get('run-mixed-manual-effects')?.pendingEffectContinuations).toEqual([
            expect.objectContaining({ recovery: 'manual-repair' }),
        ]);
    });

    it('hydrates retired local-provider evidence without restoring an executable route', async () => {
        createAgentRun({
            runId: 'retired-provider-run',
            request: 'Keep the historical completion evidence.',
            mode: 'explain',
            createdRevision: 'heads-history',
            requestedRoute: 'webllm',
            createdAt: 100,
        });
        recordAgentRunProviderUsage({
            runId: 'retired-provider-run',
            usage: {
                attempt: 2,
                provider: 'webllm',
                model: 'browser-model',
                inputTokens: 12,
                outputTokens: 24,
                provenance: 'provider-reported',
            },
            recordedAt: 101,
        });
        const existingRun = readAgentRunState().runs[0];
        if (existingRun === undefined) {
            throw new Error('Expected the persisted AgentRun fixture to contain its created run');
        }
        const persistedFixture: unknown = {
            ...readAgentRunState(),
            runs: [
                {
                    ...existingRun,
                    modelRoute: {
                        requestedRoute: 'native',
                        selectedRouteId: 'native:retired-model',
                    },
                    providerUsage: [
                        {
                            attempt: 2,
                            provider: 'native',
                            model: 'retired-model',
                            inputTokens: 12,
                            outputTokens: 24,
                            cachedInputTokens: 3,
                            provenance: 'provider-reported',
                            correlationId: 'legacy-correlation',
                            status: 'failed',
                            retryable: false,
                            partialOutputDisposition: 'preserve',
                            routeId: 'native:retired-model',
                            executor: 'native',
                            fallbackReason: 'historical route',
                            disclosure: {
                                requestId: 'legacy-request',
                                categories: ['prompt-text'],
                                retention: {
                                    applicationState: 'unknown',
                                    abuseMonitoring: 'unknown',
                                    promptCache: 'unknown',
                                    safetyLegalException: 'unknown',
                                    unknown: 'unknown',
                                },
                            },
                        },
                    ],
                },
            ],
        };
        window.localStorage.setItem('sourdaw-agent-runs', stringify(persistedFixture));

        vi.resetModules();
        const { agentRunStore: hydratedAgentRunStore } = await import('../../stores/agentRunStore');

        expect(hydratedAgentRunStore.value).toMatchObject({
            runs: [
                {
                    runId: 'retired-provider-run',
                    modelRoute: {
                        requestedRoute: 'legacy-unknown',
                        selectedRouteId: 'native:retired-model',
                    },
                    providerUsage: [
                        {
                            attempt: 2,
                            provider: 'native',
                            model: 'retired-model',
                            inputTokens: 12,
                            outputTokens: 24,
                            cachedInputTokens: 3,
                            provenance: 'provider-reported',
                            correlationId: 'legacy-correlation',
                            status: 'failed',
                            retryable: false,
                            partialOutputDisposition: 'preserve',
                            routeId: 'native:retired-model',
                            executor: 'legacy-unknown',
                            fallbackReason: 'historical route',
                            disclosure: {
                                requestId: 'legacy-request',
                                categories: ['prompt-text'],
                            },
                        },
                    ],
                },
            ],
        });
    });

    it('fails before work starts when the run cannot be persisted durably', () => {
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        });

        expect(() =>
            createAgentRun({
                runId: 'run-not-durable',
                request: 'Apply this change.',
                mode: 'apply',
                createdRevision: 'heads-a',
                createdAt: 100,
            })
        ).toThrow('Agent run state could not be persisted locally');
    });

    it('orphans live work and schedules asset cleanup for an already-paused run after restart', async () => {
        createAgentRun({
            runId: 'run-paused-with-live-work',
            request: 'Resume the analysis after approval.',
            mode: 'macro',
            createdRevision: 'heads-a',
            createdAt: 100,
        });
        agentRunLifecycle.transitionPhase({
            runId: 'run-paused-with-live-work',
            phase: 'planning',
            revision: 'heads-a',
            transitionedAt: 101,
        });
        expect(
            claimAgentRunWorkLease({
                runId: 'run-paused-with-live-work',
                workId: 'analysis-1',
                ownerKind: 'analysis',
                cleanupOwner: 'analysis-worker',
                idempotencyKey: 'analysis-key',
                receiptIdentity: 'analysis-receipt',
                idempotent: true,
                retriable: true,
                claimedAt: 102,
            }).status
        ).toBe('claimed');
        registerAgentRunTemporaryAsset({
            runId: 'run-paused-with-live-work',
            assetId: 'analysis-input.wav',
            kind: 'analysis',
            cleanupOwner: 'analysis-worker',
            createdAt: 103,
        });
        agentRunLifecycle.requireManualResume({
            runId: 'run-paused-with-live-work',
            reason: 'Waiting for a manual choice.',
            workIds: ['analysis-1'],
            requiredAt: 104,
        });

        await expect(recoverInterruptedAgentRuns({ recoveredAt: 200 })).resolves.toEqual({
            recoveredRunIds: ['run-paused-with-live-work'],
        });
        expect(getAgentRun('run-paused-with-live-work')).toMatchObject({
            phase: 'paused',
            workLeases: [{ workId: 'analysis-1', terminalState: 'orphaned', settledAt: 200 }],
            temporaryAssets: [{ assetId: 'analysis-input.wav', status: 'cleanup-pending' }],
            manualResume: {
                required: true,
                workIds: ['analysis-1'],
                reason: expect.stringContaining('restarted'),
                requiredAt: 200,
            },
        });
    });

    it('keeps a supported persisted schema writable after hydration', async () => {
        window.localStorage.setItem('sourdaw-agent-runs', stringify({ schemaVersion: 1, runs: [] }));

        vi.resetModules();
        const { agentRunLifecycle: hydratedAgentRunLifecycle } = await import('../agentRunLifecycle');

        expect(() =>
            hydratedAgentRunLifecycle.create({
                runId: 'current-build-run',
                request: 'Run from the current build.',
                mode: 'apply',
                createdRevision: 'heads-current',
            })
        ).not.toThrow();
        expect(readPersistedAgentRunText()).toContain('current-build-run');
    });

    it('leaves hydrated durable section-render recovery manual at startup without command proof', async () => {
        const runId = 'run-startup-render-manual';
        const batchId = 'batch-startup-render-manual';
        const pendingEffect = {
            commandId: 'command-startup-render',
            kind: 'external-effect' as const,
            operation: 'renderProjectSections',
            reason: 'Renderer stopped before completion.',
            remediation: 'reconcile' as const,
            state: 'pending' as const,
        };
        createAgentRun({
            runId,
            request: 'Render the retained section.',
            mode: 'apply',
            createdRevision: 'heads-startup-render',
            createdAt: 1,
        });
        agentRunLifecycle.recordPendingEffectContinuation({
            runId,
            continuation: {
                authority: createContinuationAuthority(),
                batchId,
                effects: [pendingEffect],
                lastError: null,
                receiptIdentity: `1:${runId}:${batchId}:partially-committed`,
                recovery: 'reconcile-batch',
                serializedBatch: `{"batch":"${batchId}"}`,
            },
            recordedAt: 2,
        });
        await expect(recoverInterruptedAgentRuns({ recoveredAt: 3 })).resolves.toEqual({ recoveredRunIds: [runId] });
        await expect(recoverRetainedSectionRenderEffects()).resolves.toBeUndefined();

        expect(commandRecoveryMocks.getVersionedCommandBatchIdempotentReplay).not.toHaveBeenCalled();
        expect(commandRecoveryMocks.executeVersionedCommandBatchEnvelope).not.toHaveBeenCalled();
        expect(getAgentRun(runId)?.pendingEffectContinuations).toMatchObject([
            {
                recovery: 'manual-repair',
                effects: [{ remediation: 'reconcile', operation: 'renderProjectSections' }],
                lastError: expect.stringContaining(
                    'Generic pending-effect recovery cannot execute receipt-bound section renders'
                ),
            },
        ]);
    });

    it('leaves mixed hydrated durable recoveries manual without dispatching command proof', async () => {
        const runId = 'run-mixed-retained-startup';
        const firstRenderBatchId = 'batch-retained-render-one';
        const secondRenderBatchId = 'batch-retained-render-two';
        const genericBatchId = 'batch-unrelated-external';
        const firstRenderEffect = {
            commandId: 'command-retained-render-one',
            kind: 'external-effect' as const,
            operation: 'renderProjectSections',
            reason: 'Renderer stopped before completion.',
            remediation: 'reconcile' as const,
            state: 'pending' as const,
        };
        const secondRenderEffect = {
            ...firstRenderEffect,
            commandId: 'command-retained-render-two',
        };
        const genericEffect = {
            commandId: 'command-unrelated-external',
            kind: 'external-effect' as const,
            operation: 'setTrackGain',
            reason: 'Publication queue unavailable.',
            remediation: 'reconcile' as const,
            state: 'pending' as const,
        };
        createAgentRun({
            runId,
            request: 'Recover one retained render and one unrelated effect.',
            mode: 'apply',
            createdRevision: 'heads-mixed-retained-startup',
            createdAt: 1,
        });
        for (const [batchId, effect] of [
            [firstRenderBatchId, firstRenderEffect],
            [secondRenderBatchId, secondRenderEffect],
            [genericBatchId, genericEffect],
        ] as const) {
            agentRunLifecycle.recordPendingEffectContinuation({
                runId,
                continuation: {
                    authority: createContinuationAuthority(),
                    batchId,
                    effects: [effect],
                    lastError: null,
                    receiptIdentity: `1:${runId}:${batchId}:partially-committed`,
                    recovery: 'reconcile-batch',
                    serializedBatch: `{"batch":"${batchId}"}`,
                },
                recordedAt: 2,
            });
        }
        await expect(recoverRetainedSectionRenderEffects()).resolves.toBeUndefined();

        expect(commandRecoveryMocks.getVersionedCommandBatchIdempotentReplay).not.toHaveBeenCalled();
        expect(commandRecoveryMocks.executeVersionedCommandBatchEnvelope).not.toHaveBeenCalled();
        expect(getAgentRun(runId)?.pendingEffectContinuations).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ batchId: firstRenderBatchId, recovery: 'manual-repair' }),
                expect.objectContaining({ batchId: secondRenderBatchId, recovery: 'manual-repair' }),
                expect.objectContaining({
                    batchId: genericBatchId,
                    recovery: 'manual-repair',
                    lastError: MISSING_EXACT_CHECKPOINT_RECOVERY_REASON,
                }),
            ])
        );
    });

    it('promotes prepared section-render recovery to visible durable manual repair at startup', async () => {
        const runId = 'run-prepared-render-startup';
        const batchId = 'batch-prepared-render-startup';
        const effect = {
            commandId: 'command-prepared-render-startup',
            kind: 'external-effect' as const,
            operation: 'renderProjectSections',
            reason: 'Renderer stopped before completion.',
            remediation: 'reconcile' as const,
            state: 'pending' as const,
        };
        createAgentRun({
            runId,
            request: 'Recover a prepared retained render.',
            mode: 'apply',
            createdRevision: 'heads-prepared-render-startup',
            createdAt: 1,
        });
        agentRunLifecycle.preparePendingEffectContinuation({
            runId,
            continuation: {
                authority: createContinuationAuthority(),
                batchId,
                effects: [effect],
                lastError: null,
                receiptIdentity: `1:${runId}:${batchId}:partially-committed`,
                recovery: 'reconcile-batch',
                serializedBatch: `{"batch":"${batchId}"}`,
            },
        });
        commandRecoveryMocks.getVersionedCommandBatchIdempotentReplay.mockResolvedValue(
            createPendingEffectRecoveryReceipt({
                batchId,
                outcome: 'partially-committed',
                pendingEffects: [effect],
                runId,
            })
        );

        await expect(recoverRetainedSectionRenderEffects()).resolves.toBeUndefined();

        expect(agentRunLifecycle.get(runId)?.pendingEffectContinuations).toEqual([
            expect.objectContaining({ batchId, recovery: 'manual-repair' }),
        ]);
        expect(readAgentRunState().pendingEffectRecoveryLedger).toEqual([
            expect.objectContaining({ runId, batchId, checkpoint: 'durable', recovery: 'manual-repair' }),
        ]);
        expect(selectAgentRunPendingEffectRecoveries(readAgentRunState())).toEqual([
            expect.objectContaining({ runId, batchId, recovery: 'manual-repair' }),
        ]);
    });

    it('does not select a runtime-graph effect that merely shares the render operation name', async () => {
        const runId = 'run-runtime-graph-render-name';
        const batchId = 'batch-runtime-graph-render-name';
        createAgentRun({
            runId,
            request: 'Reconcile a runtime graph repair.',
            mode: 'apply',
            createdRevision: 'heads-runtime-graph-render-name',
            createdAt: 1,
        });
        agentRunLifecycle.recordPendingEffectContinuation({
            runId,
            continuation: {
                authority: createContinuationAuthority(),
                batchId,
                effects: [
                    {
                        commandId: 'command-runtime-graph-render-name',
                        kind: 'runtime-graph',
                        operation: 'renderProjectSections',
                        reason: 'Runtime graph repair interrupted.',
                        remediation: 'retry',
                        state: 'pending',
                    },
                ],
                lastError: null,
                receiptIdentity: `1:${runId}:${batchId}:partially-committed`,
                recovery: 'reconcile-batch',
                serializedBatch: `{"batch":"${batchId}"}`,
            },
            recordedAt: 2,
        });

        await expect(recoverRetainedSectionRenderEffects()).resolves.toBeUndefined();

        expect(commandRecoveryMocks.getVersionedCommandBatchIdempotentReplay).not.toHaveBeenCalled();
        expect(getAgentRun(runId)?.pendingEffectContinuations).toEqual([
            expect.objectContaining({
                batchId,
                recovery: 'manual-repair',
                lastError: MISSING_EXACT_CHECKPOINT_RECOVERY_REASON,
            }),
        ]);
    });

    it('recovers every interrupted run a bound refusal does not block and leaves the refused run as stored', () => {
        const fullRunId = 'run-full-errors';
        const ordinaryRunId = 'run-ordinary';
        for (const runId of [fullRunId, ordinaryRunId]) {
            createAgentRun({ runId, request: 'Interrupted run.', mode: 'apply', createdRevision: 'heads-1' });
            agentRunLifecycle.transitionPhase({ runId, phase: 'planning', revision: 'heads-1' });
            agentRunLifecycle.transitionPhase({ runId, phase: 'executing', revision: 'heads-1' });
            registerAgentRunTemporaryAsset({
                runId,
                assetId: `asset-${runId}`,
                kind: 'import',
                cleanupOwner: 'stem-import-preparation',
            });
        }
        for (let index = 0; index < MAX_COLLECTION_LENGTH; index += 1) {
            agentRunLifecycle.recordError({
                runId: fullRunId,
                error: {
                    code: `error-${String(index)}`,
                    message: 'An error was recorded.',
                    occurredAt: 10 + index,
                    retriable: false,
                    workId: null,
                },
            });
        }
        const storedFullRun = structuredClone(getAgentRun(fullRunId));

        let recovered: { recoveredRunIds: string[] } | undefined;
        expect(() => {
            recovered = agentRunLifecycle.recoverInterruptedState({ recoveredAt: 500 });
        }).not.toThrow();

        expect(recovered?.recoveredRunIds).toEqual([ordinaryRunId]);
        const reloaded = sanitizeAgentRunState(parse<unknown>(readPersistedAgentRunText() ?? 'null'));
        const reloadedOrdinary = reloaded.runs.find((run) => run.runId === ordinaryRunId);
        expect(reloadedOrdinary?.phase).not.toBe('executing');
        expect(reloadedOrdinary?.errors).toHaveLength(1);
        expect(reloaded.runs.find((run) => run.runId === fullRunId)).toEqual(storedFullRun);
        expect(getAgentRun(fullRunId)).toEqual(storedFullRun);
    });

    it('rejects unsupported persisted schema versions without overwriting their bytes', async () => {
        const futureState = { schemaVersion: 2, runs: [{ runId: 'future-run', futureReceipt: 'receipt-v2' }] };
        const rawFutureState = stringify(futureState);
        for (const key of storedAgentRunKeys()) {
            window.localStorage.removeItem(key);
        }
        window.localStorage.setItem('sourdaw-agent-runs', rawFutureState);

        vi.resetModules();
        const { agentRunStore: futureAgentRunStore } = await import('../../stores/agentRunStore');
        const { agentRunLifecycle: futureAgentRunLifecycle } = await import('../agentRunLifecycle');

        expect(futureAgentRunStore.value).toEqual({
            schemaVersion: 1,
            runs: [],
        });
        expect(window.localStorage.getItem('sourdaw-agent-runs')).toBe(rawFutureState);
        expect(storedAgentRunKeys()).toEqual(['sourdaw-agent-runs']);
        expect(() =>
            futureAgentRunLifecycle.create({
                runId: 'older-build-run',
                request: 'Run from the older build.',
                mode: 'apply',
                createdRevision: 'heads-old',
            })
        ).toThrow('Agent run state could not be persisted locally');
        expect(futureAgentRunStore.value).toEqual({ schemaVersion: 1, runs: [] });
        expect(window.localStorage.getItem('sourdaw-agent-runs')).toBe(rawFutureState);
        expect(storedAgentRunKeys()).toEqual(['sourdaw-agent-runs']);
    });
});
