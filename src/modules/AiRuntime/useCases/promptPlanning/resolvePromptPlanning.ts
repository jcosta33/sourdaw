import { canonicalJson } from '#/utils/canonicalDigest';
import { type ApplicationToolReceipt } from '../../models/ApplicationOwnedTool';
import { type BriefReadingOffer } from '../../models/BriefReading';
import { type CommandBatchDecline } from '../../models/CommandBatchDecline';

import { CREATIVE_INTERPRETATION_TOOL_NAME, type CreativeRequestAuthority } from '../../models/CreativeInterpretation';
import { type IntentResult } from '../../models/IntentResult';

import { type MetricNativeLiteralUse } from '../../models/MetricGoalAdmission';

import { type ChatHandOffReason, type PlanningOutcome } from '../../models/PlanningOutcome';
import { type MeasuredPreview } from '../../models/MeasuredPreview';
import { type RetainedCompilation } from '../../models/RetainedCompilation';

import { WORKFLOW_CAPABILITY_TOOL_NAME } from '../../models/WorkflowCapability';

import { getPendingActionConfirmation } from '../../stores/pendingActionConfirmationStore';

import { extractAgentPlanProposal } from '../../transformers/normalizeAgentPlanProposal';

import { admitProposalRefinement } from '../../validators/admitProposalRefinement';

import { admitBriefProposal } from '../admitBriefProposal';

import { AGENT_COMMAND_INDEX_SEARCH_TOOL_NAME, COMMAND_BATCH_PROPOSAL_TOOL_NAME } from '../agentToolCatalog';

import { collectMetricGoalProof } from '../collectMetricGoalProof';

import { type MetricGoalState } from '../metricGoalContractTypes';
import { metricGoalStateCodec } from '../metricGoalStateCodec';

import { readBriefMixIntent } from '../readBriefMixIntent';

import { buildBriefReadings } from '../vibeRun/buildBriefReadings';
import { describeBriefReadings } from '../vibeRun/describeBriefReadings';
import { planBriefVibeRun } from '../vibeRun/planBriefVibeRun';

import type { ApplicationOwnedToolLoopOutcome } from '../applicationOwnedToolLoop';
import type { PromptPlanningProposal, PromptPlanningRun } from './promptPlanningTypes';

