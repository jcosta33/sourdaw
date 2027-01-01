import { getHeads } from '@automerge/automerge';
import { expect } from 'vitest';

import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { addClip, createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { branchStore, MAIN_BRANCH_ID } from '#/modules/CrdtDocument/stores';
import {
    captureRootDocumentHeads,
    createCrdtDoc,
    DOC_PREFIX_ROOT,
    getCrdtDoc,
    getCrdtDocIds,
    mutateCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { projectDrumPreviewCandidateNotes } from '#/modules/MIDI/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { getCommandHandler } from '../getCommandHandler';

export type Slice1DivergedFixture = {
    readonly title: string;
    readonly actionType: string;
    readonly divergedAction?: AppAction;
    readonly createDivergedAction?: () => AppAction | Promise<AppAction>;
    readonly reason?: string;
    readonly reported?: true;
    readonly verifyRefusalNonEffects?: () => void;
    readonly cleanup?: () => void;
};

const CANDIDATE_IDS = [
    '00000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000002',
    '00000000-0000-4000-8000-000000000003',
] as const;

const RECIPES = [
    { recipe: 'ghost-note-pocket', title: 'Ghost-note Pocket' },
    { recipe: 'half-time-space', title: 'Half-time Space' },
    { recipe: 'syncopated-hats', title: 'Syncopated Hats' },
] as const;

function makeTwoNotes(prefix: string, pitch: number) {
    return [
        { id: `${prefix}-1`, pitch, startBeat: 0, duration: 0.5, velocity: 100 },
        { id: `${prefix}-2`, pitch, startBeat: 2, duration: 0.5, velocity: 90 },
    ];
}

function sortedHeads(docId: string): string[] {
    const doc = getCrdtDoc(docId);
    if (!doc) {
        return [];
    }
    return getHeads(doc).map(String).toSorted();
}

function resetRootAndBranchState() {
    flushAutomergeStorageWrites();
    configureAutomergeStoragePort(null);
    for (const docId of getCrdtDocIds()) {
        removeCrdtDoc(docId);
    }
    createCrdtDoc(DOC_PREFIX_ROOT);
    registerCrdtStorageRuntime();
    mutateCrdtDoc<Record<string, unknown>>({
        id: DOC_PREFIX_ROOT,
        changeFn: (draft) => {
            draft.initialized = true;
        },
    });
}

function buildMainBranchRecord() {
    return {
        branchId: MAIN_BRANCH_ID,
        name: 'Main',
        rootDocId: DOC_PREFIX_ROOT,
        sourceBranchId: null,
        createdAt: 0,
        createdFromHeads: [] as string[],
        note: '',
    };
}

function createCreateDrumPreviewBranchesFixture(): Slice1DivergedFixture {
    let savedBranches: typeof branchStore.value = null;
    let savedTracks: typeof trackStore.value = null;
    let savedMidi: typeof midiStore.value = null;

    return {
        title: 'createDrumPreviewBranches refuses a valid plan after the active branch diverges',
        actionType: 'createDrumPreviewBranches',
        createDivergedAction: () => {
            registerProjectSlotProjections();
            savedBranches = structuredClone(branchStore.value);
            savedTracks = structuredClone(trackStore.value);
            savedMidi = structuredClone(midiStore.value);

            resetRootAndBranchState();
            const kickTrack = createTrack({ id: 'kick-t', name: 'Kick', kind: 'midi', withoutDefaultDevice: true });
            const snareTrack = createTrack({ id: 'snare-t', name: 'Snare', kind: 'midi', withoutDefaultDevice: true });
            const hiHatTrack = createTrack({ id: 'hat-t', name: 'Hi-Hat', kind: 'midi', withoutDefaultDevice: true });
            setTrackStoreState({ ...defaultTrackState, tracks: [kickTrack, snareTrack, hiHatTrack] });
            const kickClip = addClip({
                id: 'kick-c',
                trackId: 'kick-t',
                startBeat: 0,
                endBeat: 4,
                name: 'Kick',
                type: 'midi',
            });
            const snareClip = addClip({
                id: 'snare-c',
                trackId: 'snare-t',
                startBeat: 0,
                endBeat: 4,
                name: 'Snare',
                type: 'midi',
            });
            const hiHatClip = addClip({
                id: 'hat-c',
                trackId: 'hat-t',
                startBeat: 0,
                endBeat: 4,
                name: 'Hi-Hat',
                type: 'midi',
            });
            if (!kickClip || !snareClip || !hiHatClip) {
                throw new Error('Expected drum preview MIDI clips');
            }
            const kickNotes = makeTwoNotes('kick', 36);
            const snareNotes = makeTwoNotes('snare', 38);
            const hiHatNotes = makeTwoNotes('hat', 42);
            midiStore.set({
                notesByClipId: { 'kick-c': kickNotes, 'snare-c': snareNotes, 'hat-c': hiHatNotes },
                ccByClipId: {},
                pitchBendByClipId: {},
            });
            flushAutomergeStorageWrites();

            const branchState = {
                activeBranchId: MAIN_BRANCH_ID,
                branches: [buildMainBranchRecord()],
            };
            branchStore.set(branchState);
            const rootHeads = captureRootDocumentHeads().map(String).toSorted();

            const candidates = RECIPES.map(({ recipe, title }, index) => {
                const branchId = CANDIDATE_IDS[index]!;
                const projectedSnare = projectDrumPreviewCandidateNotes({
                    branchId,
                    endBeat: 4,
                    notes: snareNotes,
                    recipe,
                    role: 'snare',
                    startBeat: 0,
                });
                const projectedHiHat = projectDrumPreviewCandidateNotes({
                    branchId,
                    endBeat: 4,
                    notes: hiHatNotes,
                    recipe,
                    role: 'hi-hat',
                    startBeat: 0,
                });
                if (!projectedSnare || !projectedHiHat) {
                    throw new Error(`Expected projected notes for ${recipe}`);
                }
                return {
                    branchId,
                    branchName: `Drum Candidate ${String(index + 1)} — ${title}`,
                    rootDocId: `branch_${branchId}`,
                    recipe,
                    snareNotes: structuredClone(projectedSnare),
                    hiHatNotes: structuredClone(projectedHiHat),
                };
            });

            const action: Extract<AppAction, { type: 'createDrumPreviewBranches' }> = {
                type: 'createDrumPreviewBranches',
                payload: {
                    ownerId: 'owner-1',
                    createdAt: 100,
                    expectedSourceBranchId: MAIN_BRANCH_ID,
                    expectedSourceHeads: rootHeads,
                    expectedDocuments: [{ docId: DOC_PREFIX_ROOT, heads: rootHeads }],
                    expectedBranchState: structuredClone(branchState),
                    sectionId: 'section-1',
                    sectionName: 'Chorus',
                    sectionStartBeat: 0,
                    sectionEndBeat: 4,
                    candidateCount: 3,
                    varyingRoles: ['snare', 'hi-hat'],
                    kick: {
                        trackId: 'kick-t',
                        trackName: 'Kick',
                        expectedTrackFrozen: false,
                        clipId: 'kick-c',
                        clipName: 'Kick',
                        expectedClipLocked: false,
                        expectedNotes: structuredClone(kickNotes),
                    },
                    snare: {
                        trackId: 'snare-t',
                        trackName: 'Snare',
                        expectedTrackFrozen: false,
                        clipId: 'snare-c',
                        clipName: 'Snare',
                        expectedClipLocked: false,
                        expectedNotes: structuredClone(snareNotes),
                    },
                    hiHat: {
                        trackId: 'hat-t',
                        trackName: 'Hi-Hat',
                        expectedTrackFrozen: false,
                        clipId: 'hat-c',
                        clipName: 'Hi-Hat',
                        expectedClipLocked: false,
                        expectedNotes: structuredClone(hiHatNotes),
                    },
                    candidates,
                },
            };

            // Confirm the plan is genuinely valid BEFORE introducing divergence.
            const handler = getCommandHandler(action);
            const described = handler?.describe(action);
            expect(described?.inverseAction?.type).toBe('deleteDrumPreviewBranches');

            // Now diverge the active branch id so prepareDrumPreviewBranches refuses.
            branchStore.set({
                activeBranchId: 'other-branch',
                branches: [buildMainBranchRecord()],
            });
            return action;
        },
        verifyRefusalNonEffects: () => {
            expect(branchStore.value?.activeBranchId).toBe('other-branch');
            expect(branchStore.value?.branches).toHaveLength(1);
            expect(getCrdtDocIds()).toEqual([DOC_PREFIX_ROOT]);
        },
        cleanup: () => {
            for (const docId of getCrdtDocIds()) {
                removeCrdtDoc(docId);
            }
            if (savedBranches !== null) {
                branchStore.set(savedBranches);
            }
            if (savedTracks !== null) {
                setTrackStoreState(savedTracks);
            }
            if (savedMidi !== null) {
                midiStore.set(savedMidi);
            }
            savedBranches = null;
            savedTracks = null;
            savedMidi = null;
        },
    };
}

function createDeleteDrumPreviewBranchesFixture(): Slice1DivergedFixture {
    let savedBranches: typeof branchStore.value = null;

    return {
        title: 'deleteDrumPreviewBranches refuses after a guarded candidate branch diverges',
        actionType: 'deleteDrumPreviewBranches',
        createDivergedAction: () => {
            savedBranches = structuredClone(branchStore.value);
            resetRootAndBranchState();

            const candidateRecords = CANDIDATE_IDS.map((branchId, index) => {
                const rootDocId = `branch_${branchId}`;
                createCrdtDoc(rootDocId);
                mutateCrdtDoc<Record<string, unknown>>({
                    id: rootDocId,
                    changeFn: (draft) => {
                        draft.candidate = index;
                    },
                });
                return {
                    branchId,
                    name: `Candidate ${String(index + 1)}`,
                    rootDocId,
                    sourceBranchId: MAIN_BRANCH_ID,
                    createdAt: 100 + index,
                    createdFromHeads: ['source-head'],
                    note: 'agent-preview:owner-1',
                };
            });

            const action: Extract<AppAction, { type: 'deleteDrumPreviewBranches' }> = {
                type: 'deleteDrumPreviewBranches',
                payload: {
                    ownerId: 'owner-1',
                    expectedSourceBranchId: MAIN_BRANCH_ID,
                    branches: candidateRecords.map(({ branchId, name, rootDocId }) => ({
                        branchId,
                        branchName: name,
                        rootDocId,
                        expectedHeads: sortedHeads(rootDocId),
                    })),
                },
            };

            branchStore.set({
                activeBranchId: MAIN_BRANCH_ID,
                branches: [buildMainBranchRecord(), ...candidateRecords],
            });

            // Confirm the guarded deletion validates BEFORE diverging the first candidate doc.
            const handler = getCommandHandler(action);
            expect(handler?.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(true);

            mutateCrdtDoc<Record<string, unknown>>({
                id: candidateRecords[0]!.rootDocId,
                changeFn: (draft) => {
                    draft.collaboratorEdit = true;
                },
            });
            return action;
        },
        verifyRefusalNonEffects: () => {
            expect(branchStore.value?.activeBranchId).toBe(MAIN_BRANCH_ID);
            expect(branchStore.value?.branches).toHaveLength(4);
            for (const branchId of CANDIDATE_IDS) {
                expect(getCrdtDoc(`branch_${branchId}`)).not.toBeNull();
            }
        },
        cleanup: () => {
            for (const docId of getCrdtDocIds()) {
                removeCrdtDoc(docId);
            }
            if (savedBranches !== null) {
                branchStore.set(savedBranches);
            }
            savedBranches = null;
        },
    };
}

export const DRUM_PREVIEW_BRANCH_CONFLICT_FIXTURES: readonly Slice1DivergedFixture[] = [
    createCreateDrumPreviewBranchesFixture(),
    createDeleteDrumPreviewBranchesFixture(),
];
