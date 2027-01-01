import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';

import { beginConfirmedCommandExecution } from '../beginConfirmedCommandExecution';
import { retainedRenderReceipts } from '../retainedRenderReceipts';

import type { createVerifiedBatchReceipt } from '#/modules/Command/useCases';
import type { AgentRenderReceipt } from '#/utils/agentRenderReceipt';
import type { AgentRunWorkLease } from '../../../models/AgentRun';
import type { ProjectContext, ProjectContextTrack } from '../../../models/ProjectContext';
import type { PendingAppActionConfirmation } from '../../../stores/pendingActionConfirmationStore';

type CommandVerifiedBatchReceipt = ReturnType<typeof createVerifiedBatchReceipt>;
type AdmitAgentRenderReceipt = typeof import('#/modules/Arrangement/useCases').admitAgentRenderReceipt;
type AgentSectionRenderArtifact = ReturnType<
    typeof import('#/modules/AudioRendering/useCases').getAgentSectionRenderArtifacts
>[number];
type FailApprovalPreflight =
    typeof import('../confirmationTerminalSettlement').confirmationTerminalSettlement.failApprovalPreflight;
type InvalidateForProjectChange =
    typeof import('../confirmationTerminalSettlement').confirmationTerminalSettlement.invalidateForProjectChange;
type ValidateAgentRiskApproval = typeof import('../../validateAgentRiskApproval').validateAgentRiskApproval;
type GetPlannedActionAffectedIds = typeof import('../../getPlannedActionAffectedIds').getPlannedActionAffectedIds;
type GetPlannedActionAffectedIdsWithOwners =
    typeof import('../../getPlannedActionAffectedIdsWithOwners').getPlannedActionAffectedIdsWithOwners;
type PendingProtectedTarget = PendingAppActionConfirmation['protectedUnchanged'][number];
type GetProjectContext = typeof import('../../getProjectContext').getProjectContext;

const mocks = vi.hoisted(() => ({
    allowYeastBypass: false,
    admitReceipt: vi.fn<AdmitAgentRenderReceipt>(),
    captureRevision: vi.fn(() => 'revision-1'),
    claimLease: vi.fn(),
    failPreflight: vi.fn<FailApprovalPreflight>(),
    getAffectedIds: vi.fn<GetPlannedActionAffectedIds>(() => []),
    getAffectedIdsWithOwners: vi.fn<GetPlannedActionAffectedIdsWithOwners>(),
    getArtifacts: vi.fn<() => Pick<AgentSectionRenderArtifact, 'jobId'>[]>(),
    getRun: vi.fn(),
    getContext: vi.fn<GetProjectContext>(),
    invalidate: vi.fn<InvalidateForProjectChange>(),
    parseBatch: vi.fn(),
    readYeastOwner: vi.fn(),
    revisionMatches: vi.fn<(revision: string) => boolean>(),
    reserveBudget: vi.fn(),
    transitionToExecuting: vi.fn(),
    updateConfirmation: vi.fn(),
    updateMessage: vi.fn(),
    validateApproval: vi.fn<ValidateAgentRiskApproval>(() => ({ status: 'valid' })),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Command/useCases')>();
    return {
        ...actual,
        executeUserAppAction: vi.fn(),
        parseVersionedCommandBatchEnvelope: mocks.parseBatch,
        isProviderWithheldAppActionType: (type: string) => {
            if (type === 'setYeastProcessorBypass' && mocks.allowYeastBypass) {
                return false;
            }
            return actual.isProviderWithheldAppActionType(type);
        },
    };
});
vi.mock('#/modules/Project/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Project/useCases')>()),
    readYeastDeviceControls: mocks.readYeastOwner,
}));
vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    admitAgentRenderReceipt: mocks.admitReceipt,
}));
vi.mock('#/modules/AudioRendering/useCases', () => ({ getAgentSectionRenderArtifacts: mocks.getArtifacts }));
vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    captureProjectRevision: mocks.captureRevision,
    projectRevisionMatchesLiveIgnoringSaveWrites: mocks.revisionMatches,
}));
vi.mock('../../../stores/chatStore', () => ({ updateChatMessage: mocks.updateMessage }));
vi.mock('../../../stores/pendingActionConfirmationStore', () => ({
    updatePendingActionConfirmationStatus: mocks.updateConfirmation,
}));
vi.mock('../../agentRunLifecycle', () => ({ agentRunLifecycle: { get: mocks.getRun } }));
vi.mock('../../agentRunWorkLease', () => ({ agentRunWorkLease: { claim: mocks.claimLease } }));
vi.mock('../../agentWorkBudget', () => ({ agentWorkBudget: { reserveCommandWork: mocks.reserveBudget } }));
vi.mock('../../getPlannedActionAffectedIds', () => ({ getPlannedActionAffectedIds: mocks.getAffectedIds }));
vi.mock('../../getPlannedActionAffectedIdsWithOwners', () => ({
    getPlannedActionAffectedIdsWithOwners: mocks.getAffectedIdsWithOwners,
}));
vi.mock('../../getProjectContext', () => ({ getProjectContext: mocks.getContext }));
vi.mock('../../validateAgentRiskApproval', () => ({ validateAgentRiskApproval: mocks.validateApproval }));
vi.mock('../agentRunExecutionSettlement', () => ({
    agentRunExecutionSettlement: { transitionToExecuting: mocks.transitionToExecuting },
}));
vi.mock('../confirmationTerminalSettlement', () => ({
    confirmationTerminalSettlement: {
        failApprovalPreflight: mocks.failPreflight,
        invalidateForProjectChange: mocks.invalidate,
    },
}));

