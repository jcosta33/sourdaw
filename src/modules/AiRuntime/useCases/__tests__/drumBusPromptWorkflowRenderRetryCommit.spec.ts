import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { trackStore } from '#/modules/Arrangement/stores';
import { getAgentSectionRenderArtifacts } from '#/modules/AudioRendering/useCases';
import { undoStore } from '#/modules/Command/stores';
import { getVersionedCommandBatchIdempotentReplay, undo } from '#/modules/Command/useCases';
import { generateWebLlmCompletion } from '../../repositories/webLlm/generateWebLlmCompletion';
import { replacePendingActionConfirmationForTest } from '../../stores/__tests__/pendingActionConfirmationStoreTestSupport';
import { readAgentRunState } from '../../stores/agentRunStore';
import { chatStore } from '../../stores/chatStore';
import {
    getPendingActionConfirmation,
    type PendingAppActionConfirmation,
} from '../../stores/pendingActionConfirmationStore';
import { selectAgentRunPendingEffectRecoveries } from '../../stores/selectAgentRunPendingEffectRecoveries';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { confirmPendingChatActions } from '../confirmPendingChatActions';
import {
    EX11_PROMPT,
    sendChatMessage,
    createTestAudioBuffer,
    isRecord,
    useEx11WebLlmFixture,
    setEx11Project,
    configureDrumBusPromptWorkflowRuntime,
    setupDrumBusPromptWorkflow,
    teardownDrumBusPromptWorkflow,
} from './drumBusPromptWorkflowFixture';

const fixtureStorageOwners = vi.hoisted(() => new Map<string, { flushPendingUnscopedWrite(): void }>());

vi.mock('#/infra/store/storage/createAutomergeStorage', async (importOriginal) => {
    const original = await importOriginal<typeof import('#/infra/store/storage/createAutomergeStorage')>();
    return {
        ...original,
        createAutomergeStorage: (...args: Parameters<typeof original.createAutomergeStorage>) => {
            const storage = original.createAutomergeStorage(...args);
            fixtureStorageOwners.set(`${args[0]}:${args[1]}`, storage);
            return storage;
        },
    };
});

const runtimeMocks = vi.hoisted(() => {
    const backend: { value: 'cloud' | 'webllm' } = { value: 'webllm' };
    return {
        backend,
        addDeviceToStrip: vi.fn(),
        clearReportedLatency: vi.fn(),
        fetch: vi.fn<typeof fetch>(),
        generateWebLlmCompletion: vi.fn<(systemPrompt: string, userMessage: string) => Promise<string>>(),
        getAllSidechainRoutes: vi.fn(() => []),
        removeDeviceFromStrip: vi.fn(),
        removeSend: vi.fn(),
        renderOffline: vi.fn(),
        resolveToasterPadBinding: vi.fn(() => null),
        setSend: vi.fn(),
        setTrackGain: vi.fn(),
        setTrackOutput: vi.fn(),
        unwireSidechainRoute: vi.fn(),
        wireSidechainRoute: vi.fn(),
    };
});

/**
 * `src/setupTests.ts`'s global `AudioContext` stub omits `createStereoPanner`
 * (and `currentTime`) because no other suite constructs a real `TrackNode`.
 * The MF-01 tests that prove routing reached the engine do, via `ensureTrackStrip`
 * → `createWebAudioEngine`'s `audioEngine` singleton, which binds to whatever
 * `AudioContext` is global the moment this file's `#/modules/AudioEngine/useCases`
 * import first resolves. `vi.hoisted` runs before that import, so augmenting the
 * global here (never touching `src/setupTests.ts`) is the only place this file
 * can still reach: build on the existing stub's object rather than replace it,
 * so every other stubbed method keeps its already-correct behaviour.
 */
