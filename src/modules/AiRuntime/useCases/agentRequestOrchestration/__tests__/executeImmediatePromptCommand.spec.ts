import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandDeviceVersionsPort } from '#/app/__tests__/fillCommandRegisteredPorts';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import {
    compileVersionedCommandBatchEnvelope,
    createVerifiedBatchReceipt,
    createVersionedCommandReceipt,
    generateGroupId,
    migrateLegacyAppActionToVersionedCommandEnvelope,
    parseVersionedCommandBatchEnvelope,
    serializeVersionedCommandEnvelope,
} from '#/modules/Command/useCases';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { executeImmediatePromptCommand } from '../executeImmediatePromptCommand';

import type { executePlannedActions } from '../../executePlannedActions';
import type { issueAgentCommandApprovalBinding } from '../../issueAgentCommandApprovalBinding';

const mocks = vi.hoisted(() => ({
    captureProjectRevision: vi.fn(),
    executePlannedActions: vi.fn(),
    issueApprovalBinding: vi.fn<(input: Parameters<ApprovalBindingIssuer>[0]) => { token: string }>(() => ({
        token: 'exact-approval',
    })),
    recordReceiptSaga: vi.fn(),
    recordCommittedRecoveryFailure: vi.fn(),
    transitionPhase: vi.fn(),
    claimLease: vi.fn(),
    settleLease: vi.fn(),
    bindAbortController: vi.fn(),
    updateChatMessage: vi.fn(),
}));

type ApprovalBindingIssuer = typeof issueAgentCommandApprovalBinding;
type AgentApproval = Parameters<ApprovalBindingIssuer>[0]['approval'];

function buildAgentApproval(sourceRevision: string): AgentApproval {
    return {
        schemaVersion: 1,
        explicitApprovalRequired: false,
        actionHashes: [],
        sourceRevision,
        targetFingerprints: {},
        advertisedTargetFingerprints: {},
        consequences: {
            audioUpload: false,
            fileAccess: false,
            maxImportedAssets: 0,
            maxRenderJobs: 0,
            remoteGeneration: false,
        },
        localActorId: 'standalone',
        policy: {
            decision: 'allow',
            reasons: [],
            requiredTrustMode: 'apply-reversible',
            risk: 'bounded-reversible',
        },
    };
}

