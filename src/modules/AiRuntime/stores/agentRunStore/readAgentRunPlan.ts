import { MAX_PLAN_APPLICATION_TOOL_RECEIPTS, MAX_PLAN_CAPABILITIES } from '../../models/AgentRunPlanBounds';
import { APPLICATION_TOOL_RECEIPT_MAX_BYTES } from '../../models/ApplicationOwnedTool';
import { MAX_METRIC_GOAL_STATE_BYTES } from '../../models/MetricGoalAdmission';
import { readAgentRunAudibleImpact } from '../../validators/readAgentRunAudibleImpact';

import { readApplicationToolReceipt } from './readAgentRunContext';
import { readAgentRunBatchSchedule } from './readAgentRunSchedule';
import {
    isRecord,
    readCollection,
    readNonNegativeInteger,
    readNullableString,
    readNumberRecord,
    readRanges,
    readString,
    readStringArray,
} from './readPrimitives';

import type { AgentRun, AgentRunBatchSchedule, AgentRunDecision, AgentRunPlan } from '../../models/AgentRun';
import type { UnknownRecord } from './readPrimitives';

type PlanBaseFields = {
    summary: string;
    commandIds: string[];
    serializedBatchIdentity: string | null;
    applicationToolReceipts: NonNullable<AgentRunPlan['applicationToolReceipts']>;
};

function readPlanBaseFields(value: UnknownRecord): PlanBaseFields | null {
    const summary = readString(value.summary);
    const commandIds = readStringArray(value.commandIds);
    const serializedBatchIdentity = readNullableString(value.serializedBatchIdentity);
    let applicationToolReceipts: NonNullable<AgentRunPlan['applicationToolReceipts']> | null;
    if (value.applicationToolReceipts === undefined) {
        applicationToolReceipts = [];
    } else {
        applicationToolReceipts = readCollection(
            value.applicationToolReceipts,
            readApplicationToolReceipt,
            MAX_PLAN_APPLICATION_TOOL_RECEIPTS
        );
    }
    if (summary === null) {
        return null;
    }
    if (commandIds === null) {
        return null;
    }
    if (serializedBatchIdentity === undefined) {
        return null;
    }
    if (applicationToolReceipts === null) {
        return null;
    }
    return { summary, commandIds, serializedBatchIdentity, applicationToolReceipts };
}

function readPlanClassification(value: unknown): AgentRunPlan['classification'] | null {
    if (value === 'simple' || value === 'complex') {
        return value;
    }
    return null;
}

function readPlanScope(value: unknown): AgentRunPlan['scope'] | null {
    if (!isRecord(value)) {
        return null;
    }
    const targetIds = readStringArray(value.targetIds);
    const targetRanges = readRanges(value.targetRanges, true);
    const protectedTargetIds = readStringArray(value.protectedTargetIds);
    const protectedRanges = readRanges(value.protectedRanges, false);
    if (targetIds === null) {
        return null;
    }
    if (targetRanges === null) {
        return null;
    }
    if (protectedTargetIds === null) {
        return null;
    }
    if (protectedRanges === null) {
        return null;
    }
    return { targetIds, targetRanges, protectedTargetIds, protectedRanges };
}

function readPlanSteps(value: unknown): AgentRunPlan['steps'] | null {
    return readCollection(value, (candidate) => {
        if (!isRecord(candidate)) {
            return null;
        }
        const order = readNonNegativeInteger(candidate.order);
        const actionType = readString(candidate.actionType);
        const description = readString(candidate.description);
        if (order === null) {
            return null;
        }
        if (order === 0) {
            return null;
        }
        if (actionType === null) {
            return null;
        }
        if (description === null) {
            return null;
        }
        return { order, actionType, description };
    });
}

function readPlanExpectedImpact(value: unknown): AgentRunPlan['expectedImpact'] | null {
    if (!isRecord(value)) {
        return null;
    }
    if (!isRecord(value.audible)) {
        return null;
    }
    const project = readStringArray(value.project);
    const audible = readAgentRunAudibleImpact(value.audible);
    if (project === null) {
        return null;
    }
    if (audible === null) {
        return null;
    }
    return { project, audible };
}

