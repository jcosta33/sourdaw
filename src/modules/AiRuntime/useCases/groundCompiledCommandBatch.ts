import { logger } from '#/infra/logger/appLogger';
import { requiresAppActionConfirmation } from '#/modules/Command/useCases';
import { doesProductionBriefAllowActionBatch } from '#/modules/Project/useCases';

import { type AgentRunProviderProposal, type AgentRunScope } from '../models/AgentRun';
import { type CreativeRequestAuthority } from '../models/CreativeInterpretation';
import { type IntentResult } from '../models/IntentResult';
import { type PerceptualConstraintReading } from '../models/PerceptualConstraint';
import { type PlanningOutcome } from '../models/PlanningOutcome';
import { type PlanningRejectionEvidence } from '../models/PlanningRejectionEvidence';
import {
    type BoundRequestProtections,
    type ProposalGroundingBasis,
    type ProposalProtectionFacts,
} from '../models/ProposalGroundingBasis';
import { type RetainedCompilation } from '../models/RetainedCompilation';
import { type SemanticCommandListMatchSelectorRecord } from '../models/SemanticCommandList';
import { type ThreadContext } from '../models/ThreadContext';
import { type WorkflowCapabilityId } from '../models/WorkflowCapability';
import { containsMidiNoteEditCall } from '../transformers/containsMidiNoteEditCall';
import { type ToolCallResult } from '../transformers/toolCallParser';
import { unionProtectedObjects } from '../transformers/unionProtectedObjects';

import { captureMidiNoteEditGuard } from './actionStateGuards/captureMidiNoteEditGuard';
import { type MaterializeActionStateGuardsOptions } from './actionStateGuards/MaterializationState';
import { bridgeGroundedLlmToolCalls } from './agentReference/bridgeGroundedLlmToolCalls';
import { composeVerifiedProviderProposalScope } from './agentReference/composeVerifiedProviderProposalScope';
import { getApplicationProtectedObjects } from './agentReference/getApplicationProtectedObjects';
import { materializeBatchLocalActionIdentities } from './agentReference/materializeBatchLocalActionIdentities';
import { proposalCommandShape } from './agentReference/proposalCommandShape';
import { proposalGroundingBasis, unionProposalProtectionFacts } from './agentReference/proposalGroundingBasis';
import { readExplicitProtections } from './agentReference/readExplicitProtections';
import { readMidiToneProtectionPrompt } from './agentReference/readMidiToneProtectionPrompt';
import { areStatedRangesAdmissible } from './areStatedRangesAdmissible';
import { checkMidiNoteEditAuthority } from './checkMidiNoteEditAuthority';
import { type ArbitraryCommandListEvidence } from './compileArbitraryCommandList';
import { deriveMatchSelectorPredicates } from './deriveMatchSelectorPredicates';
import { describeRejectedActions } from './describeRejectedActions';
import { findRangesNoCommandCanHonour } from './findRangesNoCommandCanHonour';
import { getPlannedActionTargetRanges } from './getPlannedActionTargetRanges';
import { type ProjectContext } from './getProjectContext';
import { listRejectedActions } from './listRejectedActions';
import { materializeActionStateGuards } from './materializeActionStateGuards';
import { findExcludedDimensionEdit } from './perceptualConstraints/findExcludedDimensionEdit';
import { readRequestPerceptualConstraints } from './perceptualConstraints/readRequestPerceptualConstraints';
import { promptPlanningResults } from './promptPlanning/promptPlanningResults';
import { readPlanningMarkerSignatures } from './readPlanningMarkerSignatures';
import { validateActions } from './validateActions';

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
    /**
     * The grounding of the pending card this batch refines. Undefined grounds the batch exactly as
     * any request; it is applied only to an ordinary batch, because only an ordinary card carries one.
     */
    refinementBasis?: ProposalGroundingBasis;
    /** Immutable restrictions on the pending card, including cards without an ordinary grounding witness. */
    refinementProtections?: ProposalProtectionFacts;
    /** Resolved protections of this exact request when replaying a later scheduled slice. */
    requestProtections?: BoundRequestProtections;
    /**
     * The request's perceptual constraints as they were read when its run was planned. A later batch
     * of an application-planned run is held to exactly these, never to a reading of the request
     * against the project as it is when that batch is proposed.
     */
    recordedConstraints?: PerceptualConstraintReading;
};

