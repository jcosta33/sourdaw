import { logger } from '#/infra/logger/appLogger';
import { requiresAppActionConfirmation } from '#/modules/Command/useCases';
import { doesProductionBriefAllowActionBatch } from '#/modules/Project/useCases';

import { type AgentRunProviderProposal, type AgentRunScope } from '../models/AgentRun';
import { type CreativeRequestAuthority } from '../models/CreativeInterpretation';
import { type IntentResult } from '../models/IntentResult';
import { type PerceptualConstraintReading } from '../models/PerceptualConstraint';
import { type PlanningOutcome } from '../models/PlanningOutcome';
import { type PlanningRejectionEvidence } from '../models/PlanningRejectionEvidence';
import { type BoundRequestProtections, type ProposalProtectionFacts } from '../models/ProposalGroundingBasis';
import { type RetainedCompilation } from '../models/RetainedCompilation';
import { type SemanticCommandListMatchSelectorRecord } from '../models/SemanticCommandList';
import { type ThreadContext } from '../models/ThreadContext';
import { type WorkflowCapabilityId } from '../models/WorkflowCapability';
import { containsMidiNoteEditCall } from '../transformers/containsMidiNoteEditCall';
import { type ToolCallResult } from '../transformers/toolCallParser';
import { unionPerceptualConstraintReadings } from '../transformers/unionPerceptualConstraintReadings';
import { unionProtectedObjects } from '../transformers/unionProtectedObjects';

import { captureMidiNoteEditGuard } from './actionStateGuards/captureMidiNoteEditGuard';
import { type MaterializeActionStateGuardsOptions } from './actionStateGuards/MaterializationState';
import { areStatedRangesAdmissible } from './areStatedRangesAdmissible';
import { materializeBatchLocalActionIdentities } from './batchBindings/materializeBatchLocalActionIdentities';
import { bridgeLlmCommandBatch } from './bridgeLlmCommandBatch';
import { checkMidiNoteEditAuthority } from './checkMidiNoteEditAuthority';
import { type ArbitraryCommandListEvidence } from './compileArbitraryCommandList';
import { deriveMatchSelectorPredicates } from './deriveMatchSelectorPredicates';
import { describeRejectedActions } from './describeRejectedActions';
import { getPlannedActionTargetRanges } from './getPlannedActionTargetRanges';
import { type ProjectContext } from './getProjectContext';
import { listRejectedActions } from './listRejectedActions';
import { materializeActionStateGuards } from './materializeActionStateGuards';
import { findExcludedDimensionEdit } from './perceptualConstraints/findExcludedDimensionEdit';
import { promptPlanningResults } from './promptPlanning/promptPlanningResults';
import { unionProposalProtectionFacts } from './proposalShape/proposalGroundingBasis';
import { readPlanningMarkerSignatures } from './readPlanningMarkerSignatures';
import { validateActions } from './validateActions';
import { withProtectedTargets } from './withProtectedTargets';
import { composeVerifiedProviderProposalScope } from './workflowScopes/composeVerifiedProviderProposalScope';
import { getApplicationProtectedObjects } from './workflowScopes/getApplicationProtectedObjects';
import { getSidechainRoutingPromptScope } from './workflowScopes/getSidechainRoutingPromptScope';

const { boundedProviderFragment } = promptPlanningResults;

type GroundCompiledCommandBatchInput = {
    toolCalls: readonly ToolCallResult[];
    context: ProjectContext;
    prompt: string;
    projectRevision: string | undefined;
    workflowCapabilityId: WorkflowCapabilityId | undefined;
    compilerEvidence: ArbitraryCommandListEvidence | undefined;
    selectedCompilations: readonly RetainedCompilation[];
    transformCommands: readonly ToolCallResult[];
    transformTargetIds: readonly string[];
    creativeAuthority: CreativeRequestAuthority | undefined;
    musicalReadProof?: Parameters<typeof checkMidiNoteEditAuthority>[0]['proof'];
    thread?: ThreadContext | null;
    providerProposal: AgentRunProviderProposal | null;
    /** Immutable structured restrictions on the pending card being refined. */
    refinementProtections?: ProposalProtectionFacts;
    /** Resolved protections of this exact request when replaying a later scheduled slice. */
    requestProtections?: BoundRequestProtections;
    /**
     * The request's perceptual constraints as they were read when its run was planned. A later batch
     * of an application-planned run is held to exactly these.
     */
    recordedConstraints?: PerceptualConstraintReading;
};

