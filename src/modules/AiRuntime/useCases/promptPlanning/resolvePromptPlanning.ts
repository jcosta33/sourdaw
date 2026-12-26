import { canonicalJson } from '#/utils/canonicalDigest';

import { type ApplicationToolReceipt } from '../../models/ApplicationOwnedTool';
import { type BriefReadingOffer } from '../../models/BriefReading';
import { type CommandBatchDecline } from '../../models/CommandBatchDecline';
import { CREATIVE_INTERPRETATION_TOOL_NAME, type CreativeRequestAuthority } from '../../models/CreativeInterpretation';
import { type IntentResult } from '../../models/IntentResult';
import { type MeasuredPreview } from '../../models/MeasuredPreview';
import { type MetricNativeLiteralUse } from '../../models/MetricGoalAdmission';
import { type PlanningOutcome } from '../../models/PlanningOutcome';
import { type RetainedCompilation } from '../../models/RetainedCompilation';
import { WORKFLOW_CAPABILITY_TOOL_NAME } from '../../models/WorkflowCapability';
import { getPendingActionConfirmation } from '../../stores/pendingActionConfirmationStore';
import { extractAgentPlanProposal } from '../../transformers/normalizeAgentPlanProposal';
import { admitProposalRefinement } from '../../validators/admitProposalRefinement';
import { readToolPerceptualConstraintReading } from '../../validators/readToolPerceptualConstraintReading';
import { admitBriefProposal } from '../admitBriefProposal';
import { getApplicationProtectedObjects } from '../agentReference/getApplicationProtectedObjects';
import { AGENT_COMMAND_INDEX_SEARCH_TOOL_NAME, COMMAND_BATCH_PROPOSAL_TOOL_NAME } from '../agentToolCatalog';
import { collectMetricGoalProof } from '../collectMetricGoalProof';
import { type MetricGoalState } from '../metricGoalContractTypes';
import { metricGoalStateCodec } from '../metricGoalStateCodec';
import { readBriefMixIntent } from '../readBriefMixIntent';
import { buildBriefReadings } from '../vibeRun/buildBriefReadings';
import { describeBriefReadings } from '../vibeRun/describeBriefReadings';
import { planBriefVibeRun } from '../vibeRun/planBriefVibeRun';
import { readUnmatchedMixQualities } from '../vibeRun/readUnmatchedMixQualities';
import { withProtectedTargets } from '../withProtectedTargets';

import { promptPlanningResults } from './promptPlanningResults';

import type { ApplicationOwnedToolLoopOutcome } from '../applicationOwnedToolLoop';
import type { PromptPlanningProposal, PromptPlanningRun } from './promptPlanningTypes';

const { boundedProviderFragment, UNREADABLE_VERIFICATION_RECORD, createChatHandOffResult, createResolutionRejection } =
    promptPlanningResults;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The measured preview a proposal adopted. Whether its figures describe the batch that runs is
 * decided where that batch is persisted for approval, by content hash, because only there does
 * the final batch exist: anything the turn added beside the preview, or any grounding that came
 * out differently, changes the hash and drops the figures.
 */
function readAdoptedMeasuredPreview(selectedCompilations: readonly RetainedCompilation[]): MeasuredPreview | null {
    const adopted = selectedCompilations.find((compiled) => compiled.kind === 'preview');
    return adopted?.kind === 'preview' ? adopted.measuredPreview : null;
}

/**
 * Turns a provider decline into an outcome, or refuses it. `unsupported` is a claim about the whole
 * catalog, so it only stands when this run actually searched the command index; without that
 * receipt the provider is guessing from vocabulary rather than from evidence.
 */
