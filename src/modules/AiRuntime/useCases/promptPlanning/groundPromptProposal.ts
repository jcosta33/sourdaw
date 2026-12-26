import { type IntentResult } from '../../models/IntentResult';
import { type RetainedCompilation } from '../../models/RetainedCompilation';
import { getPendingActionConfirmation } from '../../stores/pendingActionConfirmationStore';
import { unionPerceptualConstraintReadings } from '../../transformers/unionPerceptualConstraintReadings';
import { validateRefinedProposalActions } from '../../validators/admitProposalRefinement';
import { readExplicitProtections } from '../agentReference/readExplicitProtections';
import { readStoredCardRemoval } from '../agentReference/readStoredCardRemoval';
import { compilePreviewMeasurementProposal } from '../compilePreviewMeasurementProposal';
import { digestCommandBatchContent } from '../digestCommandBatchContent';
import { freezeWorkflowNativeLiteralUses } from '../freezeWorkflowNativeLiteralUses';
import { groundCompiledCommandBatch } from '../groundCompiledCommandBatch';
import { type MetricGoalState } from '../metricGoalContractTypes';
import { metricGoalStateCodec } from '../metricGoalStateCodec';
import { proposalCommandShape } from '../proposalShape/proposalCommandShape';
import { proposalProtection } from '../proposalShape/proposalProtection';

import { promptPlanningResults } from './promptPlanningResults';

import type { PromptPlanningCompilation, PromptPlanningProposal, PromptPlanningRun } from './promptPlanningTypes';

const { UNREADABLE_VERIFICATION_RECORD } = promptPlanningResults;

type GroundedProposal = Extract<ReturnType<typeof groundCompiledCommandBatch>, { status: 'grounded' }>;
type ClarifiedProposal = Extract<ReturnType<typeof groundCompiledCommandBatch>, { status: 'clarify' }>;

function rejectedGroundingResult(input: {
    prompt: string;
    proposal: PromptPlanningProposal;
    creativeAuthority?: PromptPlanningProposal['creativeAuthority'];
    reason: string;
    evidence?: IntentResult['rejectionEvidence'];
}): IntentResult {
    const result: IntentResult = {
        actions: [],
        rawText: input.prompt,
        requiresConfirmation: false,
        ...input.proposal.applicationToolReceiptFields,
    };
    if (input.creativeAuthority !== undefined) {
        result.creativeAuthority = input.creativeAuthority;
    }
    result.rejectionReason = input.reason;
    if (input.evidence !== undefined) {
        result.rejectionEvidence = input.evidence;
    }
    return result;
}

function clarifiedGroundingResult(
    run: PromptPlanningRun,
    proposal: PromptPlanningProposal,
    grounded: ClarifiedProposal
): IntentResult {
    const { prompt } = run.input;
    const result: IntentResult = {
        actions: [],
        rawText: prompt,
        requiresConfirmation: false,
        ...proposal.applicationToolReceiptFields,
    };
    if (proposal.creativeAuthority !== undefined) {
        result.creativeAuthority = proposal.creativeAuthority;
    }
    result.planningOutcome = grounded.planningOutcome;
    return result;
}

function checkScheduledProtection(
    run: PromptPlanningRun,
    proposal: PromptPlanningProposal,
    compilation: PromptPlanningCompilation,
    grounded: GroundedProposal
): IntentResult | null {
    const { prompt, context } = run.input;
    const compilerEvidence = compilation.compiledList.compilerEvidence;
    if (compilation.batchSchedule === undefined || compilerEvidence === undefined) {
        return null;
    }
    const changed = proposalProtection.findChange(
        compilerEvidence.commands.map((command) => ({ type: command.name, payload: command.arguments })),
        grounded.protectionFacts,
        context
    );
    if (changed === null) {
        return null;
    }
    return rejectedGroundingResult({
        prompt,
        proposal,
        reason: `Provider action rejected: scheduled request changes protected ${changed.name} (${changed.id}).`,
    });
}

function createScheduledProtections(
    run: PromptPlanningRun,
    compilation: PromptPlanningCompilation,
    grounded: GroundedProposal
): IntentResult['batchSchedule'] {
    const { prompt, context } = run.input;
    const { batchSchedule } = compilation;
    if (batchSchedule === undefined) {
        return undefined;
    }
    return {
        ...batchSchedule,
        requestProtections: {
            request: prompt,
            facts: structuredClone(grounded.protectionFacts),
            resolvedTrackClauses: readExplicitProtections(prompt, context).resolvedTrackClauses,
        },
    };
}

