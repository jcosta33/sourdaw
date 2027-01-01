import { checkPendingCreations } from './checkPendingCreations';
import {
    type AdmittedRefinement,
    type PromptChatRequestInput,
    type PromptPlanAdmissionDecision,
    type PromptPlanAdmissionInput,
    type PromptPlanResult,
} from './promptChatRequestContracts';
import { refinedProposalSupersession } from './supersedeRefinedProposal';

type RefinementAdmission =
    | { status: 'refused'; reason: string; category: 'authorization' | 'conflict' }
    | { status: 'none' }
    | AdmittedRefinement;

/**
 * Only apply and macro runs put a batch to the user for approval. A refinement replaces the pending
 * card with one, so preview, which never commits, and plan, which persists no batch, refuse it.
 */
function proposesForApproval(request: PromptChatRequestInput): boolean {
    return request.interactionMode === 'apply' || request.interactionMode === 'macro';
}

/**
 * Whether a plan that refines the pending card may replace it. The card is read here rather than
 * from the thread the plan was made from, and nothing between this read and the replacement's
 * persistence awaits, so the card cannot settle in between: confirmed, cancelled, re-previewed or
 * left behind by a project switch while the planner ran, it is refused and the run ends with that
 * reason instead of leaving a second applicable card for the same change.
 */
function admitRefinement(request: PromptChatRequestInput, result: PromptPlanResult): RefinementAdmission {
    const { refines, removePendingCreations } = result;
    if (refines === undefined) {
        if (removePendingCreations !== undefined) {
            return {
                status: 'refused',
                reason: 'Removing a pending creation requires a refinement.',
                category: 'conflict',
            };
        }
        return { status: 'none' };
    }
    if (!proposesForApproval(request)) {
        return {
            status: 'refused',
            reason: `Refining a pending proposal replaces it with a new one for approval, which ${request.interactionMode} mode never proposes.`,
            category: 'authorization',
        };
    }
    const refined = refinedProposalSupersession.admit(refines);
    if (refined.status === 'refused') {
        return { status: 'refused', reason: refined.reason, category: 'conflict' };
    }
    const refusal = checkPendingCreations(refined.confirmation.approvalSnapshot, result);
    if (refusal !== null) {
        return { status: 'refused', reason: refusal, category: 'conflict' };
    }
    return refined;
}

/**
 * A brief card is only ever a proposal the user confirms, so a mode that previews or plans without
 * proposing refuses it, as it refuses a refinement. `null` admits the plan.
 */
function admitBriefWrite(request: PromptChatRequestInput, actions: PromptPlanResult['actions']): string | null {
    if (proposesForApproval(request) || !actions.some((action) => action.type === 'setProductionBrief')) {
        return null;
    }
    return `Writing the production brief proposes it for approval, which ${request.interactionMode} mode never proposes.`;
}

export function admitPromptChatPlan(input: PromptPlanAdmissionInput): PromptPlanAdmissionDecision {
    const { request, result } = input;
    if (
        result.actions.length > 0 &&
        result.batchSchedule !== undefined &&
        result.batchSchedule.kind !== 'vibe-run' &&
        !proposesForApproval(request)
    ) {
        return {
            status: 'refused',
            reason: `This request runs as ${String(result.batchSchedule.total)} successive batches, which only apply mode can run one approval at a time.`,
            category: 'authorization',
        };
    }
    let refinement: RefinementAdmission | null = null;
    if (result.actions.length > 0) {
        refinement = admitRefinement(request, result);
    }
    if (refinement !== null && refinement.status === 'refused') {
        return {
            status: 'refused',
            reason: refinement.reason,
            category: refinement.category,
        };
    }
    const briefRefusal = admitBriefWrite(request, result.actions);
    if (briefRefusal !== null) {
        return {
            status: 'refused',
            reason: briefRefusal,
            category: 'authorization',
        };
    }
    if (refinement === null || refinement.status === 'none') {
        return { status: 'admitted', refinement: null };
    }
    return { status: 'admitted', refinement };
}