function readPlanCapabilities(value: unknown): AgentRunPlan['capabilities'] | null {
    return readCollection(
        value,
        (candidate) => {
            if (!isRecord(candidate)) {
                return null;
            }
            const id = readString(candidate.id);
            const prerequisite = readString(candidate.prerequisite);
            const sources = ['action-catalog', 'application-tool-catalog', 'budget', 'asset', 'data-policy'] as const;
            const statuses = ['available', 'required', 'unavailable'] as const;
            const source = sources.find((entry) => entry === candidate.source);
            const status = statuses.find((entry) => entry === candidate.status);
            if (id === null) {
                return null;
            }
            if (prerequisite === null) {
                return null;
            }
            if (source === undefined) {
                return null;
            }
            if (status === undefined) {
                return null;
            }
            return { id, prerequisite, source, status };
        },
        MAX_PLAN_CAPABILITIES
    );
}

function readPlanApprovalPoints(value: unknown): AgentRunPlan['approvalPoints'] | null {
    return readCollection(value, (candidate) => {
        if (!isRecord(candidate)) {
            return null;
        }
        const reason = readString(candidate.reason);
        const kinds = ['command-confirmation', 'user-decision'] as const;
        const kind = kinds.find((entry) => entry === candidate.kind);
        if (reason === null) {
            return null;
        }
        if (kind === undefined) {
            return null;
        }
        return { kind, reason };
    });
}

function readPlanAlternatives(value: unknown): AgentRunPlan['alternatives'] | null {
    return readCollection(value, (candidate) => {
        if (!isRecord(candidate)) {
            return null;
        }
        const id = readString(candidate.id);
        const label = readString(candidate.label);
        if (id === null) {
            return null;
        }
        if (label === null) {
            return null;
        }
        if (typeof candidate.changesAuthority !== 'boolean') {
            return null;
        }
        return { id, label, changesAuthority: candidate.changesAuthority };
    });
}

function readOptionalPlanBatchSchedule(value: unknown): AgentRunBatchSchedule | null | undefined {
    if (value === undefined) {
        return undefined;
    }
    return readAgentRunBatchSchedule(value);
}

type PlanFieldParts = {
    classification: AgentRunPlan['classification'] | null;
    showPlanPanel: unknown;
    objective: string | null;
    interpretedConstraints: string[] | null;
    scope: AgentRunPlan['scope'] | null;
    steps: AgentRunPlan['steps'] | null;
    expectedImpact: AgentRunPlan['expectedImpact'] | null;
    capabilities: AgentRunPlan['capabilities'] | null;
    risks: string[] | null;
    approvalPoints: AgentRunPlan['approvalPoints'] | null;
    validationStrategy: string[] | null;
    stoppingConditions: string[] | null;
    alternatives: AgentRunPlan['alternatives'] | null;
    batchSchedule: AgentRunBatchSchedule | null | undefined;
    needsUserDecision: unknown;
    revision: string | null | undefined;
};

type PlanFieldValidParts = {
    classification: AgentRunPlan['classification'];
    showPlanPanel: boolean;
    objective: string;
    interpretedConstraints: string[];
    scope: AgentRunPlan['scope'];
    steps: AgentRunPlan['steps'];
    expectedImpact: AgentRunPlan['expectedImpact'];
    capabilities: AgentRunPlan['capabilities'];
    risks: string[];
    approvalPoints: AgentRunPlan['approvalPoints'];
    validationStrategy: string[];
    stoppingConditions: string[];
    alternatives: AgentRunPlan['alternatives'];
    batchSchedule: AgentRunBatchSchedule | undefined;
    needsUserDecision: boolean;
    revision: string | null;
};