function validateGroundedRefinement(
    run: PromptPlanningRun,
    proposal: PromptPlanningProposal,
    grounded: GroundedProposal
): IntentResult | null {
    if (proposal.refinement.status !== 'refines' || grounded.refinement !== undefined) {
        return null;
    }
    const { prompt, context } = run.input;
    const pending = getPendingActionConfirmation(proposal.refinement.confirmationId);
    const validation: Parameters<typeof validateRefinedProposalActions>[0] = {
        pendingActions: pending?.status === 'proposed' ? pending.approvalSnapshot.actions : null,
        actions: grounded.actions,
        prompt,
        context,
        createdObject: proposalCommandShape.createdObject,
        readRemoval: readStoredCardRemoval,
        protection: {
            facts: grounded.protectionFacts,
            readTouchedObjectIds: (type, payload) => proposalCommandShape.touchedObjectIds(type, payload, context),
            readControlOwnerIds: (type, payload) => proposalCommandShape.controlOwnerIds(type, payload, context),
            readControlOperations: (type, payload, trackId) =>
                proposalCommandShape.controlOperations(type, payload, context, trackId),
        },
    };
    const preservation = validateRefinedProposalActions(validation);
    if (preservation.status === 'refused') {
        return rejectedGroundingResult({
            prompt,
            proposal,
            reason: `Provider action rejected: ${preservation.reason}`,
        });
    }
    return null;
}

function buildMetricGoalSteps(
    run: PromptPlanningRun,
    proposal: PromptPlanningProposal
): MetricGoalState['steps'][number][] {
    const { prompt, context, projectRevision, streamIdentity } = run.input;
    const planningOutcome = proposal.outcome;
    const { authorities, refinedProtections, creativeAuthority } = proposal;
    const steps: MetricGoalState['steps'][number][] = [];
    const usedRecipes = planningOutcome.retainedCompilations.filter(
        (entry): entry is Extract<RetainedCompilation, { kind: 'recipe' }> => entry.kind === 'recipe'
    );
    const cumulativeRecipes: Extract<RetainedCompilation, { kind: 'recipe' }>[] = [];
    for (const compilation of usedRecipes) {
        const stepId = `recipe:${compilation.recipe.recipeId}:${compilation.recipe.targetId}`;
        if (
            compilation.metricRecipe === undefined ||
            !authorities.some((authority) =>
                authority.goals.some(
                    (goal) =>
                        goal.stepId === stepId &&
                        goal.source.kind === 'recipe' &&
                        goal.source.recipeDigest === compilation.metricRecipe?.recipeDigest
                )
            )
        ) {
            continue;
        }
        if (steps.some((step) => step.stepId === stepId)) {
            continue;
        }
        cumulativeRecipes.push(compilation);
        const prefix = compilePreviewMeasurementProposal({
            callId: compilation.callId,
            source: { retained: [...cumulativeRecipes] },
            context,
            prompt,
            revision: projectRevision ?? '',
            runId: streamIdentity?.runId ?? 'prompt-preview',
            creativeAuthority,
            recordedConstraints: unionPerceptualConstraintReadings(
                refinedProtections?.perceptualConstraints,
                proposal.proposedConstraints
            ),
        });
        if (prefix.status !== 'compiled') {
            continue;
        }
        steps.push({
            stepId,
            commandCount: compilation.commands.length,
            operationTypes: compilation.commands.map((command) => command.operation),
            recipePrefixHash: digestCommandBatchContent(prefix.envelope),
        });
    }
    return steps;
}

function applyGroundedProposalOptionals(
    result: IntentResult,
    proposal: PromptPlanningProposal,
    grounded: GroundedProposal
): void {
    const { adoptedRecipes, measuredPreview } = proposal;
    if (grounded.providerKnownTargetIds !== undefined) {
        result.providerKnownTargetIds = grounded.providerKnownTargetIds;
    }
    if (grounded.matchSelectorPredicates.length > 0) {
        result.matchSelectorPredicates = grounded.matchSelectorPredicates;
    }
    if (adoptedRecipes.length > 0) {
        result.adoptedRecipes = adoptedRecipes;
    }
    if (measuredPreview !== null) {
        result.measuredPreview = measuredPreview;
    }
    if (grounded.providerProposal !== null) {
        result.providerProposal = grounded.providerProposal;
    }
}

function applyGroundedScheduleFields(
    result: IntentResult,
    proposal: PromptPlanningProposal,
    grounded: GroundedProposal,
    scheduledProtections: IntentResult['batchSchedule']
): void {
    if (proposal.creativeAuthority !== undefined) {
        result.creativeAuthority = proposal.creativeAuthority;
    }
    if (scheduledProtections !== undefined) {
        result.batchSchedule = scheduledProtections;
    }
    if (grounded.groundingBasis !== undefined && scheduledProtections === undefined) {
        result.groundingBasis = grounded.groundingBasis;
    }
    result.protectionFacts = grounded.protectionFacts;
    if (grounded.refinement !== undefined) {
        result.refinementProtectedUnchanged = grounded.refinement.protectedUnchanged;
        result.keptDirectionActionIndexes = grounded.refinement.keptDirectionActionIndexes;
    }
}