/** What grounding a refinement against its pending card's basis established. */
type GroundedRefinement = {
    protectedUnchanged: Array<{ id: string; name: string }>;
    keptDirectionActionIndexes: number[];
};

type GroundedFields = {
    nativeLiteralUses: ReturnType<typeof bridgeGroundedLlmToolCalls>['nativeLiteralUses'];
    actions: IntentResult['actions'];
    actionCommandGraph: IntentResult['actionCommandGraph'];
    requiresConfirmation: boolean;
    providerKnownTargetIds: string[] | undefined;
    matchSelectorPredicates: SemanticCommandListMatchSelectorRecord[];
    providerProposal: AgentRunProviderProposal | null;
    /** What a later refinement of this batch's card inherits; only an ordinary batch carries one. */
    groundingBasis: ProposalGroundingBasis | undefined;
    protectionFacts: ProposalProtectionFacts;
    refinement: GroundedRefinement | undefined;
};

type GroundCompiledCommandBatchResult =
    | { status: 'rejected'; rejectionReason: string; rejectionEvidence?: PlanningRejectionEvidence }
    | { status: 'clarify'; planningOutcome: Extract<PlanningOutcome, { kind: 'clarify' }> }
    | { status: 'empty' }
    | ({ status: 'grounded' } & GroundedFields);

type Bridged = ReturnType<typeof bridgeGroundedLlmToolCalls>;
type Guarded = Extract<ReturnType<typeof materializeActionStateGuards>, { status: 'accepted' }>;

/** What the adopted compilations were compiled against, which the bridge checks against this batch. */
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

/**
 * A batch the planner proposed as plain commands: no compiled list, adopted compilation, creative
 * authority or specialized workflow decided any of it, so each command stands on the request text.
 */
function isOrdinaryBatch(input: GroundCompiledCommandBatchInput): boolean {
    return (
        input.compilerEvidence === undefined &&
        input.selectedCompilations.length === 0 &&
        input.transformCommands.length === 0 &&
        input.creativeAuthority === undefined &&
        input.workflowCapabilityId === undefined
    );
}

