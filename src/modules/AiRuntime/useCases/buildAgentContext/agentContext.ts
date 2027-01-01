import {
    AGENT_CONTEXT_SCHEMA_VERSION,
    AGENT_CONTEXT_RECEIPT_EVIDENCE_MAX_CHARACTERS,
    type AgentContextEvidence,
} from '../../models/AgentContext';
import { type AgentRunBudgets, type AgentRunGrants } from '../../models/AgentRun';
import { type PlanningContextBinding } from '../../models/PlanningContextBinding';
import { type PlanningRejectionEvidence } from '../../models/PlanningRejectionEvidence';
import { type ProjectContext } from '../../models/ProjectContext';
import { type ThreadContext } from '../../models/ThreadContext';
import { type WorkflowCapabilityId } from '../../models/WorkflowCapability';
import { fitThreadContext } from '../../transformers/fitThreadContext';
import {
    buildLlmActionUserMessage,
    type LlmActionCapabilityData,
    type LlmActionMessageProfile,
} from '../../transformers/llmActionMessages';
import { type readExplainVcaAssignments } from '../readExplainVcaAssignments';

import { buildAgentContextBriefFunctions } from './briefIntent';
import { buildAgentContextCapabilityFunctions } from './capabilities';
import {
    buildAgentContextValueFunctions,
    MAX_REJECTION_CANDIDATES,
    MAX_REJECTION_FRAGMENT_LENGTH,
    MAX_MEASUREMENTS,
    MAX_RECEIPTS,
    MAX_VALIDATION_FAILURES,
    MAX_CONTEXT_TARGETS,
    MAX_IMPORTED_STRING_LENGTH,
    PROJECT_SECTION_OMISSIONS,
} from './contextValues';
import { buildAgentContextProjectDataFunctions } from './projectData';
import { buildAgentContextRevisionFunctions } from './revisionPayload';

import type { ProjectData } from './projectData';
import type { RevisionPayload } from './revisionPayload';

const { boundedString, boundedTo, stableJson, optionalFields } = buildAgentContextValueFunctions;
const { readDeltaBriefIntent, isRelevantLock } = buildAgentContextBriefFunctions;
const { buildAvailableCapabilities, selectLocalCapabilities, describeOmittedCapabilities } =
    buildAgentContextCapabilityFunctions;
const { buildProjectData, snapshotProjectData } = buildAgentContextProjectDataFunctions;
const { buildRevisionPayload, buildPlanningContextBinding } = buildAgentContextRevisionFunctions;

export type BuildAgentContextInput = {
    fixedPolicy: string;
    prompt: string;
    context: ProjectContext;
    projectRevision?: string;
    run?: { grants: AgentRunGrants; budgets: AgentRunBudgets };
    receipts?: Array<{ id: string; summary: string }>;
    capabilitySchemas?: Array<{ name: string; schemaVersion: number }>;
    capabilityData?: LlmActionCapabilityData;
    vcaAssignments?: ReturnType<typeof readExplainVcaAssignments>;
    crustUsage?: { name: string; usage: string };
    crumbsBrowserAvailability?: { name: string; browserAvailability: 'unavailable' };
    validationFailures?: Array<{ code: string }>;
    /** Bounded diagnostic for the rejection a correction attempt must repair. */
    rejectionEvidence?: PlanningRejectionEvidence;
    measurements?: Array<{ name: string; value: number; unit: string }>;
    priorEvidence?: AgentContextEvidence | null;
    /** The chat thread's earlier turns; absent or `null`, the message carries no `thread_context` section. */
    thread?: ThreadContext | null;
};

type ThreadRenderings = ReturnType<typeof fitThreadContext>;

type IncludedThreadEvidence = NonNullable<AgentContextEvidence['included']['thread']>;

