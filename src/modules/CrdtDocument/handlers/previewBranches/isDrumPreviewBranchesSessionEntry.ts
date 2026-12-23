import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { drumPreviewBranchDeletionPolicy } from '../../useCases/crdtBranching/deleteDrumPreviewBranches';
import { hasValidDrumPreviewBranchPlanShape } from '../../useCases/crdtBranching/hasValidDrumPreviewBranchPlanShape';

type DeleteDrumPreviewBranchesPayload = Extract<AppAction, { type: 'deleteDrumPreviewBranches' }>['payload'];

const DELETE_PAYLOAD_KEYS = ['ownerId', 'expectedSourceBranchId', 'branches'] as const;
const DELETE_BRANCH_KEYS = ['branchId', 'branchName', 'rootDocId', 'expectedHeads'] as const;

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isDenseArrayOf<Item>(value: unknown, guard: (item: unknown) => item is Item): value is Item[] {
    if (!Array.isArray(value)) {
        return false;
    }
    for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index) || !guard(value[index])) {
            return false;
        }
    }
    return true;
}

function isDeleteBranchEntry(value: unknown): value is DeleteDrumPreviewBranchesPayload['branches'][number] {
    if (
        !isRecord(value) ||
        Object.keys(value).length !== DELETE_BRANCH_KEYS.length ||
        !DELETE_BRANCH_KEYS.every((key) => Object.hasOwn(value, key))
    ) {
        return false;
    }
    return (
        isNonEmptyString(value.branchId) &&
        isNonEmptyString(value.branchName) &&
        isNonEmptyString(value.rootDocId) &&
        isDenseArrayOf(value.expectedHeads, isNonEmptyString)
    );
}

export function isDeleteDrumPreviewBranchesPayload(payload: unknown): payload is DeleteDrumPreviewBranchesPayload {
    if (
        !isRecord(payload) ||
        Object.keys(payload).length !== DELETE_PAYLOAD_KEYS.length ||
        !DELETE_PAYLOAD_KEYS.every((key) => Object.hasOwn(payload, key))
    ) {
        return false;
    }
    if (
        !isNonEmptyString(payload.ownerId) ||
        !isNonEmptyString(payload.expectedSourceBranchId) ||
        !isDenseArrayOf(payload.branches, isDeleteBranchEntry)
    ) {
        return false;
    }
    const candidatePayload = {
        ownerId: payload.ownerId,
        expectedSourceBranchId: payload.expectedSourceBranchId,
        branches: payload.branches,
    };
    return drumPreviewBranchDeletionPolicy.hasGuardedCompensation({
        type: 'deleteDrumPreviewBranches',
        payload: candidatePayload,
    });
}

function hasValidCandidateMetadata(payload: Record<string, unknown>): boolean {
    return (
        payload.candidateCount === 3 &&
        Array.isArray(payload.varyingRoles) &&
        payload.varyingRoles.length === 2 &&
        payload.varyingRoles[0] === 'snare' &&
        payload.varyingRoles[1] === 'hi-hat'
    );
}

function hasSafePlanDocumentsAndBranchState(payload: Record<string, unknown>): boolean {
    const { expectedBranchState, expectedDocuments } = payload;
    return (
        isRecord(expectedBranchState) &&
        typeof expectedBranchState.activeBranchId === 'string' &&
        isDenseArrayOf(
            expectedDocuments,
            (doc): doc is { docId: string; heads: string[] } => isRecord(doc) && typeof doc.docId === 'string'
        )
    );
}

function hasSafePlanCandidates(candidates: unknown): boolean {
    return isDenseArrayOf(
        candidates,
        (candidate): candidate is Record<string, unknown> =>
            isRecord(candidate) &&
            typeof candidate.branchId === 'string' &&
            typeof candidate.branchName === 'string' &&
            typeof candidate.rootDocId === 'string' &&
            typeof candidate.recipe === 'string'
    );
}

function hasSafePlanStructure(payload: unknown): boolean {
    if (!isRecord(payload)) {
        return false;
    }
    return (
        hasValidCandidateMetadata(payload) &&
        typeof payload.ownerId === 'string' &&
        typeof payload.createdAt === 'number' &&
        typeof payload.expectedSourceBranchId === 'string' &&
        hasSafePlanDocumentsAndBranchState(payload) &&
        typeof payload.sectionId === 'string' &&
        typeof payload.sectionName === 'string' &&
        typeof payload.sectionStartBeat === 'number' &&
        typeof payload.sectionEndBeat === 'number' &&
        hasSafePlanCandidates(payload.candidates)
    );
}

function inverseBranchesMatchCandidates(
    inverse: DeleteDrumPreviewBranchesPayload,
    forward: Extract<AppAction, { type: 'createDrumPreviewBranches' }>['payload']
): boolean {
    if (
        inverse.ownerId !== forward.ownerId ||
        inverse.expectedSourceBranchId !== forward.expectedSourceBranchId ||
        inverse.branches.length !== forward.candidates.length
    ) {
        return false;
    }
    return inverse.branches.every((branch, index) => {
        const candidate = forward.candidates[index];
        return (
            candidate !== undefined &&
            branch.branchId === candidate.branchId &&
            branch.branchName === candidate.branchName &&
            branch.rootDocId === candidate.rootDocId
        );
    });
}

export function isCreateDrumPreviewBranchesSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (
        action.type !== 'createDrumPreviewBranches' ||
        inverseAction?.type !== 'deleteDrumPreviewBranches' ||
        redoAction?.type !== 'createDrumPreviewBranches' ||
        !isDeleteDrumPreviewBranchesPayload(inverseAction.payload) ||
        !hasSafePlanStructure(action.payload) ||
        !hasValidDrumPreviewBranchPlanShape(action)
    ) {
        return false;
    }
    return (
        inverseBranchesMatchCandidates(inverseAction.payload, action.payload) &&
        valuesEqual(redoAction.payload, action.payload)
    );
}