vi.hoisted(() => {
    const OriginalAudioContext = globalThis.AudioContext;
    const createAudioParam = (value: number) => ({
        value,
        setValueAtTime: () => undefined,
        linearRampToValueAtTime: () => undefined,
        exponentialRampToValueAtTime: () => undefined,
        setTargetAtTime: () => undefined,
        cancelScheduledValues: () => undefined,
    });
    function AudioContextWithStereoPanner(this: unknown, options?: AudioContextOptions) {
        const base = new (
            OriginalAudioContext as unknown as new (opts?: AudioContextOptions) => Record<string, unknown>
        )(options);
        const context: Record<string, unknown> = Object.assign(base, {
            currentTime: 0,
            createStereoPanner: () => ({
                pan: createAudioParam(0),
                connect: (dest: unknown) => dest,
                disconnect: () => undefined,
            }),
            // Every real AudioNode carries `context`: the compressor's Auto Makeup
            // canceller builds its probe, scale and shaper from it.
            createDynamicsCompressor: () => ({
                context,
                threshold: createAudioParam(-24),
                knee: createAudioParam(30),
                ratio: createAudioParam(12),
                attack: createAudioParam(0.003),
                release: createAudioParam(0.25),
                reduction: 0,
                connect: (dest: unknown) => dest,
                disconnect: () => undefined,
            }),
            createConstantSource: () => ({
                offset: createAudioParam(1),
                start: () => undefined,
                stop: () => undefined,
                connect: (dest: unknown) => dest,
                disconnect: () => undefined,
            }),
            createWaveShaper: () => ({
                curve: null,
                connect: (dest: unknown) => dest,
                disconnect: () => undefined,
            }),
        });
        return context;
    }
    globalThis.AudioContext = AudioContextWithStereoPanner as unknown as typeof AudioContext;
});

vi.mock('../llmOrchestration/backendResolution/getBackendChain', () => ({
    getBackendChain: () => [runtimeMocks.backend.value],
}));

vi.mock('../llmOrchestration/backendResolution/helpers', () => ({
    resolveBackend: () => runtimeMocks.backend.value,
}));

vi.mock('../../repositories/webLlm/generateWebLlmCompletion', () => ({
    generateWebLlmCompletion: runtimeMocks.generateWebLlmCompletion,
}));

vi.mock('../../repositories/webLlm/isWebLlmLoaded', () => ({
    isWebLlmLoaded: () => true,
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    addDeviceToStrip: runtimeMocks.addDeviceToStrip,
    clearReportedLatency: runtimeMocks.clearReportedLatency,
    // `ensureTrackStrip` and `applyRuntimeGraphDelta` stay real: the MF-01
    // routing-reached-the-engine tests exercise setTrackOutput's actual
    // non-pad-bound seam (see `finalizeRuntimeEffect` in
    // `Arrangement/useCases/toggleTrackState/setTrackOutput.ts`), which calls
    // `applyRuntimeGraphDelta` against strips `ensureTrackStrip` registers.
    removeDeviceFromStrip: runtimeMocks.removeDeviceFromStrip,
    renderOffline: runtimeMocks.renderOffline,
    resolveToasterPadBinding: runtimeMocks.resolveToasterPadBinding,
    setTrackGain: runtimeMocks.setTrackGain,
    setTrackOutput: runtimeMocks.setTrackOutput,
    unwireSidechainRoute: runtimeMocks.unwireSidechainRoute,
    wireSidechainRoute: runtimeMocks.wireSidechainRoute,
}));

vi.mock('#/modules/Routing/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Routing/useCases')>()),
    getAllSidechainRoutes: runtimeMocks.getAllSidechainRoutes,
    removeSend: runtimeMocks.removeSend,
    setSend: runtimeMocks.setSend,
}));

configureDrumBusPromptWorkflowRuntime(runtimeMocks, fixtureStorageOwners);

registerDeviceEnginePorts();

beforeEach(async () => {
    fillCommandRegisteredPorts();
    await setupDrumBusPromptWorkflow();
});