type BuildAgentContextResult = {
    authorityComplete: boolean;
    planningBinding: PlanningContextBinding;
    message: string;
    localMessage: string;
    /** The workflows whose capability data `localMessage` kept, the only ones the local model can ground. */
    localWorkflowCapabilityIds: WorkflowCapabilityId[];
    evidence: AgentContextEvidence;
    /** Whether the hosted message's thread context carries measured figures, the `measurement` category. */
    hostedThreadCarriesMeasurement: boolean;
};

function buildRejectionEvidenceItem(evidence: PlanningRejectionEvidence | undefined) {
    if (evidence === undefined) {
        return null;
    }
    let itemId: string | undefined;
    if (evidence.itemId !== undefined) {
        itemId = boundedString(evidence.itemId).value;
    }
    let command: { index: number; name: string } | undefined;
    if (evidence.command !== undefined) {
        command = {
            index: evidence.command.index,
            name: boundedString(evidence.command.name).value,
        };
    }
    let argumentPath: string | undefined;
    if (evidence.argumentPath !== undefined) {
        argumentPath = boundedString(evidence.argumentPath).value;
    }
    let candidateIds: string[] | undefined;
    if (evidence.candidateIds !== undefined) {
        candidateIds = evidence.candidateIds
            .slice(0, MAX_REJECTION_CANDIDATES)
            .map((candidateId) => boundedString(candidateId).value);
    }
    let rejectedFragment: { trust: 'untrusted_provider_output'; value: string; truncated: boolean } | undefined;
    if (evidence.rejectedFragment !== undefined) {
        rejectedFragment = {
            trust: 'untrusted_provider_output' as const,
            ...boundedTo(evidence.rejectedFragment, MAX_REJECTION_FRAGMENT_LENGTH),
        };
    }
    return {
        kind: evidence.kind,
        ...optionalFields(itemId !== undefined, { itemId }),
        ...optionalFields(command !== undefined, { command }),
        ...optionalFields(argumentPath !== undefined, { argumentPath }),
        reason: boundedString(evidence.reason).value,
        ...optionalFields(evidence.resolution !== undefined, { resolution: evidence.resolution }),
        ...optionalFields(candidateIds !== undefined, { candidateIds }),
        ...optionalFields(rejectedFragment !== undefined, { rejectedFragment }),
    };
}

function receiptSummaryBudget(receiptCount: number): number {
    if (receiptCount === 0) {
        return AGENT_CONTEXT_RECEIPT_EVIDENCE_MAX_CHARACTERS;
    }
    return Math.floor(AGENT_CONTEXT_RECEIPT_EVIDENCE_MAX_CHARACTERS / receiptCount);
}

function fitThreadRenderings(thread: ThreadContext | null | undefined): {
    hosted: ThreadRenderings | null;
    local: ThreadRenderings | null;
} {
    if (!thread) {
        return { hosted: null, local: null };
    }
    return { hosted: fitThreadContext(thread, 'hosted'), local: fitThreadContext(thread, 'local') };
}

function buildEvidenceInputs(input: BuildAgentContextInput) {
    const validationFailures = (input.validationFailures ?? []).slice(-MAX_VALIDATION_FAILURES);
    const retainedReceipts = (input.receipts ?? []).slice(-MAX_RECEIPTS);
    const receipts = retainedReceipts.map((receipt) => ({
        id: boundedString(receipt.id).value,
        summary: boundedTo(receipt.summary, receiptSummaryBudget(retainedReceipts.length)),
    }));
    const capabilitySchemas = (input.capabilitySchemas ?? []).slice(0, MAX_CONTEXT_TARGETS).map((schema) => ({
        name: boundedString(schema.name).value,
        schemaVersion: schema.schemaVersion,
    }));
    const hostedCapabilities = buildAvailableCapabilities(input.capabilityData);
    const localCapabilities = selectLocalCapabilities(input.capabilityData);
    const measurements = (input.measurements ?? []).slice(-MAX_MEASUREMENTS).map((measurement) => ({
        name: boundedString(measurement.name).value,
        value: measurement.value,
        unit: boundedString(measurement.unit).value,
    }));
    const { hosted: hostedThread, local: localThread } = fitThreadRenderings(input.thread);
    const validationFailureEvidence = {
        total: input.validationFailures?.length ?? 0,
        retained: validationFailures.length,
        omitted: Math.max(0, (input.validationFailures?.length ?? 0) - validationFailures.length),
    };
    const rejectionEvidenceItem = buildRejectionEvidenceItem(input.rejectionEvidence);
    return {
        validationFailures,
        receipts,
        capabilitySchemas,
        hostedCapabilities,
        localCapabilities,
        measurements,
        hostedThread,
        localThread,
        validationFailureEvidence,
        rejectionEvidenceItem,
    };
}

