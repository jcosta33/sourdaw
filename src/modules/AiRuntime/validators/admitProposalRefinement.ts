import { type ProjectContext } from '../models/ProjectContext';
import { type ProposalProtectionFacts } from '../models/ProposalGroundingBasis';
import { type ThreadContext } from '../models/ThreadContext';
import { proposalControlProtection } from '../services/proposalControlProtection';

type ProposalRefinementAdmission =
    | { status: 'none' }
    | { status: 'refines'; confirmationId: string }
    | { status: 'refused'; reason: string };

const NO_PENDING_PROPOSAL_REASON =
    'refines names a pending proposal, but this request has no pending proposal in thread_context to refine; propose without refines.';
const OTHER_PROPOSAL_REASON =
    'refines must be the confirmation id of the pending proposal in thread_context; leave it out for a request that does not refine that proposal.';
const SCHEDULED_PROPOSAL_REASON =
    'The pending proposal is one batch of a multi-batch schedule, and replacing it would drop the batches after it; propose without refines.';

/**
 * Whether a proposal's `refines` binds it to the pending proposal of the thread it was planned in.
 * It must name that proposal's confirmation id exactly; a request from outside a thread, or with
 * nothing pending, has nothing to refine, and a batch of a multi-batch schedule cannot be replaced
 * without dropping the batches still owed after it.
 */
export function admitProposalRefinement(
    refines: unknown,
    thread: ThreadContext | null | undefined
): ProposalRefinementAdmission {
    if (refines === undefined) {
        return { status: 'none' };
    }
    const pending = thread?.pendingProposal ?? null;
    if (pending === null) {
        return { status: 'refused', reason: NO_PENDING_PROPOSAL_REASON };
    }
    if (refines !== pending.confirmationId) {
        return { status: 'refused', reason: OTHER_PROPOSAL_REASON };
    }
    if (pending.batchPosition !== null) {
        return { status: 'refused', reason: SCHEDULED_PROPOSAL_REASON };
    }
    return { status: 'refines', confirmationId: pending.confirmationId };
}

type Command = { type: string; payload?: unknown };

function payloadOf(command: Command): Record<string, unknown> {
    if (typeof command.payload === 'object' && command.payload !== null && !Array.isArray(command.payload)) {
        return command.payload as Record<string, unknown>;
    }
    return {};
}

/**
 * Enforces inherited structured `protectionFacts` (`protectedUnchanged` and `protectedControls`) on
 * a refined proposal batch. Refinements may freely replace, add, or drop commands from the pending
 * card without requiring English removal clauses; the approval diff surfaces every change.
 */
export function validateRefinedProposalActions(input: {
    actions: readonly Command[];
    context: ProjectContext;
    protection?: {
        facts: ProposalProtectionFacts;
        readTouchedObjectIds: (actionType: string, payload: Readonly<Record<string, unknown>>) => readonly string[];
        readControlOwnerIds: (actionType: string, payload: Readonly<Record<string, unknown>>) => readonly string[];
        readControlOperations: (
            actionType: string,
            payload: Readonly<Record<string, unknown>>,
            trackId: string
        ) => readonly string[];
    };
}): { status: 'valid' } | { status: 'refused'; reason: string } {
    if (input.protection === undefined) {
        return { status: 'valid' };
    }
    const { facts, readTouchedObjectIds, readControlOwnerIds, readControlOperations } = input.protection;
    for (const action of input.actions) {
        const payload = payloadOf(action);
        const touched = new Set(readTouchedObjectIds(action.type, payload));
        const whole = facts.protectedUnchanged.find((object) => touched.has(object.id));
        const owners = new Set(readControlOwnerIds(action.type, payload));
        const control = facts.protectedControls.find((restriction) => {
            const { trackId } = restriction;
            if (!owners.has(trackId)) {
                return false;
            }
            return proposalControlProtection.matches(
                restriction,
                action.type,
                readControlOperations(action.type, payload, trackId)
            );
        });
        if (whole !== undefined || control !== undefined) {
            const name = whole?.name ?? input.context.tracks.find((track) => track.id === control?.trackId)?.name;
            return {
                status: 'refused',
                reason: `Refined proposal changes "${name ?? control?.trackId}", which the request chain leaves unchanged.`,
            };
        }
    }
    return { status: 'valid' };
}
