import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type ModelProviderResult } from '../../../models/ModelProviderProtocol';
import { type SemanticCommandListMatchSelectorRecord } from '../../../models/SemanticCommandList';
import { describePendingActionConfirmation } from '../../describePendingActionConfirmation';
import { type ProviderAttemptAdmission } from '../../llmOrchestration/inference';
import { type planPromptActions } from '../../planPromptActions';
import { orchestratePromptChatRequest } from '../orchestratePromptChatRequest';

type PlanPromptActionsInput = Parameters<typeof planPromptActions>[0];

const mocks = vi.hoisted(() => ({
    appendChatMessage: vi.fn(),
    bindAbortController: vi.fn(),
    captureProjectRevision: vi.fn(),
    cancel: vi.fn(),
    claim: vi.fn(),
    create: vi.fn(
        (): { status: 'created' } | { status: 'hard-limit-reached'; reason: 'requestChars' | 'concurrentRuns' } => ({
            status: 'created',
        })
    ),
    executeImmediatePromptCommand: vi.fn(),
    executePromptCommandPreview: vi.fn(),
    getActiveModelId: vi.fn(),
    getCloudProviderInfo: vi.fn(),
    loggerError: vi.fn(),
    materializePromptCommandPlan: vi.fn(),
    normalizeAgentFailure: vi.fn(),
    planPromptActions: vi.fn(),
    persistPromptActionConfirmation: vi.fn(),
    readChatThreadContext: vi.fn(() => null),
    recordAgentProviderUsage: vi.fn(),
    recordError: vi.fn(),
    reserveBudget: vi.fn(),
    reserveBudgetBatch: vi.fn(),
    setActiveAborter: vi.fn(),
    setChatGenerating: vi.fn(),
    settle: vi.fn(),
    settleSafely: vi.fn(),
    transitionPhase: vi.fn(),
    removeChatMessage: vi.fn(),
    updateChatMessage: vi.fn(),
}));

vi.mock('#/infra/logger/appLogger', () => ({ logger: { error: mocks.loggerError } }));

vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    commandSourcePublicationMatches: vi.fn<
        typeof import('#/modules/CrdtDocument/useCases').commandSourcePublicationMatches
    >(() => false),
    stageCommandSourcePublication: vi.fn<
        typeof import('#/modules/CrdtDocument/useCases').stageCommandSourcePublication
    >(() => () => undefined),
    hasForeignPendingProjectWrites: vi.fn(() => false),
    captureProjectRootIdentity: vi.fn<() => string>(() => 'root-identity'),
    captureActiveBranchReference: vi.fn(),
    captureProjectMutationAuthorization: vi.fn(() => () => true),
    captureDurableDocumentWitness: vi.fn(),
    captureProjectIdentity: vi.fn(() => 'project-identity'),
    readOwnedProjectPublications: vi.fn(() => []),
    captureProjectRevision: mocks.captureProjectRevision,
    settlePendingProjectWritesAndCaptureRevision: vi.fn(() => 'revision-fixture'),
    DOC_BRANCHES: '__branches__',
    DOC_PREFIX_ROOT: 'root',
    compactProject: vi.fn(),
    createCrdtDoc: vi.fn(),
    getCrdtDoc: vi.fn(),
    getCrdtDocIds: vi.fn(),
    hasCrdtDoc: vi.fn(),
    loadCrdtProject: vi.fn(),
    mutateCrdtDoc: vi.fn(),
    persistCrdtProject: vi.fn(),
    beginBranchSession: vi.fn(),
    projectActionHistoryToStore: vi.fn(),
    projectCrdtToStores: vi.fn(),
    projectRevisionMatchesLiveIgnoringCommandCheckpoint: vi.fn(() => true),
    removeCrdtDoc: vi.fn(),
    projectBranchSession: vi.fn(),
    replaceCrdtDoc: vi.fn(),
    replaceCrdtDocInLineage: vi.fn(),
    resetCrdtProjectAuthority: vi.fn(),
    resetCrdtProject: vi.fn(),
    endBranchSession: vi.fn(),
    runCrdtPersistenceBarrier: vi.fn(),
    sanitizeIncomingCrdtDocument: vi.fn(),
    setupProjectionBridge: vi.fn(),
    startCrdtAutoSave: vi.fn(),
    subscribeToCrdtChanges: vi.fn(),
    waitForCrdtDocumentTransition: vi.fn(),
}));

vi.mock('../../../repositories/cloudLlm/getCloudProviderInfo', () => ({
    getCloudProviderInfo: mocks.getCloudProviderInfo,
}));