function classifyProviderDecline(
    decline: CommandBatchDecline,
    receipts: readonly ApplicationToolReceipt[],
    searchedIntents: readonly string[]
): PlanningOutcome {
    const { kind, reason, questions } = decline;
    if (kind === 'clarify') {
        if (questions.length === 0) {
            return { kind: 'denied', reason: 'Provider asked for clarification without a question.' };
        }
        return { kind: 'clarify', reason, questions };
    }
    const searchedCommandIndex = receipts.some(
        (receipt) => receipt.toolName === AGENT_COMMAND_INDEX_SEARCH_TOOL_NAME && receipt.status === 'success'
    );
    if (!searchedCommandIndex) {
        return { kind: 'denied', reason: 'Provider declined as unsupported without searching the command index.' };
    }
    return { kind: 'unsupported', reason, searchedIntents: [...searchedIntents] };
}

/** The fields that say what the request was admitted to mean; `authorityId` is identity, not meaning. */
function creativeAuthorityMeaning(authority: CreativeRequestAuthority): string {
    return canonicalJson({
        catalogId: authority.catalogId,
        requestDigest: authority.requestDigest,
        revision: authority.revision,
        mode: authority.mode,
        targets: authority.targets,
        editDimensions: authority.editDimensions,
        prohibitions: authority.prohibitions,
        creationSlots: authority.creationSlots,
        uncertainty: authority.uncertainty,
    });
}

/**
 * A bounded correction re-runs the same request; it may not come back having decided that request
 * meant something else. The original record is reused unchanged, so downstream evidence stays bound
 * to the one authority the first attempt minted.
 */
function reconcileCorrectionCreativeAuthority(
    original: CreativeRequestAuthority | null,
    admitted: CreativeRequestAuthority | undefined
):
    | { status: 'reused'; creativeAuthority: CreativeRequestAuthority | undefined }
    | { status: 'rejected'; reason: string } {
    if (admitted === undefined) {
        return { status: 'reused', creativeAuthority: original ?? undefined };
    }
    if (original === null || creativeAuthorityMeaning(original) !== creativeAuthorityMeaning(admitted)) {
        return { status: 'rejected', reason: 'Provider correction changed the admitted creative authority.' };
    }
    return { status: 'reused', creativeAuthority: { ...admitted, authorityId: original.authorityId } };
}

type CompletePlanningOutcome = PromptPlanningProposal['outcome'];
type ApplicationReceiptFields = PromptPlanningProposal['applicationToolReceiptFields'];
type CreativeAuthorityFields = Pick<IntentResult, 'creativeAuthority'>;

type EarlyResolution =
    | { kind: 'result'; result: IntentResult }
    | { kind: 'continue'; creativeAuthorityFields: CreativeAuthorityFields; outcome: CompletePlanningOutcome };

type ResolvedRefinement = {
    providerProposal: PromptPlanningProposal['providerProposal'];
    proposedBatch: PromptPlanningProposal['proposedBatch'];
    proposedConstraints: PromptPlanningProposal['proposedConstraints'];
    refinement: PromptPlanningProposal['refinement'];
    refinementFields: PromptPlanningProposal['refinementFields'];
    refinedCard: PromptPlanningProposal['refinedCard'];
    refinedBasis: PromptPlanningProposal['refinedBasis'];
    refinedProtections: PromptPlanningProposal['refinedProtections'];
    selectedCompilations: PromptPlanningProposal['selectedCompilations'];
    adoptedRecipes: PromptPlanningProposal['adoptedRecipes'];
    measuredPreview: PromptPlanningProposal['measuredPreview'];
    inheritedMetricState: PromptPlanningProposal['inheritedMetricState'];
};

type ResolvedMetricState = {
    authorities: PromptPlanningProposal['authorities'];
    admittedMetricAuthority: PromptPlanningProposal['admittedMetricAuthority'];
    metricProofs: PromptPlanningProposal['metricProofs'];
    serializeMetricGoalState: PromptPlanningProposal['serializeMetricGoalState'];
};