function bridgeCompiledCalls(
    input: GroundCompiledCommandBatchInput,
    midiNoteEdit: MaterializeActionStateGuardsOptions['midiNoteEdit']
): Bridged | Extract<GroundCompiledCommandBatchResult, { status: 'rejected' | 'clarify' }> {
    const { markerSignatures, sectionSignatures } = readPlanningMarkerSignatures();
    const transformProof = buildTransformProof(input);
    const bridgeInput: Parameters<typeof bridgeGroundedLlmToolCalls>[0] = {
        calls: input.toolCalls,
        context: input.context,
        markerSignatures,
        sectionSignatures,
        prompt: input.prompt,
        compilerEvidence: input.compilerEvidence,
        transformProof,
        projectRevision: input.projectRevision,
        workflowCapabilityId: input.workflowCapabilityId,
        creativeAuthority: input.creativeAuthority,
        midiNoteEditClipId: midiNoteEdit?.clipId,
        midiToneProtectionPrompt: getMidiToneProtectionPrompt(input, midiNoteEdit),
        refinementBasis: isOrdinaryBatch(input) ? input.refinementBasis : undefined,
        protectionFacts: readPriorProtectionFacts(input),
    };
    if (input.requestProtections !== undefined) {
        bridgeInput.requestProtections = input.requestProtections;
    }
    const bridged = bridgeGroundedLlmToolCalls(bridgeInput);
    if (bridged.clarification !== undefined) {
        return {
            status: 'clarify',
            planningOutcome: {
                kind: 'clarify',
                reason: bridged.clarification.reason,
                questions: [...bridged.clarification.questions],
            },
        };
    }
    for (const rejected of bridged.rejections) {
        logger.warn(`[AI] Rejected tool call ${String(rejected.index)} (${rejected.name}): ${rejected.reason}`);
    }

    if (bridged.rejections.length > 0) {
        const reason = bridged.rejections.map((rejection) => `${rejection.name}: ${rejection.reason}`).join('; ');
        // The correction gets one bounded, structured diagnostic for
        // the first failing item: which command, what the app
        // expects, and the provider's own rejected arguments.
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

function getMidiToneProtectionPrompt(
    input: GroundCompiledCommandBatchInput,
    edit: MaterializeActionStateGuardsOptions['midiNoteEdit']
): string | undefined {
    if (!edit || input.creativeAuthority?.editDimensions.some((dimension) => dimension !== 'midi-content')) {
        return undefined;
    }
    return readMidiToneProtectionPrompt({
        prompt: input.prompt,
        context: input.context,
        clipId: edit.clipId,
        trackId: edit.guard.trackId,
        thread: input.thread,
    });
}

/** Runtime validation, batch-local identities, state guards and the production brief, in that order. */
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
        // Two sections answer the request equally: the request is
        // answerable, it only has to say which one it means.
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

/** A reading that states nothing is left off, so an unconstrained card's facts read as they always did. */
function recordPerceptualConstraints(
    facts: ProposalProtectionFacts,
    reading: PerceptualConstraintReading
): ProposalProtectionFacts {
    if (reading.constraints.length === 0 && reading.unsupported.length === 0) {
        return facts;
    }
    return { ...facts, perceptualConstraints: reading };
}

/** What the request names that no command of the batch can honour. Only plain commands stand on the request text. */
function readUnhonouredPlaces(
    input: GroundCompiledCommandBatchInput,
    actions: IntentResult['actions']
): ReturnType<typeof findRangesNoCommandCanHonour> {
    if (!isOrdinaryBatch(input)) {
        return { ranges: [], refusal: null };
    }
    return findRangesNoCommandCanHonour(actions, input.prompt, input.context);
}

/**
 * The scope the chat compares with the compiled batch. The model's own scope comes back where its ranges must be
 * compared, and carries the request's ranges, whatever the model stated, where no command of the batch can honour them.
 */
function chooseProposalScope(
    scope: AgentRunScope,
    input: GroundCompiledCommandBatchInput,
    bridged: Bridged,
    actions: IntentResult['actions']
): AgentRunScope {
    const unhonoured = readUnhonouredPlaces(input, actions).ranges;
    if (unhonoured.length > 0) {
        return { ...scope, targetRanges: unhonoured };
    }
    const requestTied =
        isOrdinaryBatch(input) &&
        (bridged.batchLocalActionIdentities?.length ?? 0) === 0 &&
        bridged.refinement === undefined;
    const statedRanges = scope.targetRanges;
    if (!areStatedRangesAdmissible({ actions, statedRanges, requestTied, context: input.context })) {
        return scope;
    }
    // Ranges follow from the commands once nothing the model stated narrows where they write.
    return { ...scope, targetRanges: getPlannedActionTargetRanges(actions) };
}

function composeGroundedFields(
    input: GroundCompiledCommandBatchInput,
    bridged: Bridged,
    guarded: Guarded,
    constraints: PerceptualConstraintReading
): GroundedFields {
    const protectionFacts = recordPerceptualConstraints(composeProtectionFacts(input, bridged, guarded), constraints);
    const verifiedProviderProposalScope = composeVerifiedProviderProposalScope({
        actions: guarded.actions,
        compilerEvidence: input.compilerEvidence,
        appOwnedTargetIds: input.transformCommands.length === 0 ? undefined : input.transformTargetIds,
        context: input.context,
        prompt: input.prompt,
        workflowCapabilityId: input.workflowCapabilityId,
        requestProtectionFacts: input.requestProtections?.facts,
    });
    let effectiveProviderProposal = input.providerProposal;
    if (effectiveProviderProposal !== null) {
        effectiveProviderProposal = {
            ...effectiveProviderProposal,
            scope:
                verifiedProviderProposalScope ??
                chooseProposalScope(effectiveProviderProposal.scope, input, bridged, guarded.actions),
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

    const protectedObjectIds = protectionFacts.protectedUnchanged.map((object) => object.id);
    if (effectiveProviderProposal !== null && protectedObjectIds.length > 0) {
        effectiveProviderProposal = {
            ...effectiveProviderProposal,
            scope: {
                ...effectiveProviderProposal.scope,
                protectedTargetIds: [
                    ...new Set([...effectiveProviderProposal.scope.protectedTargetIds, ...protectedObjectIds]),
                ],
            },
        };
    }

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
        groundingBasis: composeGroundingBasis(input, bridged, guarded, protectionFacts),
        protectionFacts,
        refinement: toGroundedRefinement(bridged),
    };
}

function toGroundedRefinement(bridged: Bridged): GroundedRefinement | undefined {
    if (bridged.refinement === undefined) {
        return undefined;
    }
    return {
        protectedUnchanged: bridged.refinement.protectedObjects,
        keptDirectionActionIndexes: bridged.refinement.keptDirectionActionIndexes,
    };
}

/**
 * The basis the card for this batch carries, so a terse refinement of it can inherit its grounding.
 * Only an ordinary batch whose commands are the provider's calls one for one carries one: anything an
 * application route expanded, compiled or bound has no single request clause behind each command.
 * Every command must also name a target, the one thing a refinement pairs a call with it by: a card
 * holding a creation, a marker or section command or the tempo refines against its stored batch instead.
 */
function composeGroundingBasis(
    input: GroundCompiledCommandBatchInput,
    bridged: Bridged,
    guarded: Guarded,
    protectionFacts: ProposalProtectionFacts
): ProposalGroundingBasis | undefined {
    const alignsWithCalls =
        guarded.actions.length === input.toolCalls.length &&
        guarded.actions.every((action, index) => action.type === input.toolCalls[index]?.name);
    const everyCallTargets = input.toolCalls.every(
        (call) => proposalCommandShape.targets(call.name, call.arguments).length > 0
    );
    if (
        !isOrdinaryBatch(input) ||
        bridged.actionCommandGraph !== undefined ||
        (bridged.batchLocalActionIdentities?.length ?? 0) > 0 ||
        !alignsWithCalls ||
        !everyCallTargets
    ) {
        return undefined;
    }
    let basis: ProposalGroundingBasis;
    if (input.refinementBasis !== undefined && bridged.refinement !== undefined) {
        basis = proposalGroundingBasis.extend({
            previous: input.refinementBasis,
            prompt: input.prompt,
            calls: input.toolCalls,
            inheritedCommandIndexes: bridged.refinement.inheritedCommandIndexes,
            protectedUnchanged: [],
            protectedControls: [],
        });
    } else {
        basis = proposalGroundingBasis.create({
            prompt: input.prompt,
            calls: input.toolCalls,
            ...protectionFacts,
        });
    }
    return {
        ...basis,
        protectedUnchanged: protectionFacts.protectedUnchanged,
        protectedControls: protectionFacts.protectedControls,
    };
}

function readControlFacts(
    reading: ReturnType<typeof readExplicitProtections>
): ProposalProtectionFacts['protectedControls'] {
    return reading.protectedControls.map(({ trackId, actionTypes, exceptActionTypes }) => {
        const control: ProposalProtectionFacts['protectedControls'][number] = { trackId, operations: actionTypes };
        if (exceptActionTypes !== undefined) {
            control.exceptOperations = exceptActionTypes;
        }
        return control;
    });
}

/** Old cards may carry only a basis; its absent controls retain the established source replay fallback. */
function readPriorProtectionFacts(input: GroundCompiledCommandBatchInput): ProposalProtectionFacts {
    if (input.refinementProtections !== undefined) {
        return unionProposalProtectionFacts(input.refinementProtections);
    }
    const basis = input.refinementBasis;
    if (basis === undefined) {
        return { protectedUnchanged: [], protectedControls: [] };
    }
    return unionProposalProtectionFacts({
        protectedUnchanged: basis.protectedUnchanged,
        protectedControls:
            basis.protectedControls ??
            basis.sources.flatMap((source) => readControlFacts(readExplicitProtections(source.text, input.context))),
    });
}

/** Every route captures restrictions now, independently of whether its commands align to provider calls. */
function composeProtectionFacts(
    input: GroundCompiledCommandBatchInput,
    bridged: Bridged,
    guarded: Guarded
): ProposalProtectionFacts {
    if (input.requestProtections !== undefined) {
        return unionProposalProtectionFacts(input.requestProtections.facts);
    }
    const readProtections = readExplicitProtections(input.prompt, input.context);
    // The tracks and operations the request protects are recorded as they resolve now, so a later
    // refinement never reads this request's selection phrases against a selection that has since moved.
    // The application's protected objects already carry the selection and VCA tracks the reading keeps;
    // the tracks it names are added here.
    const promptProtections = unionProtectedObjects(
        getApplicationProtectedObjects({
            actions: guarded.actions,
            context: input.context,
            prompt: input.prompt,
        }),
        input.context.tracks
            .filter((track) => readProtections.namedTrackIds.includes(track.id))
            .map(({ id, name }) => ({ id, name }))
    );
    return unionProposalProtectionFacts(readPriorProtectionFacts(input), {
        protectedUnchanged: unionProtectedObjects(promptProtections, bridged.refinement?.protectedObjects ?? []),
        protectedControls: readControlFacts(readProtections),
    });
}

/** The direct targets the compiled list and any adopted transform proved, or none without either. */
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
        input.refinementBasis !== undefined ||
        input.refinementProtections !== undefined
    ) {
        return null;
    }
    return checkMidiNoteEditAuthority({
        call: command,
        proof: input.musicalReadProof,
        authority: input.creativeAuthority,
        revision: input.projectRevision,
    });
}

/**
 * Grounds one compiled command batch against a project snapshot: the bridge, runtime validation,
 * batch-local identities, state guards, the production brief, and the application-verified scope.
 * The planner grounds a provider's first batch through it, and a run grounds each later batch of a
 * schedule through it again at the revision that batch is proposed against, so every batch crosses
 * the same gates whichever turn produced it.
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
    const bridged = bridgeCompiledCalls(input, midiNoteEdit);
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
    // Refused here, inside planning, so the provider can answer with a batch that leaves the
    // excluded dimension alone; compilation refuses it again for every route that skips the loop.
    // A refinement is held to the constraints its card recorded, whichever route grounds it.
    const constraints =
        input.recordedConstraints ??
        readRequestPerceptualConstraints({
            prompt: input.prompt,
            context: input.context,
            recorded: input.refinementProtections?.perceptualConstraints,
        });
    const excludedEdit = findExcludedDimensionEdit({
        constraints: constraints.constraints,
        actions: guarded.actions,
        context: input.context,
    });
    if (excludedEdit !== null) {
        logger.warn('[AI] Rejected LLM action batch because it edits a dimension the request excludes');
        return { status: 'rejected', rejectionReason: `Provider action rejected: ${excludedEdit.reason}` };
    }
    const { refusal } = readUnhonouredPlaces(input, guarded.actions);
    if (refusal !== null) {
        logger.warn('[AI] Rejected LLM action batch because the project cannot settle the place the request names');
        return { status: 'rejected', rejectionReason: `Provider action rejected: ${refusal}` };
    }
    return { status: 'grounded', ...composeGroundedFields(input, bridged, guarded, constraints) };
}