function readPlanFieldParts(value: UnknownRecord): PlanFieldParts {
    return {
        classification: readPlanClassification(value.classification),
        showPlanPanel: value.showPlanPanel,
        objective: readString(value.objective),
        interpretedConstraints: readStringArray(value.interpretedConstraints),
        scope: readPlanScope(value.scope),
        steps: readPlanSteps(value.steps),
        expectedImpact: readPlanExpectedImpact(value.expectedImpact),
        capabilities: readPlanCapabilities(value.capabilities),
        risks: readStringArray(value.risks),
        approvalPoints: readPlanApprovalPoints(value.approvalPoints),
        validationStrategy: readStringArray(value.validationStrategy),
        stoppingConditions: readStringArray(value.stoppingConditions),
        alternatives: readPlanAlternatives(value.alternatives),
        batchSchedule: readOptionalPlanBatchSchedule(value.batchSchedule),
        needsUserDecision: value.needsUserDecision,
        revision: readNullableString(value.revision),
    };
}

function arePlanFieldPartsValid(parts: PlanFieldParts): parts is PlanFieldParts & PlanFieldValidParts {
    const invalid = [
        parts.classification === null,
        typeof parts.showPlanPanel !== 'boolean',
        parts.objective === null,
        parts.interpretedConstraints === null,
        parts.scope === null,
        parts.steps === null,
        parts.expectedImpact === null,
        parts.capabilities === null,
        parts.risks === null,
        parts.approvalPoints === null,
        parts.validationStrategy === null,
        parts.stoppingConditions === null,
        parts.alternatives === null,
        parts.batchSchedule === null,
        typeof parts.needsUserDecision !== 'boolean',
        parts.revision === undefined,
    ];
    return !invalid.some(Boolean);
}

function buildLegacyAgentRunPlan(base: PlanBaseFields, fallbackScope: AgentRun['scope']): AgentRunPlan {
    return {
        summary: base.summary,
        commandIds: base.commandIds,
        serializedBatchIdentity: base.serializedBatchIdentity,
        applicationToolReceipts: base.applicationToolReceipts,
        revision: null,
        classification: 'simple',
        showPlanPanel: false,
        objective: base.summary,
        interpretedConstraints: [],
        scope: structuredClone(fallbackScope),
        steps: [],
        expectedImpact: {
            project: [],
            audible: { status: 'not-claimed', reason: 'No audible result is claimed by a legacy plan.' },
        },
        capabilities: [],
        risks: [],
        approvalPoints: [],
        validationStrategy: [],
        stoppingConditions: [],
        alternatives: [],
        needsUserDecision: false,
    };
}

function buildAgentRunPlan(base: PlanBaseFields, parts: PlanFieldParts & PlanFieldValidParts): AgentRunPlan {
    return {
        summary: base.summary,
        commandIds: base.commandIds,
        serializedBatchIdentity: base.serializedBatchIdentity,
        applicationToolReceipts: base.applicationToolReceipts,
        revision: parts.revision,
        classification: parts.classification,
        showPlanPanel: parts.showPlanPanel,
        objective: parts.objective,
        interpretedConstraints: parts.interpretedConstraints,
        scope: parts.scope,
        steps: parts.steps,
        expectedImpact: {
            project: parts.expectedImpact.project,
            audible: parts.expectedImpact.audible,
        },
        capabilities: parts.capabilities,
        risks: parts.risks,
        approvalPoints: parts.approvalPoints,
        validationStrategy: parts.validationStrategy,
        stoppingConditions: parts.stoppingConditions,
        alternatives: parts.alternatives,
        needsUserDecision: parts.needsUserDecision,
    };
}

function readBoundedString(value: unknown, maxBytes: number): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    if (new TextEncoder().encode(value).byteLength > maxBytes) {
        return undefined;
    }
    return value;
}

