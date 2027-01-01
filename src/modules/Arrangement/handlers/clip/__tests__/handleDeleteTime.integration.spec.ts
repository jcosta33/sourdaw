import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
import { automationStore } from '#/modules/Automation/stores';
import {
    getAutomationHandlers,
    isValidAutomationTimeStateRestorePlan,
    prepareAutomationTimeOperation,
    prepareAutomationTimeStateRestore,
} from '#/modules/Automation/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore as undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    executeUserAppAction,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
    registerProductionCommandHandlers,
    isExecutableAppActionType,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    replaceCrdtDocInLineage,
    setupProjectionBridge,
    getDrumPreviewBranchHandlers,
} from '#/modules/CrdtDocument/useCases';
import { defaultMidiStoreState, midiStore } from '#/modules/MIDI/stores';
import {
    getChordTrackHandlers,
    getMidiGrooveHandlers,
    getMidiNoteTransformHandlers,
    isValidMidiTimeStateRestorePlan,
    prepareMidiGlobalTimeTransaction,
    prepareMidiTimeStateRestore,
} from '#/modules/MIDI/useCases';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { readTempoAtBeat, tempoMapStore, timeSignatureMapStore } from '#/modules/Transport/stores';
import {
    getTransportHandlers,
    isValidTimelineMapStateRestorePlan,
    prepareTimelineMapStateRestore,
    prepareTimelineMapTimeOperation,
} from '#/modules/Transport/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';
import { audioSourceSnapshotAtBeat, type AudioSourceTile } from '#/utils/audioSourceTime';
import { type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import {
    arrangeMapsAroundTimeEdit,
    countUndoEntriesIn,
    expectedOriginalMaps,
    readMapsAroundTimeEdit,
} from '../../../__tests__/timeEditMapFixture';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type GlobalTimeReplayPlan } from '../../../models/GlobalTimeReplayPlan';
import { createTake, createTakeLane, type Take, type TakeLane } from '../../../models/TakeLane';
import { gainEnvelopeStore } from '../../../stores/gainEnvelopeStore';
import { markerStore } from '../../../stores/markerStore';
import { takeLaneStore, type TakeLaneStoreState } from '../../../stores/takeLaneStore';
import { trackStore, type TrackStoreState } from '../../../stores/trackStore';
import { setWarpState, warpStateStore } from '../../../stores/warpStates';
import { deleteTimeRange } from '../../../useCases/clipEditing/deleteTimeRange';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { liveTempoTimeline } from '../../../useCases/liveTempoTimeline';
import { readUndoHistoryAudioBufferIds } from '../../../useCases/readUndoHistoryAudioBufferIds';
import { resolveClipsWithComping } from '../../../useCases/resolveComping';
import { reverseRestorePlan } from '../../../useCases/timeOperations/reverseRestorePlan';
import { setTimeOperationDependencies } from '../../../useCases/timeOperations/timeOperationDependencies';
import { timeOperationStateCodec } from '../../../useCases/timeOperations/timeOperationStateCodec';
import { validateTakeLaneTransitionPlan } from '../../../useCases/timeOperations/validateTakeLaneTransitionPlan';
import { isDeleteTimeSessionEntry, isRestoreTimeOperationSessionPayload } from '../validateClipEditSessionEntries';

beforeEach(() => {
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
});

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

type Project = {
    tracks: TrackStoreState;
    takeLanes: TakeLaneStoreState;
    midi: NonNullable<typeof midiStore.value>;
    automation: NonNullable<typeof automationStore.value>;
    gainEnvelopes: NonNullable<typeof gainEnvelopeStore.value>;
    warpStates: NonNullable<typeof warpStateStore.value>;
};

type SavedOwner = 'automation' | 'midi' | 'timelineMap' | 'clipSatellites';
type SavedTimePlan = Record<SavedOwner, unknown> & { takeLanes?: unknown };
type SavedDeleteEntry = {
    inverseAction: { payload: { plan: SavedTimePlan } };
    redoAction: { payload: { plan: SavedTimePlan } };
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

let stopProjectionBridge: () => void;

function hydrateProductionContracts(): void {
    clearHandlerRegistry();
    registerProductionCommandHandlers([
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
    ]);
}

function lane(): TakeLane {
    const current = takeLaneStore.value?.lanes[0];
    if (!current) {
        throw new Error('Expected the comp lane');
    }
    return current;
}

function clips() {
    return trackStore.value?.tracks[0]?.clips ?? [];
}

function arrangeComp(startBeat: number, endBeat: number): Take {
    const clip = ClipDummy.create({
        id: 'source',
        trackId: 'track-1',
        type: 'audio',
        startBeat,
        endBeat,
        audioBufferId: 'source-buffer',
    });
    const take = createTake(clip.id, 'Original', startBeat, endBeat);
    trackStore.set({
        tracks: [TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [clip] })],
        selectedTrackId: 'track-1',
        ghostClips: [],
    });
    takeLaneStore.set({
        lanes: [
            {
                ...createTakeLane('track-1'),
                takes: [take],
                activeCompRegions: [{ startBeat, endBeat, takeId: take.id }],
            },
        ],
    });
    flushAutomergeStorageWrites();
    return take;
}

function expectAuthority(): void {
    flushAutomergeStorageWrites();
    const project = getCrdtDoc<Project>('root');
    expect(project?.tracks.tracks[0]?.clips).toEqual(clips());
    expect(project?.takeLanes.lanes).toEqual(takeLaneStore.value?.lanes);
}

function coverage(): number[][] {
    return resolveClipsWithComping('track-1', clips()).map((clip) => [clip.startBeat, clip.endBeat]);
}

function physicalGapCoverage(tiles: readonly AudioSourceTile[]): (string | number)[][] {
    return tiles.map((tile) => {
        const start = audioSourceSnapshotAtBeat(
            tile.audioSource,
            tile.startBeat,
            1,
            false,
            liveTempoTimeline.secondsAtBeat
        );
        const middle = audioSourceSnapshotAtBeat(
            tile.audioSource,
            (tile.startBeat + tile.endBeat) / 2,
            1,
            false,
            liveTempoTimeline.secondsAtBeat
        );
        if (!start || !middle) {
            throw new Error('Expected physical audio source throughout the gap');
        }
        return [tile.clipId, tile.startBeat, tile.endBeat, start.audioOffsetSeconds, middle.audioOffsetSeconds];
    });
}

function arrangeJoinedOwners(): void {
    arrangeComp(0, 10);
    mutateCrdtDoc<Project>({
        id: 'root',
        changeFn: (project) => {
            project.midi = {
                probabilitySeed: defaultMidiStoreState.probabilitySeed,
                notesByClipId: {},
                ccByClipId: {},
                pitchBendByClipId: {},
            };
            project.automation = { lanes: [] };
            project.gainEnvelopes = { envelopes: {} };
            project.tracks.tracks[0]!.clips.push(
                ClipDummy.create({ id: 'gone', trackId: 'track-1', startBeat: 3, endBeat: 5 }),
                ClipDummy.create({ id: 'untouched', trackId: 'track-1', startBeat: 12, endBeat: 14 })
            );
            project.tracks.tracks.push(
                TrackDummy.create({
                    id: 'midi-track',
                    kind: 'midi',
                    clips: [
                        ClipDummy.create({
                            id: 'midi-source',
                            trackId: 'midi-track',
                            type: 'midi',
                            startBeat: 0,
                            endBeat: 10,
                        }),
                    ],
                })
            );
            project.midi.notesByClipId['midi-source'] = [
                { id: 'left', pitch: 60, startBeat: 1, duration: 0.5, velocity: 90 },
                { id: 'right', pitch: 64, startBeat: 8, duration: 0.5, velocity: 90 },
            ];
            project.automation.lanes.push({
                id: 'auto-gone',
                trackId: 'track-1',
                clipId: 'gone',
                parameterId: 'gain',
                parameterName: 'Gain',
                points: [{ beat: 1, value: 1, curve: 'linear', tension: 0 }],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: 0,
                maxValue: 2,
            });
            project.gainEnvelopes.envelopes.gone = { clipId: 'gone', points: [], enabled: true };
        },
    });
}

function durableOwners() {
    const project = getCrdtDoc<Project>('root');
    if (!project) {
        throw new Error('Expected the current project');
    }
    return structuredClone({
        tracks: project.tracks.tracks,
        takeLanes: project.takeLanes,
        midi: project.midi,
        automation: project.automation,
        gainEnvelopes: project.gainEnvelopes,
        warpStates: project.warpStates,
    });
}

function expectDurableOwners(expected: ReturnType<typeof durableOwners>): void {
    expect(durableOwners()).toEqual(expected);
    expect(trackStore.value?.tracks).toEqual(expected.tracks);
    expect(takeLaneStore.value).toEqual(expected.takeLanes);
    expect(midiStore.value).toEqual(expected.midi);
    expect(automationStore.value).toEqual(expected.automation);
    expect(gainEnvelopeStore.value).toEqual(expected.gainEnvelopes);
    expect(warpStateStore.value).toEqual(expected.warpStates);
}

async function removeTime(route: 'global' | 'selected', startBeat: number, endBeat: number): Promise<void> {
    if (route === 'global') {
        await executeAppAction({ type: 'deleteTime', payload: { startBeat, endBeat } });
    } else {
        await deleteTimeRange(startBeat, endBeat, ['track-1']);
        flushAutomergeStorageWrites();
    }
    expect(undoStore.value?.past).toHaveLength(1);
}

function globalDeleteReplayPlan(startBeat: number, endBeat: number): GlobalTimeReplayPlan {
    return {
        version: 1,
        operation: { type: 'delete', startBeat, endBeat },
        clips: [],
        midi: { version: 1, notes: [] },
    };
}

async function peerComp(take: Take, startBeat: number, endBeat: number): Promise<void> {
    const history = undoStore.value;
    // Inbound document edits have no local undo entry, and the projection bridge
    // must expose the new take before the real comp handler captures its patch.
    mutateCrdtDoc<Project>({
        id: 'root',
        changeFn: (project) => {
            project.takeLanes.lanes[0]!.takes.push(take);
        },
    });
    expect(lane().takes).toContainEqual(take);
    await executeAppAction(
        { type: 'setCompRegion', payload: { trackId: 'track-1', takeId: take.id, startBeat, endBeat } },
        { skipUndo: true }
    );
    expectAuthority();
    expect(undoStore.value).toEqual(history);
}

