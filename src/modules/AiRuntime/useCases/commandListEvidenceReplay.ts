import { type ProjectContext } from '../models/ProjectContext';
import { replayBulkSetSlice, restoreRunWrittenFacts } from '../services/bulkSetSliceReplay';
import {
    type SemanticCommandListCandidate,
    collectSemanticCommandListCandidates,
    resolveSemanticCommandListSelector,
} from '../services/semanticCommandListCandidates';

import { CANONICAL_ROLE_TO_RECIPE_ROLE } from './canonicalRoleFamilies';

import type {
    ArbitraryCommandListEvidence,
    ArbitraryCommandListSelectorEvidence,
} from './arbitraryCommandList/arbitraryCommandListTypes';

const PRECONDITIONS_REJECTION_REASON = 'Structured command compiler evidence preconditions no longer hold.';

/**
 * A slice's targets must be the contiguous run of its whole set that starts at its offset; then the
 * set is replayed against the live project beyond the members earlier batches carried.
 */
function replaySelectorSlice(
    selector: ArbitraryCommandListSelectorEvidence,
    candidates: readonly SemanticCommandListCandidate[],
    context: ProjectContext
): string | null {
    const slice = selector.slice;
    if (slice === undefined) {
        return null;
    }
    const carried = slice.setStableIds.slice(slice.offset, slice.offset + selector.stableIds.length);
    if (
        !Number.isSafeInteger(slice.offset) ||
        slice.offset < 0 ||
        JSON.stringify(carried) !== JSON.stringify(selector.stableIds)
    ) {
        return 'Structured command compiler evidence selector scope is invalid.';
    }
    const replayed = replayBulkSetSlice({
        candidates,
        context,
        itemId: selector.itemId,
        roleFamilyByCanonicalRole: CANONICAL_ROLE_TO_RECIPE_ROLE,
        selector: slice.selector,
        slice,
    });
    return replayed.status === 'rejected' ? replayed.reason : null;
}

function selectorPreconditionsHold(
    selector: ArbitraryCommandListSelectorEvidence,
    candidatesById: ReadonlyMap<string, SemanticCommandListCandidate>
): boolean {
    return (
        new Set(selector.stableIds).size === selector.stableIds.length &&
        selector.preconditions.length === selector.stableIds.length &&
        selector.stableIds.every((stableId, index) => {
            const candidate = candidatesById.get(stableId);
            const precondition = selector.preconditions[index];
            return (
                candidate !== undefined &&
                precondition?.stableId === stableId &&
                precondition.fingerprint === JSON.stringify(candidate)
            );
        }) &&
        selector.protectedExclusions.length === 0 &&
        new Set(selector.excludedIds).size === selector.excludedIds.length
    );
}

function replaySelector(
    selector: ArbitraryCommandListSelectorEvidence,
    replayCandidates: readonly SemanticCommandListCandidate[],
    context: ProjectContext
): string | null {
    if (selector.slice !== undefined) {
        return replaySelectorSlice(selector, replayCandidates, context);
    }
    if (selector.predicate === undefined) {
        return null;
    }
    const replayed = resolveSemanticCommandListSelector({
        candidates: replayCandidates,
        context,
        itemId: selector.itemId,
        roleFamilyByCanonicalRole: CANONICAL_ROLE_TO_RECIPE_ROLE,
        selector: selector.predicate,
    });
    if (replayed.status !== 'accepted' || JSON.stringify(replayed.stableIds) !== JSON.stringify(selector.stableIds)) {
        return PRECONDITIONS_REJECTION_REASON;
    }
    return null;
}

/**
 * Replays the recorded selector scopes against the live project with the facts the run's own
 * earlier batches wrote restored. Each selector's fingerprint table is checked first; a `match`
 * selector is re-resolved, and a slice of a set larger than one batch is replayed beyond the
 * members earlier batches carried.
 */
export function replayArbitraryCommandListSelectorEvidence(input: {
    context: ProjectContext;
    evidence: ArbitraryCommandListEvidence;
}):
    | {
          status: 'accepted';
          selectorByItemId: ReadonlyMap<string, ArbitraryCommandListSelectorEvidence>;
      }
    | { status: 'rejected'; reason: string } {
    const candidates = collectSemanticCommandListCandidates({
        context: input.context,
        roleFamilyByCanonicalRole: CANONICAL_ROLE_TO_RECIPE_ROLE,
    });
    const candidatesById = new Map(candidates.map((candidate) => [candidate.id, candidate]));
    // Fingerprints compare the live project; selector replays read it with the facts the run's own
    // earlier batches wrote restored, so only an outside change can move a replayed set.
    const replayCandidates = restoreRunWrittenFacts(candidates, input.evidence.runWrittenFacts);
    const selectorByItemId = new Map<string, ArbitraryCommandListSelectorEvidence>();
    for (const selector of input.evidence.selectors) {
        if (selectorByItemId.has(selector.itemId) || selector.stableIds.length === 0) {
            return {
                status: 'rejected',
                reason: 'Structured command compiler evidence has duplicate or empty selectors.',
            };
        }
        if (!selectorPreconditionsHold(selector, candidatesById)) {
            return { status: 'rejected', reason: PRECONDITIONS_REJECTION_REASON };
        }
        // A `match` selector's precondition is the resolved id set, not any one candidate's
        // fingerprint, so the table check above cannot state it. This replay only confirms that
        // resolving the selector again, against this call's own context, agrees with what the
        // compiler recorded: `parsePromptToActions` compiles and calls this validator against the
        // same context with no await between them, so this can never observe a project change made
        // after the compile — that guard lives in `resolveConfirmationAdmission`'s approval-time
        // re-resolution instead.
        //
        // A slice of a set larger than one batch is replayed differently: earlier batches of the same
        // run changed the members they carried, so the set is compared beyond those members.
        const rejection = replaySelector(selector, replayCandidates, input.context);
        if (rejection !== null) {
            return { status: 'rejected', reason: rejection };
        }
        selectorByItemId.set(selector.itemId, selector);
    }
    return { status: 'accepted', selectorByItemId };
}
