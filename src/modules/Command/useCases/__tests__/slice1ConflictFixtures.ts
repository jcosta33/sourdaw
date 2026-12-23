import { expect } from 'vitest';

import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, markerStore, scratchPadStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import { createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { agentSectionRenderArtifactStore } from '#/modules/AudioRendering/stores';
import { midiLearnStore } from '#/modules/ControlSurface/stores';
import { branchStore, MAIN_BRANCH_ID } from '#/modules/CrdtDocument/stores';
import {
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
} from '#/modules/CrdtDocument/useCases';
import { cvGateStore, defaultCvGateState } from '#/modules/CvGate/stores';
import { audioWarpStore, DEFAULT_WARP_SETTINGS } from '#/modules/ElasticAudio/stores';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { clapAuxReturnStore } from '#/modules/Routing/stores';
import { FADER_MAX_GAIN } from '#/utils/audioLevelLaw';
import { type AppAction } from '#/utils/handlerContract';

import { getCommandHandler } from '../getCommandHandler';

export type Slice1DivergedFixture = {
    readonly title: string;
    readonly actionType: string;
    readonly divergedAction?: AppAction;
    readonly createDivergedAction?: () => AppAction | Promise<AppAction>;
    readonly reason?: string;
    readonly verifyRefusalNonEffects?: () => void;
    readonly cleanup?: () => void;
};

function makeTuning(name: string, base: number) {
    return {
        name,
        frequencies: Array.from({ length: 128 }, (_, index) => base * 2 ** ((index - 69) / 12)),
    };
}

function makeGrandBouleChunk(morphPosition: number) {
    return {
        version: 1,
        data: {
            modelA: 'balanced-grand',
            modelB: 'clear-grand',
            morphPosition,
            layerBalance: 0,
            enabled: true,
            temperament: 0,
            hammerHardness: 0,
            velocityCurve: 1,
            stereoWidth: 0.6,
            toneTilt: 0,
        },
    };
}

function makeSectionRenderArtifact() {
    return {
        jobId: 'job-conflict',
        sectionId: 'section-a',
        sectionName: 'Verse',
        startBeat: 0,
        endBeat: 16,
        sampleRate: 44_100,
        tailSeconds: 0,
        owner: 'agent-section-render' as const,
        retention: 'session' as const,
        renderedAt: Date.now(),
        durationSeconds: 8,
        frameCount: 352_800,
        channelCount: 2,
        byteSize: 2_822_400,
        contentAddress: 'sha256:conflict',
        warnings: [],
        buffer: {} as AudioBuffer,
    };
}

function createGrandBouleFixture(): Slice1DivergedFixture {
    type Root = { tracks: { tracks: Track[] } };
    const peerChunk = makeGrandBouleChunk(0.25);
    const nextChunk = makeGrandBouleChunk(0.75);
    return {
        title: 'setGrandBouleDeviceState refuses after the admitted raw device chunk diverges',
        actionType: 'setGrandBouleDeviceState',
        createDivergedAction: () => {
            flushAutomergeStorageWrites();
            configureAutomergeStoragePort(null);
            removeCrdtDoc('root');
            createCrdtDoc('root');
            registerCrdtStorageRuntime();
            const track = createTrack({
                id: 'grand-owner',
                name: 'Grand Boule',
                kind: 'midi',
                withoutDefaultDevice: true,
            });
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [
                    {
                        ...track,
                        devices: [
                            {
                                id: 'grand-conflict',
                                name: 'Grand Boule',
                                type: 'grand-boule',
                                bypassed: false,
                                parameterValues: {},
                            },
                        ],
                    },
                ],
            });
            flushAutomergeStorageWrites();
            const action: AppAction = {
                type: 'setGrandBouleDeviceState',
                payload: {
                    trackId: 'grand-owner',
                    deviceId: 'grand-conflict',
                    before: null,
                    after: nextChunk,
                },
            };
            const handler = getCommandHandler(action);
            expect(handler?.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(true);
            mutateCrdtDoc<Root>({
                id: 'root',
                changeFn: (document) => {
                    document.tracks.tracks[0]!.devices[0]!.deviceState = peerChunk;
                },
            });
            trackStore.hydrate();
            return action;
        },
        verifyRefusalNonEffects: () => {
            expect(getCrdtDoc<Root>('root')?.tracks.tracks[0]?.devices[0]?.deviceState).toEqual(peerChunk);
        },
    };
}

