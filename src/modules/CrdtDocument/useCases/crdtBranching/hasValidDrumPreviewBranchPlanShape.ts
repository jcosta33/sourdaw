import { type AppAction } from '#/utils/handlerContract';

import { DOC_PREFIX_ROOT } from '../../models/CrdtDocumentTypes';

type CreateDrumPreviewBranchesAction = Extract<AppAction, { type: 'createDrumPreviewBranches' }>;

const EXPECTED_RECIPES = ['ghost-note-pocket', 'half-time-space', 'syncopated-hats'] as const;
const EXPECTED_NAMES = [
    'Drum Candidate 1 — Ghost-note Pocket',
    'Drum Candidate 2 — Half-time Space',
    'Drum Candidate 3 — Syncopated Hats',
] as const;

function hasValidCandidateActorId(branchId: string): boolean {
    return /^[0-9a-f]{32}$/u.test(branchId.replaceAll('-', ''));
}

export function hasValidDrumPreviewBranchPlanShape(action: CreateDrumPreviewBranchesAction): boolean {
    const { payload } = action;
    return (
        payload.ownerId.length > 0 &&
        Number.isFinite(payload.createdAt) &&
        payload.expectedSourceBranchId.length > 0 &&
        payload.expectedBranchState.activeBranchId === payload.expectedSourceBranchId &&
        payload.expectedDocuments.length > 0 &&
        new Set(payload.expectedDocuments.map(({ docId }) => docId)).size === payload.expectedDocuments.length &&
        payload.expectedDocuments.some(({ docId }) => docId === DOC_PREFIX_ROOT) &&
        payload.sectionId.length > 0 &&
        payload.sectionName.length > 0 &&
        Number.isFinite(payload.sectionStartBeat) &&
        Number.isFinite(payload.sectionEndBeat) &&
        payload.sectionEndBeat > payload.sectionStartBeat &&
        payload.candidates.length === 3 &&
        new Set(payload.candidates.map(({ branchId }) => branchId)).size === 3 &&
        new Set(payload.candidates.map(({ rootDocId }) => rootDocId)).size === 3 &&
        payload.candidates.every(
            (candidate, index) =>
                candidate.branchId.length > 0 &&
                hasValidCandidateActorId(candidate.branchId) &&
                candidate.rootDocId === `branch_${candidate.branchId}` &&
                candidate.recipe === EXPECTED_RECIPES[index] &&
                candidate.branchName === EXPECTED_NAMES[index]
        )
    );
}
