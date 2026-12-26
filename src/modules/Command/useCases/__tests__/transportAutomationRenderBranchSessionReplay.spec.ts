import * as Automerge from '@automerge/automerge';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { addClip, createTrack, getArrangementHandlers, setTrackStoreState } from '#/modules/Arrangement/useCases';
import {
    clearAgentSectionRenderArtifacts,
    getAgentSectionRenderArtifacts,
    getAudioRenderingHandlers,
} from '#/modules/AudioRendering/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { createAutomationLane, getAutomationHandlers } from '#/modules/Automation/useCases';
import { branchStore, MAIN_BRANCH_ID } from '#/modules/CrdtDocument/stores';
import {
    captureDurableDocumentWitness,
    createCrdtDoc,
    getCrdtDoc,
    getDrumPreviewBranchHandlers,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import {
    getChordTrackHandlers,
    getMidiGrooveHandlers,
    getMidiNoteTransformHandlers,
    getWebMidiInputHandlers,
    projectDrumPreviewCandidateNotes,
} from '#/modules/MIDI/useCases';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';
import { dbToGain, FADER_MAX_GAIN, gainToDb } from '#/utils/audioLevelLaw';
import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';
import { isRecord } from '#/utils/structuralEquality';

import { internalReplayOwnerValidationByActionType } from '../../models/InternalReplayOwnerValidation';
import { clearHandlerRegistry } from '../../stores/handlerRegistry';
import { undoStore } from '../../stores/undoStore';
import { clearUndoHistory } from '../clearUndoHistory';
import { executableAppActionDescriptors } from '../executableAppActionRegistry';
import { executeAppAction } from '../executeAppAction';
import { getInternalUndoSessionReplayContracts } from '../getInternalUndoSessionReplayContracts';
import { reconcileSessionUndoForProject } from '../reconcileSessionUndoForProject';
import { redo } from '../redo';
import { registerProductionCommandHandlers } from '../registerProductionCommandHandlers';
import { stampSessionUndoWitness } from '../stampSessionUndoWitness';
import { undo } from '../undo';

const mocks = vi.hoisted(() => ({
    renderOffline: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    renderOffline: mocks.renderOffline,
}));

const UNDO_SESSION_KEY = 'sourdaw-undo-session';
const PROJECT_ID = 't5-8312-session-replay';
const TRACK_ID = 'track-main';
const LANE_ID = 'lane-gain';
const FOLLOWER_LANE_ID = 'lane-follower';
const KICK_TRACK_ID = 'track-kick';
const SNARE_TRACK_ID = 'track-snare';
const HIHAT_TRACK_ID = 'track-hihat';
const KICK_CLIP_ID = 'clip-kick';
const SNARE_CLIP_ID = 'clip-snare';
const HIHAT_CLIP_ID = 'clip-hihat';
const TEMPO = 120;
const MAX_MASTER_GAIN = 100 * FADER_MAX_GAIN;

const EXPECTED_BRANCH_IDS = [
    '00000000-0000-0000-0000-000000000001',
    '00000000-0000-0000-0000-000000000002',
    '00000000-0000-0000-0000-000000000003',
] as const;

const EXPECTED_BRANCH_RECIPES = ['ghost-note-pocket', 'half-time-space', 'syncopated-hats'] as const;
const EXPECTED_BRANCH_NAMES = [
    'Drum Candidate 1 — Ghost-note Pocket',
    'Drum Candidate 2 — Half-time Space',
    'Drum Candidate 3 — Syncopated Hats',
] as const;

type SavedHistory = { past: unknown[]; future: unknown[] };

function isSavedHistory(value: unknown): value is SavedHistory {
    return isRecord(value) && Array.isArray(value.past) && Array.isArray(value.future);
}

function savedHistory(): SavedHistory {
    const value: unknown = JSON.parse(sessionStorage.getItem(UNDO_SESSION_KEY) ?? 'null');
    if (!isSavedHistory(value)) {
        throw new Error('Expected a saved undo history');
    }
    return value;
}

function typesOf(entries: readonly unknown[]): string[] {
    return entries.map((entry) => {
        const action = isRecord(entry) ? entry.action : undefined;
        return isRecord(action) && typeof action.type === 'string' ? action.type : 'unknown';
    });
}

function liveTypes(side: 'past' | 'future'): string[] {
    return (undoStore.value?.[side] ?? []).map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind));
}

function trackColor(): string | undefined {
    return trackStore.value?.tracks.find((track) => track.id === TRACK_ID)?.color;
}

function createFakeAudioBuffer(sampleRate = 44_100) {
    const length = 128;
    const channels = [new Float32Array(length), new Float32Array(length)];
    return {
        sampleRate,
        length,
        numberOfChannels: 2,
        duration: length / sampleRate,
        getChannelData: (channel: number) => channels[channel],
    };
}

function createRenderJob(overrides: Record<string, unknown> = {}) {
    return {
        jobId: 'job-chorus-1',
        sectionId: 'section-chorus',
        sectionName: 'Chorus',
        startBeat: 8,
        endBeat: 16,
        sampleRate: 44_100,
        tailSeconds: 0.5,
        ...overrides,
    };
}

function registerProduction(deferSessionRestore = false): void {
    clearHandlerRegistry();
    registerProductionCommandHandlers(
        [
            getArrangementHandlers(),
            getAudioRenderingHandlers(),
            getAutomationHandlers(),
            getDrumPreviewBranchHandlers({ canMutateBranchMetadata: () => true }),
            getMidiNoteTransformHandlers(),
            getChordTrackHandlers(),
            getMidiGrooveHandlers(),
            getProjectHandlers(),
            getTransportHandlers(),
            getYeastHandlers(),
            getWebMidiInputHandlers(),
        ],
        { deferSessionRestore }
    );
}

function reconcile(): void {
    reconcileSessionUndoForProject({ projectId: PROJECT_ID, captureWitness: captureDurableDocumentWitness });
}

function primeProject(): void {
    setTrackStoreState({
        ...defaultTrackState,
        tracks: [createTrack({ id: TRACK_ID, name: 'Main', kind: 'audio', withoutDefaultDevice: true })],
    });
    transportStore.set({
        ...defaultTransportState,
        tempo: TEMPO,
        punchInBeat: 4,
        punchOutBeat: 12,
        masterGain: 50,
    });
    const sourceLane = {
        ...createAutomationLane(TRACK_ID, 'gain', 'Main gain', 0, 2),
        id: LANE_ID,
        points: [{ id: 'existing-pt', beat: 0, value: 0.5, curve: 'linear' as const, tension: 0 }],
    };
    const followerLane = {
        ...createAutomationLane(TRACK_ID, 'pan', 'Follower pan', -50, 50),
        id: FOLLOWER_LANE_ID,
        linkedLaneId: LANE_ID,
        linkScale: 1,
        points: [{ id: 'follower-pt', beat: 4, value: 0.25, curve: 'linear' as const, tension: 0 }],
    };
    automationStore.set({ lanes: [sourceLane, followerLane] });
    midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
    flushAutomergeStorageWrites();
    reconcile();
}

function reloadSavedProject(rewrite?: (saved: unknown) => unknown): SavedHistory {
    flushAutomergeStorageWrites();
    stampSessionUndoWitness();
    if (rewrite) {
        const raw = sessionStorage.getItem(UNDO_SESSION_KEY);
        if (raw) {
            sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(rewrite(JSON.parse(raw))));
        }
    }
    const history = savedHistory();
    const current = getCrdtDoc('root');
    if (!current) {
        throw new Error('Expected a project to save');
    }
    const saved = Automerge.save(current);
    removeCrdtDoc('root');
    clearUndoHistory();
    replaceCrdtDoc({ id: 'root', doc: Automerge.load(saved) });
    projectCrdtToStores({ resetProjections: true });
    registerProduction();
    reconcile();
    return history;
}

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