function buildIncludedThreadEvidence(
    hosted: ThreadRenderings | null,
    local: ThreadRenderings | null
): IncludedThreadEvidence | undefined {
    if (hosted === null || local === null) {
        return undefined;
    }
    return { hosted: hosted.evidence, local: local.evidence };
}

function buildEvidence(details: {
    input: BuildAgentContextInput;
    revision: string | null;
    snapshot: AgentContextEvidence['snapshot'];
    revisionPayload: RevisionPayload;
    draft: ReturnType<typeof buildEvidenceInputs>;
}): AgentContextEvidence {
    const { input, revision, snapshot, revisionPayload, draft } = details;
    const thread = buildIncludedThreadEvidence(draft.hostedThread, draft.localThread);
    return {
        schemaVersion: AGENT_CONTEXT_SCHEMA_VERSION,
        revision,
        selection: {
            trackId: input.context.selectedTrackId,
            clipId: input.context.selectedClipId,
            clipIds: [...input.context.selectedClipIds],
        },
        grants: input.run ? structuredClone(input.run.grants) : null,
        budgets: input.run ? structuredClone(input.run.budgets) : null,
        included: {
            receiptCount: draft.receipts.length,
            capabilitySchemaCount: draft.capabilitySchemas.length,
            validationFailures: draft.validationFailureEvidence,
            measurementCount: draft.measurements.length,
            trackCount: input.context.tracks.length,
            ...optionalFields(thread !== undefined, { thread }),
        },
        snapshot,
        delta: revisionPayload.delta,
    };
}

function buildProductionBrief(context: ProjectContext, mode: RevisionPayload['delta']['mode']) {
    const productionBrief = context.productionBrief;
    if (!productionBrief) {
        return null;
    }
    const locks = [...productionBrief.locks]
        .sort((left, right) => Number(isRelevantLock(right, context)) - Number(isRelevantLock(left, context)))
        .slice(0, MAX_CONTEXT_TARGETS)
        .map((lock) => ({
            id: lock.id,
            scope: lock.scope,
            statement: boundedString(lock.statement),
        }));
    return {
        id: productionBrief.id,
        revision: productionBrief.revision,
        vision: productionBrief.vision && boundedString(productionBrief.vision),
        locks,
        ...optionalFields(mode === 'delta', readDeltaBriefIntent(productionBrief)),
        omittedLockCount: Math.max(0, productionBrief.locks.length - MAX_CONTEXT_TARGETS),
        incompleteRelevantAuthority:
            productionBrief.locks.filter((lock) => isRelevantLock(lock, context)).length > MAX_CONTEXT_TARGETS,
    };
}

