import type { ExecutableRuntimeAction } from '../../models/ExecutableRuntimeAction';
import type { PendingActionConfirmationState, PendingActionResourceLease, PendingAppActionConfirmation } from './types';

type ReplacementInput = {
    id: string;
    runId?: string;
    supersedes?: string | null;
    resourceLease?: PendingActionResourceLease;
    actions: ExecutableRuntimeAction[];
    expectedOriginal: PendingAppActionConfirmation;
};

type Stem = Extract<ExecutableRuntimeAction, { type: 'importStemSet' }>['payload']['stems'][number];

function validStem(
    stem: Stem,
    buffers: ReadonlySet<string>,
    leases: ReadonlySet<string>
): stem is Stem & { assetLeaseId: string } {
    if (!stem.audioBufferId || !stem.assetLeaseId || !stem.assetHash) {
        return false;
    }
    if (buffers.has(stem.audioBufferId) || leases.has(stem.assetLeaseId)) {
        return false;
    }
    return (
        Number.isSafeInteger(stem.sourceBytes) &&
        stem.sourceBytes >= 0 &&
        Number.isSafeInteger(stem.decodedBytes) &&
        stem.decodedBytes >= 0
    );
}

function stemsOf(actions: ExecutableRuntimeAction[]): Stem[] {
    return actions.flatMap((action) => (action.type === 'importStemSet' ? action.payload.stems : []));
}

function preparedStemBytes(stems: readonly Stem[]): number | null {
    if (stems.length === 0) {
        return null;
    }
    const buffers = new Set<string>();
    const leases = new Set<string>();
    let bytes = 0;
    for (const stem of stems) {
        if (!validStem(stem, buffers, leases)) {
            return null;
        }
        buffers.add(stem.audioBufferId);
        leases.add(stem.assetLeaseId);
        bytes += stem.sourceBytes + stem.decodedBytes;
        if (!Number.isSafeInteger(bytes)) {
            return null;
        }
    }
    return bytes;
}

function actionsAreOrderedSubset(actions: ExecutableRuntimeAction[], original: ExecutableRuntimeAction[]): boolean {
    let next = 0;
    for (const action of actions) {
        const position = original.findIndex(
            (candidate, index) => index >= next && JSON.stringify(candidate) === JSON.stringify(action)
        );
        if (position < 0) {
            return false;
        }
        next = position + 1;
    }
    return true;
}

function matchesOriginal(
    state: PendingActionConfirmationState,
    original: PendingAppActionConfirmation,
    input: ReplacementInput
): boolean {
    if (original.status !== 'proposed' || original.supersededBy !== null || original.runId !== input.runId) {
        return false;
    }
    if (
        input.supersedes !== original.id ||
        input.resourceLease !== undefined ||
        state.confirmations.some((candidate) => candidate.id === input.id)
    ) {
        return false;
    }
    return (
        JSON.stringify(original.approvalSnapshot) === JSON.stringify(input.expectedOriginal.approvalSnapshot) &&
        JSON.stringify(original.actions) === JSON.stringify(original.approvalSnapshot.actions)
    );
}

export function readPreparedStemReplacement(state: PendingActionConfirmationState | null, input: ReplacementInput) {
    const original = state?.confirmations.find((candidate) => candidate.id === input.expectedOriginal.id);
    if (
        !state ||
        !original ||
        !matchesOriginal(state, original, input) ||
        !actionsAreOrderedSubset(input.actions, original.actions)
    ) {
        return null;
    }
    const stems = stemsOf(original.actions);
    const bytes = preparedStemBytes(stems);
    if (bytes === null) {
        return null;
    }
    return { original, bytes, partitionRequired: stemsOf(input.actions).length !== stems.length };
}