type GroundedFields = {
    nativeLiteralUses: ReturnType<typeof bridgeLlmCommandBatch>['nativeLiteralUses'];
    actions: IntentResult['actions'];
    actionCommandGraph: IntentResult['actionCommandGraph'];
    requiresConfirmation: boolean;
    providerKnownTargetIds: string[] | undefined;
    matchSelectorPredicates: SemanticCommandListMatchSelectorRecord[];
    providerProposal: AgentRunProviderProposal | null;
    protectionFacts: ProposalProtectionFacts;
};

type GroundCompiledCommandBatchResult =
    | { status: 'rejected'; rejectionReason: string; rejectionEvidence?: PlanningRejectionEvidence }
    | { status: 'clarify'; planningOutcome: Extract<PlanningOutcome, { kind: 'clarify' }> }
    | { status: 'empty' }
    | ({ status: 'grounded' } & GroundedFields);

type Bridged = ReturnType<typeof bridgeLlmCommandBatch>;
type Guarded = Extract<ReturnType<typeof materializeActionStateGuards>, { status: 'accepted' }>;

function buildTransformProof(input: GroundCompiledCommandBatchInput) {
    if (input.selectedCompilations.length === 0) {
        return undefined;
    }
    return {
        revision: input.projectRevision ?? '',
        creativeAuthorityId: input.creativeAuthority?.authorityId ?? null,
        compilations: input.selectedCompilations,
    };
}

function resolveProtectedObjectNames(
    ids: readonly string[],
    context: ProjectContext
): Array<{ id: string; name: string }> {
    const namesById = new Map<string, string>();
    for (const track of context.tracks) {
        namesById.set(track.id, track.name);
        for (const clip of track.clips) {
            namesById.set(clip.id, clip.name);
        }
        for (const device of track.devices) {
            namesById.set(device.id, `${track.name} ${device.name ?? device.type}`);
        }
    }
    for (const layer of context.adjustmentLayers ?? []) {
        namesById.set(layer.id, layer.name);
    }
    for (const lane of context.automationLanes ?? []) {
        namesById.set(lane.id, lane.name);
    }
    return ids.map((id) => ({ id, name: namesById.get(id) ?? id }));
}

function readStructuredInputProtections(input: GroundCompiledCommandBatchInput): ProposalProtectionFacts {
    const groups: ProposalProtectionFacts[] = [];
    if (input.requestProtections !== undefined) {
        groups.push(input.requestProtections.facts);
    }
    if (input.refinementProtections !== undefined) {
        groups.push(input.refinementProtections);
    }
    const proposalProtectedIds = input.providerProposal?.scope.protectedTargetIds ?? [];
    if (proposalProtectedIds.length > 0) {
        groups.push({
            protectedUnchanged: resolveProtectedObjectNames(proposalProtectedIds, input.context),
            protectedControls: [],
        });
    }
    return unionProposalProtectionFacts(...groups);
}

function resolveEffectiveWorkflowCapabilityId(
    input: GroundCompiledCommandBatchInput
): WorkflowCapabilityId | undefined {
    if (input.workflowCapabilityId !== undefined) {
        return input.workflowCapabilityId;
    }
    if (
        input.compilerEvidence === undefined &&
        input.toolCalls.length > 0 &&
        input.toolCalls.every(
            (call) => call.name === 'addSidechainRoute' && typeof call.arguments.targetDeviceId === 'string'
        ) &&
        getSidechainRoutingPromptScope(input.context).status === 'request'
    ) {
        return 'sidechain-routing';
    }
    return undefined;
}