vi.mock('../../../repositories/webLlm/getActiveModelId', () => ({ getActiveModelId: mocks.getActiveModelId }));

vi.mock('../../../stores/chatStore', () => ({
    chatStore: { value: { messages: [] } },
    appendChatMessage: mocks.appendChatMessage,
    removeChatMessage: mocks.removeChatMessage,
    setActiveAborter: mocks.setActiveAborter,
    setChatGenerating: mocks.setChatGenerating,
    updateChatMessage: mocks.updateChatMessage,
}));

vi.mock('../../agentErrorAndSaga', () => ({ normalizeAgentFailure: mocks.normalizeAgentFailure }));

vi.mock('../../agentRunLifecycle', () => ({
    agentRunLifecycle: {
        create: mocks.create,
        recordApplicationToolEvidence: vi.fn(),
        recordError: mocks.recordError,
        reserveBudget: mocks.reserveBudget,
        reserveBudgetBatch: mocks.reserveBudgetBatch,
        transitionPhase: mocks.transitionPhase,
    },
}));

vi.mock('../../agentRunWorkLease', () => ({
    agentRunWorkLease: { claim: mocks.claim, settle: mocks.settle },
}));

vi.mock('../../applicationOwnedToolLoop', () => ({
    ApplicationOwnedToolLoopRequestError: class ApplicationOwnedToolLoopRequestError extends Error {
        receipts: never[] = [];
    },
}));

vi.mock('../../cancelAgentRun', () => ({
    agentRunCancellation: { bindAbortController: mocks.bindAbortController, cancel: mocks.cancel },
}));

vi.mock('../../describePendingActionConfirmation', () => ({ describePendingActionConfirmation: vi.fn() }));
vi.mock('../../planPromptActions', () => ({ planPromptActions: mocks.planPromptActions }));
vi.mock('../../readChatThreadContext', () => ({ readChatThreadContext: mocks.readChatThreadContext }));
vi.mock('../../recordAgentProviderUsage', () => ({ recordAgentProviderUsage: mocks.recordAgentProviderUsage }));
vi.mock('../executeImmediatePromptCommand', () => ({
    executeImmediatePromptCommand: mocks.executeImmediatePromptCommand,
}));
vi.mock('../executePromptCommandPreview', () => ({
    executePromptCommandPreview: mocks.executePromptCommandPreview,
}));
vi.mock('../materializePromptCommandPlan', () => ({
    materializePromptCommandPlan: mocks.materializePromptCommandPlan,
}));
vi.mock('../persistPromptActionConfirmation', () => ({
    persistPromptActionConfirmation: mocks.persistPromptActionConfirmation,
}));
vi.mock('../settleAgentRunWorkLeaseSafely', () => ({
    AGENT_RUN_STALE_COMPLETION_WARNING: 'stale completion warning',
    settleAgentRunWorkLeaseSafely: mocks.settleSafely,
}));

function createProviderAttempt(
    backend: Extract<ProviderAttemptAdmission['backend'], 'cloud' | 'webllm'>
): ProviderAttemptAdmission {
    const provider = backend === 'cloud' ? 'openai' : 'webllm';
    return {
        backend,
        provider,
        correlationId: `${backend}-provider-attempt`,
        request: {
            schemaVersion: 2,
            runId: 'agent-run-fixture',
            requestId: `${backend}-provider-attempt`,
            correlationId: `${backend}-provider-attempt`,
            cancellationGeneration: 0,
            operation: 'tools',
            modality: 'text',
            messages: [],
            stream: false,
            limits: { maxOutputTokens: 256 },
            controls: { cache: 'provider-default', reasoning: 'provider-default' },
            budget: { maxInputTokens: 1_024, maxOutputTokens: 256, maxTotalTokens: 1_280 },
            dataPolicy: backend === 'cloud' ? 'remote-allowed' : 'local-only',
        },
        estimatedTotalTokens: 256,
        estimate: {
            method: 'compiled-provider-request-utf8-byte-token-ceiling-v1',
            inputTokenCeiling: 128,
            outputTokenCeiling: 128,
            totalTokenCeiling: 256,
        },
    };
}