vi.mock('#/modules/CrdtDocument/useCases', () => ({
    projectRevisionMatchesLiveWithinProjection: vi.fn(() => {
        throw new Error('Unexpected selection render admission in this fixture');
    }),
    settlePendingProjectWritesAndCaptureRevision: vi.fn(() => {
        throw new Error('Unexpected selection render admission in this fixture');
    }),
    commandSourcePublicationMatches: vi.fn<
        typeof import('#/modules/CrdtDocument/useCases').commandSourcePublicationMatches
    >(() => false),
    stageCommandSourcePublication: vi.fn<
        typeof import('#/modules/CrdtDocument/useCases').stageCommandSourcePublication
    >(() => () => undefined),
    hasForeignPendingProjectWrites: vi.fn(() => false),
    captureDurableDocumentWitness: vi.fn(() => ''),
    captureProjectMutationAuthorization: vi.fn(() => () => true),
    captureProjectRootIdentity: vi.fn<() => string>(() => 'root-identity'),
    captureProjectIdentity: vi.fn<() => string>(() => 'document-identity'),
    readOwnedProjectPublications: vi.fn(() => []),
    captureRootDocumentHeads: vi.fn(() => []),
    readRootListItemWritesSince: vi.fn(() => ({ status: 'absent' as const })),
    captureProjectRevision: mocks.captureProjectRevision,
    createCrdtDoc: vi.fn(),
    DOC_BRANCHES: '__branches__',
    DOC_PREFIX_ROOT: 'root',
    getCrdtDoc: vi.fn(),
    getCrdtDocIds: vi.fn(),
    hasCrdtDoc: vi.fn(),
    mutateCrdtDoc: vi.fn(),
    persistCrdtProject: vi.fn(),
    beginBranchSession: vi.fn(),
    projectRevisionMatchesLiveIgnoringCommandCheckpoint: vi.fn(() => true),
    projectRevisionMatchesLiveIgnoringSaveWrites: vi.fn(() => true),
    rootHeadsMatchLiveIgnoringSaveWrites: vi.fn(() => false),
    removeCrdtDoc: vi.fn(),
    projectBranchSession: vi.fn(),
    replaceCrdtDoc: vi.fn(),
    replaceCrdtDocInLineage: vi.fn(),
    endBranchSession: vi.fn(),
    runCrdtPersistenceBarrier: vi.fn(),
    sanitizeIncomingCrdtDocument: vi.fn(),
    readDocumentOrigins: vi.fn(() => []),
    setupProjectionBridge: vi.fn(),
    subscribeToCrdtChanges: vi.fn(),
    waitForCrdtDocumentTransition: vi.fn(),
}));
vi.mock('../../executePlannedActions', () => ({ executePlannedActions: mocks.executePlannedActions }));
vi.mock('../../issueAgentCommandApprovalBinding', () => ({
    issueAgentCommandApprovalBinding: mocks.issueApprovalBinding,
}));
vi.mock('../../recordAgentRunReceiptSaga', () => ({ recordAgentRunReceiptSaga: mocks.recordReceiptSaga }));
vi.mock('../../agentRunLifecycle', () => ({
    agentRunLifecycle: {
        transitionPhase: mocks.transitionPhase,
        updateBatchStatus: vi.fn(),
        recordCommittedRecoveryFailure: mocks.recordCommittedRecoveryFailure,
    },
}));
vi.mock('../../agentRunWorkLease', () => ({
    agentRunWorkLease: { claim: mocks.claimLease, settle: mocks.settleLease },
}));
vi.mock('../../cancelAgentRun', () => ({
    agentRunCancellation: { bindAbortController: mocks.bindAbortController, cancel: vi.fn() },
}));
vi.mock('../../../stores/chatStore', () => ({ updateChatMessage: mocks.updateChatMessage }));
vi.mock('../settleAgentRunWorkLeaseSafely', () => ({
    AGENT_RUN_PERSISTENCE_WARNING: 'persistence warning',
    settleAgentRunWorkLeaseSafely: () => ({ accepted: true, warning: null }),
}));

type PlannedResult = Awaited<ReturnType<typeof executePlannedActions>>;

const action = { type: 'setTempo', payload: { bpm: 128 } } satisfies AppAction;

async function createFixture() {
    const command = migrateLegacyAppActionToVersionedCommandEnvelope({
        action,
        expectedEffect: 'Set tempo',
        normalizedProjectRevision: 'revision-R1',
    });
    const commandBatch = compileVersionedCommandBatchEnvelope({
        runId: 'run-immediate',
        batchId: 'batch-immediate',
        projectId: 'project-immediate',
        baseRevision: 'revision-R1',
        intent: 'Set tempo',
        commands: [serializeVersionedCommandEnvelope(command)],
    });
    const parsedCommandBatch = parseVersionedCommandBatchEnvelope(commandBatch.serialized, commandBatch.authority);
    if (parsedCommandBatch.status === 'invalid') {
        throw new Error(parsedCommandBatch.reason);
    }
    const commandEnvelope = parsedCommandBatch.envelope.commands[0];
    if (!commandEnvelope) {
        throw new Error('Expected one command.');
    }
    const receipt = createVerifiedBatchReceipt({
        contentHash: 'committed-receipt',
        envelope: parsedCommandBatch.envelope,
        observedBaseRevision: 'revision-R1',
        resultingRevision: 'revision-R2',
        result: {
            status: 'committed',
            actions: [
                {
                    action,
                    receipt: createVersionedCommandReceipt({
                        envelope: commandEnvelope,
                        compensation: { available: false, strategy: 'none' },
                    }),
                },
            ],
        },
    });
    return { commandBatch, parsedCommandBatch, receipt };
}