type BriefPlan = {
    brief: Extract<RetainedCompilation, { kind: 'brief' }>;
    action: Extract<ReturnType<typeof admitBriefProposal>, { status: 'admitted' }>['action'];
    mixIntent: NonNullable<ReturnType<typeof readBriefMixIntent>>;
    metricGoalState: string;
    readings: ReturnType<typeof buildBriefReadings>;
    /** The provider's proposal, declaring the protection the card shows for this brief. */
    providerProposal: PromptPlanningProposal['providerProposal'];
};

type BriefResolutionInput = {
    run: PromptPlanningRun;
    outcome: CompletePlanningOutcome;
    refinement: ResolvedRefinement;
    metrics: ResolvedMetricState;
    creativeAuthorityFields: CreativeAuthorityFields;
};

function readCreativeAuthorityFields(authority: CreativeRequestAuthority | undefined): CreativeAuthorityFields {
    const fields: CreativeAuthorityFields = {};
    if (authority !== undefined) {
        fields.creativeAuthority = authority;
    }
    return fields;
}

function reconcileStagedIntakeAuthorities(
    run: PromptPlanningRun,
    planningOutcome: ApplicationOwnedToolLoopOutcome
): void {
    const authorityState = run.prepared.authorities;
    const successfulIntakeReceipts = planningOutcome.receipts.filter(
        (receipt) =>
            receipt.status === 'success' &&
            (receipt.toolName === CREATIVE_INTERPRETATION_TOOL_NAME ||
                (receipt.toolName === WORKFLOW_CAPABILITY_TOOL_NAME &&
                    isRecord(receipt.data) &&
                    receipt.data.origin === 'admitted-workflow' &&
                    receipt.data.capabilityId === authorityState.admittedWorkflow?.capabilityId))
    );
    if (authorityState.metricAuthority !== undefined) {
        const staged = authorityState.metricAuthority;
        if (
            !successfulIntakeReceipts.some(
                (receipt) => receipt.callId === staged.callId && receipt.turn === staged.turn
            )
        ) {
            authorityState.metricAuthority = undefined;
            authorityState.admittedWorkflow = undefined;
        }
    }
    if (authorityState.creativeAuthority !== undefined) {
        const staged = authorityState.creativeAuthority;
        if (
            !successfulIntakeReceipts.some(
                (receipt) => isRecord(receipt.data) && receipt.data.authorityId === staged.authorityId
            )
        ) {
            authorityState.creativeAuthority = undefined;
        }
    }
}

function createApplicationToolReceiptFields(
    planningOutcome: ApplicationOwnedToolLoopOutcome
): ApplicationReceiptFields {
    const fields: ApplicationReceiptFields = {};
    if (planningOutcome.receipts.length === 0) {
        return fields;
    }
    fields.applicationToolReceipts = [...planningOutcome.receipts];
    if (planningOutcome.status === 'complete' && planningOutcome.terminalMeasurementSettlement !== undefined) {
        fields.terminalMeasurementSettlement = planningOutcome.terminalMeasurementSettlement;
    }
    return fields;
}