function createGroundedResult(input: {
    run: PromptPlanningRun;
    proposal: PromptPlanningProposal;
    compilation: PromptPlanningCompilation;
    grounded: GroundedProposal;
    metricGoalState: string;
    scheduledProtections: IntentResult['batchSchedule'];
}): IntentResult {
    const { run, proposal, compilation, grounded, metricGoalState, scheduledProtections } = input;
    const { prompt } = run.input;
    const { refinementFields } = proposal;
    const result: IntentResult = {
        metricGoalState,
        actions: grounded.actions,
        rawText: prompt,
        requiresConfirmation: refinementFields.requiresConfirmation ?? grounded.requiresConfirmation,
    };
    if (grounded.actionCommandGraph !== undefined) {
        result.actionCommandGraph = grounded.actionCommandGraph;
    }
    if (refinementFields.refines !== undefined) {
        result.refines = refinementFields.refines;
    }
    const receipts = proposal.applicationToolReceiptFields;
    if (receipts.applicationToolReceipts !== undefined) {
        result.applicationToolReceipts = receipts.applicationToolReceipts;
    }
    if (receipts.terminalMeasurementSettlement !== undefined) {
        result.terminalMeasurementSettlement = receipts.terminalMeasurementSettlement;
    }
    result.executionMode = 'atomic';
    result.workflowCapabilityId = compilation.workflowCapabilityId;
    applyGroundedProposalOptionals(result, proposal, grounded);
    applyGroundedScheduleFields(result, proposal, grounded, scheduledProtections);
    return result;
}

function completeGroundedProposal(
    run: PromptPlanningRun,
    proposal: PromptPlanningProposal,
    compilation: PromptPlanningCompilation,
    grounded: GroundedProposal
): IntentResult {
    const { prompt } = run.input;
    const batchRejection = checkScheduledProtection(run, proposal, compilation, grounded);
    if (batchRejection !== null) {
        return batchRejection;
    }
    const scheduledProtections = createScheduledProtections(run, compilation, grounded);
    const refinementRejection = validateGroundedRefinement(run, proposal, grounded);
    if (refinementRejection !== null) {
        return refinementRejection;
    }
    const steps = buildMetricGoalSteps(run, proposal);
    const groundedMetricGoalState = proposal.serializeMetricGoalState(
        grounded.actions,
        steps,
        freezeWorkflowNativeLiteralUses({
            uses: grounded.nativeLiteralUses,
            actions: grounded.actions,
            authority: proposal.admittedMetricAuthority,
            request: prompt,
        })
    );
    if (metricGoalStateCodec(groundedMetricGoalState) === null) {
        return rejectedGroundingResult({
            prompt,
            proposal,
            creativeAuthority: proposal.creativeAuthority,
            reason: UNREADABLE_VERIFICATION_RECORD,
        });
    }
    return createGroundedResult({
        run,
        proposal,
        compilation,
        grounded,
        metricGoalState: groundedMetricGoalState,
        scheduledProtections,
    });
}

export function groundPromptProposal(
    run: PromptPlanningRun,
    proposal: PromptPlanningProposal,
    compilation: PromptPlanningCompilation
): IntentResult {
    const { input } = run;
    const { prompt, context, projectRevision, thread } = input;
    const planningOutcome = proposal.outcome;
    const { refinement, refinedBasis, refinedProtections, selectedCompilations, creativeAuthority } = proposal;
    const { toolCalls, firstBatch, workflowCapabilityId, transformCommands, transformTargetIds } = compilation;
    const groundInput: Parameters<typeof groundCompiledCommandBatch>[0] = {
        toolCalls,
        context,
        prompt,
        projectRevision,
        workflowCapabilityId,
        compilerEvidence: firstBatch.compilerEvidence,
        selectedCompilations,
        transformCommands,
        transformTargetIds,
        creativeAuthority,
        musicalReadProof: refinement.status === 'refines' ? undefined : planningOutcome.musicalReadProof,
        thread,
        providerProposal: proposal.providerProposal,
    };
    if (refinedBasis !== undefined) {
        groundInput.refinementBasis = refinedBasis;
    }
    if (refinedProtections !== undefined) {
        groundInput.refinementProtections = refinedProtections;
    }
    if (proposal.proposedConstraints.constraints.length > 0 || proposal.proposedConstraints.unsupported.length > 0) {
        groundInput.recordedConstraints = unionPerceptualConstraintReadings(
            refinedProtections?.perceptualConstraints,
            proposal.proposedConstraints
        );
    }
    const grounded = groundCompiledCommandBatch(groundInput);
    if (grounded.status === 'rejected') {
        return rejectedGroundingResult({
            prompt,
            proposal,
            creativeAuthority,
            reason: grounded.rejectionReason,
            evidence: grounded.rejectionEvidence,
        });
    }
    if (grounded.status === 'clarify') {
        return clarifiedGroundingResult(run, proposal, grounded);
    }
    if (grounded.status === 'empty') {
        if (toolCalls.length > 0) {
            const reason = 'Provider planning returned tool calls that did not produce executable actions.';
            run.logger.warn(`[AI] ${reason}`);
            return rejectedGroundingResult({ prompt, proposal, creativeAuthority, reason });
        }
        const result: IntentResult = {
            actions: [],
            rawText: prompt,
            requiresConfirmation: false,
            ...proposal.applicationToolReceiptFields,
        };
        if (creativeAuthority !== undefined) {
            result.creativeAuthority = creativeAuthority;
        }
        return result;
    }
    return completeGroundedProposal(run, proposal, compilation, grounded);
}