const DRUM_PREVIEW_KICK_NOTES = [
    { id: 'kick-1', pitch: 36, startBeat: 0, duration: 0.5, velocity: 100, channel: 0 },
    { id: 'kick-2', pitch: 36, startBeat: 2, duration: 0.5, velocity: 95, channel: 0 },
];
const DRUM_PREVIEW_SNARE_NOTES = [
    { id: 'snare-1', pitch: 38, startBeat: 1, duration: 0.5, velocity: 100, channel: 0 },
    { id: 'snare-2', pitch: 38, startBeat: 3, duration: 0.5, velocity: 95, channel: 0 },
];
const DRUM_PREVIEW_HIHAT_NOTES = [
    { id: 'hihat-1', pitch: 42, startBeat: 0.5, duration: 0.25, velocity: 90, channel: 0 },
    { id: 'hihat-2', pitch: 42, startBeat: 1.5, duration: 0.25, velocity: 85, channel: 0 },
];

function seedDrumPreviewProject(): void {
    setTrackStoreState({
        ...defaultTrackState,
        tracks: [
            createTrack({ id: KICK_TRACK_ID, name: 'Kick', kind: 'midi', withoutDefaultDevice: true }),
            createTrack({ id: SNARE_TRACK_ID, name: 'Snare', kind: 'midi', withoutDefaultDevice: true }),
            createTrack({ id: HIHAT_TRACK_ID, name: 'Hi-Hat', kind: 'midi', withoutDefaultDevice: true }),
        ],
    });
    addClip({ id: KICK_CLIP_ID, trackId: KICK_TRACK_ID, startBeat: 0, endBeat: 8, name: 'Kick Clip', type: 'midi' });
    addClip({ id: SNARE_CLIP_ID, trackId: SNARE_TRACK_ID, startBeat: 0, endBeat: 8, name: 'Snare Clip', type: 'midi' });
    addClip({
        id: HIHAT_CLIP_ID,
        trackId: HIHAT_TRACK_ID,
        startBeat: 0,
        endBeat: 8,
        name: 'Hi-Hat Clip',
        type: 'midi',
    });
    midiStore.set({
        probabilitySeed: 1,
        notesByClipId: {
            [KICK_CLIP_ID]: DRUM_PREVIEW_KICK_NOTES,
            [SNARE_CLIP_ID]: DRUM_PREVIEW_SNARE_NOTES,
            [HIHAT_CLIP_ID]: DRUM_PREVIEW_HIHAT_NOTES,
        },
        ccByClipId: {},
        pitchBendByClipId: {},
    });
    branchStore.set({
        activeBranchId: MAIN_BRANCH_ID,
        branches: [
            {
                branchId: MAIN_BRANCH_ID,
                name: 'Main',
                rootDocId: 'root',
                sourceBranchId: null,
                createdAt: 0,
                createdFromHeads: [],
                note: '',
            },
        ],
    });
    flushAutomergeStorageWrites();
}

function buildDrumPreviewAction(): Extract<AppAction, { type: 'createDrumPreviewBranches' }> {
    const rootDoc = getCrdtDoc<Record<string, unknown>>('root');
    if (!rootDoc) {
        throw new Error('Expected root CRDT document');
    }
    const rootHeads = Automerge.getHeads(rootDoc).map(String).toSorted();
    const currentBranchState = branchStore.value;
    if (!currentBranchState) {
        throw new Error('Expected branch state');
    }
    const expectedBranchState = structuredClone(currentBranchState);

    const candidates = EXPECTED_BRANCH_IDS.map((branchId, index) => {
        const recipe = EXPECTED_BRANCH_RECIPES[index]!;
        const snareCandidate = projectDrumPreviewCandidateNotes({
            branchId,
            endBeat: 8,
            notes: DRUM_PREVIEW_SNARE_NOTES,
            recipe,
            role: 'snare',
            startBeat: 0,
        });
        const hiHatCandidate = projectDrumPreviewCandidateNotes({
            branchId,
            endBeat: 8,
            notes: DRUM_PREVIEW_HIHAT_NOTES,
            recipe,
            role: 'hi-hat',
            startBeat: 0,
        });
        if (!snareCandidate || !hiHatCandidate) {
            throw new Error(`Expected drum preview candidate notes for ${recipe}`);
        }
        return {
            branchId,
            branchName: EXPECTED_BRANCH_NAMES[index]!,
            rootDocId: `branch_${branchId}`,
            recipe,
            snareNotes: [...snareCandidate],
            hiHatNotes: [...hiHatCandidate],
        };
    });

    return {
        type: 'createDrumPreviewBranches',
        payload: {
            ownerId: 'preview-owner',
            createdAt: 1000,
            expectedSourceBranchId: MAIN_BRANCH_ID,
            expectedSourceHeads: rootHeads,
            expectedDocuments: [{ docId: 'root', heads: rootHeads }],
            expectedBranchState,
            sectionId: 'section-1',
            sectionName: 'Verse',
            sectionStartBeat: 0,
            sectionEndBeat: 8,
            candidateCount: 3,
            varyingRoles: ['snare', 'hi-hat'],
            kick: {
                trackId: KICK_TRACK_ID,
                trackName: 'Kick',
                expectedTrackFrozen: false,
                clipId: KICK_CLIP_ID,
                clipName: 'Kick Clip',
                expectedClipLocked: false,
                expectedNotes: DRUM_PREVIEW_KICK_NOTES,
            },
            snare: {
                trackId: SNARE_TRACK_ID,
                trackName: 'Snare',
                expectedTrackFrozen: false,
                clipId: SNARE_CLIP_ID,
                clipName: 'Snare Clip',
                expectedClipLocked: false,
                expectedNotes: DRUM_PREVIEW_SNARE_NOTES,
            },
            hiHat: {
                trackId: HIHAT_TRACK_ID,
                trackName: 'Hi-Hat',
                expectedTrackFrozen: false,
                clipId: HIHAT_CLIP_ID,
                clipName: 'Hi-Hat Clip',
                expectedClipLocked: false,
                expectedNotes: DRUM_PREVIEW_HIHAT_NOTES,
            },
            candidates,
        },
    };
}

function primeDrumPreviewFixture(): Extract<AppAction, { type: 'createDrumPreviewBranches' }> {
    seedDrumPreviewProject();
    return buildDrumPreviewAction();
}

function validateUntyped(validator: ((value: unknown) => boolean) | undefined, value: unknown): boolean | undefined {
    return validator?.(value);
}

function validateUntypedEntry(
    validator: ((entry: HandlerSessionActionEntry) => boolean) | undefined,
    entry: unknown
): boolean | undefined {
    return validator?.(entry as HandlerSessionActionEntry);
}

function rewriteLastPastEntry(
    saved: unknown,
    mutate: (entry: Record<string, unknown>) => Record<string, unknown>
): unknown {
    if (!isRecord(saved) || !Array.isArray(saved.past)) {
        return saved;
    }
    const lastIndex = saved.past.length - 1;
    const past = saved.past.map((entry, index) => (index === lastIndex && isRecord(entry) ? mutate(entry) : entry));
    return { ...saved, past };
}