function resolveEarlyOutcome(
    run: PromptPlanningRun,
    planningOutcome: ApplicationOwnedToolLoopOutcome,
    applicationToolReceiptFields: ApplicationReceiptFields
): EarlyResolution {
    const { prompt, signal, correction } = run.input;
    const readonly = run.prepared.readonly;
    const authorityState = run.prepared.authorities;
    if (signal?.aborted) {
        return {
            kind: 'result',
            result: createResolutionRejection({ prompt, applicationToolReceiptFields }),
        };
    }
    let creativeAuthorityFields = readCreativeAuthorityFields(authorityState.creativeAuthority);
    if (correction !== undefined) {
        const reused = reconcileCorrectionCreativeAuthority(
            correction.creativeAuthority,
            authorityState.creativeAuthority
        );
        if (reused.status === 'rejected') {
            return {
                kind: 'result',
                result: createResolutionRejection({ prompt, applicationToolReceiptFields, reason: reused.reason }),
            };
        }
        authorityState.creativeAuthority = reused.creativeAuthority;
        creativeAuthorityFields = readCreativeAuthorityFields(authorityState.creativeAuthority);
    }
    if (planningOutcome.status === 'rejected') {
        return {
            kind: 'result',
            result: createResolutionRejection({
                prompt,
                applicationToolReceiptFields,
                creativeAuthorityFields,
                reason: `Provider planning rejected: ${planningOutcome.reason}`,
            }),
        };
    }
    const outcome = planningOutcome;
    if (outcome.decline) {
        const declined = classifyProviderDecline(outcome.decline, outcome.receipts, outcome.searchedIntents);
        const result = createResolutionRejection({
            prompt,
            applicationToolReceiptFields,
            creativeAuthorityFields,
            reason: declined.kind === 'denied' ? declined.reason : undefined,
            planningOutcome: declined,
        });
        return { kind: 'result', result };
    }
    if (outcome.answer) {
        return {
            kind: 'result',
            result: createResolutionRejection({
                prompt,
                applicationToolReceiptFields,
                creativeAuthorityFields,
                planningOutcome: { kind: 'answer', ...outcome.answer },
            }),
        };
    }
    if (readonly) {
        return {
            kind: 'result',
            result: createResolutionRejection({
                prompt,
                applicationToolReceiptFields,
                reason: 'Explain requires an admitted answer or decline.',
            }),
        };
    }
    return { kind: 'continue', creativeAuthorityFields, outcome };
}

function readSelectedProposalCompilations(
    planningOutcome: CompletePlanningOutcome,
    proposedBatch: PromptPlanningProposal['proposedBatch']
): Pick<ResolvedRefinement, 'selectedCompilations' | 'adoptedRecipes' | 'measuredPreview'> {
    const selectedIds = proposedBatch?.arguments.compiledCallIds;
    let selectedCompilations: PromptPlanningProposal['selectedCompilations'] = [];
    if (Array.isArray(selectedIds)) {
        selectedCompilations = selectedIds.flatMap((callId) =>
            planningOutcome.retainedCompilations.filter((compiled) => compiled.callId === callId)
        );
    }
    const adoptedRecipes = selectedCompilations.flatMap((compiled) => {
        if (compiled.kind === 'recipe') {
            return [compiled.recipe];
        }
        return compiled.kind === 'preview' ? (compiled.cumulative?.adoptedRecipes ?? []) : [];
    });
    const measuredPreview = readAdoptedMeasuredPreview(selectedCompilations);
    return { selectedCompilations, adoptedRecipes, measuredPreview };
}

type RefinementReadiness = Pick<
    ResolvedRefinement,
    'refinementFields' | 'refinedCard' | 'refinedBasis' | 'refinedProtections'
>;

type InheritedMetricStateRead = Pick<ResolvedRefinement, 'inheritedMetricState'> & {
    unreadableVerificationRecord: boolean;
};

function readRefinementReadiness(refinement: ResolvedRefinement['refinement']): RefinementReadiness {
    const refinementFields =
        refinement.status === 'refines' ? { refines: refinement.confirmationId, requiresConfirmation: true } : {};
    const refinedCard =
        refinement.status === 'refines' ? getPendingActionConfirmation(refinement.confirmationId) : null;
    const refinedBasis = refinedCard?.status === 'proposed' ? refinedCard.approvalSnapshot.groundingBasis : undefined;
    const refinedProtections =
        refinedCard?.status === 'proposed' ? refinedCard.approvalSnapshot.protectionFacts : undefined;
    return { refinementFields, refinedCard, refinedBasis, refinedProtections };
}

function readInheritedMetricState(refinedCard: PromptPlanningProposal['refinedCard']): InheritedMetricStateRead {
    const storedMetricState = refinedCard?.approvalSnapshot.metricGoalState;
    const inheritedMetricState = metricGoalStateCodec(storedMetricState);
    return {
        inheritedMetricState,
        unreadableVerificationRecord:
            typeof storedMetricState === 'string' && storedMetricState.length > 0 && inheritedMetricState === null,
    };
}