const commandBatch = {
    serialized: 'batch-serialized',
    authority: {
        projectId: 'project-1',
        baseRevision: 'revision-1',
        scope: { targetIds: [], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
        grants: {
            allowedOperationPrefixes: [],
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
} satisfies NonNullable<PendingAppActionConfirmation['approvalSnapshot']['commandBatch']>;

const confirmation = {
    id: 'confirmation-1',
    runId: 'run-1',
    prompt: 'Add an effect',
    assistantMessageId: 'assistant-1',
    actionLabels: ['Add an effect'],
    affectedIds: [],
    protectedUnchanged: [],
    risk: null,
    executedActions: [],
    status: 'proposed',
    error: null,
    supersedes: null,
    supersededBy: null,
    followUpProjectRevision: null,
    followUpStatus: null,
    createdAt: 0,
    resolvedAt: null,
    kind: 'app_actions',
    projectRevision: 'revision-1',
    actions: [],
    approvalSnapshot: {
        actions: [],
        actionLabels: ['Add an effect'],
        commandBatch,
        agentApproval: {
            schemaVersion: 1,
            explicitApprovalRequired: true,
            actionHashes: [],
            sourceRevision: 'revision-1',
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
                decision: 'confirm',
                reasons: [],
                requiredTrustMode: 'apply-reversible',
                risk: 'bounded-reversible',
            },
        },
        protectedUnchanged: [],
    },
    executionMode: 'atomic',
    groupId: 'group-1',
    groupLabel: 'Add an effect',
} satisfies PendingAppActionConfirmation;

const parsedBatch = {
    status: 'valid' as const,
    envelope: {
        batchId: 'batch-1',
        idempotencyKey: 'idempotency-1',
        commands: [],
    },
};

const lease = {
    leaseId: 'lease-1',
    runId: 'run-1',
    workId: 'batch-1',
    attempt: 1,
    ownerKind: 'command',
    cancellationGeneration: 0,
    idempotencyKey: 'idempotency-1',
    receiptIdentity: 'command:run-1:batch-1',
    cleanupOwner: 'command-executor',
    idempotent: true,
    retriable: false,
    claimedAt: 0,
    terminalState: null,
    settledAt: null,
} satisfies AgentRunWorkLease;

const protectedAction = {
    type: 'setTrackGain',
    payload: { trackId: 'track-protected', gain: 0.8, expectedGain: 1 },
} satisfies PendingAppActionConfirmation['actions'][number];

const protectedTarget = { id: 'track-protected', name: 'Protected track' } satisfies PendingProtectedTarget;

const RENDER_PROVENANCE = {
    jobId: 'job-verse',
    sectionId: 'section-verse',
    sectionName: 'Verse',
    startBeat: 8,
    endBeat: 16,
    sampleRate: 44_100,
    tailSeconds: 0,
    sourceRevision: 'revision-1',
};

const gatedAction = {
    type: 'bounceSelection',
    payload: {
        trackId: 'track-verse',
        startBeat: RENDER_PROVENANCE.startBeat,
        endBeat: RENDER_PROVENANCE.endBeat,
    },
} satisfies PendingAppActionConfirmation['actions'][number];

const renderedReceipt = {
    phase: 'rendered',
    owner: { runId: 'run-1', workId: 'render-work', leaseId: 'render-lease', cancellationGeneration: 0 },
    provenance: RENDER_PROVENANCE,
    contentAddress: 'content-address-1',
    frameCount: 4,
    channelCount: 2,
    renderedAt: 10,
} satisfies AgentRenderReceipt;

function execute(options: { priorVerifiedBatchReceipt?: CommandVerifiedBatchReceipt | null } = {}) {
    return beginConfirmedCommandExecution({
        confirmation,
        priorVerifiedBatchReceipt: options.priorVerifiedBatchReceipt ?? null,
        recoveringPendingEffects: false,
    });
}

async function expectAuthorizationPreflightFailure(
    currentConfirmation: PendingAppActionConfirmation,
    reason: string
): Promise<void> {
    const result = beginConfirmedCommandExecution({
        confirmation: currentConfirmation,
        priorVerifiedBatchReceipt: null,
        recoveringPendingEffects: false,
    });

    expect(result.status).toBe('settled');
    if (result.status !== 'settled') {
        throw new Error('Expected authorization preflight rejection to settle.');
    }
    await result.result;
    expect(mocks.failPreflight).toHaveBeenCalledWith(currentConfirmation, reason, 'authorization');
    expect(mocks.parseBatch).not.toHaveBeenCalled();
    expect(mocks.reserveBudget).not.toHaveBeenCalled();
    expect(mocks.claimLease).not.toHaveBeenCalled();
    expect(mocks.updateConfirmation).not.toHaveBeenCalled();
    expect(mocks.transitionToExecuting).not.toHaveBeenCalled();
    expect(mocks.updateMessage).not.toHaveBeenCalled();
}

async function createVerifiedRecoveryReceipt(): Promise<CommandVerifiedBatchReceipt> {
    const commandUseCases =
        await vi.importActual<typeof import('#/modules/Command/useCases')>('#/modules/Command/useCases');
    const action = { type: 'setTempo', payload: { bpm: 132 } } as const;
    const command = commandUseCases.createVersionedCommandEnvelope({
        action,
        availableDeviceVersions: {},
        expectedEffect: 'Tempo changes to 132 BPM.',
        groupId: 'batch-verified',
        normalizedProjectRevision: 'revision-1',
        objectReferences: [],
        parameterUnits: [{ argument: 'bpm', unit: 'beats-per-minute' }],
        reason: 'Apply the confirmed tempo change.',
        time: [],
    });
    const compiled = commandUseCases.compileVersionedCommandBatchEnvelope({
        runId: 'run-verified',
        batchId: 'batch-verified',
        projectId: 'project-1',
        baseRevision: 'revision-1',
        intent: 'Set tempo to 132 BPM.',
        commands: [commandUseCases.serializeVersionedCommandEnvelope(command)],
    });
    const parsed = commandUseCases.parseVersionedCommandBatchEnvelope(compiled.serialized, compiled.authority);
    if (parsed.status === 'invalid') {
        throw new Error(parsed.reason);
    }
    return commandUseCases.createVerifiedBatchReceipt({
        contentHash: 'verified-recovery-receipt',
        envelope: parsed.envelope,
        observedBaseRevision: 'revision-1',
        resultingRevision: 'revision-2',
        result: {
            status: 'committed-with-warning',
            actions: [],
            warning: 'The committed render remains pending.',
            warningDetails: [
                {
                    kind: 'external-effect',
                    message: 'The committed render remains pending.',
                    commandId: command.commandId,
                    pendingEffect: {
                        commandId: command.commandId,
                        operation: 'setTempo',
                        reason: 'The committed render remains pending.',
                        state: 'pending',
                        kind: 'external-effect',
                        remediation: 'reconcile',
                    },
                },
            ],
        },
    });
}

beforeEach(() => {
    vi.clearAllMocks();
    mocks.allowYeastBypass = false;
    mocks.getAffectedIdsWithOwners.mockImplementation((action) => mocks.getAffectedIds(action));
    mocks.admitReceipt.mockReturnValue({ status: 'admitted', action: gatedAction });
    mocks.getArtifacts.mockReturnValue([{ jobId: RENDER_PROVENANCE.jobId }]);
    mocks.getRun.mockReturnValue({ runId: confirmation.runId, cancellation: { generation: 0 } });
    mocks.parseBatch.mockReturnValue(parsedBatch);
    mocks.readYeastOwner.mockReset();
    mocks.revisionMatches.mockImplementation((revision) => revision === 'revision-1');
    mocks.reserveBudget.mockReturnValue({ status: 'reserved', estimates: [{ category: 'maxCommands', amount: 1 }] });
    mocks.claimLease.mockReturnValue({ status: 'claimed', lease });
    mocks.failPreflight.mockResolvedValue({ status: 'failed', reason: 'preflight failed' });
    mocks.invalidate.mockResolvedValue({
        status: 'invalidated',
        reason: 'The project changed after this proposal was created. Review and submit the command again.',
    });
});

describe('beginConfirmedCommandExecution', () => {
    it('should settle approval failures before parsing, budget reservation, lease claim, or accepted writes', async () => {
        mocks.validateApproval.mockReturnValueOnce({
            status: 'invalid',
            reason: 'approval is stale',
            stale: false,
        });

        const result = execute();

        expect(result.status).toBe('settled');
        if (result.status !== 'settled') {
            throw new Error('Expected approval rejection to settle.');
        }
        await expect(result.result).resolves.toEqual({ status: 'failed', reason: 'preflight failed' });
        expect(mocks.failPreflight).toHaveBeenCalledWith(confirmation, 'approval is stale', 'authorization');
        expect(mocks.invalidate).not.toHaveBeenCalled();
        expect(mocks.parseBatch).not.toHaveBeenCalled();
        expect(mocks.reserveBudget).not.toHaveBeenCalled();
        expect(mocks.claimLease).not.toHaveBeenCalled();
        expect(mocks.updateConfirmation).not.toHaveBeenCalled();
    });

    it('settles a stale-proposal approval rejection as invalidated with the guard reason kept as internal detail', async () => {
        mocks.validateApproval.mockReturnValueOnce({
            status: 'invalid',
            reason: 'The approved source revision is stale.',
            stale: true,
        });
        mocks.invalidate.mockResolvedValueOnce({
            status: 'invalidated',
            reason: 'The project changed after this proposal was created. Review and submit the command again.',
            detail: 'The approved source revision is stale.',
        });

        const result = execute();

        expect(result.status).toBe('settled');
        if (result.status !== 'settled') {
            throw new Error('Expected the stale-proposal rejection to settle.');
        }
        await expect(result.result).resolves.toEqual({
            status: 'invalidated',
            reason: 'The project changed after this proposal was created. Review and submit the command again.',
            detail: 'The approved source revision is stale.',
        });
        expect(mocks.invalidate).toHaveBeenCalledWith(confirmation, 'The approved source revision is stale.');
        expect(mocks.failPreflight).not.toHaveBeenCalled();
        expect(mocks.parseBatch).not.toHaveBeenCalled();
        expect(mocks.reserveBudget).not.toHaveBeenCalled();
        expect(mocks.claimLease).not.toHaveBeenCalled();
        expect(mocks.updateConfirmation).not.toHaveBeenCalled();
        expect(mocks.transitionToExecuting).not.toHaveBeenCalled();
        expect(mocks.updateMessage).not.toHaveBeenCalled();
    });

    it('keeps a genuine approval rejection that is not stale-shaped on the failed preflight disposition', async () => {
        mocks.validateApproval.mockReturnValueOnce({
            status: 'invalid',
            reason: 'The approved action hashes no longer match.',
            stale: false,
        });

        await expectAuthorizationPreflightFailure(confirmation, 'The approved action hashes no longer match.');
        expect(mocks.invalidate).not.toHaveBeenCalled();
    });

    it('validates approval against the confirmed revision when only a command checkpoint or a save drifted', () => {
        mocks.captureRevision.mockReturnValueOnce('revision-with-checkpoint-drift');
        mocks.revisionMatches.mockImplementationOnce((revision) => revision === confirmation.projectRevision);

        const result = execute();

        expect(result.status).toBe('ready');
        expect(mocks.revisionMatches).toHaveBeenCalledWith(confirmation.projectRevision);
        expect(mocks.validateApproval).toHaveBeenCalledWith(
            expect.objectContaining({ currentRevision: confirmation.projectRevision })
        );
        expect(mocks.captureRevision).not.toHaveBeenCalled();
    });

    it('should settle a confirmation without an exact risk approval binding before admission continues', async () => {
        const confirmationWithoutApproval = {
            ...confirmation,
            approvalSnapshot: { ...confirmation.approvalSnapshot, agentApproval: undefined },
        } satisfies PendingAppActionConfirmation;

        await expectAuthorizationPreflightFailure(
            confirmationWithoutApproval,
            'The command batch has no exact risk approval binding.'
        );
    });

    it('should settle immutable proposal drift that does not target a protected current object', async () => {
        const driftedConfirmation = {
            ...confirmation,
            actionLabels: ['A changed action label'],
        } satisfies PendingAppActionConfirmation;

        await expectAuthorizationPreflightFailure(
            driftedConfirmation,
            'The executable action batch no longer matches the approved proposal.'
        );
    });

    it('should settle an approved snapshot that targets a protected object', async () => {
        const protectedConfirmation = {
            ...confirmation,
            actions: [protectedAction],
            protectedUnchanged: [protectedTarget],
            approvalSnapshot: {
                ...confirmation.approvalSnapshot,
                actions: [protectedAction],
                protectedUnchanged: [protectedTarget],
            },
        } satisfies PendingAppActionConfirmation;
        mocks.getAffectedIds.mockReturnValueOnce([]).mockReturnValueOnce([protectedTarget.id]);

        await expectAuthorizationPreflightFailure(
            protectedConfirmation,
            'The approved action batch targets protected IDs: track-protected.'
        );
    });

    describe('protected tracks reached through the objects a command targets', () => {
        const owners = {
            protectedTrack: { id: 'track-protected', name: 'Protected track' },
            otherTrack: { id: 'track-other', name: 'Other track' },
        };

        function createContextTrack(id: string, name: string, deviceId: string): ProjectContextTrack {
            return {
                id,
                name,
                kind: 'audio',
                muted: false,
                soloed: false,
                soloSafe: false,
                armed: false,
                gain: 0.8,
                pan: 0,
                automationMode: 'read',
                clipCount: 0,
                deviceCount: 1,
                clips: [],
                devices: [{ id: deviceId, type: 'builtin-compressor', bypassed: false }],
            };
        }

        const liveContext = {
            tempo: 120,
            timeSignature: [4, 4],
            isPlaying: false,
            isRecording: false,
            isLooping: false,
            loopStart: 0,
            loopEnd: 16,
            punchInEnabled: false,
            punchInBeat: 0,
            punchOutBeat: 16,
            metronomeEnabled: false,
            metronomeVolume: 0.5,
            masterGain: 0.8,
            tracks: [
                createContextTrack(owners.protectedTrack.id, owners.protectedTrack.name, 'device-on-protected'),
                createContextTrack(owners.otherTrack.id, owners.otherTrack.name, 'device-on-other'),
            ],
            selectedTrackId: null,
            selectedClipId: null,
            selectedClipIds: [],
            activeView: 'mix',
            playheadPosition: 0,
        } satisfies ProjectContext;

        function protectTrackWith(action: PendingAppActionConfirmation['actions'][number]) {
            return {
                ...confirmation,
                actions: [action],
                protectedUnchanged: [owners.protectedTrack],
                approvalSnapshot: {
                    ...confirmation.approvalSnapshot,
                    actions: [action],
                    protectedUnchanged: [owners.protectedTrack],
                },
            } satisfies PendingAppActionConfirmation;
        }

        beforeEach(async () => {
            const actualOwners = await vi.importActual<typeof import('../../getPlannedActionAffectedIdsWithOwners')>(
                '../../getPlannedActionAffectedIdsWithOwners'
            );
            const actualReader = await vi.importActual<typeof import('../../getPlannedActionAffectedIds')>(
                '../../getPlannedActionAffectedIds'
            );
            mocks.getAffectedIdsWithOwners.mockImplementation(actualOwners.getPlannedActionAffectedIdsWithOwners);
            mocks.getAffectedIds.mockImplementation(actualReader.getPlannedActionAffectedIds);
            mocks.getContext.mockReturnValue(liveContext);
        });

        afterEach(() => {
            mocks.getAffectedIds.mockImplementation(() => []);
        });

        it('refuses a parameter write on an existing device of a protected track that names no track', async () => {
            const action = {
                type: 'setDeviceParameter',
                payload: { deviceId: 'device-on-protected', paramId: 'comp-threshold', value: -16 },
            } satisfies PendingAppActionConfirmation['actions'][number];
            const protectedConfirmation = protectTrackWith(action);

            await expectAuthorizationPreflightFailure(
                protectedConfirmation,
                'The executable action batch targets protected IDs: track-protected.'
            );
            expect(mocks.failPreflight).toHaveBeenCalledTimes(1);
        });

        it('admits the same parameter write on a device of an unprotected track', () => {
            const action = {
                type: 'setDeviceParameter',
                payload: { deviceId: 'device-on-other', paramId: 'comp-threshold', value: -16 },
            } satisfies PendingAppActionConfirmation['actions'][number];

            const result = beginConfirmedCommandExecution({
                confirmation: protectTrackWith(action),
                priorVerifiedBatchReceipt: null,
                recoveringPendingEffects: false,
            });

            expect(result.status).toBe('ready');
            expect(mocks.failPreflight).not.toHaveBeenCalled();
        });

        it('refuses Yeast bypass on a protected device owner track', async () => {
            mocks.allowYeastBypass = true;
            const action = {
                type: 'setYeastProcessorBypass',
                payload: {
                    deviceId: 'device-on-protected',
                    processorId: 'duplicate',
                    bypassed: true,
                    expectedBypassed: false,
                },
            } satisfies PendingAppActionConfirmation['actions'][number];
            await expectAuthorizationPreflightFailure(
                protectTrackWith(action),
                'The executable action batch targets protected IDs: track-protected.'
            );
            expect(mocks.readYeastOwner).not.toHaveBeenCalled();
        });

        it('admits Yeast bypass on an unprotected device owner track', () => {
            mocks.allowYeastBypass = true;
            const action = {
                type: 'setYeastProcessorBypass',
                payload: {
                    deviceId: 'device-on-other',
                    processorId: 'duplicate',
                    bypassed: true,
                    expectedBypassed: false,
                },
            } satisfies PendingAppActionConfirmation['actions'][number];
            mocks.parseBatch.mockReturnValue({
                ...parsedBatch,
                envelope: {
                    ...parsedBatch.envelope,
                    commands: [{ operation: action.type, arguments: action.payload }],
                },
            });
            mocks.readYeastOwner.mockReturnValue({
                deviceId: action.payload.deviceId,
                trackId: 'track-other',
                trackFrozen: false,
                processors: [],
            });
            const result = beginConfirmedCommandExecution({
                confirmation: protectTrackWith(action),
                priorVerifiedBatchReceipt: null,
                recoveringPendingEffects: false,
            });
            expect(result.status).toBe('ready');
            expect(mocks.readYeastOwner).toHaveBeenCalledWith('device-on-other');
            expect(mocks.failPreflight).not.toHaveBeenCalled();
        });

        it('matches JSON-normalized payloads with omitted undefined values and reordered nested keys', () => {
            mocks.allowYeastBypass = true;
            const payload = {
                deviceId: 'device-on-other',
                processorId: 'duplicate',
                bypassed: true,
                expectedBypassed: false,
                optionalSentinel: undefined,
                extra: { toJSON: () => ({ z: 1, a: 2 }) },
            };
            const action = {
                type: 'setYeastProcessorBypass',
                payload,
            } satisfies PendingAppActionConfirmation['actions'][number];
            mocks.parseBatch.mockReturnValue({
                ...parsedBatch,
                envelope: {
                    ...parsedBatch.envelope,
                    commands: [
                        {
                            operation: action.type,
                            arguments: {
                                extra: { a: 2, z: 1 },
                                bypassed: true,
                                expectedBypassed: false,
                                processorId: 'duplicate',
                                deviceId: 'device-on-other',
                            },
                        },
                    ],
                },
            });
            mocks.readYeastOwner.mockReturnValue({
                deviceId: 'device-on-other',
                trackId: 'track-other',
                trackFrozen: false,
                processors: [],
            });

            const result = beginConfirmedCommandExecution({
                confirmation: protectTrackWith(action),
                priorVerifiedBatchReceipt: null,
                recoveringPendingEffects: false,
            });

            expect(result.status).toBe('ready');
            expect(mocks.readYeastOwner).toHaveBeenCalledWith('device-on-other');
        });

        it.each([
            ['undefined', [undefined]],
            ['sparse', Array(1)],
        ])('rejects fabricated %s command arguments before reserving work', async (_kind, extra) => {
            mocks.allowYeastBypass = true;
            const payload = {
                deviceId: 'device-on-other',
                processorId: 'duplicate',
                bypassed: true,
                expectedBypassed: false,
                extra: [null],
            };
            const action = {
                type: 'setYeastProcessorBypass',
                payload,
            } satisfies PendingAppActionConfirmation['actions'][number];
            const candidate = protectTrackWith(action);
            mocks.parseBatch.mockReturnValue({
                ...parsedBatch,
                envelope: {
                    ...parsedBatch.envelope,
                    commands: [{ operation: action.type, arguments: { ...payload, extra } }],
                },
            });

            const result = beginConfirmedCommandExecution({
                confirmation: candidate,
                priorVerifiedBatchReceipt: null,
                recoveringPendingEffects: false,
            });

            expect(result.status).toBe('settled');
            if (result.status !== 'settled') {
                throw new Error('Expected malformed command arguments to settle.');
            }
            await result.result;
            expect(mocks.failPreflight).toHaveBeenCalledWith(
                candidate,
                'The executable Yeast command does not match the approved target.',
                'authorization'
            );
            expect(mocks.readYeastOwner).not.toHaveBeenCalled();
            expect(mocks.reserveBudget).not.toHaveBeenCalled();
            expect(mocks.claimLease).not.toHaveBeenCalled();
            expect(mocks.updateConfirmation).not.toHaveBeenCalled();
        });

        it('refuses a protected batch as stale while the project needs repair', async () => {
            agentProjectRepairStateStore.set({
                audioGraphValid: false,
                detectedRevision: 'repair-revision',
                inspectionAvailable: true,
                projectInvariantsValid: false,
                rawProjectRetained: true,
                repairCandidates: [],
                status: 'repair-required',
            });
            const action = {
                type: 'setDeviceParameter',
                payload: { deviceId: 'device-on-other', paramId: 'comp-threshold', value: -16 },
            } satisfies PendingAppActionConfirmation['actions'][number];

            const protectedConfirmation = protectTrackWith(action);
            try {
                const result = beginConfirmedCommandExecution({
                    confirmation: protectedConfirmation,
                    priorVerifiedBatchReceipt: null,
                    recoveringPendingEffects: false,
                });

                expect(result.status).toBe('settled');
                if (result.status !== 'settled') {
                    throw new Error('Expected the repair-required refusal to settle.');
                }
                await result.result;
                expect(mocks.invalidate).toHaveBeenCalledWith(
                    protectedConfirmation,
                    'The project needs repair before the objects the batch targets can be checked against its protections.'
                );
                expect(mocks.failPreflight).not.toHaveBeenCalled();
                expect(mocks.getContext).not.toHaveBeenCalled();
                expect(mocks.parseBatch).not.toHaveBeenCalled();
            } finally {
                agentProjectRepairStateStore.set(null);
            }
        });

        const clipOnOther = { id: 'clip-on-other', trackId: owners.otherTrack.id };
        const clipOnProtected = { id: 'clip-on-protected', trackId: owners.protectedTrack.id };

        function createClipContext(): ProjectContext {
            return {
                ...liveContext,
                tracks: liveContext.tracks.map((track): ProjectContextTrack => {
                    const clip = track.id === owners.otherTrack.id ? clipOnOther : clipOnProtected;
                    return {
                        ...track,
                        clipCount: 1,
                        clips: [{ id: clip.id, name: clip.id, type: 'audio', startBeat: 0, endBeat: 4, noteCount: 0 }],
                    };
                }),
            };
        }

        it('refuses a multi-clip move whose destination is a protected track', async () => {
            mocks.getContext.mockReturnValue(createClipContext());
            const action = {
                type: 'moveClips',
                payload: {
                    ripple: false,
                    moves: [{ clipId: clipOnOther.id, trackId: owners.protectedTrack.id, startBeat: 8 }],
                },
            } satisfies PendingAppActionConfirmation['actions'][number];

            await expectAuthorizationPreflightFailure(
                protectTrackWith(action),
                'The executable action batch targets protected IDs: track-protected.'
            );
            expect(mocks.failPreflight).toHaveBeenCalledTimes(1);
        });

        it('refuses a multi-clip move that takes a clip off a protected track', async () => {
            mocks.getContext.mockReturnValue(createClipContext());
            const action = {
                type: 'moveClips',
                payload: {
                    ripple: false,
                    moves: [{ clipId: clipOnProtected.id, trackId: owners.otherTrack.id, startBeat: 8 }],
                },
            } satisfies PendingAppActionConfirmation['actions'][number];

            await expectAuthorizationPreflightFailure(
                protectTrackWith(action),
                'The executable action batch targets protected IDs: track-protected.'
            );
            expect(mocks.failPreflight).toHaveBeenCalledTimes(1);
        });

        it('admits a multi-clip move between unprotected tracks', () => {
            mocks.getContext.mockReturnValue(createClipContext());
            const action = {
                type: 'moveClips',
                payload: {
                    ripple: false,
                    moves: [{ clipId: clipOnOther.id, trackId: owners.otherTrack.id, startBeat: 8 }],
                },
            } satisfies PendingAppActionConfirmation['actions'][number];

            const result = beginConfirmedCommandExecution({
                confirmation: protectTrackWith(action),
                priorVerifiedBatchReceipt: null,
                recoveringPendingEffects: false,
            });

            expect(result.status).toBe('ready');
            expect(mocks.failPreflight).not.toHaveBeenCalled();
        });

        it('refuses a single clip move onto a protected track', async () => {
            mocks.getContext.mockReturnValue(createClipContext());
            const action = {
                type: 'moveClip',
                payload: { clipId: clipOnOther.id, trackId: owners.protectedTrack.id, startBeat: 8 },
            } satisfies PendingAppActionConfirmation['actions'][number];

            await expectAuthorizationPreflightFailure(
                protectTrackWith(action),
                'The executable action batch targets protected IDs: track-protected.'
            );
            expect(mocks.failPreflight).toHaveBeenCalledTimes(1);
        });

        it('refuses an addDevice onto a protected track', async () => {
            const action = {
                type: 'addDevice',
                payload: { trackId: 'track-protected', deviceType: 'eq', deviceId: 'device-minted' },
            } satisfies PendingAppActionConfirmation['actions'][number];

            await expectAuthorizationPreflightFailure(
                protectTrackWith(action),
                'The executable action batch targets protected IDs: track-protected.'
            );
            expect(mocks.failPreflight).toHaveBeenCalledTimes(1);
        });
    });

    it.each([
        [
            'missing batch',
            () => ({
                ...confirmation,
                approvalSnapshot: { ...confirmation.approvalSnapshot, commandBatch: undefined },
            }),
            'The confirmation has no approved command batch.',
            'authorization',
        ],
        ['invalid batch', () => confirmation, 'bad batch schema', 'schema'],
    ])(
        'should settle %s before command execution admission continues',
        async (name, createConfirmation, reason, category) => {
            const currentConfirmation = createConfirmation();
            if (name === 'invalid batch') {
                mocks.parseBatch.mockReturnValueOnce({ status: 'invalid', reason: 'bad batch schema' });
            }

            const result = beginConfirmedCommandExecution({
                confirmation: currentConfirmation,
                priorVerifiedBatchReceipt: null,
                recoveringPendingEffects: false,
            });

            expect(result.status).toBe('settled');
            if (result.status !== 'settled') {
                throw new Error('Expected batch rejection to settle.');
            }
            await result.result;
            expect(mocks.failPreflight).toHaveBeenCalledWith(currentConfirmation, reason, category);
            expect(mocks.claimLease).not.toHaveBeenCalled();
            expect(mocks.updateConfirmation).not.toHaveBeenCalled();
        }
    );

    it('should settle verified-receipt recovery when its approved command batch is absent', async () => {
        const priorVerifiedBatchReceipt = await createVerifiedRecoveryReceipt();
        const confirmationWithoutBatch = {
            ...confirmation,
            approvalSnapshot: { ...confirmation.approvalSnapshot, commandBatch: undefined },
        } satisfies PendingAppActionConfirmation;

        const result = beginConfirmedCommandExecution({
            confirmation: confirmationWithoutBatch,
            priorVerifiedBatchReceipt,
            recoveringPendingEffects: true,
        });

        expect(result.status).toBe('settled');
        if (result.status !== 'settled') {
            throw new Error('Expected verified-receipt recovery without a batch to settle.');
        }
        await result.result;
        expect(mocks.failPreflight).toHaveBeenCalledWith(
            confirmationWithoutBatch,
            'The confirmation has no approved command batch.',
            'authorization'
        );
        expect(mocks.validateApproval).not.toHaveBeenCalled();
        expect(mocks.parseBatch).not.toHaveBeenCalled();
        expect(mocks.reserveBudget).not.toHaveBeenCalled();
        expect(mocks.claimLease).not.toHaveBeenCalled();
        expect(mocks.updateConfirmation).not.toHaveBeenCalled();
        expect(mocks.transitionToExecuting).not.toHaveBeenCalled();
        expect(mocks.updateMessage).not.toHaveBeenCalled();
    });

    it('should settle verified-receipt recovery when its approved command batch is invalid', async () => {
        const priorVerifiedBatchReceipt = await createVerifiedRecoveryReceipt();
        mocks.parseBatch.mockReturnValueOnce({ status: 'invalid', reason: 'recovery batch schema is invalid' });

        const result = beginConfirmedCommandExecution({
            confirmation,
            priorVerifiedBatchReceipt,
            recoveringPendingEffects: true,
        });

        expect(result.status).toBe('settled');
        if (result.status !== 'settled') {
            throw new Error('Expected verified-receipt recovery with an invalid batch to settle.');
        }
        await result.result;
        expect(mocks.failPreflight).toHaveBeenCalledWith(confirmation, 'recovery batch schema is invalid', 'schema');
        expect(mocks.validateApproval).not.toHaveBeenCalled();
        expect(mocks.parseBatch).toHaveBeenCalledWith(commandBatch.serialized, commandBatch.authority);
        expect(mocks.reserveBudget).not.toHaveBeenCalled();
        expect(mocks.claimLease).not.toHaveBeenCalled();
        expect(mocks.updateConfirmation).not.toHaveBeenCalled();
        expect(mocks.transitionToExecuting).not.toHaveBeenCalled();
        expect(mocks.updateMessage).not.toHaveBeenCalled();
    });

    it('should settle a hard command budget limit without claiming work or accepting the confirmation', async () => {
        mocks.reserveBudget.mockReturnValueOnce({ status: 'hard-limit-reached', reason: 'maxCommands', estimates: [] });

        const result = execute();

        expect(result.status).toBe('settled');
        if (result.status !== 'settled') {
            throw new Error('Expected budget rejection to settle.');
        }
        await result.result;
        expect(mocks.failPreflight).toHaveBeenCalledWith(
            confirmation,
            'The confirmed command work exceeds the user budget for maxCommands.',
            'budget'
        );
        expect(mocks.claimLease).not.toHaveBeenCalled();
        expect(mocks.updateConfirmation).not.toHaveBeenCalled();
    });

    it('should settle a work-lease conflict without accepting the confirmation', async () => {
        mocks.claimLease.mockReturnValueOnce({ status: 'already-claimed' });

        const result = execute();

        expect(result.status).toBe('settled');
        if (result.status !== 'settled') {
            throw new Error('Expected lease conflict to settle.');
        }
        await result.result;
        expect(mocks.failPreflight).toHaveBeenCalledWith(
            confirmation,
            'The confirmed command work could not be claimed: already-claimed',
            'conflict'
        );
        expect(mocks.updateConfirmation).not.toHaveBeenCalled();
    });

    it('should admit untracked work without budgeting or claiming a lease', () => {
        mocks.getRun.mockReturnValueOnce(undefined);

        const result = execute();

        expect(result).toMatchObject({
            status: 'ready',
            confirmation,
            commandBatch,
            approvedBatchId: 'batch-1',
            trackedWorkLease: null,
            commandBudget: null,
            priorVerifiedBatchReceipt: null,
            recoveringPendingEffects: false,
        });
        expect(mocks.parseBatch).toHaveBeenCalledWith(commandBatch.serialized, commandBatch.authority);
        expect(mocks.reserveBudget).not.toHaveBeenCalled();
        expect(mocks.claimLease).not.toHaveBeenCalled();
        expect(mocks.updateMessage).toHaveBeenCalledWith('assistant-1', {
            pendingActionConfirmationStatus: 'accepted',
            content: 'Confirming:\n\n- Add an effect',
        });
    });

    it('should return ordinary admission synchronously after reserving budget, claiming work, and writing accepted state', () => {
        const result = execute();

        expect(result).toMatchObject({
            status: 'ready',
            confirmation,
            commandBatch,
            approvedBatchId: 'batch-1',
            trackedWorkLease: lease,
            commandBudget: { attemptId: 'batch-1:1', estimates: [{ category: 'maxCommands', amount: 1 }] },
        });
        expect(result).not.toBeInstanceOf(Promise);
        expect(mocks.reserveBudget).toHaveBeenCalledWith({
            runId: 'run-1',
            envelope: parsedBatch.envelope,
            attemptId: 'batch-1:1',
        });
        expect(mocks.claimLease).toHaveBeenCalledWith({
            runId: 'run-1',
            workId: 'batch-1',
            ownerKind: 'command',
            cleanupOwner: 'command-executor',
            idempotencyKey: 'idempotency-1',
            receiptIdentity: 'command:run-1:batch-1',
            idempotent: true,
            retriable: false,
        });
        expect(mocks.updateConfirmation).toHaveBeenCalledWith({ confirmationId: 'confirmation-1', status: 'accepted' });
        expect(mocks.transitionToExecuting).toHaveBeenCalledWith(confirmation);
        expect(mocks.updateMessage).toHaveBeenCalledWith('assistant-1', {
            pendingActionConfirmationStatus: 'accepted',
            content: 'Confirming:\n\n- Add an effect',
        });
        const claimOrder = mocks.claimLease.mock.invocationCallOrder[0];
        const acceptedOrder = mocks.updateConfirmation.mock.invocationCallOrder[0];
        if (claimOrder === undefined || acceptedOrder === undefined) {
            throw new Error('Expected synchronous lease claim and acceptance writes.');
        }
        expect(claimOrder).toBeLessThan(acceptedOrder);
    });

    it('should bypass approval, budget, and lease work for an already verified batch while admitting recovered execution', async () => {
        const priorVerifiedBatchReceipt = await createVerifiedRecoveryReceipt();
        const recoveredConfirmation = {
            ...confirmation,
            approvalSnapshot: {
                ...confirmation.approvalSnapshot,
                protectionFacts: { protectedUnchanged: [protectedTarget], protectedControls: [] },
            },
        } satisfies PendingAppActionConfirmation;
        expect(priorVerifiedBatchReceipt).toMatchObject({
            schemaVersion: 2,
            runId: 'run-verified',
            batchId: 'batch-verified',
            outcome: 'partially-committed',
            pendingEffects: [
                {
                    commandId: priorVerifiedBatchReceipt.commandOutcomes[0]?.commandId,
                    operation: 'setTempo',
                    state: 'pending',
                    kind: 'external-effect',
                    remediation: 'reconcile',
                },
            ],
        });

        const result = beginConfirmedCommandExecution({
            confirmation: recoveredConfirmation,
            priorVerifiedBatchReceipt,
            recoveringPendingEffects: true,
        });

        expect(result).toMatchObject({
            status: 'ready',
            commandBatch,
            approvedBatchId: 'batch-1',
            trackedWorkLease: null,
            commandBudget: null,
            priorVerifiedBatchReceipt,
            recoveringPendingEffects: true,
        });
        expect(mocks.validateApproval).not.toHaveBeenCalled();
        expect(mocks.getContext).not.toHaveBeenCalled();
        expect(mocks.parseBatch).toHaveBeenCalledWith(commandBatch.serialized, commandBatch.authority);
        expect(mocks.reserveBudget).not.toHaveBeenCalled();
        expect(mocks.claimLease).not.toHaveBeenCalled();
        expect(mocks.updateConfirmation).toHaveBeenCalledWith({ confirmationId: 'confirmation-1', status: 'accepted' });
        expect(mocks.transitionToExecuting).toHaveBeenCalledWith(recoveredConfirmation);
        expect(mocks.updateMessage).toHaveBeenCalledWith('assistant-1', {
            pendingActionConfirmationStatus: 'accepted',
            content: 'Confirming:\n\n- Add an effect',
        });
    });
});

describe('retired runtime action refusal', () => {
    const retiredActions: readonly PendingAppActionConfirmation['actions'][number][] = [
        gatedAction,
        { type: 'consolidateAllTracks' },
        { type: 'loadTrackTemplate', payload: { templateId: 'template-lead' } },
        { type: 'zoomTracksVertical', payload: { delta: 10 } },
    ];

    function withActions(actions: readonly PendingAppActionConfirmation['actions'][number][]) {
        return {
            ...confirmation,
            actions: [...actions],
            approvalSnapshot: { ...confirmation.approvalSnapshot, actions: [...actions] },
        } satisfies PendingAppActionConfirmation;
    }

    it.each(retiredActions.map((action) => [action.type, action] as const))(
        'settles %s in proposal actions as an authorization preflight failure before parsing, budget, lease, or receipt admission',
        async (actionType, action) => {
            const retiredConfirmation = withActions([action]);
            retainedRenderReceipts.retain(retiredConfirmation.runId, renderedReceipt);
            mocks.admitReceipt.mockReturnValue({ status: 'rejected', reason: 'stale-revision' });

            try {
                await expectAuthorizationPreflightFailure(
                    retiredConfirmation,
                    `This proposal contains an action the AI agent can no longer propose or execute: ${actionType}.`
                );

                expect(mocks.invalidate).not.toHaveBeenCalled();
                expect(mocks.admitReceipt).not.toHaveBeenCalled();
            } finally {
                retainedRenderReceipts.releaseRun(retiredConfirmation.runId);
            }
        }
    );

    it('settles a retired operation inside the parsed command batch even when declared action arrays hold no retired actions', async () => {
        const validActionConfirmation = withActions([protectedAction]);
        mocks.parseBatch.mockReturnValueOnce({
            status: 'valid',
            envelope: {
                batchId: 'batch-1',
                idempotencyKey: 'idempotency-1',
                commands: [{ operation: 'setCompRegion' }],
            },
        });

        const result = beginConfirmedCommandExecution({
            confirmation: validActionConfirmation,
            priorVerifiedBatchReceipt: null,
            recoveringPendingEffects: false,
        });

        expect(result.status).toBe('settled');
        if (result.status !== 'settled') {
            throw new Error('Expected retired parsed command operation to settle.');
        }
        await result.result;
        expect(mocks.failPreflight).toHaveBeenCalledWith(
            validActionConfirmation,
            'This proposal contains an action the AI agent can no longer propose or execute: setCompRegion.',
            'authorization'
        );
        expect(mocks.reserveBudget).not.toHaveBeenCalled();
        expect(mocks.claimLease).not.toHaveBeenCalled();
        expect(mocks.updateConfirmation).not.toHaveBeenCalled();
        expect(mocks.transitionToExecuting).not.toHaveBeenCalled();
        expect(mocks.updateMessage).not.toHaveBeenCalled();
    });

    it('never refuses or consults the receipt adapter when a prior verified batch receipt already carries retired work', async () => {
        const retiredConfirmation = withActions([gatedAction]);
        retainedRenderReceipts.retain(retiredConfirmation.runId, renderedReceipt);
        mocks.admitReceipt.mockReturnValue({ status: 'rejected', reason: 'stale-revision' });

        try {
            const result = beginConfirmedCommandExecution({
                confirmation: retiredConfirmation,
                priorVerifiedBatchReceipt: await createVerifiedRecoveryReceipt(),
                recoveringPendingEffects: false,
            });

            expect(result).toMatchObject({ status: 'ready' });
            expect(mocks.admitReceipt).not.toHaveBeenCalled();
            expect(mocks.invalidate).not.toHaveBeenCalled();
            expect(mocks.failPreflight).not.toHaveBeenCalled();
        } finally {
            retainedRenderReceipts.releaseRun(retiredConfirmation.runId);
        }
    });
});