function bridgeCompiledCalls(
    input: GroundCompiledCommandBatchInput,
    midiNoteEdit: MaterializeActionStateGuardsOptions['midiNoteEdit'],
    inputProtectionFacts: ProposalProtectionFacts
): Bridged | Extract<GroundCompiledCommandBatchResult, { status: 'rejected' }> {
    const { markerSignatures, sectionSignatures } = readPlanningMarkerSignatures();
    const transformProof = buildTransformProof(input);
    const bridged = bridgeLlmCommandBatch({
        calls: input.toolCalls,
        context: input.context,
        markerSignatures,
        sectionSignatures,
        compilerEvidence: input.compilerEvidence,
        transformProof,
        projectRevision: input.projectRevision,
        workflowCapabilityId: resolveEffectiveWorkflowCapabilityId(input),
        creativeAuthority: input.creativeAuthority,
        midiNoteEditClipId: midiNoteEdit?.clipId,
        protectionFacts: inputProtectionFacts,
    });
    for (const rejected of bridged.rejections) {
        logger.warn(`[AI] Rejected tool call ${String(rejected.index)} (${rejected.name}): ${rejected.reason}`);
    }

    if (bridged.rejections.length > 0) {
        const reason = bridged.rejections.map((rejection) => `${rejection.name}: ${rejection.reason}`).join('; ');
        const firstRejection = bridged.rejections[0]!;
        const rejectedCall = input.toolCalls[firstRejection.index];
        const rejectionEvidence: PlanningRejectionEvidence = {
            kind: 'constraint',
            command: { index: firstRejection.index, name: firstRejection.name },
            reason: firstRejection.reason,
        };
        if (rejectedCall) {
            rejectionEvidence.rejectedFragment = boundedProviderFragment(rejectedCall.arguments);
        }
        return { status: 'rejected', rejectionReason: `Provider action rejected: ${reason}`, rejectionEvidence };
    }
    return bridged;
}

function bindBridgedActions(
    bridged: Bridged,
    context: ProjectContext,
    midiNoteEdit: MaterializeActionStateGuardsOptions['midiNoteEdit']
): Guarded | Extract<GroundCompiledCommandBatchResult, { status: 'rejected' | 'clarify' }> {
    const validated = validateActions(bridged.actions, bridged.batchLocalActionIdentities);
    if (validated.length !== bridged.actions.length) {
        const rejectedTypes = describeRejectedActions(listRejectedActions(bridged.actions, validated));
        logger.warn('[AI] Rejected LLM action batch because runtime validation removed an action');
        return { status: 'rejected', rejectionReason: `Provider action failed runtime validation: ${rejectedTypes}` };
    }

    const materialized = materializeBatchLocalActionIdentities(validated, bridged.batchLocalActionIdentities ?? []);
    if (materialized.status === 'rejected') {
        logger.warn(`[AI] Rejected LLM action batch because ${materialized.reason}`);
        return { status: 'rejected', rejectionReason: `Provider action identity rejected: ${materialized.reason}` };
    }

    const guarded = materializeActionStateGuards(materialized.actions, context, {
        appOwnedRenderTailSeconds: bridged.appOwnedRenderTailSeconds,
        bassProcessingCopyScope: bridged.bassProcessingCopyScope,
        midiOverlapTransformScope: bridged.midiOverlapTransformScope,
        midiNoteEdit,
        drumPreviewBranchesScope: bridged.drumPreviewBranchesScope,
        syncopatedArpeggioScope: bridged.syncopatedArpeggioScope,
    });
    if (guarded.status === 'rejected' && guarded.questions !== undefined) {
        return {
            status: 'clarify',
            planningOutcome: { kind: 'clarify', reason: guarded.reason, questions: [...guarded.questions] },
        };
    }
    if (guarded.status === 'rejected') {
        logger.warn(`[AI] Rejected LLM action batch because ${guarded.reason}`);
        return { status: 'rejected', rejectionReason: `Provider action state binding rejected: ${guarded.reason}` };
    }
    if (!doesProductionBriefAllowActionBatch(guarded.actions)) {
        return { status: 'rejected', rejectionReason: 'Provider action conflicts with locked production intent.' };
    }
    return guarded;
}