describe('transport, automation, audio rendering, and drum preview branch session replay contracts (#8312)', () => {
    beforeEach(() => {
        setNotificationEventBus(createEventBus<NotificationEvents>());
        mocks.renderOffline.mockReset().mockResolvedValue(createFakeAudioBuffer());
        clearAgentSectionRenderArtifacts();
        fillActionDispatchRegisteredPorts();
        fillAudioEngineToken();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('t5-8312 session replay');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        clearUndoHistory();
        registerProduction();
        transportStore.set({ ...defaultTransportState, tempo: TEMPO });
    });

    afterEach(() => {
        clearAgentSectionRenderArtifacts();
        clearHandlerRegistry();
        clearUndoHistory();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        transportStore.set(defaultTransportState);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        setTrackStoreState(defaultTrackState);
        automationStore.set({ lanes: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        for (const branchId of EXPECTED_BRANCH_IDS) {
            removeCrdtDoc(`branch_${branchId}`);
        }
        branchStore.set({ activeBranchId: MAIN_BRANCH_ID, branches: [] });
        vi.unstubAllGlobals();
    });

    describe('contract registry and owner validation mode', () => {
        it('marks restorePunchRegion, restoreMasterGain, removeRenderedProjectSections, and deleteDrumPreviewBranches as required', () => {
            expect(internalReplayOwnerValidationByActionType.restorePunchRegion).toBe('required');
            expect(internalReplayOwnerValidationByActionType.restoreMasterGain).toBe('required');
            expect(internalReplayOwnerValidationByActionType.removeRenderedProjectSections).toBe('required');
            expect(internalReplayOwnerValidationByActionType.deleteDrumPreviewBranches).toBe('required');
        });

        it('registers the 4 internal-replay contracts and removeAutomationPoint forward contract without widening executable discovery', () => {
            const contracts = getInternalUndoSessionReplayContracts();
            const find = (actionType: string) => contracts.find((contract) => contract.actionType === actionType);

            expect(find('restorePunchRegion')).toMatchObject({ role: 'internal-replay', operationVersion: 1 });
            expect(find('restoreMasterGain')).toMatchObject({ role: 'internal-replay', operationVersion: 1 });
            expect(find('removeRenderedProjectSections')).toMatchObject({
                role: 'internal-replay',
                operationVersion: 1,
            });
            expect(find('deleteDrumPreviewBranches')).toMatchObject({ role: 'internal-replay', operationVersion: 1 });

            const removePointContract = find('removeAutomationPoint');
            expect(removePointContract).toMatchObject({ role: 'forward', operationVersion: 1 });
            expect(removePointContract?.validateEntry).toBeTypeOf('function');

            for (const executableType of [
                'setPunchIn',
                'setPunchOut',
                'setMasterGain',
                'addAutomationPoint',
                'renderProjectSections',
                'createDrumPreviewBranches',
            ]) {
                expect(find(executableType)).toBeUndefined();
            }

            const executableTypes = executableAppActionDescriptors.map((descriptor) => descriptor.actionType);
            expect(executableTypes).not.toContain('removeAutomationPoint');
        });
    });

    describe('reload undo/redo persistence and tamper rejection', () => {
        it.each([
            {
                label: 'setPunchIn non-crossing',
                action: { type: 'setPunchIn' as const, payload: { beat: 6 } },
                before: { punchInBeat: 4, punchOutBeat: 12 },
                after: { punchInBeat: 6, punchOutBeat: 12 },
            },
            {
                label: 'setPunchIn crossing pushes punchOut',
                action: { type: 'setPunchIn' as const, payload: { beat: 20 } },
                before: { punchInBeat: 4, punchOutBeat: 12 },
                after: { punchInBeat: 20, punchOutBeat: 21 },
            },
            {
                label: 'setPunchIn negative clamps to 0',
                action: { type: 'setPunchIn' as const, payload: { beat: -3 } },
                before: { punchInBeat: 4, punchOutBeat: 12 },
                after: { punchInBeat: 0, punchOutBeat: 12 },
            },
            {
                label: 'setPunchOut non-crossing',
                action: { type: 'setPunchOut' as const, payload: { beat: 10 } },
                before: { punchInBeat: 4, punchOutBeat: 12 },
                after: { punchInBeat: 4, punchOutBeat: 10 },
            },
            {
                label: 'setPunchOut crossing pulls punchIn',
                action: { type: 'setPunchOut' as const, payload: { beat: 2 } },
                before: { punchInBeat: 4, punchOutBeat: 12 },
                after: { punchInBeat: 1, punchOutBeat: 2 },
            },
            {
                label: 'setPunchOut at 0 pushes punchOut to MIN_VALUE',
                action: { type: 'setPunchOut' as const, payload: { beat: 0 } },
                before: { punchInBeat: 4, punchOutBeat: 12 },
                after: { punchInBeat: 0, punchOutBeat: Number.MIN_VALUE },
            },
        ])(
            'preserves $label and earlier edit across reload, then drops on tamper',
            async ({ action, before, after }) => {
                primeProject();
                transportStore.set({ ...transportStore.value!, ...before });
                flushAutomergeStorageWrites();
                const originalColor = trackColor();

                await executeAppAction({ type: 'setTrackColor', payload: { trackId: TRACK_ID, color: '#ff5500' } });
                await executeAppAction(action);

                expect({
                    punchInBeat: transportStore.value?.punchInBeat,
                    punchOutBeat: transportStore.value?.punchOutBeat,
                }).toEqual(after);
                stampSessionUndoWitness();
                expect(typesOf(savedHistory().past)).toEqual(['setTrackColor', action.type]);

                reloadSavedProject();
                expect(liveTypes('past')).toEqual(['setTrackColor', action.type]);

                expect((await undo()).headConsumed).toBe(true);
                expect({
                    punchInBeat: transportStore.value?.punchInBeat,
                    punchOutBeat: transportStore.value?.punchOutBeat,
                }).toEqual(before);

                expect((await undo()).headConsumed).toBe(true);
                expect(trackColor()).toBe(originalColor);

                await redo();
                await redo();
                expect({
                    punchInBeat: transportStore.value?.punchInBeat,
                    punchOutBeat: transportStore.value?.punchOutBeat,
                }).toEqual(after);

                reloadSavedProject((saved) =>
                    rewriteLastPastEntry(saved, (entry) => ({
                        ...entry,
                        inverseAction: {
                            type: 'restorePunchRegion',
                            payload: {
                                expected: { punchInBeat: after.punchInBeat, punchOutBeat: after.punchOutBeat + 10 },
                                replacement: before,
                            },
                        },
                    }))
                );
                expect(liveTypes('past')).toEqual([]);
            }
        );

        it.each([
            {
                label: 'linear gain',
                payload: { gain: 0.8 },
                expectedPercent: 80,
            },
            {
                label: 'absolute gainDb',
                payload: { gainDb: -6 },
                expectedPercent: dbToGain(-6) * 100,
            },
            {
                label: 'relative deltaDb',
                payload: { deltaDb: 3 },
                expectedPercent: dbToGain(gainToDb(0.5) + 3) * 100,
            },
            {
                label: 'headroom gain above 100%',
                payload: { gain: 1.5, expectedPercent: 50 },
                expectedPercent: 150,
            },
        ])(
            'preserves setMasterGain ($label) and earlier edit across reload, then drops on tamper',
            async ({ payload, expectedPercent }) => {
                primeProject();
                const originalColor = trackColor();

                await executeAppAction({ type: 'setTrackColor', payload: { trackId: TRACK_ID, color: '#00aaff' } });
                await executeAppAction({ type: 'setMasterGain', payload });

                expect(transportStore.value?.masterGain).toBe(expectedPercent);
                stampSessionUndoWitness();
                expect(typesOf(savedHistory().past)).toEqual(['setTrackColor', 'setMasterGain']);

                reloadSavedProject();
                expect(liveTypes('past')).toEqual(['setTrackColor', 'setMasterGain']);

                expect((await undo()).headConsumed).toBe(true);
                expect(transportStore.value?.masterGain).toBe(50);

                expect((await undo()).headConsumed).toBe(true);
                expect(trackColor()).toBe(originalColor);

                await redo();
                await redo();
                expect(transportStore.value?.masterGain).toBe(expectedPercent);

                reloadSavedProject((saved) =>
                    rewriteLastPastEntry(saved, (entry) => ({
                        ...entry,
                        inverseAction: {
                            type: 'restoreMasterGain',
                            payload: { expectedPercent: expectedPercent + 1, replacementPercent: 50 },
                        },
                    }))
                );
                expect(liveTypes('past')).toEqual([]);
            }
        );

        it('preserves addAutomationPoint on an unlinked lane across reload and drops tampered entries', async () => {
            primeProject();
            const originalColor = trackColor();

            await executeAppAction({ type: 'setTrackColor', payload: { trackId: TRACK_ID, color: '#22cc88' } });
            await executeAppAction({
                type: 'addAutomationPoint',
                payload: { laneId: LANE_ID, pointId: 'added-pt', beat: 4, value: 0.75 },
            });

            expect(automationStore.value?.lanes.find((l) => l.id === LANE_ID)?.points.map((p) => p.id)).toEqual([
                'existing-pt',
                'added-pt',
            ]);
            stampSessionUndoWitness();
            expect(typesOf(savedHistory().past)).toEqual(['setTrackColor', 'addAutomationPoint']);

            reloadSavedProject();
            expect(liveTypes('past')).toEqual(['setTrackColor', 'addAutomationPoint']);

            expect((await undo()).headConsumed).toBe(true);
            expect(automationStore.value?.lanes.find((l) => l.id === LANE_ID)?.points.map((p) => p.id)).toEqual([
                'existing-pt',
            ]);

            expect((await undo()).headConsumed).toBe(true);
            expect(trackColor()).toBe(originalColor);

            await redo();
            await redo();
            expect(automationStore.value?.lanes.find((l) => l.id === LANE_ID)?.points.map((p) => p.id)).toEqual([
                'existing-pt',
                'added-pt',
            ]);

            reloadSavedProject((saved) =>
                rewriteLastPastEntry(saved, (entry) => ({
                    ...entry,
                    inverseAction: {
                        type: 'removeAutomationPoint',
                        payload: { laneId: LANE_ID, pointIndex: 1, pointId: 'wrong-pt' },
                    },
                }))
            );
            expect(liveTypes('past')).toEqual([]);
        });

        it('preserves direct removeAutomationPoint on an unlinked lane across reload and drops tampered entries', async () => {
            primeProject();
            const originalColor = trackColor();

            await executeAppAction({ type: 'setTrackColor', payload: { trackId: TRACK_ID, color: '#cc2288' } });
            await executeAppAction({
                type: 'removeAutomationPoint',
                payload: { laneId: LANE_ID, pointIndex: 0, pointId: 'existing-pt' },
            });

            expect(automationStore.value?.lanes.find((l) => l.id === LANE_ID)?.points).toEqual([]);
            stampSessionUndoWitness();
            expect(typesOf(savedHistory().past)).toEqual(['setTrackColor', 'removeAutomationPoint']);

            reloadSavedProject();
            expect(liveTypes('past')).toEqual(['setTrackColor', 'removeAutomationPoint']);

            expect((await undo()).headConsumed).toBe(true);
            expect(automationStore.value?.lanes.find((l) => l.id === LANE_ID)?.points.map((p) => p.id)).toEqual([
                'existing-pt',
            ]);

            expect((await undo()).headConsumed).toBe(true);
            expect(trackColor()).toBe(originalColor);

            await redo();
            await redo();
            expect(automationStore.value?.lanes.find((l) => l.id === LANE_ID)?.points).toEqual([]);

            reloadSavedProject((saved) =>
                rewriteLastPastEntry(saved, (entry) => ({
                    ...entry,
                    inverseAction: {
                        type: 'addAutomationPoint',
                        payload: { laneId: LANE_ID, pointId: 'other-pt', beat: 0, valueDb: -6 },
                    },
                }))
            );
            expect(liveTypes('past')).toEqual([]);
        });

        it('preserves direct removeAutomationPoint on a linked follower lane across reload and drops tampered entries', async () => {
            primeProject();
            const originalColor = trackColor();

            await executeAppAction({ type: 'setTrackColor', payload: { trackId: TRACK_ID, color: '#9933ff' } });
            await executeAppAction({
                type: 'removeAutomationPoint',
                payload: { laneId: FOLLOWER_LANE_ID, pointIndex: 0, pointId: 'follower-pt' },
            });

            expect(automationStore.value?.lanes.find((l) => l.id === FOLLOWER_LANE_ID)?.points).toEqual([]);
            stampSessionUndoWitness();
            expect(typesOf(savedHistory().past)).toEqual(['setTrackColor', 'removeAutomationPoint']);

            reloadSavedProject();
            expect(liveTypes('past')).toEqual(['setTrackColor', 'removeAutomationPoint']);

            expect((await undo()).headConsumed).toBe(true);
            expect(
                automationStore.value?.lanes.find((l) => l.id === FOLLOWER_LANE_ID)?.points.map((p) => p.id)
            ).toEqual(['follower-pt']);

            expect((await undo()).headConsumed).toBe(true);
            expect(trackColor()).toBe(originalColor);

            await redo();
            await redo();
            expect(automationStore.value?.lanes.find((l) => l.id === FOLLOWER_LANE_ID)?.points).toEqual([]);

            reloadSavedProject((saved) =>
                rewriteLastPastEntry(saved, (entry) => {
                    const inv = entry.inverseAction;
                    if (!isRecord(inv) || !isRecord(inv.payload)) {
                        return entry;
                    }
                    return {
                        ...entry,
                        inverseAction: {
                            ...inv,
                            payload: { ...inv.payload, expectedPresence: 'present', replacementPresence: 'absent' },
                        },
                    };
                })
            );
            expect(liveTypes('past')).toEqual([]);
        });

        it('preserves renderProjectSections across reload and drops tampered entries', async () => {
            primeProject();
            const originalColor = trackColor();
            const job = createRenderJob();

            await executeAppAction({ type: 'setTrackColor', payload: { trackId: TRACK_ID, color: '#ffaa00' } });
            await executeAppAction({
                type: 'renderProjectSections',
                payload: { sectionIds: [job.sectionId], jobs: [job] },
            });

            await vi.waitFor(() => {
                expect(getAgentSectionRenderArtifacts().map((artifact) => artifact.jobId)).toEqual([job.jobId]);
            });
            stampSessionUndoWitness();
            expect(typesOf(savedHistory().past)).toEqual(['setTrackColor', 'renderProjectSections']);

            reloadSavedProject();
            expect(liveTypes('past')).toEqual(['setTrackColor', 'renderProjectSections']);

            expect((await undo()).headConsumed).toBe(true);
            await vi.waitFor(() => {
                expect(getAgentSectionRenderArtifacts()).toEqual([]);
            });

            expect((await undo()).headConsumed).toBe(true);
            expect(trackColor()).toBe(originalColor);

            await redo();
            await redo();
            await vi.waitFor(() => {
                expect(getAgentSectionRenderArtifacts().map((artifact) => artifact.jobId)).toEqual([job.jobId]);
            });

            reloadSavedProject((saved) =>
                rewriteLastPastEntry(saved, (entry) => ({
                    ...entry,
                    inverseAction: {
                        type: 'removeRenderedProjectSections',
                        payload: {
                            sectionIds: [job.sectionId],
                            jobs: [{ ...job, jobId: 'tampered-job' }],
                        },
                    },
                }))
            );
            expect(liveTypes('past')).toEqual([]);
        });

        it('preserves createDrumPreviewBranches and earlier edit across reload, undoes/redoes, and drops on tamper', async () => {
            vi.stubGlobal('indexedDB', new IDBFactory());
            vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
            seedDrumPreviewProject();
            const originalColor = trackStore.value?.tracks.find((track) => track.id === KICK_TRACK_ID)?.color;
            reconcile();

            await executeAppAction({ type: 'setTrackColor', payload: { trackId: KICK_TRACK_ID, color: '#ff8800' } });
            flushAutomergeStorageWrites();
            const action = buildDrumPreviewAction();
            await executeAppAction(action);

            const expectedBranchIds = [...EXPECTED_BRANCH_IDS];
            const previewBranchIds = () =>
                (branchStore.value?.branches ?? [])
                    .filter((branch) => branch.branchId !== MAIN_BRANCH_ID)
                    .map((branch) => branch.branchId);
            const previewDocsPresent = () =>
                expectedBranchIds.map((branchId) => getCrdtDoc(`branch_${branchId}`) !== undefined);

            expect(previewBranchIds()).toEqual(expectedBranchIds);
            expect(previewDocsPresent()).toEqual([true, true, true]);
            stampSessionUndoWitness();
            expect(typesOf(savedHistory().past)).toEqual(['setTrackColor', 'createDrumPreviewBranches']);

            // Reloads the 'root' Automerge doc and undoStore via registerProduction()/reconcile()
            // while retaining the created branch docs in memory (as IDB restores them on reload).
            reloadSavedProject();
            expect(liveTypes('past')).toEqual(['setTrackColor', 'createDrumPreviewBranches']);
            expect(previewBranchIds()).toEqual(expectedBranchIds);
            expect(previewDocsPresent()).toEqual([true, true, true]);

            expect((await undo()).headConsumed).toBe(true);
            expect(previewBranchIds()).toEqual([]);
            expect(previewDocsPresent()).toEqual([false, false, false]);

            expect((await undo()).headConsumed).toBe(true);
            expect(trackStore.value?.tracks.find((track) => track.id === KICK_TRACK_ID)?.color).toBe(originalColor);

            await redo();
            expect(trackStore.value?.tracks.find((track) => track.id === KICK_TRACK_ID)?.color).toBe('#ff8800');
            await redo();
            expect(previewBranchIds()).toEqual(expectedBranchIds);
            expect(previewDocsPresent()).toEqual([true, true, true]);

            reloadSavedProject((saved) =>
                rewriteLastPastEntry(saved, (entry) => {
                    const inv = entry.inverseAction;
                    if (!isRecord(inv) || !isRecord(inv.payload) || !Array.isArray(inv.payload.branches)) {
                        return entry;
                    }
                    const branches = inv.payload.branches.map((branch, index) =>
                        index === 0 && isRecord(branch) ? { ...branch, branchName: 'Tampered Name' } : branch
                    );
                    return { ...entry, inverseAction: { ...inv, payload: { ...inv.payload, branches } } };
                })
            );
            expect(liveTypes('past')).toEqual([]);
        });
    });

    describe('negative unit tests for argument and entry validators', () => {
        it('rejects malformed restorePunchRegion, setPunchIn, and setPunchOut payloads/entries', () => {
            const transport = getTransportHandlers();
            const validateRestore = transport.restorePunchRegion.validateSessionActionArguments;
            const validateIn = transport.setPunchIn.validateSessionEntry;
            const validateOut = transport.setPunchOut.validateSessionEntry;

            expect(
                validateRestore?.({
                    expected: { punchInBeat: 4, punchOutBeat: 12 },
                    replacement: { punchInBeat: 0, punchOutBeat: 8 },
                })
            ).toBe(true);

            for (const bad of [
                null,
                {},
                {
                    expected: { punchInBeat: 4, punchOutBeat: 12 },
                    replacement: { punchInBeat: 4, punchOutBeat: 12 },
                },
                {
                    expected: { punchInBeat: -1, punchOutBeat: 12 },
                    replacement: { punchInBeat: 0, punchOutBeat: 8 },
                },
                {
                    expected: { punchInBeat: 8, punchOutBeat: 8 },
                    replacement: { punchInBeat: 0, punchOutBeat: 8 },
                },
                {
                    expected: { punchInBeat: Number.NaN, punchOutBeat: 12 },
                    replacement: { punchInBeat: 0, punchOutBeat: 8 },
                },
                {
                    expected: { punchInBeat: 4, punchOutBeat: 12, extra: 1 },
                    replacement: { punchInBeat: 0, punchOutBeat: 8 },
                },
                {
                    expected: { punchInBeat: 4, punchOutBeat: 12 },
                    replacement: { punchInBeat: 0, punchOutBeat: 8 },
                    extra: true,
                },
            ]) {
                expect(validateUntyped(validateRestore, bad)).toBe(false);
            }

            const validInEntry = {
                action: { type: 'setPunchIn', payload: { beat: 6 } },
                inverseAction: {
                    type: 'restorePunchRegion',
                    payload: {
                        expected: { punchInBeat: 6, punchOutBeat: 12 },
                        replacement: { punchInBeat: 4, punchOutBeat: 12 },
                    },
                },
                redoAction: {
                    type: 'restorePunchRegion',
                    payload: {
                        expected: { punchInBeat: 4, punchOutBeat: 12 },
                        replacement: { punchInBeat: 6, punchOutBeat: 12 },
                    },
                },
            };
            expect(validateUntypedEntry(validateIn, validInEntry)).toBe(true);
            for (const bad of [
                { ...validInEntry, inverseAction: null },
                { ...validInEntry, redoAction: undefined },
                { ...validInEntry, action: { type: 'setPunchOut', payload: { beat: 6 } } },
                { ...validInEntry, action: { type: 'setPunchIn', payload: { beat: 6, extra: 1 } } },
                { ...validInEntry, action: { type: 'setPunchIn', payload: { beat: Number.POSITIVE_INFINITY } } },
                {
                    ...validInEntry,
                    inverseAction: {
                        type: 'restorePunchRegion',
                        payload: {
                            expected: { punchInBeat: 7, punchOutBeat: 12 },
                            replacement: { punchInBeat: 4, punchOutBeat: 12 },
                        },
                    },
                    redoAction: {
                        type: 'restorePunchRegion',
                        payload: {
                            expected: { punchInBeat: 4, punchOutBeat: 12 },
                            replacement: { punchInBeat: 7, punchOutBeat: 12 },
                        },
                    },
                },
            ]) {
                expect(validateUntypedEntry(validateIn, bad)).toBe(false);
            }

            const validOutEntry = {
                action: { type: 'setPunchOut', payload: { beat: 10 } },
                inverseAction: {
                    type: 'restorePunchRegion',
                    payload: {
                        expected: { punchInBeat: 4, punchOutBeat: 10 },
                        replacement: { punchInBeat: 4, punchOutBeat: 12 },
                    },
                },
                redoAction: {
                    type: 'restorePunchRegion',
                    payload: {
                        expected: { punchInBeat: 4, punchOutBeat: 12 },
                        replacement: { punchInBeat: 4, punchOutBeat: 10 },
                    },
                },
            };
            expect(validateUntypedEntry(validateOut, validOutEntry)).toBe(true);
            expect(validateUntypedEntry(validateOut, { ...validOutEntry, inverseAction: null })).toBe(false);
            expect(
                validateUntypedEntry(validateOut, {
                    ...validOutEntry,
                    redoAction: validOutEntry.inverseAction,
                })
            ).toBe(false);
        });

        it('rejects malformed restoreMasterGain and setMasterGain payloads/entries', () => {
            const transport = getTransportHandlers();
            const validateRestore = transport.restoreMasterGain.validateSessionActionArguments;
            const validateSet = transport.setMasterGain.validateSessionEntry;

            expect(validateRestore?.({ expectedPercent: 80, replacementPercent: 50 })).toBe(true);
            expect(validateRestore?.({ expectedPercent: MAX_MASTER_GAIN, replacementPercent: 0 })).toBe(true);

            for (const bad of [
                null,
                { expectedPercent: 50, replacementPercent: 50 },
                { expectedPercent: -1, replacementPercent: 50 },
                { expectedPercent: MAX_MASTER_GAIN + 1, replacementPercent: 50 },
                { expectedPercent: Number.NaN, replacementPercent: 50 },
                { expectedPercent: 80, replacementPercent: 50, extra: true },
                { expectedPercent: 80 },
            ]) {
                expect(validateUntyped(validateRestore, bad)).toBe(false);
            }

            const validSetEntry = {
                action: { type: 'setMasterGain', payload: { gain: 0.8, expectedPercent: 50 } },
                inverseAction: {
                    type: 'restoreMasterGain',
                    payload: { expectedPercent: 80, replacementPercent: 50 },
                },
                redoAction: {
                    type: 'restoreMasterGain',
                    payload: { expectedPercent: 50, replacementPercent: 80 },
                },
            };
            expect(validateUntypedEntry(validateSet, validSetEntry)).toBe(true);
            expect(
                validateUntypedEntry(validateSet, {
                    ...validSetEntry,
                    action: {
                        type: 'setMasterGain',
                        payload: { gain: 0.8, gainDb: undefined, deltaDb: undefined, expectedPercent: undefined },
                    },
                })
            ).toBe(true);
            expect(
                validateUntypedEntry(validateSet, {
                    ...validSetEntry,
                    action: { type: 'setMasterGain', payload: { gain: 0.8, expectedPercent: null } },
                })
            ).toBe(false);

            for (const bad of [
                { ...validSetEntry, inverseAction: null },
                { ...validSetEntry, redoAction: undefined },
                { ...validSetEntry, action: { type: 'setMasterGain', payload: { gain: 0.8, expectedPercent: 60 } } },
                { ...validSetEntry, action: { type: 'setMasterGain', payload: { gain: 0.8, gainDb: -1.9 } } },
                { ...validSetEntry, action: { type: 'setMasterGain', payload: { gain: 0.9 } } },
                { ...validSetEntry, action: { type: 'setMasterGain', payload: { gain: 0.8, extra: true } } },
                { ...validSetEntry, action: { type: 'setMasterGain', payload: {} } },
                {
                    ...validSetEntry,
                    redoAction: validSetEntry.inverseAction,
                },
            ]) {
                expect(validateUntypedEntry(validateSet, bad)).toBe(false);
            }
        });

        it('rejects malformed addAutomationPoint and removeAutomationPoint payloads/entries', () => {
            const automation = getAutomationHandlers();
            const validateAddEntry = automation.addAutomationPoint.validateSessionEntry;
            const validateRemoveArgs = automation.removeAutomationPoint.validateSessionActionArguments;
            const validateRemoveEntry = automation.removeAutomationPoint.validateSessionEntry;

            expect(validateRemoveArgs?.({ laneId: LANE_ID, pointIndex: 0 })).toBe(true);
            expect(validateRemoveArgs?.({ laneId: LANE_ID, pointIndex: 2, pointId: 'pt-1' })).toBe(true);
            expect(validateUntyped(validateRemoveArgs, { laneId: LANE_ID, pointIndex: 0, pointId: undefined })).toBe(
                true
            );
            expect(validateUntyped(validateRemoveArgs, { laneId: LANE_ID, pointIndex: 0, pointId: null })).toBe(false);
            for (const bad of [
                null,
                { laneId: '', pointIndex: 0 },
                { laneId: LANE_ID, pointIndex: -1 },
                { laneId: LANE_ID, pointIndex: 1.5 },
                { laneId: LANE_ID, pointIndex: 0, pointId: '' },
                { laneId: LANE_ID, pointIndex: 0, extra: true },
            ]) {
                expect(validateUntyped(validateRemoveArgs, bad)).toBe(false);
            }

            const validAdd = {
                action: {
                    type: 'addAutomationPoint',
                    payload: { laneId: LANE_ID, pointId: 'p1', beat: 2, value: 0.5 },
                },
                inverseAction: {
                    type: 'removeAutomationPoint',
                    payload: { laneId: LANE_ID, pointIndex: 0, pointId: 'p1' },
                },
            };
            expect(validateUntypedEntry(validateAddEntry, validAdd)).toBe(true);
            expect(
                validateUntypedEntry(validateAddEntry, {
                    ...validAdd,
                    action: {
                        type: 'addAutomationPoint',
                        payload: {
                            laneId: LANE_ID,
                            pointId: 'p1',
                            beat: 2,
                            value: 0.5,
                            valueDb: undefined,
                            curve: undefined,
                            cp1: undefined,
                        },
                    },
                })
            ).toBe(true);
            expect(
                validateUntypedEntry(validateAddEntry, {
                    ...validAdd,
                    action: {
                        type: 'addAutomationPoint',
                        payload: { laneId: LANE_ID, pointId: 'p1', beat: 2, value: 0.5, curve: null },
                    },
                })
            ).toBe(false);
            expect(validateUntypedEntry(validateAddEntry, { action: validAdd.action, inverseAction: null })).toBe(
                false
            );
            for (const bad of [
                { ...validAdd, redoAction: validAdd.action },
                {
                    ...validAdd,
                    action: {
                        type: 'addAutomationPoint',
                        payload: { laneId: LANE_ID, pointId: 'p1', beat: 2, value: 0.5, valueDb: -6 },
                    },
                },
                {
                    ...validAdd,
                    action: {
                        type: 'addAutomationPoint',
                        payload: { laneId: LANE_ID, pointId: 'p1', beat: -1, value: 0.5 },
                    },
                },
                {
                    ...validAdd,
                    action: { type: 'addAutomationPoint', payload: { laneId: LANE_ID, beat: 2, value: 0.5 } },
                },
                {
                    ...validAdd,
                    action: {
                        type: 'addAutomationPoint',
                        payload: { laneId: LANE_ID, pointId: 'p1', beat: 2, value: 0.5, curve: 'bad' },
                    },
                },
                {
                    ...validAdd,
                    action: {
                        type: 'addAutomationPoint',
                        payload: { laneId: LANE_ID, pointId: 'p1', beat: 2, value: 0.5, cp1: { x: 0, y: 0, z: 1 } },
                    },
                },
                {
                    ...validAdd,
                    inverseAction: {
                        type: 'removeAutomationPoint',
                        payload: { laneId: 'other-lane', pointIndex: 0, pointId: 'p1' },
                    },
                },
                {
                    ...validAdd,
                    inverseAction: {
                        type: 'removeAutomationPoint',
                        payload: { laneId: LANE_ID, pointIndex: 0, pointId: 'other-pt' },
                    },
                },
                {
                    ...validAdd,
                    inverseAction: {
                        type: 'removeAutomationPoint',
                        payload: { laneId: LANE_ID, pointIndex: 0, pointId: 'p1', expectedPoint: null },
                    },
                },
                {
                    ...validAdd,
                    inverseAction: {
                        type: 'removeAutomationPoint',
                        payload: {
                            laneId: LANE_ID,
                            pointIndex: 0,
                            pointId: 'p1',
                            expectedPoint: { id: 'p1', beat: 9, value: 0.5, curve: 'linear', tension: 0 },
                        },
                    },
                },
                {
                    ...validAdd,
                    inverseAction: {
                        type: 'removeAutomationPoint',
                        payload: {
                            laneId: LANE_ID,
                            pointIndex: 0,
                            pointId: 'p1',
                            expectedPoint: { id: 'p1', beat: 2, value: 0.99, curve: 'linear', tension: 0 },
                        },
                    },
                },
                {
                    ...validAdd,
                    inverseAction: {
                        type: 'removeAutomationPoint',
                        payload: {
                            laneId: LANE_ID,
                            pointIndex: 0,
                            pointId: 'p1',
                            expectedPoint: { id: 'p1', beat: 2, value: 0.5, curve: 'step', tension: 0 },
                        },
                    },
                },
                {
                    ...validAdd,
                    inverseAction: {
                        type: 'removeAutomationPoint',
                        payload: {
                            laneId: LANE_ID,
                            pointIndex: 0,
                            pointId: 'p1',
                            expectedPoint: { id: 'p1', beat: 2, value: 0.5, curve: 'linear', tension: 0.4 },
                        },
                    },
                },
                {
                    ...validAdd,
                    inverseAction: {
                        type: 'removeAutomationPoint',
                        payload: {
                            laneId: LANE_ID,
                            pointIndex: 0,
                            pointId: 'p1',
                            expectedPoint: {
                                id: 'p1',
                                beat: 2,
                                value: 0.5,
                                curve: 'linear',
                                tension: 0,
                                cp1: { x: 0.2, y: 0.3 },
                            },
                        },
                    },
                },
                {
                    ...validAdd,
                    inverseAction: {
                        type: 'removeAutomationPoint',
                        payload: {
                            laneId: LANE_ID,
                            pointIndex: 0,
                            pointId: 'p1',
                            expectedPoint: { id: 'other-id', beat: 2, value: 0.5, curve: 'linear', tension: 0 },
                        },
                    },
                },
            ]) {
                expect(validateUntypedEntry(validateAddEntry, bad)).toBe(false);
            }
            expect(
                validateUntypedEntry(validateAddEntry, {
                    ...validAdd,
                    inverseAction: {
                        type: 'removeAutomationPoint',
                        payload: {
                            laneId: LANE_ID,
                            pointIndex: 0,
                            pointId: 'p1',
                            expectedPoint: { id: 'p1', beat: 2, value: 0.5, curve: 'linear', tension: 0 },
                        },
                    },
                })
            ).toBe(true);

            const validRemoveUnlinked = {
                action: { type: 'removeAutomationPoint', payload: { laneId: LANE_ID, pointIndex: 0, pointId: 'p1' } },
                inverseAction: {
                    type: 'addAutomationPoint',
                    payload: { laneId: LANE_ID, pointId: 'p1', beat: 2, value: 0.5, curve: 'linear', tension: 0 },
                },
            };
            expect(validateUntypedEntry(validateRemoveEntry, validRemoveUnlinked)).toBe(true);
            expect(
                validateUntypedEntry(validateRemoveEntry, {
                    ...validRemoveUnlinked,
                    action: {
                        ...validRemoveUnlinked.action,
                        payload: {
                            ...validRemoveUnlinked.action.payload,
                            expectedPoint: { id: 'p1', beat: 2, value: 0.5, curve: 'linear', tension: 0 },
                        },
                    },
                })
            ).toBe(true);
            expect(
                validateUntypedEntry(validateRemoveEntry, {
                    ...validRemoveUnlinked,
                    action: {
                        ...validRemoveUnlinked.action,
                        payload: {
                            ...validRemoveUnlinked.action.payload,
                            expectedPoint: { id: 'p1', beat: 2, value: 0.99, curve: 'linear', tension: 0 },
                        },
                    },
                })
            ).toBe(false);
            expect(
                validateUntypedEntry(validateRemoveEntry, {
                    ...validRemoveUnlinked,
                    action: {
                        ...validRemoveUnlinked.action,
                        payload: {
                            ...validRemoveUnlinked.action.payload,
                            expectedPoint: { id: 'p1', beat: 2, value: 0.5, curve: 'step', tension: 0 },
                        },
                    },
                })
            ).toBe(false);
            expect(
                validateUntypedEntry(validateRemoveEntry, {
                    ...validRemoveUnlinked,
                    action: {
                        ...validRemoveUnlinked.action,
                        payload: {
                            ...validRemoveUnlinked.action.payload,
                            expectedPoint: { id: 'p1', beat: 2, value: 0.5, curve: 'linear', tension: 0.3 },
                        },
                    },
                })
            ).toBe(false);
            expect(
                validateUntypedEntry(validateRemoveEntry, {
                    ...validRemoveUnlinked,
                    action: {
                        ...validRemoveUnlinked.action,
                        payload: {
                            ...validRemoveUnlinked.action.payload,
                            expectedPoint: {
                                id: 'p1',
                                beat: 2,
                                value: 0.5,
                                curve: 'linear',
                                tension: 0,
                                cp1: { x: 0.1, y: 0.2 },
                            },
                        },
                    },
                })
            ).toBe(false);
            expect(
                validateUntypedEntry(validateRemoveEntry, {
                    action: validRemoveUnlinked.action,
                    inverseAction: null,
                })
            ).toBe(true);
            expect(
                validateUntypedEntry(validateRemoveEntry, {
                    action: { type: 'removeAutomationPoint', payload: { laneId: LANE_ID, pointIndex: 0 } },
                    inverseAction: null,
                })
            ).toBe(true);
            expect(
                validateUntypedEntry(validateRemoveEntry, {
                    action: validRemoveUnlinked.action,
                    inverseAction: null,
                    redoAction: validRemoveUnlinked.action,
                })
            ).toBe(false);
            for (const bad of [
                { ...validRemoveUnlinked, redoAction: validRemoveUnlinked.action },
                {
                    ...validRemoveUnlinked,
                    inverseAction: {
                        type: 'addAutomationPoint',
                        payload: { laneId: LANE_ID, pointId: 'p1', beat: 2, valueDb: -6 },
                    },
                },
                {
                    ...validRemoveUnlinked,
                    inverseAction: {
                        type: 'addAutomationPoint',
                        payload: { laneId: LANE_ID, pointId: 'p1', beat: 2, value: 0.5, tension: 0 },
                    },
                },
                {
                    ...validRemoveUnlinked,
                    inverseAction: {
                        type: 'addAutomationPoint',
                        payload: { laneId: LANE_ID, pointId: 'p1', beat: 2, value: 0.5, curve: 'linear' },
                    },
                },
                {
                    ...validRemoveUnlinked,
                    inverseAction: {
                        type: 'addAutomationPoint',
                        payload: { laneId: 'other-lane', pointId: 'p1', beat: 2, value: 0.5 },
                    },
                },
                {
                    ...validRemoveUnlinked,
                    inverseAction: {
                        type: 'addAutomationPoint',
                        payload: { laneId: LANE_ID, pointId: 'other-pt', beat: 2, value: 0.5 },
                    },
                },
            ]) {
                expect(validateUntypedEntry(validateRemoveEntry, bad)).toBe(false);
            }

            const presenceContract = getInternalUndoSessionReplayContracts().find(
                (contract) => contract.actionType === 'restoreAutomationPointPresence'
            );
            const pt = { id: 'f1', beat: 4, value: 0.25, curve: 'linear', tension: 0 };
            const peerPt = { id: 'f2', beat: 4, value: 0.6, curve: 'linear', tension: 0 };
            const owner = { trackId: TRACK_ID, parameterId: 'pan', linkedLaneId: LANE_ID };
            const validPresencePayload = {
                laneId: FOLLOWER_LANE_ID,
                owner,
                point: pt,
                equalBeatIndex: 0,
                expectedEqualBeatPoints: [],
                expectedPresence: 'absent',
                replacementPresence: 'present',
            };
            expect(presenceContract?.validateArguments(validPresencePayload)).toBe(true);
            for (const badPayload of [
                { ...validPresencePayload, laneId: '' },
                { ...validPresencePayload, owner: { ...owner, trackId: '' } },
                { ...validPresencePayload, owner: { ...owner, parameterId: '' } },
                { ...validPresencePayload, owner: { ...owner, linkedLaneId: '' } },
                { ...validPresencePayload, owner: { ...owner, clipId: '' } },
                { ...validPresencePayload, equalBeatIndex: 1 },
                { ...validPresencePayload, expectedEqualBeatPoints: [pt] },
                { ...validPresencePayload, expectedEqualBeatPoints: [peerPt, peerPt] },
            ]) {
                expect(presenceContract?.validateArguments(badPayload)).toBe(false);
            }

            const validRemoveFollower = {
                action: {
                    type: 'removeAutomationPoint',
                    payload: { laneId: FOLLOWER_LANE_ID, pointIndex: 0, pointId: 'f1' },
                },
                inverseAction: {
                    type: 'restoreAutomationPointPresence',
                    payload: validPresencePayload,
                },
                redoAction: {
                    type: 'restoreAutomationPointPresence',
                    payload: {
                        ...validPresencePayload,
                        expectedPresence: 'present',
                        replacementPresence: 'absent',
                    },
                },
            };
            expect(validateUntypedEntry(validateRemoveEntry, validRemoveFollower)).toBe(true);
            expect(
                validateUntypedEntry(validateRemoveEntry, {
                    ...validRemoveFollower,
                    action: {
                        ...validRemoveFollower.action,
                        payload: { ...validRemoveFollower.action.payload, expectedPoint: pt },
                    },
                })
            ).toBe(true);
            expect(
                validateUntypedEntry(validateRemoveEntry, {
                    ...validRemoveFollower,
                    action: {
                        ...validRemoveFollower.action,
                        payload: { ...validRemoveFollower.action.payload, expectedPoint: { ...pt, value: 0.99 } },
                    },
                })
            ).toBe(false);
            for (const bad of [
                { ...validRemoveFollower, redoAction: undefined },
                {
                    ...validRemoveFollower,
                    inverseAction: {
                        ...validRemoveFollower.inverseAction,
                        payload: { ...validPresencePayload, laneId: 'other-lane' },
                    },
                },
                {
                    ...validRemoveFollower,
                    redoAction: {
                        ...validRemoveFollower.redoAction,
                        payload: { ...validRemoveFollower.redoAction.payload, laneId: 'other-lane' },
                    },
                },
                {
                    ...validRemoveFollower,
                    inverseAction: {
                        ...validRemoveFollower.inverseAction,
                        payload: {
                            ...validPresencePayload,
                            expectedPresence: 'present',
                            replacementPresence: 'absent',
                        },
                    },
                },
                {
                    ...validRemoveFollower,
                    redoAction: {
                        ...validRemoveFollower.redoAction,
                        payload: {
                            ...validRemoveFollower.redoAction.payload,
                            expectedPresence: 'absent',
                            replacementPresence: 'present',
                        },
                    },
                },
                {
                    ...validRemoveFollower,
                    redoAction: {
                        ...validRemoveFollower.redoAction,
                        payload: { ...validRemoveFollower.redoAction.payload, point: { ...pt, value: 0.9 } },
                    },
                },
                {
                    ...validRemoveFollower,
                    redoAction: {
                        ...validRemoveFollower.redoAction,
                        payload: { ...validRemoveFollower.redoAction.payload, expectedEqualBeatPoints: [peerPt] },
                    },
                },
                {
                    ...validRemoveFollower,
                    redoAction: {
                        ...validRemoveFollower.redoAction,
                        payload: { ...validRemoveFollower.redoAction.payload, equalBeatIndex: 1 },
                    },
                },
                {
                    ...validRemoveFollower,
                    redoAction: {
                        ...validRemoveFollower.redoAction,
                        payload: {
                            ...validRemoveFollower.redoAction.payload,
                            owner: { ...owner, linkedLaneId: 'other-source' },
                        },
                    },
                },
                {
                    ...validRemoveFollower,
                    action: {
                        type: 'removeAutomationPoint',
                        payload: { laneId: FOLLOWER_LANE_ID, pointIndex: 0, pointId: 'wrong-id' },
                    },
                },
            ]) {
                expect(validateUntypedEntry(validateRemoveEntry, bad)).toBe(false);
            }
        });

        it('rejects malformed removeRenderedProjectSections and renderProjectSections payloads/entries', () => {
            const audioRendering = getAudioRenderingHandlers();
            const validateRemove = audioRendering.removeRenderedProjectSections.validateSessionActionArguments;
            const validateRender = audioRendering.renderProjectSections.validateSessionEntry;
            const job = createRenderJob();

            expect(validateRemove?.({ sectionIds: [job.sectionId], jobs: [job] })).toBe(true);
            for (const bad of [
                null,
                { sectionIds: [], jobs: [] },
                { sectionIds: [job.sectionId], jobs: [job], extra: true },
                { sectionIds: ['other-section'], jobs: [job] },
                { sectionIds: [job.sectionId, job.sectionId], jobs: [job, job] },
                { sectionIds: [job.sectionId], jobs: [{ ...job, sampleRate: 4_000 }] },
                { sectionIds: [job.sectionId], jobs: [{ ...job, sampleRate: 200_000 }] },
                { sectionIds: [job.sectionId], jobs: [{ ...job, sampleRate: 44_100.5 }] },
                { sectionIds: [job.sectionId], jobs: [{ ...job, tailSeconds: -0.1 }] },
                { sectionIds: [job.sectionId], jobs: [{ ...job, endBeat: job.startBeat }] },
                { sectionIds: [job.sectionId], jobs: [{ ...job, extra: true }] },
            ]) {
                expect(validateUntyped(validateRemove, bad)).toBe(false);
            }

            const validEntry = {
                action: { type: 'renderProjectSections', payload: { sectionIds: [job.sectionId], jobs: [job] } },
                inverseAction: {
                    type: 'removeRenderedProjectSections',
                    payload: { sectionIds: [job.sectionId], jobs: [job] },
                },
            };
            expect(validateUntypedEntry(validateRender, validEntry)).toBe(true);
            for (const bad of [
                { ...validEntry, inverseAction: null },
                { ...validEntry, redoAction: validEntry.action },
                {
                    ...validEntry,
                    inverseAction: {
                        type: 'removeRenderedProjectSections',
                        payload: { sectionIds: [job.sectionId], jobs: [{ ...job, tailSeconds: 2 }] },
                    },
                },
                {
                    ...validEntry,
                    action: { type: 'renderProjectSections', payload: { sectionIds: [job.sectionId] } },
                },
            ]) {
                expect(validateUntypedEntry(validateRender, bad)).toBe(false);
            }
        });

        it('rejects malformed deleteDrumPreviewBranches and createDrumPreviewBranches payloads/entries', () => {
            const action = primeDrumPreviewFixture();
            const handlers = getDrumPreviewBranchHandlers({ canMutateBranchMetadata: () => true });
            const described = handlers.createDrumPreviewBranches.describe(action);
            const validateDelete = handlers.deleteDrumPreviewBranches.validateSessionActionArguments;
            const validateCreate = handlers.createDrumPreviewBranches.validateSessionEntry;

            expect(validateDelete?.(described.inverseAction?.payload)).toBe(true);
            const validDeletePayload = described.inverseAction!.payload as {
                ownerId: string;
                expectedSourceBranchId: string;
                branches: { branchId: string; branchName: string; rootDocId: string; expectedHeads: string[] }[];
            };
            for (const bad of [
                null,
                { ...validDeletePayload, extra: true },
                { ...validDeletePayload, branches: validDeletePayload.branches.slice(0, 2) },
                {
                    ...validDeletePayload,
                    branches: validDeletePayload.branches.map((branch, index) =>
                        index === 0 ? { ...branch, expectedHeads: [] } : branch
                    ),
                },
                {
                    ...validDeletePayload,
                    branches: validDeletePayload.branches.map((branch, index) =>
                        index === 0 ? { ...branch, expectedHeads: ['z', 'a'] } : branch
                    ),
                },
                {
                    ...validDeletePayload,
                    branches: validDeletePayload.branches.map((branch, index) =>
                        index === 0 ? { ...branch, extra: true } : branch
                    ),
                },
            ]) {
                expect(validateUntyped(validateDelete, bad)).toBe(false);
            }

            const validEntry = {
                action,
                inverseAction: described.inverseAction ?? null,
                redoAction: described.redoAction,
            };
            expect(validateUntypedEntry(validateCreate, validEntry)).toBe(true);
            const duplicateActorBranchId = EXPECTED_BRANCH_IDS[0].replaceAll('-', '');
            const duplicateActorCandidates = action.payload.candidates.map((candidate, index) => {
                if (index === 1) {
                    return {
                        ...candidate,
                        branchId: duplicateActorBranchId,
                        rootDocId: `branch_${duplicateActorBranchId}`,
                    };
                }
                return candidate;
            });
            const duplicateActorAction = {
                ...action,
                payload: { ...action.payload, candidates: duplicateActorCandidates },
            };
            for (const bad of [
                { ...validEntry, inverseAction: null },
                { ...validEntry, redoAction: undefined },
                {
                    ...validEntry,
                    action: { type: 'createDrumPreviewBranches', payload: null },
                },
                {
                    ...validEntry,
                    redoAction: {
                        ...action,
                        payload: { ...action.payload, sectionName: 'Changed' },
                    },
                },
                {
                    ...validEntry,
                    inverseAction: {
                        type: 'deleteDrumPreviewBranches',
                        payload: { ...validDeletePayload, ownerId: 'other-owner' },
                    },
                },
                {
                    ...validEntry,
                    inverseAction: {
                        type: 'deleteDrumPreviewBranches',
                        payload: { ...validDeletePayload, expectedSourceBranchId: 'other-branch' },
                    },
                },
                {
                    ...validEntry,
                    inverseAction: {
                        type: 'deleteDrumPreviewBranches',
                        payload: {
                            ...validDeletePayload,
                            branches: validDeletePayload.branches.map((branch, index) =>
                                index === 0 ? { ...branch, branchId: '00000000-0000-0000-0000-000000000099' } : branch
                            ),
                        },
                    },
                },
                {
                    ...validEntry,
                    action: { ...action, payload: { ...action.payload, candidateCount: 2 } },
                    redoAction: { ...action, payload: { ...action.payload, candidateCount: 2 } },
                },
                {
                    ...validEntry,
                    action: { ...action, payload: { ...action.payload, varyingRoles: ['kick', 'snare'] } },
                    redoAction: { ...action, payload: { ...action.payload, varyingRoles: ['kick', 'snare'] } },
                },
                {
                    ...validEntry,
                    action: duplicateActorAction,
                    redoAction: duplicateActorAction,
                },
                {
                    ...validEntry,
                    inverseAction: {
                        type: 'deleteDrumPreviewBranches',
                        payload: {
                            ...validDeletePayload,
                            branches: validDeletePayload.branches.map((branch, index) =>
                                index === 0 ? { ...branch, rootDocId: 'branch_wrong' } : branch
                            ),
                        },
                    },
                },
            ]) {
                expect(validateUntypedEntry(validateCreate, bad)).toBe(false);
            }
        });
    });
});