function resolveRefinement(
    run: PromptPlanningRun,
    planningOutcome: CompletePlanningOutcome,
    creativeAuthorityFields: CreativeAuthorityFields
): IntentResult | ResolvedRefinement {
    const { prompt, thread } = run.input;
    const providerProposal = planningOutcome.proposal ?? extractAgentPlanProposal(planningOutcome.toolCalls);
    const proposedBatch = planningOutcome.toolCalls.find((call) => call.name === COMMAND_BATCH_PROPOSAL_TOOL_NAME);
    const refinement = admitProposalRefinement(proposedBatch?.arguments.refines, thread);
    if (refinement.status === 'refused') {
        return createResolutionRejection({
            prompt,
            applicationToolReceiptFields: run.applicationToolReceiptFields,
            creativeAuthorityFields,
            reason: `Provider action rejected: ${refinement.reason}`,
            rejectionEvidence: {
                kind: 'constraint',
                argumentPath: 'refines',
                reason: refinement.reason,
                rejectedFragment: boundedProviderFragment(proposedBatch?.arguments.refines),
            },
        });
    }
    const { refinementFields, refinedCard, refinedBasis, refinedProtections } = readRefinementReadiness(refinement);
    const { selectedCompilations, adoptedRecipes, measuredPreview } = readSelectedProposalCompilations(
        planningOutcome,
        proposedBatch
    );
    const { inheritedMetricState, unreadableVerificationRecord } = readInheritedMetricState(refinedCard);
    if (unreadableVerificationRecord) {
        return createResolutionRejection({
            prompt,
            applicationToolReceiptFields: run.applicationToolReceiptFields,
            creativeAuthorityFields,
            reason: UNREADABLE_VERIFICATION_RECORD,
        });
    }
    const proposedConstraints = readToolPerceptualConstraintReading(proposedBatch?.arguments.constraints) ?? {
        constraints: [],
        unsupported: [],
    };
    return {
        providerProposal,
        proposedBatch,
        proposedConstraints,
        refinement,
        refinementFields,
        refinedCard,
        refinedBasis,
        refinedProtections,
        selectedCompilations,
        adoptedRecipes,
        measuredPreview,
        inheritedMetricState,
    };
}

function resolveMetricState(
    run: PromptPlanningRun,
    refinement: ResolvedRefinement,
    planningOutcome: CompletePlanningOutcome
): ResolvedMetricState {
    const authorityState = run.prepared.authorities;
    const authorities = (refinement.inheritedMetricState?.authorities ?? []).slice();
    const admittedMetricAuthority = authorityState.metricAuthority;
    if (
        admittedMetricAuthority !== undefined &&
        !authorities.some((authority) => authority.authorityId === admittedMetricAuthority.authorityId)
    ) {
        authorities.push(admittedMetricAuthority);
    }
    const metricProofs = collectMetricGoalProof({
        authorities,
        compilations: planningOutcome.retainedCompilations,
        receipts: planningOutcome.receipts,
    });
    function serializeMetricGoalState(
        actions: IntentResult['actions'],
        steps: MetricGoalState['steps'][number][] = [],
        nativeLiteralUses: readonly MetricNativeLiteralUse[] = []
    ): string {
        return run.serialize({
            actions,
            steps,
            authorities,
            metricProofs,
            inheritedMetricState: refinement.inheritedMetricState,
            nativeLiteralUses,
            refinedRequest: refinement.refinedCard?.prompt ?? null,
        });
    }
    return { authorities, admittedMetricAuthority, metricProofs, serializeMetricGoalState };
}