function assignOptionalPlanFields(
    plan: AgentRunPlan,
    value: UnknownRecord,
    batchSchedule: AgentRunBatchSchedule | undefined
): void {
    const terminalMeasurementSettlement = readBoundedString(
        value.terminalMeasurementSettlement,
        APPLICATION_TOOL_RECEIPT_MAX_BYTES
    );
    if (terminalMeasurementSettlement !== undefined) {
        plan.terminalMeasurementSettlement = terminalMeasurementSettlement;
    }
    const metricGoalState = readBoundedString(value.metricGoalState, MAX_METRIC_GOAL_STATE_BYTES);
    if (metricGoalState !== undefined) {
        plan.metricGoalState = metricGoalState;
    }
    if (batchSchedule !== undefined) {
        plan.batchSchedule = batchSchedule;
    }
}

export function readAgentRunPlan(value: unknown, fallbackScope: AgentRun['scope']): AgentRunPlan | null | undefined {
    if (value === null) {
        return null;
    }
    if (!isRecord(value)) {
        return undefined;
    }
    const base = readPlanBaseFields(value);
    if (base === null) {
        return undefined;
    }
    if (value.revision === undefined) {
        return buildLegacyAgentRunPlan(base, fallbackScope);
    }
    const parts = readPlanFieldParts(value);
    if (!arePlanFieldPartsValid(parts)) {
        return undefined;
    }
    const plan = buildAgentRunPlan(base, parts);
    assignOptionalPlanFields(plan, value, parts.batchSchedule);
    return plan;
}

function readDecisionBudgets(value: unknown): {
    limits: Record<string, number> | null;
    consumed: Record<string, number> | null;
} | null {
    if (!isRecord(value)) {
        return null;
    }
    return {
        limits: readNumberRecord(value.limits),
        consumed: readNumberRecord(value.consumed),
    };
}

function readDecisionResumeAttemptId(value: unknown): string | null | undefined {
    if (value === undefined) {
        return null;
    }
    return readNullableString(value);
}

function readDecisionAlternatives(value: unknown): AgentRunDecision['alternatives'] | null {
    return readCollection(value, (candidate) => {
        if (!isRecord(candidate)) {
            return null;
        }
        const id = readString(candidate.id);
        const label = readString(candidate.label);
        if (id === null) {
            return null;
        }
        if (label === null) {
            return null;
        }
        if (typeof candidate.changesAuthority !== 'boolean') {
            return null;
        }
        return { id, label, changesAuthority: candidate.changesAuthority };
    });
}

const DECISION_GRANT_NAMES = [
    'create',
    'delete',
    'routing',
    'tempo',
    'master',
    'file',
    'audioUpload',
    'remoteGeneration',
    'autoCommit',
] as const;

type DecisionFields = {
    decisionId: string | null;
    capabilitySchemaIdentity: string | null;
    proposalIdentity: string | null;
    budgets: { limits: Record<string, number> | null; consumed: Record<string, number> | null } | null;
    revision: string | null;
    reason: string | null;
    selectedAlternativeId: string | null | undefined;
    resumeAttemptId: string | null | undefined;
    targetIds: string[] | null;
    targetRanges: Array<{ startBeat: number; endBeat: number }> | null;
    protectedTargetIds: string[] | null;
    protectedRanges: Array<{ startBeat: number; endBeat: number }> | null;
    allowedOperationPrefixes: string[] | null;
    alternatives: AgentRunDecision['alternatives'] | null;
    scope: UnknownRecord;
    grants: UnknownRecord;
};

type DecisionHeaderValidFields = {
    decisionId: string;
    capabilitySchemaIdentity: string;
    proposalIdentity: string;
    budgets: { limits: Record<string, number>; consumed: Record<string, number> };
};

type DecisionResumeValidFields = {
    revision: string;
    reason: string;
    selectedAlternativeId: string | null;
    resumeAttemptId: string | null;
    targetIds: string[];
    targetRanges: Array<{ startBeat: number; endBeat: number }>;
    protectedTargetIds: string[];
    protectedRanges: Array<{ startBeat: number; endBeat: number }>;
    allowedOperationPrefixes: string[];
    alternatives: AgentRunDecision['alternatives'];
};