function createMidiLearnFixture(): Slice1DivergedFixture {
    const liveMapping = {
        id: 'm-live',
        channel: 0,
        cc: 7,
        targetType: 'trackGain' as const,
        trackId: 'track-live',
        minValue: 0,
        maxValue: FADER_MAX_GAIN,
        scaleMode: 'log' as const,
    };
    const previousState = () => midiLearnStore.value;
    let saved: ReturnType<typeof previousState> = null;
    return {
        title: 'restoreMidiLearnMappings refuses when live mappings drifted from expected',
        actionType: 'restoreMidiLearnMappings',
        createDivergedAction: () => {
            saved = structuredClone(midiLearnStore.value);
            midiLearnStore.set({
                mappingsSchemaVersion: 1,
                mappings: [liveMapping],
                isLearning: false,
                learningTarget: null,
            });
            return {
                type: 'restoreMidiLearnMappings',
                payload: { expected: { mappings: [] }, replacement: { mappings: [] } },
            };
        },
        verifyRefusalNonEffects: () => {
            expect(midiLearnStore.value?.mappings).toEqual([liveMapping]);
        },
        cleanup: () => {
            if (saved) {
                midiLearnStore.set(saved);
            }
            saved = null;
        },
    };
}

function createProductionBriefFixture(): Slice1DivergedFixture {
    let saved: typeof projectStore.value = null;
    return {
        title: 'setProductionBrief refuses when expectedRevision diverges from live brief revision',
        actionType: 'setProductionBrief',
        createDivergedAction: () => {
            saved = structuredClone(projectStore.value);
            const liveProject = {
                ...defaultProjectStoreState,
                createdAt: 100,
                updatedAt: 100,
                loading: false,
                productionBrief: {
                    ...defaultProjectStoreState.productionBrief,
                    revision: 2,
                },
            };
            projectStore.set(liveProject);
            return {
                type: 'setProductionBrief',
                payload: {
                    expectedRevision: 1,
                    brief: { ...liveProject.productionBrief, revision: 2 },
                },
            };
        },
        verifyRefusalNonEffects: () => {
            expect(projectStore.value?.productionBrief.revision).toBe(2);
        },
        cleanup: () => {
            if (saved) {
                projectStore.set(saved);
            }
            saved = null;
        },
    };
}

function createProjectTuningFixture(): Slice1DivergedFixture {
    const liveTuning = makeTuning('Equal Temperament', 440);
    const expectedTuning = makeTuning('Just', 432);
    const nextTuning = makeTuning('Meantone', 415);
    let saved: typeof projectStore.value = null;
    return {
        title: 'setProjectTuning refuses when expectedTuning diverges from live tuning',
        actionType: 'setProjectTuning',
        createDivergedAction: () => {
            saved = structuredClone(projectStore.value);
            projectStore.set({
                ...defaultProjectStoreState,
                createdAt: 100,
                updatedAt: 100,
                loading: false,
                tuning: liveTuning,
            });
            return {
                type: 'setProjectTuning',
                payload: { tuning: nextTuning, expectedTuning },
            };
        },
        verifyRefusalNonEffects: () => {
            expect(projectStore.value?.tuning).toEqual(liveTuning);
        },
        cleanup: () => {
            if (saved) {
                projectStore.set(saved);
            }
            saved = null;
        },
    };
}

function createClapAuxReturnFixture(): Slice1DivergedFixture {
    const liveRoute = {
        sourceTrackId: 'track-a',
        deviceId: 'clap-a',
        pluginId: 'plugin-a',
        direction: 'output' as const,
        portId: 1,
        busId: 'bus-a',
    };
    const peerRoute = { ...liveRoute, portId: 2 };
    let saved: typeof clapAuxReturnStore.value = null;
    return {
        title: 'setClapAuxReturn refuses when expectedRoute diverges from live return route',
        actionType: 'setClapAuxReturn',
        reason: 'The selected CLAP auxiliary return changed.',
        createDivergedAction: () => {
            saved = structuredClone(clapAuxReturnStore.value);
            clapAuxReturnStore.set({ routesByBusId: { 'bus-a': liveRoute } });
            return {
                type: 'setClapAuxReturn',
                payload: { route: null, expectedRoute: peerRoute },
            };
        },
        verifyRefusalNonEffects: () => {
            expect(clapAuxReturnStore.value?.routesByBusId).toEqual({ 'bus-a': liveRoute });
        },
        cleanup: () => {
            if (saved) {
                clapAuxReturnStore.set(saved);
            }
            saved = null;
        },
    };
}