describe('drum bus prompt workflow', () => {
    afterEach(async () => {
        await teardownDrumBusPromptWorkflow();
    });

    it('retries only missing renders after a durable partial commit and keeps the project batch unchanged', async () => {
        setEx11Project();
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected EX-11 confirmation');
        }
        const renderAction = confirmation.actions.find((action) => action.type === 'renderProjectSections');
        if (renderAction?.type !== 'renderProjectSections' || !renderAction.payload.jobs) {
            throw new Error('Expected materialized EX-11 render jobs');
        }
        const approvedRenderJobs = renderAction.payload.jobs;
        const failedJob = approvedRenderJobs[1];
        if (!failedJob || failedJob.sectionName !== 'Chorus One') {
            throw new Error('Expected the materialized Chorus One render job');
        }
        runtimeMocks.renderOffline.mockImplementation((options: { startBeat?: number }) => {
            if (options.startBeat === 16) {
                return Promise.reject(new Error('comparison renderer unavailable'));
            }
            return Promise.resolve(createTestAudioBuffer());
        });

        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toMatchObject({
            status: 'failed',
            durableCommit: true,
            reason: expect.stringContaining('comparison renderer unavailable'),
            effects: [
                {
                    kind: 'external-effect',
                    operation: 'renderProjectSections',
                    state: 'pending',
                    remediation: 'reconcile',
                    reason: expect.stringContaining('comparison renderer unavailable'),
                },
            ],
            continuation: {
                authority: 'authoritative-collaboration-host',
                idempotency: 'project-checkpoint',
                kind: 'manual-repair',
            },
        });

        expect(getAgentSectionRenderArtifacts()).toEqual([expect.objectContaining({ sectionId: 'section-verse-one' })]);
        // A confirmation spends one render attempt per approved job. The failed
        // job is left to the explicit retry below, which reserves its own render
        // budget and re-checks artifact-attachment authority; a silent second
        // pass inside the confirmation would do neither.
        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(approvedRenderJobs.length);
        const receipt = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation.id
        );
        expect(receipt?.content).toContain('The project change is durably committed:');
        expect(receipt?.content).toContain('Outcome: committed-with-warning');
        expect(receipt?.content).toContain('At least one external effect remains pending');
        expect(receipt?.content).toContain('comparison renderer unavailable');
        expect(receipt?.content).toContain('the project mutation will not replay');
        expect(undoStore.value?.past).toHaveLength(10);

        expect(getPendingActionConfirmation(confirmation.id)).toMatchObject({
            status: 'failed',
            followUpStatus: 'retryable',
            followUpProjectRevision: expect.any(String),
            executedActions: expect.arrayContaining([
                expect.objectContaining({
                    actionType: 'renderProjectSections',
                    commandId: expect.any(String),
                    commandSchemaVersion: expect.any(Number),
                    executionKind: 'project',
                    outcome: 'committed-with-warning',
                }),
            ]),
        });
        expect(
            selectAgentRunPendingEffectRecoveries(readAgentRunState()).find(
                ({ runId, batchId }) => runId === confirmation.runId && batchId === confirmation.groupId
            )
        ).toBeUndefined();
        const committedConfirmation = getPendingActionConfirmation(confirmation.id);
        if (!committedConfirmation?.followUpProjectRevision) {
            throw new Error('Expected committed render confirmation');
        }
        const approvedBatch = committedConfirmation.approvalSnapshot.commandBatch;
        const firstExecution = committedConfirmation.executedActions[0];
        const secondExecution = committedConfirmation.executedActions[1];
        const warnedRenderExecution = committedConfirmation.executedActions.find(
            (execution) =>
                execution.actionType === 'renderProjectSections' && execution.outcome === 'committed-with-warning'
        );
        const omittedCommittedExecutionIndex = committedConfirmation.executedActions.findIndex(
            (execution) =>
                execution.actionType !== 'renderProjectSections' &&
                (execution.outcome === 'committed' || execution.outcome === 'committed-with-warning')
        );
        if (
            !approvedBatch ||
            !firstExecution ||
            !secondExecution ||
            firstExecution.commandSchemaVersion === undefined ||
            !warnedRenderExecution?.commandId ||
            omittedCommittedExecutionIndex === -1
        ) {
            throw new Error('Expected approved command and execution receipt evidence');
        }
        const durableReceipt = await getVersionedCommandBatchIdempotentReplay({
            authority: approvedBatch.authority,
            serialized: approvedBatch.serialized,
        });
        const parsedApprovedBatch: unknown = JSON.parse(approvedBatch.serialized);
        if (!isRecord(parsedApprovedBatch)) {
            throw new Error('Expected parsed approved batch evidence');
        }
        expect(durableReceipt).toMatchObject({
            atomicity: 'durable-atomic-with-non-atomic-effects',
            outcome: 'partially-committed',
        });
        expect({
            envelopeRunId: parsedApprovedBatch.runId,
            receiptRunId: durableReceipt?.runId,
            confirmationRunId: committedConfirmation.runId,
            envelopeBatchId: parsedApprovedBatch.batchId,
            receiptBatchId: durableReceipt?.batchId,
            confirmationGroupId: committedConfirmation.groupId,
            envelopeBaseRevision: parsedApprovedBatch.baseRevision,
            confirmationProjectRevision: committedConfirmation.projectRevision,
        }).toEqual({
            envelopeRunId: committedConfirmation.runId,
            receiptRunId: committedConfirmation.runId,
            confirmationRunId: committedConfirmation.runId,
            envelopeBatchId: committedConfirmation.groupId,
            receiptBatchId: committedConfirmation.groupId,
            confirmationGroupId: committedConfirmation.groupId,
            envelopeBaseRevision: committedConfirmation.projectRevision,
            confirmationProjectRevision: committedConfirmation.projectRevision,
        });
        expect(durableReceipt?.resulting).toBeNull();
        expect(
            durableReceipt?.commandOutcomes.filter(
                ({ commandId, operation }) =>
                    commandId === warnedRenderExecution.commandId && operation === 'renderProjectSections'
            )
        ).toEqual([
            expect.objectContaining({
                commandId: warnedRenderExecution.commandId,
                operation: 'renderProjectSections',
                outcome: 'committed',
            }),
        ]);
        expect(durableReceipt?.pendingEffects).toEqual([
            expect.objectContaining({
                commandId: warnedRenderExecution.commandId,
                kind: 'external-effect',
                operation: 'renderProjectSections',
                remediation: 'reconcile',
                state: 'pending',
            }),
        ]);
        const renderPendingEffect = durableReceipt?.pendingEffects[0];
        const unrelatedCommandOutcome = durableReceipt?.commandOutcomes.find(
            ({ commandId }) => commandId !== warnedRenderExecution.commandId
        );
        if (
            !durableReceipt ||
            !renderPendingEffect ||
            renderPendingEffect.kind !== 'external-effect' ||
            renderPendingEffect.remediation !== 'reconcile' ||
            !unrelatedCommandOutcome
        ) {
            throw new Error('Expected independently mutable durable render recovery evidence');
        }
        const receiptIdentity = `${String(durableReceipt.schemaVersion)}:${durableReceipt.runId}:${durableReceipt.batchId}:${durableReceipt.outcome}`;
        const trackedRun = agentRunLifecycle.get(committedConfirmation.runId);
        const matchingRunReceipts = trackedRun?.receipts.filter(({ workId }) => workId === durableReceipt.batchId);
        const matchingContinuations = trackedRun?.pendingEffectContinuations.filter(
            ({ batchId }) => batchId === durableReceipt.batchId
        );
        expect(trackedRun?.revisions.committed).toBe(committedConfirmation.followUpProjectRevision);
        expect(matchingRunReceipts).toEqual([
            expect.objectContaining({ workId: durableReceipt.batchId, receiptIdentity }),
        ]);
        expect(matchingContinuations).toEqual([
            expect.objectContaining({
                authority: approvedBatch.authority,
                batchId: durableReceipt.batchId,
                receiptIdentity,
                recovery: 'reconcile-batch',
                serializedBatch: approvedBatch.serialized,
            }),
        ]);
        const pendingEffectContinuation = matchingContinuations?.[0];
        if (!trackedRun?.revisions.committed || !pendingEffectContinuation) {
            throw new Error('Expected durable agent-run retry evidence');
        }
        const setStoredConfirmation = (candidate: PendingAppActionConfirmation): void => {
            replacePendingActionConfirmationForTest(candidate);
        };
        const retryProofMismatchReason =
            'The retained render retry proof no longer matches the committed project batch.';
        const expectRetryProofRejected = async (
            label: string,
            candidate: PendingAppActionConfirmation
        ): Promise<void> => {
            setStoredConfirmation(candidate);
            const renderCallCount = runtimeMocks.renderOffline.mock.calls.length;
            const result = await confirmPendingChatActions({ confirmationId: confirmation.id });
            expect(result, label).toEqual({ status: 'failed', reason: retryProofMismatchReason });
            expect(runtimeMocks.renderOffline, `${label}: render call count`).toHaveBeenCalledTimes(renderCallCount);
        };
        const expectRetryNotPending = async (label: string, candidate: PendingAppActionConfirmation): Promise<void> => {
            setStoredConfirmation(candidate);
            const renderCallCount = runtimeMocks.renderOffline.mock.calls.length;
            const result = await confirmPendingChatActions({ confirmationId: confirmation.id });
            expect(result, label).toEqual({ status: 'not_pending', currentStatus: candidate.status });
            expect(runtimeMocks.renderOffline, `${label}: render call count`).toHaveBeenCalledTimes(renderCallCount);
        };
        const withDurableReceiptFixture = async (
            label: string,
            suffix: string,
            receiptFixture: typeof durableReceipt
        ): Promise<void> => {
            const originalRecords = localStorage.getItem('sourdaw:command-batch-idempotency:v1');
            const records: unknown = JSON.parse(originalRecords ?? '[]');
            if (!Array.isArray(records)) {
                throw new TypeError('Expected configured idempotency fixture records');
            }
            const serializedBatch: unknown = JSON.parse(approvedBatch.serialized);
            if (
                !isRecord(serializedBatch) ||
                typeof serializedBatch.idempotencyKey !== 'string' ||
                typeof serializedBatch.projectId !== 'string'
            ) {
                throw new Error('Expected valid approved batch identity');
            }
            const idempotencyKey = `${serializedBatch.idempotencyKey}:${suffix}`;
            const candidate: PendingAppActionConfirmation = {
                ...committedConfirmation,
                approvalSnapshot: {
                    ...committedConfirmation.approvalSnapshot,
                    commandBatch: {
                        ...approvedBatch,
                        serialized: JSON.stringify({ ...serializedBatch, idempotencyKey }),
                    },
                },
            };
            localStorage.setItem(
                'sourdaw:command-batch-idempotency:v1',
                JSON.stringify([
                    ...records,
                    {
                        schemaVersion: 1,
                        projectId: serializedBatch.projectId,
                        idempotencyKey,
                        contentHash: durableReceipt.contentHash,
                        state: 'complete',
                        serializedReceipt: JSON.stringify(receiptFixture),
                        updatedAt: Date.now(),
                    },
                ])
            );
            agentRunLifecycle.recordPendingEffectContinuation({
                runId: committedConfirmation.runId,
                continuation: {
                    ...pendingEffectContinuation,
                    serializedBatch: candidate.approvalSnapshot.commandBatch?.serialized ?? '',
                },
            });
            try {
                await expectRetryProofRejected(label, candidate);
            } finally {
                agentRunLifecycle.recordPendingEffectContinuation({
                    runId: committedConfirmation.runId,
                    continuation: pendingEffectContinuation,
                });
                if (originalRecords === null) {
                    localStorage.removeItem('sourdaw:command-batch-idempotency:v1');
                } else {
                    localStorage.setItem('sourdaw:command-batch-idempotency:v1', originalRecords);
                }
            }
        };
        const withFirstExecution = (
            update: Partial<PendingAppActionConfirmation['executedActions'][number]>
        ): PendingAppActionConfirmation => ({
            ...committedConfirmation,
            executedActions: committedConfirmation.executedActions.map((execution, index) =>
                index === 0 ? { ...execution, ...update } : execution
            ),
        });
        const withWarnedRenderExecution = (
            update: Partial<PendingAppActionConfirmation['executedActions'][number]>
        ): PendingAppActionConfirmation => ({
            ...committedConfirmation,
            executedActions: committedConfirmation.executedActions.map((execution) =>
                execution.commandId === warnedRenderExecution.commandId ? { ...execution, ...update } : execution
            ),
        });
        const withDuplicateExecutionId = (): PendingAppActionConfirmation => ({
            ...committedConfirmation,
            executedActions: committedConfirmation.executedActions.map((execution, index) =>
                index === 1 ? structuredClone(firstExecution) : execution
            ),
        });
        const withMissingCommittedExecution = (): PendingAppActionConfirmation => ({
            ...committedConfirmation,
            executedActions: committedConfirmation.executedActions.filter(
                (_execution, index) => index !== omittedCommittedExecutionIndex
            ),
        });
        const withMismatchedExecutionOperation = (): PendingAppActionConfirmation => ({
            ...committedConfirmation,
            executedActions: committedConfirmation.executedActions.map((execution, index) =>
                index === omittedCommittedExecutionIndex ? { ...execution, actionType: 'setTempo' } : execution
            ),
        });
        const withUncheckpointedBatchIdentity = (): PendingAppActionConfirmation => {
            const serializedBatch: unknown = JSON.parse(approvedBatch.serialized);
            if (!isRecord(serializedBatch) || typeof serializedBatch.idempotencyKey !== 'string') {
                throw new Error('Expected valid approved batch identity');
            }
            return {
                ...committedConfirmation,
                approvalSnapshot: {
                    ...committedConfirmation.approvalSnapshot,
                    commandBatch: {
                        ...approvedBatch,
                        serialized: JSON.stringify({
                            ...serializedBatch,
                            idempotencyKey: `${serializedBatch.idempotencyKey}:without-durable-receipt`,
                        }),
                    },
                },
            };
        };
        const withAlteredRenderJobPayload = (): PendingAppActionConfirmation => ({
            ...committedConfirmation,
            approvalSnapshot: {
                ...committedConfirmation.approvalSnapshot,
                actions: committedConfirmation.approvalSnapshot.actions.map((action) => {
                    if (action.type !== 'renderProjectSections' || !action.payload.jobs) {
                        return action;
                    }
                    return {
                        ...action,
                        payload: {
                            ...action.payload,
                            jobs: action.payload.jobs.map((job) =>
                                job.jobId === failedJob.jobId ? { ...job, startBeat: job.startBeat + 1 } : job
                            ),
                        },
                    };
                }),
            },
        });

        const durablePendingEffectCases: ReadonlyArray<{
            label: string;
            pendingEffects: typeof durableReceipt.pendingEffects;
            suffix: string;
        }> = [
            {
                label: 'durable pending effect bound to another command must fail closed',
                suffix: 'wrong-pending-effect-command',
                pendingEffects: [
                    {
                        ...renderPendingEffect,
                        commandId: unrelatedCommandOutcome.commandId,
                        operation: unrelatedCommandOutcome.operation,
                    },
                ],
            },
            {
                label: 'durable render pending effect with manual repair must fail closed',
                suffix: 'wrong-pending-effect-remediation',
                pendingEffects: [{ ...renderPendingEffect, remediation: 'manual-repair' }],
            },
            {
                label: 'ambiguous durable pending effect cardinality must fail closed',
                suffix: 'ambiguous-pending-effects',
                pendingEffects: [
                    renderPendingEffect,
                    {
                        ...renderPendingEffect,
                        commandId: unrelatedCommandOutcome.commandId,
                        operation: unrelatedCommandOutcome.operation,
                    },
                ],
            },
        ];

        for (const { label, pendingEffects, suffix } of durablePendingEffectCases) {
            await withDurableReceiptFixture(label, suffix, { ...durableReceipt, pendingEffects });
        }

        await withDurableReceiptFixture('durable render command no-op must fail closed', 'render-command-no-op', {
            ...durableReceipt,
            commandOutcomes: durableReceipt.commandOutcomes.map((commandOutcome) => {
                if (commandOutcome.commandId !== warnedRenderExecution.commandId) {
                    return commandOutcome;
                }
                return { ...commandOutcome, outcome: 'no-op' as const };
            }),
        });

        const durableBatchBindingCases: ReadonlyArray<{
            candidate: PendingAppActionConfirmation;
            label: string;
        }> = [
            {
                label: 'confirmation run graft must fail closed',
                candidate: { ...committedConfirmation, runId: `${committedConfirmation.runId}:graft` },
            },
            {
                label: 'confirmation batch graft must fail closed',
                candidate: { ...committedConfirmation, groupId: `${committedConfirmation.groupId}:graft` },
            },
            {
                label: 'confirmation base revision graft must fail closed',
                candidate: {
                    ...committedConfirmation,
                    projectRevision: `${committedConfirmation.projectRevision}:graft`,
                },
            },
        ];
        for (const { candidate, label } of durableBatchBindingCases) {
            await expectRetryProofRejected(label, candidate);
        }

        agentRunLifecycle.recordCommittedWork({
            runId: committedConfirmation.runId,
            workId: durableReceipt.batchId,
            receiptIdentity: `${receiptIdentity}:graft`,
            committedRevision: trackedRun.revisions.committed,
            completesRun: false,
        });
        await expectRetryProofRejected('agent-run receipt identity graft must fail closed', committedConfirmation);
        agentRunLifecycle.recordCommittedWork({
            runId: committedConfirmation.runId,
            workId: durableReceipt.batchId,
            receiptIdentity,
            committedRevision: trackedRun.revisions.committed,
            completesRun: false,
        });

        const continuationGraftCases = [
            {
                label: 'agent-run continuation receipt identity graft must fail closed',
                continuation: { ...pendingEffectContinuation, receiptIdentity: `${receiptIdentity}:graft` },
            },
            {
                label: 'agent-run continuation serialized batch graft must fail closed',
                continuation: {
                    ...pendingEffectContinuation,
                    serializedBatch: `${pendingEffectContinuation.serializedBatch} `,
                },
            },
            {
                label: 'agent-run continuation authority graft must fail closed',
                continuation: {
                    ...pendingEffectContinuation,
                    authority: {
                        ...pendingEffectContinuation.authority,
                        projectId: `${pendingEffectContinuation.authority.projectId}:graft`,
                    },
                },
            },
        ];
        for (const { continuation, label } of continuationGraftCases) {
            try {
                agentRunLifecycle.recordPendingEffectContinuation({
                    runId: committedConfirmation.runId,
                    continuation,
                });
            } catch (error) {
                throw new Error(label, { cause: error });
            }
            await expectRetryProofRejected(label, committedConfirmation);
            agentRunLifecycle.recordPendingEffectContinuation({
                runId: committedConfirmation.runId,
                continuation: pendingEffectContinuation,
            });
        }

        await expectRetryNotPending('non-retryable follow-up must fail closed', {
            ...committedConfirmation,
            followUpStatus: 'failed',
        });
        await expectRetryNotPending('invalidated confirmation must fail closed', {
            ...committedConfirmation,
            status: 'invalidated',
        });
        await expectRetryProofRejected(
            'missing one non-render committed execution receipt must fail closed',
            withMissingCommittedExecution()
        );
        await expectRetryNotPending('missing follow-up project revision must fail closed', {
            ...committedConfirmation,
            followUpProjectRevision: null,
        });
        await expectRetryProofRejected('malformed approved command batch must fail closed', {
            ...committedConfirmation,
            approvalSnapshot: {
                ...committedConfirmation.approvalSnapshot,
                commandBatch: { ...approvedBatch, serialized: '{' },
            },
        });
        await expectRetryProofRejected(
            'altered approved render job payload must fail closed',
            withAlteredRenderJobPayload()
        );
        const absentDurableReceiptConfirmation = withUncheckpointedBatchIdentity();
        await expectRetryProofRejected(
            'valid-looking retry without a durable batch receipt must fail closed',
            absentDurableReceiptConfirmation
        );
        expect(getPendingActionConfirmation(confirmation.id)).toMatchObject({
            status: 'failed',
            followUpStatus: 'failed',
            error: retryProofMismatchReason,
        });
        expect(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId === confirmation.id)
        ).toMatchObject({
            pendingActionConfirmationStatus: 'failed',
            pendingActionFollowUpStatus: 'failed',
            error: retryProofMismatchReason,
            content: expect.stringMatching(
                /missing section renders were not retried.*retained proof no longer matches.*project actions were not replayed.*verify the project state/iu
            ),
        });
        await expectRetryProofRejected(
            'same-count duplicate execution IDs must fail closed',
            withDuplicateExecutionId()
        );
        await expectRetryProofRejected(
            'same-count wrong execution schema version must fail closed',
            withFirstExecution({ commandSchemaVersion: firstExecution.commandSchemaVersion + 1 })
        );
        await expectRetryProofRejected(
            'same-count unknown command receipt must fail closed',
            withFirstExecution({ commandId: 'unauthorized-command-id' })
        );
        await expectRetryProofRejected(
            'same-count non-project receipt must fail closed',
            withFirstExecution({ executionKind: 'runtime' })
        );
        await expectRetryProofRejected(
            'same-count execution operation mismatch must fail closed',
            withMismatchedExecutionOperation()
        );
        await expectRetryProofRejected(
            'same-count non-committed receipt must fail closed',
            withFirstExecution({ outcome: 'executed-with-warning' })
        );
        await expectRetryProofRejected(
            'render execution without the committed warning must fail closed',
            withWarnedRenderExecution({ outcome: 'committed' })
        );
        setStoredConfirmation(committedConfirmation);
        const committedTracks = structuredClone(trackStore.value?.tracks ?? []);

        const failedRetryCallIndex = runtimeMocks.renderOffline.mock.calls.length;
        const failedRetry = await confirmPendingChatActions({ confirmationId: confirmation.id });
        expect(failedRetry).toMatchObject({
            status: 'failed',
            reason: expect.stringContaining('comparison renderer unavailable'),
        });
        if (failedRetry.status !== 'failed') {
            throw new Error(`Expected failed render retry, received ${failedRetry.status}`);
        }
        expect(failedRetry.reason).toContain(failedJob.jobId);

        // The retry attempts the one missing job exactly once, not the whole
        // approved set and not the missing job twice.
        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(failedRetryCallIndex + 1);
        expect(runtimeMocks.renderOffline.mock.calls[failedRetryCallIndex]?.[0]).toMatchObject({
            durationBeats: failedJob.endBeat - failedJob.startBeat,
            sampleRate: failedJob.sampleRate,
            startBeat: failedJob.startBeat,
            tailSeconds: failedJob.tailSeconds,
        });
        expect(trackStore.value?.tracks).toEqual(committedTracks);
        expect(undoStore.value?.past).toHaveLength(10);
        expect(getPendingActionConfirmation(confirmation.id)).toMatchObject({
            status: 'executed',
            followUpStatus: 'retryable',
        });
        runtimeMocks.renderOffline.mockResolvedValue(createTestAudioBuffer());

        const completionPersistence = vi
            .spyOn(agentRunLifecycle, 'completePendingEffectContinuation')
            .mockImplementationOnce(() => {
                throw new Error('continuation persistence unavailable');
            });
        const finalizedRetryCallIndex = runtimeMocks.renderOffline.mock.calls.length;
        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toMatchObject({
            status: 'failed',
            reason: 'continuation persistence unavailable',
        });

        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(finalizedRetryCallIndex + 1);
        expect(runtimeMocks.renderOffline.mock.calls[finalizedRetryCallIndex]?.[0]).toMatchObject({
            durationBeats: failedJob.endBeat - failedJob.startBeat,
            sampleRate: failedJob.sampleRate,
            startBeat: failedJob.startBeat,
            tailSeconds: failedJob.tailSeconds,
        });
        expect(getAgentSectionRenderArtifacts().map((artifact) => artifact.sectionId)).toEqual([
            'section-verse-one',
            'section-chorus-one',
        ]);
        expect(getAgentSectionRenderArtifacts()).toContainEqual(
            expect.objectContaining({
                endBeat: failedJob.endBeat,
                jobId: failedJob.jobId,
                sectionId: failedJob.sectionId,
                sectionName: failedJob.sectionName,
                startBeat: failedJob.startBeat,
            })
        );
        expect(trackStore.value?.tracks).toEqual(committedTracks);
        expect(undoStore.value?.past).toHaveLength(10);
        expect(getPendingActionConfirmation(confirmation.id)).toMatchObject({
            status: 'executed',
            followUpStatus: 'retryable',
            error: 'continuation persistence unavailable',
        });
        const finalizedConfirmation = getPendingActionConfirmation(confirmation.id);
        const finalizedRun = agentRunLifecycle.get(committedConfirmation.runId);
        const finalizedContinuation = finalizedRun?.pendingEffectContinuations.find(
            ({ batchId }) => batchId === committedConfirmation.groupId
        );
        const finalizedTrackedReceipt = finalizedRun?.receipts.find(
            ({ workId }) => workId === committedConfirmation.groupId
        );
        if (
            !finalizedConfirmation ||
            !finalizedRun ||
            !finalizedContinuation ||
            !finalizedTrackedReceipt ||
            finalizedRun.revisions.committed === null
        ) {
            throw new Error('Expected finalized receipt and retained continuation');
        }
        agentRunLifecycle.recordCommittedWork({
            runId: committedConfirmation.runId,
            workId: finalizedTrackedReceipt.workId,
            receiptIdentity: `${finalizedTrackedReceipt.receiptIdentity}:graft`,
            revertGroupId: finalizedTrackedReceipt.revertGroupId ?? undefined,
            committedAt: finalizedTrackedReceipt.committedAt,
            committedRevision: finalizedRun.revisions.committed,
            completesRun: false,
        });
        agentRunLifecycle.recordPendingEffectContinuation({
            runId: committedConfirmation.runId,
            continuation: {
                ...finalizedContinuation,
                receiptIdentity: `${finalizedContinuation.receiptIdentity}:graft`,
            },
        });
        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toMatchObject({
            status: 'failed',
        });
        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(finalizedRetryCallIndex + 1);
        expect(trackStore.value?.tracks).toEqual(committedTracks);
        expect(undoStore.value?.past).toHaveLength(10);

        agentRunLifecycle.recordPendingEffectContinuation({
            runId: committedConfirmation.runId,
            continuation: finalizedContinuation,
        });
        agentRunLifecycle.recordCommittedWork({
            runId: committedConfirmation.runId,
            workId: finalizedTrackedReceipt.workId,
            receiptIdentity: finalizedTrackedReceipt.receiptIdentity,
            revertGroupId: finalizedTrackedReceipt.revertGroupId ?? undefined,
            committedAt: finalizedTrackedReceipt.committedAt,
            committedRevision: finalizedRun.revisions.committed,
            completesRun: false,
        });
        replacePendingActionConfirmationForTest(finalizedConfirmation);
        completionPersistence.mockRestore();
        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toEqual({
            status: 'executed',
        });

        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(finalizedRetryCallIndex + 1);
        expect(trackStore.value?.tracks).toEqual(committedTracks);
        expect(undoStore.value?.past).toHaveLength(10);
        expect(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId === confirmation.id)
        ).toMatchObject({
            pendingActionConfirmationStatus: 'executed',
            pendingActionFollowUpStatus: 'complete',
            content: expect.stringContaining(
                'All section render artifacts are complete; project actions were not replayed'
            ),
        });
        expect(
            agentRunLifecycle
                .get(committedConfirmation.runId)
                ?.pendingEffectContinuations.filter(({ batchId }) => batchId === committedConfirmation.groupId)
        ).toEqual([]);
        expect(
            (readAgentRunState().pendingEffectRecoveryLedger ?? []).filter(
                ({ runId, batchId }) =>
                    runId === committedConfirmation.runId && batchId === committedConfirmation.groupId
            )
        ).toEqual([]);

        await undo();

        expect(trackStore.value?.tracks.some((track) => track.name === 'Drum Bus')).toBe(false);
        expect(trackStore.value?.tracks.some((track) => track.name === 'Parallel Compression')).toBe(false);
        expect(getAgentSectionRenderArtifacts()).toEqual([]);
    });
});
