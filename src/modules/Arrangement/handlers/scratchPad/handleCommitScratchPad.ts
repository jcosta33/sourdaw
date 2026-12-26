import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { type MarkerSectionSnapshot } from '../../events/arrangementClipSnapshots';
import { markerStore } from '../../stores/markerStore';
import { scratchPadStore } from '../../stores/scratchPadStore';
import { commitScratchPadToArrangement } from '../../useCases/scratchPad/captureCommit/commitScratchPadToArrangement';

import { matchesExpectedScratchPadSections } from './createScratchPadSectionEdit';

function hasNothingToCommit(): boolean {
    const padState = scratchPadStore.value;
    const markerState = markerStore.value;
    return !padState || !markerState || padState.sections.length === 0;
}

function matchesCommitGuards(action: Extract<AppAction, { type: 'commitScratchPad' }>): boolean {
    if (!matchesExpectedScratchPadSections(action.payload?.expectedSections)) {
        return false;
    }
    const expectedMarkerSections = action.payload?.expectedMarkerSections;
    if (expectedMarkerSections !== undefined) {
        const markerState = markerStore.value;
        if (!markerState || !valuesEqual(markerState.sections, expectedMarkerSections)) {
            return false;
        }
    }
    return true;
}

// `commitScratchPadToArrangement` mints fresh marker section ids (`crypto.randomUUID()`),
// so the post-commit marker collection is only knowable after it runs. `describe()` runs
// before `execute()` and seeds this empty; `execute()` appends the minted sections in
// place once the write lands, and both the inverse and redo actions already hold a
// reference to this exact array — the same describe-then-finalize pattern `handleFreezeTrack`
// uses for its own async-settled state. Keyed by action so concurrent commits cannot cross.
const pendingCommittedMarkerSections = new WeakMap<object, MarkerSectionSnapshot[]>();

export const handleCommitScratchPad = createHandler<'commitScratchPad'>({
    batchExecution: 'singleton',
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        action.payload?.expectedSections !== undefined && action.payload.expectedMarkerSections !== undefined,
    validate: (action) => matchesCommitGuards(action),
    execute: (action) => {
        if (!matchesCommitGuards(action)) {
            return { status: 'conflict' };
        }
        if (hasNothingToCommit()) {
            return { status: 'no-write' };
        }
        commitScratchPadToArrangement();
        const pending = pendingCommittedMarkerSections.get(action);
        const settledMarkerState = markerStore.value;
        if (pending && settledMarkerState) {
            pending.push(...structuredClone(settledMarkerState.sections));
        }
        return { status: 'written' };
    },
    describe: (action) => {
        const padState = scratchPadStore.value;
        const markerState = markerStore.value;
        if (!padState || !markerState || padState.sections.length === 0) {
            return { label: 'Apply Scratch Pad to Arrangement', inverseAction: null };
        }
        const capturedPadSections = structuredClone(padState.sections);
        const previousMarkerSections = structuredClone(markerState.sections);
        // Seeded empty; `execute()` fills it in with the sections the commit actually mints.
        const settledMarkerSections: MarkerSectionSnapshot[] = [];
        pendingCommittedMarkerSections.set(action, settledMarkerSections);
        return {
            label: 'Apply Scratch Pad to Arrangement',
            inverseAction: {
                type: 'restoreScratchPadState',
                payload: {
                    // This command never touches the pad, so both pad sides carry the same
                    // live snapshot; the restore's pad guard refuses if the pad changed since.
                    expectedSections: capturedPadSections,
                    replacementSections: capturedPadSections,
                    expectedMarkerSections: settledMarkerSections,
                    replacementMarkerSections: previousMarkerSections,
                },
            },
            redoAction: {
                type: 'restoreScratchPadState',
                payload: {
                    expectedSections: capturedPadSections,
                    replacementSections: capturedPadSections,
                    expectedMarkerSections: previousMarkerSections,
                    replacementMarkerSections: settledMarkerSections,
                },
            },
        };
    },
    isNoop: (action) => {
        if (!matchesCommitGuards(action)) {
            return false;
        }
        return hasNothingToCommit();
    },
    undoable: true,
});