function hasValidDecisionHeader(fields: DecisionFields): fields is DecisionFields & DecisionHeaderValidFields {
    const invalid = [
        fields.decisionId === null,
        fields.capabilitySchemaIdentity === null,
        fields.proposalIdentity === null,
        fields.budgets === null,
        fields.budgets === null || fields.budgets.limits === null,
        fields.budgets === null || fields.budgets.consumed === null,
    ];
    return !invalid.some(Boolean);
}

function hasValidDecisionResume(fields: DecisionFields): fields is DecisionFields & DecisionResumeValidFields {
    const invalid = [
        fields.revision === null,
        fields.reason === null,
        fields.selectedAlternativeId === undefined,
        fields.resumeAttemptId === undefined,
        fields.targetIds === null,
        fields.targetRanges === null,
        fields.protectedTargetIds === null,
        fields.protectedRanges === null,
        fields.allowedOperationPrefixes === null,
        fields.alternatives === null,
        DECISION_GRANT_NAMES.some((name) => typeof fields.grants[name] !== 'boolean'),
    ];
    return !invalid.some(Boolean);
}

function readDecisionFields(value: UnknownRecord, scope: UnknownRecord, grants: UnknownRecord): DecisionFields {
    return {
        decisionId: readString(value.decisionId),
        capabilitySchemaIdentity: readString(value.capabilitySchemaIdentity),
        proposalIdentity: readString(value.proposalIdentity),
        budgets: readDecisionBudgets(value.budgets),
        revision: readString(value.revision),
        reason: readString(value.reason),
        selectedAlternativeId: readNullableString(value.selectedAlternativeId),
        resumeAttemptId: readDecisionResumeAttemptId(value.resumeAttemptId),
        targetIds: readStringArray(scope.targetIds),
        targetRanges: readRanges(scope.targetRanges, true),
        protectedTargetIds: readStringArray(scope.protectedTargetIds),
        protectedRanges: readRanges(scope.protectedRanges, false),
        allowedOperationPrefixes: readStringArray(grants.allowedOperationPrefixes),
        alternatives: readDecisionAlternatives(value.alternatives),
        scope,
        grants,
    };
}

export function readAgentRunDecision(value: unknown): AgentRunDecision | null | undefined {
    if (value === null || value === undefined) {
        return null;
    }
    if (!isRecord(value)) {
        return undefined;
    }
    if (!isRecord(value.scope)) {
        return undefined;
    }
    if (!isRecord(value.grants)) {
        return undefined;
    }
    const fields = readDecisionFields(value, value.scope, value.grants);
    if (!hasValidDecisionHeader(fields)) {
        // Older or malformed decision evidence cannot be resumed, but must not erase the enclosing run.
        return null;
    }
    if (!hasValidDecisionResume(fields)) {
        return undefined;
    }
    return {
        decisionId: fields.decisionId,
        capabilitySchemaIdentity: fields.capabilitySchemaIdentity,
        proposalIdentity: fields.proposalIdentity,
        budgets: { limits: fields.budgets.limits, consumed: fields.budgets.consumed },
        revision: fields.revision,
        scope: {
            targetIds: fields.targetIds,
            targetRanges: fields.targetRanges,
            protectedTargetIds: fields.protectedTargetIds,
            protectedRanges: fields.protectedRanges,
        },
        grants: {
            allowedOperationPrefixes: fields.allowedOperationPrefixes,
            create: fields.grants.create as boolean,
            delete: fields.grants.delete as boolean,
            routing: fields.grants.routing as boolean,
            tempo: fields.grants.tempo as boolean,
            master: fields.grants.master as boolean,
            file: fields.grants.file as boolean,
            audioUpload: fields.grants.audioUpload as boolean,
            remoteGeneration: fields.grants.remoteGeneration as boolean,
            autoCommit: fields.grants.autoCommit as boolean,
        },
        alternatives: fields.alternatives,
        reason: fields.reason,
        selectedAlternativeId: fields.selectedAlternativeId,
        resumeAttemptId: fields.resumeAttemptId,
    };
}