function createChatHandOffResult(prompt: string, reason: ChatHandOffReason): IntentResult {
    return {
        actions: [],
        rawText: prompt,
        requiresConfirmation: false,
        planningOutcome: { kind: 'chat-hand-off', reason },
    };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The rejected fragment a correction attempt gets to see. Provider-authored
 * content stays bounded here; the context labels it untrusted where it is
 * serialized.
 */
const MAX_REJECTED_FRAGMENT_LENGTH = 512;

const UNREADABLE_VERIFICATION_RECORD =
    "This proposal's verification record can no longer be read; start a fresh request.";

function boundedProviderFragment(value: unknown): string | undefined {
    try {
        const serialized = JSON.stringify(value);
        return serialized === undefined ? undefined : serialized.slice(0, MAX_REJECTED_FRAGMENT_LENGTH);
    } catch {
        return undefined;
    }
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

export async function resolvePromptPlanning(
    run: PromptPlanningRun,
    planningOutcome: ApplicationOwnedToolLoopOutcome
): Promise<IntentResult | PromptPlanningProposal> {
    const { input, prepared } = run;
    const {
        prompt,
        context,
        projectRevision,
        signal,
        streamIdentity,
        thread,
        chatHandOff,
        correction,
        onMeasurementAttempt,
        onVibeRunProgress,
    } = input;
    const { readonly, authorities: authorityState } = prepared;
    let applicationToolReceiptFields = run.applicationToolReceiptFields;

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
    applicationToolReceiptFields =
        planningOutcome.receipts.length === 0
            ? {}
            : {
                  applicationToolReceipts: [...planningOutcome.receipts],
                  ...(planningOutcome.status === 'complete' &&
                  planningOutcome.terminalMeasurementSettlement !== undefined
                      ? { terminalMeasurementSettlement: planningOutcome.terminalMeasurementSettlement }
                      : {}),
              };

    run.applicationToolReceiptFields = applicationToolReceiptFields;
    if (signal?.aborted) {
        return {
            actions: [],
            rawText: prompt,
            requiresConfirmation: false,
            ...applicationToolReceiptFields,
        };
    }

    // What the run was admitted to mean travels with every outcome below, so a refusal
    // states the same authority the proposal it replaced would have carried.
    let creativeAuthorityFields =
        authorityState.creativeAuthority === undefined ? {} : { creativeAuthority: authorityState.creativeAuthority };

    if (correction !== undefined) {
        const reused = reconcileCorrectionCreativeAuthority(
            correction.creativeAuthority,
            authorityState.creativeAuthority
        );
        // The disputed record is the reason this run refused, so no outcome carries it.
        if (reused.status === 'rejected') {
            return {
                actions: [],
                rawText: prompt,
                requiresConfirmation: false,
                ...applicationToolReceiptFields,
                rejectionReason: reused.reason,
            };
        }
        authorityState.creativeAuthority = reused.creativeAuthority;
        creativeAuthorityFields =
            authorityState.creativeAuthority === undefined
                ? {}
                : { creativeAuthority: authorityState.creativeAuthority };
    }
    // Reconciliation decides which record this run is operating under, so a loop refusal
    // reported before it would name a freshly minted authority the run never adopted.
    if (planningOutcome.status === 'rejected') {
        return {
            actions: [],
            rawText: prompt,
            requiresConfirmation: false,
            ...applicationToolReceiptFields,
            ...creativeAuthorityFields,
            rejectionReason: `Provider planning rejected: ${planningOutcome.reason}`,
        };
    }
    if (planningOutcome.decline) {
        const outcome = classifyProviderDecline(
            planningOutcome.decline,
            planningOutcome.receipts,
            planningOutcome.searchedIntents
        );
        return {
            actions: [],
            rawText: prompt,
            requiresConfirmation: false,
            ...applicationToolReceiptFields,
            ...creativeAuthorityFields,
            ...(outcome.kind === 'denied' ? { rejectionReason: outcome.reason } : {}),
            planningOutcome: outcome,
        };
    }
    // The loop admitted the answer only as the sole call of its turn, with every cited
    // receipt resolved, so it reaches the caller as a reply with no batch beside it.
    if (planningOutcome.answer) {
        return {
            actions: [],
            rawText: prompt,
            requiresConfirmation: false,
            ...applicationToolReceiptFields,
            ...creativeAuthorityFields,
            planningOutcome: { kind: 'answer', ...planningOutcome.answer },
        };
    }
    if (readonly) {
        return {
            actions: [],
            rawText: prompt,
            requiresConfirmation: false,
            ...applicationToolReceiptFields,
            rejectionReason: 'Explain requires an admitted answer or decline.',
        };
    }
    const providerProposal = planningOutcome.proposal ?? extractAgentPlanProposal(planningOutcome.toolCalls);
    const proposedBatch = planningOutcome.toolCalls.find((call) => call.name === COMMAND_BATCH_PROPOSAL_TOOL_NAME);
    const refinement = admitProposalRefinement(proposedBatch?.arguments.refines, thread);
    if (refinement.status === 'refused') {
        return {
            actions: [],
            rawText: prompt,
            requiresConfirmation: false,
            ...applicationToolReceiptFields,
            ...creativeAuthorityFields,
            rejectionReason: `Provider action rejected: ${refinement.reason}`,
            rejectionEvidence: {
                kind: 'constraint',
                argumentPath: 'refines',
                reason: refinement.reason,
                rejectedFragment: boundedProviderFragment(proposedBatch?.arguments.refines),
            },
        };
    }
    // A refinement replaces the pending card, so it is always put to the user, whatever the
    // risk policy would let a fresh batch of the same commands do on its own.
    const refinementFields =
        refinement.status === 'refines' ? { refines: refinement.confirmationId, requiresConfirmation: true } : {};
    // The basis is read from the stored card, never from thread_context, which a provider
    // budget may have cut; a card no longer proposed is refused where the replacement persists.
    const refinedCard =
        refinement.status === 'refines' ? getPendingActionConfirmation(refinement.confirmationId) : null;
    const refinedBasis = refinedCard?.status === 'proposed' ? refinedCard.approvalSnapshot.groundingBasis : undefined;
    const refinedProtections =
        refinedCard?.status === 'proposed' ? refinedCard.approvalSnapshot.protectionFacts : undefined;
    const selectedIds = proposedBatch?.arguments.compiledCallIds;
    const selectedCompilations = Array.isArray(selectedIds)
        ? selectedIds.flatMap((callId) =>
              planningOutcome.retainedCompilations.filter((compiled) => compiled.callId === callId)
          )
        : [];
    const adoptedRecipes = selectedCompilations.flatMap((compiled) => {
        if (compiled.kind === 'recipe') {
            return [compiled.recipe];
        }
        return compiled.kind === 'preview' ? (compiled.cumulative?.adoptedRecipes ?? []) : [];
    });
    const measuredPreview = readAdoptedMeasuredPreview(selectedCompilations);
    const storedMetricState = refinedCard?.approvalSnapshot.metricGoalState;
    const inheritedMetricState = metricGoalStateCodec(storedMetricState);
    // A record that no longer decodes would let the refinement restart its chain and drop
    // every figure the earlier requests stated, so it ends the request instead.
    if (typeof storedMetricState === 'string' && storedMetricState.length > 0 && inheritedMetricState === null) {
        return {
            actions: [],
            rawText: prompt,
            requiresConfirmation: false,
            ...applicationToolReceiptFields,
            ...creativeAuthorityFields,
            rejectionReason: UNREADABLE_VERIFICATION_RECORD,
        };
    }
    const authorities = [...(inheritedMetricState?.authorities ?? [])];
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
    const serializeMetricGoalState = (
        actions: IntentResult['actions'],
        steps: MetricGoalState['steps'][number][] = [],
        nativeLiteralUses: readonly MetricNativeLiteralUse[] = []
    ): string =>
        run.serialize({
            actions,
            steps,
            authorities,
            metricProofs,
            inheritedMetricState,
            nativeLiteralUses,
            refinedRequest: refinedCard?.prompt ?? null,
        });

    // A brief request is confirmed alone: the one composed brief, never grounded beside
    // other commands and never shortcut past the user by a trust ceiling. The run of
    // recipe batches the request asks for follows it, each batch on its own card.
    if (
        authorityState.creativeAuthority?.mode === 'brief' ||
        selectedCompilations.some((compiled) => compiled.kind === 'brief')
    ) {
        // Nothing is admitted or measured here: the chat plans the request again in its thread.
        if (chatHandOff === true) {
            return createChatHandOffResult(prompt, 'brief');
        }
        const brief = admitBriefProposal({
            authorityMode: authorityState.creativeAuthority?.mode,
            terminalCalls: planningOutcome.toolCalls,
            selectedCompilations,
            refines: refinement.status === 'refines',
        });
        if (brief.status === 'refused') {
            return {
                actions: [],
                rawText: prompt,
                requiresConfirmation: false,
                ...applicationToolReceiptFields,
                ...creativeAuthorityFields,
                rejectionReason: `Provider action rejected: ${brief.reason}`,
            };
        }
        const selectedBrief = selectedCompilations[0];
        const briefCompilation = selectedBrief?.kind === 'brief' ? selectedBrief : null;
        const mixIntent = briefCompilation === null ? null : readBriefMixIntent(briefCompilation.mixIntent);
        if (briefCompilation === null || mixIntent === null) {
            return {
                actions: [],
                rawText: prompt,
                requiresConfirmation: false,
                ...applicationToolReceiptFields,
                ...creativeAuthorityFields,
                rejectionReason: 'Provider action rejected: the adopted brief has no valid mix intent.',
            };
        }
        const briefMetricGoalState = serializeMetricGoalState([brief.action]);
        if (metricGoalStateCodec(briefMetricGoalState) === null) {
            return {
                actions: [],
                rawText: prompt,
                requiresConfirmation: false,
                ...applicationToolReceiptFields,
                ...creativeAuthorityFields,
                rejectionReason: UNREADABLE_VERIFICATION_RECORD,
            };
        }
        // A request that reads more than one way plans and measures nothing: choosing a
        // reading on the card plans exactly that one.
        const readings = buildBriefReadings(briefCompilation.mixAlternatives ?? []);
        if (readings.length > 0) {
            const briefReadings: BriefReadingOffer = {
                catalogId: mixIntent.catalogId,
                metricGoalState: briefMetricGoalState,
                readings,
                brief: briefCompilation.brief,
            };
            if (providerProposal !== null) {
                briefReadings.providerProposal = providerProposal;
            }
            if (applicationToolReceiptFields.terminalMeasurementSettlement !== undefined) {
                briefReadings.terminalMeasurementSettlement =
                    applicationToolReceiptFields.terminalMeasurementSettlement;
            }
            return {
                metricGoalState: briefMetricGoalState,
                actions: [brief.action],
                rawText: prompt,
                requiresConfirmation: true,
                providerKnownTargetIds: [],
                ...applicationToolReceiptFields,
                ...creativeAuthorityFields,
                ...(providerProposal === null ? {} : { providerProposal }),
                plannedRunLines: describeBriefReadings(readings),
                briefReadings,
            };
        }
        const vibeRun = await planBriefVibeRun({
            prompt,
            context,
            brief: briefCompilation.brief,
            mixIntent,
            runId: streamIdentity?.runId,
            sourceRevision: projectRevision,
            signal,
            admit: onMeasurementAttempt,
            priorReceipts: planningOutcome.receipts,
            onProgress: onVibeRunProgress,
        });
        return {
            metricGoalState: briefMetricGoalState,
            actions: [brief.action],
            rawText: prompt,
            requiresConfirmation: true,
            // The brief is the application's own singleton, never a target the provider
            // names, so the scope a provider can know of it holds no target.
            providerKnownTargetIds: [],
            ...applicationToolReceiptFields,
            ...creativeAuthorityFields,
            // One singleton command has nothing to compensate: it writes whole or not
            // at all, and its own undo entry restores the brief it replaced.
            ...(providerProposal === null ? {} : { providerProposal }),
            ...vibeRun,
        };
    }

    return {
        outcome: planningOutcome,
        providerProposal,
        proposedBatch,
        refinement,
        refinementFields,
        refinedCard,
        refinedBasis,
        refinedProtections,
        selectedCompilations,
        adoptedRecipes,
        measuredPreview,
        inheritedMetricState,
        authorities,
        admittedMetricAuthority,
        metricProofs,
        refinedRequest: refinedCard?.prompt ?? null,
        creativeAuthority: authorityState.creativeAuthority,
        applicationToolReceiptFields,
        serializeMetricGoalState,
    };
}