function recordPerceptualConstraints(
    facts: ProposalProtectionFacts,
    reading: PerceptualConstraintReading
): ProposalProtectionFacts {
    if (reading.constraints.length === 0 && reading.unsupported.length === 0) {
        return facts;
    }
    return { ...facts, perceptualConstraints: reading };
}

function isOrdinaryBatch(input: GroundCompiledCommandBatchInput): boolean {
    return (
        input.compilerEvidence === undefined &&
        input.selectedCompilations.length === 0 &&
        input.transformCommands.length === 0 &&
        input.creativeAuthority === undefined &&
        resolveEffectiveWorkflowCapabilityId(input) === undefined
    );
}

/**
 * The scope the chat compares with the compiled batch. Only an ordinary plain-command batch may
 * replace the model's stated ranges with the ranges its commands derive, and only where those
 * stated ranges are admissible; every other batch keeps the model's scope.
 */
function chooseProposalScope(
    scope: AgentRunScope,
    input: GroundCompiledCommandBatchInput,
    actions: IntentResult['actions']
): AgentRunScope {
    const requestTied = isOrdinaryBatch(input);
    if (!requestTied) {
        return scope;
    }
    if (
        !areStatedRangesAdmissible({ actions, statedRanges: scope.targetRanges, requestTied, context: input.context })
    ) {
        return scope;
    }
    return { ...scope, targetRanges: getPlannedActionTargetRanges(actions) };
}

function composeProtectionFacts(
    input: GroundCompiledCommandBatchInput,
    guarded: Guarded,
    inputProtectionFacts: ProposalProtectionFacts
): ProposalProtectionFacts {
    if (input.requestProtections !== undefined) {
        return unionProposalProtectionFacts(input.requestProtections.facts);
    }
    const applicationProtections = getApplicationProtectedObjects({
        actions: guarded.actions,
        context: input.context,
        workflowCapabilityId: input.workflowCapabilityId,
    });
    return unionProposalProtectionFacts(inputProtectionFacts, {
        protectedUnchanged: unionProtectedObjects(applicationProtections),
        protectedControls: [],
    });
}

function composeGroundedFields(args: {
    input: GroundCompiledCommandBatchInput;
    bridged: Bridged;
    guarded: Guarded;
    constraints: PerceptualConstraintReading;
    inputProtectionFacts: ProposalProtectionFacts;
}): GroundedFields {
    const { input, bridged, guarded, constraints, inputProtectionFacts } = args;
    const protectionFacts = recordPerceptualConstraints(
        composeProtectionFacts(input, guarded, inputProtectionFacts),
        constraints
    );
    const verifiedProviderProposalScope = composeVerifiedProviderProposalScope({
        actions: guarded.actions,
        compilerEvidence: input.compilerEvidence,
        appOwnedTargetIds: input.transformCommands.length === 0 ? undefined : input.transformTargetIds,
        context: input.context,
        workflowCapabilityId: input.workflowCapabilityId,
        requestProtectionFacts: input.requestProtections?.facts,
    });
    let effectiveProviderProposal = input.providerProposal;
    if (effectiveProviderProposal !== null) {
        effectiveProviderProposal = {
            ...effectiveProviderProposal,
            scope:
                verifiedProviderProposalScope ??
                chooseProposalScope(effectiveProviderProposal.scope, input, guarded.actions),
        };
    }
    if (
        effectiveProviderProposal !== null &&
        bridged.actionCommandGraph !== undefined &&
        input.compilerEvidence === undefined
    ) {
        effectiveProviderProposal = {
            ...effectiveProviderProposal,
            scope: {
                ...effectiveProviderProposal.scope,
                targetIds: [
                    ...new Set([
                        ...effectiveProviderProposal.scope.targetIds,
                        ...(bridged.batchLocalActionIdentities ?? []).flatMap((identity) =>
                            identity.actionType === 'createBus' ? [identity.busId] : []
                        ),
                    ]),
                ],
            },
        };
    }

    effectiveProviderProposal = withProtectedTargets(
        effectiveProviderProposal,
        protectionFacts.protectedUnchanged.map((object) => object.id)
    );

    const matchSelectorPredicates: SemanticCommandListMatchSelectorRecord[] = deriveMatchSelectorPredicates(
        input.compilerEvidence,
        input.transformCommands.length
    );

    return {
        actions: guarded.actions,
        nativeLiteralUses: bridged.nativeLiteralUses,
        actionCommandGraph: bridged.actionCommandGraph,
        requiresConfirmation: requiresAppActionConfirmation(guarded.actions),
        providerKnownTargetIds: getProviderKnownTargetIds(input),
        matchSelectorPredicates,
        providerProposal: effectiveProviderProposal,
        protectionFacts,
    };
}

