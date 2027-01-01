import { type AgentExecutionMode, type AgentTrustCeiling } from '../AgentExecutionMode';
import { type ApplicationToolReceipt } from '../ApplicationOwnedTool';
import { type ProviderRequestTokenCeilingMethod } from '../ModelProviderBudgetEstimate';
import { type PerceptualConstraintReading } from '../PerceptualConstraint';
import { type BoundRequestProtections } from '../ProposalGroundingBasis';

import { type AgentRunPlanAudibleImpact } from './AudibleImpact';

export type AgentRunScope = {
    targetIds: string[];
    targetRanges: Array<{ startBeat: number; endBeat: number }>;
    protectedTargetIds: string[];
    protectedRanges: Array<{ startBeat: number; endBeat: number }>;
};

export type AgentRunGrants = {
    allowedOperationPrefixes: string[];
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

export type AgentRunBudgets = {
    limits: Record<string, number>;
    consumed: Record<string, number>;
};

export type AgentRunBudgetEstimateMethod = ProviderRequestTokenCeilingMethod;

export type AgentRunBudgetAttempt = {
    attemptId: string;
    category: string;
    reserved: number;
    actual: number;
    provenance: 'provider-reported' | 'versioned-estimate' | 'unavailable';
    estimateMethod?: AgentRunBudgetEstimateMethod;
    final: boolean;
};

export type AgentRunPlan = {
    metricGoalState?: string;
    summary: string;
    commandIds: string[];
    serializedBatchIdentity: string | null;
    applicationToolReceipts?: ApplicationToolReceipt[];
    terminalMeasurementSettlement?: string;
    revision: string | null;
    classification: 'simple' | 'complex';
    showPlanPanel: boolean;
    objective: string;
    interpretedConstraints: string[];
    scope: AgentRunScope;
    steps: AgentRunPlanStep[];
    expectedImpact: AgentRunPlanExpectedImpact;
    capabilities: AgentRunPlanCapability[];
    risks: string[];
    approvalPoints: AgentRunPlanApprovalPoint[];
    validationStrategy: string[];
    stoppingConditions: string[];
    alternatives: AgentRunPlanAlternative[];
    needsUserDecision: boolean;
    /** Present only when the request expanded past one batch and runs as successive approved batches. */
    batchSchedule?: AgentRunBatchSchedule;
};

/** One batch of a schedule: its compiled slice, kept serialized until the run proposes it. */
export type AgentRunBatchScheduleSlice = {
    position: number;
    commandCount: number;
    targetIds: string[];
    serializedSlice: string;
};

/**
 * The successive batches one request expanded to, each proposed, approved, undone and receipted on
 * its own. `position` is the 1-based batch the run most recently proposed; the run is not complete
 * while a later position remains.
 */
type AgentRunBatchScheduleBase = {
    /** Original semantic obligations persist across every slice; proof is rebound per batch. */
    metricGoalState?: string;
    schemaVersion: 1;
    scheduleId: string;
    position: number;
    total: number;
    totalCommands: number;
    interactionMode: Extract<AgentExecutionMode, 'apply' | 'macro'>;
    trustCeiling: AgentTrustCeiling | null;
    /** The provider proposal every batch is planned under, serialized; `null` when there was none. */
    serializedProviderProposal: string | null;
    /** The request's protection owners as resolved when its first batch was admitted. */
    requestProtections?: BoundRequestProtections;
    slices: AgentRunBatchScheduleSlice[];
};

/**
 * What each slice holds decides how a later slice is read back and grounded. A `bulk-set` slice is the
 * serialized evidence of one cut of a compiled set list; a schedule stored before kinds existed reads
 * as `bulk-set`, the only kind there was.
 */
export type AgentRunBulkSetBatchSchedule = AgentRunBatchScheduleBase & { kind: 'bulk-set' };

/**
 * A whole-project vibe run: position 1 is the production brief, and each later position is one batch
 * of the application's plan, named by its batch id in `serializedSlice`. The plan was read against the
 * brief at `briefRevision`, and a later batch is grounded only while the live brief is still that
 * revision. `recordedConstraints` are the request's perceptual constraints as they were read when the
 * brief was admitted, which every batch is held to instead of a reading of the request against the
 * project as it is when the batch is proposed.
 */
export type AgentRunVibeRunBatchSchedule = AgentRunBatchScheduleBase & {
    kind: 'vibe-run';
    serializedPlan: string;
    briefRevision: number;
    recordedConstraints: PerceptualConstraintReading;
};

export type AgentRunBatchSchedule = AgentRunBulkSetBatchSchedule | AgentRunVibeRunBatchSchedule;

/** A schedule as the planner produces it, before the run binds its interaction mode and trust ceiling. */
export type PlannedAgentRunBatchSchedule =
    | Omit<AgentRunBulkSetBatchSchedule, 'interactionMode' | 'trustCeiling'>
    | Omit<AgentRunVibeRunBatchSchedule, 'interactionMode' | 'trustCeiling'>;

/** Whether a later batch of this run's schedule is still owed, so a committed batch does not complete it. */
export function hasRemainingScheduledBatches(run: { plan: AgentRunPlan | null }): boolean {
    const schedule = run.plan?.batchSchedule;
    return schedule !== undefined && schedule.position < schedule.total;
}

export type AgentRunPlanStep = {
    order: number;
    actionType: string;
    description: string;
};

export type AgentRunPlanExpectedImpact = {
    project: string[];
    audible: AgentRunPlanAudibleImpact;
};

export type AgentRunPlanCapability = {
    id: string;
    source: 'action-catalog' | 'application-tool-catalog' | 'budget' | 'asset' | 'data-policy';
    prerequisite: string;
    status: 'available' | 'required' | 'unavailable';
};

export type AgentRunPlanApprovalPoint = {
    kind: 'command-confirmation' | 'user-decision';
    reason: string;
};

export type AgentRunPlanAlternative = {
    id: string;
    label: string;
    changesAuthority: boolean;
};

export const AGENT_PLAN_UNCERTAINTY = [
    'ambiguous-target',
    'exploratory-outcome',
    'conflicted-constraints',
    'capability-mismatch',
] as const;

/** `unspecified` stands for wording outside the advertised values; it is never advertised itself. */
export type AgentPlanUncertainty = (typeof AGENT_PLAN_UNCERTAINTY)[number] | 'unspecified';

/**
 * Provider-authored intent evidence. It is inert until application-owned scope,
 * grants, budgets, and assets admit the corresponding command batch.
 */
export type AgentPlanProposal = {
    semantic: { classification: 'simple' | 'complex'; uncertainty: AgentPlanUncertainty[] };
    objective: string;
    constraints: string[];
    scope: AgentRunScope;
    capabilityIds: string[];
    assetIds: string[];
    alternatives: AgentRunPlanAlternative[];
    validationStrategy: string[];
    stoppingConditions: string[];
};

/** @deprecated Keep the persisted name stable while the proposal contract is shared by all providers. */
export type AgentRunProviderProposal = AgentPlanProposal;

export type AgentRunDecision = {
    decisionId: string;
    capabilitySchemaIdentity: string;
    proposalIdentity: string;
    budgets: AgentRunBudgets;
    revision: string;
    scope: AgentRunScope;
    grants: AgentRunGrants;
    alternatives: AgentRunPlanAlternative[];
    reason: string;
    selectedAlternativeId: string | null;
    resumeAttemptId: string | null;
};

/** Typed handoff evidence for a replacement planning attempt after a user decision. */
export type AgentRunDecisionResume = {
    sourceRunId: string;
    decisionId: string;
    selectedAlternativeId: string;
    selectedAlternative: AgentRunPlanAlternative;
    proposalIdentity: string;
    capabilitySchemaIdentity: string;
    revision: string;
    scope: AgentRunScope;
    grants: AgentRunGrants;
    budgets: AgentRunBudgets;
};
