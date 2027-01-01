import { readAgentRunDecision } from './readAgentRunPlan';
import { isRecord, readString } from './readPrimitives';

import type { AgentRun } from '../../models/AgentRun';
import type { UnknownRecord } from './readPrimitives';

type AgentRunResumeFields = {
    sourceRunId: string | null;
    decisionId: string | null;
    selectedAlternativeId: string | null;
    proposalIdentity: string | null;
    capabilitySchemaIdentity: string | null;
    revision: string | null;
    selectedAlternative: unknown;
    scope: unknown;
    grants: unknown;
    budgets: unknown;
};

type AgentRunResumeValidFields = {
    sourceRunId: string;
    decisionId: string;
    selectedAlternativeId: string;
    proposalIdentity: string;
    capabilitySchemaIdentity: string;
    revision: string;
    selectedAlternative: UnknownRecord;
    scope: UnknownRecord;
    grants: UnknownRecord;
    budgets: UnknownRecord;
};

function areAgentRunResumeFieldsValid(
    fields: AgentRunResumeFields
): fields is AgentRunResumeFields & AgentRunResumeValidFields {
    const invalid = [
        fields.sourceRunId === null,
        fields.decisionId === null,
        fields.selectedAlternativeId === null,
        fields.proposalIdentity === null,
        fields.capabilitySchemaIdentity === null,
        fields.revision === null,
        !isRecord(fields.selectedAlternative),
        !isRecord(fields.scope),
        !isRecord(fields.grants),
        !isRecord(fields.budgets),
    ];
    return !invalid.some(Boolean);
}

export function readAgentRunResume(value: unknown): AgentRun['resume'] {
    if (value === undefined || value === null) {
        return null;
    }
    if (!isRecord(value)) {
        return null;
    }
    const fields: AgentRunResumeFields = {
        sourceRunId: readString(value.sourceRunId),
        decisionId: readString(value.decisionId),
        selectedAlternativeId: readString(value.selectedAlternativeId),
        proposalIdentity: readString(value.proposalIdentity),
        capabilitySchemaIdentity: readString(value.capabilitySchemaIdentity),
        revision: readString(value.revision),
        selectedAlternative: value.selectedAlternative,
        scope: value.scope,
        grants: value.grants,
        budgets: value.budgets,
    };
    if (!areAgentRunResumeFieldsValid(fields)) {
        return null;
    }
    const parsedDecision = readAgentRunDecision({
        decisionId: fields.decisionId,
        capabilitySchemaIdentity: fields.capabilitySchemaIdentity,
        proposalIdentity: fields.proposalIdentity,
        budgets: fields.budgets,
        revision: fields.revision,
        scope: fields.scope,
        grants: fields.grants,
        alternatives: [fields.selectedAlternative],
        reason: 'resume',
        selectedAlternativeId: fields.selectedAlternativeId,
        resumeAttemptId: null,
    });
    if (parsedDecision === null || parsedDecision === undefined) {
        return null;
    }
    const alternative = parsedDecision.alternatives[0];
    if (alternative === undefined) {
        return null;
    }
    if (alternative.id !== fields.selectedAlternativeId) {
        return null;
    }
    return {
        sourceRunId: fields.sourceRunId,
        decisionId: fields.decisionId,
        selectedAlternativeId: fields.selectedAlternativeId,
        selectedAlternative: alternative,
        proposalIdentity: fields.proposalIdentity,
        capabilitySchemaIdentity: fields.capabilitySchemaIdentity,
        revision: fields.revision,
        scope: parsedDecision.scope,
        grants: parsedDecision.grants,
        budgets: parsedDecision.budgets,
    };
}
