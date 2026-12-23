import { type AppAction } from '#/utils/handlerContract';

import { DOC_PREFIX_ROOT } from '../../models/CrdtDocumentTypes';

type CreateDrumPreviewBranchesAction = Extract<AppAction, { type: 'createDrumPreviewBranches' }>;

const EXPECTED_RECIPES = ['ghost-note-pocket', 'half-time-space', 'syncopated-hats'] as const;
const EXPECTED_NAMES = [
    'Drum Candidate 1 — Ghost-note Pocket',
    'Drum Candidate 2 — Half-time Space',
    'Drum Candidate 3 — Syncopated Hats',
] as const;

function normalizeCandidateActorId(branchId: string): string {
    return branchId.replaceAll('-', '');
}

function hasValidCandidateActorId(branchId: string): boolean {
    return /^[0-9a-f]{32}$/u.test(normalizeCandidateActorId(branchId));
}

type PlanPayload = CreateDrumPreviewBranchesAction['payload'];

function hasValidExpectedDocuments(expectedDocuments: PlanPayload['expectedDocuments']): boolean {
    return (
        expectedDocuments.length > 0 &&
        new Set(expectedDocuments.map(({ docId }) => docId)).size === expectedDocuments.length &&
        expectedDocuments.some(({ docId }) => docId === DOC_PREFIX_ROOT)
    );
}

function hasValidSectionBounds(payload: PlanPayload): boolean {
    return (
        payload.sectionId.length > 0 &&
        payload.sectionName.length > 0 &&
        Number.isFinite(payload.sectionStartBeat) &&
        Number.isFinite(payload.sectionEndBeat) &&
        payload.sectionEndBeat > payload.sectionStartBeat
    );
}

function hasValidCandidates(candidates: PlanPayload['candidates']): boolean {
    if (
        candidates.length !== 3 ||
        new Set(candidates.map(({ branchId }) => branchId)).size !== 3 ||
        new Set(candidates.map(({ branchId }) => normalizeCandidateActorId(branchId))).size !== 3 ||
        new Set(candidates.map(({ rootDocId }) => rootDocId)).size !== 3
    ) {
        return false;
    }
    return candidates.every(
        (candidate, index) =>
            candidate.branchId.length > 0 &&
            hasValidCandidateActorId(candidate.branchId) &&
            candidate.rootDocId === `branch_${candidate.branchId}` &&
            candidate.recipe === EXPECTED_RECIPES[index] &&
            candidate.branchName === EXPECTED_NAMES[index]
    );
}

export function hasValidDrumPreviewBranchPlanShape(action: CreateDrumPreviewBranchesAction): boolean {
    const { payload } = action;
    return (
        payload.ownerId.length > 0 &&
        Number.isFinite(payload.createdAt) &&
        payload.expectedSourceBranchId.length > 0 &&
        payload.expectedBranchState.activeBranchId === payload.expectedSourceBranchId &&
        hasValidExpectedDocuments(payload.expectedDocuments) &&
        hasValidSectionBounds(payload) &&
        hasValidCandidates(payload.candidates)
    );
}
