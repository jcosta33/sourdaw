import { type IntentResult } from '../../models/IntentResult';

import { type RetainedCompilation } from '../../models/RetainedCompilation';

import { getPendingActionConfirmation } from '../../stores/pendingActionConfirmationStore';

import { validateRefinedProposalActions } from '../../validators/admitProposalRefinement';

import { freezeWorkflowNativeLiteralUses } from '../agentReference/freezeWorkflowNativeLiteralUses';

import { proposalCommandShape } from '../agentReference/proposalCommandShape';
import { proposalProtection } from '../agentReference/proposalProtection';
import { readExplicitProtections } from '../agentReference/readExplicitProtections';
import { readStoredCardRemoval } from '../agentReference/readStoredCardRemoval';

import { compilePreviewMeasurementProposal } from '../compilePreviewMeasurementProposal';

import { digestCommandBatchContent } from '../digestCommandBatchContent';

import { groundCompiledCommandBatch } from '../groundCompiledCommandBatch';

import { type MetricGoalState } from '../metricGoalContractTypes';
import { metricGoalStateCodec } from '../metricGoalStateCodec';

import type { PromptPlanningCompilation, PromptPlanningProposal, PromptPlanningRun } from './promptPlanningTypes';

const UNREADABLE_VERIFICATION_RECORD =
    "This proposal's verification record can no longer be read; start a fresh request.";