describe('Delete Time take ownership through Command and CRDT', () => {
    beforeEach(() => {
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('delete time comp integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        sessionStorage.removeItem('sourdaw-undo-session');
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        setTimeOperationDependencies({
            savedRestorePlanValidators: {
                automation: isValidAutomationTimeStateRestorePlan,
                midi: isValidMidiTimeStateRestorePlan,
                timelineMap: isValidTimelineMapStateRestorePlan,
            },
            prepareAutomationTimeOperation,
            prepareAutomationTimeStateRestore,
            prepareMidiGlobalTimeTransaction,
            prepareMidiTimeStateRestore,
            prepareTimelineMapTimeOperation,
            prepareTimelineMapStateRestore,
        });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        stopProjectionBridge();
        configureAutomergeStoragePort(null);
        sessionStorage.removeItem('sourdaw-undo-session');
        removeCrdtDoc('root');
        vi.restoreAllMocks();
    });

    it('still rejects a transition with a real overlap smaller than one fractional rounding step', () => {
        const take = arrangeComp(0.3, 4.3);
        const overlapping = [
            { startBeat: 0.3, endBeat: 0.4, takeId: take.id },
            { startBeat: 0.3999999999999999, endBeat: 2.4, takeId: take.id },
        ];
        expect(
            validateTakeLaneTransitionPlan({
                version: 1,
                appliedEffect: 'restore',
                removedClipIds: [],
                retiredLanes: [],
                reKeyedLanes: [
                    {
                        laneId: lane().id,
                        trackId: 'track-1',
                        takesBefore: [take],
                        takesAfter: [take],
                        regionsBefore: overlapping,
                        regionsAfter: overlapping,
                    },
                ],
            })
        ).toBeNull();
        expectAuthority();
    });

    it('persists a real Delete Time entry across fresh projection reset and replays all owners', async () => {
        expect(isExecutableAppActionType('deleteTime')).toBe(true);
        hydrateProductionContracts();
        arrangeJoinedOwners();
        setWarpState('gone', {
            enabled: true,
            markers: [{ id: 'gone-warp', originalBeat: 0, warpedBeat: 0.5 }],
            stretchMode: 'repitch',
            originalTempo: 120,
        });
        flushAutomergeStorageWrites();
        const original = durableOwners();
        expect(trackStore.value?.selectedTrackId).toBe('track-1');
        await executeAppAction({ type: 'deleteTime', payload: { startBeat: 2, endBeat: 6 } });
        expect(isDeleteTimeSessionEntry(undoStore.value?.past[0] as HandlerSessionActionEntry)).toBe(true);
        const liveEntry = undoStore.value?.past[0] as HandlerSessionActionEntry;
        expect(isRestoreTimeOperationSessionPayload(liveEntry.inverseAction?.payload)).toBe(true);
        expect(isRestoreTimeOperationSessionPayload(liveEntry.redoAction?.payload)).toBe(true);
        const deleted = durableOwners();
        expect(deleted.tracks).not.toEqual(original.tracks);
        expect(deleted.midi).not.toEqual(original.midi);
        expect(deleted.automation.lanes).toEqual([]);
        expect(deleted.gainEnvelopes.envelopes.gone).toBeUndefined();
        expect(deleted.warpStates.states.gone).toBeUndefined();
        await vi.waitFor(() => {
            const raw = sessionStorage.getItem('sourdaw-undo-session');
            expect(raw).not.toBeNull();
            const stored = JSON.parse(raw!) as { past: { inverseAction: { type: string } }[] };
            expect(stored.past).toHaveLength(1);
            expect(stored.past[0]?.inverseAction.type).toBe('restoreTimeOperationState');
        });
        // loadProject clears transient state by resetting projections before hydration.
        projectCrdtToStores({ resetProjections: true });
        expect(trackStore.value?.selectedTrackId).toBeNull();
        expectDurableOwners(deleted);
        hydrateProductionContracts();
        expect(undoStore.value?.past).toHaveLength(1);
        const ghost = ClipDummy.create({ id: 'current-ghost', trackId: 'track-1', isGhost: true });
        trackStore.set({ ...trackStore.value!, ghostClips: [ghost] });
        flushAutomergeStorageWrites();
        await undo();
        expectDurableOwners(original);
        expect(trackStore.value).toMatchObject({ selectedTrackId: null, ghostClips: [ghost] });
        expect(undoStore.value?.past).toHaveLength(0);
        expect(undoStore.value?.future).toHaveLength(1);
        await vi.waitFor(() => {
            const stored = JSON.parse(sessionStorage.getItem('sourdaw-undo-session')!) as { future: unknown[] };
            expect(stored.future).toHaveLength(1);
        });
        projectCrdtToStores({ resetProjections: true });
        hydrateProductionContracts();
        trackStore.set({ ...trackStore.value!, selectedTrackId: 'midi-track', ghostClips: [ghost] });
        flushAutomergeStorageWrites();
        expect(undoStore.value?.future).toHaveLength(1);
        await redo();
        expectDurableOwners(deleted);
        expect(trackStore.value).toMatchObject({ selectedTrackId: 'midi-track', ghostClips: [ghost] });
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(0);
    });

    it.each([
        ['whole', 2, 4, false],
        ['right survivor', 3, 8, false],
        ['partial left', 0, 3, false],
        ['spanning', 0, 8, false],
        ['shifted', 6, 8, false],
        ['canonical right survivor', 3, 8, true],
    ] as const)(
        'keeps saved Delete Time %s satellites replayable after binary reopen',
        async (_effect, startBeat, endBeat, canonical) => {
            hydrateProductionContracts();
            arrangeComp(startBeat, endBeat);
            if (canonical) {
                trackStore.set({
                    ...trackStore.value!,
                    tracks: trackStore.value!.tracks.map((track) => ({
                        ...track,
                        clips: track.clips.map((clip) => ({
                            ...clip,
                            audioOffsetBeats: 7,
                            audioOffsetSeconds: 0.25,
                            audioUnwrappedOffsetSeconds: 0.25,
                        })),
                    })),
                });
            }
            takeLaneStore.set({ lanes: [] });
            midiStore.set(defaultMidiStoreState);
            automationStore.set({ lanes: [] });
            gainEnvelopeStore.set({
                envelopes: {
                    source: { clipId: 'source', enabled: true, points: [{ id: 'gain', beatOffset: 0.5, gainDb: -3 }] },
                },
            });
            warpStateStore.set({
                states: {
                    source: {
                        enabled: true,
                        stretchMode: 'repitch',
                        originalTempo: 120,
                        markers: [{ id: 'warp', originalBeat: 1, warpedBeat: 1.5 }],
                    },
                },
            });
            flushAutomergeStorageWrites();
            const original = durableOwners();
            await executeAppAction({ type: 'deleteTime', payload: { startBeat: 2, endBeat: 4 } });
            const deleted = durableOwners();
            if (canonical) {
                expect(deleted.tracks[0]?.clips).toHaveLength(1);
                expect(deleted.tracks[0]?.clips[0]).toMatchObject({
                    startBeat: 2,
                    endBeat: 6,
                    audioOffsetSeconds: 0.75,
                    audioUnwrappedOffsetSeconds: 0.75,
                });
            }
            await vi.waitFor(() =>
                expect(
                    (JSON.parse(sessionStorage.getItem('sourdaw-undo-session')!) as { past: unknown[] }).past
                ).toHaveLength(1)
            );
            for (let cycle = 0; cycle < 2; cycle += 1) {
                const document = getCrdtDoc<Project>('root')!;
                replaceCrdtDocInLineage({ id: 'root', doc: Automerge.load<Project>(Automerge.save(document)) });
                projectCrdtToStores({ resetProjections: true });
                hydrateProductionContracts();
                expect(undoStore.value?.past).toHaveLength(1);
                expect((await undo()).headConsumed).toBe(true);
                expectDurableOwners(original);
                await vi.waitFor(() =>
                    expect(
                        (JSON.parse(sessionStorage.getItem('sourdaw-undo-session')!) as { future: unknown[] }).future
                    ).toHaveLength(1)
                );
                const undone = getCrdtDoc<Project>('root')!;
                replaceCrdtDocInLineage({ id: 'root', doc: Automerge.load<Project>(Automerge.save(undone)) });
                projectCrdtToStores({ resetProjections: true });
                hydrateProductionContracts();
                await redo();
                expectDurableOwners(deleted);
                expect(undoStore.value?.past).toHaveLength(1);
                expect(undoStore.value?.future).toHaveLength(0);
                await vi.waitFor(() =>
                    expect(
                        (JSON.parse(sessionStorage.getItem('sourdaw-undo-session')!) as { past: unknown[] }).past
                    ).toHaveLength(1)
                );
            }
        }
    );

    it.each([
        ['global', 'right', 3, 8, 0.25, 0.75, 0.75, 2, 6],
        ['selected', 'right', 3, 8, 0.25, 0.75, 0.75, 4, 8],
        ['global', 'spanning', 0, 8, 0.25, 2.25, 2.25, 2, 6],
        ['selected', 'spanning', 0, 8, 0.25, 2.25, 2.25, 4, 8],
        ['global', 'left', 0, 3, 0.25, 0.25, 0.25, 0, 2],
        ['selected', 'left', 0, 3, 0.25, 0.25, 0.25, 0, 2],
        ['global', 'shifted', 6, 8, 0.25, 0.25, 0.25, 4, 6],
        ['selected', 'shifted', 6, 8, 0.25, 0.25, 0.25, 6, 8],
        ['global', 'signed', 3, 8, -1, -0.5, -0.5, 2, 6],
        ['selected', 'signed', 3, 8, -1, -0.5, -0.5, 4, 8],
        ['global', 'loop', 3, 11, 0.25, 1.25, 1.25, 2, 9],
        ['selected', 'loop', 3, 11, 0.25, 1.25, 1.25, 4, 11],
        ['global', 'implicit loop', 3, 11, 0.25, 1.25, 1.25, 2, 9],
        ['selected', 'implicit loop', 3, 11, 0.25, 1.25, 1.25, 4, 11],
        ['global', 'spanning loop', 0, 8, 0.25, 0.25, 4.25, 2, 6],
        ['selected', 'spanning loop', 0, 8, 0.25, 0.25, 4.25, 4, 8],
        ['global', 'tempo map', 3, 8, 0.25, 1.25, 1.25, 2, 6],
        ['selected', 'tempo map', 3, 8, 0.25, 1.25, 1.25, 4, 8],
    ] as const)(
        'keeps canonical source entry through %s %s deletion and replay',
        async (route, effect, startBeat, endBeat, entry, expectedEntry, expectedUnwrapped, nextStart, nextEnd) => {
            hydrateProductionContracts();
            arrangeComp(startBeat, endBeat);
            takeLaneStore.set({ lanes: [] });
            midiStore.set(defaultMidiStoreState);
            automationStore.set({ lanes: [] });
            gainEnvelopeStore.set({ envelopes: {} });
            warpStateStore.set({ states: {} });
            if (effect === 'tempo map') {
                tempoMapStore.set({
                    changes: [
                        { id: 'old', beat: 0, tempo: 120, curve: 'instant' },
                        { id: 'slow', beat: 3, tempo: 60, curve: 'instant' },
                    ],
                });
            }
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) => ({
                    ...track,
                    clips: track.clips.map((clip) => {
                        const prepared: typeof clip = {
                            ...clip,
                            audioOffsetBeats: 7,
                            audioOffsetSeconds: entry,
                            audioUnwrappedOffsetSeconds: entry,
                        };
                        if (effect.endsWith('loop')) {
                            prepared.loopEnabled = true;
                            if (effect !== 'implicit loop') {
                                prepared.loopLength = 4;
                            }
                            prepared.loopOriginBeat = startBeat;
                            prepared.audioLoopStartSeconds = entry;
                            prepared.audioLoopPassEntrySeconds = entry;
                            prepared.audioLoopPassOriginBeat = startBeat;
                            prepared.stretchMode = 'timestretch';
                            prepared.stretchRatio = 2;
                        }
                        return prepared;
                    }),
                })),
            });
            flushAutomergeStorageWrites();
            const original = durableOwners();
            const changes = route !== 'selected' || effect !== 'shifted';
            if (changes) {
                await removeTime(route, 2, 4);
            } else {
                await deleteTimeRange(2, 4, ['track-1']);
                flushAutomergeStorageWrites();
                expect(undoStore.value?.past).toHaveLength(0);
            }
            const survivor = clips().find((clip) => clip.startBeat === nextStart && clip.endBeat === nextEnd);
            expect(survivor).toMatchObject({
                audioOffsetSeconds: expectedEntry,
                audioUnwrappedOffsetSeconds: expectedUnwrapped,
            });
            if (effect.endsWith('loop')) {
                expect(survivor).toMatchObject({
                    loopLength: effect === 'implicit loop' ? 8 : 4,
                    loopOriginBeat: route === 'global' ? startBeat - 2 : startBeat,
                    audioLoopPassOriginBeat: route === 'global' ? startBeat - 2 : startBeat,
                    audioLoopStartSeconds: entry,
                    audioLoopPassEntrySeconds: entry,
                });
            }
            if (!changes) {
                expectDurableOwners(original);
                return;
            }
            const deleted = durableOwners();
            expect((await undo()).headConsumed).toBe(true);
            flushAutomergeStorageWrites();
            expectDurableOwners(original);
            await redo();
            flushAutomergeStorageWrites();
            expectDurableOwners(deleted);
        }
    );

    it.each([
        ['gain', false],
        ['warp', false],
        ['unchanged', false],
        ['gain', true],
        ['warp', true],
    ] as const)(
        'binds saved Delete Time satellite writes to its affected clips: %s modern=%s',
        async (change, modern) => {
            hydrateProductionContracts();
            arrangeComp(2, 4);
            const unaffected = ClipDummy.create({
                id: 'peer',
                trackId: 'track-1',
                type: 'audio',
                startBeat: 0,
                endBeat: 1,
            });
            if (modern) {
                unaffected.audioOffsetSeconds = 0.25;
            }
            trackStore.set({
                tracks: [
                    TrackDummy.create({
                        id: 'track-1',
                        kind: 'audio',
                        clips: [
                            unaffected,
                            ClipDummy.create({
                                id: 'erased',
                                trackId: 'track-1',
                                type: 'audio',
                                startBeat: 2,
                                endBeat: 4,
                            }),
                        ],
                    }),
                ],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            takeLaneStore.set({ lanes: [] });
            gainEnvelopeStore.set({ envelopes: {} });
            midiStore.set(defaultMidiStoreState);
            automationStore.set({ lanes: [] });
            warpStateStore.set({ states: {} });
            flushAutomergeStorageWrites();
            await executeAppAction({ type: 'deleteTime', payload: { startBeat: 2, endBeat: 4 } });
            await vi.waitFor(() =>
                expect(
                    (JSON.parse(sessionStorage.getItem('sourdaw-undo-session')!) as { past: unknown[] }).past
                ).toHaveLength(1)
            );
            const saved = JSON.parse(sessionStorage.getItem('sourdaw-undo-session')!) as { past: SavedDeleteEntry[] };
            const entry = saved.past[0]!;
            const before = { version: 1, entries: [{ clipId: 'peer', gainEnvelope: null, warpState: null }] };
            let warpState: Project['warpStates']['states'][string] | null = null;
            if (change === 'warp') {
                warpState = { enabled: true, markers: [], stretchMode: 'repitch', originalTempo: null };
            }
            const after = {
                version: 1,
                entries: [
                    {
                        clipId: 'peer',
                        gainEnvelope: change === 'gain' ? { clipId: 'peer', points: [], enabled: true } : null,
                        warpState,
                    },
                ],
            };
            entry.inverseAction.payload.plan.clipSatellites = { version: 1, expected: before, replacement: after };
            entry.redoAction.payload.plan.clipSatellites = { version: 1, expected: after, replacement: before };
            sessionStorage.setItem('sourdaw-undo-session', JSON.stringify(saved));
            const deleted = durableOwners();
            const document = getCrdtDoc<Project>('root')!;
            const heads = Automerge.getHeads(document);
            replaceCrdtDocInLineage({ id: 'root', doc: Automerge.load<Project>(Automerge.save(document)) });
            projectCrdtToStores({ resetProjections: true });
            hydrateProductionContracts();
            expectDurableOwners(deleted);
            expect(Automerge.getHeads(getCrdtDoc<Project>('root')!)).toEqual(heads);
            expect(undoStore.value?.past).toHaveLength(change === 'unchanged' ? 1 : 0);
            if (change === 'unchanged') {
                return;
            }
            const history = structuredClone(undoStore.value);
            for (let cycle = 0; cycle < 2; cycle += 1) {
                const result = await undo();
                expect(result.headConsumed).toBe(false);
                expectDurableOwners(deleted);
                await redo();
                expectDurableOwners(deleted);
            }
            expect(undoStore.value).toEqual(history);
            expect(Automerge.getHeads(getCrdtDoc<Project>('root')!)).toEqual(heads);
        }
    );

    it.each([false, true])('binds saved time retirement to erased clips: forged=%s', async (forged) => {
        hydrateProductionContracts();
        arrangeJoinedOwners();
        warpStateStore.set({ states: {} });
        const untouchedTake = createTake('before-range', 'Untouched', 0, 1);
        mutateCrdtDoc<Project>({
            id: 'root',
            changeFn: (project) => {
                project.tracks.tracks.push(
                    TrackDummy.create({
                        id: 'untouched-track',
                        kind: 'audio',
                        clips: [
                            ClipDummy.create({
                                id: 'before-range',
                                trackId: 'untouched-track',
                                startBeat: 0,
                                endBeat: 1,
                            }),
                        ],
                    })
                );
                project.takeLanes.lanes.push({
                    ...createTakeLane('untouched-track'),
                    takes: [untouchedTake],
                    activeCompRegions: [{ startBeat: 0, endBeat: 1, takeId: untouchedTake.id }],
                });
            },
        });
        flushAutomergeStorageWrites();
        const original = durableOwners();
        await executeAppAction({ type: 'deleteTime', payload: { startBeat: 2, endBeat: 6 } });
        await vi.waitFor(() =>
            expect(
                (JSON.parse(sessionStorage.getItem('sourdaw-undo-session')!) as { past: unknown[] }).past
            ).toHaveLength(1)
        );
        const deleted = durableOwners();
        const saved = JSON.parse(sessionStorage.getItem('sourdaw-undo-session')!) as { past: SavedDeleteEntry[] };
        const entry = saved.past[0]!;
        for (const plan of [entry.inverseAction.payload.plan, entry.redoAction.payload.plan]) {
            const takeLanes = plan.takeLanes as { removedClipIds: string[] };
            expect(takeLanes.removedClipIds).toEqual(['gone']);
            if (forged) {
                takeLanes.removedClipIds.push('before-range');
            }
        }
        sessionStorage.setItem('sourdaw-undo-session', JSON.stringify(saved));
        const document = getCrdtDoc<Project>('root')!;
        replaceCrdtDocInLineage({ id: 'root', doc: Automerge.load<Project>(Automerge.save(document)) });
        projectCrdtToStores({ resetProjections: true });
        hydrateProductionContracts();
        expectDurableOwners(deleted);
        expect(undoStore.value?.past).toHaveLength(forged ? 0 : 1);
        const history = structuredClone(undoStore.value);
        for (let cycle = 0; cycle < 2; cycle += 1) {
            await undo();
            expectDurableOwners(forged ? deleted : original);
            await redo();
            expectDurableOwners(deleted);
        }
        if (forged) {
            expect(undoStore.value).toEqual(history);
        }
    });

    it.each(
        (['automation', 'midi', 'timelineMap', 'clipSatellites'] as const).flatMap(
            (owner) =>
                [
                    { owner, inverseSide: 'expected', redoSide: 'replacement' },
                    { owner, inverseSide: 'replacement', redoSide: 'expected' },
                ] as const
        )
    )('drops a saved Delete Time entry with malformed $owner $inverseSide before replay', async (row) => {
        hydrateProductionContracts();
        arrangeJoinedOwners();
        setWarpState('gone', {
            enabled: true,
            markers: [{ id: 'gone-warp', originalBeat: 0, warpedBeat: 0.5 }],
            stretchMode: 'repitch',
            originalTempo: 120,
        });
        tempoMapStore.set({
            changes: [
                { id: 'tempo-120', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'tempo-60', beat: 10, tempo: 60, curve: 'instant' },
            ],
        });
        flushAutomergeStorageWrites();
        await executeAppAction({ type: 'deleteTime', payload: { startBeat: 2, endBeat: 6 } });
        await vi.waitFor(() => {
            const raw = sessionStorage.getItem('sourdaw-undo-session');
            expect(raw).not.toBeNull();
            expect((JSON.parse(raw!) as { past: unknown[] }).past).toHaveLength(1);
        });
        const stored = JSON.parse(sessionStorage.getItem('sourdaw-undo-session')!) as { past: SavedDeleteEntry[] };
        const entry = stored.past[0];
        if (!entry) {
            throw new Error('Expected a genuine saved Delete Time entry');
        }
        for (const owner of ['automation', 'midi', 'timelineMap', 'clipSatellites'] as const) {
            expect(entry.inverseAction.payload.plan[owner]).not.toBeNull();
            expect(entry.redoAction.payload.plan[owner]).not.toBeNull();
        }
        const inverseOwner = entry.inverseAction.payload.plan[row.owner];
        const redoOwner = entry.redoAction.payload.plan[row.owner];
        if (
            !inverseOwner ||
            typeof inverseOwner !== 'object' ||
            Array.isArray(inverseOwner) ||
            !redoOwner ||
            typeof redoOwner !== 'object' ||
            Array.isArray(redoOwner)
        ) {
            throw new Error('Expected populated saved owner plans');
        }
        expect(Object.hasOwn(inverseOwner, row.inverseSide)).toBe(true);
        expect(Object.hasOwn(redoOwner, row.redoSide)).toBe(true);
        Reflect.set(inverseOwner, row.inverseSide, 17);
        Reflect.set(redoOwner, row.redoSide, 17);
        sessionStorage.setItem('sourdaw-undo-session', JSON.stringify(stored));
        const beforeDocument = structuredClone(getCrdtDoc<Project>('root'));
        const beforeOwners = durableOwners();

        projectCrdtToStores({ resetProjections: true });
        hydrateProductionContracts();

        expect(undoStore.value?.past).toEqual([]);
        expect(getCrdtDoc<Project>('root')).toEqual(beforeDocument);
        expectDurableOwners(beforeOwners);
    });

    it('keeps a saved Delete Time entry with one opaque owner, null owner, and absent take lanes', async () => {
        hydrateProductionContracts();
        arrangeJoinedOwners();
        setWarpState('gone', {
            enabled: true,
            markers: [{ id: 'gone-warp', originalBeat: 0, warpedBeat: 0.5 }],
            stretchMode: 'repitch',
            originalTempo: 120,
        });
        await executeAppAction({ type: 'deleteTime', payload: { startBeat: 2, endBeat: 6 } });
        await vi.waitFor(() => {
            const raw = sessionStorage.getItem('sourdaw-undo-session');
            expect(raw).not.toBeNull();
            expect((JSON.parse(raw!) as { past: unknown[] }).past).toHaveLength(1);
        });
        const stored = JSON.parse(sessionStorage.getItem('sourdaw-undo-session')!) as { past: SavedDeleteEntry[] };
        const entry = stored.past[0];
        if (!entry) {
            throw new Error('Expected a genuine saved Delete Time entry');
        }
        const inversePlan = entry.inverseAction.payload.plan;
        const redoPlan = entry.redoAction.payload.plan;
        expect(inversePlan.timelineMap).toBeNull();
        expect(redoPlan.timelineMap).toBeNull();
        const inverseMidi = timeOperationStateCodec.encodeOpaqueJsonPlan(inversePlan.midi);
        const redoMidi = timeOperationStateCodec.encodeOpaqueJsonPlan(redoPlan.midi);
        expect(inverseMidi).not.toBeNull();
        expect(redoMidi).not.toBeNull();
        inversePlan.midi = inverseMidi;
        redoPlan.midi = redoMidi;
        delete inversePlan.takeLanes;
        delete redoPlan.takeLanes;
        sessionStorage.setItem('sourdaw-undo-session', JSON.stringify(stored));
        const beforeDocument = structuredClone(getCrdtDoc<Project>('root'));
        const beforeOwners = durableOwners();

        projectCrdtToStores({ resetProjections: true });
        hydrateProductionContracts();

        expect(undoStore.value?.past).toHaveLength(1);
        expect(isDeleteTimeSessionEntry(undoStore.value?.past[0] as HandlerSessionActionEntry)).toBe(true);
        expect(getCrdtDoc<Project>('root')).toEqual(beforeDocument);
        expectDurableOwners(beforeOwners);
    });

    it('drops a saved Delete Time entry when pure owner validators are unavailable', async () => {
        hydrateProductionContracts();
        arrangeJoinedOwners();
        setWarpState('gone', {
            enabled: true,
            markers: [{ id: 'gone-warp', originalBeat: 0, warpedBeat: 0.5 }],
            stretchMode: 'repitch',
            originalTempo: 120,
        });
        flushAutomergeStorageWrites();
        await executeAppAction({ type: 'deleteTime', payload: { startBeat: 2, endBeat: 6 } });
        await vi.waitFor(() => {
            const raw = sessionStorage.getItem('sourdaw-undo-session');
            expect(raw).not.toBeNull();
            expect((JSON.parse(raw!) as { past: unknown[] }).past).toHaveLength(1);
        });
        const beforeDocument = structuredClone(getCrdtDoc<Project>('root'));
        const beforeOwners = durableOwners();

        setTimeOperationDependencies({
            savedRestorePlanValidators: { automation: () => false, midi: () => false, timelineMap: () => false },
            prepareAutomationTimeOperation,
            prepareAutomationTimeStateRestore,
            prepareMidiGlobalTimeTransaction,
            prepareMidiTimeStateRestore,
            prepareTimelineMapTimeOperation,
            prepareTimelineMapStateRestore,
        });
        projectCrdtToStores({ resetProjections: true });
        hydrateProductionContracts();

        expect(undoStore.value?.past).toEqual([]);
        expect(getCrdtDoc<Project>('root')).toEqual(beforeDocument);
        expectDurableOwners(beforeOwners);
    });

    it.each(['geometry', 'midi', 'automation', 'gain', 'warp'] as const)(
        'hydrated Delete Time refuses changed durable %s without writes or history movement',
        async (owner) => {
            hydrateProductionContracts();
            arrangeJoinedOwners();
            const originalAutomation = structuredClone(automationStore.value!.lanes[0]!);
            await executeAppAction({ type: 'deleteTime', payload: { startBeat: 2, endBeat: 6 } });
            await vi.waitFor(() => {
                const stored = JSON.parse(sessionStorage.getItem('sourdaw-undo-session')!) as { past: unknown[] };
                expect(stored.past).toHaveLength(1);
            });
            projectCrdtToStores({ resetProjections: true });
            hydrateProductionContracts();
            mutateCrdtDoc<Project>({
                id: 'root',
                changeFn: (project) => {
                    if (owner === 'geometry') {
                        project.tracks.tracks[0]!.clips[0]!.endBeat = 1.75;
                    } else if (owner === 'midi') {
                        project.midi.notesByClipId['midi-source']![0]!.velocity = 75;
                    } else if (owner === 'automation') {
                        project.automation.lanes.push({
                            ...originalAutomation,
                            id: 'later-lane',
                        });
                    } else if (owner === 'gain') {
                        project.gainEnvelopes.envelopes.gone = {
                            clipId: 'gone',
                            enabled: true,
                            points: [{ id: 'later-gain', beatOffset: 0, gainDb: -3 }],
                        };
                    } else {
                        project.warpStates = {
                            states: {
                                gone: {
                                    enabled: true,
                                    markers: [{ id: 'later-warp', originalBeat: 0, warpedBeat: 1 }],
                                    stretchMode: 'repitch',
                                    originalTempo: 120,
                                },
                            },
                        };
                    }
                },
            });
            const before = structuredClone(getCrdtDoc<Project>('root'));
            const history = structuredClone(undoStore.value);
            const projections = structuredClone({
                tracks: trackStore.value,
                takes: takeLaneStore.value,
                midi: midiStore.value,
                automation: automationStore.value,
                gain: gainEnvelopeStore.value,
                warp: warpStateStore.value,
            });
            await undo();
            expect(getCrdtDoc<Project>('root')).toEqual(before);
            expect(undoStore.value).toEqual(history);
            expect({
                tracks: trackStore.value,
                takes: takeLaneStore.value,
                midi: midiStore.value,
                automation: automationStore.value,
                gain: gainEnvelopeStore.value,
                warp: warpStateStore.value,
            }).toEqual(projections);
        }
    );

    it.each([
        { name: 'bogus inverse scope', leg: 'inverseAction', scope: 'other-scope' },
        { name: 'mismatched redo scope', leg: 'redoAction', scope: 'selected-range' },
    ])('drops a Delete Time entry with $name before a project write', async ({ leg, scope }) => {
        clearHandlerRegistry();
        registerProductionCommandHandlers([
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
        ]);
        arrangeComp(0, 10);
        await executeAppAction({ type: 'deleteTime', payload: { startBeat: 2, endBeat: 6 } });
        await vi.waitFor(() => {
            const raw = sessionStorage.getItem('sourdaw-undo-session');
            expect(raw).not.toBeNull();
            const stored = JSON.parse(raw!) as { past: unknown[] };
            expect(stored.past).toHaveLength(1);
        });
        const raw = sessionStorage.getItem('sourdaw-undo-session');
        const stored = JSON.parse(raw!) as {
            past: {
                inverseAction: { payload: { plan: { scope: string } } };
                redoAction: { payload: { plan: { scope: string } } };
            }[];
        };
        stored.past[0]![leg as 'inverseAction' | 'redoAction'].payload.plan.scope = scope;
        sessionStorage.setItem('sourdaw-undo-session', JSON.stringify(stored));
        const before = structuredClone(getCrdtDoc<Project>('root'));
        clearHandlerRegistry();
        registerProductionCommandHandlers([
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
        ]);
        expect(undoStore.value?.past).toEqual([]);
        expect(getCrdtDoc<Project>('root')).toEqual(before);
    });

    it.each(['global', 'selected'] as const)(
        '%s undo removes peer facets on the removed fragment and preserves surviving peer choices',
        async (route) => {
            const original = arrangeComp(0, 10);
            await removeTime(route, 2, 6);
            const right = clips().find((clip) => clip.id !== 'source');
            if (!right) {
                throw new Error('Expected the minted right fragment');
            }
            const orphan = createTake(right.id, 'Peer right fragment', right.startBeat, right.endBeat);
            await peerComp(orphan, right.startBeat + 1, right.endBeat - 1);
            const survivor = { ...createTake('source', 'Peer surviving clip', 0, 2), selected: true };
            await peerComp(survivor, 0.5, 1.5);
            const survivorRegion = structuredClone(
                lane().activeCompRegions.find((region) => region.takeId === survivor.id)
            );
            if (!survivorRegion) {
                throw new Error('Expected the physical source of the surviving peer comp');
            }
            mutateCrdtDoc<Project>({
                id: 'root',
                changeFn: (project) => {
                    project.takeLanes.lanes[0]!.takes.find((take) => take.id === original.id)!.selected = true;
                },
            });

            await undo();

            expect(undoStore.value?.past).toEqual([]);
            expect(undoStore.value?.future).toHaveLength(1);
            expect(clips().map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([['source', 0, 10]]);
            expect(lane().takes).toEqual([{ ...original, selected: true }, survivor]);
            expect(lane().activeCompRegions).toContainEqual(survivorRegion);
            expect(lane().activeCompRegions.every((region) => region.takeId !== orphan.id)).toBe(true);
            expect(coverage()).toEqual([
                [0, 0.5],
                [0.5, 1.5],
                [1.5, 2],
                [2, 10],
            ]);
            expectAuthority();

            const afterUndo = createTake('source', 'Peer after undo', 0, 2);
            await peerComp(afterUndo, 1.6, 1.8);
            const afterUndoRegion = structuredClone(
                lane().activeCompRegions.find((region) => region.takeId === afterUndo.id)
            );
            if (!afterUndoRegion) {
                throw new Error('Expected the physical source of the later peer comp');
            }
            await redo();
            expect(lane().takes).toContainEqual(survivor);
            expect(lane().takes).toContainEqual(afterUndo);
            expect(lane().activeCompRegions).toContainEqual(afterUndoRegion);
            expect(lane().takes.find((take) => take.id === original.id)?.selected).toBe(true);
            expect(lane().takes.some((take) => take.id === orphan.id)).toBe(false);
            expectAuthority();
        }
    );

    it.each(['global', 'selected'] as const)(
        '%s keeps exact fractional fragment edges through undo and redo',
        async (route) => {
            const original = arrangeComp(0.3, 4.3);

            await removeTime(route, 0.4, 2.3);

            const afterClips = structuredClone(clips());
            const afterLane = structuredClone(lane());
            const edges = afterClips.map((clip) => [clip.startBeat, clip.endBeat]);
            expect(edges[0]).toEqual([0.3, 0.4]);
            expect(edges[1]?.[0]).toBe(route === 'global' ? 0.4 : 2.3);
            expect(lane().takes.map((take) => [take.startBeat, take.endBeat])).toEqual(edges);
            expect(lane().activeCompRegions.map((region) => [region.startBeat, region.endBeat])).toEqual(edges);
            expect(lane().activeCompRegions[0]!.endBeat).toBeLessThanOrEqual(lane().activeCompRegions[1]!.startBeat);
            expect(coverage()).toEqual(edges);
            expectAuthority();

            await undo();
            expect(clips().map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([['source', 0.3, 4.3]]);
            expect(lane().takes).toEqual([original]);
            expect(lane().activeCompRegions).toEqual([{ startBeat: 0.3, endBeat: 4.3, takeId: original.id }]);
            expect(coverage()).toEqual([[0.3, 4.3]]);
            expectAuthority();

            await redo();
            expect(clips()).toEqual(afterClips);
            expect(lane()).toEqual(afterLane);
            expect(coverage()).toEqual(edges);
            expectAuthority();
        }
    );

    it('global keeps the tempo of a clip after the deleted span, and undo restores the previous map', async () => {
        arrangeComp(0, 10);
        mutateCrdtDoc<Project>({
            id: 'root',
            changeFn: (project) => {
                project.tracks.tracks[0]!.clips.push(
                    ClipDummy.create({ id: 'after', trackId: 'track-1', startBeat: 12, endBeat: 14 })
                );
            },
        });
        const capturedTempoMap = {
            changes: [
                { id: 'tempo-120', beat: 0, tempo: 120, curve: 'instant' as const },
                { id: 'tempo-60', beat: 10, tempo: 60, curve: 'instant' as const },
            ],
        };
        tempoMapStore.set(capturedTempoMap);
        flushAutomergeStorageWrites();
        const tempoBeforeCut = readTempoAtBeat({ beat: 12 });
        expect(tempoBeforeCut).toBe(60);

        await removeTime('global', 9.5, 10.5);

        const after = clips().find((clip) => clip.id === 'after');
        expect(after?.startBeat).toBe(11);
        expect(readTempoAtBeat({ beat: after?.startBeat ?? Number.NaN })).toBe(tempoBeforeCut);
        expect(readTempoAtBeat({ beat: 9 })).toBe(120);

        await undo();
        expect(tempoMapStore.value).toEqual(capturedTempoMap);
    });

    it('selected keeps exact fractional fragment edges through its UI entry', async () => {
        arrangeComp(0.3, 4.3);
        await removeTime('selected', 0.4, 2.3);
        const edges = clips().map((clip) => [clip.startBeat, clip.endBeat]);
        expect(edges).toEqual([
            [0.3, 0.4],
            [2.3, 4.3],
        ]);
        expect(lane().takes.map((take) => [take.startBeat, take.endBeat])).toEqual(edges);
        expect(lane().activeCompRegions.map((region) => [region.startBeat, region.endBeat])).toEqual(edges);
        expect(coverage()).toEqual(edges);
        expectAuthority();
    });

    it('selected undo survives no-peer CRDT settlement and retains its history and buffer metadata', async () => {
        arrangeComp(0, 10);
        const originalClips = structuredClone(clips());
        const originalLane = structuredClone(lane());
        const writes = vi.spyOn(trackStore, 'set');
        await removeTime('selected', 2, 6);
        const published = writes.mock.calls[0]?.[0];
        expect(published?.tracks).toEqual(trackStore.value?.tracks);
        expect(trackStore.value).not.toBe(published);
        const entry = undoStore.value?.past[0];
        const deletedClips = structuredClone(clips());
        const deletedLane = structuredClone(lane());
        expect(entry?.kind).toBe('action');
        if (entry?.kind !== 'action') {
            throw new Error('Expected action history');
        }
        expect(entry.action).toEqual({
            type: 'deleteTime',
            payload: { startBeat: 2, endBeat: 6, trackIds: ['track-1'] },
        });
        expect([...readUndoHistoryAudioBufferIds()]).toEqual(['source-buffer']);
        await undo();
        expect(clips()).toEqual(originalClips);
        expect(lane()).toEqual(originalLane);
        expect(coverage()).toEqual([[0, 10]]);
        expect(undoStore.value?.past).toEqual([]);
        expect(undoStore.value?.future).toEqual([entry]);
        expectAuthority();
        await redo();
        expect(clips()).toEqual(deletedClips);
        expect(lane()).toEqual(deletedLane);
        expect(undoStore.value?.past).toEqual([entry]);
        expect(undoStore.value?.future).toEqual([]);
        expectAuthority();
    });

    it('selected undo refuses changed clip geometry without touching authority or history', async () => {
        arrangeComp(0, 10);
        await removeTime('selected', 2, 6);
        mutateCrdtDoc<Project>({
            id: 'root',
            changeFn: (project) => {
                project.tracks.tracks[0]!.clips[0]!.endBeat = 1.75;
            },
        });
        const before = structuredClone(getCrdtDoc<Project>('root'));
        const history = undoStore.value;
        await expect(undo()).resolves.toEqual({ headConsumed: false });
        expect(getCrdtDoc<Project>('root')).toEqual(before);
        expect(undoStore.value).toBe(history);
        expectAuthority();
    });

    it.each(['global', 'selected'] as const)(
        '%s undo retires later fragment facets when the initial lane was empty',
        async (route) => {
            arrangeComp(0, 10);
            takeLaneStore.set({ lanes: [{ ...lane(), takes: [], activeCompRegions: [] }] });
            flushAutomergeStorageWrites();
            await removeTime(route, 2, 6);
            const right = clips().find((clip) => clip.id !== 'source');
            if (!right) {
                throw new Error('Expected the minted right fragment');
            }
            const deletedRightBaseTiles = structuredClone(
                lane().baseGapAudioSources?.filter((tile) => tile.clipId === right.id) ?? []
            );
            expect(deletedRightBaseTiles).toHaveLength(1);
            const orphan = createTake(right.id, 'Peer fragment', right.startBeat, right.endBeat);
            await peerComp(orphan, right.startBeat + 1, right.endBeat - 1);
            const survivor = { ...createTake('source', 'Peer survivor', 0, 2), selected: true };
            await peerComp(survivor, 0.5, 1.5);
            const survivorRegion = structuredClone(
                lane().activeCompRegions.find((region) => region.takeId === survivor.id)
            );
            if (!survivorRegion) {
                throw new Error('Expected the physical source of the surviving peer comp');
            }
            const survivingBaseTiles = structuredClone(
                lane().baseGapAudioSources?.filter((tile) => tile.clipId === 'source') ?? []
            );
            expect(survivingBaseTiles).toHaveLength(2);
            const deletedClips = structuredClone(clips());
            expect((await undo()).headConsumed).toBe(true);
            expect(clips().map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([['source', 0, 10]]);
            expect(lane().takes).toEqual([survivor]);
            expect(lane().activeCompRegions).toEqual([survivorRegion]);
            expect(lane().baseGapAudioSources).toEqual(survivingBaseTiles);
            expect(coverage()).toEqual([
                [0, 0.5],
                [0.5, 1.5],
                [1.5, 2],
                [2, 10],
            ]);
            expectAuthority();
            await redo();
            expect(clips()).toEqual(deletedClips);
            expect(lane().takes).toEqual([survivor]);
            expect(lane().activeCompRegions).toEqual([survivorRegion]);
            expect(physicalGapCoverage(lane().baseGapAudioSources ?? [])).toEqual(
                physicalGapCoverage(
                    [...survivingBaseTiles, ...deletedRightBaseTiles].sort(
                        (a, b) => a.clipId.localeCompare(b.clipId) || a.startBeat - b.startBeat
                    )
                )
            );
            expectAuthority();
        }
    );

    it.each(['global', 'selected'] as const)(
        '%s undo retains an initially empty lane after retiring its sole peer fragment take',
        async (route) => {
            arrangeComp(0, 10);
            const emptyLane = { ...lane(), takes: [], activeCompRegions: [] };
            takeLaneStore.set({ lanes: [emptyLane] });
            flushAutomergeStorageWrites();
            const originalClips = structuredClone(clips());
            await removeTime(route, 2, 6);
            const deletedLane = structuredClone(lane());
            const right = clips().find((clip) => clip.id !== 'source');
            if (!right) {
                throw new Error('Expected the minted right fragment');
            }
            await peerComp(
                createTake(right.id, 'Only peer fragment take', right.startBeat, right.endBeat),
                right.startBeat + 1,
                right.endBeat - 1
            );
            const deletedClips = structuredClone(clips());
            const entry = undoStore.value?.past[0];

            await undo();
            expectAuthority();

            expect(clips()).toEqual(originalClips);
            expect(takeLaneStore.value?.lanes).toEqual([emptyLane]);
            expect(getCrdtDoc<Project>('root')?.takeLanes.lanes).toEqual([emptyLane]);
            expect(coverage()).toEqual([[0, 10]]);
            expect(undoStore.value?.past).toEqual([]);
            expect(undoStore.value?.future).toEqual([entry]);

            await redo();
            expectAuthority();

            expect(clips()).toEqual(deletedClips);
            expect(takeLaneStore.value?.lanes).toEqual([deletedLane]);
            expect(getCrdtDoc<Project>('root')?.takeLanes.lanes).toEqual([deletedLane]);
            let expectedCoverage = [
                [0, 2],
                [6, 10],
            ];
            if (route === 'global') {
                expectedCoverage = [
                    [0, 2],
                    [2, 6],
                ];
            }
            expect(coverage()).toEqual(expectedCoverage);
            expect(undoStore.value?.past).toEqual([entry]);
            expect(undoStore.value?.future).toEqual([]);
        }
    );

    it.each(['change', 'remove'] as const)(
        'global undo refuses a peer %s of an owned source tile before geometry, takes or history move',
        async (mutation) => {
            const spanning = arrangeComp(0, 10);
            const consumed = createTake('source', 'Consumed', 2, 6);
            takeLaneStore.set({
                lanes: [
                    {
                        ...lane(),
                        takes: [spanning, consumed],
                        activeCompRegions: [{ startBeat: 2, endBeat: 6, takeId: consumed.id }],
                    },
                ],
            });
            flushAutomergeStorageWrites();
            await removeTime('global', 2, 6);
            const right = clips().find((clip) => clip.id !== 'source');
            if (!right || !lane().baseGapAudioSources?.some((tile) => tile.clipId === right.id)) {
                throw new Error('Expected the producer-owned right source tile');
            }
            mutateCrdtDoc<Project>({
                id: 'root',
                changeFn: (project) => {
                    const tiles = project.takeLanes.lanes[0]!.baseGapAudioSources;
                    const index = tiles?.findIndex((tile) => tile.clipId === right.id) ?? -1;
                    if (!tiles || index === -1) {
                        throw new Error('Expected the exact raw producer-owned source tile');
                    }
                    if (mutation === 'remove') {
                        tiles.splice(index, 1);
                    } else {
                        const tile = tiles[index]!;
                        tiles[index] = {
                            ...tile,
                            audioSource: {
                                ...tile.audioSource,
                                audioOffsetSeconds: tile.audioSource.audioOffsetSeconds + 0.25,
                            },
                        };
                    }
                },
            });
            projectCrdtToStores();
            expectAuthority();
            const before = structuredClone(getCrdtDoc<Project>('root'));
            const beforeClips = structuredClone(clips());
            const beforeLane = structuredClone(lane());
            const history = undoStore.value;
            const trackWrites = vi.spyOn(trackStore, 'set');
            const takeWrites = vi.spyOn(takeLaneStore, 'set');

            expect((await undo()).headConsumed).toBe(false);
            expect(trackWrites).not.toHaveBeenCalled();
            expect(takeWrites).not.toHaveBeenCalled();
            expect(clips()).toEqual(beforeClips);
            expect(lane()).toEqual(beforeLane);
            expect(undoStore.value).toBe(history);
            expectAuthority();
            expect(getCrdtDoc<Project>('root')).toEqual(before);
        }
    );

    it('global undo restores a consumed take beside its spanning sibling and exact source witnesses through Command', async () => {
        const spanning = arrangeComp(0, 10);
        const consumed = createTake('source', 'Consumed', 2, 6);
        takeLaneStore.set({
            lanes: [
                {
                    ...lane(),
                    takes: [spanning, consumed],
                    activeCompRegions: [{ startBeat: 2, endBeat: 6, takeId: consumed.id }],
                },
            ],
        });
        flushAutomergeStorageWrites();
        const beforeClips = structuredClone(clips());
        const beforeLane = structuredClone(lane());
        await removeTime('global', 2, 6);
        const afterClips = structuredClone(clips());
        const afterLane = structuredClone(lane());
        const entry = undoStore.value?.past[0];
        expect(afterLane.takes).toHaveLength(2);
        expect(afterLane.takes.map((take) => take.id)).not.toContain(consumed.id);
        expect(afterLane.baseGapAudioSources).toHaveLength(2);

        expect((await undo()).headConsumed).toBe(true);
        expect(clips()).toEqual(beforeClips);
        expect(lane()).toEqual(beforeLane);
        expectAuthority();
        expect(undoStore.value?.past).toEqual([]);
        expect(undoStore.value?.future).toEqual([entry]);

        await redo();
        expect(clips()).toEqual(afterClips);
        expect(lane()).toEqual(afterLane);
        expectAuthority();
        expect(undoStore.value?.past).toEqual([entry]);
        expect(undoStore.value?.future).toEqual([]);
    });

    it('global undo restores a consumed take beside a surviving peer comp subdivision', async () => {
        const spanning = arrangeComp(0, 10);
        const consumed = createTake('source', 'Consumed', 2, 6);
        takeLaneStore.set({
            lanes: [
                {
                    ...lane(),
                    takes: [spanning, consumed],
                    activeCompRegions: [{ startBeat: 2, endBeat: 6, takeId: consumed.id }],
                },
            ],
        });
        flushAutomergeStorageWrites();
        const beforeClips = structuredClone(clips());
        await removeTime('global', 2, 6);
        const peer = createTake('source', 'Peer choice', 0, 2);
        await peerComp(peer, 0.5, 1.5);
        const peerRegion = lane().activeCompRegions.find((region) => region.takeId === peer.id);
        if (!peerRegion) {
            throw new Error('Expected the peer comp region');
        }
        const peerBaseTiles = structuredClone(lane().baseGapAudioSources?.filter((tile) => tile.clipId === 'source'));
        expect(peerBaseTiles).toHaveLength(2);

        expect((await undo()).headConsumed).toBe(true);
        expect(clips()).toEqual(beforeClips);
        expect(lane().takes).toEqual([spanning, consumed, peer]);
        expect(lane().activeCompRegions).toEqual([peerRegion, { startBeat: 2, endBeat: 6, takeId: consumed.id }]);
        expect(lane().baseGapAudioSources).toEqual(peerBaseTiles);
        expect(coverage()).toEqual([
            [0, 0.5],
            [0.5, 1.5],
            [1.5, 2],
            [2, 6],
            [6, 10],
        ]);
        expectAuthority();
    });

    it.each([
        ['global', false, false],
        ['selected', false, false],
        ['global', true, false],
        ['selected', true, false],
        ['global', false, true],
        ['selected', false, true],
        ['global', true, true],
        ['selected', true, true],
    ] as const)(
        '%s compensates live-facet retirement after Arrangement publication fails (published=%s, sole take=%s)',
        async (route, publishBeforeThrow, soleTake) => {
            arrangeComp(0, 10);
            takeLaneStore.set({ lanes: [{ ...lane(), takes: [], activeCompRegions: [] }] });
            flushAutomergeStorageWrites();
            await removeTime(route, 2, 6);
            const right = clips().find((clip) => clip.id !== 'source');
            if (!right) {
                throw new Error('Expected the minted right fragment');
            }
            await peerComp(
                createTake(right.id, 'Peer fragment', right.startBeat, right.endBeat),
                right.startBeat + 1,
                right.endBeat - 1
            );
            const survivor = { ...createTake('source', 'Peer survivor', 0, 2), selected: true };
            if (!soleTake) {
                await peerComp(survivor, 0.5, 1.5);
            }
            const before = structuredClone(getCrdtDoc<Project>('root'));
            const beforeClips = structuredClone(clips());
            const beforeLane = structuredClone(lane());
            const history = undoStore.value;
            const takeWrites = vi.spyOn(takeLaneStore, 'set');
            const publishTrack = trackStore.set.bind(trackStore);
            vi.spyOn(trackStore, 'set').mockImplementationOnce((state) => {
                if (publishBeforeThrow) {
                    publishTrack(state);
                    throw new Error('Injected failure after Arrangement publication');
                }
            });
            await expect(undo()).rejects.toThrow();
            // Final restoration must be observed even if a stage snapshot drifts.
            expect(clips()).toEqual(beforeClips);
            expect(lane()).toEqual(beforeLane);
            expect(undoStore.value).toBe(history);
            expectAuthority();
            expect(getCrdtDoc<Project>('root')).toEqual(before);

            const retiredTakeIds = new Set(
                beforeLane.takes.filter((take) => take.clipId === right.id).map((take) => take.id)
            );
            expect(takeWrites.mock.calls.length).toBeGreaterThanOrEqual(2);
            const retired = {
                ...beforeLane,
                takes: beforeLane.takes.filter((take) => !retiredTakeIds.has(take.id)),
                activeCompRegions: beforeLane.activeCompRegions.filter((region) => !retiredTakeIds.has(region.takeId)),
            };
            if (beforeLane.baseGapAudioSources !== undefined) {
                retired.baseGapAudioSources = beforeLane.baseGapAudioSources.filter((tile) => tile.clipId !== right.id);
            }
            expect(takeWrites.mock.calls[0]?.[0]?.lanes[0]).toEqual(retired);
        }
    );

    it('keeps selected Delete Time retryable when Undo fails after publishing a captured take', async () => {
        arrangeJoinedOwners();
        setWarpState('gone', {
            enabled: true,
            markers: [{ id: 'gone-warp', originalBeat: 0, warpedBeat: 0.5 }],
            stretchMode: 'repitch',
            originalTempo: 120,
        });
        const removed = createTake('gone', 'Removed in range', 3, 5);
        const sibling = createTake('untouched', 'Outside the range', 12, 14);
        takeLaneStore.set({
            lanes: [
                {
                    ...lane(),
                    takes: [sibling, removed],
                    activeCompRegions: [
                        { startBeat: 3, endBeat: 5, takeId: removed.id },
                        { startBeat: 12, endBeat: 14, takeId: sibling.id },
                    ],
                },
            ],
        });
        flushAutomergeStorageWrites();
        const original = durableOwners();
        await deleteTimeRange(2, 6, ['track-1', 'midi-track']);
        flushAutomergeStorageWrites();
        const deleted = durableOwners();
        const deletedDocument = structuredClone(getCrdtDoc<Project>('root'));
        const history = undoStore.value;
        expect(history?.past).toHaveLength(1);
        expect(history?.future).toEqual([]);
        expect(lane().takes).toEqual([sibling]);
        expect(deleted.midi).not.toEqual(original.midi);
        expect(deleted.automation.lanes).toEqual([]);
        expect(deleted.gainEnvelopes.envelopes.gone).toBeUndefined();
        expect(deleted.warpStates.states.gone).toBeUndefined();
        const failure = new Error('Injected failure after restoring the captured take');
        const publishTakes = takeLaneStore.set.bind(takeLaneStore);
        const takeWrite = vi.spyOn(takeLaneStore, 'set').mockImplementationOnce((state) => {
            expect(trackStore.value?.tracks).toEqual(original.tracks);
            expect(midiStore.value).toEqual(original.midi);
            expect(automationStore.value).toEqual(original.automation);
            expect(gainEnvelopeStore.value).toEqual(original.gainEnvelopes);
            expect(warpStateStore.value).toEqual(original.warpStates);
            publishTakes(state);
            expect(lane().takes).toEqual([sibling, removed]);
            throw failure;
        });
        await expect(undo()).rejects.toBe(failure);
        takeWrite.mockRestore();
        flushAutomergeStorageWrites();
        expect(getCrdtDoc<Project>('root')).toEqual(deletedDocument);
        expectDurableOwners(deleted);
        expect(undoStore.value).toBe(history);

        expect(await undo()).toEqual({ headConsumed: true });
        flushAutomergeStorageWrites();
        expectDurableOwners(original);
        expect(undoStore.value?.past).toEqual([]);
        expect(undoStore.value?.future).toEqual(history?.past);

        await redo();
        flushAutomergeStorageWrites();
        expectDurableOwners(deleted);
        expect(undoStore.value?.past).toEqual(history?.past);
        expect(undoStore.value?.future).toEqual([]);
    });

    it('selected settled replay joins real MIDI, Automation and satellites while preserving unrelated satellites', async () => {
        arrangeJoinedOwners();
        const originalTracks = structuredClone(trackStore.value);
        const originalMidi = structuredClone(midiStore.value);
        const originalAutomation = structuredClone(automationStore.value);
        await deleteTimeRange(2, 6, ['track-1', 'midi-track']);
        flushAutomergeStorageWrites();
        expect(midiStore.value).not.toEqual(originalMidi);
        expect(automationStore.value?.lanes).toEqual([]);
        expect(gainEnvelopeStore.value?.envelopes.gone).toBeUndefined();
        const deletedTracks = structuredClone(trackStore.value);
        const deletedMidi = structuredClone(midiStore.value);
        const peerEnvelope = {
            clipId: 'untouched',
            points: [{ id: 'peer-point', beatOffset: 1, gainDb: -3 }],
            enabled: true,
        };
        mutateCrdtDoc<Project>({
            id: 'root',
            changeFn: (project) => {
                project.gainEnvelopes.envelopes.untouched = peerEnvelope;
            },
        });
        await undo();
        expect(trackStore.value).toEqual(originalTracks);
        expect(midiStore.value).toEqual(originalMidi);
        expect(automationStore.value).toEqual(originalAutomation);
        expect(gainEnvelopeStore.value?.envelopes.gone).toEqual({ clipId: 'gone', points: [], enabled: true });
        expect(gainEnvelopeStore.value?.envelopes.untouched).toEqual(peerEnvelope);
        expectAuthority();
        expect(getCrdtDoc<Project>('root')?.midi).toEqual(midiStore.value);
        expect(getCrdtDoc<Project>('root')?.automation).toEqual(automationStore.value);
        expect(getCrdtDoc<Project>('root')?.gainEnvelopes).toEqual(gainEnvelopeStore.value);
        await redo();
        expect(trackStore.value).toEqual(deletedTracks);
        expect(midiStore.value).toEqual(deletedMidi);
        expect(automationStore.value?.lanes).toEqual([]);
        expect(gainEnvelopeStore.value?.envelopes.gone).toBeUndefined();
        expect(gainEnvelopeStore.value?.envelopes.untouched).toEqual(peerEnvelope);
        expectAuthority();
        expect(getCrdtDoc<Project>('root')?.midi).toEqual(midiStore.value);
        expect(getCrdtDoc<Project>('root')?.automation).toEqual(automationStore.value);
    });

    it.each(['midi', 'automation'] as const)(
        'selected refuses a changed %s owner without overwriting peer truth',
        async (owner) => {
            arrangeJoinedOwners();
            await deleteTimeRange(2, 6, ['track-1', 'midi-track']);
            flushAutomergeStorageWrites();
            mutateCrdtDoc<Project>({
                id: 'root',
                changeFn: (project) => {
                    if (owner === 'midi') {
                        project.midi.notesByClipId['midi-source']![0]!.velocity = 75;
                    } else {
                        project.automation.lanes.push({
                            id: 'peer',
                            trackId: 'track-1',
                            parameterId: 'pan',
                            parameterName: 'Pan',
                            points: [],
                            objects: [],
                            visible: true,
                            enabled: true,
                            collapsed: false,
                            minValue: -1,
                            maxValue: 1,
                        });
                    }
                },
            });
            const before = structuredClone(getCrdtDoc<Project>('root'));
            const history = undoStore.value;
            await expect(undo()).resolves.toEqual({ headConsumed: false });
            expectAuthority();
            expect(getCrdtDoc<Project>('root')).toEqual(before);
            expect(undoStore.value).toBe(history);
        }
    );

    it('restores the meter list, tempo map and automation points on undo, redo and a reload followed by undo', async () => {
        hydrateProductionContracts();
        arrangeMapsAroundTimeEdit();
        const original = expectedOriginalMaps();
        expect(readMapsAroundTimeEdit()).toEqual(original);

        await executeAppAction({ type: 'deleteTime', payload: { startBeat: 8, endBeat: 12 } });
        const deleted = readMapsAroundTimeEdit();
        expect(deleted.meters).toEqual([original.meters[0], { ...original.meters[1], beat: 12 }]);
        expect(deleted.tempo).toEqual([original.tempo[0], { ...original.tempo[1], beat: 12 }]);
        expect(deleted.automationPoints).not.toEqual(original.automationPoints);

        await undo();
        expect(readMapsAroundTimeEdit()).toEqual(original);

        await redo();
        expect(readMapsAroundTimeEdit()).toEqual(deleted);

        await vi.waitFor(() => expect(countUndoEntriesIn(sessionStorage.getItem('sourdaw-undo-session'))).toBe(1));
        projectCrdtToStores({ resetProjections: true });
        hydrateProductionContracts();
        expect(readMapsAroundTimeEdit()).toEqual(deleted);
        await undo();
        expect(readMapsAroundTimeEdit()).toEqual(original);
    });

    it('single dispatch rejects untrimmed, duplicate, and empty selected track ids without writes or history', async () => {
        hydrateProductionContracts();
        const clip = ClipDummy.create({
            id: 'clip',
            trackId: ' t1 ',
            type: 'audio',
            startBeat: 2,
            endBeat: 8,
            audioBufferId: 'buffer',
        });
        trackStore.set({
            tracks: [TrackDummy.create({ id: ' t1 ', kind: 'audio', clips: [clip] })],
            selectedTrackId: ' t1 ',
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
        const originalState = structuredClone(trackStore.value);
        const originalDoc = structuredClone(getCrdtDoc<Project>('root'));

        for (const trackIds of [[' t1 '], [' t1 ', ' t1 '], ['']]) {
            await executeUserAppAction({
                type: 'deleteTime',
                payload: { startBeat: 2, endBeat: 4, trackIds },
            });
            expect(trackStore.value).toEqual(originalState);
            expect(getCrdtDoc<Project>('root')).toEqual(originalDoc);
            expect(undoStore.value?.past).toHaveLength(0);
            expect(undoStore.value?.future).toHaveLength(0);
            expect(countUndoEntriesIn(sessionStorage.getItem('sourdaw-undo-session'))).toBe(0);
        }
    });

    it.each([
        { label: 'frozen track', frozen: true, clipLocked: false, refusal: 'frozen' },
        { label: 'locked overlapping clip', frozen: false, clipLocked: true, refusal: 'locked' },
    ])(
        'single dispatch protection admission refuses an untrimmed selected target on a $label',
        async ({ frozen, clipLocked, refusal }) => {
            hydrateProductionContracts();
            const clip = ClipDummy.create({
                id: 'clip',
                trackId: ' t1 ',
                type: 'audio',
                startBeat: 2,
                endBeat: 8,
                audioBufferId: 'buffer',
                locked: clipLocked,
            });
            trackStore.set({
                tracks: [TrackDummy.create({ id: ' t1 ', kind: 'audio', clips: [clip], frozen })],
                selectedTrackId: ' t1 ',
                ghostClips: [],
            });
            flushAutomergeStorageWrites();
            const originalState = structuredClone(trackStore.value);
            const originalDoc = structuredClone(getCrdtDoc<Project>('root'));

            await expect(
                executeAppAction({
                    type: 'deleteTime',
                    payload: { startBeat: 2, endBeat: 4, trackIds: [' t1 '] },
                })
            ).rejects.toThrow(refusal);
            expect(trackStore.value).toEqual(originalState);
            expect(getCrdtDoc<Project>('root')).toEqual(originalDoc);
            expect(undoStore.value?.past).toHaveLength(0);
            expect(undoStore.value?.future).toHaveLength(0);
            expect(countUndoEntriesIn(sessionStorage.getItem('sourdaw-undo-session'))).toBe(0);
        }
    );

    it('selected-track executeAppAction keeps its history payload free of a global replay plan', async () => {
        hydrateProductionContracts();
        arrangeJoinedOwners();
        warpStateStore.set({ states: {} });
        flushAutomergeStorageWrites();
        const original = durableOwners();
        const unselectedBefore = structuredClone({
            tracks: trackStore.value!.tracks.filter((track) => track.id !== 'track-1'),
            midi: midiStore.value,
        });

        await executeAppAction({
            type: 'deleteTime',
            payload: { startBeat: 2, endBeat: 6, trackIds: ['track-1'] },
        });

        const entry = undoStore.value?.past[0];
        expect(entry?.kind).toBe('action');
        if (entry?.kind !== 'action') {
            throw new Error('Expected action history');
        }
        expect(entry.action).toEqual({
            type: 'deleteTime',
            payload: { startBeat: 2, endBeat: 6, trackIds: ['track-1'] },
        });
        expect(entry.action.payload).not.toHaveProperty('replayPlan');
        expect(trackStore.value?.tracks.filter((track) => track.id !== 'track-1')).toEqual(unselectedBefore.tracks);
        expect(midiStore.value).toEqual(unselectedBefore.midi);

        const deleted = durableOwners();
        expect(deleted.tracks).not.toEqual(original.tracks);
        await undo();
        expectDurableOwners(original);
        await redo();
        expectDurableOwners(deleted);
        expectAuthority();
    });

    it('refuses selected-track single dispatch carrying a global replay plan without writes or history', async () => {
        hydrateProductionContracts();
        arrangeComp(0, 10);
        const originalState = structuredClone(trackStore.value);
        const originalLane = structuredClone(takeLaneStore.value);
        const originalDoc = structuredClone(getCrdtDoc<Project>('root'));

        await expect(
            executeAppAction({
                type: 'deleteTime',
                payload: {
                    startBeat: 2,
                    endBeat: 6,
                    trackIds: ['track-1'],
                    replayPlan: globalDeleteReplayPlan(2, 6),
                },
            })
        ).rejects.toThrow('Selected-track Delete Time cannot carry a global replay plan');
        expect(trackStore.value).toEqual(originalState);
        expect(takeLaneStore.value).toEqual(originalLane);
        expect(getCrdtDoc<Project>('root')).toEqual(originalDoc);
        expect(undoStore.value?.past).toHaveLength(0);
        expect(undoStore.value?.future).toHaveLength(0);
        expect(countUndoEntriesIn(sessionStorage.getItem('sourdaw-undo-session'))).toBe(0);
    });

    it('refuses selected-track batch validation carrying a global replay plan without writes or history', async () => {
        hydrateProductionContracts();
        arrangeComp(0, 10);
        const originalState = structuredClone(trackStore.value);
        const originalLane = structuredClone(takeLaneStore.value);
        const originalDoc = structuredClone(getCrdtDoc<Project>('root'));

        const result = await executeAppActionBatch([
            {
                type: 'deleteTime',
                payload: {
                    startBeat: 2,
                    endBeat: 6,
                    trackIds: ['track-1'],
                    replayPlan: globalDeleteReplayPlan(2, 6),
                },
            },
        ]);
        expect(result).toMatchObject({
            status: 'conflicted',
            reason: expect.stringContaining('Selected-track Delete Time cannot carry a global replay plan'),
        });
        expect(trackStore.value).toEqual(originalState);
        expect(takeLaneStore.value).toEqual(originalLane);
        expect(getCrdtDoc<Project>('root')).toEqual(originalDoc);
        expect(undoStore.value?.past).toHaveLength(0);
        expect(undoStore.value?.future).toHaveLength(0);
        expect(countUndoEntriesIn(sessionStorage.getItem('sourdaw-undo-session'))).toBe(0);
    });

    it('global deleteTime still materializes and records its replay plan', async () => {
        hydrateProductionContracts();
        arrangeJoinedOwners();

        await executeAppAction({ type: 'deleteTime', payload: { startBeat: 2, endBeat: 6 } });

        const entry = undoStore.value?.past[0];
        expect(entry?.kind).toBe('action');
        if (entry?.kind !== 'action') {
            throw new Error('Expected action history');
        }
        expect(entry.action.type).toBe('deleteTime');
        if (entry.action.type !== 'deleteTime') {
            throw new Error('Expected deleteTime history');
        }
        const replayPlan = entry.action.payload.replayPlan;
        expect(replayPlan).toMatchObject({
            version: 1,
            operation: { type: 'delete', startBeat: 2, endBeat: 6 },
            midi: { version: 1 },
        });
        expect(Array.isArray(replayPlan?.clips)).toBe(true);
    });

    it('persists selected-track deleteTimeRange across CRDT save/load and rehydration while leaving unselected peer tracks untouched', async () => {
        hydrateProductionContracts();
        arrangeJoinedOwners();
        const peerClip = ClipDummy.create({
            id: 'peer-clip',
            trackId: 'peer-track',
            type: 'audio',
            startBeat: 2,
            endBeat: 8,
            audioBufferId: 'peer-buffer',
        });
        trackStore.set({
            tracks: [
                ...trackStore.value!.tracks,
                TrackDummy.create({ id: 'peer-track', kind: 'audio', clips: [peerClip] }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        warpStateStore.set({ states: {} });
        flushAutomergeStorageWrites();
        const original = durableOwners();
        const originalDoc = structuredClone(getCrdtDoc<Project>('root'));

        await deleteTimeRange(2, 6, ['track-1']);
        const entry = undoStore.value?.past[0];
        expect(entry?.kind).toBe('action');
        if (entry?.kind !== 'action') {
            throw new Error('Expected action history');
        }
        expect(entry.action.payload).not.toHaveProperty('replayPlan');
        await vi.waitFor(() => expect(countUndoEntriesIn(sessionStorage.getItem('sourdaw-undo-session'))).toBe(1));
        flushAutomergeStorageWrites();

        const saved: unknown = JSON.parse(sessionStorage.getItem('sourdaw-undo-session')!);
        expect(saved).toMatchObject({
            past: [
                {
                    action: {
                        type: 'deleteTime',
                        payload: { startBeat: 2, endBeat: 6, trackIds: ['track-1'] },
                    },
                },
            ],
        });

        const deleted = durableOwners();
        const deletedDoc = structuredClone(getCrdtDoc<Project>('root'));
        // Unselected tracks (midi-track and peer-track) must remain untouched.
        expect(deleted.tracks.find((t) => t.id === 'peer-track')?.clips).toEqual([peerClip]);
        expect(deleted.tracks.find((t) => t.id === 'midi-track')).toEqual(
            original.tracks.find((t) => t.id === 'midi-track')
        );
        expect(deleted.midi).toEqual(original.midi);

        const reload = () => {
            flushAutomergeStorageWrites();
            const doc = getCrdtDoc<Project>('root')!;
            replaceCrdtDocInLineage({ id: 'root', doc: Automerge.load<Project>(Automerge.save(doc)) });
            projectCrdtToStores({ resetProjections: true });
            hydrateProductionContracts();
        };

        reload();
        expect(undoStore.value?.past).toHaveLength(1);
        expect((await undo()).headConsumed).toBe(true);
        flushAutomergeStorageWrites();
        expectDurableOwners(original);
        expect(getCrdtDoc<Project>('root')).toEqual(originalDoc);

        await vi.waitFor(() => expect(undoStore.value?.future).toHaveLength(1));
        reload();
        expect(undoStore.value?.future).toHaveLength(1);
        await redo();
        flushAutomergeStorageWrites();
        expectDurableOwners(deleted);
        expect(getCrdtDoc<Project>('root')).toEqual(deletedDoc);
    });

    it('drops a selected-track Delete Time session entry when scope, trackIds, or unselected track state is tampered', async () => {
        hydrateProductionContracts();
        const peerClip = ClipDummy.create({
            id: 'peer-clip',
            trackId: 'peer-track',
            type: 'audio',
            startBeat: 2,
            endBeat: 8,
            audioBufferId: 'peer-buffer',
        });
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'track-1',
                    kind: 'audio',
                    clips: [ClipDummy.create({ id: 'sel-clip', trackId: 'track-1', startBeat: 2, endBeat: 6 })],
                }),
                TrackDummy.create({
                    id: 'peer-track',
                    kind: 'audio',
                    clips: [peerClip],
                }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        flushAutomergeStorageWrites();

        await deleteTimeRange(2, 6, ['track-1']);
        await vi.waitFor(() => expect(countUndoEntriesIn(sessionStorage.getItem('sourdaw-undo-session'))).toBe(1));
        const baselineRaw = sessionStorage.getItem('sourdaw-undo-session')!;

        const requireObjectProp = (target: unknown, key: string): object => {
            if (typeof target !== 'object' || target === null) {
                throw new Error(`Expected object while reading ${key}`);
            }
            const value: unknown = Reflect.get(target, key);
            if (typeof value !== 'object' || value === null) {
                throw new Error(`Expected object property ${key}`);
            }
            return value;
        };
        const getFirstPastEntry = (raw: string): { root: unknown; entry: object } => {
            const root: unknown = JSON.parse(raw);
            const past = typeof root === 'object' && root !== null ? Reflect.get(root, 'past') : undefined;
            if (!Array.isArray(past) || typeof past[0] !== 'object' || past[0] === null) {
                throw new Error('Expected non-empty undo session past array');
            }
            const entry: object = past[0];
            return { root, entry };
        };

        // 1. Tampered trackIds: empty, duplicate, untrimmed, or narrowed so an unselected track changed
        for (const badTrackIds of [[], ['track-1', 'track-1'], [' track-1 '], ['other-only']]) {
            const { root, entry } = getFirstPastEntry(baselineRaw);
            const payload = requireObjectProp(requireObjectProp(entry, 'action'), 'payload');
            Reflect.set(payload, 'trackIds', badTrackIds);
            sessionStorage.setItem('sourdaw-undo-session', JSON.stringify(root));
            projectCrdtToStores({ resetProjections: true });
            hydrateProductionContracts();
            expect(undoStore.value?.past).toEqual([]);
        }

        // 2. Tampered scope: global plan attached to selected-track deleteTime
        const tamperedScope = getFirstPastEntry(baselineRaw);
        const inversePlan = requireObjectProp(
            requireObjectProp(requireObjectProp(tamperedScope.entry, 'inverseAction'), 'payload'),
            'plan'
        );
        const redoPlan = requireObjectProp(
            requireObjectProp(requireObjectProp(tamperedScope.entry, 'redoAction'), 'payload'),
            'plan'
        );
        Reflect.set(inversePlan, 'scope', 'global');
        Reflect.set(redoPlan, 'scope', 'global');
        sessionStorage.setItem('sourdaw-undo-session', JSON.stringify(tamperedScope.root));
        projectCrdtToStores({ resetProjections: true });
        hydrateProductionContracts();
        expect(undoStore.value?.past).toEqual([]);

        // 3. Control: untampered entry still hydrates cleanly
        sessionStorage.setItem('sourdaw-undo-session', baselineRaw);
        projectCrdtToStores({ resetProjections: true });
        hydrateProductionContracts();
        expect(undoStore.value?.past).toHaveLength(1);
    });

    it('drops a selected-track Delete Time session entry when midi, automation, or takeLanes.retiredLanes touches unselected owners', async () => {
        hydrateProductionContracts();
        arrangeJoinedOwners();
        const retiredTake = createTake('gone', 'Gone take', 3, 5);
        const tileAudioSource = {
            startBeat: 3,
            audioOffsetSeconds: 0,
            audioLoopStartSeconds: 0,
            audioLoopPassEntrySeconds: 0,
            audioLoopPassOriginBeat: 3,
            loopOriginBeat: 3,
            loopLength: 2,
        };
        takeLaneStore.set({
            lanes: [
                {
                    ...lane(),
                    takes: [retiredTake],
                    activeCompRegions: [{ startBeat: 3, endBeat: 5, takeId: retiredTake.id }],
                    baseGapAudioSources: [{ clipId: 'gone', startBeat: 3, endBeat: 5, audioSource: tileAudioSource }],
                },
            ],
        });
        const peerClip = ClipDummy.create({
            id: 'peer-clip',
            trackId: 'peer-track',
            type: 'audio',
            startBeat: 2,
            endBeat: 8,
            audioBufferId: 'peer-buffer',
        });
        const selectedMidiClip = ClipDummy.create({
            id: 'sel-midi',
            trackId: 'track-1',
            type: 'midi',
            startBeat: 3,
            endBeat: 5,
        });
        const tracksWithSelMidi = trackStore.value!.tracks.map((track) =>
            track.id === 'track-1' ? { ...track, clips: [...track.clips, selectedMidiClip] } : track
        );
        trackStore.set({
            tracks: [...tracksWithSelMidi, TrackDummy.create({ id: 'peer-track', kind: 'audio', clips: [peerClip] })],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        mutateCrdtDoc<Project>({
            id: 'root',
            changeFn: (project) => {
                project.midi.notesByClipId['sel-midi'] = [
                    { id: 'sel-note', pitch: 60, startBeat: 0.5, duration: 0.5, velocity: 90 },
                ];
                project.automation.lanes.push({
                    id: 'peer-auto',
                    trackId: 'peer-track',
                    clipId: 'peer-clip',
                    parameterId: 'pan',
                    parameterName: 'Pan',
                    points: [{ beat: 3, value: 0.25, curve: 'linear', tension: 0 }],
                    objects: [],
                    visible: true,
                    enabled: true,
                    collapsed: false,
                    minValue: -1,
                    maxValue: 1,
                });
            },
        });
        flushAutomergeStorageWrites();

        await deleteTimeRange(2, 6, ['track-1']);
        await vi.waitFor(() => expect(countUndoEntriesIn(sessionStorage.getItem('sourdaw-undo-session'))).toBe(1));
        const baselineRaw = sessionStorage.getItem('sourdaw-undo-session')!;

        const parseFirstEntry = (raw: string) => {
            const root: Record<string, unknown> = JSON.parse(raw);
            const past = root.past as Array<Record<string, unknown>>;
            const entry = past[0]!;
            const inversePayload = (entry.inverseAction as Record<string, unknown>).payload as Record<string, unknown>;
            const redoPayload = (entry.redoAction as Record<string, unknown>).payload as Record<string, unknown>;
            const inversePlan = inversePayload.plan as Record<string, unknown>;
            return { root, entry, inversePlan, redoPayload };
        };

        const syncRedoAndReload = (
            root: Record<string, unknown>,
            inversePlan: Record<string, unknown>,
            redoPayload: Record<string, unknown>
        ) => {
            redoPayload.plan = reverseRestorePlan(inversePlan);
            expect(isRestoreTimeOperationSessionPayload({ plan: inversePlan })).toBe(true);
            sessionStorage.setItem('sourdaw-undo-session', JSON.stringify(root));
            projectCrdtToStores({ resetProjections: true });
            hydrateProductionContracts();
        };

        const unwrapNodePlan = (rawPlan: unknown): Record<string, unknown> => {
            const obj = rawPlan as Record<string, unknown>;
            if (Object.hasOwn(obj, 'expected') && Object.hasOwn(obj, 'replacement')) {
                return obj;
            }
            return timeOperationStateCodec.decodeOpaqueJsonPlan(rawPlan)!;
        };

        const rewrapNodePlan = (rawPlan: unknown, mutated: Record<string, unknown>): unknown => {
            const obj = rawPlan as Record<string, unknown>;
            if (Object.hasOwn(obj, 'expected') && Object.hasOwn(obj, 'replacement')) {
                return mutated;
            }
            return timeOperationStateCodec.encodeOpaqueJsonPlan(mutated)!;
        };

        type MidiNode = {
            type: string;
            entries?: Array<{ key?: string; index?: number; value: MidiNode }>;
            length?: number;
            value?: unknown;
        };
        const findObjEntry = (node: MidiNode, key: string): MidiNode => {
            const found = node.entries?.find((entry) => entry.key === key);
            if (!found) {
                throw new Error(`Missing MIDI node entry ${key}`);
            }
            return found.value;
        };

        // 1a. Tampered midi on unselected peer clip ('midi-source' on unselected 'midi-track')
        {
            const { root, inversePlan, redoPayload } = parseFirstEntry(baselineRaw);
            const midiPlan = unwrapNodePlan(inversePlan.midi);
            const expectedNode = structuredClone(midiPlan.expected) as MidiNode;
            const notesByClip = findObjEntry(expectedNode, 'notesByClipId');
            const peerClipNotes = findObjEntry(notesByClip, 'midi-source');
            const firstNote = peerClipNotes.entries?.[0]?.value;
            findObjEntry(firstNote!, 'pitch').value = 72;
            midiPlan.expected = expectedNode;
            inversePlan.midi = rewrapNodePlan(inversePlan.midi, midiPlan);
            syncRedoAndReload(root, inversePlan, redoPayload);
            expect(undoStore.value?.past).toEqual([]);
        }

        // 1b. Tampered midi probabilitySeed
        {
            const { root, inversePlan, redoPayload } = parseFirstEntry(baselineRaw);
            const midiPlan = unwrapNodePlan(inversePlan.midi);
            const expectedNode = structuredClone(midiPlan.expected) as MidiNode;
            findObjEntry(expectedNode, 'probabilitySeed').value = 999;
            midiPlan.expected = expectedNode;
            inversePlan.midi = rewrapNodePlan(inversePlan.midi, midiPlan);
            syncRedoAndReload(root, inversePlan, redoPayload);
            expect(undoStore.value?.past).toEqual([]);
        }

        // 1c. Tampered midi migratedAbsoluteNoteClipIds referencing unselected peer clip
        {
            const { root, inversePlan, redoPayload } = parseFirstEntry(baselineRaw);
            const midiPlan = unwrapNodePlan(inversePlan.midi);
            const expectedNode = structuredClone(midiPlan.expected) as MidiNode;
            const entries = expectedNode.entries ?? [];
            const existing = entries.find((entry) => entry.key === 'migratedAbsoluteNoteClipIds');
            const migratedValue: MidiNode = {
                type: 'array',
                length: 1,
                entries: [{ index: 0, value: { type: 'string', value: 'midi-source' } }],
            };
            if (existing) {
                existing.value = migratedValue;
            } else {
                entries.push({ key: 'migratedAbsoluteNoteClipIds', value: migratedValue });
                entries.sort((left, right) => {
                    if (left.key! < right.key!) {
                        return -1;
                    }
                    return left.key! > right.key! ? 1 : 0;
                });
                expectedNode.entries = entries;
            }
            midiPlan.expected = expectedNode;
            inversePlan.midi = rewrapNodePlan(inversePlan.midi, midiPlan);
            syncRedoAndReload(root, inversePlan, redoPayload);
            expect(undoStore.value?.past).toEqual([]);
        }

        // 2a. Tampered automation: track-level lane added to expected.lanes
        {
            const { root, inversePlan, redoPayload } = parseFirstEntry(baselineRaw);
            const autoPlan = unwrapNodePlan(inversePlan.automation);
            const expectedState = autoPlan.expected as { lanes: Array<Record<string, unknown>> };
            expectedState.lanes.push({
                id: 'track-level-tamper',
                trackId: 'track-1',
                parameterId: 'volume',
                parameterName: 'Volume',
                points: [{ beat: 0, value: 0.8, curve: 'linear', tension: 0 }],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: 0,
                maxValue: 1,
            });
            inversePlan.automation = rewrapNodePlan(inversePlan.automation, autoPlan);
            syncRedoAndReload(root, inversePlan, redoPayload);
            expect(undoStore.value?.past).toEqual([]);
        }

        // 2b. Tampered automation: unselected peer-track lane modified
        {
            const { root, inversePlan, redoPayload } = parseFirstEntry(baselineRaw);
            const autoPlan = unwrapNodePlan(inversePlan.automation);
            const expectedState = autoPlan.expected as { lanes: Array<Record<string, unknown>> };
            const peerLane = expectedState.lanes.find((candidate) => candidate.trackId === 'peer-track')!;
            (peerLane.points as Array<{ value: number }>)[0]!.value = 0.75;
            inversePlan.automation = rewrapNodePlan(inversePlan.automation, autoPlan);
            syncRedoAndReload(root, inversePlan, redoPayload);
            expect(undoStore.value?.past).toEqual([]);
        }

        // 3a. Tampered takeLanes.retiredLanes: lane.trackId targeting 'peer-track'
        {
            const { root, inversePlan, redoPayload } = parseFirstEntry(baselineRaw);
            const takeLanes = inversePlan.takeLanes as { retiredLanes: Array<{ lane: { trackId: string } }> };
            takeLanes.retiredLanes[0]!.lane.trackId = 'peer-track';
            syncRedoAndReload(root, inversePlan, redoPayload);
            expect(undoStore.value?.past).toEqual([]);
        }

        // 3b. Tampered takeLanes.retiredLanes: retiredTakeIds and retiredBaseGapAudioSources naming peer clip
        {
            const { root, inversePlan, redoPayload } = parseFirstEntry(baselineRaw);
            const takeLanes = inversePlan.takeLanes as {
                retiredLanes: Array<{
                    lane: { takes: Array<Record<string, unknown>> };
                    retiredTakeIds?: string[];
                    retiredBaseGapAudioSources?: Array<{ clipId: string; startBeat: number; endBeat: number }>;
                }>;
            };
            const peerTake = createTake('peer-clip', 'Peer take', 2, 4);
            takeLanes.retiredLanes[0]!.lane.takes.push(peerTake);
            takeLanes.retiredLanes[0]!.retiredTakeIds = [peerTake.id];
            syncRedoAndReload(root, inversePlan, redoPayload);
            expect(undoStore.value?.past).toEqual([]);
        }

        {
            const { root, inversePlan, redoPayload } = parseFirstEntry(baselineRaw);
            const takeLanes = inversePlan.takeLanes as {
                retiredLanes: Array<{
                    retiredBaseGapAudioSources?: AudioSourceTile[];
                }>;
            };
            takeLanes.retiredLanes[0]!.retiredBaseGapAudioSources = [
                { clipId: 'peer-clip', startBeat: 2, endBeat: 4, audioSource: tileAudioSource },
            ];
            syncRedoAndReload(root, inversePlan, redoPayload);
            expect(undoStore.value?.past).toEqual([]);
        }

        // 3c. Tampered takeLanes.reKeyedLanes: trackId targeting 'peer-track' and mismatched unselected regions
        {
            const { root, inversePlan, redoPayload } = parseFirstEntry(baselineRaw);
            const takeLanes = inversePlan.takeLanes as {
                reKeyedLanes: Array<{ trackId: string }>;
            };
            expect(takeLanes.reKeyedLanes.length).toBeGreaterThan(0);
            takeLanes.reKeyedLanes[0]!.trackId = 'peer-track';
            syncRedoAndReload(root, inversePlan, redoPayload);
            expect(undoStore.value?.past).toEqual([]);
        }

        {
            const { root, inversePlan, redoPayload } = parseFirstEntry(baselineRaw);
            const takeLanes = inversePlan.takeLanes as {
                reKeyedLanes: Array<{
                    takesBefore: Array<Record<string, unknown>>;
                    takesAfter: Array<Record<string, unknown>>;
                    regionsBefore: Array<{ startBeat: number; endBeat: number; takeId: string }>;
                    regionsAfter: Array<{ startBeat: number; endBeat: number; takeId: string }>;
                }>;
            };
            const peerTake = createTake('peer-clip', 'Peer take', 20, 22);
            takeLanes.reKeyedLanes[0]!.takesBefore.push(peerTake);
            takeLanes.reKeyedLanes[0]!.takesAfter.push(structuredClone(peerTake));
            takeLanes.reKeyedLanes[0]!.regionsBefore.push({ startBeat: 20, endBeat: 22, takeId: peerTake.id });
            syncRedoAndReload(root, inversePlan, redoPayload);
            expect(undoStore.value?.past).toEqual([]);
        }

        {
            const { root, inversePlan, redoPayload } = parseFirstEntry(baselineRaw);
            const takeLanes = inversePlan.takeLanes as {
                reKeyedLanes: Array<{
                    takesBefore: Array<Record<string, unknown>>;
                    takesAfter: Array<Record<string, unknown>>;
                    regionsBefore: Array<{ startBeat: number; endBeat: number; takeId: string }>;
                    regionsAfter: Array<{ startBeat: number; endBeat: number; takeId: string }>;
                }>;
            };
            const peerTake = createTake('peer-clip', 'Peer take', 20, 22);
            takeLanes.reKeyedLanes[0]!.takesBefore.push(peerTake);
            takeLanes.reKeyedLanes[0]!.takesAfter.push(structuredClone(peerTake));
            takeLanes.reKeyedLanes[0]!.regionsAfter.push({ startBeat: 20, endBeat: 22, takeId: peerTake.id });
            syncRedoAndReload(root, inversePlan, redoPayload);
            expect(undoStore.value?.past).toEqual([]);
        }

        // 3d. Tampered clipSatellites: entry targeting unselected 'peer-clip'
        {
            const { root, inversePlan, redoPayload } = parseFirstEntry(baselineRaw);
            const satPlan = unwrapNodePlan(inversePlan.clipSatellites);
            type SatEntry = { clipId: string; gainEnvelope: { clipId: string } | null };
            const expectedState = satPlan.expected as { entries: SatEntry[] };
            const replacementState = satPlan.replacement as { entries: SatEntry[] };
            for (const entry of [expectedState.entries[0]!, replacementState.entries[0]!]) {
                entry.clipId = 'peer-clip';
                if (entry.gainEnvelope) {
                    entry.gainEnvelope.clipId = 'peer-clip';
                }
            }
            inversePlan.clipSatellites = rewrapNodePlan(inversePlan.clipSatellites, satPlan);
            syncRedoAndReload(root, inversePlan, redoPayload);
            expect(undoStore.value?.past).toEqual([]);
        }

        // 3d (pure scope guard). Identical peer entry passes satelliteWritesMatchDeletedRange and is rejected by clipSatellitesTouchesOnlySelected
        {
            const { root, inversePlan, redoPayload } = parseFirstEntry(baselineRaw);
            const satPlan = unwrapNodePlan(inversePlan.clipSatellites);
            type PeerSatEntry = { clipId: string; gainEnvelope: null; warpState: null };
            const expectedState = satPlan.expected as { entries: PeerSatEntry[] };
            const replacementState = satPlan.replacement as { entries: PeerSatEntry[] };
            const peerEntry: PeerSatEntry = { clipId: 'peer-clip', gainEnvelope: null, warpState: null };
            expectedState.entries.push(structuredClone(peerEntry));
            replacementState.entries.push(structuredClone(peerEntry));
            inversePlan.clipSatellites = rewrapNodePlan(inversePlan.clipSatellites, satPlan);
            syncRedoAndReload(root, inversePlan, redoPayload);
            expect(undoStore.value?.past).toEqual([]);
        }

        // 3e. Conflicting lane.id across retiredLanes and reKeyedLanes on 'track-1'
        {
            const { root, inversePlan, redoPayload } = parseFirstEntry(baselineRaw);
            const takeLanes = inversePlan.takeLanes as {
                retiredLanes: Array<{ lane: { id: string } }>;
            };
            takeLanes.retiredLanes[0]!.lane.id = 'conflicting-retired-lane';
            syncRedoAndReload(root, inversePlan, redoPayload);
            expect(undoStore.value?.past).toEqual([]);
        }

        // 3f. Duplicate take.id in takeLanes.retiredLanes[0].lane.takes
        {
            const { root, inversePlan, redoPayload } = parseFirstEntry(baselineRaw);
            const takeLanes = inversePlan.takeLanes as {
                retiredLanes: Array<{
                    lane: { takes: Array<Record<string, unknown>> };
                    retiredTakeIds?: string[];
                }>;
            };
            const dupTake = { ...createTake('peer-clip', 'Peer dup take', 2, 4), id: retiredTake.id };
            takeLanes.retiredLanes[0]!.lane.takes.unshift(dupTake);
            takeLanes.retiredLanes[0]!.retiredTakeIds = [retiredTake.id];
            syncRedoAndReload(root, inversePlan, redoPayload);
            expect(undoStore.value?.past).toEqual([]);
        }

        // 3g. Duplicate take.id in takeLanes.reKeyedLanes[0].takesBefore / takesAfter
        {
            const { root, inversePlan, redoPayload } = parseFirstEntry(baselineRaw);
            const takeLanes = inversePlan.takeLanes as {
                reKeyedLanes: Array<{
                    takesBefore: Array<Record<string, unknown>>;
                    takesAfter: Array<Record<string, unknown>>;
                }>;
            };
            const peerDup = { ...createTake('peer-clip', 'Peer dup rekey', 20, 22), id: 'dup-rekey-take' };
            const selDup = { ...createTake('gone', 'Selected dup rekey', 3, 5), id: 'dup-rekey-take' };
            takeLanes.reKeyedLanes[0]!.takesBefore.push(peerDup, selDup);
            takeLanes.reKeyedLanes[0]!.takesAfter.push(structuredClone(peerDup), structuredClone(selDup));
            syncRedoAndReload(root, inversePlan, redoPayload);
            expect(undoStore.value?.past).toEqual([]);
        }

        // 3h. Duplicate take.id across a second retired lane with unique lane and track identities
        {
            const { root, inversePlan, redoPayload } = parseFirstEntry(baselineRaw);
            const takeLanes = inversePlan.takeLanes as {
                retiredLanes: Array<{
                    laneIndex: number;
                    lane: {
                        id: string;
                        trackId: string;
                        takes: Array<Record<string, unknown>>;
                        activeCompRegions: unknown[];
                        baseGapAudioSources?: unknown[];
                    };
                    retiredTakeIds?: string[];
                }>;
            };
            const duplicateLane = structuredClone(takeLanes.retiredLanes[0]!.lane);
            duplicateLane.id = 'duplicate-retired-lane';
            duplicateLane.trackId = 'peer-track';
            duplicateLane.takes = [{ ...retiredTake, clipId: 'gone' }];
            duplicateLane.activeCompRegions = [];
            duplicateLane.baseGapAudioSources = [];
            takeLanes.retiredLanes.push({
                laneIndex: 1,
                lane: duplicateLane,
                retiredTakeIds: [retiredTake.id],
            });
            syncRedoAndReload(root, inversePlan, redoPayload);
            expect(undoStore.value?.past).toEqual([]);
        }

        // 3i. The same take id owned by a different clip in the retired and re-keyed pre-state captures
        {
            const { root, inversePlan, redoPayload } = parseFirstEntry(baselineRaw);
            const takeLanes = inversePlan.takeLanes as {
                retiredLanes: Array<{ lane: { id: string } }>;
                reKeyedLanes: Array<{
                    laneId: string;
                    takesBefore: Array<Record<string, unknown>>;
                }>;
            };
            const retiredLaneId = takeLanes.retiredLanes[0]!.lane.id;
            const transition = takeLanes.reKeyedLanes.find((candidate) => candidate.laneId === retiredLaneId);
            if (!transition) {
                throw new Error('Expected the retired take lane to have a re-keyed transition');
            }
            const reKeyedTake = transition.takesBefore.find((take) => take.id === retiredTake.id);
            if (!reKeyedTake) {
                throw new Error('Expected the re-keyed transition to contain the retired take');
            }
            reKeyedTake.clipId = 'sel-midi';
            syncRedoAndReload(root, inversePlan, redoPayload);
            expect(undoStore.value?.past).toEqual([]);
        }

        // 4. Control: untampered entry with active midi, automation, and takeLanes.retiredLanes still hydrates
        sessionStorage.setItem('sourdaw-undo-session', baselineRaw);
        projectCrdtToStores({ resetProjections: true });
        hydrateProductionContracts();
        expect(undoStore.value?.past).toHaveLength(1);
    }, 15_000);

    it('restores a take whose clip moved to a selected track after selected-range delete and reload', async () => {
        hydrateProductionContracts();
        const movedClip = ClipDummy.create({
            id: 'moved-clip',
            trackId: 'track-1',
            type: 'audio',
            startBeat: 0,
            endBeat: 4,
            audioBufferId: 'moved-buffer',
        });
        const movedTake = createTake('moved-clip', 'Moved take', 0, 4);
        // The moveClips route carries the clip to track-1 and leaves its take
        // lane on track-2, so the selected deletion retires the take from an
        // unselected host lane while the clip itself belongs to track-1.
        const oldTrackLane: TakeLane = {
            ...createTakeLane('track-2'),
            takes: [movedTake],
            activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: movedTake.id }],
        };
        trackStore.set({
            tracks: [
                TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [movedClip] }),
                TrackDummy.create({ id: 'track-2', kind: 'audio', clips: [] }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        takeLaneStore.set({ lanes: [oldTrackLane] });
        midiStore.set(defaultMidiStoreState);
        automationStore.set({ lanes: [] });
        gainEnvelopeStore.set({ envelopes: {} });
        warpStateStore.set({ states: {} });
        flushAutomergeStorageWrites();
        const original = durableOwners();

        await deleteTimeRange(0, 4, ['track-1']);
        await vi.waitFor(() => expect(countUndoEntriesIn(sessionStorage.getItem('sourdaw-undo-session'))).toBe(1));
        flushAutomergeStorageWrites();
        expect(trackStore.value?.tracks.find((track) => track.id === 'track-1')?.clips).toEqual([]);
        expect(takeLaneStore.value?.lanes).toEqual([]);

        const reload = () => {
            flushAutomergeStorageWrites();
            const doc = getCrdtDoc<Project>('root')!;
            replaceCrdtDocInLineage({ id: 'root', doc: Automerge.load<Project>(Automerge.save(doc)) });
            projectCrdtToStores({ resetProjections: true });
            hydrateProductionContracts();
        };

        reload();
        expect(undoStore.value?.past).toHaveLength(1);
        expect(isDeleteTimeSessionEntry(undoStore.value?.past[0] as HandlerSessionActionEntry)).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        flushAutomergeStorageWrites();
        expectDurableOwners(original);
    });

    it('trims an unselected-clip take region on a selected track by the deleted range across reload and undo', async () => {
        hydrateProductionContracts();
        const selectedClip = ClipDummy.create({
            id: 'sel-clip',
            trackId: 'track-1',
            type: 'audio',
            startBeat: 0,
            endBeat: 10,
            audioBufferId: 'sel-buffer',
        });
        const movedClip = ClipDummy.create({
            id: 'moved-clip',
            trackId: 'track-2',
            type: 'audio',
            startBeat: 0,
            endBeat: 10,
            audioBufferId: 'moved-buffer',
        });
        const movedTake = createTake('moved-clip', 'Moved take', 0, 10);
        // moveClips left this take lane on the selected track after its clip
        // moved away, so the deletion must trim the unselected-clip region.
        const selectedTrackLane: TakeLane = {
            ...createTakeLane('track-1'),
            takes: [movedTake],
            activeCompRegions: [{ startBeat: 0, endBeat: 10, takeId: movedTake.id }],
        };
        trackStore.set({
            tracks: [
                TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [selectedClip] }),
                TrackDummy.create({ id: 'track-2', kind: 'audio', clips: [movedClip] }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        takeLaneStore.set({ lanes: [selectedTrackLane] });
        midiStore.set(defaultMidiStoreState);
        automationStore.set({ lanes: [] });
        gainEnvelopeStore.set({ envelopes: {} });
        warpStateStore.set({ states: {} });
        flushAutomergeStorageWrites();
        const original = durableOwners();

        await deleteTimeRange(3, 7, ['track-1']);
        await vi.waitFor(() => expect(countUndoEntriesIn(sessionStorage.getItem('sourdaw-undo-session'))).toBe(1));
        flushAutomergeStorageWrites();
        const trimmedLane = takeLaneStore.value?.lanes.find((lane) => lane.trackId === 'track-1');
        expect(trimmedLane?.takes.map((take) => take.id)).toEqual([movedTake.id]);
        expect(trimmedLane?.activeCompRegions).toEqual([
            { startBeat: 0, endBeat: 3, takeId: movedTake.id },
            { startBeat: 7, endBeat: 10, takeId: movedTake.id },
        ]);

        const reload = () => {
            flushAutomergeStorageWrites();
            const doc = getCrdtDoc<Project>('root')!;
            replaceCrdtDocInLineage({ id: 'root', doc: Automerge.load<Project>(Automerge.save(doc)) });
            projectCrdtToStores({ resetProjections: true });
            hydrateProductionContracts();
        };

        reload();
        expect(undoStore.value?.past).toHaveLength(1);
        expect(isDeleteTimeSessionEntry(undoStore.value?.past[0] as HandlerSessionActionEntry)).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        flushAutomergeStorageWrites();
        expectDurableOwners(original);
    });

    it('refuses live undo when a retired lane id collides with a different track lane in takeLaneStore', async () => {
        hydrateProductionContracts();
        const goneClip = ClipDummy.create({ id: 'gone', trackId: 'track-1', startBeat: 3, endBeat: 5 });
        const peerClip = ClipDummy.create({ id: 'peer-clip', trackId: 'peer-track', startBeat: 2, endBeat: 8 });
        const retiredTake = createTake('gone', 'Gone take', 3, 5);
        trackStore.set({
            tracks: [
                TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [goneClip] }),
                TrackDummy.create({ id: 'peer-track', kind: 'audio', clips: [peerClip] }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        takeLaneStore.set({
            lanes: [
                {
                    ...createTakeLane('track-1'),
                    id: 'shared-lane',
                    takes: [retiredTake],
                    activeCompRegions: [{ startBeat: 3, endBeat: 5, takeId: retiredTake.id }],
                },
            ],
        });
        midiStore.set(defaultMidiStoreState);
        automationStore.set({ lanes: [] });
        gainEnvelopeStore.set({ envelopes: {} });
        warpStateStore.set({ states: {} });
        flushAutomergeStorageWrites();

        await deleteTimeRange(2, 6, ['track-1']);
        flushAutomergeStorageWrites();
        expect(takeLaneStore.value?.lanes).toEqual([]);
        expect(undoStore.value?.past).toHaveLength(1);

        const peerTake = createTake('peer-clip', 'Peer take', 2, 8);
        const livePeerLane: TakeLane = {
            ...createTakeLane('peer-track'),
            id: 'shared-lane',
            takes: [peerTake],
            activeCompRegions: [{ startBeat: 2, endBeat: 8, takeId: peerTake.id }],
        };
        takeLaneStore.set({ lanes: [livePeerLane] });
        flushAutomergeStorageWrites();
        const afterPeerLane = durableOwners();

        const undoResult = await undo();
        flushAutomergeStorageWrites();
        expect(undoResult.headConsumed).toBe(false);
        expectDurableOwners(afterPeerLane);
    });

    async function verifySelectedSpanningSatelliteRoundTrip(
        clipOverrides: Parameters<typeof ClipDummy.create>[0] = {}
    ) {
        hydrateProductionContracts();
        const spanning = ClipDummy.create({
            id: 'span-sat',
            trackId: 'track-1',
            type: 'audio',
            startBeat: 0,
            endBeat: 10,
            audioBufferId: 'span-buffer',
            ...clipOverrides,
        });
        const peerClip = ClipDummy.create({
            id: 'peer-clip',
            trackId: 'peer-track',
            type: 'audio',
            startBeat: 2,
            endBeat: 8,
            audioBufferId: 'peer-buffer',
        });
        trackStore.set({
            tracks: [
                TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [spanning] }),
                TrackDummy.create({ id: 'peer-track', kind: 'audio', clips: [peerClip] }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        takeLaneStore.set({ lanes: [] });
        midiStore.set(defaultMidiStoreState);
        automationStore.set({ lanes: [] });
        gainEnvelopeStore.set({
            envelopes: {
                'span-sat': {
                    clipId: 'span-sat',
                    enabled: true,
                    points: [
                        { id: 'p0', beatOffset: 0, gainDb: 0 },
                        { id: 'p1', beatOffset: 8, gainDb: -6 },
                    ],
                },
            },
        });
        setWarpState('span-sat', {
            enabled: true,
            markers: [
                { id: 'w1', originalBeat: 1, warpedBeat: 1.5 },
                { id: 'w2', originalBeat: 7, warpedBeat: 7.5 },
            ],
            stretchMode: 'phase-vocoder',
            originalTempo: 120,
        });
        flushAutomergeStorageWrites();

        const original = durableOwners();
        const originalDoc = structuredClone(getCrdtDoc<Project>('root'));

        await deleteTimeRange(2, 6, ['track-1']);
        await vi.waitFor(() => expect(countUndoEntriesIn(sessionStorage.getItem('sourdaw-undo-session'))).toBe(1));
        flushAutomergeStorageWrites();

        const deleted = durableOwners();
        const deletedDoc = structuredClone(getCrdtDoc<Project>('root'));
        const rightFragment = deleted.tracks.find((t) => t.id === 'track-1')?.clips.find((c) => c.id !== 'span-sat');
        if (!rightFragment) {
            throw new Error('Expected spanning right fragment');
        }
        expect(deleted.gainEnvelopes.envelopes[rightFragment.id]).toBeDefined();
        expect(deleted.warpStates.states[rightFragment.id]).toBeDefined();

        const reload = () => {
            flushAutomergeStorageWrites();
            const doc = getCrdtDoc<Project>('root')!;
            replaceCrdtDocInLineage({ id: 'root', doc: Automerge.load<Project>(Automerge.save(doc)) });
            projectCrdtToStores({ resetProjections: true });
            hydrateProductionContracts();
        };

        reload();
        expect(undoStore.value?.past).toHaveLength(1);
        expect((await undo()).headConsumed).toBe(true);
        flushAutomergeStorageWrites();
        expectDurableOwners(original);
        expect(getCrdtDoc<Project>('root')).toEqual(originalDoc);

        await vi.waitFor(() => expect(undoStore.value?.future).toHaveLength(1));
        reload();
        expect(undoStore.value?.future).toHaveLength(1);
        await redo();
        flushAutomergeStorageWrites();
        expectDurableOwners(deleted);
        return deletedDoc;
    }

    it('persists selected-track deleteTimeRange over a spanning clip carrying gainEnvelope and warpState across CRDT save/load and reload', async () => {
        const deletedDoc = await verifySelectedSpanningSatelliteRoundTrip();
        expect(getCrdtDoc<Project>('root')).toEqual(deletedDoc);
    });

    it('persists selected-track deleteTimeRange over a looping spanning clip without configured loopLength across CRDT save/load and reload', async () => {
        const deletedDoc = await verifySelectedSpanningSatelliteRoundTrip({
            loopEnabled: true,
            loopLength: undefined,
            loopOriginBeat: 0,
        });
        expect(getCrdtDoc<Project>('root')).toEqual(deletedDoc);
    });

    it('preserves disjoint peer tempo and meter edits across Delete Time undo, redo, and reload', async () => {
        hydrateProductionContracts();
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'track-1',
                    kind: 'midi',
                    clips: [
                        ClipDummy.create({
                            id: 'clip-after',
                            trackId: 'track-1',
                            type: 'midi',
                            startBeat: 12,
                            endBeat: 16,
                        }),
                    ],
                }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        const initialTempo = [
            { id: 't0', beat: 0, tempo: 120, curve: 'instant' as const },
            { id: 't-cut', beat: 5, tempo: 150, curve: 'instant' as const },
            { id: 't-shift', beat: 12, tempo: 130, curve: 'instant' as const },
        ];
        const initialMeters = [
            { id: 'm0', beat: 0, numerator: 4, denominator: 4 },
            { id: 'm-cut', beat: 6, numerator: 3, denominator: 4 },
            { id: 'm-shift', beat: 12, numerator: 5, denominator: 4 },
        ];
        tempoMapStore.set({ changes: initialTempo });
        timeSignatureMapStore.set({ changes: initialMeters });
        flushAutomergeStorageWrites();

        await executeAppAction({ type: 'deleteTime', payload: { startBeat: 4, endBeat: 8 } });
        const deletedTempo = structuredClone(tempoMapStore.value?.changes ?? []);
        const deletedMeters = structuredClone(timeSignatureMapStore.value?.changes ?? []);
        expect(deletedTempo.find((change) => change.id === 't-shift')?.beat).toBe(8);
        expect(deletedMeters.find((change) => change.id === 'm-shift')?.beat).toBe(8);

        mutateCrdtDoc<{
            tempoMap: NonNullable<typeof tempoMapStore.value>;
            timeSignatureMap: NonNullable<typeof timeSignatureMapStore.value>;
        }>({
            id: 'root',
            changeFn: (project) => {
                const firstTempo = project.tempoMap.changes[0];
                if (!firstTempo) {
                    throw new Error('Expected initial tempo change');
                }
                firstTempo.tempo = 100;
                project.tempoMap.changes.push({ id: 'peer-t64', beat: 64, tempo: 95, curve: 'instant' });
                project.timeSignatureMap.changes.push({ id: 'peer-m64', beat: 64, numerator: 6, denominator: 8 });
            },
        });

        const expectedUndoneTempo = [
            { id: 't0', beat: 0, tempo: 100, curve: 'instant' as const },
            { id: 't-cut', beat: 5, tempo: 150, curve: 'instant' as const },
            { id: 't-shift', beat: 12, tempo: 130, curve: 'instant' as const },
            { id: 'peer-t64', beat: 64, tempo: 95, curve: 'instant' as const },
        ];
        const expectedUndoneMeters = [
            { id: 'm0', beat: 0, numerator: 4, denominator: 4 },
            { id: 'm-cut', beat: 6, numerator: 3, denominator: 4 },
            { id: 'm-shift', beat: 12, numerator: 5, denominator: 4 },
            { id: 'peer-m64', beat: 64, numerator: 6, denominator: 8 },
        ];
        const expectedRedoneTempo = [
            ...deletedTempo.map((change) => (change.id === 't0' ? { ...change, tempo: 100 } : change)),
            { id: 'peer-t64', beat: 64, tempo: 95, curve: 'instant' as const },
        ];
        const expectedRedoneMeters = [...deletedMeters, { id: 'peer-m64', beat: 64, numerator: 6, denominator: 8 }];

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(clips()[0]).toMatchObject({ startBeat: 12, endBeat: 16 });
        expect(tempoMapStore.value?.changes).toEqual(expectedUndoneTempo);
        expect(timeSignatureMapStore.value?.changes).toEqual(expectedUndoneMeters);

        await redo();
        expect(clips()[0]).toMatchObject({ startBeat: 8, endBeat: 12 });
        expect(tempoMapStore.value?.changes).toEqual(expectedRedoneTempo);
        expect(timeSignatureMapStore.value?.changes).toEqual(expectedRedoneMeters);

        await vi.waitFor(() => expect(countUndoEntriesIn(sessionStorage.getItem('sourdaw-undo-session'))).toBe(1));
        projectCrdtToStores({ resetProjections: true });
        hydrateProductionContracts();
        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(clips()[0]).toMatchObject({ startBeat: 12, endBeat: 16 });
        expect(tempoMapStore.value?.changes).toEqual(expectedUndoneTempo);
        expect(timeSignatureMapStore.value?.changes).toEqual(expectedUndoneMeters);
    });

    it.each([
        {
            name: 'peer edits carried tempo',
            initialTempo: [
                { id: 't0', beat: 0, tempo: 120, curve: 'instant' as const },
                { id: 't-cut', beat: 6, tempo: 150, curve: 'instant' as const },
            ],
            initialMeters: [{ id: 'm0', beat: 0, numerator: 4, denominator: 4 }],
            applyConflict: () => {
                mutateCrdtDoc<{ tempoMap: NonNullable<typeof tempoMapStore.value> }>({
                    id: 'root',
                    changeFn: (project) => {
                        const carried = project.tempoMap.changes.find((change) => change.beat === 4);
                        if (!carried) {
                            throw new Error('Expected carried tempo at beat 4');
                        }
                        carried.tempo = 160;
                    },
                });
            },
        },
        {
            name: 'peer edits carried meter',
            initialTempo: [{ id: 't0', beat: 0, tempo: 120, curve: 'instant' as const }],
            initialMeters: [
                { id: 'm0', beat: 0, numerator: 4, denominator: 4 },
                { id: 'm-cut', beat: 6, numerator: 3, denominator: 4 },
            ],
            applyConflict: () => {
                mutateCrdtDoc<{ timeSignatureMap: NonNullable<typeof timeSignatureMapStore.value> }>({
                    id: 'root',
                    changeFn: (project) => {
                        const carried = project.timeSignatureMap.changes.find((change) => change.beat === 5);
                        if (!carried) {
                            throw new Error('Expected carried 3/4 meter at beat 5');
                        }
                        carried.numerator = 7;
                    },
                });
            },
        },
        {
            name: 'peer edits shifted tempo',
            initialTempo: [
                { id: 't0', beat: 0, tempo: 120, curve: 'instant' as const },
                { id: 't-shift', beat: 12, tempo: 130, curve: 'instant' as const },
            ],
            initialMeters: [{ id: 'm0', beat: 0, numerator: 4, denominator: 4 }],
            applyConflict: () => {
                mutateCrdtDoc<{ tempoMap: NonNullable<typeof tempoMapStore.value> }>({
                    id: 'root',
                    changeFn: (project) => {
                        const shifted = project.tempoMap.changes.find((change) => change.id === 't-shift');
                        if (!shifted) {
                            throw new Error('Expected shifted tempo t-shift');
                        }
                        shifted.tempo = 145;
                    },
                });
            },
        },
        {
            name: 'peer edits shifted meter',
            initialTempo: [{ id: 't0', beat: 0, tempo: 120, curve: 'instant' as const }],
            initialMeters: [
                { id: 'm0', beat: 0, numerator: 4, denominator: 4 },
                { id: 'm-shift', beat: 12, numerator: 3, denominator: 4 },
            ],
            applyConflict: () => {
                mutateCrdtDoc<{ timeSignatureMap: NonNullable<typeof timeSignatureMapStore.value> }>({
                    id: 'root',
                    changeFn: (project) => {
                        const shifted = project.timeSignatureMap.changes.find((change) => change.id === 'm-shift');
                        if (!shifted) {
                            throw new Error('Expected shifted meter m-shift');
                        }
                        shifted.numerator = 5;
                    },
                });
            },
        },
        {
            name: 'peer edits governing meter predecessor before carried meter',
            initialTempo: [{ id: 't0', beat: 0, tempo: 120, curve: 'instant' as const }],
            initialMeters: [
                { id: 'm0', beat: 0, numerator: 3, denominator: 4 },
                { id: 'm-shift', beat: 10, numerator: 6, denominator: 8 },
            ],
            applyConflict: () => {
                mutateCrdtDoc<{ timeSignatureMap: NonNullable<typeof timeSignatureMapStore.value> }>({
                    id: 'root',
                    changeFn: (project) => {
                        const governing = project.timeSignatureMap.changes.find((change) => change.id === 'm0');
                        if (!governing) {
                            throw new Error('Expected governing meter m0');
                        }
                        governing.numerator = 4;
                    },
                });
            },
        },
        {
            name: 'peer inserts intervening meter before carried meter',
            initialTempo: [{ id: 't0', beat: 0, tempo: 120, curve: 'instant' as const }],
            initialMeters: [
                { id: 'm0', beat: 0, numerator: 3, denominator: 4 },
                { id: 'm-shift', beat: 10, numerator: 6, denominator: 8 },
            ],
            applyConflict: () => {
                mutateCrdtDoc<{ timeSignatureMap: NonNullable<typeof timeSignatureMapStore.value> }>({
                    id: 'root',
                    changeFn: (project) => {
                        project.timeSignatureMap.changes.splice(1, 0, {
                            id: 'peer-m',
                            beat: 2,
                            numerator: 4,
                            denominator: 4,
                        });
                    },
                });
            },
        },
        {
            name: 'peer adds a tempo change on a deleted/carried beat',
            initialTempo: [
                { id: 't0', beat: 0, tempo: 120, curve: 'instant' as const },
                { id: 't-cut', beat: 6, tempo: 150, curve: 'instant' as const },
            ],
            initialMeters: [{ id: 'm0', beat: 0, numerator: 4, denominator: 4 }],
            applyConflict: () => {
                mutateCrdtDoc<{ tempoMap: NonNullable<typeof tempoMapStore.value> }>({
                    id: 'root',
                    changeFn: (project) => {
                        project.tempoMap.changes.push({ id: 'peer-on-cut', beat: 6, tempo: 110, curve: 'instant' });
                    },
                });
            },
        },
        {
            name: 'peer adds a meter change on a shifted beat',
            initialTempo: [{ id: 't0', beat: 0, tempo: 120, curve: 'instant' as const }],
            initialMeters: [
                { id: 'm0', beat: 0, numerator: 4, denominator: 4 },
                { id: 'm-shift', beat: 12, numerator: 3, denominator: 4 },
            ],
            applyConflict: () => {
                mutateCrdtDoc<{ timeSignatureMap: NonNullable<typeof timeSignatureMapStore.value> }>({
                    id: 'root',
                    changeFn: (project) => {
                        project.timeSignatureMap.changes.push({
                            id: 'peer-on-shifted',
                            beat: 8,
                            numerator: 2,
                            denominator: 4,
                        });
                    },
                });
            },
        },
        {
            name: 'peer edits split linear ramp predecessor',
            initialTempo: [
                { id: 'ramp-start', beat: 0, tempo: 100, curve: 'linear' as const },
                { id: 'ramp-end', beat: 12, tempo: 160, curve: 'instant' as const },
            ],
            initialMeters: [{ id: 'm0', beat: 0, numerator: 4, denominator: 4 }],
            applyConflict: () => {
                mutateCrdtDoc<{ tempoMap: NonNullable<typeof tempoMapStore.value> }>({
                    id: 'root',
                    changeFn: (project) => {
                        const rampStart = project.tempoMap.changes[0];
                        if (!rampStart) {
                            throw new Error('Expected ramp-start tempo change');
                        }
                        rampStart.tempo = 110;
                    },
                });
            },
        },
        {
            name: 'peer inserts a tempo change inside a cut ramp',
            initialTempo: [
                { id: 'ramp-start', beat: 0, tempo: 100, curve: 'linear' as const },
                { id: 'ramp-end', beat: 12, tempo: 160, curve: 'instant' as const },
            ],
            initialMeters: [{ id: 'm0', beat: 0, numerator: 4, denominator: 4 }],
            applyConflict: () => {
                mutateCrdtDoc<{ tempoMap: NonNullable<typeof tempoMapStore.value> }>({
                    id: 'root',
                    changeFn: (project) => {
                        project.tempoMap.changes.splice(1, 0, {
                            id: 'peer-mid-ramp',
                            beat: 2,
                            tempo: 112,
                            curve: 'instant',
                        });
                    },
                });
            },
        },
    ])(
        'refuses Delete Time undo with clips, maps, and history untouched when $name',
        async ({ initialTempo, initialMeters, applyConflict }) => {
            hydrateProductionContracts();
            trackStore.set({
                tracks: [
                    TrackDummy.create({
                        id: 'track-1',
                        kind: 'midi',
                        clips: [
                            ClipDummy.create({
                                id: 'clip-after',
                                trackId: 'track-1',
                                type: 'midi',
                                startBeat: 12,
                                endBeat: 16,
                            }),
                        ],
                    }),
                ],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            tempoMapStore.set({ changes: initialTempo });
            timeSignatureMapStore.set({ changes: initialMeters });
            flushAutomergeStorageWrites();

            await executeAppAction({ type: 'deleteTime', payload: { startBeat: 4, endBeat: 8 } });
            applyConflict();

            const tempoBeforeUndo = structuredClone(tempoMapStore.value);
            const metersBeforeUndo = structuredClone(timeSignatureMapStore.value);
            const clipsBeforeUndo = structuredClone(clips());
            const historyBeforeUndo = undoStore.value;

            await expect(undo()).resolves.toEqual({ headConsumed: false });
            expect(clips()).toEqual(clipsBeforeUndo);
            expect(tempoMapStore.value).toEqual(tempoBeforeUndo);
            expect(timeSignatureMapStore.value).toEqual(metersBeforeUndo);
            expect(undoStore.value).toBe(historyBeforeUndo);
        }
    );

    it('preserves disjoint markers and sections across Delete Time undo, redo, and binary reopen', async () => {
        type MarkerDoc = {
            markers: NonNullable<typeof markerStore.value>;
            tempoMap: NonNullable<typeof tempoMapStore.value>;
            timeSignatureMap: NonNullable<typeof timeSignatureMapStore.value>;
            tracks: TrackStoreState;
        };

        hydrateProductionContracts();
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'track-1',
                    kind: 'midi',
                    clips: [
                        ClipDummy.create({
                            id: 'clip-after',
                            trackId: 'track-1',
                            type: 'midi',
                            startBeat: 8,
                            endBeat: 12,
                        }),
                    ],
                }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        markerStore.set({
            markers: [
                { id: 'm-1', beat: 1, name: 'Before', color: '#111111' },
                { id: 'm-4', beat: 4, name: 'Inside', color: '#222222' },
                { id: 'm-8', beat: 8, name: 'After', color: '#333333' },
            ],
            sections: [{ id: 'sec-span', startBeat: 0, endBeat: 10, name: 'Verse', color: '#444444' }],
        });
        tempoMapStore.set({
            changes: [
                { id: 't-0', beat: 0, tempo: 120, curve: 'linear' },
                { id: 't-8', beat: 8, tempo: 180, curve: 'instant' },
            ],
        });
        timeSignatureMapStore.set({
            changes: [
                { id: 'ts-0', beat: 0, numerator: 4, denominator: 4 },
                { id: 'ts-8', beat: 8, numerator: 3, denominator: 4 },
            ],
        });
        flushAutomergeStorageWrites();

        const originalMarkers = structuredClone(markerStore.value!);
        const originalTempo = structuredClone(tempoMapStore.value!);
        const originalMeters = structuredClone(timeSignatureMapStore.value!);

        await executeAppAction({ type: 'deleteTime', payload: { startBeat: 2, endBeat: 6 } });
        const deletedMarkers = structuredClone(markerStore.value!);
        expect(deletedMarkers.markers).toEqual([
            { id: 'm-1', beat: 1, name: 'Before', color: '#111111' },
            { id: 'm-8', beat: 4, name: 'After', color: '#333333' },
        ]);
        expect(deletedMarkers.sections).toHaveLength(2);
        expect(deletedMarkers.sections[0]).toEqual({
            id: 'sec-span',
            startBeat: 0,
            endBeat: 2,
            name: 'Verse (L)',
            color: '#444444',
        });
        expect(deletedMarkers.sections[1]).toMatchObject({
            startBeat: 2,
            endBeat: 6,
            name: 'Verse (R)',
            color: '#444444',
        });
        const deletedTempo = structuredClone(tempoMapStore.value!);
        const deletedMeters = structuredClone(timeSignatureMapStore.value!);

        await vi.waitFor(() => expect(countUndoEntriesIn(sessionStorage.getItem('sourdaw-undo-session'))).toBe(1));
        const doc = getCrdtDoc<MarkerDoc>('root')!;
        replaceCrdtDocInLineage({ id: 'root', doc: Automerge.load<MarkerDoc>(Automerge.save(doc)) });
        projectCrdtToStores({ resetProjections: true });
        hydrateProductionContracts();

        await executeAppAction(
            {
                type: 'addMarker',
                payload: { markerId: 'peer-m-05', beat: 0.5, name: 'Peer', color: '#555555' },
            },
            { skipUndo: true }
        );
        const peerSection = {
            id: 'peer-sec',
            startBeat: 12,
            endBeat: 16,
            name: 'Outro',
            color: '#666666',
        };
        mutateCrdtDoc<MarkerDoc>({
            id: 'root',
            changeFn: (project) => {
                project.markers.sections.push(peerSection);
            },
        });
        flushAutomergeStorageWrites();

        const expectedUndoneMarkers = {
            markers: [...originalMarkers.markers, { id: 'peer-m-05', beat: 0.5, name: 'Peer', color: '#555555' }],
            sections: [...originalMarkers.sections, peerSection],
        };
        const expectedRedoneMarkers = {
            markers: [...deletedMarkers.markers, { id: 'peer-m-05', beat: 0.5, name: 'Peer', color: '#555555' }],
            sections: [...deletedMarkers.sections, peerSection],
        };

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(markerStore.value).toEqual(expectedUndoneMarkers);
        expect(getCrdtDoc<MarkerDoc>('root')?.markers).toEqual(expectedUndoneMarkers);
        expect(clips()[0]).toMatchObject({ id: 'clip-after', startBeat: 8, endBeat: 12 });
        expect(tempoMapStore.value).toEqual(originalTempo);
        expect(timeSignatureMapStore.value).toEqual(originalMeters);

        await redo();
        expect(markerStore.value).toEqual(expectedRedoneMarkers);
        expect(getCrdtDoc<MarkerDoc>('root')?.markers).toEqual(expectedRedoneMarkers);
        expect(clips()[0]).toMatchObject({ id: 'clip-after', startBeat: 4, endBeat: 8 });
        expect(tempoMapStore.value).toEqual(deletedTempo);
        expect(timeSignatureMapStore.value).toEqual(deletedMeters);
    });

    it.each([
        {
            name: 'peer edits a shifted marker',
            applyConflict: () => {
                mutateCrdtDoc<{ markers: NonNullable<typeof markerStore.value> }>({
                    id: 'root',
                    changeFn: (project) => {
                        const shifted = project.markers.markers.find((m) => m.id === 'm-8');
                        if (!shifted) {
                            throw new Error('Expected shifted marker m-8');
                        }
                        shifted.name = 'Renamed';
                    },
                });
            },
        },
        {
            name: 'peer deletes a shifted marker',
            applyConflict: () => {
                mutateCrdtDoc<{ markers: NonNullable<typeof markerStore.value> }>({
                    id: 'root',
                    changeFn: (project) => {
                        const index = project.markers.markers.findIndex((m) => m.id === 'm-8');
                        if (index === -1) {
                            throw new Error('Expected shifted marker m-8');
                        }
                        project.markers.markers.splice(index, 1);
                    },
                });
            },
        },
        {
            name: 'peer edits the left split section',
            applyConflict: () => {
                mutateCrdtDoc<{ markers: NonNullable<typeof markerStore.value> }>({
                    id: 'root',
                    changeFn: (project) => {
                        const left = project.markers.sections.find((s) => s.id === 'sec-span');
                        if (!left) {
                            throw new Error('Expected left split section sec-span');
                        }
                        left.name = 'Edited L';
                    },
                });
            },
        },
        {
            name: 'peer edits the right split section',
            applyConflict: () => {
                mutateCrdtDoc<{ markers: NonNullable<typeof markerStore.value> }>({
                    id: 'root',
                    changeFn: (project) => {
                        const right = project.markers.sections.find((s) => s.id !== 'sec-span');
                        if (!right) {
                            throw new Error('Expected right split section');
                        }
                        right.name = 'Edited R';
                    },
                });
            },
        },
        {
            name: 'peer deletes the right split section',
            applyConflict: () => {
                mutateCrdtDoc<{ markers: NonNullable<typeof markerStore.value> }>({
                    id: 'root',
                    changeFn: (project) => {
                        const index = project.markers.sections.findIndex((s) => s.id !== 'sec-span');
                        if (index === -1) {
                            throw new Error('Expected right split section');
                        }
                        project.markers.sections.splice(index, 1);
                    },
                });
            },
        },
    ])('refuses Delete Time undo atomically when $name', async ({ applyConflict }) => {
        hydrateProductionContracts();
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'track-1',
                    kind: 'midi',
                    clips: [
                        ClipDummy.create({
                            id: 'clip-after',
                            trackId: 'track-1',
                            type: 'midi',
                            startBeat: 8,
                            endBeat: 12,
                        }),
                    ],
                }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        markerStore.set({
            markers: [
                { id: 'm-1', beat: 1, name: 'Before', color: '#111111' },
                { id: 'm-4', beat: 4, name: 'Inside', color: '#222222' },
                { id: 'm-8', beat: 8, name: 'After', color: '#333333' },
            ],
            sections: [{ id: 'sec-span', startBeat: 0, endBeat: 10, name: 'Verse', color: '#444444' }],
        });
        flushAutomergeStorageWrites();

        await executeAppAction({ type: 'deleteTime', payload: { startBeat: 2, endBeat: 6 } });
        applyConflict();
        flushAutomergeStorageWrites();

        const markersBeforeUndo = structuredClone(markerStore.value);
        const clipsBeforeUndo = structuredClone(clips());
        const historyBeforeUndo = undoStore.value;
        const docBeforeUndo = structuredClone(
            getCrdtDoc<{ markers: NonNullable<typeof markerStore.value> }>('root')?.markers
        );

        await expect(undo()).resolves.toEqual({ headConsumed: false });
        expect(markerStore.value).toEqual(markersBeforeUndo);
        expect(getCrdtDoc<{ markers: NonNullable<typeof markerStore.value> }>('root')?.markers).toEqual(docBeforeUndo);
        expect(clips()).toEqual(clipsBeforeUndo);
        expect(undoStore.value).toBe(historyBeforeUndo);
    });
});