function getProviderKnownTargetIds(input: GroundCompiledCommandBatchInput): string[] | undefined {
    if (input.compilerEvidence === undefined && input.transformCommands.length === 0) {
        return undefined;
    }
    const compiledTargetIds = input.compilerEvidence?.providerKnownTargetIds ?? [];
    return [...new Set([...compiledTargetIds, ...input.transformTargetIds])];
}

function readCompiledMidiEditAuthority(input: GroundCompiledCommandBatchInput) {
    const compiled = input.compilerEvidence?.commands;
    const command = compiled?.[0];
    if (
        compiled?.length !== 1 ||
        command?.name !== 'editMidiNotes' ||
        input.workflowCapabilityId !== undefined ||
        input.selectedCompilations.length > 0 ||
        input.transformCommands.length > 0 ||
        input.refinementProtections !== undefined
    ) {
        return null;
    }
    return checkMidiNoteEditAuthority({
        call: command,
        proof: input.musicalReadProof,
        authority: input.creativeAuthority,
        context: input.context,
        revision: input.projectRevision,
    });
}

/**
 * Grounds one compiled command batch against a project snapshot: the deterministic command-batch
 * bridge, runtime validation, batch-local identities, state guards, the production brief,
 * perceptual constraints, and the application-verified scope.
 */
export function groundCompiledCommandBatch(input: GroundCompiledCommandBatchInput): GroundCompiledCommandBatchResult {
    let midiNoteEdit: MaterializeActionStateGuardsOptions['midiNoteEdit'];
    if (containsMidiNoteEditCall(input.toolCalls)) {
        const authority = readCompiledMidiEditAuthority(input);
        const guard = authority && captureMidiNoteEditGuard(authority);
        if (!authority || !guard) {
            return {
                status: 'rejected',
                rejectionReason:
                    'Selective MIDI editing requires a complete current read and one unambiguous base-note selection.',
            };
        }
        midiNoteEdit = { clipId: authority.clipId, guard };
    }
    const inputProtectionFacts = readStructuredInputProtections(input);
    const bridged = bridgeCompiledCalls(input, midiNoteEdit, inputProtectionFacts);
    if ('status' in bridged) {
        return bridged;
    }
    if (bridged.actions.length === 0) {
        return { status: 'empty' };
    }
    const guarded = bindBridgedActions(bridged, input.context, midiNoteEdit);
    if (guarded.status !== 'accepted') {
        return guarded;
    }
    const constraints = unionPerceptualConstraintReadings(
        input.recordedConstraints,
        input.refinementProtections?.perceptualConstraints,
        input.requestProtections?.facts.perceptualConstraints
    );
    const excludedEdit = findExcludedDimensionEdit({
        constraints: constraints.constraints,
        actions: guarded.actions,
        context: input.context,
    });
    if (excludedEdit !== null) {
        logger.warn('[AI] Rejected LLM action batch because it edits a dimension the request excludes');
        return { status: 'rejected', rejectionReason: `Provider action rejected: ${excludedEdit.reason}` };
    }
    return {
        status: 'grounded',
        ...composeGroundedFields({ input, bridged, guarded, constraints, inputProtectionFacts }),
    };
}