function buildLeadingSections(details: {
    input: BuildAgentContextInput;
    evidence: AgentContextEvidence;
    productionBrief: ReturnType<typeof buildProductionBrief>;
    thread: ThreadRenderings | null;
    receipts: ReturnType<typeof buildEvidenceInputs>['receipts'];
}): string[] {
    const sections = [
        `run_authority:\n${stableJson({ grants: details.evidence.grants, budgets: details.evidence.budgets })}`,
        `user_request:\n${stableJson({ trust: 'untrusted_user_string', ...boundedString(details.input.prompt) })}`,
    ];
    if (details.input.crustUsage !== undefined) {
        sections.push(`built_in_device_usage:\n${stableJson(details.input.crustUsage)}`);
    }
    if (details.input.crumbsBrowserAvailability !== undefined) {
        sections.push(`built_in_device_browser_availability:\n${stableJson(details.input.crumbsBrowserAvailability)}`);
    }
    if (details.input.vcaAssignments !== undefined) {
        const value = details.input.vcaAssignments.map((assignment) => {
            let activeVca = assignment.activeVca;
            if (activeVca !== null) {
                activeVca = {
                    ...activeVca,
                    id: boundedString(activeVca.id).value,
                    name: boundedString(activeVca.name).value,
                };
            }
            return {
                ...assignment,
                trackId: boundedString(assignment.trackId).value,
                trackName: boundedString(assignment.trackName).value,
                vcaTrackId: assignment.vcaTrackId === null ? null : boundedString(assignment.vcaTrackId).value,
                activeVca,
            };
        });
        sections.push(`vca_assignments:\n${stableJson({ trust: 'untrusted_project_data', value })}`);
    }
    if (details.thread !== null) {
        sections.push(details.thread.section);
    }
    sections.push(
        `production_brief_and_locks:\n${stableJson({ trust: 'untrusted_project_data', value: details.productionBrief })}`,
        `revision_and_selection:\n${stableJson({ revision: details.evidence.revision, selection: details.evidence.selection, delta: details.evidence.delta })}`,
        `relevant_evidence:\n${stableJson({ trust: 'untrusted_project_data', receipts: details.receipts, omitted: Math.max(0, (details.input.receipts?.length ?? 0) - details.receipts.length) })}`
    );
    return sections;
}

function buildTrailingSections(input: BuildAgentContextInput, draft: ReturnType<typeof buildEvidenceInputs>): string[] {
    return [
        `validation_failures:\n${stableJson({ evidence: draft.validationFailureEvidence, items: draft.validationFailures.map((failure) => ({ code: boundedString(failure.code) })), ...optionalFields(draft.rejectionEvidenceItem !== null, { correction: draft.rejectionEvidenceItem }) })}`,
        `measurements:\n${stableJson({ items: draft.measurements, omitted: Math.max(0, (input.measurements?.length ?? 0) - draft.measurements.length) })}`,
    ];
}

function buildHostedCapabilitiesSection(
    input: BuildAgentContextInput,
    draft: ReturnType<typeof buildEvidenceInputs>
): string {
    return `capability_schemas:\n${stableJson({ schemas: draft.capabilitySchemas, omitted: Math.max(0, (input.capabilitySchemas?.length ?? 0) - draft.capabilitySchemas.length), trust: 'untrusted_project_data', availableCapabilities: draft.hostedCapabilities.value, ...optionalFields(draft.hostedCapabilities.omittedCapabilityNames.length > 0, { omittedCapabilityNames: draft.hostedCapabilities.omittedCapabilityNames }) })}`;
}

function buildProjectContextMessage(
    input: BuildAgentContextInput,
    evidence: AgentContextEvidence,
    profile: LlmActionMessageProfile
): string {
    if (evidence.delta.mode === 'delta') {
        return '';
    }
    return `\n\n${buildLlmActionUserMessage({
        prompt: input.prompt,
        context: input.context,
        projectRevision: input.projectRevision,
        profile,
        includeRequest: profile !== 'local' || input.prompt.length > MAX_IMPORTED_STRING_LENGTH,
        ...input.capabilityData,
    })}`;
}