function createBriefReadingsResult(input: BriefResolutionInput & { plan: BriefPlan }): IntentResult {
    const { run, plan, creativeAuthorityFields } = input;
    const { prompt, context } = run.input;
    const { providerProposal } = plan;
    const unmatchedQualities = readUnmatchedMixQualities({
        prompt,
        context,
        brief: plan.brief.brief,
        perceptualConstraints: plan.brief.constraintReading,
    });
    const briefReadings: BriefReadingOffer = {
        catalogId: plan.mixIntent.catalogId,
        metricGoalState: plan.metricGoalState,
        readings: plan.readings,
        brief: plan.brief.brief,
    };
    if (unmatchedQualities.length > 0) {
        briefReadings.unmatchedQualities = unmatchedQualities;
    }
    if (providerProposal !== null) {
        briefReadings.providerProposal = providerProposal;
    }
    if (run.applicationToolReceiptFields.terminalMeasurementSettlement !== undefined) {
        briefReadings.terminalMeasurementSettlement = run.applicationToolReceiptFields.terminalMeasurementSettlement;
    }
    const result: IntentResult = {
        metricGoalState: plan.metricGoalState,
        actions: [plan.action],
        rawText: prompt,
        requiresConfirmation: true,
        providerKnownTargetIds: [],
        ...run.applicationToolReceiptFields,
        ...creativeAuthorityFields,
    };
    if (providerProposal !== null) {
        result.providerProposal = providerProposal;
    }
    if (
        plan.brief.constraintReading !== undefined &&
        (plan.brief.constraintReading.constraints.length > 0 || plan.brief.constraintReading.unsupported.length > 0)
    ) {
        result.protectionFacts = {
            protectedUnchanged: [],
            protectedControls: [],
            perceptualConstraints: plan.brief.constraintReading,
        };
    }
    result.plannedRunLines = describeBriefReadings(plan.readings, unmatchedQualities);
    result.briefReadings = briefReadings;
    return result;
}

async function createBriefVibeResult(input: BriefResolutionInput & { plan: BriefPlan }): Promise<IntentResult> {
    const { run, plan, creativeAuthorityFields } = input;
    const { prompt, context, projectRevision, streamIdentity, signal, onMeasurementAttempt, onVibeRunProgress } =
        run.input;
    const vibeRun = await planBriefVibeRun({
        prompt,
        context,
        brief: plan.brief.brief,
        mixIntent: plan.mixIntent,
        runId: streamIdentity?.runId,
        sourceRevision: projectRevision,
        signal,
        admit: onMeasurementAttempt,
        priorReceipts: input.outcome.receipts,
        reading: plan.brief.constraintReading,
        onProgress: onVibeRunProgress,
    });
    const result: IntentResult = {
        metricGoalState: plan.metricGoalState,
        actions: [plan.action],
        rawText: prompt,
        requiresConfirmation: true,
        providerKnownTargetIds: [],
        ...run.applicationToolReceiptFields,
        ...creativeAuthorityFields,
    };
    if (plan.providerProposal !== null) {
        result.providerProposal = plan.providerProposal;
    }
    if (
        plan.brief.constraintReading !== undefined &&
        (plan.brief.constraintReading.constraints.length > 0 || plan.brief.constraintReading.unsupported.length > 0)
    ) {
        result.protectionFacts = {
            protectedUnchanged: [],
            protectedControls: [],
            perceptualConstraints: plan.brief.constraintReading,
        };
    }
    return { ...result, ...vibeRun };
}

type BriefCandidate = {
    briefCompilation: Extract<RetainedCompilation, { kind: 'brief' }>;
    mixIntent: NonNullable<ReturnType<typeof readBriefMixIntent>>;
};

function readBriefCandidate(refinement: ResolvedRefinement): BriefCandidate | null {
    const selectedBrief = refinement.selectedCompilations[0];
    if (selectedBrief?.kind !== 'brief') {
        return null;
    }
    const mixIntent = readBriefMixIntent(selectedBrief.mixIntent);
    if (mixIntent === null) {
        return null;
    }
    return { briefCompilation: selectedBrief, mixIntent };
}