describe('orchestratePromptChatRequest', () => {
    const releaseProviderCancellation = vi.fn();
    const providerLease = {
        runId: 'agent-run-fixture',
        workId: 'provider-planning',
        cancellationGeneration: 0,
    };

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getActiveModelId.mockReturnValue('fixture-model');
        mocks.getCloudProviderInfo.mockReturnValue(null);
        mocks.claim.mockReturnValue({ status: 'claimed', lease: providerLease });
        mocks.bindAbortController.mockReturnValue(releaseProviderCancellation);
        mocks.settleSafely.mockReturnValue({ accepted: true, warning: null });
        mocks.normalizeAgentFailure.mockReturnValue({ code: 'agent.fixture' });
    });

    it('reports a refused run admission in chat and claims no provider work', async () => {
        mocks.create.mockReturnValueOnce({ status: 'hard-limit-reached', reason: 'concurrentRuns' });

        await expect(
            orchestratePromptChatRequest({
                userText: 'add a track',
                requestedRoute: 'auto',
                backend: 'webllm',
                interactionMode: 'apply',
                options: undefined,
            })
        ).resolves.toBeUndefined();

        const refusal = 'The configured concurrentRuns limit for agent runs is already reached.';
        expect(mocks.appendChatMessage).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({ role: 'user', content: 'add a track' })
        );
        expect(mocks.appendChatMessage).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({ role: 'assistant', content: refusal, error: refusal })
        );
        expect(mocks.claim).not.toHaveBeenCalled();
    });

    it('settles provider planning before mapping a rejected plan to the retained terminal chat messages', async () => {
        mocks.planPromptActions.mockResolvedValue({
            context: {},
            result: { actions: [], rejectionReason: 'The requested command cannot be resolved.' },
            projectRevision: 'revision-planned',
        });

        await expect(
            orchestratePromptChatRequest({
                userText: 'add a track',
                requestedRoute: 'auto',
                backend: 'webllm',
                interactionMode: 'apply',
                options: undefined,
            })
        ).resolves.toBeUndefined();

        expect(mocks.claim).toHaveBeenCalledWith(
            expect.objectContaining({
                workId: 'provider-planning',
                ownerKind: 'provider',
                cleanupOwner: 'provider-adapter',
            })
        );
        expect(mocks.settleSafely).toHaveBeenCalledWith(
            expect.objectContaining({ lease: providerLease, terminalState: 'completed', evidence: 'none' })
        );
        expect(mocks.recordError).toHaveBeenCalledWith(expect.objectContaining({ terminal: true }));
        expect(mocks.appendChatMessage).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
                role: 'assistant',
                content: 'Command not executed: The requested command cannot be resolved.',
                error: 'The requested command cannot be resolved.',
            })
        );
        expect(mocks.settleSafely.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.recordError.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
        );
        expect(mocks.settleSafely.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.appendChatMessage.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
        );
        expect(releaseProviderCancellation).toHaveBeenCalledOnce();
    });

    it('settles failed provider planning before exposing the planning failure in chat', async () => {
        mocks.planPromptActions.mockRejectedValue(new Error('Planning provider failed'));

        await expect(
            orchestratePromptChatRequest({
                userText: 'add a track',
                requestedRoute: 'auto',
                backend: 'webllm',
                interactionMode: 'apply',
                options: undefined,
            })
        ).resolves.toBeUndefined();

        expect(mocks.settleSafely).toHaveBeenCalledWith(
            expect.objectContaining({ lease: providerLease, terminalState: 'failed', evidence: 'none' })
        );
        expect(mocks.appendChatMessage).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
                role: 'assistant',
                content: 'Failed to process prompt command.',
                error: 'Planning provider failed',
            })
        );
        expect(mocks.settleSafely.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.appendChatMessage.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
        );
        expect(releaseProviderCancellation).toHaveBeenCalledOnce();
    });

    it('does not claim a completed plan when provider settlement cannot retain it', async () => {
        mocks.planPromptActions.mockResolvedValue({
            context: {},
            result: { actions: [], rejectionReason: 'The requested command cannot be resolved.' },
            projectRevision: 'revision-planned',
        });
        mocks.settleSafely.mockReturnValue({ accepted: false, warning: 'provider settlement warning' });

        await orchestratePromptChatRequest({
            userText: 'add a track',
            requestedRoute: 'auto',
            backend: 'webllm',
            interactionMode: 'apply',
            options: undefined,
        });

        expect(mocks.recordError).not.toHaveBeenCalled();
        expect(mocks.appendChatMessage).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
                role: 'assistant',
                content: 'Command plan was not retained. provider settlement warning',
                error: 'provider settlement warning',
            })
        );
    });

    it('denies provider and local work admissions without materializing or dispatching a plan', async () => {
        const providerAttempt = createProviderAttempt('cloud');
        mocks.reserveBudget.mockReturnValue({ status: 'hard-limit-reached', reason: 'remoteTokens' });
        mocks.reserveBudgetBatch.mockReturnValue({ status: 'hard-limit-reached', reason: 'storageBytes' });
        mocks.planPromptActions.mockImplementation(async (input: PlanPromptActionsInput) => {
            expect(input.onProviderAttempt?.(providerAttempt)).toEqual({
                status: 'rejected',
                reason: 'remoteTokens',
            });
            expect(input.onLocalWorkAttempt?.({ analysisCount: 1, downloadBytes: 2, storageBytes: 3 })).toBe(false);
            return {
                context: {},
                result: { actions: [], rejectionReason: 'Planning admissions were denied.' },
                projectRevision: 'revision-planned',
            };
        });

        await orchestratePromptChatRequest({
            userText: 'prepare stems',
            requestedRoute: 'auto',
            backend: 'webllm',
            interactionMode: 'apply',
            options: undefined,
        });

        expect(mocks.reserveBudget).toHaveBeenCalledWith(
            expect.objectContaining({
                category: 'remoteTokens',
                attemptId: providerAttempt.correlationId,
                estimate: providerAttempt.estimatedTotalTokens,
            })
        );
        expect(mocks.reserveBudgetBatch).toHaveBeenCalledWith(
            expect.objectContaining({
                attempts: [
                    expect.objectContaining({ category: 'localAnalysis', estimate: 1 }),
                    expect.objectContaining({ category: 'downloadBytes', estimate: 2 }),
                    expect.objectContaining({ category: 'storageBytes', estimate: 3 }),
                ],
            })
        );
        expect(mocks.materializePromptCommandPlan).not.toHaveBeenCalled();
        expect(mocks.executePromptCommandPreview).not.toHaveBeenCalled();
        expect(mocks.persistPromptActionConfirmation).not.toHaveBeenCalled();
        expect(mocks.executeImmediatePromptCommand).not.toHaveBeenCalled();
    });

    it.each([
        { backend: 'cloud' as const, expectedCategory: 'remoteTokens' },
        { backend: 'webllm' as const, expectedCategory: 'localAnalysis' },
    ])('admits a $backend provider attempt in its $expectedCategory budget category', async (expectation) => {
        const providerAttempt = createProviderAttempt(expectation.backend);
        let admittedRunId: string | undefined;
        mocks.reserveBudget.mockReturnValue({ status: 'reserved' });
        mocks.planPromptActions.mockImplementation(async (input: PlanPromptActionsInput) => {
            admittedRunId = input.streamIdentity?.runId;
            expect(input.onProviderAttempt?.(providerAttempt)).toEqual({ status: 'admitted' });
            return {
                context: { tracks: [], markers: [], sections: [] },
                result: { actions: [] },
                projectRevision: 'revision-planned',
            };
        });

        await orchestratePromptChatRequest({
            userText: 'plan a command',
            requestedRoute: 'auto',
            backend: 'webllm',
            interactionMode: 'apply',
            options: undefined,
        });

        expect(admittedRunId).toBeDefined();
        expect(mocks.reserveBudget).toHaveBeenCalledWith({
            runId: admittedRunId,
            attemptId: providerAttempt.correlationId,
            category: expectation.expectedCategory,
            estimate: providerAttempt.estimatedTotalTokens,
            provenance: 'versioned-estimate',
            estimateMethod: providerAttempt.estimate.method,
        });
    });

    it('admits local work with the exact reserved local, download, and storage estimates', async () => {
        let admittedRunId: string | undefined;
        mocks.reserveBudgetBatch.mockReturnValue({ status: 'reserved' });
        mocks.planPromptActions.mockImplementation(async (input: PlanPromptActionsInput) => {
            admittedRunId = input.streamIdentity?.runId;
            expect(input.onLocalWorkAttempt?.({ analysisCount: 2, downloadBytes: 4, storageBytes: 8 })).toBe(true);
            return {
                context: { tracks: [], markers: [], sections: [] },
                result: { actions: [] },
                projectRevision: 'revision-planned',
            };
        });

        await orchestratePromptChatRequest({
            userText: 'prepare stems',
            requestedRoute: 'auto',
            backend: 'webllm',
            interactionMode: 'apply',
            options: undefined,
        });

        expect(admittedRunId).toBeDefined();
        expect(mocks.reserveBudgetBatch).toHaveBeenCalledWith({
            runId: admittedRunId,
            attempts: [
                {
                    attemptId: 'stem-preparation:localAnalysis',
                    category: 'localAnalysis',
                    estimate: 2,
                    provenance: 'versioned-estimate',
                },
                {
                    attemptId: 'stem-preparation:downloadBytes',
                    category: 'downloadBytes',
                    estimate: 4,
                    provenance: 'versioned-estimate',
                },
                {
                    attemptId: 'stem-preparation:storageBytes',
                    category: 'storageBytes',
                    estimate: 8,
                    provenance: 'versioned-estimate',
                },
            ],
        });
    });

    it('forwards a provider result to usage accounting with its admitted run identity', async () => {
        const providerResult = {
            schemaVersion: 2,
            provider: 'webllm',
            model: 'fixture-model',
            correlationId: 'provider-result-correlation',
            status: 'complete',
            output: { text: 'fixture response', reasoning: '', toolCalls: [], structuredOutput: null },
            usage: {
                inputTokens: 128,
                outputTokens: 64,
                cachedInputTokens: null,
                reasoningTokens: null,
                provenance: 'provider-reported',
            },
            finishReason: 'stop',
            partialOutputDisposition: 'none',
            failure: null,
            ignoredProviderEvents: [],
        } satisfies ModelProviderResult;
        let admittedRunId: string | undefined;
        mocks.planPromptActions.mockImplementation(async (input: PlanPromptActionsInput) => {
            admittedRunId = input.streamIdentity?.runId;
            input.onProviderResult?.(providerResult);
            return {
                context: { tracks: [], markers: [], sections: [] },
                result: { actions: [] },
                projectRevision: 'revision-planned',
            };
        });

        await orchestratePromptChatRequest({
            userText: 'inspect the mix',
            requestedRoute: 'auto',
            backend: 'webllm',
            interactionMode: 'apply',
            options: undefined,
        });

        expect(admittedRunId).toBeDefined();
        expect(mocks.recordAgentProviderUsage).toHaveBeenCalledWith(
            admittedRunId,
            providerResult,
            providerResult.correlationId
        );
    });

    it('cancels an aborted completed plan before materialization and releases provider cancellation once', async () => {
        let activeAborter: AbortController | null = null;
        mocks.setActiveAborter.mockImplementation((aborter: AbortController | null) => {
            if (aborter instanceof AbortController) {
                activeAborter = aborter;
            }
        });
        mocks.planPromptActions.mockImplementation(async () => {
            activeAborter?.abort();
            return {
                context: {},
                result: { actions: [{ type: 'addTrack' }] },
                projectRevision: 'revision-planned',
            };
        });

        await orchestratePromptChatRequest({
            userText: 'add a track',
            requestedRoute: 'auto',
            backend: 'webllm',
            interactionMode: 'apply',
            options: undefined,
        });

        expect(mocks.cancel).toHaveBeenCalledWith(
            expect.objectContaining({ reason: 'User cancelled the run before planning completed.' })
        );
        expect(mocks.materializePromptCommandPlan).not.toHaveBeenCalled();
        expect(mocks.executePromptCommandPreview).not.toHaveBeenCalled();
        expect(mocks.persistPromptActionConfirmation).not.toHaveBeenCalled();
        expect(mocks.executeImmediatePromptCommand).not.toHaveBeenCalled();
        expect(releaseProviderCancellation).toHaveBeenCalledOnce();
        expect(mocks.setActiveAborter).toHaveBeenLastCalledWith(null);
        expect(mocks.setChatGenerating).toHaveBeenLastCalledWith(false);
    });

    it('maps a zero-action accepted plan to completed lifecycle and its exact terminal message', async () => {
        mocks.planPromptActions.mockResolvedValue({
            context: { tracks: [], markers: [], sections: [] },
            result: { actions: [] },
            projectRevision: 'revision-planned',
        });

        await orchestratePromptChatRequest({
            userText: 'do nothing',
            requestedRoute: 'auto',
            backend: 'webllm',
            interactionMode: 'apply',
            options: undefined,
        });

        expect(mocks.transitionPhase).toHaveBeenNthCalledWith(1, expect.objectContaining({ phase: 'planning' }));
        expect(mocks.transitionPhase).toHaveBeenNthCalledWith(2, expect.objectContaining({ phase: 'completed' }));
        expect(mocks.appendChatMessage).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
                role: 'assistant',
                content: 'No actions were matched or executed for your command.',
                error: 'No actions matched',
            })
        );
        expect(releaseProviderCancellation).toHaveBeenCalledOnce();
    });

    it('appends the chord-omission notice to an unmatched empty chat batch while keeping error unchanged', async () => {
        mocks.planPromptActions.mockResolvedValue({
            context: { tracks: [], markers: [], sections: [] },
            result: { actions: [] },
            projectRevision: 'revision-planned',
        });

        await orchestratePromptChatRequest({
            userText: 'Add G7 at bar 2',
            requestedRoute: 'auto',
            backend: 'webllm',
            interactionMode: 'apply',
            options: undefined,
        });

        expect(mocks.appendChatMessage).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
                role: 'assistant',
                content:
                    'No actions were matched or executed for your command. Note: the request mentions a chord-like term, and this batch did not add a chord.',
                error: 'No actions matched',
            })
        );
    });

    it('forwards unplannedChordNotice to executeImmediatePromptCommand when a chord token is omitted', async () => {
        mocks.planPromptActions.mockResolvedValue({
            context: { tracks: [], markers: [], sections: [] },
            result: {
                actions: [{ type: 'setTempo', payload: { bpm: 100 } }],
                executionMode: 'apply',
            },
            projectRevision: 'revision-planned',
        });
        vi.mocked(describePendingActionConfirmation).mockReturnValueOnce({
            actionLabels: ['Set tempo to 100 BPM'],
            affectedIds: [],
            protectedUnchanged: [],
            content: 'Set tempo to 100 BPM',
            risk: { level: 'bounded-reversible', reason: null },
        });
        mocks.materializePromptCommandPlan.mockReturnValue({
            status: 'prepared',
            commandGroup: 'command-group-fixture',
            parsedCommandBatch: { commands: [] },
            compiledActionExecution: {
                commandEnvelopes: ['command-envelope-fixture'],
                commandBatch: { commands: [] },
                requiresConfirmation: false,
                allowApproval: { kind: 'allow' },
            },
        });

        await orchestratePromptChatRequest({
            userText: 'Add G7 at bar 2 and set tempo to 100',
            requestedRoute: 'auto',
            backend: 'webllm',
            interactionMode: 'apply',
            options: undefined,
        });

        expect(mocks.executeImmediatePromptCommand).toHaveBeenCalledWith(
            expect.objectContaining({
                unplannedChordNotice:
                    'Note: the request mentions a chord-like term, and this batch did not add a chord.',
            })
        );
    });

    it('admits no-provider planning as local work and reports actionable availability without provider usage', async () => {
        const localPlanningLease = {
            runId: 'agent-run-fixture',
            workId: 'local-planning',
            cancellationGeneration: 0,
        };
        mocks.claim.mockReturnValue({ status: 'claimed', lease: localPlanningLease });
        mocks.planPromptActions.mockResolvedValue({
            context: {},
            result: {
                actions: [],
                planningOutcome: {
                    kind: 'denied',
                    reason: 'No AI backend is available for this request. Configure a hosted provider in the desktop app or use a WebGPU-capable browser.',
                },
            },
            projectRevision: 'revision-planned',
        });

        await orchestratePromptChatRequest({
            userText: 'make the chorus warmer',
            requestedRoute: 'auto',
            backend: 'none',
            interactionMode: 'apply',
            options: undefined,
        });

        expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ selectedRouteId: undefined }));
        expect(mocks.claim).toHaveBeenCalledWith(
            expect.objectContaining({ workId: 'local-planning', ownerKind: 'analysis' })
        );
        expect(mocks.planPromptActions).toHaveBeenCalledWith(
            expect.objectContaining({ providerPlanning: 'disabled', onProviderResult: undefined, thread: null })
        );
        expect(mocks.readChatThreadContext).toHaveBeenCalledTimes(1);
        expect(mocks.recordAgentProviderUsage).not.toHaveBeenCalled();
        expect(mocks.appendChatMessage).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
                role: 'assistant',
                content:
                    'No AI backend is available for this request. Configure a hosted provider in the desktop app or use a WebGPU-capable browser.',
            })
        );
    });

    // The case above carries no outcome at all, and the fallback above is what an absent decision
    // reads as. A run that searched and matched nothing did decide, so it must not borrow that text.
    it('distinguishes a decided no-match from a plan that reported no outcome', async () => {
        mocks.planPromptActions.mockResolvedValue({
            context: { tracks: [], markers: [], sections: [] },
            result: { actions: [], planningOutcome: { kind: 'no-match' } },
            projectRevision: 'revision-planned',
        });

        await orchestratePromptChatRequest({
            userText: 'create a blues song with this chord progression',
            requestedRoute: 'auto',
            backend: 'webllm',
            interactionMode: 'apply',
            options: undefined,
        });

        expect(mocks.appendChatMessage).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
                role: 'assistant',
                content:
                    'No command matched the request. Note: the request mentions a chord-like term, and this batch did not add a chord.',
                error: 'No command matched the request.',
            })
        );
    });

    it.each([
        {
            userText: 'Add G7 at bar 2',
            expectedContent:
                'No command matched the request. Note: the request mentions a chord-like term, and this batch did not add a chord.',
        },
        {
            userText: 'do nothing useful',
            expectedContent: 'No command matched the request.',
        },
    ])('formats a no-match chat batch notice accurately for "$userText"', async ({ userText, expectedContent }) => {
        mocks.planPromptActions.mockResolvedValue({
            context: { tracks: [], markers: [], sections: [] },
            result: { actions: [], planningOutcome: { kind: 'no-match' } },
            projectRevision: 'revision-planned',
        });

        await orchestratePromptChatRequest({
            userText,
            requestedRoute: 'auto',
            backend: 'webllm',
            interactionMode: 'apply',
            options: undefined,
        });

        expect(mocks.appendChatMessage).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
                role: 'assistant',
                content: expectedContent,
                error: 'No command matched the request.',
            })
        );
    });

    it('writes the provider clarify questions into the chat instead of the generic no-match message', async () => {
        mocks.planPromptActions.mockResolvedValue({
            context: {},
            result: {
                actions: [],
                planningOutcome: {
                    kind: 'clarify',
                    reason: 'The request does not say which part of the mix to change.',
                    questions: ['Which tracks should change?'],
                },
            },
            projectRevision: 'revision-planned',
        });

        await orchestratePromptChatRequest({
            userText: 'make it sound better',
            requestedRoute: 'auto',
            backend: 'webllm',
            interactionMode: 'apply',
            options: undefined,
        });

        expect(mocks.appendChatMessage).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
                role: 'assistant',
                content: 'The request does not say which part of the mix to change. 1. Which tracks should change?',
            })
        );
    });

    it('writes an unsupported outcome into the chat instead of the generic no-match message', async () => {
        mocks.planPromptActions.mockResolvedValue({
            context: {},
            result: {
                actions: [],
                planningOutcome: {
                    kind: 'unsupported',
                    reason: 'No command in this project masters for vinyl.',
                    searchedIntents: ['master for vinyl'],
                },
            },
            projectRevision: 'revision-planned',
        });

        await orchestratePromptChatRequest({
            userText: 'master this for vinyl',
            requestedRoute: 'auto',
            backend: 'webllm',
            interactionMode: 'apply',
            options: undefined,
        });

        expect(mocks.appendChatMessage).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
                role: 'assistant',
                content: 'Not supported: No command in this project masters for vinyl. Searched: master for vinyl',
                error: 'Not supported: No command in this project masters for vinyl. Searched: master for vinyl',
            })
        );
    });

    it('rejects a non-claimed provider lease before planning or cancellation registration', async () => {
        mocks.claim.mockReturnValue({ status: 'already-settled' });

        await expect(
            orchestratePromptChatRequest({
                userText: 'add a track',
                requestedRoute: 'auto',
                backend: 'webllm',
                interactionMode: 'apply',
                options: undefined,
            })
        ).rejects.toThrow('Agent provider work could not be claimed: already-settled');

        expect(mocks.planPromptActions).not.toHaveBeenCalled();
        expect(mocks.bindAbortController).not.toHaveBeenCalled();
        expect(mocks.cancel).not.toHaveBeenCalled();
        expect(mocks.materializePromptCommandPlan).not.toHaveBeenCalled();
        expect(mocks.executePromptCommandPreview).not.toHaveBeenCalled();
        expect(mocks.persistPromptActionConfirmation).not.toHaveBeenCalled();
        expect(mocks.executeImmediatePromptCommand).not.toHaveBeenCalled();
    });

    it('carries the planned match selector predicate records through to the persisted confirmation', async () => {
        const matchSelectorPredicates: SemanticCommandListMatchSelectorRecord[] = [
            {
                itemId: 'selector-1',
                entity: 'track',
                match: { all: [{ roleFamily: 'drums' }] },
                quantity: { unit: 'targets', maximum: 8 },
                stableIds: ['track-kick'],
                actionPositions: [0],
            },
        ];
        mocks.planPromptActions.mockResolvedValue({
            context: {},
            result: {
                actions: [{ type: 'setTrackColor', payload: { trackId: 'track-kick', color: '#ffffff' } }],
                matchSelectorPredicates,
                executionMode: 'apply',
            },
            projectRevision: 'revision-planned',
        });
        vi.mocked(describePendingActionConfirmation).mockReturnValueOnce({
            actionLabels: ['Set kick color'],
            affectedIds: ['track-kick'],
            protectedUnchanged: [],
            content: 'Set kick color',
            risk: { level: 'bounded-reversible', reason: null },
        });
        mocks.materializePromptCommandPlan.mockReturnValue({
            status: 'prepared',
            commandGroup: 'command-group-fixture',
            parsedCommandBatch: { commands: [] },
            compiledActionExecution: {
                commandEnvelopes: ['command-envelope-fixture'],
                commandBatch: { commands: [] },
                requiresConfirmation: true,
                agentApproval: { kind: 'confirm-required' },
            },
        });

        await orchestratePromptChatRequest({
            userText: 'set the kick track color',
            requestedRoute: 'auto',
            backend: 'webllm',
            interactionMode: 'apply',
            options: undefined,
        });

        expect(mocks.persistPromptActionConfirmation).toHaveBeenCalledWith(
            expect.objectContaining({ matchSelectorPredicates })
        );
    });

    // Red when the chat route stops carrying the adopted recipes from the planned result to the approval.
    it('carries the planned adopted recipes through to the persisted confirmation', async () => {
        const adoptedRecipes = [{ recipeId: 'vocal-warm', title: 'Chest-register lift', targetId: 'track-lead' }];
        mocks.planPromptActions.mockResolvedValue({
            context: {},
            result: {
                actions: [{ type: 'setTrackColor', payload: { trackId: 'track-lead', color: '#ffffff' } }],
                adoptedRecipes,
                executionMode: 'apply',
            },
            projectRevision: 'revision-planned',
        });
        vi.mocked(describePendingActionConfirmation).mockReturnValueOnce({
            actionLabels: ['Set lead color'],
            affectedIds: ['track-lead'],
            protectedUnchanged: [],
            content: 'Set lead color',
            risk: { level: 'bounded-reversible', reason: null },
        });
        mocks.materializePromptCommandPlan.mockReturnValue({
            status: 'prepared',
            commandGroup: 'command-group-fixture',
            parsedCommandBatch: { commands: [] },
            compiledActionExecution: {
                commandEnvelopes: ['command-envelope-fixture'],
                commandBatch: { commands: [] },
                requiresConfirmation: true,
                agentApproval: { kind: 'confirm-required' },
            },
        });

        await orchestratePromptChatRequest({
            userText: 'make the lead vocal warmer',
            requestedRoute: 'auto',
            backend: 'webllm',
            interactionMode: 'apply',
            options: undefined,
        });

        expect(mocks.persistPromptActionConfirmation).toHaveBeenCalledWith(expect.objectContaining({ adoptedRecipes }));
    });

    // Red when the planned brief lines, kept positions or workflow are not recorded for a later re-preview (#7142).
    it('carries the planned brief lines, kept-direction positions and workflow through to the persisted confirmation', async () => {
        const plannedRunLines = ['- Reading "Warm": warm', '- Reading "Open": airy'];
        mocks.planPromptActions.mockResolvedValue({
            context: {},
            result: {
                actions: [{ type: 'setTrackColor', payload: { trackId: 'track-lead', color: '#ffffff' } }],
                plannedRunLines,
                keptDirectionActionIndexes: [0],
                workflowCapabilityId: 'drum-routing',
                executionMode: 'apply',
            },
            projectRevision: 'revision-planned',
        });
        vi.mocked(describePendingActionConfirmation).mockReturnValueOnce({
            actionLabels: ['Set lead color'],
            affectedIds: ['track-lead'],
            protectedUnchanged: [],
            content: 'Set lead color',
            risk: { level: 'bounded-reversible', reason: null },
        });
        mocks.materializePromptCommandPlan.mockReturnValue({
            status: 'prepared',
            commandGroup: 'command-group-fixture',
            parsedCommandBatch: { commands: [] },
            compiledActionExecution: {
                commandEnvelopes: ['command-envelope-fixture'],
                commandBatch: { commands: [] },
                requiresConfirmation: true,
                agentApproval: { kind: 'confirm-required' },
            },
        });

        await orchestratePromptChatRequest({
            userText: 'make the lead vocal warmer',
            requestedRoute: 'auto',
            backend: 'webllm',
            interactionMode: 'apply',
            options: undefined,
        });

        expect(mocks.persistPromptActionConfirmation).toHaveBeenCalledWith(
            expect.objectContaining({
                plannedRunLines,
                keptDirectionActionIndexes: [0],
                workflowCapabilityId: 'drum-routing',
            })
        );
    });
});