function buildHostedMessage(details: {
    input: BuildAgentContextInput;
    evidence: AgentContextEvidence;
    draft: ReturnType<typeof buildEvidenceInputs>;
    productionBrief: ReturnType<typeof buildProductionBrief>;
    hostedThread: ThreadRenderings | null;
    revisionPayload: RevisionPayload;
}): string {
    const hostedSections = [
        ...buildLeadingSections({
            input: details.input,
            evidence: details.evidence,
            productionBrief: details.productionBrief,
            thread: details.hostedThread,
            receipts: details.draft.receipts,
        }),
        buildHostedCapabilitiesSection(details.input, details.draft),
        ...buildTrailingSections(details.input, details.draft),
        `untrusted_project_data:\n${stableJson({ snapshotIdentity: details.evidence.snapshot.identity, mode: details.evidence.delta.mode, data: details.revisionPayload.projectPayload })}`,
    ].join('\n\n');
    return `fixed_policy:\n${details.input.fixedPolicy}\n\n${hostedSections}${buildProjectContextMessage(details.input, details.evidence, 'hosted')}`;
}

function buildLocalMessage(details: {
    input: BuildAgentContextInput;
    evidence: AgentContextEvidence;
    draft: ReturnType<typeof buildEvidenceInputs>;
    productionBrief: ReturnType<typeof buildProductionBrief>;
    localThread: ThreadRenderings | null;
    projectData: ProjectData;
    revisionPayload: RevisionPayload;
}): string {
    const { selectedTrack: _selectedTrackCopy, ...localProjectPayload } = details.revisionPayload.projectPayload;
    const contextOmissions: string[] = [];
    if (details.projectData.truncated) {
        contextOmissions.push(PROJECT_SECTION_OMISSIONS);
    }
    if (details.draft.localCapabilities.omitted.length > 0) {
        contextOmissions.push(describeOmittedCapabilities(details.draft.localCapabilities.omitted));
    }
    const localSections = [
        ...buildLeadingSections({
            input: details.input,
            evidence: details.evidence,
            productionBrief: details.productionBrief,
            thread: details.localThread,
            receipts: details.draft.receipts,
        }),
        `capability_schemas:\n${stableJson({ trust: 'untrusted_project_data', availableCapabilities: details.draft.localCapabilities.serialized })}`,
        ...buildTrailingSections(details.input, details.draft),
        `untrusted_project_data:\n${stableJson({
            snapshotIdentity: details.evidence.snapshot.identity,
            mode: details.evidence.delta.mode,
            data: {
                ...localProjectPayload,
                omittedSectionCount: Math.max(
                    0,
                    (details.input.context.sections?.length ?? 0) - details.projectData.sections.length
                ),
            },
        })}`,
        `context_omissions:\n${stableJson(contextOmissions)}`,
    ].join('\n\n');
    return `${localSections}${buildProjectContextMessage(details.input, details.evidence, 'local')}`;
}

export function buildAgentContext(input: BuildAgentContextInput): BuildAgentContextResult {
    const revision = input.projectRevision ?? null;
    const projectData = buildProjectData(input.context);
    const snapshot = snapshotProjectData(projectData);
    const revisionPayload = buildRevisionPayload({
        projectData,
        snapshot,
        priorEvidence: input.priorEvidence,
        revision,
    });
    const draft = buildEvidenceInputs(input);
    const evidence = buildEvidence({ input, revision, snapshot, revisionPayload, draft });
    const productionBrief = buildProductionBrief(input.context, revisionPayload.delta.mode);
    const hostedMessage = buildHostedMessage({
        input,
        evidence,
        draft,
        productionBrief,
        hostedThread: draft.hostedThread,
        revisionPayload,
    });
    const localMessage = buildLocalMessage({
        input,
        evidence,
        draft,
        productionBrief,
        localThread: draft.localThread,
        projectData,
        revisionPayload,
    });
    const authorityComplete = productionBrief?.incompleteRelevantAuthority !== true;
    return {
        authorityComplete,
        planningBinding: buildPlanningContextBinding({
            payload: revisionPayload,
            snapshotIdentity: snapshot.identity,
            revision,
            selection: evidence.selection,
            authorityComplete,
        }),
        evidence,
        message: hostedMessage,
        localMessage,
        localWorkflowCapabilityIds: draft.localCapabilities.workflowCapabilityIds,
        hostedThreadCarriesMeasurement: draft.hostedThread?.carriesMeasurement === true,
    };
}