describe('executeImmediatePromptCommand', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        // The full dispatch fill reads CrdtDocument ports this file's use-case mock leaves out.
        fillCommandDeviceVersionsPort();
        registerHandlerMap(getTransportHandlers());
        mocks.captureProjectRevision.mockReturnValue('revision-R2');
        mocks.claimLease.mockReturnValue({ status: 'claimed', lease: { leaseId: 'lease-immediate' } });
        mocks.bindAbortController.mockReturnValue(vi.fn());
    });

    afterEach(() => {
        clearHandlerRegistry();
    });

    it('persists the finalized revision after deferred execution despite a later project mutation', async () => {
        const { commandBatch, parsedCommandBatch, receipt } = await createFixture();
        let completeExecution: ((result: PlannedResult) => void) | undefined;
        mocks.executePlannedActions.mockImplementation(
            () =>
                new Promise<PlannedResult>((resolve) => {
                    completeExecution = resolve;
                })
        );

        const execution = executeImmediatePromptCommand({
            runId: 'run-immediate',
            prompt: 'Set tempo',
            actions: [action],
            assistantMessageId: 'assistant-immediate',
            abortController: new AbortController(),
            projectRevision: 'revision-R1',
            executionMode: 'atomic',
            group: generateGroupId('Set tempo'),
            agentApproval: buildAgentApproval('revision-R1'),
            commandBatch,
            parsedCommandBatch,
            onExecutionSettlementWarning: vi.fn(),
        });
        await vi.waitFor(() => expect(mocks.executePlannedActions).toHaveBeenCalledOnce());
        mocks.captureProjectRevision.mockReturnValue('revision-R3');
        completeExecution?.({
            status: 'committed',
            actions: [{ actionType: 'setTempo', label: 'Set tempo' }],
            receipt,
            committedRevision: 'revision-R2',
        });

        await expect(execution).resolves.toBe(receipt);
        expect(mocks.recordReceiptSaga).toHaveBeenCalledWith(
            expect.objectContaining({ committedRevision: 'revision-R2', receipt })
        );
        expect(mocks.captureProjectRevision).not.toHaveBeenCalled();
    });

    // The thread reads a direct commit through the batch its message names, so only a batch that
    // changed project state may name it; a runtime-only batch must leave the message unstamped.
    it.each([
        { status: 'committed', stamped: true },
        { status: 'executed', stamped: false },
    ] as const)('names the batch on its message only when it $status a project change', async ({ status, stamped }) => {
        const { commandBatch, parsedCommandBatch, receipt } = await createFixture();
        mocks.executePlannedActions.mockResolvedValue({
            status,
            actions: [{ actionType: 'setTempo', label: 'Set tempo' }],
            receipt,
        });

        await executeImmediatePromptCommand({
            runId: 'run-immediate',
            prompt: 'Set tempo',
            actions: [action],
            assistantMessageId: 'assistant-immediate',
            abortController: new AbortController(),
            projectRevision: 'revision-R1',
            executionMode: 'atomic',
            group: generateGroupId('Set tempo'),
            agentApproval: buildAgentApproval('revision-R1'),
            commandBatch,
            parsedCommandBatch,
            onExecutionSettlementWarning: vi.fn(),
        });

        const batchStamps = mocks.updateChatMessage.mock.calls.flatMap(([, update]) =>
            'agentBatchId' in update ? [update.agentBatchId] : []
        );
        expect(mocks.recordReceiptSaga).toHaveBeenCalledOnce();
        expect(batchStamps).toEqual(stamped ? ['batch-immediate'] : []);
    });

    it('does not project the ambient revision as provenance for an idempotent replay result', async () => {
        const { commandBatch, parsedCommandBatch, receipt } = await createFixture();
        mocks.captureProjectRevision.mockReturnValue('revision-R3');
        mocks.executePlannedActions.mockResolvedValue({ status: 'committed', actions: [], receipt });

        await executeImmediatePromptCommand({
            runId: 'run-immediate',
            prompt: 'Set tempo',
            actions: [action],
            assistantMessageId: 'assistant-immediate',
            abortController: new AbortController(),
            projectRevision: 'revision-R1',
            executionMode: 'atomic',
            group: generateGroupId('Set tempo'),
            agentApproval: buildAgentApproval('revision-R1'),
            commandBatch,
            parsedCommandBatch,
            onExecutionSettlementWarning: vi.fn(),
        });

        expect(mocks.recordReceiptSaga).toHaveBeenCalledOnce();
        expect(mocks.recordReceiptSaga.mock.calls[0]?.[0]).not.toHaveProperty('committedRevision');
        expect(mocks.captureProjectRevision).not.toHaveBeenCalled();
    });

    it('shows and persists unavailable exact commit provenance without completing the run', async () => {
        const { commandBatch, parsedCommandBatch, receipt } = await createFixture();
        mocks.executePlannedActions.mockResolvedValue({
            status: 'committed',
            actions: [{ actionType: 'setTempo', label: 'Set tempo' }],
            receipt,
            finalizationEvidenceFailure: 'revision capture failed at commit',
        });

        await expect(
            executeImmediatePromptCommand({
                runId: 'run-immediate',
                prompt: 'Set tempo',
                actions: [action],
                assistantMessageId: 'assistant-immediate',
                abortController: new AbortController(),
                projectRevision: 'revision-R1',
                executionMode: 'atomic',
                group: generateGroupId('Set tempo'),
                agentApproval: buildAgentApproval('revision-R1'),
                commandBatch,
                parsedCommandBatch,
                onExecutionSettlementWarning: vi.fn(),
            })
        ).resolves.toBe(receipt);

        expect(mocks.recordReceiptSaga).not.toHaveBeenCalled();
        expect(mocks.recordCommittedRecoveryFailure).toHaveBeenCalledWith(
            expect.objectContaining({
                runId: 'run-immediate',
                receipt,
                completesRun: false,
                error: expect.objectContaining({ category: 'internal', workId: null }),
            })
        );
        expect(mocks.updateChatMessage).toHaveBeenCalledWith(
            'assistant-immediate',
            expect.objectContaining({
                error: expect.stringContaining(
                    'finalization evidence is unavailable: revision capture failed at commit'
                ),
            })
        );
        expect(mocks.captureProjectRevision).not.toHaveBeenCalled();
    });

    it('settles a stale-shaped allow-policy rejection as invalidated with the unified sentence', async () => {
        const { commandBatch, parsedCommandBatch } = await createFixture();
        const rejection = { reason: 'The approved source revision is stale.', stale: true };
        mocks.issueApprovalBinding.mockImplementation(({ onRejection }) => {
            onRejection?.(rejection);
            return { token: 'exact-approval' };
        });
        let observedBySettlement: { reason: string; stale: boolean } | null | 'not-read' = 'not-read';
        mocks.executePlannedActions.mockImplementation(async (input) => {
            observedBySettlement = input.getApprovalBindingRejection?.() ?? null;
            return {
                status: 'invalidated',
                reason: 'The project changed after this proposal was created. Review and submit the command again.',
            };
        });

        await executeImmediatePromptCommand({
            runId: 'run-immediate',
            prompt: 'Set tempo',
            actions: [action],
            assistantMessageId: 'assistant-immediate',
            abortController: new AbortController(),
            projectRevision: 'revision-R1',
            executionMode: 'atomic',
            group: generateGroupId('Set tempo'),
            agentApproval: buildAgentApproval('revision-R1'),
            commandBatch,
            parsedCommandBatch,
            onExecutionSettlementWarning: vi.fn(),
        });

        expect(observedBySettlement).toEqual(rejection);
        expect(mocks.issueApprovalBinding).toHaveBeenCalledWith(
            expect.objectContaining({
                approval: expect.objectContaining({ sourceRevision: 'revision-R1' }),
                commandBatch,
            })
        );
        expect(mocks.executePlannedActions).toHaveBeenCalledWith(
            expect.objectContaining({
                commandBatch: expect.objectContaining({ approvalBinding: { token: 'exact-approval' } }),
            })
        );
        expect(mocks.updateChatMessage).toHaveBeenCalledWith(
            'assistant-immediate',
            expect.objectContaining({
                error: 'The project changed after this proposal was created. Review and submit the command again.',
                content: expect.stringContaining('The project changed before this command could commit.'),
            })
        );
    });

    it('renders a genuine allow-policy rejection through the failed settlement branch', async () => {
        const { commandBatch, parsedCommandBatch } = await createFixture();
        mocks.executePlannedActions.mockResolvedValue({
            status: 'failed',
            reason: 'The approved action hashes no longer match.',
        });

        await executeImmediatePromptCommand({
            runId: 'run-immediate',
            prompt: 'Set tempo',
            actions: [action],
            assistantMessageId: 'assistant-immediate',
            abortController: new AbortController(),
            projectRevision: 'revision-R1',
            executionMode: 'atomic',
            group: generateGroupId('Set tempo'),
            agentApproval: buildAgentApproval('revision-R1'),
            commandBatch,
            parsedCommandBatch,
            onExecutionSettlementWarning: vi.fn(),
        });

        expect(mocks.updateChatMessage).toHaveBeenCalledWith(
            'assistant-immediate',
            expect.objectContaining({
                error: 'The approved action hashes no longer match.',
                content: expect.stringContaining(
                    'Failed to execute prompt command atomically: The approved action hashes no longer match.'
                ),
            })
        );
    });

    it('executes on the compile-minted binding when no compiled approval is available', async () => {
        const { commandBatch, parsedCommandBatch } = await createFixture();
        mocks.executePlannedActions.mockResolvedValue({ status: 'no-op' });

        await executeImmediatePromptCommand({
            runId: 'run-immediate',
            prompt: 'Set tempo',
            actions: [action],
            assistantMessageId: 'assistant-immediate',
            abortController: new AbortController(),
            projectRevision: 'revision-R1',
            executionMode: 'atomic',
            group: generateGroupId('Set tempo'),
            commandBatch,
            parsedCommandBatch,
            onExecutionSettlementWarning: vi.fn(),
        });

        expect(mocks.issueApprovalBinding).not.toHaveBeenCalled();
        const input = mocks.executePlannedActions.mock.calls[0]?.[0];
        expect(input?.commandBatch).toBe(commandBatch);
        expect(input?.commandBatch).not.toHaveProperty('approvalBinding');
    });

    it.each(['committed', 'executed'] as const)(
        'forwards unplannedChordNotice and appends it to chat content on %s without setting error',
        async (status) => {
            const { commandBatch, parsedCommandBatch, receipt } = await createFixture();
            const notice = 'Note: the request mentions a chord-like term, and this batch did not add a chord.';
            mocks.executePlannedActions.mockResolvedValue({
                status,
                actions: [{ actionType: 'setTempo', label: 'Set tempo' }],
                receipt,
            });

            await executeImmediatePromptCommand({
                runId: 'run-immediate',
                prompt: 'Add G7 at bar 2 and set tempo to 128',
                actions: [action],
                assistantMessageId: 'assistant-immediate',
                abortController: new AbortController(),
                projectRevision: 'revision-R1',
                executionMode: 'atomic',
                group: generateGroupId('Set tempo'),
                unplannedChordNotice: notice,
                agentApproval: buildAgentApproval('revision-R1'),
                commandBatch,
                parsedCommandBatch,
                onExecutionSettlementWarning: vi.fn(),
            });

            expect(mocks.executePlannedActions).toHaveBeenCalledWith(
                expect.objectContaining({ unplannedChordNotice: notice })
            );
            expect(mocks.updateChatMessage).toHaveBeenCalledWith(
                'assistant-immediate',
                expect.objectContaining({
                    error: undefined,
                    content: expect.stringContaining(`\n\n${notice}`),
                })
            );
        }
    );

    it('omits unplannedChordNotice on an idempotent replay that executed zero actions', async () => {
        const { commandBatch, parsedCommandBatch, receipt } = await createFixture();
        const notice = 'Note: the request mentions a chord-like term, and this batch did not add a chord.';
        mocks.executePlannedActions.mockResolvedValue({
            status: 'committed',
            actions: [],
            receipt,
        });

        await executeImmediatePromptCommand({
            runId: 'run-immediate',
            prompt: 'Add G7 at bar 2 and set tempo to 128',
            actions: [action],
            assistantMessageId: 'assistant-immediate',
            abortController: new AbortController(),
            projectRevision: 'revision-R1',
            executionMode: 'atomic',
            group: generateGroupId('Set tempo'),
            unplannedChordNotice: notice,
            agentApproval: buildAgentApproval('revision-R1'),
            commandBatch,
            parsedCommandBatch,
            onExecutionSettlementWarning: vi.fn(),
        });

        expect(mocks.updateChatMessage).toHaveBeenCalledWith(
            'assistant-immediate',
            expect.objectContaining({
                error: undefined,
                content: 'Executed:\n\n',
            })
        );
    });
});