function createDrumPreviewBranchFixture(
    actionType: 'createDrumPreviewBranches' | 'deleteDrumPreviewBranches'
): Slice1DivergedFixture {
    let saved: typeof branchStore.value = null;
    const candidateIds = [
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000002',
        '00000000-0000-4000-8000-000000000003',
    ] as const;
    return {
        title: `${actionType} refuses when expectedSourceBranchId diverges from the active branch`,
        actionType,
        createDivergedAction: () => {
            registerProjectSlotProjections();
            saved = structuredClone(branchStore.value);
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
            if (actionType === 'deleteDrumPreviewBranches') {
                return {
                    type: 'deleteDrumPreviewBranches',
                    payload: {
                        ownerId: 'owner-1',
                        expectedSourceBranchId: 'other-branch',
                        branches: candidateIds.map((branchId, index) => ({
                            branchId,
                            branchName: `Candidate ${String(index + 1)}`,
                            rootDocId: `branch_${branchId}`,
                            expectedHeads: ['deadbeef'],
                        })),
                    },
                };
            }
            return {
                type: 'createDrumPreviewBranches',
                payload: {
                    ownerId: 'owner-1',
                    expectedSourceBranchId: 'other-branch',
                    expectedBranchState: { activeBranchId: 'other-branch', branchIds: ['other-branch'] },
                    expectedDocuments: [{ docId: 'root', heads: ['deadbeef'] }],
                    sectionId: 'section-1',
                    sectionName: 'Chorus',
                    sectionStartBeat: 0,
                    sectionEndBeat: 16,
                    createdAt: 100,
                    candidates: [
                        {
                            branchId: candidateIds[0],
                            rootDocId: `branch_${candidateIds[0]}`,
                            recipe: 'ghost-note-pocket',
                            branchName: 'Drum Candidate 1 — Ghost-note Pocket',
                        },
                        {
                            branchId: candidateIds[1],
                            rootDocId: `branch_${candidateIds[1]}`,
                            recipe: 'half-time-space',
                            branchName: 'Drum Candidate 2 — Half-time Space',
                        },
                        {
                            branchId: candidateIds[2],
                            rootDocId: `branch_${candidateIds[2]}`,
                            recipe: 'syncopated-hats',
                            branchName: 'Drum Candidate 3 — Syncopated Hats',
                        },
                    ],
                },
            };
        },
        verifyRefusalNonEffects: () => {
            expect(branchStore.value?.activeBranchId).toBe(MAIN_BRANCH_ID);
            expect(branchStore.value?.branches).toHaveLength(1);
        },
        cleanup: () => {
            if (saved) {
                branchStore.set(saved);
            }
            saved = null;
        },
    };
}

function createAudioRenderingFixture(
    actionType: 'renderProjectSections' | 'removeRenderedProjectSections'
): Slice1DivergedFixture {
    const existing = makeSectionRenderArtifact();
    let saved: typeof agentSectionRenderArtifactStore.value = null;
    const conflictingJob = {
        jobId: existing.jobId,
        sectionId: existing.sectionId,
        sectionName: 'Diverged Name',
        startBeat: existing.startBeat,
        endBeat: existing.endBeat,
        sampleRate: existing.sampleRate,
        tailSeconds: existing.tailSeconds,
    };
    return {
        title: `${actionType} refuses when a live render artifact conflicts with the recorded job`,
        actionType,
        createDivergedAction: () => {
            saved = structuredClone(agentSectionRenderArtifactStore.value);
            agentSectionRenderArtifactStore.set({ artifacts: [existing] });
            return {
                type: actionType,
                payload: { sectionIds: [conflictingJob.sectionId], jobs: [conflictingJob] },
            };
        },
        verifyRefusalNonEffects: () => {
            expect(agentSectionRenderArtifactStore.value?.artifacts).toEqual([existing]);
        },
        cleanup: () => {
            if (saved) {
                agentSectionRenderArtifactStore.set(saved);
            }
            saved = null;
        },
    };
}

function createScratchPadFixture(): Slice1DivergedFixture {
    const livePad = [{ id: 'pad-live', startBeat: 0, endBeat: 4, name: 'Pad A', color: '#111111', order: 0 }];
    let savedPad: typeof scratchPadStore.value = null;
    let savedMarkers: typeof markerStore.value = null;
    return {
        title: 'restoreScratchPadState refuses when live pad sections diverged from expectedSections',
        actionType: 'restoreScratchPadState',
        createDivergedAction: () => {
            savedPad = structuredClone(scratchPadStore.value);
            savedMarkers = structuredClone(markerStore.value);
            scratchPadStore.set({ sections: livePad });
            return {
                type: 'restoreScratchPadState',
                payload: {
                    expectedSections: [],
                    replacementSections: [],
                    expectedMarkerSections: [],
                    replacementMarkerSections: [],
                },
            };
        },
        verifyRefusalNonEffects: () => {
            expect(scratchPadStore.value?.sections).toEqual(livePad);
        },
        cleanup: () => {
            if (savedPad) {
                scratchPadStore.set(savedPad);
            }
            if (savedMarkers) {
                markerStore.set(savedMarkers);
            }
            savedPad = null;
            savedMarkers = null;
        },
    };
}