export function groundPromptProposal(
    run: PromptPlanningRun,
    proposal: PromptPlanningProposal,
    compilation: PromptPlanningCompilation
): IntentResult {
    const { input } = run;
    const { prompt, context, projectRevision, streamIdentity, thread } = input;
    const planningOutcome = proposal.outcome;
    const {
        providerProposal,
        refinement,
        refinementFields,
        refinedBasis,
        refinedProtections,
        selectedCompilations,
        adoptedRecipes,
        measuredPreview,
        authorities,
        admittedMetricAuthority,
        serializeMetricGoalState,
        creativeAuthority,
        applicationToolReceiptFields,
    } = proposal;
    const creativeAuthorityFields = creativeAuthority === undefined ? {} : { creativeAuthority };
    const {
        toolCalls,
        firstBatch,
        batchSchedule,
        compiledList,
        workflowCapabilityId,
        transformCommands,
        transformTargetIds,
    } = compilation;
    const { logger } = run;

    const grounded = groundCompiledCommandBatch({
        toolCalls,
        context,
        prompt,
        projectRevision,
        workflowCapabilityId,
        compilerEvidence: firstBatch.compilerEvidence,
        selectedCompilations,
        transformCommands,
        transformTargetIds,
        creativeAuthority: creativeAuthority,
        musicalReadProof: refinement.status === 'refines' ? undefined : planningOutcome.musicalReadProof,
        thread,
        providerProposal,
        ...(refinedBasis === undefined ? {} : { refinementBasis: refinedBasis }),
        ...(refinedProtections === undefined ? {} : { refinementProtections: refinedProtections }),
    });
    if (grounded.status === 'rejected') {
        return {
            actions: [],
            rawText: prompt,
            requiresConfirmation: false,
            ...applicationToolReceiptFields,
            ...creativeAuthorityFields,
            rejectionReason: grounded.rejectionReason,
            ...(grounded.rejectionEvidence === undefined ? {} : { rejectionEvidence: grounded.rejectionEvidence }),
        };
    }
    if (grounded.status === 'clarify') {
        return {
            actions: [],
            rawText: prompt,
            requiresConfirmation: false,
            ...applicationToolReceiptFields,
            ...creativeAuthorityFields,
            planningOutcome: grounded.planningOutcome,
        };
    }
    if (grounded.status === 'grounded') {
        if (batchSchedule !== undefined && compiledList.compilerEvidence !== undefined) {
            const changed = proposalProtection.findChange(
                compiledList.compilerEvidence.commands.map((command) => ({
                    type: command.name,
                    payload: command.arguments,
                })),
                grounded.protectionFacts,
                context
            );
            if (changed !== null) {
                return {
                    actions: [],
                    rawText: prompt,
                    requiresConfirmation: false,
                    ...applicationToolReceiptFields,
                    rejectionReason: `Provider action rejected: scheduled request changes protected ${changed.name} (${changed.id}).`,
                };
            }
        }
        let scheduledProtections: IntentResult['batchSchedule'];
        if (batchSchedule !== undefined) {
            scheduledProtections = {
                ...batchSchedule,
                requestProtections: {
                    request: prompt,
                    facts: structuredClone(grounded.protectionFacts),
                    resolvedTrackClauses: readExplicitProtections(prompt, context).resolvedTrackClauses,
                },
            };
        }
        // Grounding against the card's basis already held every pending command to an
        // explicit removal; only a card without one is checked against its stored batch.
        if (refinement.status === 'refines' && grounded.refinement === undefined) {
            const pending = getPendingActionConfirmation(refinement.confirmationId);
            const preservation = validateRefinedProposalActions({
                pendingActions: pending?.status === 'proposed' ? pending.approvalSnapshot.actions : null,
                actions: grounded.actions,
                prompt,
                context,
                createdObject: proposalCommandShape.createdObject,
                readRemoval: readStoredCardRemoval,
                protection: {
                    facts: grounded.protectionFacts,
                    readTouchedObjectIds: (type, payload) =>
                        proposalCommandShape.touchedObjectIds(type, payload, context),
                    readControlOwnerIds: (type, payload) =>
                        proposalCommandShape.controlOwnerIds(type, payload, context),
                    readControlOperations: (type, payload, trackId) =>
                        proposalCommandShape.controlOperations(type, payload, context, trackId),
                },
            });
            if (preservation.status === 'refused') {
                return {
                    actions: [],
                    rawText: prompt,
                    requiresConfirmation: false,
                    ...applicationToolReceiptFields,
                    rejectionReason: `Provider action rejected: ${preservation.reason}`,
                };
            }
        }
        const steps: MetricGoalState['steps'][number][] = [];
        // Frozen recipe obligations survive a terminal that adopts a complete semantic-list preview.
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
                creativeAuthority: creativeAuthority,
                recordedConstraints: refinedProtections?.perceptualConstraints,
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
        const groundedMetricGoalState = serializeMetricGoalState(
            grounded.actions,
            steps,
            freezeWorkflowNativeLiteralUses({
                uses: grounded.nativeLiteralUses,
                actions: grounded.actions,
                authority: admittedMetricAuthority,
                request: prompt,
            })
        );
        // A record its own codec refuses would leave the next refinement nothing to inherit.
        if (metricGoalStateCodec(groundedMetricGoalState) === null) {
            return {
                actions: [],
                rawText: prompt,
                requiresConfirmation: false,
                ...applicationToolReceiptFields,
                ...creativeAuthorityFields,
                rejectionReason: UNREADABLE_VERIFICATION_RECORD,
            };
        }
        return {
            metricGoalState: groundedMetricGoalState,
            actions: grounded.actions,
            ...(grounded.actionCommandGraph === undefined ? {} : { actionCommandGraph: grounded.actionCommandGraph }),
            rawText: prompt,
            ...refinementFields,
            requiresConfirmation: refinementFields.requiresConfirmation ?? grounded.requiresConfirmation,
            ...applicationToolReceiptFields,
            executionMode: 'atomic',
            workflowCapabilityId,
            ...(grounded.providerKnownTargetIds === undefined
                ? {}
                : { providerKnownTargetIds: grounded.providerKnownTargetIds }),
            ...(grounded.matchSelectorPredicates.length === 0
                ? {}
                : { matchSelectorPredicates: grounded.matchSelectorPredicates }),
            ...(adoptedRecipes.length === 0 ? {} : { adoptedRecipes }),
            ...(measuredPreview === null ? {} : { measuredPreview }),
            ...(grounded.providerProposal === null ? {} : { providerProposal: grounded.providerProposal }),
            ...creativeAuthorityFields,
            ...(scheduledProtections === undefined ? {} : { batchSchedule: scheduledProtections }),
            ...(grounded.groundingBasis === undefined || scheduledProtections !== undefined
                ? {}
                : { groundingBasis: grounded.groundingBasis }),
            protectionFacts: grounded.protectionFacts,
            ...(grounded.refinement === undefined
                ? {}
                : {
                      refinementProtectedUnchanged: grounded.refinement.protectedUnchanged,
                      keptDirectionActionIndexes: grounded.refinement.keptDirectionActionIndexes,
                  }),
        };
    }

    if (toolCalls.length > 0) {
        const reason = 'Provider planning returned tool calls that did not produce executable actions.';
        logger.warn(`[AI] ${reason}`);
        return {
            actions: [],
            rawText: prompt,
            requiresConfirmation: false,
            ...applicationToolReceiptFields,
            ...creativeAuthorityFields,
            rejectionReason: reason,
        };
    }

    // An empty provider plan is a no-op; there is no alternate mutation path.
    return {
        actions: [],
        rawText: prompt,
        requiresConfirmation: false,
        ...applicationToolReceiptFields,
        ...creativeAuthorityFields,
    };
}