async function resolveBriefOutcome(input: BriefResolutionInput): Promise<IntentResult | null> {
    const { run, refinement, metrics } = input;
    const authorityState = run.prepared.authorities;
    if (
        authorityState.creativeAuthority?.mode !== 'brief' &&
        !refinement.selectedCompilations.some((compiled) => compiled.kind === 'brief')
    ) {
        return null;
    }
    const { prompt } = run.input;
    if (run.input.chatHandOff === true) {
        return createChatHandOffResult(prompt, 'brief');
    }
    const brief = admitBriefProposal({
        authorityMode: authorityState.creativeAuthority?.mode,
        terminalCalls: input.outcome.toolCalls,
        selectedCompilations: refinement.selectedCompilations,
        refines: refinement.refinement.status === 'refines',
    });
    if (brief.status === 'refused') {
        return createResolutionRejection({
            prompt,
            applicationToolReceiptFields: run.applicationToolReceiptFields,
            creativeAuthorityFields: input.creativeAuthorityFields,
            reason: `Provider action rejected: ${brief.reason}`,
        });
    }
    const candidate = readBriefCandidate(refinement);
    if (candidate === null) {
        return createResolutionRejection({
            prompt,
            applicationToolReceiptFields: run.applicationToolReceiptFields,
            creativeAuthorityFields: input.creativeAuthorityFields,
            reason: 'Provider action rejected: the adopted brief has no valid mix intent.',
        });
    }
    const { briefCompilation, mixIntent } = candidate;
    const briefMetricGoalState = metrics.serializeMetricGoalState([brief.action]);
    if (metricGoalStateCodec(briefMetricGoalState) === null) {
        return createResolutionRejection({
            prompt,
            applicationToolReceiptFields: run.applicationToolReceiptFields,
            creativeAuthorityFields: input.creativeAuthorityFields,
            reason: UNREADABLE_VERIFICATION_RECORD,
        });
    }
    const readings = buildBriefReadings(briefCompilation.mixAlternatives ?? []);
    const protectedObjects = getApplicationProtectedObjects({
        actions: [brief.action],
        context: run.input.context,
        prompt,
    });
    const plan: BriefPlan = {
        providerProposal: withProtectedTargets(
            refinement.providerProposal,
            protectedObjects.map((object) => object.id)
        ),
        brief: briefCompilation,
        action: brief.action,
        mixIntent,
        metricGoalState: briefMetricGoalState,
        readings,
    };
    if (readings.length > 0) {
        return createBriefReadingsResult({ ...input, plan });
    }
    return createBriefVibeResult({ ...input, plan });
}

export async function resolvePromptPlanning(
    run: PromptPlanningRun,
    planningOutcome: ApplicationOwnedToolLoopOutcome
): Promise<IntentResult | PromptPlanningProposal> {
    reconcileStagedIntakeAuthorities(run, planningOutcome);
    const applicationToolReceiptFields = createApplicationToolReceiptFields(planningOutcome);
    run.applicationToolReceiptFields = applicationToolReceiptFields;
    const early = resolveEarlyOutcome(run, planningOutcome, applicationToolReceiptFields);
    if (early.kind === 'result') {
        return early.result;
    }
    const refinement = resolveRefinement(run, early.outcome, early.creativeAuthorityFields);
    if ('actions' in refinement) {
        return refinement;
    }
    const metrics = resolveMetricState(run, refinement, early.outcome);
    const brief = await resolveBriefOutcome({
        run,
        outcome: early.outcome,
        refinement,
        metrics,
        creativeAuthorityFields: early.creativeAuthorityFields,
    });
    if (brief !== null) {
        return brief;
    }
    return {
        outcome: early.outcome,
        ...refinement,
        authorities: metrics.authorities,
        admittedMetricAuthority: metrics.admittedMetricAuthority,
        metricProofs: metrics.metricProofs,
        refinedRequest: refinement.refinedCard?.prompt ?? null,
        creativeAuthority: run.prepared.authorities.creativeAuthority,
        applicationToolReceiptFields,
        serializeMetricGoalState: metrics.serializeMetricGoalState,
    };
}