function createCvGateFixture(actionType: 'addCvOutput' | 'removeCvOutput'): Slice1DivergedFixture {
    const liveOutput = {
        id: 'cv-live',
        name: 'Gate Live',
        outputChannel: 2,
        type: 'gate' as const,
        minVoltage: 0,
        maxVoltage: 5,
        value: 0,
        active: true,
    };
    let saved: typeof cvGateStore.value = null;
    return {
        title:
            actionType === 'addCvOutput'
                ? 'addCvOutput refuses a guarded redo when a collaborator occupies the channel'
                : 'removeCvOutput refuses when expectedOutput diverges from the live output',
        actionType,
        createDivergedAction: () => {
            saved = structuredClone(cvGateStore.value);
            cvGateStore.set({ ...defaultCvGateState, outputs: [liveOutput] });
            if (actionType === 'addCvOutput') {
                return {
                    type: 'addCvOutput',
                    payload: {
                        name: 'Gate Redo',
                        channel: 2,
                        type: 'gate',
                        outputId: 'cv-redo',
                        expectedChannelFree: true,
                    },
                };
            }
            return {
                type: 'removeCvOutput',
                payload: {
                    outputId: liveOutput.id,
                    expectedOutput: {
                        name: 'Different Name',
                        outputChannel: liveOutput.outputChannel,
                        type: liveOutput.type,
                        minVoltage: liveOutput.minVoltage,
                        maxVoltage: liveOutput.maxVoltage,
                        value: liveOutput.value,
                        active: liveOutput.active,
                    },
                },
            };
        },
        verifyRefusalNonEffects: () => {
            expect(cvGateStore.value?.outputs).toEqual([liveOutput]);
        },
        cleanup: () => {
            if (saved) {
                cvGateStore.set(saved);
            }
            saved = null;
        },
    };
}

function createWarpFixture(actionType: 'setWarpAlgorithm' | 'setWarpPitchShift'): Slice1DivergedFixture {
    let saved: typeof audioWarpStore.value = null;
    return {
        title: `${actionType} refuses when the expected value diverges from live warp settings`,
        actionType,
        createDivergedAction: () => {
            const current = audioWarpStore.value;
            if (current) {
                saved = { ...current, clipSettings: new Map(current.clipSettings) };
            } else {
                saved = null;
            }
            audioWarpStore.set({
                clipSettings: new Map([
                    ['clip-live', { ...DEFAULT_WARP_SETTINGS, algorithm: 'repitch', pitchShiftSemitones: 0 }],
                ]),
                defaultAlgorithm: 'repitch',
                globalPitchShift: 0,
            });
            if (actionType === 'setWarpAlgorithm') {
                return {
                    type: 'setWarpAlgorithm',
                    payload: { clipId: 'clip-live', algorithm: 'wsola', expectedAlgorithm: 'phase-vocoder' },
                };
            }
            return {
                type: 'setWarpPitchShift',
                payload: { clipId: 'clip-live', semitones: 5, expectedSemitones: -3 },
            };
        },
        verifyRefusalNonEffects: () => {
            const settings = audioWarpStore.value?.clipSettings.get('clip-live');
            expect(settings?.algorithm).toBe('repitch');
            expect(settings?.pitchShiftSemitones).toBe(0);
        },
        cleanup: () => {
            if (saved) {
                audioWarpStore.set(saved);
            }
            saved = null;
        },
    };
}

export const SLICE_1_CONFLICT_FIXTURES: readonly Slice1DivergedFixture[] = [
    createGrandBouleFixture(),
    createMidiLearnFixture(),
    createProductionBriefFixture(),
    createProjectTuningFixture(),
    createClapAuxReturnFixture(),
    createDrumPreviewBranchFixture('createDrumPreviewBranches'),
    createDrumPreviewBranchFixture('deleteDrumPreviewBranches'),
    createAudioRenderingFixture('renderProjectSections'),
    createAudioRenderingFixture('removeRenderedProjectSections'),
    createScratchPadFixture(),
    createCvGateFixture('addCvOutput'),
    createCvGateFixture('removeCvOutput'),
    createWarpFixture('setWarpAlgorithm'),
    createWarpFixture('setWarpPitchShift'),
];
