import type { buildSemanticProjectDiff } from '#/modules/Command/useCases';
import type { BriefReadings } from '../../models/BriefReading';
import type { ChatActionConfirmationStatus, ChatActionFollowUpStatus } from '../../models/Chat';
import type { ExecutableRuntimeAction } from '../../models/ExecutableRuntimeAction';
import type { MeasuredPreview } from '../../models/MeasuredPreview';
import type { ProposalGroundingBasis, ProposalProtectionFacts } from '../../models/ProposalGroundingBasis';
import type { AdoptedRecipe } from '../../models/RetainedCompilation';
import type { SemanticCommandListMatchSelectorRecord } from '../../models/SemanticCommandList';
import type { VibeBatchValueChoice } from '../../models/VibeBatchValueChoice';
import type { WorkflowCapabilityId } from '../../models/WorkflowCapability';

export type PendingActionExecution = {
    actionType: string;
    commandId?: string;
    commandSchemaVersion?: number;
    label: string;
    executionKind: 'project' | 'runtime';
    affectedIds: string[];
    applicationAssigned?: {
        ids: Array<{ field: string; value: string }>;
        timestamps: Array<{ field: string; value: number }>;
    };
    outcome: 'committed' | 'committed-with-warning' | 'executed' | 'executed-with-warning';
};

export type PendingActionRisk = {
    level: string;
    reason: string | null;
};

export type PendingActionProtectedObject = {
    id: string;
    name: string;
};

export type PendingAgentRiskApproval = {
    metricGoalState?: string | null;
    /** The explicit-approval input the approval was compiled with. */
    explicitApprovalRequired: boolean;
    schemaVersion: 1;
    actionHashes: string[];
    sourceRevision: string;
    targetFingerprints: Readonly<Record<string, string>>;
    advertisedTargetFingerprints: Readonly<Record<string, string>>;
    consequences: {
        audioUpload: boolean;
        fileAccess: boolean;
        maxImportedAssets: number;
        maxRenderJobs: number;
        remoteGeneration: boolean;
    };
    localActorId: string;
    policy: {
        decision: 'allow' | 'confirm';
        reasons: string[];
        requiredTrustMode:
            'analyze-only' | 'create-branch' | 'apply-reversible' | 'replace-selection' | 'destructive-commit';
        risk:
            | 'read-only'
            | 'bounded-reversible'
            | 'broad-reversible'
            | 'destructive-reversible'
            | 'authority-sensitive'
            | 'external-effect'
            | 'unclassified';
    };
};

export type PendingCommandBatchAuthority = {
    projectId: string;
    baseRevision: string;
    scope: {
        targetIds: readonly string[];
        targetRanges: ReadonlyArray<{ startBeat: number; endBeat: number }>;
        protectedTargetIds: readonly string[];
        protectedRanges: ReadonlyArray<{ startBeat: number; endBeat: number }>;
    };
    grants: {
        allowedOperationPrefixes: readonly string[];
        create: boolean;
        delete: boolean;
        routing: boolean;
        tempo: boolean;
        master: boolean;
        file: boolean;
        audioUpload: boolean;
        remoteGeneration: boolean;
        autoCommit: boolean;
    };
    budgets: {
        maxCommands: number;
        maxCreatedTracks: number;
        maxDeletedObjects: number;
        maxAffectedTracks: number;
        maxAffectedClips: number;
        maxAutomationPoints: number;
        maxImportedAssets: number;
        maxRenderJobs: number;
    };
};

export type PendingCommandBatch = {
    serialized: string;
    authority: PendingCommandBatchAuthority;
};

export type PendingActionSemanticDiff = ReturnType<typeof buildSemanticProjectDiff>;

export type PendingActionApprovalSnapshot = {
    actions: ExecutableRuntimeAction[];
    actionLabels: string[];
    commandEnvelopes?: string[];
    commandBatch?: PendingCommandBatch;
    agentApproval?: PendingAgentRiskApproval;
    semanticDiff?: PendingActionSemanticDiff;
    protectedUnchanged: PendingActionProtectedObject[];
    /** Every `match` selector the compiled batch carried, for re-resolution before an approval rebind. */
    matchSelectorPredicates?: SemanticCommandListMatchSelectorRecord[];
    /** The recipe expansions the batch adopted, so an approval can say which recipe built a chain. */
    adoptedRecipes?: AdoptedRecipe[];
    /**
     * The preview measurement this batch was rendered as, bound to `commandBatch` by content hash.
     * It rides the approval snapshot rather than the Command envelope, whose contract stays closed.
     */
    measuredPreview?: MeasuredPreview;
    metricGoalState?: string;
    /** Which of a run's successive batches this proposal is, present only when the request has more than one. */
    batchPosition?: PendingActionBatchPosition;
    /**
     * What an ordinary card was grounded in: its request texts, each command's target tuple and value
     * form, and every object the chain protects. A terse refinement of the card inherits from it.
     */
    groundingBasis?: ProposalGroundingBasis;
    /** Immutable admission facts, present even for a compiled card without a grounding basis. */
    protectionFacts?: ProposalProtectionFacts;
    /** The readings an ambiguous brief request offers; absent on every other card. */
    briefReadings?: BriefReadings;
    /** The values a vibe-run batch card expands with, so a re-preview composes the card again; absent elsewhere. */
    vibeValueChoice?: VibeBatchValueChoice;
    /** The lines a brief card shows after its description (readings, or planned batches), so a re-preview shows them again. */
    plannedRunLines?: string[];
    /** The positions of the actions a refinement keeps from the card it replaced, so a re-preview notes them again. */
    keptDirectionActionIndexes?: number[];
    /** The workflow the proposal was planned for, which a re-preview describes it under again. */
    workflowCapabilityId?: WorkflowCapabilityId;
};

export type PendingActionBatchPosition = { index: number; total: number };

export type PendingActionConfirmationBase = {
    id: string;
    runId: string;
    prompt: string;
    assistantMessageId: string;
    actionLabels: string[];
    affectedIds: string[];
    protectedUnchanged: PendingActionProtectedObject[];
    risk: PendingActionRisk | null;
    executedActions: PendingActionExecution[];
    status: ChatActionConfirmationStatus;
    error: string | null;
    followUpFailureKind?: 'retention-capacity' | null;
    followUpProjectRevision: string | null;
    followUpStatus: ChatActionFollowUpStatus | null;
    /** The confirmation this one replaced, and the one that replaced it; originals carry `null`. */
    supersedes: string | null;
    supersededBy: string | null;
    createdAt: number;
    resolvedAt: number | null;
};

export type PendingAppActionConfirmation = PendingActionConfirmationBase & {
    kind: 'app_actions';
    projectRevision: string;
    actions: ExecutableRuntimeAction[];
    approvalSnapshot: PendingActionApprovalSnapshot;
    executionMode: 'atomic' | undefined;
    groupId?: string;
    groupLabel?: string;
};

export type PendingActionConfirmationState = {
    confirmations: PendingAppActionConfirmation[];
};

export type PendingActionResourceLease = {
    bytes: number;
    prepareForCommit?: (commandBatch?: PendingCommandBatch) => void | Promise<void>;
    protect?: () => void;
    commit?: () => void | Promise<void>;
    release: () => void | Promise<void>;
    retain?: () => void | Promise<void>;
    transfer?: () => void | Promise<void>;
};
