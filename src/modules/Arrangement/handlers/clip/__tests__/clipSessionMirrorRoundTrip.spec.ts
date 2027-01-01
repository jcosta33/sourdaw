import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { captureAgentProjectInspectionState } from '#/app/captureCommandBatchPreflightState';
import { initInputMonitoringProjectAccess } from '#/app/initInputMonitoringProjectAccess';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY,
    countPendingAutomergeStorageWrites,
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
    runOutsideAutomergeStoragePublisherScope,
} from '#/infra/store/storage/createAutomergeStorage';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { projectOfflineAudioClipPlaybacks } from '#/modules/AudioEngine/useCases';
import { getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
import { automationStore, type AutomationLane } from '#/modules/Automation/stores';
import {
    getAutomationHandlers,
    isValidAutomationTimeStateRestorePlan,
    prepareAutomationTimeOperation,
    prepareAutomationTimeStateRestore,
} from '#/modules/Automation/useCases';
import { clearHandlerRegistry, macroStore, undoHistoryStore, undoStore } from '#/modules/Command/stores';
import {
    commitUndoEntry,
    createUndoEntry,
    isAppActionCommittedError,
    isAppActionConflictError,
    executeAppAction,
    executeAppActionBatch,
    executeUserAppAction,
    getExecutableCommandRegistrations,
    productionBriefAdmissionPort,
    reconcileSessionUndoForProject,
    registerProductionCommandHandlers,
    stampSessionUndoWitness,
    setActionHistoryMetadataPort,
    createVersionedCommandEnvelope,
    parseVersionedCommandEnvelope,
    isExecutableAppActionType,
    undo,
    redo,
    revertAction,
} from '#/modules/Command/useCases';
import { actionHistoryStore, agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    createCrdtDoc,
    clearActionHistory,
    recordActionHistoryEntry,
    recordActionHistoryEntries,
    markActionHistoryEntryReverted,
    captureDurableDocumentWitness,
    getCrdtDoc,
    agentProjectInspectionPort,
    projectCrdtToStores,
    getDrumPreviewBranchHandlers,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    mutateCrdtDoc,
    resetCrdtProjectAuthority,
    replaceCrdtDocInLineage,
    replaceCrdtDoc,
    setupProjectionBridge,
    subscribeToCrdtChanges,
} from '#/modules/CrdtDocument/useCases';
import { chordTrackStore, grooveTemplateStore, midiStore } from '#/modules/MIDI/stores';
import {
    assignGrooveTemplate,
    createGrooveTemplate,
    decodeMidiClipDataSnapshots,
    deleteGrooveTemplate,
    getChordTrackHandlers,
    getMidiGrooveHandlers,
    getGrooveExtractionActionErrorCode,
    getMidiNoteTransformHandlers,
    isValidMidiTimeStateRestorePlan,
    prepareMidiGlobalTimeTransaction,
    prepareMidiTimeStateRestore,
    setNotesForClip,
} from '#/modules/MIDI/useCases';
import { getProjectHandlers, productionBriefActionBatchAdmission } from '#/modules/Project/useCases';
import { readSecondsAtBeat, readTempoAtBeat, tempoMapStore, timeSignatureMapStore } from '#/modules/Transport/stores';
import {
    getTransportHandlers,
    isValidTimelineMapStateRestorePlan,
    prepareTimelineMapStateRestore,
    prepareTimelineMapTimeOperation,
} from '#/modules/Transport/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';
import { projectAudioLoopPassSegments, resolveAudioTakeSource } from '#/utils/audioSourceTime';
import { isBeatInClipLoopWindow } from '#/utils/clipLoopOrigin';
import { type AppAction, type ActionHandler } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    NotificationEventBus,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';
import { isRecord } from '#/utils/structuralEquality';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { createTake, createTakeLane, placeTakeOnClipMedia } from '../../../models/TakeLane';
import { createTrack, type Clip, type Track } from '../../../models/Track';
import { gainEnvelopeStore, setEnvelope } from '../../../stores/gainEnvelopeStore';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { defaultTimelineEditingState, timelineEditingStore } from '../../../stores/timelineEditingStore';
import { timelineViewStore } from '../../../stores/timelineViewStore';
import { trackStore } from '../../../stores/trackStore';
import { setWarpState, warpStateStore } from '../../../stores/warpStates';
import { setArrangementEventBus } from '../../../useCases/arrangementEventBus';
import { captureTrackRemovalSnapshot } from '../../../useCases/captureTrackRemovalSnapshot';
import { projectClipReplayPrefix } from '../../../useCases/clipEditing/projectClipReplayPrefix';
import { takeLaneSelection } from '../../../useCases/comping/takeLaneSelection';
import { setDeviceStateCopiers } from '../../../useCases/device/deviceStateCopiers';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { readUndoHistoryAudioBufferIds } from '../../../useCases/readUndoHistoryAudioBufferIds';
import { resolveTakeMedia } from '../../../useCases/resolveTakeMedia';
import { hitTestClipEdge } from '../../../useCases/timelineInteractions/hitTestClipEdge';
import { setTimeOperationDependencies } from '../../../useCases/timeOperations/timeOperationDependencies';
import { selectTrack } from '../../../useCases/toggleTrackState/selectTrack';
import { getPlannedTrackState } from '../../getPlannedTrackState';
import { handleRemoveTrack } from '../../track/handleRemoveTrack';
import { handleSetTrackColor } from '../../track/handleSetTrackColor';
import { handleHideTrack } from '../../track/hideTrack';
import { handleDiscardDrawnClip } from '../handleDiscardDrawnClip';
import { handleDiscardDuplicatedClip } from '../handleDiscardDuplicatedClip';
import { handleDrawClip } from '../handleDrawClip';
import { handleDuplicateClipAt } from '../handleDuplicateClipAt';
import { handleMoveClips } from '../handleMoveClips';
import { handleRemoveClip } from '../handleRemoveClip';
import { handleRestoreAudioClipStartTrim } from '../handleRestoreAudioClipStartTrim';
import { handleRestoreClipMoves } from '../handleRestoreClipMoves';
import { handleRestoreClipSplitState } from '../handleRestoreClipSplitState';
import { handleRestoreDrawnClip } from '../handleRestoreDrawnClip';
import { handleTrimClipEnd } from '../handleTrimClipEnd';
import { handleTrimClipStart } from '../handleTrimClipStart';
import { isRestoreClipSessionPayload, isRestoreClipSplitSessionPayload } from '../validateClipEditSessionEntries';

import legacyAudioSplitUndo5812 from './fixtures/legacyAudioSplitUndo5812.json';

// The suite has no Web Audio context; disabling a track reconciles live solo/mute/gate/PFL gain
// state when trackStore is active, so those strip writes are stubbed while every other export from
// that barrel stays real.
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    setTrackGain: vi.fn(),
    setTrackMute: vi.fn(),
    setTrackSoloGate: vi.fn(),
}));

beforeEach(() => {
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
    setDeviceStateCopiers({});
});

const UNDO_SESSION_KEY = 'sourdaw-undo-session';

const TRACK_ID = 'track-keys';

function dummyTrack(overrides: Partial<Track> & { id: string }): Track {
    const id = overrides.id;
    return TrackDummy.create({
        activeAlternativeId: `alt-${id}`,
        alternatives: [{ id: `alt-${id}`, name: 'Alternative 1', clips: [] }],
        ...overrides,
    });
}

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};
let stopProjectionBridge: () => void = () => undefined;

function savedMovePoint(
    entry: unknown,
    actionName: 'inverseAction' | 'redoAction',
    placementName: 'replacement' | 'expected'
): Record<string, unknown> {
    if (!isRecord(entry)) {
        throw new Error('Expected saved move entry');
    }
    const action = entry[actionName];
    if (!isRecord(action) || !isRecord(action.payload)) {
        throw new Error('Expected saved move action');
    }
    const placement = action.payload[placementName];
    if (!isRecord(placement) || !Array.isArray(placement.automationLanes)) {
        throw new Error('Expected saved move placement');
    }
    const lane = placement.automationLanes[0];
    if (!isRecord(lane) || !Array.isArray(lane.points) || !isRecord(lane.points[0])) {
        throw new Error('Expected saved move point');
    }
    return lane.points[0];
}

function createClipFixture(id: string, startBeat: number, endBeat: number): Clip {
    return {
        id,
        trackId: TRACK_ID,
        name: `Clip ${id}`,
        startBeat,
        endBeat,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ffffff',
        locked: false,
        muted: false,
    };
}

function flushPersistence(): Promise<void> {
    return new Promise((resolve) => queueMicrotask(resolve));
}

function parsePersistedUndoState(raw: string | null): Record<string, unknown> {
    expect(raw).not.toBeNull();
    if (raw === null) {
        throw new Error('Expected undo session state to persist');
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('Expected persisted undo state to be an object');
    }
    return parsed as Record<string, unknown>;
}

/** The persisted inverse, byte-identical to what hydration's sanitize validates. */
function persistedInverse(entryIndex = 0): { type: string; payload: Record<string, unknown> } {
    const persisted = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
    const persistedPast = persisted.past as { inverseAction: { type: string; payload: Record<string, unknown> } }[];
    return persistedPast[entryIndex]!.inverseAction;
}

const clipOnTrack = (trackId: string, clipId: string): Clip | undefined =>
    trackStore.value?.tracks.find((track) => track.id === trackId)?.clips.find((clip) => clip.id === clipId);

function automationLane(id: string, clipId?: string): AutomationLane {
    const lane: AutomationLane = {
        id,
        trackId: TRACK_ID,
        parameterId: `parameter-${id}`,
        parameterName: id,
        points: [{ beat: 0.5, value: 0.25, curve: 'linear', tension: 0 }],
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: 0,
        maxValue: 1,
    };
    if (clipId !== undefined) {
        lane.clipId = clipId;
    }
    return lane;
}

function prepareAutomationMove(): AutomationLane[] {
    const first = automationLane('clip-lane-a', 'clip-a');
    first.points = [
        {
            id: 'point-a',
            beat: 0.5,
            value: 0.25,
            curve: 'bezier',
            tension: 0.3,
            cp1: { x: 0.2, y: 0.4 },
            cp2: { x: 0.7, y: 0.8 },
        },
        { id: 'point-b', beat: 2, value: 0.75, curve: 'stairs', tension: 0, stairSteps: 3 },
    ];
    first.trimPoints = [{ beat: 1, value: 0.5, curve: 'linear', tension: 0 }];
    first.ghostPoints = [{ beat: 3, value: 0.6, curve: 'smooth', tension: 0.2 }];
    const second = automationLane('clip-lane-b', 'clip-a');
    second.points = [{ id: 'point-c', beat: 1, value: 0.4, curve: 's-curve', tension: 0.1 }];
    const unrelated = automationLane('unrelated-lane');
    automationStore.set({ lanes: [first, second, unrelated] });
    flushAutomergeStorageWrites();
    setNotificationEventBus(createEventBus<NotificationEvents>());
    agentProjectInspectionPort.setProvider(captureAgentProjectInspectionState);
    productionBriefAdmissionPort.setGuard(productionBriefActionBatchAdmission.capture);
    stopProjectionBridge = setupProjectionBridge();
    projectCrdtToStores();
    return structuredClone(automationStore.value!.lanes);
}

/** Current-document registration; cold boot explicitly defers the same contracts until project authentication. */
function hydrateProductionContracts(deferSessionRestore = false): void {
    clearHandlerRegistry();
    registerProductionCommandHandlers(
        [
            getArrangementHandlers(),
            getAudioRenderingHandlers(),
            getAutomationHandlers(),
            getDrumPreviewBranchHandlers({ canMutateBranchMetadata: () => true }),
            getChordTrackHandlers(),
            getMidiNoteTransformHandlers(),
            getMidiGrooveHandlers(),
            getProjectHandlers(),
            getTransportHandlers(),
            getYeastHandlers(),
        ],
        { deferSessionRestore }
    );
}

function ownerProjections() {
    return structuredClone({
        tracks: trackStore.value,
        gain: gainEnvelopeStore.value,
        warp: warpStateStore.value,
        automation: automationStore.value,
        midi: midiStore.value,
        takes: takeLaneStore.value,
    });
}

function seedSplitTakeLane(): void {
    const take = { ...createTake('clip-a', 'Source pass', 0, 4), id: 'slot-source-take' };
    takeLaneStore.set({
        lanes: [
            {
                ...createTakeLane(TRACK_ID),
                id: 'slot-take-lane',
                takes: [take],
                activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: take.id }],
            },
        ],
    });
    flushAutomergeStorageWrites();
}

type PeerProject = {
    automation: NonNullable<typeof automationStore.value>;
    takeLanes: NonNullable<typeof takeLaneStore.value>;
    tracks: NonNullable<typeof trackStore.value>;
    midi: NonNullable<typeof midiStore.value>;
    gainEnvelopes: NonNullable<typeof gainEnvelopeStore.value>;
    warpStates: NonNullable<typeof warpStateStore.value>;
};
type SavedSplitAction = Extract<AppAction, { type: 'restoreClipSplitState' }>;
type ApplyGrooveAction = Extract<AppAction, { type: 'applyGroove' }>;
/** An action an executable command registration materializes, as the agent path does before a batch runs. */
type ExecutableCommandAction = Parameters<
    NonNullable<ReturnType<typeof getExecutableCommandRegistrations>[number]['materializeCommandArguments']>
>[0];

function syncPeerProject(edit: (project: PeerProject) => void): void {
    const current = getCrdtDoc<PeerProject>('root');
    if (!current) {
        throw new Error('Expected a shared project genesis');
    }
    let local = Automerge.clone(current);
    let peer = Automerge.change(Automerge.clone(current), edit);
    let localSync = Automerge.initSyncState();
    let peerSync = Automerge.initSyncState();
    expect(Automerge.getActorId(peer)).not.toBe(Automerge.getActorId(local));
    expect(Automerge.getHeads(peer)).not.toEqual(Automerge.getHeads(local));
    for (let round = 0; round < 16; round += 1) {
        let message: Uint8Array | null;
        [peerSync, message] = Automerge.generateSyncMessage(peer, peerSync);
        if (message) {
            [local, localSync] = Automerge.receiveSyncMessage(local, localSync, message);
        }
        let reply: Uint8Array | null;
        [localSync, reply] = Automerge.generateSyncMessage(local, localSync);
        if (reply) {
            [peer, peerSync] = Automerge.receiveSyncMessage(peer, peerSync, reply);
        }
        if (!message && !reply) {
            expect(Automerge.getHeads(local)).toEqual(Automerge.getHeads(peer));
            replaceCrdtDocInLineage({ id: 'root', doc: local });
            projectCrdtToStores();
            return;
        }
    }
    throw new Error('Peer project edit did not converge');
}

function reloadSavedProject(): void {
    flushAutomergeStorageWrites();
    const current = getCrdtDoc('root');
    if (!current) {
        throw new Error('Expected a project to save');
    }
    const saved = Automerge.save(current);
    const loaded = Automerge.load(saved);
    expect(loaded).toEqual(current);
    expect(Automerge.getHeads(loaded)).toEqual(Automerge.getHeads(current));
    replaceCrdtDocInLineage({ id: 'root', doc: loaded });
    projectCrdtToStores({ resetProjections: true });
    hydrateProductionContracts();
}

async function persistCompedSplit(grouped = false): Promise<void> {
    const source = { ...createClipFixture('clip-a', 8, 16), type: 'audio' as const, audioBufferId: 'source-buffer' };
    const unrelated = {
        ...createClipFixture('unrelated-clip', 20, 24),
        trackId: 'other-track',
        type: 'audio' as const,
        audioBufferId: 'other-buffer',
    };
    trackStore.set({
        tracks: [
            dummyTrack({ id: TRACK_ID, kind: 'audio', clips: [source] }),
            dummyTrack({
                id: 'other-track',
                kind: 'audio',
                clips: [unrelated],
                alternatives: [],
                activeAlternativeId: '',
            }),
        ],
        selectedTrackId: TRACK_ID,
        ghostClips: [],
    });
    const selectedTake = createTake('clip-a', 'Selected pass', 8, 16);
    const unrelatedTake = createTake('unrelated-clip', 'Other pass', 20, 24);
    takeLaneStore.set({
        lanes: [
            {
                ...createTakeLane(TRACK_ID),
                id: 'comp-lane',
                takes: [selectedTake],
                activeCompRegions: [{ startBeat: 8, endBeat: 16, takeId: selectedTake.id }],
            },
            {
                ...createTakeLane('other-track'),
                id: 'other-lane',
                takes: [unrelatedTake],
                activeCompRegions: [{ startBeat: 20, endBeat: 24, takeId: unrelatedTake.id }],
            },
        ],
    });
    flushAutomergeStorageWrites();
    stopProjectionBridge = setupProjectionBridge();
    projectCrdtToStores();
    await executeAppAction(
        { type: 'splitClip', payload: { clipId: 'clip-a', beat: 14, rightClipId: 'clip-right' } },
        { source: 'manual', groupId: grouped ? 'comped-split-group' : undefined }
    );
    if (grouped) {
        await executeAppAction(
            { type: 'splitClip', payload: { clipId: unrelated.id, beat: 22, rightClipId: 'other-right' } },
            { source: 'manual', groupId: 'comped-split-group' }
        );
    }
    await vi.waitFor(() =>
        expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(grouped ? 2 : 1)
    );
}

function expectValidProject(): void {
    const raw = getCrdtDoc('root');
    if (!raw) {
        throw new Error('Expected the real project document');
    }
    expect(captureAgentProjectInspectionState({ projectDocument: raw, targetIds: [] })).toMatchObject({
        audioGraphValid: true,
        projectInvariantsValid: true,
    });
    expect(getCrdtDoc<PeerProject>('root')!.takeLanes).toEqual(takeLaneStore.value);
}

async function expectReplayRefused(replay: 'undo' | 'redo'): Promise<void> {
    const raw = structuredClone(getCrdtDoc('root'));
    const heads = Automerge.getHeads(getCrdtDoc('root')!);
    const owners = ownerProjections();
    const history = structuredClone(undoHistoryStore.value);
    const writes = [
        vi.spyOn(trackStore, 'set'),
        vi.spyOn(midiStore, 'set'),
        vi.spyOn(gainEnvelopeStore, 'set'),
        vi.spyOn(warpStateStore, 'set'),
        vi.spyOn(automationStore, 'set'),
        vi.spyOn(takeLaneStore, 'set'),
        vi.spyOn(undoHistoryStore, 'set'),
    ];
    try {
        if (replay === 'undo') {
            expect.soft((await undo()).headConsumed).toBe(false);
        } else {
            await redo();
        }
        expect.soft(getCrdtDoc('root')).toEqual(raw);
        expect.soft(Automerge.getHeads(getCrdtDoc('root')!)).toEqual(heads);
        expect.soft(ownerProjections()).toEqual(owners);
        expect.soft(undoHistoryStore.value).toEqual(history);
        for (const write of writes) {
            expect.soft(write).not.toHaveBeenCalled();
        }
    } finally {
        for (const write of writes) {
            write.mockRestore();
        }
    }
    projectCrdtToStores({ resetProjections: true });
    expect.soft(ownerProjections()).toEqual(owners);
}

function refuseBatchAtCommit(): void {
    let captures = 0;
    productionBriefAdmissionPort.setGuard(() => {
        const captureOrdinal = ++captures;
        let checks = 0;
        return {
            allowsCurrent: () => captureOrdinal !== 2 || ++checks === 1,
        };
    });
}

function savedSplitSnapshot(
    entry: unknown,
    actionName: 'inverseAction' | 'redoAction',
    side: 'expected' | 'replacement'
): Record<string, unknown> {
    if (!isRecord(entry) || !isRecord(entry[actionName])) {
        throw new Error('Expected saved split action');
    }
    const payload = entry[actionName].payload;
    if (!isRecord(payload) || !isRecord(payload[side])) {
        throw new Error('Expected saved split snapshot');
    }
    return payload[side];
}

async function persistRemovalWithDistinctOwners(grouped = false) {
    timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
    if (grouped) {
        trackStore.set({
            ...trackStore.value!,
            tracks: trackStore.value!.tracks.map((track) => {
                if (track.id !== TRACK_ID) {
                    return track;
                }
                return { ...track, clips: [...track.clips, createClipFixture('clip-c', 8, 12)] };
            }),
        });
    }
    for (const [clipId, gainDb, warpedBeat] of [
        ['clip-a', -6, 0.5],
        ['clip-b', -18, 1.75],
    ] as const) {
        setEnvelope(clipId, {
            clipId,
            enabled: true,
            points: [{ id: `gain-${clipId}`, beatOffset: 0, gainDb }],
        });
        setWarpState(clipId, {
            enabled: true,
            markers: [{ id: `warp-${clipId}`, originalBeat: 0, warpedBeat }],
            stretchMode: 'repitch',
            originalTempo: 120,
        });
    }
    const lanes = [
        automationLane('removed-lane-a', 'clip-a'),
        automationLane('removed-lane-b', 'clip-a'),
        automationLane('retained-lane', 'clip-b'),
    ];
    lanes[1]!.points[0]!.value = 0.75;
    lanes[2]!.points[0]!.value = 0.9;
    automationStore.set({ lanes });
    flushAutomergeStorageWrites();
    stopProjectionBridge = setupProjectionBridge();
    projectCrdtToStores();
    const original = ownerProjections();

    const removal = { type: 'removeClip' as const, payload: { clipId: 'clip-a' } };
    if (grouped) {
        const result = await executeAppActionBatch([removal, { type: 'removeClip', payload: { clipId: 'clip-c' } }], {
            source: 'manual',
            groupId: 'saved-removal-group',
        });
        expect(result.status).toBe('committed');
    } else {
        await executeAppAction(removal, { source: 'manual' });
    }
    await vi.waitFor(() =>
        expect((parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past as unknown[]).length).toBe(
            grouped ? 2 : 1
        )
    );
    const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
    if (!Array.isArray(saved.past) || !isRecord(saved.past[0])) {
        throw new Error('Expected real persisted removeClip entry');
    }
    const inverse = saved.past[0].inverseAction;
    if (!isRecord(inverse) || !isRecord(inverse.payload) || !isRecord(inverse.payload.ripplePlan)) {
        throw new Error('Expected real persisted restoreClip ripple plan');
    }
    const plan = inverse.payload.ripplePlan;
    expect(plan).toMatchObject({
        removedClips: [{ id: 'clip-a' }],
        clipSatellites: [
            {
                clipId: 'clip-a',
                gainEnvelope: original.gain?.envelopes['clip-a'],
                warpState: original.warp?.states['clip-a'],
            },
        ],
        clipAutomationLanes: lanes.slice(0, 2),
    });
    expect(plan.clipSatellites).toHaveLength(1);
    expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeUndefined();
    expect(gainEnvelopeStore.value?.envelopes['clip-a']).toBeUndefined();
    expect(warpStateStore.value?.states['clip-a']).toBeUndefined();
    expect(automationStore.value?.lanes).toEqual([lanes[2]]);
    return { saved, plan, original };
}

async function persistRemovalAcrossRecordingTracks(
    grouped = false,
    groupId = grouped ? 'recording-host-group' : undefined
) {
    timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
    const otherTrack = createTrack({ id: 'other-track', name: 'Other track', kind: 'midi' });
    trackStore.set({ ...trackStore.value!, tracks: [...trackStore.value!.tracks, otherTrack] });
    const primaryTake = {
        ...createTake('clip-a', 'Captured primary take', 0, 4),
        id: 'captured-primary-take',
        selected: true,
    };
    const otherTake = {
        ...createTake('clip-a', 'Captured other take', 0, 4),
        id: 'captured-other-take',
        selected: true,
    };
    const primaryLane = {
        ...createTakeLane(TRACK_ID),
        id: 'primary-lane',
        takes: [primaryTake],
        activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: primaryTake.id }],
    };
    const otherLane = {
        ...createTakeLane(otherTrack.id),
        id: 'other-lane',
        takes: [otherTake],
        activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: otherTake.id }],
    };
    takeLaneStore.set({ lanes: [primaryLane, otherLane] });
    flushAutomergeStorageWrites();
    stopProjectionBridge = setupProjectionBridge();
    projectCrdtToStores();
    expect(getCrdtDoc<PeerProject>('root')?.takeLanes.lanes).toEqual([primaryLane, otherLane]);

    await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual', groupId });
    if (grouped) {
        await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-b' } }, { source: 'manual', groupId });
    }
    await vi.waitFor(() =>
        expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(grouped ? 2 : 1)
    );
    expect(persistedInverse().payload.retiredTakeLanes).toEqual([
        { laneIndex: 0, lane: primaryLane, retiredTakeIds: [primaryTake.id] },
        { laneIndex: 1, lane: otherLane, retiredTakeIds: [otherTake.id] },
    ]);
    expect(takeLaneStore.value?.lanes).toEqual([]);
    expect(getCrdtDoc<PeerProject>('root')?.takeLanes.lanes).toEqual([]);
    return { primaryLane, otherLane };
}

async function persistSplitRetirement(): Promise<void> {
    timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
    flushAutomergeStorageWrites();
    stopProjectionBridge = setupProjectionBridge();
    projectCrdtToStores();
    await executeAppAction(
        { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2, rightClipId: 'clip-right' } },
        { source: 'manual' }
    );
    await vi.waitFor(() =>
        expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
    );
    const take = createTake('clip-right', 'Late right pass', 2, 4);
    const lane = {
        ...createTakeLane(TRACK_ID),
        takes: [take],
        activeCompRegions: [{ startBeat: 2, endBeat: 4, takeId: take.id }],
    };
    takeLaneStore.set({ lanes: [lane] });
    flushAutomergeStorageWrites();
    expect((await undo({ stepOverConflicts: false })).headConsumed).toBe(true);
    await vi.waitFor(() =>
        expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
    );
    const entry = undoHistoryStore.value?.future.find(
        (candidate) => candidate.kind === 'action' && candidate.action.type === 'splitClip'
    );
    if (entry?.kind !== 'action' || entry.inverseAction?.type !== 'restoreClipSplitState') {
        throw new Error('Expected real split Undo retirement');
    }
    expect(entry.inverseAction.payload.retiredTakeLanes).toEqual([{ lane, laneIndex: 0, retiredTakeIds: [take.id] }]);
    expect(takeLaneStore.value?.lanes).toEqual([]);
}

type RetirementOperation = 'remove' | 'split-undo';
type RetirementSourceVariant = 'midi' | 'placed-audio' | 'omitted';

async function persistRetiredSourceContent(
    operation: RetirementOperation,
    grouped: boolean,
    variant: RetirementSourceVariant
) {
    timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
    trackStore.set({ ...trackStore.value!, selectedTrackId: null });
    if (variant === 'placed-audio') {
        trackStore.set({
            ...trackStore.value!,
            tracks: trackStore.value!.tracks.map((track) => ({
                ...track,
                kind: 'audio',
                clips: track.clips.map((clip) => ({ ...clip, type: 'audio', audioBufferId: `recorded-${clip.id}` })),
            })),
        });
    }
    flushAutomergeStorageWrites();
    stopProjectionBridge = setupProjectionBridge();
    projectCrdtToStores();
    const groupId = grouped ? 'issued-source-content-group' : undefined;
    if (operation === 'split-undo') {
        await executeAppAction(
            { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2, rightClipId: 'clip-right' } },
            { source: 'manual', groupId }
        );
    }
    const clipId = operation === 'remove' ? 'clip-a' : 'clip-right';
    const clip = clipOnTrack(TRACK_ID, clipId);
    if (!clip) {
        throw new Error('Expected actual retirement source clip');
    }
    const take = {
        ...createTake(
            clipId,
            'Actual source pass',
            clip.startBeat,
            clip.endBeat,
            variant === 'omitted' ? undefined : 4
        ),
        selected: true,
    };
    let sourceTake = take;
    if (variant === 'placed-audio') {
        sourceTake = placeTakeOnClipMedia(take, {
            recordPointBeat: 0,
            mediaOriginSeconds: 0,
            clipMediaOriginSeconds: 0,
            timeline: {
                secondsAtBeat: (beat) => beat / 2,
                beatAtSeconds: (seconds) => seconds * 2,
                tempoAtBeat: () => 120,
            },
        });
    }
    const other = createTake(clipId, 'Other captured pass', clip.startBeat, clip.endBeat);
    const middle = (clip.startBeat + clip.endBeat) / 2;
    const lane = {
        ...createTakeLane(TRACK_ID),
        takes: [sourceTake, other],
        activeCompRegions: [
            { startBeat: clip.startBeat, endBeat: middle, takeId: sourceTake.id },
            { startBeat: middle, endBeat: clip.endBeat, takeId: other.id },
        ],
    };
    takeLaneStore.set({ lanes: [lane] });
    flushAutomergeStorageWrites();
    if (operation === 'remove') {
        await executeAppAction({ type: 'removeClip', payload: { clipId } }, { source: 'manual', groupId });
    }
    if (grouped) {
        await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-b' } }, { source: 'manual', groupId });
    }
    await vi.waitFor(() =>
        expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(grouped ? 2 : 1)
    );
    if (operation === 'split-undo') {
        expect((await undo({ stepOverConflicts: false })).headConsumed).toBe(true);
    }
    const side: 'past' | 'future' = operation === 'remove' ? 'past' : 'future';
    await vi.waitFor(() =>
        expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY))[side]).toHaveLength(grouped ? 2 : 1)
    );
    const entry = undoHistoryStore.value?.[side].find(
        (candidate) =>
            candidate.kind === 'action' &&
            candidate.action.type === (operation === 'remove' ? 'removeClip' : 'splitClip')
    );
    if (
        entry?.kind !== 'action' ||
        (entry.inverseAction?.type !== 'restoreClip' && entry.inverseAction?.type !== 'restoreClipSplitState')
    ) {
        throw new Error('Expected real retired source-content history');
    }
    expect(entry.inverseAction.payload.retiredTakeLanes).toEqual([
        { lane, laneIndex: 0, retiredTakeIds: [sourceTake.id, other.id] },
    ]);
    expect(entry.inverseAction.payload.retiredTakeSourceProof?.changeHash).toMatch(/^[a-f0-9]{64}$/);
    expect(takeLaneStore.value?.lanes).toEqual([]);
    return { side, lane, clip: structuredClone(clip), entryId: entry.id };
}

async function persistRippleRemoval(grouped: boolean, automated = true, fractional = false): Promise<void> {
    const offset = fractional ? 0.125 : 0;
    trackStore.set({
        tracks: [
            dummyTrack({
                id: TRACK_ID,
                kind: 'midi',
                clips: [
                    createClipFixture('clip-a', offset, 4 + offset),
                    createClipFixture('clip-b', 4 + offset, 8 + offset),
                ],
            }),
            {
                ...createTrack({ id: 'other-track', kind: 'midi', name: 'Other Track' }),
                clips: [
                    { ...createClipFixture('clip-c', 2, 4), trackId: 'other-track' },
                    { ...createClipFixture('peer-clip', 0, 1), trackId: 'other-track' },
                ],
            },
        ],
        selectedTrackId: TRACK_ID,
        ghostClips: [],
    });
    const shiftedLane = automationLane('shifted-lane', 'clip-b');
    shiftedLane.points = [
        {
            id: 'shift-start',
            beat: 4.5 + offset,
            value: 0.25,
            curve: 'bezier',
            tension: 0.3,
            cp1: { x: 0.2, y: 0.4 },
            cp2: { x: 0.7, y: 0.8 },
        },
        { id: 'shift-end', beat: 7.5 + offset, value: 0.75, curve: 'stairs', tension: 0, stairSteps: 3 },
    ];
    automationStore.set({ lanes: automated ? [shiftedLane] : [] });
    flushAutomergeStorageWrites();
    stopProjectionBridge = setupProjectionBridge();
    projectCrdtToStores();
    if (grouped) {
        const result = await executeAppActionBatch(
            [
                { type: 'removeClip', payload: { clipId: 'clip-a' } },
                { type: 'removeClip', payload: { clipId: 'clip-c' } },
            ],
            { source: 'manual', groupId: 'saved-ripple-removal' }
        );
        expect(result).toMatchObject({ status: 'committed' });
    } else {
        await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' });
    }
    await vi.waitFor(() => {
        const past = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past;
        expect(past).toHaveLength(grouped ? 2 : 1);
    });
    reloadSavedProject();
    expect(clipOnTrack(TRACK_ID, 'clip-b')).toMatchObject({ startBeat: offset, endBeat: 4 + offset });
    expect(undoHistoryStore.value?.past).toHaveLength(grouped ? 2 : 1);
}

async function persistSequentialRippleGroup(secondRipples = true): Promise<void> {
    trackStore.set({
        tracks: [
            dummyTrack({
                id: TRACK_ID,
                kind: 'midi',
                clips: [
                    createClipFixture('clip-a', 0.125, 4.125),
                    createClipFixture('clip-c', 4.125, 8.125),
                    createClipFixture('clip-b', 8.125, 12.125),
                ],
            }),
        ],
        selectedTrackId: TRACK_ID,
        ghostClips: [],
    });
    automationStore.set({
        lanes: [
            automationLane('first-removed-lane', 'clip-a'),
            {
                ...automationLane('restored-prefix-lane', 'clip-c'),
                points: [{ id: 'c-point', beat: 4.625, value: 0.3, curve: 'linear', tension: 0 }],
            },
            {
                ...automationLane('shared-shifted-lane', 'clip-b'),
                points: [
                    {
                        id: 'b-point',
                        beat: 8.625,
                        value: 0.7,
                        curve: 'bezier',
                        tension: 0.2,
                        cp1: { x: 0.2, y: 0.4 },
                        cp2: { x: 0.7, y: 0.8 },
                    },
                ],
            },
        ],
    });
    flushAutomergeStorageWrites();
    stopProjectionBridge = setupProjectionBridge();
    projectCrdtToStores();
    for (const clipId of ['clip-a', 'clip-c']) {
        if (clipId === 'clip-c' && !secondRipples) {
            timelineEditingStore.set({ ...timelineEditingStore.value!, rippleEditing: false });
        }
        await executeAppAction(
            { type: 'removeClip', payload: { clipId } },
            { source: 'manual', groupId: 'sequential-ripple' }
        );
    }
    await vi.waitFor(() =>
        expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
    );
    reloadSavedProject();
    expect(undoHistoryStore.value?.past).toHaveLength(2);
    expect(clipOnTrack(TRACK_ID, 'clip-b')).toMatchObject({
        startBeat: secondRipples ? 0.125 : 4.125,
        endBeat: secondRipples ? 4.125 : 8.125,
    });
}

async function persistSplitRemoveGroup() {
    timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
    flushAutomergeStorageWrites();
    prepareAutomationMove();
    setEnvelope('clip-a', {
        clipId: 'clip-a',
        enabled: true,
        points: [{ id: 'gain-group', beatOffset: 1, gainDb: -6 }],
    });
    setWarpState('clip-a', {
        enabled: true,
        stretchMode: 'repitch',
        originalTempo: 120,
        markers: [{ id: 'warp-group', originalBeat: 3, warpedBeat: 3 }],
    });
    midiStore.set({
        probabilitySeed: 1,
        notesByClipId: { 'clip-a': [{ id: 'group-note', pitch: 60, startBeat: 1, duration: 2, velocity: 100 }] },
        ccByClipId: { 'clip-a': [{ id: 'group-cc', controller: 64, value: 127, beat: 3, channel: 1 }] },
        pitchBendByClipId: { 'clip-a': [{ id: 'group-pb', value: 200, beat: 3, channel: 1 }] },
    });
    flushAutomergeStorageWrites();
    trackStore.set({ ...trackStore.value!, selectedTrackId: null });
    const originalOwners = ownerProjections();
    await executeAppAction(
        { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2, rightClipId: 'clip-right' } },
        { source: 'manual', groupId: 'split-remove-probe' }
    );
    await executeAppAction(
        { type: 'removeClip', payload: { clipId: 'clip-right' } },
        { source: 'manual', groupId: 'split-remove-probe' }
    );
    await vi.waitFor(() =>
        expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
    );
    const removedRaw = structuredClone(getCrdtDoc('root'));
    const removedOwners = ownerProjections();
    reloadSavedProject();
    return { originalOwners, removedRaw, removedOwners };
}

/**
 * Round trips for the slice-three clip actions through the session-undo mirror.
 * Each entry is seeded through the REAL dispatch pair — `describe()` then
 * `execute()` on the registered handler, exactly the two calls the execution
 * kernel makes — so the inverse and redo payloads are what a musician's gesture
 * actually recorded. The mirror must serialize the entry (forward contract +
 * whole-entry validation) and a fresh hydration must restore it with an inverse
 * that still replays against the restored project. Hydration survival is read
 * through the store facade: a label present after `hydrateProductionContracts`
 * proves the entry passed `sanitizeStoredEntry` — contracts and whole-entry
 * validation both ran.
 */
describe('slice-three clip actions / session-undo mirror round trips', () => {
    it.each(['drawClip', 'addClip', 'duplicateClipAt'] as const)(
        'cold boot preserves shipped %s mirrors including a captured take retirement',
        async (type) => {
            const projectId = 'cold-boot-creation-project';
            reconcileSessionUndoForProject({ projectId, captureWitness: captureDurableDocumentWitness });
            const clip = {
                id: 'cold-created',
                trackId: TRACK_ID,
                startBeat: 12,
                endBeat: 16,
                name: 'Cold created',
                type: 'midi' as const,
            };
            let action: AppAction;
            if (type === 'duplicateClipAt') {
                action = {
                    type,
                    payload: {
                        clipId: 'clip-a',
                        targetClipId: 'cold-created',
                        destinationTrackId: TRACK_ID,
                        startBeat: 12,
                    },
                };
            } else if (type === 'drawClip') {
                action = { type, payload: { ...clip, ripple: false } };
            } else {
                action = { type, payload: clip };
            }
            await executeAppAction(action, { source: 'manual' });
            for (const retireTake of [false, true]) {
                if (retireTake) {
                    const take = createTake('cold-created', 'Recorded after creation', 12, 16);
                    takeLaneStore.set({
                        lanes: [
                            {
                                ...createTakeLane(TRACK_ID),
                                takes: [take],
                                activeCompRegions: [{ startBeat: 12, endBeat: 16, takeId: take.id }],
                            },
                        ],
                    });
                    flushAutomergeStorageWrites();
                    expect((await undo()).headConsumed).toBe(true);
                }
                trackStore.set({ ...trackStore.value!, selectedTrackId: null });
                flushAutomergeStorageWrites();
                stampSessionUndoWitness();
                const current = getCrdtDoc('root');
                if (!current) {
                    throw new Error('Expected real created clip project');
                }
                const saved = Automerge.save(current);
                const serialized = sessionStorage.getItem(UNDO_SESSION_KEY);
                const history = structuredClone(undoHistoryStore.value);
                const side = retireTake ? 'future' : 'past';
                expect(parsePersistedUndoState(serialized)[side]).toHaveLength(1);
                const expected = ownerProjections();
                // Re-registering an installed project is the current-document path.
                // A fresh boot instead captures the same wire before root installation.
                hydrateProductionContracts();
                removeCrdtDoc('root');
                hydrateProductionContracts(true);
                await new Promise<void>((resolve) => queueMicrotask(resolve));
                expect(undoHistoryStore.value).toMatchObject({ past: [], future: [] });
                expect(sessionStorage.getItem(UNDO_SESSION_KEY)).toBe(serialized);
                replaceCrdtDoc({ id: 'root', doc: Automerge.load(saved) });
                projectCrdtToStores({ resetProjections: true });
                reconcileSessionUndoForProject({ projectId, captureWitness: captureDurableDocumentWitness });
                expect(undoHistoryStore.value).toEqual(history);
                expect(ownerProjections()).toEqual(expected);
                if (retireTake) {
                    await redo();
                    expect(takeLaneStore.value?.lanes[0]?.takes[0]?.clipId).toBe('cold-created');
                    expect((await undo()).headConsumed).toBe(true);
                } else {
                    expect((await undo()).headConsumed).toBe(true);
                    await redo();
                }
                expect(ownerProjections()).toEqual(expected);
            }
        }
    );

    it.each(['remove', 'moved-remove', 'split-undo'] as const)(
        'cold boot retains real %s source proof until the saved root is authenticated',
        async (operation) => {
            const projectId = 'cold-boot-source-project';
            reconcileSessionUndoForProject({ projectId, captureWitness: captureDurableDocumentWitness });
            if (operation !== 'split-undo') {
                seedSplitTakeLane();
                if (operation === 'moved-remove') {
                    trackStore.set({
                        ...trackStore.value!,
                        tracks: [
                            ...trackStore.value!.tracks,
                            dummyTrack({ id: 'moved-destination', kind: 'midi', clips: [] }),
                        ],
                    });
                    flushAutomergeStorageWrites();
                    await executeAppAction(
                        { type: 'moveClip', payload: { clipId: 'clip-a', trackId: 'moved-destination', startBeat: 0 } },
                        { source: 'manual', skipUndo: true }
                    );
                    expect(takeLaneStore.value?.lanes[0]?.trackId).toBe(TRACK_ID);
                }
                await executeAppAction(
                    { type: 'removeClip', payload: { clipId: 'clip-a', ripple: false } },
                    { source: 'manual' }
                );
            } else {
                await persistCompedSplit();
                const lanes = takeLaneStore.value;
                if (!lanes) {
                    throw new Error('Expected actual split recording lane');
                }
                takeLaneStore.set({
                    lanes: lanes.lanes.map((lane) => {
                        if (lane.id !== 'comp-lane') {
                            return lane;
                        }
                        return { ...lane, takes: [...lane.takes, createTake('clip-right', 'Late right pass', 14, 16)] };
                    }),
                });
                flushAutomergeStorageWrites();
                expect((await undo()).headConsumed).toBe(true);
            }
            // Selection is session UI state; start with the same neutral state a reload projects.
            trackStore.set({ ...trackStore.value!, selectedTrackId: null });
            flushAutomergeStorageWrites();
            stampSessionUndoWitness();
            const current = getCrdtDoc('root');
            if (!current) {
                throw new Error('Expected actual saved source root');
            }
            const saved = Automerge.save(current);
            const witness = captureDurableDocumentWitness();
            const serialized = sessionStorage.getItem(UNDO_SESSION_KEY);
            expect(serialized).not.toBeNull();
            expect(serialized).toContain('retiredTakeSourceProof');
            const expected = ownerProjections();
            const side = operation === 'split-undo' ? 'future' : 'past';
            const history = structuredClone(undoHistoryStore.value);
            expect(history?.[side]).toHaveLength(1);

            // Production registers handlers before the asynchronous project load.
            removeCrdtDoc('root');
            hydrateProductionContracts(true);
            await new Promise<void>((resolve) => queueMicrotask(resolve));
            expect(getCrdtDoc('root')).toBeUndefined();
            expect(undoHistoryStore.value).toMatchObject({ past: [], future: [] });
            expect(sessionStorage.getItem(UNDO_SESSION_KEY)).toBe(serialized);

            replaceCrdtDoc({ id: 'root', doc: Automerge.load(saved) });
            projectCrdtToStores({ resetProjections: true });
            expect(captureDurableDocumentWitness()).toBe(witness);
            reconcileSessionUndoForProject({ projectId, captureWitness: captureDurableDocumentWitness });
            expect(undoHistoryStore.value?.[side]).toEqual(history?.[side]);
            expect(ownerProjections()).toEqual(expected);
            if (operation !== 'split-undo') {
                expect((await undo()).headConsumed).toBe(true);
                await redo();
            } else {
                await redo();
                expect((await undo()).headConsumed).toBe(true);
            }
            expect(ownerProjections()).toEqual(expected);
        }
    );

    beforeEach(() => {
        Container.clear();
        fillAudioEngineToken();
        // Restoring a removed track rearms its committed input monitoring.
        initInputMonitoringProjectAccess();
        setNotificationEventBus(createEventBus<NotificationEvents>());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('slice-three session mirror round trips');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        clearHandlerRegistry();
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        takeLaneStore.set({ lanes: [] });
        const track = dummyTrack({
            id: TRACK_ID,
            name: 'Keys',
            kind: 'midi',
            clips: [createClipFixture('clip-a', 0, 4), createClipFixture('clip-b', 4, 8)],
        });
        trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        automationStore.set({ lanes: [] });
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: true });
        hydrateProductionContracts();
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
        stopProjectionBridge();
        stopProjectionBridge = () => undefined;
        productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => true }));
        clearHandlerRegistry();
        takeLaneStore.set({ lanes: [] });
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        automationStore.set({ lanes: [] });
        timelineEditingStore.set({ ...defaultTimelineEditingState });
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        Container.clear();
    });

    it('keeps a duplicated audio track active snapshot valid after a cross-track move and reload', async () => {
        const clip = { ...createClipFixture('clip-a', 0, 4), type: 'audio' as const, audioBufferId: 'source-buffer' };
        trackStore.set({
            tracks: [dummyTrack({ id: TRACK_ID, kind: 'audio', clips: [clip] })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        await executeAppAction(
            { type: 'duplicateTrack', payload: { trackId: TRACK_ID, targetTrackId: 'track-copy' } },
            { source: 'manual' }
        );
        expect(
            captureAgentProjectInspectionState({ projectDocument: getCrdtDoc('root')!, targetIds: [] })
                .projectInvariantsValid
        ).toBe(true);
        const copy = trackStore.value!.tracks.find((track) => track.id === 'track-copy')!;
        const copyClip = copy.clips[0]!;
        expect(copy.alternatives.find((alt) => alt.id === copy.activeAlternativeId)?.clips[0]?.id).toBe(copyClip.id);
        await executeAppAction(
            { type: 'moveClip', payload: { clipId: copyClip.id, trackId: TRACK_ID, startBeat: 12 } },
            { source: 'manual' }
        );
        const raw = getCrdtDoc<PeerProject>('root')!;
        const source = raw.tracks.tracks.find((track) => track.id === 'track-copy')!;
        expect(source.clips).toEqual([]);
        expect(source.alternatives.find((alt) => alt.id === source.activeAlternativeId)?.clips[0]).toMatchObject({
            id: copyClip.id,
            trackId: 'track-copy',
            startBeat: 0,
            endBeat: 4,
        });
        expect(raw.tracks.tracks.find((track) => track.id === TRACK_ID)?.clips).toContainEqual(
            expect.objectContaining({ id: copyClip.id, trackId: TRACK_ID, startBeat: 12 })
        );
        expect(captureAgentProjectInspectionState({ projectDocument: raw, targetIds: [] }).projectInvariantsValid).toBe(
            true
        );
        reloadSavedProject();
        expect(agentProjectRepairStateStore.value).toBeNull();
        expect(clipOnTrack(TRACK_ID, copyClip.id)).toMatchObject({ startBeat: 12 });
        expect(trackStore.value!.tracks.find((track) => track.id === 'track-copy')?.clips).toEqual([]);
        expect(
            trackStore
                .value!.tracks.find((track) => track.id === 'track-copy')
                ?.alternatives.find((alt) => alt.id === copy.activeAlternativeId)?.clips[0]
        ).toMatchObject({ id: copyClip.id, trackId: 'track-copy', startBeat: 0 });
        expect((await undo()).headConsumed).toBe(true);
        expect(clipOnTrack('track-copy', copyClip.id)).toBeDefined();
        await redo();
        reloadSavedProject();
        expect(agentProjectRepairStateStore.value).toBeNull();
        expect(clipOnTrack(TRACK_ID, copyClip.id)).toMatchObject({ startBeat: 12 });
    });

    describe('saved audio split source authority', () => {
        afterEach(() => {
            vi.restoreAllMocks();
            tempoMapStore.set({ changes: [] });
        });

        async function splitAudio(grouped = false, looped = false): Promise<void> {
            const source: Clip = {
                ...createClipFixture('clip-a', 0, 4),
                type: 'audio',
                audioBufferId: 'source-buffer',
                audioOffsetSeconds: 0.25,
                audioOffsetBeats: 0.5,
                stretchMode: 'repitch',
                stretchRatio: 2,
            };
            if (looped) {
                source.loopEnabled = true;
                source.loopLength = 4;
                source.loopOriginBeat = 0;
            }
            const other: Clip = { ...source, id: 'clip-b', startBeat: 4, endBeat: 8 };
            trackStore.set({
                tracks: [dummyTrack({ id: TRACK_ID, kind: 'audio', clips: grouped ? [source, other] : [source] })],
                selectedTrackId: TRACK_ID,
                ghostClips: [],
            });
            tempoMapStore.set({
                changes: [
                    { id: 'tempo-0', beat: 0, tempo: 120, curve: 'instant' },
                    { id: 'tempo-1', beat: 1, tempo: 240, curve: 'instant' },
                    { id: 'tempo-2', beat: 2, tempo: 120, curve: 'instant' },
                ],
            });
            const channelData = new Float32Array(192000).fill(-1);
            channelData.fill(1, 108003);
            vi.spyOn(audioBufferCache, 'get').mockReturnValue({
                getChannelData: () => channelData,
                length: channelData.length,
                numberOfChannels: 1,
                sampleRate: 48000,
                duration: channelData.length / 48000,
                copyFromChannel: () => undefined,
                copyToChannel: () => undefined,
            });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            const actions: AppAction[] = [
                {
                    type: 'splitClip',
                    payload: {
                        clipId: 'clip-a',
                        beat: 2.5,
                        rightClipId: 'clip-right',
                    },
                },
            ];
            const firstAction = actions[0];
            if (looped && firstAction?.type === 'splitClip') {
                firstAction.payload.resolvedBeat = 2.5;
            }
            if (grouped) {
                actions.push({ type: 'splitClip', payload: { clipId: 'clip-b', beat: 6, rightClipId: 'other-right' } });
            }
            const result = await executeAppActionBatch(actions, {
                source: 'prompt',
                requireCompensation: true,
                groupId: grouped ? 'saved-audio-splits' : undefined,
            });
            expect(result.status).toBe('committed');
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(
                    actions.length
                )
            );
        }

        function futureEntries(): Record<string, unknown>[] {
            const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
            if (!Array.isArray(saved.future) || !saved.future.every(isRecord)) {
                throw new Error('Expected saved audio split future');
            }
            return saved.future;
        }

        function payload(
            entry: Record<string, unknown>,
            action: 'inverseAction' | 'redoAction'
        ): Record<string, unknown> {
            const value = entry[action];
            if (!isRecord(value) || !isRecord(value.payload)) {
                throw new Error('Expected saved split payload');
            }
            return value.payload;
        }

        async function saveFuture(grouped = false, looped = false): Promise<void> {
            await splitAudio(grouped, looped);
            expect((await undo()).headConsumed).toBe(true);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(
                    grouped ? 2 : 1
                )
            );
        }

        it('preserves the selected source frame through binary reload, Undo and Redo', async () => {
            await splitAudio();
            const right = clipOnTrack(TRACK_ID, 'clip-right');
            expect(right?.startBeat).toBeCloseTo(2.5 + 2 / 48000, 12);
            expect(right?.audioOffsetSeconds).toBe(108002 / 48000);
            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            await vi.waitFor(() => expect(futureEntries()).toHaveLength(1));
            reloadSavedProject();
            await redo();
            expect(clipOnTrack(TRACK_ID, 'clip-right')?.audioOffsetSeconds).toBe(108002 / 48000);
            expect(Math.floor(clipOnTrack(TRACK_ID, 'clip-right')!.audioOffsetSeconds! * 48000)).toBe(108002);
        });

        it.each([
            'finite-source',
            'zero-source',
            'unwrapped',
            'legacy-seam',
            'media',
            'provenance',
            'entry-id',
            'missing-proof',
            'missing-tempo',
        ] as const)('rejects a saved future with %s changed in both copies', async (change) => {
            await saveFuture();
            const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
            if (!Array.isArray(saved.future) || !isRecord(saved.future[0])) {
                throw new Error('Expected saved split future');
            }
            const entry = saved.future[0];
            if (change === 'entry-id') {
                entry.id = 'different-originating-entry';
            }
            for (const [action, side] of [
                ['inverseAction', 'expected'],
                ['redoAction', 'replacement'],
            ] as const) {
                const snapshot = savedSplitSnapshot(entry, action, side);
                if (
                    ['finite-source', 'zero-source', 'unwrapped', 'legacy-seam', 'media', 'provenance'].includes(change)
                ) {
                    if (!isRecord(snapshot.rightClip)) {
                        throw new Error('Expected saved right clip');
                    }
                    const changedFields: Readonly<Record<string, readonly [string, string | number]>> = {
                        'finite-source': ['audioOffsetSeconds', 3.125],
                        'zero-source': ['audioOffsetSeconds', 0],
                        unwrapped: ['audioUnwrappedOffsetSeconds', 0],
                        'legacy-seam': ['audioOffsetBeats', 0],
                        media: ['audioBufferId', 'other-media'],
                        provenance: ['parentClipId', 'other-source'],
                    };
                    const changedField = changedFields[change];
                    if (!changedField) {
                        throw new Error('Expected source field corruption');
                    }
                    snapshot.rightClip[changedField[0]] = changedField[1];
                } else if (change === 'missing-proof') {
                    delete payload(entry, action).splitSourceProof;
                } else if (change === 'missing-tempo') {
                    delete snapshot.audioSourceTempoAtStart;
                    const whole = savedSplitSnapshot(entry, action, side === 'expected' ? 'replacement' : 'expected');
                    delete whole.audioSourceTempoAtStart;
                }
            }
            sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
            const raw = structuredClone(getCrdtDoc('root'));
            reloadSavedProject();
            expect(undoHistoryStore.value?.future).toEqual([]);
            await expectReplayRefused('redo');
            expect(getCrdtDoc('root')).toEqual(raw);
        });

        it.each([
            'audioLoopStartSeconds',
            'audioLoopPassEntrySeconds',
            'audioLoopPassOriginBeat',
            'loopOriginBeat',
            'loopLength',
        ] as const)(
            'rejects paired valid loop source corruption of %s with the genuine proof intact',
            async (field) => {
                await saveFuture(false, true);
                const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
                if (!Array.isArray(saved.future) || !isRecord(saved.future[0])) {
                    throw new Error('Expected loop split future');
                }
                for (const [action, side] of [
                    ['inverseAction', 'expected'],
                    ['redoAction', 'replacement'],
                ] as const) {
                    const snapshot = savedSplitSnapshot(saved.future[0], action, side);
                    if (!isRecord(snapshot.rightClip)) {
                        throw new Error('Expected loop right clip');
                    }
                    let corruptValue = 0;
                    if (field === 'loopLength') {
                        corruptValue = 6;
                    } else if (field.includes('Origin')) {
                        corruptValue = 1;
                    }
                    snapshot.rightClip[field] = corruptValue;
                }
                sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
                reloadSavedProject();
                expect(undoHistoryStore.value?.future).toEqual([]);
                await expectReplayRefused('redo');
            }
        );

        it('rejects a proof borrowed from another actual split in the same group', async () => {
            await saveFuture(true);
            const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
            if (!Array.isArray(saved.future) || !isRecord(saved.future[0]) || !isRecord(saved.future[1])) {
                throw new Error('Expected two saved split entries');
            }
            const [first, second] = saved.future;
            const borrowed = payload(second, 'inverseAction').splitSourceProof;
            expect(borrowed).toBeDefined();
            expect(borrowed).not.toEqual(payload(first, 'inverseAction').splitSourceProof);
            for (const action of ['inverseAction', 'redoAction'] as const) {
                payload(first, action).splitSourceProof = structuredClone(borrowed);
            }
            sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
            reloadSavedProject();
            expect(undoHistoryStore.value?.future).not.toHaveLength(2);
            await expectReplayRefused('redo');
        });

        it('replays grouped splits after an ordinary later publication clears the current source slot', async () => {
            await saveFuture(true);
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) => ({
                    ...track,
                    name: 'Ordinary later track rename',
                })),
            });
            flushAutomergeStorageWrites();
            expect(getCrdtDoc('root')?.[AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY]).toBeUndefined();
            reloadSavedProject();
            expect(undoHistoryStore.value?.future).toHaveLength(2);
            await redo();
            expect(clipOnTrack(TRACK_ID, 'clip-right')?.audioOffsetSeconds).toBe(108002 / 48000);
            expect(clipOnTrack(TRACK_ID, 'other-right')).toBeDefined();
        });

        it('replays the unmodified beat-only audio future emitted by Undo5812', async () => {
            expect(legacyAudioSplitUndo5812.producerCommit).toBe('ba398dbc4ee29531afcc6f56110baf360bcb636f');
            const bytes = Uint8Array.from(atob(legacyAudioSplitUndo5812.futureRootBase64), (character) =>
                character.charCodeAt(0)
            );
            replaceCrdtDoc({ id: 'root', doc: Automerge.load(bytes) });
            projectCrdtToStores({ resetProjections: true });
            sessionStorage.setItem(UNDO_SESSION_KEY, legacyAudioSplitUndo5812.undoSessionMirror);
            hydrateProductionContracts();
            expect(trackStore.value?.tracks[0]?.clips).toEqual(legacyAudioSplitUndo5812.beforeClips);
            expect(undoHistoryStore.value?.future).toHaveLength(1);
            const recorded = parsePersistedUndoState(legacyAudioSplitUndo5812.undoSessionMirror);
            if (!Array.isArray(recorded.future) || !isRecord(recorded.future[0])) {
                throw new Error('Expected genuine historical future');
            }
            expect(undoHistoryStore.value?.future[0]?.id).toBe(recorded.future[0].id);
            await redo();
            expect(trackStore.value?.tracks[0]?.clips).toEqual(legacyAudioSplitUndo5812.afterSplitClips);
            expect(undoHistoryStore.value?.future).toHaveLength(0);
            expect((await undo()).headConsumed).toBe(true);
            expect(trackStore.value?.tracks[0]?.clips).toEqual(legacyAudioSplitUndo5812.beforeClips);
            await vi.waitFor(() => expect(futureEntries()).toHaveLength(1));
            reloadSavedProject();
            await redo();
            expect(trackStore.value?.tracks[0]?.clips).toEqual(legacyAudioSplitUndo5812.afterSplitClips);
        });

        it('keeps the wholly beat-only law at the declared complete-erasure compatibility boundary', async () => {
            const clip: Clip = {
                ...createClipFixture('clip-a', 0, 4),
                type: 'audio',
                audioBufferId: 'legacy-buffer',
                audioOffsetBeats: 0,
            };
            trackStore.set({
                tracks: [dummyTrack({ id: TRACK_ID, kind: 'audio', clips: [clip] })],
                selectedTrackId: null,
                ghostClips: [],
            });
            tempoMapStore.set({
                changes: [
                    { id: 'initial', beat: 0, tempo: 120, curve: 'instant' },
                    { id: 'fast', beat: 0.5, tempo: 240, curve: 'instant' },
                    { id: 'slow', beat: 1.5, tempo: 60, curve: 'instant' },
                ],
            });
            flushAutomergeStorageWrites();
            await executeAppAction({
                type: 'splitClip',
                payload: { clipId: clip.id, beat: 2, resolvedBeat: 2, rightClipId: 'legacy-right' },
            });
            expect(clipOnTrack(TRACK_ID, 'legacy-right')?.audioOffsetSeconds).toBe(1);
            expect((await undo()).headConsumed).toBe(true);
            await vi.waitFor(() => expect(futureEntries()).toHaveLength(1));
            const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
            if (!Array.isArray(saved.future) || !isRecord(saved.future[0])) {
                throw new Error('Expected actual split future');
            }
            // This deliberately constructs the legacy shape from a modern event.
            // It characterizes the declared ambiguity, not historical authenticity.
            for (const action of ['inverseAction', 'redoAction'] as const) {
                const replay = payload(saved.future[0], action);
                delete replay.splitSourceProof;
                for (const side of ['expected', 'replacement'] as const) {
                    const snapshot = savedSplitSnapshot(saved.future[0], action, side);
                    delete snapshot.audioSourceTempoAtStart;
                    for (const key of ['leftClip', 'rightClip']) {
                        const source = snapshot[key];
                        if (!isRecord(source)) {
                            continue;
                        }
                        for (const field of [
                            'audioOffsetSeconds',
                            'audioUnwrappedOffsetSeconds',
                            'audioLoopStartSeconds',
                            'audioLoopPassEntrySeconds',
                            'audioLoopPassOriginBeat',
                        ]) {
                            delete source[field];
                        }
                    }
                }
            }
            sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
            reloadSavedProject();
            expect(undoHistoryStore.value?.future).toHaveLength(1);
            await redo();
            const right = clipOnTrack(TRACK_ID, 'legacy-right');
            if (!right) {
                throw new Error('Expected legacy replay right clip');
            }
            expect(right.audioOffsetBeats).toBe(2);
            expect(right.audioOffsetSeconds).toBeUndefined();
            const segments = projectAudioLoopPassSegments({
                clip: right,
                loopLengthBeats: 2,
                iterationStartBeat: 2,
                iterationEndBeat: 4,
                stretchRatio: 1,
                tempoAtClipStart: readTempoAtBeat({ beat: 2 }),
                secondsAtBeat: (beat) => readSecondsAtBeat({ beat }),
            });
            expect(segments[0]?.sourceStartSeconds).toBe(2);
        });

        it('keeps forward proof frozen when Undo captures a later right take', async () => {
            await splitAudio();
            const past = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
            if (!Array.isArray(past.past) || !isRecord(past.past[0])) {
                throw new Error('Expected saved split');
            }
            const forward = structuredClone(payload(past.past[0], 'inverseAction').splitSourceProof);
            expect(forward).toBeDefined();
            const take = createTake('clip-right', 'Late right take', 2.5, 4);
            const lane = { ...createTakeLane(TRACK_ID), id: 'late-audio-lane', takes: [take] };
            takeLaneStore.set({ lanes: [lane] });
            flushAutomergeStorageWrites();
            expect((await undo()).headConsumed).toBe(true);
            await vi.waitFor(() => expect(futureEntries()).toHaveLength(1));
            const entry = futureEntries()[0]!;
            for (const action of ['inverseAction', 'redoAction'] as const) {
                expect(payload(entry, action).splitSourceProof).toEqual(forward);
                expect(payload(entry, action).retiredTakeSourceProof).toMatchObject({
                    changeHash: expect.any(String),
                    memberId: expect.any(String),
                });
                expect(payload(entry, action).retiredTakeSourceProof).not.toEqual(forward);
            }
            reloadSavedProject();
            await redo();
            expect(takeLaneStore.value?.lanes).toEqual([lane]);
            expect(clipOnTrack(TRACK_ID, 'clip-right')?.audioOffsetSeconds).toBe(108002 / 48000);
        });
    });

    describe('strip silence replay', () => {
        afterEach(() => vi.restoreAllMocks());

        it('keeps Undo and Redo of a strip silence across a binary reload', async () => {
            const source: Clip = {
                ...createClipFixture('clip-a', 0, 8),
                type: 'audio',
                audioBufferId: 'source-buffer',
                audioOffsetSeconds: 0,
            };
            trackStore.set({
                tracks: [dummyTrack({ id: TRACK_ID, kind: 'audio', clips: [source] })],
                selectedTrackId: TRACK_ID,
                ghostClips: [],
            });
            // Sound at 0.5-1 s and 2-3 s of a four-second source, silence around it.
            const channelData = new Float32Array(4 * 48000);
            channelData.fill(0.5, 0.5 * 48000, 48000);
            channelData.fill(0.5, 2 * 48000, 3 * 48000);
            vi.spyOn(audioBufferCache, 'get').mockReturnValue({
                getChannelData: () => channelData,
                length: channelData.length,
                numberOfChannels: 1,
                sampleRate: 48000,
                duration: channelData.length / 48000,
                copyFromChannel: () => undefined,
                copyToChannel: () => undefined,
            });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            const before = structuredClone(trackStore.value?.tracks[0]?.clips);

            await executeAppAction({ type: 'stripSilence', payload: { clipId: 'clip-a', minDuration: 0.1 } });
            const stripped = structuredClone(trackStore.value?.tracks[0]?.clips);
            expect(stripped).toHaveLength(2);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );

            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            expect(trackStore.value?.tracks[0]?.clips).toEqual(before);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
            );

            reloadSavedProject();
            await redo();
            expect(trackStore.value?.tracks[0]?.clips).toEqual(stripped);
        });

        it('keeps an agent-compiled strip silence, and the older entry behind it, across a binary reload', async () => {
            const source: Clip = {
                ...createClipFixture('clip-a', 0, 8),
                type: 'audio',
                audioBufferId: 'source-buffer',
                audioOffsetSeconds: 0,
            };
            trackStore.set({
                tracks: [dummyTrack({ id: TRACK_ID, kind: 'audio', name: 'Vox', clips: [source] })],
                selectedTrackId: TRACK_ID,
                ghostClips: [],
            });
            const channelData = new Float32Array(4 * 48000);
            channelData.fill(0.5, 0.5 * 48000, 48000);
            channelData.fill(0.5, 2 * 48000, 3 * 48000);
            vi.spyOn(audioBufferCache, 'get').mockReturnValue({
                getChannelData: () => channelData,
                length: channelData.length,
                numberOfChannels: 1,
                sampleRate: 48000,
                duration: channelData.length / 48000,
                copyFromChannel: () => undefined,
                copyToChannel: () => undefined,
            });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            const before = structuredClone(trackStore.value?.tracks[0]?.clips);

            await executeAppAction({ type: 'renameTrack', payload: { trackId: TRACK_ID, name: 'Lead Vox' } });
            const registration = getExecutableCommandRegistrations().find(
                (candidate) => candidate.actionType === 'stripSilence'
            );
            if (registration?.materializeCommandArguments === undefined) {
                throw new Error('stripSilence must be a registered command that materializes its plan');
            }
            const compiled: AppAction = {
                type: 'stripSilence',
                payload: { clipId: 'clip-a', minDuration: 0.1 },
            };
            registration.materializeCommandArguments(compiled);
            expect(registration.materializedArgumentsValidator?.(compiled.payload)).toBe(true);

            await executeAppActionBatch([compiled], { groupId: 'agent-strip-silence' });
            const stripped = structuredClone(trackStore.value?.tracks[0]?.clips);
            expect(stripped).toHaveLength(2);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
            );

            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            expect(trackStore.value?.tracks[0]?.clips).toEqual(before);
            expect((await undo()).headConsumed).toBe(true);
            expect(trackStore.value?.tracks[0]?.name).toBe('Vox');

            reloadSavedProject();
            await redo();
            await redo();
            expect(trackStore.value?.tracks[0]?.name).toBe('Lead Vox');
            expect(trackStore.value?.tracks[0]?.clips).toEqual(stripped);
        });

        function seedStripSource(locked: boolean): void {
            const source: Clip = {
                ...createClipFixture('clip-a', 0, 8),
                type: 'audio',
                audioBufferId: 'source-buffer',
                audioOffsetSeconds: 0,
                locked,
            };
            trackStore.set({
                tracks: [dummyTrack({ id: TRACK_ID, kind: 'audio', name: 'Vox', clips: [source] })],
                selectedTrackId: TRACK_ID,
                ghostClips: [],
            });
            const channelData = new Float32Array(4 * 48000);
            channelData.fill(0.5, 0.5 * 48000, 48000);
            channelData.fill(0.5, 2 * 48000, 3 * 48000);
            vi.spyOn(audioBufferCache, 'get').mockReturnValue({
                getChannelData: () => channelData,
                length: channelData.length,
                numberOfChannels: 1,
                sampleRate: 48000,
                duration: channelData.length / 48000,
                copyFromChannel: () => undefined,
                copyToChannel: () => undefined,
            });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
        }

        it('refuses to strip a locked clip, writing nothing', async () => {
            seedStripSource(true);
            const before = structuredClone(trackStore.value?.tracks[0]?.clips);

            await expect(
                executeAppAction({ type: 'stripSilence', payload: { clipId: 'clip-a', minDuration: 0.1 } })
            ).rejects.toThrow(/The clip is locked/);

            expect(trackStore.value?.tracks[0]?.clips).toEqual(before);
            expect(undoStore.value?.past).toEqual([]);
        });

        it('refuses a lock and a strip of the same clip in one batch, writing nothing', async () => {
            seedStripSource(false);
            const before = structuredClone(trackStore.value?.tracks[0]?.clips);
            const compiled: AppAction = { type: 'stripSilence', payload: { clipId: 'clip-a', minDuration: 0.1 } };
            getExecutableCommandRegistrations()
                .find((candidate) => candidate.actionType === 'stripSilence')
                ?.materializeCommandArguments?.(compiled);

            const result = await executeAppActionBatch(
                [{ type: 'lockClip', payload: { clipId: 'clip-a', locked: true } }, compiled],
                { groupId: 'agent-lock-then-strip' }
            );

            expect(result).toMatchObject({ status: 'rejected' });
            expect(trackStore.value?.tracks[0]?.clips).toEqual(before);
            expect(undoStore.value?.past).toEqual([]);
        });

        it('refuses a compiled strip of a clip locked between proposal and approval, writing nothing', async () => {
            seedStripSource(false);
            const registration = getExecutableCommandRegistrations().find(
                (candidate) => candidate.actionType === 'stripSilence'
            );
            const compiled: AppAction = { type: 'stripSilence', payload: { clipId: 'clip-a', minDuration: 0.1 } };
            registration?.materializeCommandArguments?.(compiled);
            expect(registration?.materializedArgumentsValidator?.(compiled.payload)).toBe(true);
            await executeAppAction({ type: 'lockClip', payload: { clipId: 'clip-a', locked: true } });
            const locked = structuredClone(trackStore.value?.tracks[0]?.clips);

            const result = await executeAppActionBatch([compiled], { groupId: 'agent-strip-after-lock' });

            expect(result).toMatchObject({ status: 'conflicted' });
            expect(JSON.stringify(result)).toMatch(/The clip is locked/);
            expect(trackStore.value?.tracks[0]?.clips).toEqual(locked);
            expect(undoStore.value?.past).toHaveLength(1);
        });

        it('refuses to redo a strip once its clip was locked, keeping the entry redoable', async () => {
            seedStripSource(false);
            await executeAppAction({ type: 'stripSilence', payload: { clipId: 'clip-a', minDuration: 0.1 } });
            expect((await undo()).headConsumed).toBe(true);
            // A collaborator locks the clip; that edit is not on this session's undo stack.
            await executeAppAction(
                { type: 'lockClip', payload: { clipId: 'clip-a', locked: true } },
                { skipUndo: true }
            );
            const locked = structuredClone(trackStore.value?.tracks[0]?.clips);
            const future = structuredClone(undoStore.value?.future);

            await redo();

            expect(trackStore.value?.tracks[0]?.clips).toEqual(locked);
            expect(undoStore.value?.future).toEqual(future);
        });
    });

    describe('groove extraction replay', () => {
        function extractedTemplates() {
            return (grooveTemplateStore.value?.templates ?? []).filter(
                (template) => template.provenance.type === 'midi-clip' && template.provenance.sourceId === 'clip-a'
            );
        }

        async function extractGrooveAsAgent(): Promise<void> {
            midiStore.set({
                probabilitySeed: 1,
                notesByClipId: {
                    'clip-a': [{ id: 'late-note', pitch: 60, startBeat: 0.02, duration: 1, velocity: 96 }],
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            });
            flushAutomergeStorageWrites();
            const registration = getExecutableCommandRegistrations().find(
                (candidate) => candidate.actionType === 'extractGroove'
            );
            if (registration?.materializeCommandArguments === undefined) {
                throw new Error('extractGroove must be a registered command that pins its template');
            }
            const compiled: AppAction = { type: 'extractGroove', payload: { clipId: 'clip-a' } };
            registration.materializeCommandArguments(compiled);
            expect(registration.materializedArgumentsValidator?.(compiled.payload)).toBe(true);
            await executeAppActionBatch([compiled], { groupId: 'agent-extract-groove' });
        }

        it('keeps an agent-compiled extraction, and the older entry behind it, across a binary reload', async () => {
            await executeAppAction({ type: 'renameTrack', payload: { trackId: TRACK_ID, name: 'Lead Keys' } });
            await extractGrooveAsAgent();
            const extracted = structuredClone(extractedTemplates());
            expect(extracted).toHaveLength(1);
            expect(extracted[0]?.name).toContain('Clip clip-a');
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
            );

            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            expect(extractedTemplates()).toEqual([]);
            expect((await undo()).headConsumed).toBe(true);
            expect(trackStore.value?.tracks[0]?.name).toBe('Keys');

            reloadSavedProject();
            await redo();
            await redo();
            expect(trackStore.value?.tracks[0]?.name).toBe('Lead Keys');
            expect(extractedTemplates()).toEqual(extracted);
        });

        it('refuses to undo an extraction whose template a later assignment uses, keeping both', async () => {
            await extractGrooveAsAgent();
            const [template] = extractedTemplates();
            if (template === undefined) {
                throw new Error('Expected the extracted template');
            }
            // A collaborator assigns the new template; that edit is not on this session's undo stack.
            expect(
                assignGrooveTemplate({ consumerType: 'clip', consumerId: 'clip-b', templateId: template.id, amount: 1 })
                    .ok
            ).toBe(true);
            flushAutomergeStorageWrites();
            const assignments = structuredClone(grooveTemplateStore.value?.assignments);

            reloadSavedProject();
            expect(undoStore.value?.past).toHaveLength(1);
            expect((await undo()).headConsumed).toBe(false);
            expect(extractedTemplates()).toEqual([template]);
            expect(grooveTemplateStore.value?.assignments).toEqual(assignments);
            expect(undoStore.value?.past).toHaveLength(1);
        });

        it.each([
            ['live', false],
            ['after a binary reload', true],
        ])(
            'consumes the undo of an extraction whose template a collaborator already deleted (%s)',
            async (_case, reload) => {
                await executeAppAction({ type: 'renameTrack', payload: { trackId: TRACK_ID, name: 'Lead Keys' } });
                await extractGrooveAsAgent();
                const [template] = extractedTemplates();
                if (template === undefined) {
                    throw new Error('Expected the extracted template');
                }
                // A collaborator deletes the new template; that edit is not on this session's undo stack.
                expect(deleteGrooveTemplate(template.id)).not.toBeNull();
                flushAutomergeStorageWrites();
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
                );
                if (reload) {
                    reloadSavedProject();
                }

                expect((await undo()).headConsumed).toBe(true);
                expect(extractedTemplates()).toEqual([]);
                expect(undoStore.value?.past).toHaveLength(1);
                expect((await undo()).headConsumed).toBe(true);
                expect(trackStore.value?.tracks[0]?.name).toBe('Keys');
            }
        );

        it('refuses to redo a pinned extraction once the clip notes changed, keeping both stacks', async () => {
            await extractGrooveAsAgent();
            expect((await undo()).headConsumed).toBe(true);
            expect(extractedTemplates()).toEqual([]);
            // A collaborator moves the note the extraction read.
            setNotesForClip('clip-a', [{ id: 'late-note', pitch: 60, startBeat: 0.04, duration: 1, velocity: 96 }]);
            flushAutomergeStorageWrites();
            const future = structuredClone(undoStore.value?.future);

            await redo();

            expect(extractedTemplates()).toEqual([]);
            expect(undoStore.value?.past).toEqual([]);
            expect(undoStore.value?.future).toEqual(future);
        });

        it('refuses to redo an extraction whose template id now holds other content, keeping both stacks', async () => {
            await extractGrooveAsAgent();
            const [template] = extractedTemplates();
            if (template === undefined) {
                throw new Error('Expected the extracted template');
            }
            expect((await undo()).headConsumed).toBe(true);
            expect(extractedTemplates()).toEqual([]);
            // A collaborator extracts the same unchanged notes under another name, so the id is taken.
            const collaboratorTemplate = { ...template, name: 'Collaborator groove' };
            expect(createGrooveTemplate(collaboratorTemplate).status).not.toBe('no-write');
            flushAutomergeStorageWrites();
            const future = structuredClone(undoStore.value?.future);

            await redo();

            expect(extractedTemplates()).toEqual([collaboratorTemplate]);
            expect(undoStore.value?.past).toEqual([]);
            expect(undoStore.value?.future).toEqual(future);
        });

        it('reports a template identity conflict as its code, writing nothing', async () => {
            await extractGrooveAsAgent();
            const [template] = extractedTemplates();
            if (template === undefined) {
                throw new Error('Expected the extracted template');
            }
            expect((await undo()).headConsumed).toBe(true);
            createGrooveTemplate({ ...template, name: 'Collaborator groove' });
            flushAutomergeStorageWrites();

            const refusal = await executeAppAction({
                type: 'extractGroove',
                payload: { clipId: 'clip-a', templateId: template.id },
            }).then(
                () => null,
                (error: unknown) => error
            );

            if (!isAppActionConflictError(refusal)) {
                throw new Error('Expected the extraction to be refused as a conflict');
            }
            expect(getGrooveExtractionActionErrorCode(refusal.reason)).toBe('template-identity-conflict');
            expect(extractedTemplates()).toEqual([{ ...template, name: 'Collaborator groove' }]);
        });

        it('reports a stale pinned extraction as its divergence code, writing nothing', async () => {
            midiStore.set({
                probabilitySeed: 1,
                notesByClipId: {
                    'clip-a': [{ id: 'late-note', pitch: 60, startBeat: 0.02, duration: 1, velocity: 96 }],
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            });
            flushAutomergeStorageWrites();
            const pinned: AppAction = { type: 'extractGroove', payload: { clipId: 'clip-a' } };
            getExecutableCommandRegistrations()
                .find((candidate) => candidate.actionType === 'extractGroove')
                ?.materializeCommandArguments?.(pinned);
            setNotesForClip('clip-a', [{ id: 'late-note', pitch: 60, startBeat: 0.04, duration: 1, velocity: 96 }]);
            flushAutomergeStorageWrites();

            const refusal = await executeAppAction(pinned).then(
                () => null,
                (error: unknown) => error
            );

            if (!isAppActionConflictError(refusal)) {
                throw new Error('Expected the extraction to be refused as a conflict');
            }
            expect(getGrooveExtractionActionErrorCode(refusal.reason)).toBe('source-revision-mismatch');
            expect(extractedTemplates()).toEqual([]);
            expect(undoStore.value?.past).toEqual([]);
        });
    });

    describe('groove application replay', () => {
        const PRIOR_ASSIGNMENT = {
            consumerType: 'clip' as const,
            consumerId: 'clip-a',
            templateId: 'mpc-60',
            amount: 0.4,
        };

        function clipAssignment(clipId = 'clip-a') {
            return (
                grooveTemplateStore.value?.assignments.find(
                    (assignment) => assignment.consumerType === 'clip' && assignment.consumerId === clipId
                ) ?? null
            );
        }

        function seedNotes(clipIds: readonly string[] = ['clip-a']): void {
            midiStore.set({
                probabilitySeed: 1,
                notesByClipId: Object.fromEntries(
                    clipIds.map((clipId) => [
                        clipId,
                        [{ id: `${clipId}-late-note`, pitch: 60, startBeat: 0.02, duration: 1, velocity: 96 }],
                    ])
                ),
                ccByClipId: {},
                pitchBendByClipId: {},
            });
            flushAutomergeStorageWrites();
        }

        /** What an agent batch runs: preflight validation of the whole batch and guarded compensation. */
        function runAsAgent(actions: ExecutableCommandAction[]) {
            for (const action of actions) {
                getExecutableCommandRegistrations()
                    .find((candidate) => candidate.actionType === action.type)
                    ?.materializeCommandArguments?.(action);
            }
            return executeAppActionBatch(actions, { groupId: 'agent-groove', requireCompensation: true });
        }

        function setClipFields(clipId: string, fields: Partial<Clip>): void {
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) => ({
                    ...track,
                    clips: track.clips.map((clip) => (clip.id === clipId ? { ...clip, ...fields } : clip)),
                })),
            });
        }

        function applyGroove(grooveId: string, clipId = 'clip-a', amount?: number): ApplyGrooveAction {
            const action: ApplyGrooveAction = { type: 'applyGroove', payload: { clipId, grooveId } };
            if (amount !== undefined) {
                action.payload.amount = amount;
            }
            return action;
        }

        it('assigns a built-in template, then undoes to the exact prior assignment and redoes across reloads', async () => {
            seedNotes();
            expect(assignGrooveTemplate({ ...PRIOR_ASSIGNMENT }).ok).toBe(true);
            flushAutomergeStorageWrites();

            expect(await runAsAgent([applyGroove('swing-light', 'clip-a', 0.75)])).toMatchObject({
                status: 'committed',
            });
            const applied = { consumerType: 'clip', consumerId: 'clip-a', templateId: 'swing-light', amount: 0.75 };
            expect(clipAssignment()).toEqual(applied);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );

            reloadSavedProject();
            expect(undoStore.value?.past).toHaveLength(1);
            expect((await undo()).headConsumed).toBe(true);
            expect(clipAssignment()).toEqual(PRIOR_ASSIGNMENT);

            reloadSavedProject();
            await redo();
            expect(clipAssignment()).toEqual(applied);
        });

        it('undoes an application to a clip that had no groove back to none', async () => {
            seedNotes();
            expect(await runAsAgent([applyGroove('swing-light')])).toMatchObject({ status: 'committed' });
            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            expect(clipAssignment()).toBeNull();
        });

        it('assigns a template the project itself holds', async () => {
            seedNotes();
            createGrooveTemplate({
                id: 'project-groove',
                name: 'Project groove',
                subdivision: '1/16',
                slots: [{ index: 1, timingOffset: 0.02, dynamicsOffset: -0.1 }],
                provenance: { type: 'user', sourceId: 'project-groove' },
            });
            flushAutomergeStorageWrites();

            expect(await runAsAgent([applyGroove('project-groove')])).toMatchObject({ status: 'committed' });
            expect(clipAssignment()?.templateId).toBe('project-groove');
        });

        it('refuses a template the pool does not hold, naming it, and writes nothing', async () => {
            seedNotes();
            const result = await runAsAgent([applyGroove('provider-invented-swing')]);

            expect(result).toMatchObject({
                status: 'conflicted',
                reason: expect.stringContaining('Groove template "provider-invented-swing" is not in the groove pool'),
            });
            expect(clipAssignment()).toBeNull();
            expect(undoStore.value?.past ?? []).toEqual([]);
        });

        it.each([
            [
                'a locked clip',
                () => {
                    setClipFields('clip-a', { locked: true });
                },
                'Clip "clip-a" is locked',
            ],
            [
                'a clip on a frozen track',
                () => {
                    trackStore.set({
                        ...trackStore.value!,
                        tracks: trackStore.value!.tracks.map((track) => ({ ...track, frozen: true })),
                    });
                },
                'Clip "clip-a" is on a frozen track',
            ],
            [
                'an audio clip',
                () => {
                    setClipFields('clip-a', { type: 'audio', audioBufferId: 'buffer-a' });
                },
                'Clip "clip-a" is not a MIDI clip',
            ],
            ['a clip with no notes', () => seedNotes([]), 'Clip "clip-a" has no notes for a groove to shape'],
        ])('refuses %s with its reason and writes nothing', async (_case, arrange, reason) => {
            seedNotes();
            arrange();
            flushAutomergeStorageWrites();

            const result = await runAsAgent([applyGroove('swing-light')]);

            expect(result).toMatchObject({ status: 'conflicted', reason: expect.stringContaining(reason) });
            expect(clipAssignment()).toBeNull();
        });

        it('applies the template an extraction earlier in the batch creates, and undoes both as one step after a reload', async () => {
            seedNotes(['clip-a', 'clip-b']);
            const result = await runAsAgent([
                { type: 'extractGroove', payload: { clipId: 'clip-a' } },
                applyGroove('groove-clip-a-v1', 'clip-b'),
            ]);

            expect(result).toMatchObject({ status: 'committed' });
            expect(grooveTemplateStore.value?.templates.some((template) => template.id === 'groove-clip-a-v1')).toBe(
                true
            );
            expect(clipAssignment('clip-b')?.templateId).toBe('groove-clip-a-v1');

            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            expect(clipAssignment('clip-b')).toBeNull();
            expect(grooveTemplateStore.value?.templates.some((template) => template.id === 'groove-clip-a-v1')).toBe(
                false
            );
        });

        it('describes a second application in the batch against the first, so one undo restores the clip', async () => {
            seedNotes();
            expect(assignGrooveTemplate({ ...PRIOR_ASSIGNMENT }).ok).toBe(true);
            flushAutomergeStorageWrites();

            const result = await runAsAgent([applyGroove('swing-light'), applyGroove('sp-1200', 'clip-a', 0.5)]);

            expect(result).toMatchObject({ status: 'committed' });
            expect(clipAssignment()?.templateId).toBe('sp-1200');
            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            expect(clipAssignment()).toEqual(PRIOR_ASSIGNMENT);
        });

        it('refuses to undo an application whose assignment changed since, keeping the later one', async () => {
            seedNotes();
            expect(await runAsAgent([applyGroove('swing-light')])).toMatchObject({ status: 'committed' });
            // A collaborator reassigns the clip; that edit is not on this session's undo stack.
            const later = { consumerType: 'clip' as const, consumerId: 'clip-a', templateId: 'mpc-60', amount: 0.9 };
            expect(assignGrooveTemplate(later).ok).toBe(true);
            flushAutomergeStorageWrites();

            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(false);
            expect(clipAssignment()).toEqual(later);
            expect(undoStore.value?.past).toHaveLength(1);
        });

        it('applies a groove to a clip and notes the same batch creates first', async () => {
            seedNotes();
            const result = await runAsAgent([
                {
                    type: 'addClip',
                    payload: {
                        id: 'new-clip',
                        trackId: TRACK_ID,
                        startBeat: 20,
                        endBeat: 24,
                        name: 'New',
                        type: 'midi',
                    },
                },
                {
                    type: 'addNotes',
                    payload: {
                        clipId: 'new-clip',
                        notes: [{ id: 'new-note', pitch: 62, startBeat: 0.03, duration: 1, velocity: 90 }],
                    },
                },
                applyGroove('swing-light', 'new-clip'),
            ]);

            expect(result).toMatchObject({ status: 'committed' });
            expect(clipAssignment('new-clip')?.templateId).toBe('swing-light');
        });

        it('refuses a groove on a clip an earlier action in the batch removes, rolling the batch back', async () => {
            seedNotes();
            // An agent batch refuses removeClip outright; an ordinary batch validates up front the same way.
            const result = await executeAppActionBatch(
                [{ type: 'removeClip', payload: { clipId: 'clip-a' } }, applyGroove('swing-light')],
                { groupId: 'remove-then-groove' }
            );

            expect(result).toMatchObject({ reason: expect.stringContaining('Clip "clip-a" does not exist') });
            expect(result.status).not.toBe('committed');
            expect(clipAssignment()).toBeNull();
            expect(trackStore.value?.tracks.some((track) => track.clips.some((clip) => clip.id === 'clip-a'))).toBe(
                true
            );
            expect(undoStore.value?.past ?? []).toEqual([]);
        });

        it('refuses to undo onto a template a collaborator deleted since, keeping the clip on the later groove', async () => {
            seedNotes();
            createGrooveTemplate({
                id: 'project-groove',
                name: 'Project groove',
                subdivision: '1/16',
                slots: [{ index: 1, timingOffset: 0.02, dynamicsOffset: -0.1 }],
                provenance: { type: 'user', sourceId: 'project-groove' },
            });
            expect(
                assignGrooveTemplate({
                    consumerType: 'clip',
                    consumerId: 'clip-a',
                    templateId: 'project-groove',
                    amount: 1,
                }).ok
            ).toBe(true);
            flushAutomergeStorageWrites();
            expect(await runAsAgent([applyGroove('swing-light')])).toMatchObject({ status: 'committed' });
            // A collaborator deletes the template the clip held before; the clip now holds swing-light.
            expect(deleteGrooveTemplate('project-groove')).not.toBeNull();
            flushAutomergeStorageWrites();

            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(false);
            expect(clipAssignment()?.templateId).toBe('swing-light');
            expect(grooveTemplateStore.value?.assignments.some((entry) => entry.templateId === 'project-groove')).toBe(
                false
            );
        });
    });

    describe('velocity, humanize and chord-track replay', () => {
        const SEEDED_NOTES = [
            { id: 'n-soft', pitch: 60, startBeat: 1, duration: 1, velocity: 20 },
            { id: 'n-loud', pitch: 64, startBeat: 2, duration: 1, velocity: 100 },
        ];
        const SEEDED_CHORDS = {
            enabled: true,
            events: [
                { id: 'chord-a', beat: 0, root: 0, quality: 'major' as const, duration: 4 },
                { id: 'chord-b', beat: 4, root: 7, quality: '7' as const, duration: 2.5 },
            ],
        };

        function seedClipNotes(): void {
            midiStore.set({
                probabilitySeed: 1,
                notesByClipId: { 'clip-a': structuredClone(SEEDED_NOTES) },
                ccByClipId: {},
                pitchBendByClipId: {},
            });
            flushAutomergeStorageWrites();
        }

        function clipNotes() {
            return structuredClone(midiStore.value?.notesByClipId['clip-a'] ?? []);
        }

        /** One compensated batch, the route an agent's batch takes once its arguments are materialised. */
        function runAsBatch(actions: AppAction[]) {
            return executeAppActionBatch(actions, { groupId: 'agent-velocity', requireCompensation: true });
        }

        it('scales velocities by a curve, then undoes to the exact prior notes and redoes across reloads', async () => {
            seedClipNotes();
            const result = await runAsBatch([
                {
                    type: 'scaleVelocities',
                    payload: { clipId: 'clip-a', curve: 'compress', minVelocity: 10, maxVelocity: 110 },
                },
            ]);

            expect(result).toMatchObject({ status: 'committed' });
            const scaled = clipNotes();
            expect(scaled.map((note) => note.velocity)).toEqual([40, 80]);

            await vi.waitFor(() =>
                expect(
                    parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past,
                    String(sessionStorage.getItem(UNDO_SESSION_KEY)).slice(0, 600)
                ).toHaveLength(1)
            );

            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            expect(clipNotes()).toEqual(SEEDED_NOTES);

            reloadSavedProject();
            await redo();
            expect(clipNotes()).toEqual(scaled);
        });

        it('refuses to undo a velocity curve over notes edited since, keeping the later edit', async () => {
            seedClipNotes();
            expect(
                await runAsBatch([{ type: 'scaleVelocities', payload: { clipId: 'clip-a', curve: 'expand' } }])
            ).toMatchObject({ status: 'committed' });
            const edited = clipNotes().map((note) => ({ ...note, velocity: 77 }));
            setNotesForClip('clip-a', edited);
            flushAutomergeStorageWrites();

            expect((await undo()).headConsumed).toBe(false);
            expect(clipNotes()).toEqual(edited);
        });

        it('humanizes with the seed fixed when the batch first describes it, so redo lands every note where it first landed', async () => {
            seedClipNotes();
            const action: Extract<AppAction, { type: 'humanizeNotes' }> = {
                type: 'humanizeNotes',
                payload: { clipId: 'clip-a', amount: 0.5 },
            };

            expect(await runAsBatch([action])).toMatchObject({ status: 'committed' });
            const humanized = clipNotes();
            expect(humanized).not.toEqual(SEEDED_NOTES);
            expect(typeof action.payload.seed).toBe('number');

            await vi.waitFor(() =>
                expect(
                    parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past,
                    String(sessionStorage.getItem(UNDO_SESSION_KEY)).slice(0, 600)
                ).toHaveLength(1)
            );

            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            expect(clipNotes()).toEqual(SEEDED_NOTES);

            reloadSavedProject();
            await redo();
            expect(clipNotes()).toEqual(humanized);
        });

        it('replays seeded selected humanization across reloads without changing its neighbor', async () => {
            seedClipNotes();
            const action: Extract<AppAction, { type: 'humanizeNotes' }> = {
                type: 'humanizeNotes',
                payload: { clipId: 'clip-a', amount: 0.5, velocityAmount: 0.5, seed: 17, noteIds: ['n-soft'] },
            };
            expect(await runAsBatch([action])).toMatchObject({ status: 'committed' });
            const humanized = clipNotes();
            expect(humanized[0]).not.toEqual(SEEDED_NOTES[0]);
            expect(humanized[1]).toEqual(SEEDED_NOTES[1]);

            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );
            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            expect(clipNotes()).toEqual(SEEDED_NOTES);

            reloadSavedProject();
            await redo();
            expect(clipNotes()).toEqual(humanized);
        });

        it('refuses a velocity curve on a locked clip, writing nothing', async () => {
            seedClipNotes();
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) => ({
                    ...track,
                    clips: track.clips.map((clip) => (clip.id === 'clip-a' ? { ...clip, locked: true } : clip)),
                })),
            });
            flushAutomergeStorageWrites();

            // Omit requireCompensation so executeAppActionBatch reaches handleScaleVelocities.validate instead of rejecting pre-validation as uncompensable.
            const result = await executeAppActionBatch(
                [{ type: 'scaleVelocities', payload: { clipId: 'clip-a', curve: 'compress' } }],
                { groupId: 'agent-velocity' }
            );

            expect(result).toMatchObject({
                status: 'conflicted',
                reason: expect.stringContaining('Clip "clip-a" is not a writable MIDI clip'),
            });
            expect(clipNotes()).toEqual(SEEDED_NOTES);
            expect(undoStore.value?.past ?? []).toEqual([]);
        });

        it('clears the chord track, then undoes to every removed chord exactly and redoes across reloads', async () => {
            chordTrackStore.set(structuredClone(SEEDED_CHORDS));
            flushAutomergeStorageWrites();

            const cleared = await runAsBatch([{ type: 'clearChordTrack' }]);
            expect(cleared.status, JSON.stringify(cleared)).toBe('committed');
            expect(chordTrackStore.value?.events).toEqual([]);

            await vi.waitFor(() =>
                expect(
                    parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past,
                    String(sessionStorage.getItem(UNDO_SESSION_KEY)).slice(0, 600)
                ).toHaveLength(1)
            );

            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            expect(chordTrackStore.value).toEqual(SEEDED_CHORDS);

            reloadSavedProject();
            await redo();
            expect(chordTrackStore.value).toEqual({ enabled: true, events: [] });
        });

        it('adds a chord under the application-minted id, and a toggle after it undoes as one batch', async () => {
            chordTrackStore.set(structuredClone(SEEDED_CHORDS));
            flushAutomergeStorageWrites();
            const add: AppAction = {
                type: 'addChordEvent',
                payload: { beat: 8, root: 5, quality: 'minor' },
            };

            expect(await runAsBatch([add, { type: 'toggleChordTrack', payload: { enabled: false } }])).toMatchObject({
                status: 'committed',
            });
            const eventId = chordTrackStore.value?.events.find((event) => event.beat === 8)?.id;
            expect(eventId).toMatch(/^chord-command-/);
            expect(chordTrackStore.value?.enabled).toBe(false);
            expect(chordTrackStore.value?.events.map((event) => event.id)).toEqual(['chord-a', 'chord-b', eventId]);

            await vi.waitFor(() =>
                expect(
                    parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past,
                    String(sessionStorage.getItem(UNDO_SESSION_KEY)).slice(0, 600)
                ).toHaveLength(2)
            );

            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            expect(chordTrackStore.value).toEqual(SEEDED_CHORDS);

            reloadSavedProject();
            await redo();
            expect(chordTrackStore.value?.events.map((event) => event.id)).toEqual(['chord-a', 'chord-b', eventId]);
            expect(chordTrackStore.value?.enabled).toBe(false);
        });
    });

    describe('clip structure and reverse edit replay', () => {
        const MIDI_TRACK = 'track-pattern';
        const AUDIO_TRACK = 'track-audio';
        const FRAMES = 4_800;

        function fakeBuffer(): AudioBuffer {
            const channel = Float32Array.from({ length: FRAMES }, (_, index) => index);
            // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the reverse reads only these members
            return {
                length: FRAMES,
                sampleRate: 48_000,
                numberOfChannels: 1,
                duration: FRAMES / 48_000,
                getChannelData: () => channel,
            } as unknown as AudioBuffer;
        }

        function clipNamed(id: string) {
            return trackStore.value?.tracks.flatMap((track) => track.clips).find((clip) => clip.id === id);
        }

        function seedStructureProject(): void {
            trackStore.set({
                tracks: [
                    dummyTrack({
                        id: MIDI_TRACK,
                        kind: 'midi',
                        clips: [
                            ClipDummy.create({
                                id: 'pattern',
                                trackId: MIDI_TRACK,
                                type: 'midi',
                                audioBufferId: undefined,
                            }),
                            ClipDummy.create({
                                id: 'instance',
                                trackId: MIDI_TRACK,
                                type: 'midi',
                                audioBufferId: undefined,
                                startBeat: 8,
                                endBeat: 12,
                                parentClipId: 'pattern',
                                overrides: { notes: true },
                            }),
                        ],
                    }),
                    dummyTrack({
                        id: AUDIO_TRACK,
                        kind: 'audio',
                        clips: [
                            ClipDummy.create({
                                id: 'verse',
                                trackId: AUDIO_TRACK,
                                name: 'Verse',
                                audioBufferId: 'verse-source',
                                fadeInBeats: 1,
                                fadeOutBeats: 0.25,
                            }),
                        ],
                    }),
                ],
                selectedTrackId: MIDI_TRACK,
                ghostClips: [],
            });
            flushAutomergeStorageWrites();
        }

        function runAsAgent(actions: AppAction[]) {
            return executeAppActionBatch(actions, { groupId: 'agent-structure', requireCompensation: true });
        }

        beforeEach(() => {
            setArrangementEventBus({ emit: () => Promise.resolve() });
            vi.stubGlobal('AudioBuffer', function () {
                return fakeBuffer();
            });
            audioBufferCache.set('verse-source', fakeBuffer());
            seedStructureProject();
        });

        afterEach(() => {
            vi.unstubAllGlobals();
        });

        it('detachPatternInstance is one undo step whose undo and redo survive a page reload', async () => {
            expect(
                await runAsAgent([{ type: 'detachPatternInstance', payload: { clipId: 'instance' } }])
            ).toMatchObject({ status: 'committed' });
            expect(clipNamed('instance')?.parentClipId).toBeUndefined();
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );

            reloadSavedProject();
            expect(undoStore.value?.past).toHaveLength(1);
            expect((await undo()).headConsumed).toBe(true);
            expect(clipNamed('instance')).toMatchObject({ parentClipId: 'pattern', overrides: { notes: true } });

            reloadSavedProject();
            await redo();
            expect(clipNamed('instance')?.parentClipId).toBeUndefined();
            expect(clipNamed('instance')?.overrides).toBeUndefined();
        });

        it('createPatternInstance is one undo step that removes and recreates the same instance across reloads', async () => {
            setNotesForClip('pattern', [
                { id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 },
            ] as Parameters<typeof setNotesForClip>[1]);
            flushAutomergeStorageWrites();
            const action: AppAction = {
                type: 'createPatternInstance',
                payload: { sourceClipId: 'pattern', targetTrackId: MIDI_TRACK, startBeat: 16 },
            };

            expect(await runAsAgent([action])).toMatchObject({ status: 'committed' });
            const createdId = trackStore.value?.tracks
                .flatMap((track) => track.clips)
                .find((clip) => clip.parentClipId === 'pattern' && clip.startBeat === 16)?.id;
            expect(createdId).toMatch(/^clip-inst-/);
            expect(clipNamed(createdId ?? '')).toMatchObject({ parentClipId: 'pattern', startBeat: 16 });
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );

            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            expect(clipNamed(createdId ?? '')).toBeUndefined();

            reloadSavedProject();
            await redo();
            expect(clipNamed(createdId ?? '')).toMatchObject({ parentClipId: 'pattern', startBeat: 16 });
        });

        it('reverseClip is one undo step whose undo and redo restore the exact buffer, name and fades across reloads', async () => {
            expect(await runAsAgent([{ type: 'reverseClip', payload: { clipId: 'verse' } }])).toMatchObject({
                status: 'committed',
            });
            const reversed = clipNamed('verse');
            expect(reversed).toMatchObject({ name: 'Verse (reversed)', fadeInBeats: 0.25, fadeOutBeats: 1 });
            const reversedBufferId = reversed?.audioBufferId;
            expect(reversedBufferId).toMatch(/^reversed-command-/);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );

            reloadSavedProject();
            // The restored history still owns both buffers, so the cache keeps the PCM an undo or redo needs.
            expect(readUndoHistoryAudioBufferIds()).toEqual(new Set(['verse-source', reversedBufferId]));
            expect((await undo()).headConsumed).toBe(true);
            expect(clipNamed('verse')).toMatchObject({
                name: 'Verse',
                audioBufferId: 'verse-source',
                fadeInBeats: 1,
                fadeOutBeats: 0.25,
            });

            reloadSavedProject();
            await redo();
            expect(clipNamed('verse')).toMatchObject({
                name: 'Verse (reversed)',
                audioBufferId: reversedBufferId,
                fadeInBeats: 0.25,
                fadeOutBeats: 1,
            });
        });

        it('refuses to undo a reverse onto a clip a later edit moved to another buffer', async () => {
            expect(await runAsAgent([{ type: 'reverseClip', payload: { clipId: 'verse' } }])).toMatchObject({
                status: 'committed',
            });
            const current = trackStore.value;
            if (!current) {
                throw new Error('Expected a project');
            }
            trackStore.set({
                ...current,
                tracks: current.tracks.map((track) => ({
                    ...track,
                    clips: track.clips.map((clip) =>
                        clip.id === 'verse' ? { ...clip, audioBufferId: 'later-edit' } : clip
                    ),
                })),
            });
            flushAutomergeStorageWrites();

            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(false);
            expect(clipNamed('verse')?.audioBufferId).toBe('later-edit');
        });
    });

    describe('global time edit replay', () => {
        function clipSpans(): string {
            const spans = (trackStore.value?.tracks ?? [])
                .flatMap((track) => track.clips)
                .map((clip) => [clip.startBeat, clip.endBeat])
                .toSorted((left, right) => (left[0] ?? 0) - (right[0] ?? 0) || (left[1] ?? 0) - (right[1] ?? 0));
            return JSON.stringify(spans);
        }

        function meterChanges(): string {
            return JSON.stringify(timeSignatureMapStore.value?.changes ?? []);
        }

        beforeEach(() => {
            setArrangementEventBus({ emit: () => Promise.resolve() });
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
            timeSignatureMapStore.set({ changes: [] });
            trackStore.set({
                tracks: [
                    dummyTrack({
                        id: TRACK_ID,
                        kind: 'midi',
                        clips: [{ ...createClipFixture('clip-time', 0, 32), type: 'midi' as const }],
                    }),
                ],
                selectedTrackId: TRACK_ID,
                ghostClips: [],
            });
            flushAutomergeStorageWrites();
        });

        it.each([
            ['deleteTime', { type: 'deleteTime', payload: { startBeat: 8, endBeat: 16 } }, 'spans'],
            ['insertTime', { type: 'insertTime', payload: { atBeat: 8, durationBeats: 4 } }, 'spans'],
            ['duplicateTimeRange', { type: 'duplicateTimeRange', payload: { startBeat: 8, endBeat: 16 } }, 'spans'],
            [
                'addTimeSignatureChange',
                { type: 'addTimeSignatureChange', payload: { beat: 16, numerator: 3, denominator: 4 } },
                'meter',
            ],
        ] as const)(
            '%s is one undo step whose undo and redo survive a page reload',
            async (_name, action, readerKey) => {
                const read = readerKey === 'spans' ? clipSpans : meterChanges;
                const original = read();

                expect(
                    await executeAppActionBatch([structuredClone(action)], {
                        groupId: 'agent-time-edit',
                        requireCompensation: true,
                    })
                ).toMatchObject({ status: 'committed' });
                const written = read();
                expect(written).not.toBe(original);
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
                );

                reloadSavedProject();
                expect(undoStore.value?.past).toHaveLength(1);
                expect((await undo()).headConsumed).toBe(true);
                expect(read()).toBe(original);

                reloadSavedProject();
                await redo();
                expect(read()).toBe(written);
            }
        );

        it('undoes the removal of a meter change after a reload, restoring the change as it was', async () => {
            timeSignatureMapStore.set({ changes: [{ id: 'ts-16', beat: 16, numerator: 3, denominator: 4 }] });
            flushAutomergeStorageWrites();
            const original = meterChanges();

            expect(
                await executeAppActionBatch([{ type: 'removeTimeSignatureChange', payload: { beat: 16 } }], {
                    groupId: 'agent-meter-remove',
                    requireCompensation: true,
                })
            ).toMatchObject({ status: 'committed' });
            expect(meterChanges()).toBe('[]');
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );

            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            expect(meterChanges()).toBe(original);
        });

        it('undoes two meter changes of one batch in one step', async () => {
            expect(
                await executeAppActionBatch(
                    [
                        { type: 'addTimeSignatureChange', payload: { beat: 16, numerator: 3, denominator: 4 } },
                        { type: 'addTimeSignatureChange', payload: { beat: 34, numerator: 6, denominator: 8 } },
                    ],
                    { groupId: 'agent-meter-two', requireCompensation: true }
                )
            ).toMatchObject({ status: 'committed' });
            expect(JSON.parse(meterChanges())).toHaveLength(2);

            expect((await undo()).headConsumed).toBe(true);
            expect(meterChanges()).toBe('[]');
        });

        it('replays duplicateTimeRange with tempo and meter events inside [8, 16) and after 16 across binary save/reload, undo and redo', async () => {
            const initialTempo = [
                { id: 't-0', beat: 0, tempo: 120, curve: 'instant' as const },
                { id: 't-8', beat: 8, tempo: 90, curve: 'instant' as const },
                { id: 't-12', beat: 12, tempo: 140, curve: 'instant' as const },
                { id: 't-24', beat: 24, tempo: 110, curve: 'instant' as const },
            ];
            const initialMeters = [
                { id: 'm-0', beat: 0, numerator: 4, denominator: 4 },
                { id: 'm-8', beat: 8, numerator: 3, denominator: 4 },
                { id: 'm-12', beat: 12, numerator: 6, denominator: 8 },
                { id: 'm-24', beat: 24, numerator: 4, denominator: 4 },
            ];
            tempoMapStore.set({ changes: structuredClone(initialTempo) });
            timeSignatureMapStore.set({ changes: structuredClone(initialMeters) });
            trackStore.set({
                tracks: [
                    dummyTrack({
                        id: TRACK_ID,
                        kind: 'midi',
                        clips: [
                            { ...createClipFixture('clip-in', 8, 16), type: 'midi' as const },
                            { ...createClipFixture('clip-after', 24, 28), type: 'midi' as const },
                        ],
                    }),
                ],
                selectedTrackId: TRACK_ID,
                ghostClips: [],
            });
            flushAutomergeStorageWrites();
            const originalSpans = clipSpans();

            expect(
                await executeAppActionBatch([{ type: 'duplicateTimeRange', payload: { startBeat: 8, endBeat: 16 } }], {
                    groupId: 'agent-duplicate-maps',
                    requireCompensation: true,
                })
            ).toMatchObject({ status: 'committed' });

            const writtenTempo = structuredClone(tempoMapStore.value?.changes ?? []);
            const writtenMeters = structuredClone(timeSignatureMapStore.value?.changes ?? []);
            const writtenSpans = clipSpans();
            expect(writtenTempo.map(({ beat, tempo, curve }) => [beat, tempo, curve])).toEqual([
                [0, 120, 'instant'],
                [8, 90, 'instant'],
                [12, 140, 'instant'],
                [16, 90, 'instant'],
                [20, 140, 'instant'],
                [32, 110, 'instant'],
            ]);
            expect(writtenMeters.map(({ beat, numerator, denominator }) => [beat, numerator, denominator])).toEqual([
                [0, 4, 4],
                [8, 3, 4],
                [12, 6, 8],
                [16, 3, 4],
                [20, 6, 8],
                [32, 4, 4],
            ]);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );

            reloadSavedProject();
            expect(tempoMapStore.value?.changes).toEqual(writtenTempo);
            expect(timeSignatureMapStore.value?.changes).toEqual(writtenMeters);
            expect(clipSpans()).toBe(writtenSpans);

            expect((await undo()).headConsumed).toBe(true);
            expect(tempoMapStore.value?.changes).toEqual(initialTempo);
            expect(timeSignatureMapStore.value?.changes).toEqual(initialMeters);
            expect(clipSpans()).toBe(originalSpans);

            reloadSavedProject();
            expect(tempoMapStore.value?.changes).toEqual(initialTempo);
            expect(timeSignatureMapStore.value?.changes).toEqual(initialMeters);
            expect(clipSpans()).toBe(originalSpans);

            await redo();
            expect(tempoMapStore.value?.changes).toEqual(writtenTempo);
            expect(timeSignatureMapStore.value?.changes).toEqual(writtenMeters);
            expect(clipSpans()).toBe(writtenSpans);
        });
    });

    describe('track display edit replay', () => {
        const FOLDER_ID = 'track-folder';
        const SHORT_ID = 'track-short';

        function trackNamed(id: string) {
            const track = trackStore.value?.tracks.find((candidate) => candidate.id === id);
            if (track === undefined) {
                throw new Error(`Expected track ${id}`);
            }
            return track;
        }

        function heights(): Record<string, number> {
            return Object.fromEntries((trackStore.value?.tracks ?? []).map((track) => [track.id, track.height]));
        }

        function seedDisplayTracks(): void {
            trackStore.set({
                tracks: [
                    dummyTrack({ id: TRACK_ID, kind: 'midi', height: 80 }),
                    dummyTrack({ id: FOLDER_ID, kind: 'folder', height: 290 }),
                    dummyTrack({ id: SHORT_ID, kind: 'audio', height: 31, frozen: true }),
                ],
                selectedTrackId: TRACK_ID,
                ghostClips: [],
            });
            flushAutomergeStorageWrites();
        }

        /** One compensated batch, as an agent batch runs. */
        function runAsAgent(actions: AppAction[], requireCompensation = true) {
            return executeAppActionBatch(actions, { groupId: 'agent-display', requireCompensation });
        }

        beforeEach(() => {
            setArrangementEventBus({ emit: () => Promise.resolve() });
            seedDisplayTracks();
        });

        it.each([
            [
                'hideTrack',
                { type: 'hideTrack', payload: { trackId: TRACK_ID, hidden: true } },
                () => trackNamed(TRACK_ID).hidden,
                true,
            ],
            [
                'disableTrack',
                { type: 'disableTrack', payload: { trackId: TRACK_ID, disabled: true } },
                () => trackNamed(TRACK_ID).disabled,
                true,
            ],
            [
                'setTrackNotes',
                { type: 'setTrackNotes', payload: { trackId: TRACK_ID, notes: 'Re-record the bridge' } },
                () => trackNamed(TRACK_ID).notes,
                'Re-record the bridge',
            ],
            [
                'foldTrack',
                { type: 'foldTrack', payload: { trackId: FOLDER_ID, folded: true } },
                () => trackNamed(FOLDER_ID).collapsed,
                true,
            ],
            [
                'setTrackHeight',
                { type: 'setTrackHeight', payload: { trackId: TRACK_ID, height: 120 } },
                () => trackNamed(TRACK_ID).height,
                120,
            ],
        ] as const)(
            '%s is one undo step whose undo and redo survive a page reload',
            async (_name, action, read, written) => {
                const original = read();

                expect(await runAsAgent([structuredClone(action)])).toMatchObject({ status: 'committed' });
                expect(read()).toBe(written);
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
                );

                reloadSavedProject();
                expect(undoStore.value?.past).toHaveLength(1);
                expect((await undo()).headConsumed).toBe(true);
                expect(read()).toBe(original);

                reloadSavedProject();
                await redo();
                expect(read()).toBe(written);
            }
        );

        describe('unfreezeTrack', () => {
            const FROZEN_ID = 'track-frozen';
            const take = {
                status: 'frozen',
                freezeId: 'freeze-1',
                frozenBufferId: 'freeze-1',
                sourceContentHash: 'source-hash',
                compensationSeconds: 0.002,
                renderSettings: { sampleRate: 48_000, bitDepth: 32, channelCount: 2, tailLengthSeconds: 1.5 },
                renderedAt: 1_700_000_000_000,
            } as const;

            beforeEach(() => {
                trackStore.set({
                    tracks: [
                        dummyTrack({ id: TRACK_ID, kind: 'audio' }),
                        dummyTrack({
                            id: FROZEN_ID,
                            kind: 'audio',
                            frozen: true,
                            frozenBufferId: 'freeze-1',
                            freezeState: take,
                        }),
                    ],
                    selectedTrackId: TRACK_ID,
                    ghostClips: [],
                });
                flushAutomergeStorageWrites();
            });

            it('is one undo step whose undo and redo survive a page reload, restoring the exact take', async () => {
                expect(await runAsAgent([{ type: 'unfreezeTrack', payload: { trackId: FROZEN_ID } }])).toMatchObject({
                    status: 'committed',
                });
                expect(trackNamed(FROZEN_ID)).toMatchObject({ frozen: false, freezeState: { status: 'unfrozen' } });
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
                );

                reloadSavedProject();
                expect(undoStore.value?.past).toHaveLength(1);
                expect((await undo()).headConsumed).toBe(true);
                expect(trackNamed(FROZEN_ID)).toMatchObject({
                    frozen: true,
                    frozenBufferId: 'freeze-1',
                    freezeState: take,
                });

                reloadSavedProject();
                await redo();
                expect(trackNamed(FROZEN_ID)).toMatchObject({ frozen: false, freezeState: { status: 'unfrozen' } });
            });

            it('refuses a track that is not frozen, writing nothing', async () => {
                const result = await runAsAgent([{ type: 'unfreezeTrack', payload: { trackId: TRACK_ID } }]);

                expect(result).toMatchObject({ status: 'conflicted' });
                expect(JSON.stringify(result)).toContain('is not frozen');
                expect(trackNamed(FROZEN_ID)).toMatchObject({ frozen: true, freezeState: take });
            });

            it('undoes an unfreeze and the removal of the same track as one group', async () => {
                const result = await runAsAgent([
                    { type: 'unfreezeTrack', payload: { trackId: FROZEN_ID } },
                    { type: 'removeTrack', payload: { trackId: FROZEN_ID } },
                ]);

                expect(result).toMatchObject({ status: 'committed' });
                expect(trackStore.value?.tracks.some((track) => track.id === FROZEN_ID)).toBe(false);

                expect((await undo()).headConsumed).toBe(true);
                expect(trackNamed(FROZEN_ID)).toMatchObject({ frozen: true, freezeState: take });
            });
        });

        it('undoes a height edit to the clamped height a stored out-of-range height was shown with', async () => {
            trackStore.set({
                tracks: [dummyTrack({ id: TRACK_ID, kind: 'midi', height: 500 })],
                selectedTrackId: TRACK_ID,
                ghostClips: [],
            });
            reloadSavedProject();
            expect(trackNamed(TRACK_ID).height).toBe(300);

            expect(
                await runAsAgent([{ type: 'setTrackHeight', payload: { trackId: TRACK_ID, height: 120 } }])
            ).toMatchObject({ status: 'committed' });
            expect(trackNamed(TRACK_ID).height).toBe(120);

            expect((await undo()).headConsumed).toBe(true);
            expect(trackNamed(TRACK_ID).height).toBe(300);

            await redo();
            expect(trackNamed(TRACK_ID).height).toBe(120);
        });

        it('restores the exact prior heights of a zoom that clamped some tracks, across reloads', async () => {
            expect(await runAsAgent([{ type: 'zoomTracksVertical', payload: { delta: 20 } }])).toMatchObject({
                status: 'committed',
            });
            expect(heights()).toEqual({ [TRACK_ID]: 100, [FOLDER_ID]: 300, [SHORT_ID]: 51 });
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );

            reloadSavedProject();
            expect(undoStore.value?.past).toHaveLength(1);
            expect((await undo()).headConsumed).toBe(true);
            // The folder row sat 10 px under the bound, so an opposite zoom would leave it at 280.
            expect(heights()).toEqual({ [TRACK_ID]: 80, [FOLDER_ID]: 290, [SHORT_ID]: 31 });

            reloadSavedProject();
            await redo();
            expect(heights()).toEqual({ [TRACK_ID]: 100, [FOLDER_ID]: 300, [SHORT_ID]: 51 });
        });

        it.each([
            [
                'its undo restores heights the zoom never left',
                (entry: Record<string, unknown>) => {
                    const inverse = entry.inverseAction;
                    if (!isRecord(inverse) || !isRecord(inverse.payload) || !Array.isArray(inverse.payload.expected)) {
                        throw new Error('Expected a saved height restore');
                    }
                    const first = inverse.payload.expected[0];
                    if (!isRecord(first) || typeof first.height !== 'number') {
                        throw new Error('Expected a saved height');
                    }
                    first.height += 1;
                },
            ],
            [
                'its arguments carry a key the zoom does not take',
                (entry: Record<string, unknown>) => {
                    if (!isRecord(entry.action) || !isRecord(entry.action.payload)) {
                        throw new Error('Expected saved zoom arguments');
                    }
                    entry.action.payload.extra = true;
                },
            ],
        ])('drops a saved zoom after a reload when %s, leaving the heights as saved', async (_name, tamper) => {
            expect(await runAsAgent([{ type: 'zoomTracksVertical', payload: { delta: 20 } }])).toMatchObject({
                status: 'committed',
            });
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );
            const zoomed = heights();
            const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
            const [entry] = Array.isArray(saved.past) ? saved.past : [];
            if (!isRecord(entry)) {
                throw new Error('Expected a saved zoom entry');
            }
            tamper(entry);
            sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));

            reloadSavedProject();

            expect(undoStore.value?.past ?? []).toEqual([]);
            expect(heights()).toEqual(zoomed);
        });

        it('refuses to undo a zoom whose rows a later edit resized, keeping that edit', async () => {
            expect(await runAsAgent([{ type: 'zoomTracksVertical', payload: { delta: -20 } }])).toMatchObject({
                status: 'committed',
            });
            // A collaborator resizes a row; that edit is not on this session's undo stack.
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) =>
                    track.id === TRACK_ID ? { ...track, height: 200 } : track
                ),
            });
            flushAutomergeStorageWrites();

            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(false);
            expect(trackNamed(TRACK_ID).height).toBe(200);
            expect(undoStore.value?.past).toHaveLength(1);
        });

        it('refuses to undo a disableTrack whose disabled flag a later edit reverted, keeping that edit', async () => {
            expect(
                await runAsAgent([{ type: 'disableTrack', payload: { trackId: TRACK_ID, disabled: true } }])
            ).toMatchObject({ status: 'committed' });
            // A collaborator re-enables the track; that edit is not on this session's undo stack.
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) =>
                    track.id === TRACK_ID ? { ...track, disabled: false } : track
                ),
            });
            flushAutomergeStorageWrites();

            const notices: NotifyPayload[] = [];
            const bus = createEventBus<NotificationEvents>();
            bus.on('ui.notify', (payload) => {
                notices.push(payload);
            });
            const previousBus = Container.get(NotificationEventBus);
            setNotificationEventBus(bus);

            try {
                expect((await undo()).headConsumed).toBe(false);
                expect(notices).toEqual([
                    expect.objectContaining({
                        level: 'warning',
                        message: expect.stringContaining('project state has changed'),
                    }),
                ]);
                expect(trackNamed(TRACK_ID).disabled).toBe(false);
                expect(undoStore.value?.past).toHaveLength(1);
            } finally {
                setNotificationEventBus(previousBus);
            }
        });

        it('refuses to undo a disable-then-enable toggle batch when a later edit disabled the track, preserving disabled: true', async () => {
            expect(
                await runAsAgent([
                    { type: 'disableTrack', payload: { trackId: TRACK_ID, disabled: true } },
                    { type: 'disableTrack', payload: { trackId: TRACK_ID, disabled: false } },
                ])
            ).toMatchObject({ status: 'committed' });
            expect(trackNamed(TRACK_ID).disabled).toBe(false);

            // A collaborator disables the track after the toggle batch; that edit is not on this session's undo stack.
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) =>
                    track.id === TRACK_ID ? { ...track, disabled: true } : track
                ),
            });
            flushAutomergeStorageWrites();

            const notices: NotifyPayload[] = [];
            const bus = createEventBus<NotificationEvents>();
            bus.on('ui.notify', (payload) => {
                notices.push(payload);
            });
            const previousBus = Container.get(NotificationEventBus);
            setNotificationEventBus(bus);

            try {
                expect((await undo()).headConsumed).toBe(false);
                expect(notices).toEqual([
                    expect.objectContaining({
                        level: 'warning',
                        message: expect.stringContaining('project state has changed'),
                    }),
                ]);
                expect(trackNamed(TRACK_ID).disabled).toBe(true);
                expect(undoStore.value?.past).toHaveLength(2);
            } finally {
                setNotificationEventBus(previousBus);
            }
        });

        it('refuses to undo a setTrackNotes whose notes a later edit reverted, keeping that edit', async () => {
            expect(
                await runAsAgent([{ type: 'setTrackNotes', payload: { trackId: TRACK_ID, notes: 'New' } }])
            ).toMatchObject({ status: 'committed' });
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) =>
                    track.id === TRACK_ID ? { ...track, notes: '' } : track
                ),
            });
            flushAutomergeStorageWrites();

            const notices: NotifyPayload[] = [];
            const bus = createEventBus<NotificationEvents>();
            bus.on('ui.notify', (payload) => {
                notices.push(payload);
            });
            const previousBus = Container.get(NotificationEventBus);
            setNotificationEventBus(bus);

            try {
                expect((await undo()).headConsumed).toBe(false);
                expect(notices).toEqual([
                    expect.objectContaining({
                        level: 'warning',
                        message: expect.stringContaining('project state has changed'),
                    }),
                ]);
                expect(trackNamed(TRACK_ID).notes).toBe('');
                expect(undoStore.value?.past).toHaveLength(1);
            } finally {
                setNotificationEventBus(previousBus);
            }
        });

        it('refuses grouped undo of a setTrackNotes batch after peer track removal as a clean conflict', async () => {
            expect(
                await runAsAgent([
                    { type: 'setTrackNotes', payload: { trackId: TRACK_ID, notes: 'first' } },
                    { type: 'setTrackNotes', payload: { trackId: TRACK_ID, notes: 'second' } },
                ])
            ).toMatchObject({ status: 'committed' });

            // A collaborator removes the track while the batch sits on past.
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.filter((track) => track.id !== TRACK_ID),
            });
            flushAutomergeStorageWrites();

            const notices: NotifyPayload[] = [];
            const bus = createEventBus<NotificationEvents>();
            bus.on('ui.notify', (payload) => {
                notices.push(payload);
            });
            const previousBus = Container.get(NotificationEventBus);
            setNotificationEventBus(bus);

            try {
                expect((await undo()).headConsumed).toBe(false);
                expect(notices).toEqual([
                    expect.objectContaining({
                        level: 'warning',
                        message: expect.stringContaining('project state has changed'),
                    }),
                ]);
                expect(undoStore.value?.past).toHaveLength(2);
            } finally {
                setNotificationEventBus(previousBus);
            }
        });

        it('refuses grouped redo of a setTrackNotes batch after peer track removal as a clean conflict', async () => {
            expect(
                await runAsAgent([
                    { type: 'setTrackNotes', payload: { trackId: TRACK_ID, notes: 'first' } },
                    { type: 'setTrackNotes', payload: { trackId: TRACK_ID, notes: 'second' } },
                ])
            ).toMatchObject({ status: 'committed' });
            expect((await undo()).headConsumed).toBe(true);
            expect(undoStore.value?.future).toHaveLength(2);

            // A collaborator removes the track while the batch sits on future.
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.filter((track) => track.id !== TRACK_ID),
            });
            flushAutomergeStorageWrites();

            const notices: NotifyPayload[] = [];
            const bus = createEventBus<NotificationEvents>();
            bus.on('ui.notify', (payload) => {
                notices.push(payload);
            });
            const previousBus = Container.get(NotificationEventBus);
            setNotificationEventBus(bus);

            try {
                await redo();
                expect(notices).toEqual([
                    expect.objectContaining({
                        level: 'warning',
                        message: expect.stringContaining('project state has changed'),
                    }),
                ]);
                expect(undoStore.value?.future).toHaveLength(2);
            } finally {
                setNotificationEventBus(previousBus);
            }
        });

        it.each([
            [
                'two heights for one track',
                [
                    { type: 'setTrackHeight', payload: { trackId: TRACK_ID, height: 120 } },
                    { type: 'setTrackHeight', payload: { trackId: TRACK_ID, height: 200 } },
                ] as const,
                () => trackNamed(TRACK_ID).height,
                200,
            ],
            [
                'a hide then a show of one track',
                [
                    { type: 'hideTrack', payload: { trackId: TRACK_ID, hidden: true } },
                    { type: 'hideTrack', payload: { trackId: TRACK_ID, hidden: false } },
                ] as const,
                () => trackNamed(TRACK_ID).hidden,
                false,
            ],
            [
                'a disable then an enable of one track',
                [
                    { type: 'disableTrack', payload: { trackId: TRACK_ID, disabled: true } },
                    { type: 'disableTrack', payload: { trackId: TRACK_ID, disabled: false } },
                ] as const,
                () => trackNamed(TRACK_ID).disabled,
                false,
            ],
            [
                'two notes for one track',
                [
                    { type: 'setTrackNotes', payload: { trackId: TRACK_ID, notes: 'first' } },
                    { type: 'setTrackNotes', payload: { trackId: TRACK_ID, notes: 'second' } },
                ] as const,
                () => trackNamed(TRACK_ID).notes,
                'second',
            ],
            [
                'a fold then an unfold of one folder',
                [
                    { type: 'foldTrack', payload: { trackId: FOLDER_ID, folded: true } },
                    { type: 'foldTrack', payload: { trackId: FOLDER_ID, folded: false } },
                ] as const,
                () => trackNamed(FOLDER_ID).collapsed,
                false,
            ],
            [
                'a zoom then a height for a zoomed track',
                [
                    { type: 'zoomTracksVertical', payload: { delta: 20 } },
                    { type: 'setTrackHeight', payload: { trackId: TRACK_ID, height: 150 } },
                ] as const,
                () => heights(),
                { [TRACK_ID]: 150, [FOLDER_ID]: 300, [SHORT_ID]: 51 },
            ],
            [
                'a height then a zoom of the resized track',
                [
                    { type: 'setTrackHeight', payload: { trackId: TRACK_ID, height: 150 } },
                    { type: 'zoomTracksVertical', payload: { delta: 20 } },
                ] as const,
                () => heights(),
                { [TRACK_ID]: 170, [FOLDER_ID]: 300, [SHORT_ID]: 51 },
            ],
            [
                'two zooms',
                [
                    { type: 'zoomTracksVertical', payload: { delta: 20 } },
                    { type: 'zoomTracksVertical', payload: { delta: -50 } },
                ] as const,
                () => heights(),
                { [TRACK_ID]: 50, [FOLDER_ID]: 250, [SHORT_ID]: 30 },
            ],
        ])('undoes %s as one group back to the pre-batch state', async (_name, actions, read, written) => {
            const original = structuredClone(read());

            expect(await runAsAgent(actions.map((action) => structuredClone(action)))).toMatchObject({
                status: 'committed',
            });
            expect(read()).toEqual(written);

            expect((await undo()).headConsumed).toBe(true);
            expect(read()).toEqual(original);
            expect(undoStore.value?.past ?? []).toEqual([]);

            await redo();
            expect(read()).toEqual(written);
        });

        it.each([
            [
                'a fold of a track that does not exist',
                { type: 'foldTrack', payload: { trackId: 'ghost-track', folded: true } },
                'Track "ghost-track" does not exist',
            ],
            [
                'a hide of a track that does not exist',
                { type: 'hideTrack', payload: { trackId: 'ghost-track', hidden: true } },
                'Track "ghost-track" does not exist',
            ],
            [
                'a disable of a track that does not exist',
                { type: 'disableTrack', payload: { trackId: 'ghost-track', disabled: true } },
                'Track "ghost-track" does not exist',
            ],
            [
                'notes for a track that does not exist',
                { type: 'setTrackNotes', payload: { trackId: 'ghost-track', notes: 'x' } },
                'Track "ghost-track" does not exist',
            ],
            [
                'notes past the length limit',
                { type: 'setTrackNotes', payload: { trackId: TRACK_ID, notes: 'x'.repeat(2001) } },
                'Track notes are limited to 2000 characters',
            ],
            [
                'a fold of a track that is not a folder',
                { type: 'foldTrack', payload: { trackId: TRACK_ID, folded: true } },
                `Track "${TRACK_ID}" is not a folder, so it has nothing to fold`,
            ],
            [
                'a height above the range',
                { type: 'setTrackHeight', payload: { trackId: TRACK_ID, height: 500 } },
                'Track height 500 is outside 30 to 300',
            ],
            [
                'a height below the range',
                { type: 'setTrackHeight', payload: { trackId: TRACK_ID, height: 10 } },
                'Track height 10 is outside 30 to 300',
            ],
            [
                'a height for a track that does not exist',
                { type: 'setTrackHeight', payload: { trackId: 'ghost-track', height: 100 } },
                'Track "ghost-track" does not exist',
            ],
            [
                'a zoom by zero',
                { type: 'zoomTracksVertical', payload: { delta: 0 } },
                'A vertical zoom of 0 pixels moves no track',
            ],
        ] as const)('refuses %s with its reason and writes nothing', async (_name, action, reason) => {
            const before = ownerProjections();

            const result = await runAsAgent([structuredClone(action)]);

            expect(result).toMatchObject({
                status: reason.includes('does not exist') ? 'rejected' : 'conflicted',
                reason: expect.stringContaining(reason),
            });
            expect(ownerProjections()).toEqual(before);
            expect(undoStore.value?.past ?? []).toEqual([]);
        });

        it('edits the display state of a frozen track, as a color edit does', async () => {
            expect(trackNamed(SHORT_ID).frozen).toBe(true);

            const result = await runAsAgent([{ type: 'setTrackHeight', payload: { trackId: SHORT_ID, height: 100 } }]);

            expect(result).toMatchObject({ status: 'committed' });
            expect(trackNamed(SHORT_ID)).toMatchObject({ height: 100, frozen: true });
        });

        it('hides and shows a frozen track, since hiding is a view property that leaves the freeze alone', async () => {
            expect(trackNamed(SHORT_ID).frozen).toBe(true);

            const result = await runAsAgent([{ type: 'hideTrack', payload: { trackId: SHORT_ID, hidden: true } }]);

            expect(result).toMatchObject({ status: 'committed' });
            expect(trackNamed(SHORT_ID)).toMatchObject({ hidden: true, frozen: true });

            expect((await undo()).headConsumed).toBe(true);
            expect(trackNamed(SHORT_ID)).toMatchObject({ hidden: false, frozen: true });
        });

        it('disables a frozen track and sets its notes, since neither touches the freeze, and undoes both', async () => {
            expect(trackNamed(SHORT_ID).frozen).toBe(true);

            const result = await runAsAgent([
                { type: 'disableTrack', payload: { trackId: SHORT_ID, disabled: true } },
                { type: 'setTrackNotes', payload: { trackId: SHORT_ID, notes: 'frozen take' } },
            ]);

            expect(result).toMatchObject({ status: 'committed' });
            expect(trackNamed(SHORT_ID)).toMatchObject({ disabled: true, notes: 'frozen take', frozen: true });

            expect((await undo()).headConsumed).toBe(true);
            expect(trackNamed(SHORT_ID)).toMatchObject({ disabled: false, notes: '', frozen: true });
        });

        it('undoes a zoom and the removal of a zoomed track as one group, restoring the track and every height', async () => {
            const result = await runAsAgent([
                { type: 'zoomTracksVertical', payload: { delta: 40 } },
                { type: 'removeTrack', payload: { trackId: SHORT_ID } },
            ]);

            expect(result).toMatchObject({ status: 'committed' });
            expect(heights()).toEqual({ [TRACK_ID]: 120, [FOLDER_ID]: 300 });

            expect((await undo()).headConsumed).toBe(true);
            expect(heights()).toEqual({ [TRACK_ID]: 80, [FOLDER_ID]: 290, [SHORT_ID]: 31 });

            await redo();
            expect(heights()).toEqual({ [TRACK_ID]: 120, [FOLDER_ID]: 300 });
        });

        it.each([
            [
                'hideTrack',
                TRACK_ID,
                { type: 'hideTrack', payload: { trackId: TRACK_ID, hidden: true } },
                () => trackNamed(TRACK_ID).hidden,
                false,
            ],
            [
                'disableTrack',
                TRACK_ID,
                { type: 'disableTrack', payload: { trackId: TRACK_ID, disabled: true } },
                () => trackNamed(TRACK_ID).disabled,
                false,
            ],
            [
                'setTrackNotes',
                TRACK_ID,
                { type: 'setTrackNotes', payload: { trackId: TRACK_ID, notes: 'gone with the track' } },
                () => trackNamed(TRACK_ID).notes,
                '',
            ],
            [
                'foldTrack',
                FOLDER_ID,
                { type: 'foldTrack', payload: { trackId: FOLDER_ID, folded: true } },
                () => trackNamed(FOLDER_ID).collapsed,
                false,
            ],
            [
                'setTrackHeight',
                FOLDER_ID,
                { type: 'setTrackHeight', payload: { trackId: FOLDER_ID, height: 120 } },
                () => trackNamed(FOLDER_ID).height,
                290,
            ],
        ] as const)(
            'undoes %s and the removal of the same track as one group',
            async (_name, trackId, edit, read, original) => {
                const result = await runAsAgent([structuredClone(edit), { type: 'removeTrack', payload: { trackId } }]);

                expect(result).toMatchObject({ status: 'committed' });
                expect(trackStore.value?.tracks.some((track) => track.id === trackId)).toBe(false);

                // The removal restores the track as the earlier edit left it, so that edit's guarded
                // inverse finds the state it expects. A restore at the pre-batch state would conflict,
                // which the group undo reports as a warning while the final value still reads as original.
                const notices: NotifyPayload[] = [];
                const bus = createEventBus<NotificationEvents>();
                bus.on('ui.notify', (payload) => {
                    notices.push(payload);
                });
                const previousBus = Container.get(NotificationEventBus);
                setNotificationEventBus(bus);

                try {
                    expect((await undo()).headConsumed).toBe(true);
                    expect(notices).toEqual([]);
                    expect(read()).toBe(original);
                } finally {
                    setNotificationEventBus(previousBus);
                }
            }
        );

        // The group undo would fail as a conflict if the restore snapshot still held the pre-batch
        // state, because the disable's guarded inverse expects the state the batch left. The snapshot
        // itself is also read where it is written so both disabled and notes are asserted directly.
        it.each([
            [
                'disableTrack',
                { type: 'disableTrack', payload: { trackId: TRACK_ID, disabled: true } },
                { disabled: true, notes: '' },
            ],
            [
                'setTrackNotes',
                { type: 'setTrackNotes', payload: { trackId: TRACK_ID, notes: 'left by the batch' } },
                { disabled: false, notes: 'left by the batch' },
            ],
        ] as const)(
            'describes the removal of a track after %s as restoring the state that batch left',
            (_name, edit, left) => {
                const remove = { type: 'removeTrack', payload: { trackId: TRACK_ID } } as const;

                const described = handleRemoveTrack.describe(remove, { actions: [edit, remove], actionIndex: 1 });

                expect(described.inverseAction).toMatchObject({
                    type: 'restoreTrack',
                    payload: { trackSnapshot: left },
                });
            }
        );

        it('redoes a batch that creates a track and zooms it, leaving the track at the forward height', async () => {
            const result = await runAsAgent([
                { type: 'addTrack', payload: { id: 'track-created', kind: 'audio', name: 'Created' } },
                { type: 'zoomTracksVertical', payload: { delta: 40 } },
            ]);

            expect(result).toMatchObject({ status: 'committed' });
            const forward = heights();
            expect(forward['track-created']).toBe(80);

            expect((await undo()).headConsumed).toBe(true);
            expect(heights()['track-created']).toBeUndefined();

            await redo();
            expect(heights()).toEqual(forward);
        });

        it('undoes and redoes a batch whose zoom before a created track never touched it, with no conflict', async () => {
            const result = await runAsAgent([
                { type: 'zoomTracksVertical', payload: { delta: 20 } },
                { type: 'addTrack', payload: { id: 'track-created', kind: 'audio', name: 'Created' } },
                { type: 'zoomTracksVertical', payload: { delta: 20 } },
            ]);

            expect(result).toMatchObject({ status: 'committed' });
            expect(heights()['track-created']).toBe(60);

            expect((await undo()).headConsumed).toBe(true);
            expect(heights()['track-created']).toBeUndefined();
            expect(undoStore.value?.past ?? []).toEqual([]);

            await redo();
            expect(heights()['track-created']).toBe(60);
            expect(undoStore.value?.future ?? []).toEqual([]);
        });

        /** The ids execution mints for a duplicate: the plan derives its own, so they are not compared. */
        function withoutMintedIds(track: Track) {
            return {
                ...track,
                devices: track.devices.map((device) => ({ ...device, id: '', externalInstanceId: undefined })),
                alternatives: track.alternatives.map((alt) => ({
                    ...alt,
                    id: '',
                    clips: alt.clips.map((clip) => ({ ...clip, id: '' })),
                })),
                activeAlternativeId: track.alternatives.findIndex((alt) => alt.id === track.activeAlternativeId),
                clips: track.clips.map((clip) => ({ ...clip, id: '' })),
            };
        }

        function planCreated(creator: AppAction, trackId: string): Track {
            const planned = getPlannedTrackState(
                { actions: [creator, { type: 'selectTrack', payload: { trackId } }], actionIndex: 1 },
                trackId
            );
            if (planned === null) {
                throw new Error(`Expected a planned track ${trackId}`);
            }
            return planned;
        }

        it.each([
            [{ type: 'addTrack', payload: { id: 'created', kind: 'audio', name: 'Created' } }],
            [{ type: 'addTrack', payload: { id: 'created', kind: 'midi', name: 'Created' } }],
            [{ type: 'addTrack', payload: { id: 'created', kind: 'audio', name: 'Created', color: '#123456' } }],
            [{ type: 'createBus', payload: { busId: 'created', name: 'Created', initialGain: 0.5 } }],
            [{ type: 'createFolder', payload: { folderTrackId: 'created', name: 'Created' } }],
        ] as const)('plans the track %j creates exactly as it executes it', async (creator) => {
            const action = structuredClone(creator);
            const planned = planCreated(action, 'created');

            expect(await runAsAgent([action], creator.type !== 'createFolder')).toMatchObject({ status: 'committed' });

            expect(planned).toEqual(trackNamed('created'));
        });

        it('plans the track a restoreTrack restores exactly as it executes it', async () => {
            const snapshot = captureTrackRemovalSnapshot(SHORT_ID);
            if (snapshot === null) {
                throw new Error('Expected a removal snapshot');
            }
            expect(await runAsAgent([{ type: 'removeTrack', payload: { trackId: SHORT_ID } }])).toMatchObject({
                status: 'committed',
            });
            const restore = { type: 'restoreTrack', payload: snapshot } as const;
            const planned = planCreated(restore, SHORT_ID);

            expect(await runAsAgent([structuredClone(restore)], false)).toMatchObject({ status: 'committed' });

            expect(planned).toEqual(trackNamed(SHORT_ID));
        });

        it('plans the palette color a created track executes, so a color edit guarded by it validates in its batch', async () => {
            const add = { type: 'addTrack', payload: { id: 'created', kind: 'audio', name: 'Created' } } as const;
            const executedAdd = structuredClone(add);
            planCreated(executedAdd, 'created');
            expect(await runAsAgent([executedAdd])).toMatchObject({ status: 'committed' });
            const palette = trackNamed('created').color;
            const guarded = {
                type: 'setTrackColor',
                payload: { trackId: 'created', color: '#00ff00', expectedColor: palette },
            } as const;

            expect(handleSetTrackColor.validate?.(guarded, { actions: [executedAdd, guarded], actionIndex: 1 })).toBe(
                true
            );
            expect(
                handleSetTrackColor.validate?.(
                    { ...guarded, payload: { ...guarded.payload, expectedColor: '#000000' } },
                    { actions: [executedAdd, guarded], actionIndex: 1 }
                )
            ).toBe(false);
        });

        function withSourceDisplayState(track: Track): Track {
            if (track.id !== TRACK_ID) {
                return track;
            }
            return {
                ...track,
                hidden: true,
                height: 200,
                muted: true,
                devices: [
                    {
                        id: 'source-device',
                        name: 'Synth',
                        type: 'builtin-synth',
                        bypassed: false,
                        parameterValues: {},
                    },
                ],
                clips: [ClipDummy.create({ id: 'source-clip', trackId: TRACK_ID })],
            };
        }

        describe('a duplicate of a track with display state', () => {
            beforeEach(() => {
                trackStore.set({
                    ...trackStore.value!,
                    tracks: trackStore.value!.tracks.map(withSourceDisplayState),
                });
                flushAutomergeStorageWrites();
            });

            it('plans the copy the duplicate executes, field by field', async () => {
                const duplicate = {
                    type: 'duplicateTrack',
                    payload: { trackId: TRACK_ID, targetTrackId: 'track-copy' },
                } as const;
                const planned = getPlannedTrackState(
                    {
                        actions: [duplicate, { type: 'selectTrack', payload: { trackId: 'track-copy' } }],
                        actionIndex: 1,
                    },
                    'track-copy'
                );

                expect(await runAsAgent([structuredClone(duplicate)])).toMatchObject({ status: 'committed' });

                const executed = trackNamed('track-copy');
                expect(executed).toMatchObject({ hidden: false, height: 200, muted: false });
                expect(withoutMintedIds(planned!)).toEqual(withoutMintedIds(executed));
                expect(planned!.clips.map((clip) => clip.trackId)).toEqual(['track-copy']);
                const plannedIds = [
                    ...planned!.devices.map((device) => device.id),
                    ...planned!.alternatives.map((alt) => alt.id),
                    ...planned!.clips.map((clip) => clip.id),
                ];
                const sourceIds = [
                    ...trackNamed(TRACK_ID).devices.map((device) => device.id),
                    ...trackNamed(TRACK_ID).alternatives.map((alt) => alt.id),
                    ...trackNamed(TRACK_ID).clips.map((clip) => clip.id),
                ];
                expect(plannedIds.filter((id) => sourceIds.includes(id))).toEqual([]);
            });

            // createHandler marks a handler with no `validate` as a singleton batch action, and duplicateTrack declares
            // none, so the batch is described, as a replay reads it, not executed.
            it('describes a show of the duplicate as the shown copy the duplicate executes, so its redo has no false conflict', () => {
                const show = { type: 'hideTrack', payload: { trackId: 'track-copy', hidden: false } } as const;
                const actions: AppAction[] = [
                    { type: 'duplicateTrack', payload: { trackId: TRACK_ID, targetTrackId: 'track-copy' } },
                    show,
                ];

                const described = handleHideTrack.describe(show, { actions, actionIndex: 1 });

                expect(described).toMatchObject({
                    inverseAction: {
                        type: 'hideTrack',
                        payload: { trackId: 'track-copy', hidden: false, expectedHidden: false },
                    },
                    redoAction: {
                        type: 'hideTrack',
                        payload: { trackId: 'track-copy', hidden: false, expectedHidden: false },
                    },
                });
            });
        });

        it.each([
            [{ type: 'setTrackHeight', payload: { trackId: TRACK_ID, height: 120 } }, TRACK_ID, 'setTrackHeight'],
            [{ type: 'foldTrack', payload: { trackId: FOLDER_ID, folded: true } }, FOLDER_ID, 'foldTrack'],
            [{ type: 'hideTrack', payload: { trackId: TRACK_ID, hidden: true } }, TRACK_ID, 'hideTrack'],
            [{ type: 'disableTrack', payload: { trackId: TRACK_ID, disabled: true } }, TRACK_ID, 'disableTrack'],
            [{ type: 'setTrackNotes', payload: { trackId: TRACK_ID, notes: 'x' } }, TRACK_ID, 'setTrackNotes'],
        ] as const)(
            'refuses a %s on a track an earlier action of the batch removes, writing nothing',
            async (edit, trackId, name) => {
                const before = ownerProjections();

                const result = await runAsAgent([{ type: 'removeTrack', payload: { trackId } }, structuredClone(edit)]);

                expect(result).toMatchObject({
                    status: 'rejected',
                    reason: expect.stringContaining(`Could not preflight ${name}: Track "${trackId}" does not exist`),
                });
                expect(ownerProjections()).toEqual(before);
                expect(undoStore.value?.past ?? []).toEqual([]);
            }
        );

        it.each([
            [{ type: 'duplicateTrack', payload: { trackId: TRACK_ID, targetTrackId: 'track-copy' } }, 'duplicateTrack'],
            [{ type: 'createFolder', payload: { name: 'Folder', folderTrackId: 'folder-created' } }, 'createFolder'],
        ] as const)('runs %j only as a batch of its own, which commits', async (create, name) => {
            const zoomed = await executeAppActionBatch(
                [structuredClone(create), { type: 'zoomTracksVertical', payload: { delta: 40 } }],
                { groupId: 'agent-display' }
            );
            const alone = await executeAppActionBatch([structuredClone(create)], { groupId: 'agent-display' });

            expect(zoomed).toMatchObject({
                status: 'rejected',
                reason: `Action must execute as a singleton batch: ${name}`,
            });
            expect(alone).toMatchObject({ status: 'committed' });
        });

        it('refuses a zoom after an action that creates a track the planner cannot know, naming it', async () => {
            const before = ownerProjections();

            const result = await executeAppActionBatch(
                [
                    { type: 'loadTrackTemplate', payload: { templateId: 'any-template' } },
                    { type: 'zoomTracksVertical', payload: { delta: 40 } },
                ],
                { groupId: 'agent-display' }
            );

            expect(result).toMatchObject({
                status: 'rejected',
                reason: expect.stringContaining('loadTrackTemplate creates a track whose id is not known'),
            });
            expect(ownerProjections()).toEqual(before);
        });
    });

    describe('audio start trim captured source replay', () => {
        afterEach(() => tempoMapStore.set({ changes: [] }));

        const cases: { name: string; fields: Partial<Clip>; trim: number; entry: number; map?: boolean }[] = [
            {
                name: 'canonical final phrase',
                fields: { startBeat: 1.5, endBeat: 2, audioOffsetSeconds: 0.1 },
                trim: 1.75,
                entry: 0.225,
            },
            {
                name: 'legacy across an interior tempo event',
                fields: { endBeat: 8, audioOffsetBeats: 0 },
                trim: 4,
                entry: 3,
                map: true,
            },
            {
                name: 'signed stretched pre-roll',
                fields: { endBeat: 8, audioOffsetSeconds: -0.5, stretchMode: 'timestretch', stretchRatio: 2 },
                trim: 0.25,
                entry: -0.25,
            },
            {
                name: 'finite independent first and repeated entries',
                fields: {
                    endBeat: 8,
                    loopEnabled: true,
                    loopLength: 2,
                    loopOriginBeat: 0,
                    audioOffsetSeconds: 0.4,
                    audioUnwrappedOffsetSeconds: 0.4,
                    audioLoopStartSeconds: 0,
                    audioLoopPassEntrySeconds: 0.1,
                    audioLoopPassOriginBeat: 0,
                },
                trim: 3,
                entry: 0.6,
            },
            {
                name: 'implicit loop bounds',
                fields: { endBeat: 8, loopEnabled: true, audioOffsetSeconds: 0.4 },
                trim: 3,
                entry: 1.9,
            },
            {
                name: 'leftward extension',
                fields: { startBeat: 1.5, endBeat: 2, audioOffsetSeconds: 0.1 },
                trim: 1,
                entry: -0.15,
            },
        ];

        async function trimAudio(
            fields: Partial<Clip> = {},
            trim = 1.75,
            map = false,
            withTakes = false,
            unplacedRegion = false,
            slowFromBeat = 2
        ) {
            const changes = [{ id: 'audio-trim-base', beat: 0, tempo: 120, curve: 'instant' as const }];
            if (map) {
                changes.push({ id: 'audio-trim-slow', beat: slowFromBeat, tempo: 60, curve: 'instant' });
            }
            tempoMapStore.set({ changes });
            const source = {
                ...createClipFixture('clip-a', 0, 4),
                type: 'audio' as const,
                audioBufferId: 'source-buffer',
                ...fields,
            };
            const peer = {
                ...createClipFixture('clip-peer', 12, 16),
                type: 'audio' as const,
                audioBufferId: 'peer-buffer',
            };
            trackStore.set({
                tracks: [dummyTrack({ id: TRACK_ID, kind: 'audio', clips: [source, peer] })],
                selectedTrackId: TRACK_ID,
                ghostClips: [],
            });
            if (withTakes) {
                takeLaneStore.set({
                    lanes: [
                        {
                            ...createTakeLane(TRACK_ID),
                            id: 'trim-source-lane',
                            takes: [
                                { ...createTake('clip-a', 'Unplaced', 6, 20, 8), id: 'trim-unplaced' },
                                { ...createTake('clip-peer', 'Unrelated', 12, 16), id: 'trim-peer' },
                                {
                                    ...createTake('clip-a', 'Placed', 7, 18, 0),
                                    id: 'trim-placed',
                                    passAnchorSeconds: 0,
                                    passDepthSeconds: 1,
                                    passSourceEndSeconds: 5,
                                },
                            ],
                            activeCompRegions: [
                                { startBeat: 8, endBeat: 16, takeId: unplacedRegion ? 'trim-unplaced' : 'trim-placed' },
                            ],
                        },
                    ],
                });
            }
            setEnvelope('clip-a', {
                clipId: 'clip-a',
                enabled: true,
                points: [{ id: 'trim-gain', beatOffset: 0, gainDb: -3 }],
            });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            const before = structuredClone(clipOnTrack(TRACK_ID, 'clip-a'));
            const satellites = structuredClone({
                gain: gainEnvelopeStore.value,
                warp: warpStateStore.value,
                takes: takeLaneStore.value,
            });
            await executeAppAction(
                { type: 'trimClipStart', payload: { clipId: 'clip-a', newStartBeat: trim } },
                { source: 'manual' }
            );
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );
            return { before, peer: structuredClone(clipOnTrack(TRACK_ID, 'clip-peer')), satellites };
        }

        function capturedAudioRestore() {
            const description = handleTrimClipStart.describe({
                type: 'trimClipStart',
                payload: { clipId: 'clip-a', newStartBeat: 1.8 },
            });
            if (description.inverseAction?.type !== 'restoreAudioClipStartTrim') {
                throw new Error('Expected internal audio trim capture');
            }
            return description.inverseAction;
        }

        it('restores original take source absence through two binary reload Undo/Redo cycles while retaining peer facets', async () => {
            const { before, satellites } = await trimAudio(
                { startBeat: 8, endBeat: 16, stretchMode: 'timestretch', stretchRatio: 2 },
                9,
                false,
                true
            );
            const after = structuredClone(clipOnTrack(TRACK_ID, 'clip-a'));
            const captured = structuredClone(takeLaneStore.value);
            expect(captured?.lanes[0]?.takes.find((take) => take.id === 'trim-unplaced')?.sourceOffsetSeconds).toBe(4);
            expect(captured?.lanes[0]?.takes.find((take) => take.id === 'trim-placed')).toMatchObject({
                passOriginBeat: 8,
                passOriginSourceSeconds: 0,
            });
            const peerFacets = (state: typeof captured) => ({
                lanes: state!.lanes.map((lane) => ({
                    ...lane,
                    takes: lane.takes.toReversed().map((take) => ({ ...take, name: 'Peer renamed', selected: true })),
                })),
            });
            // The take field journal deliberately does not encode list moves.
            // Publish the peer's real order into authority before saving it.
            mutateCrdtDoc<{ takeLanes: NonNullable<typeof captured> }>({
                id: 'root',
                changeFn: (doc) => {
                    doc.takeLanes = peerFacets(captured);
                },
            });
            expect(takeLaneStore.value?.lanes[0]?.takes.map((take) => take.id)).toEqual([
                'trim-placed',
                'trim-peer',
                'trim-unplaced',
            ]);
            for (let cycle = 0; cycle < 2; cycle += 1) {
                reloadSavedProject();
                expect((await undo()).headConsumed).toBe(true);
                expect(clipOnTrack(TRACK_ID, 'clip-a')).toEqual(before);
                expect(takeLaneStore.value).toEqual(peerFacets(satellites.takes));
                const original = takeLaneStore.value!.lanes[0]!.takes.find((take) => take.id === 'trim-placed')!;
                expect(Object.hasOwn(original, 'passOriginBeat')).toBe(false);
                expect(Object.hasOwn(original, 'passOriginSourceSeconds')).toBe(false);
                expect(
                    Object.hasOwn(
                        takeLaneStore.value!.lanes[0]!.takes.find((take) => take.id === 'trim-unplaced')!,
                        'sourceOffsetSeconds'
                    )
                ).toBe(false);
                reloadSavedProject();
                await redo();
                expect(clipOnTrack(TRACK_ID, 'clip-a')).toEqual(after);
                expect(takeLaneStore.value).toEqual(peerFacets(captured));
            }
        });

        it('refuses a forged saved future source offset even when both copies derive a lawful different second value', async () => {
            await trimAudio({ startBeat: 8, endBeat: 16 }, 9, false, true);
            expect((await undo()).headConsumed).toBe(true);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
            );
            const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
            if (!Array.isArray(saved.future) || !isRecord(saved.future[0])) {
                throw new Error('Expected saved trim future');
            }
            for (const key of ['inverseAction', 'redoAction']) {
                const action = saved.future[0][key];
                if (
                    !isRecord(action) ||
                    !isRecord(action.payload) ||
                    !Array.isArray(action.payload.takeSourceTransitions) ||
                    !isRecord(action.payload.takeSourceTransitions[0])
                ) {
                    throw new Error('Expected saved trim take capture');
                }
                const transition = action.payload.takeSourceTransitions[0];
                for (const side of ['takesBefore', 'takesAfter']) {
                    const takes = transition[side];
                    if (!Array.isArray(takes)) {
                        throw new TypeError('Expected captured takes');
                    }
                    const take = takes.find((value) => isRecord(value) && value.id === 'trim-unplaced');
                    if (!isRecord(take)) {
                        throw new Error('Expected captured unplaced take');
                    }
                    take.sourceOffsetBeats = 12;
                    if (side === 'takesAfter') {
                        take.sourceOffsetSeconds = 6;
                    }
                }
            }
            sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
            reloadSavedProject();
            expect(undoHistoryStore.value?.future).toHaveLength(1);
            const raw = structuredClone(getCrdtDoc('root'));
            const history = structuredClone(undoHistoryStore.value);
            await redo();
            expect(getCrdtDoc('root')).toEqual(raw);
            expect(undoHistoryStore.value).toEqual(history);
            expect(takeLaneStore.value?.lanes[0]?.takes[0]?.sourceOffsetBeats).toBe(8);
            expect(Object.hasOwn(takeLaneStore.value!.lanes[0]!.takes[0]!, 'sourceOffsetSeconds')).toBe(false);
        });

        it.each(['missing', 'replaced', 'diverged'] as const)(
            'atomically refuses a late %s take owner before publishing the clip or captured source',
            async (change) => {
                await trimAudio({ startBeat: 8, endBeat: 16 }, 9, false, true);
                expect((await undo()).headConsumed).toBe(true);
                type TakeProject = { takeLanes: NonNullable<typeof takeLaneStore.value> };
                let peer: Automerge.Doc<TakeProject> | undefined;
                const execute = handleRestoreAudioClipStartTrim.execute;
                const spy = vi
                    .spyOn(handleRestoreAudioClipStartTrim, 'execute')
                    .mockImplementation((action, context) => {
                        const result = execute(action, context);
                        if (
                            !result ||
                            typeof result !== 'object' ||
                            !('commitValidation' in result) ||
                            !result.commitValidation
                        ) {
                            return result;
                        }
                        const validation = result.commitValidation;
                        return {
                            ...result,
                            commitValidation: {
                                ...validation,
                                beforeCommit: () => {
                                    const raw = getCrdtDoc<TakeProject>('root');
                                    if (!raw) {
                                        throw new Error('Expected raw owner');
                                    }
                                    peer = Automerge.change(Automerge.clone(raw), (doc) => {
                                        const lane = doc.takeLanes.lanes[0]!;
                                        const index = lane.takes.findIndex((take) => take.id === 'trim-unplaced');
                                        if (change === 'missing') {
                                            lane.takes.splice(index, 1);
                                        }
                                        if (change === 'replaced') {
                                            lane.takes[index] = { ...lane.takes[index]! };
                                        }
                                        if (change === 'diverged') {
                                            lane.takes[index]!.sourceOffsetBeats = 12;
                                        }
                                    });
                                    replaceCrdtDocInLineage({ id: 'root', doc: peer });
                                    return validation.beforeCommit();
                                },
                            },
                        };
                    });
                try {
                    await redo();
                } finally {
                    spy.mockRestore();
                }
                expect(peer).toBeDefined();
                expect(getCrdtDoc('root')).toEqual(peer);
                expect(clipOnTrack(TRACK_ID, 'clip-a')?.startBeat).toBe(8);
                expect(undoHistoryStore.value?.past).toHaveLength(0);
                expect(undoHistoryStore.value?.future).toHaveLength(1);
            }
        );

        it.each(['missing', 'replaced', 'diverged'] as const)(
            'atomically refuses a prospective %s take owner',
            async (change) => {
                await trimAudio({ startBeat: 8, endBeat: 16 }, 9, false, true);
                expect((await undo()).headConsumed).toBe(true);
                const raw = structuredClone(getCrdtDoc('root'));
                const execute = handleRestoreAudioClipStartTrim.execute;
                let observedRefusal: string | null = null;
                const spy = vi
                    .spyOn(handleRestoreAudioClipStartTrim, 'execute')
                    .mockImplementation((action, context) => {
                        const result = execute(action, context);
                        if (
                            !result ||
                            typeof result !== 'object' ||
                            !('commitValidation' in result) ||
                            !result.commitValidation
                        ) {
                            return result;
                        }
                        const validation = result.commitValidation;
                        return {
                            ...result,
                            commitValidation: {
                                ...validation,
                                validateDocument: (document) => {
                                    const changed = Automerge.change(Automerge.clone(document), (doc) => {
                                        if (!isRecord(doc.takeLanes) || !Array.isArray(doc.takeLanes.lanes)) {
                                            throw new Error('Expected prospective lanes');
                                        }
                                        const lane = doc.takeLanes.lanes[0];
                                        if (!isRecord(lane) || !Array.isArray(lane.takes)) {
                                            throw new Error('Expected prospective takes');
                                        }
                                        const index = lane.takes.findIndex(
                                            (take) => isRecord(take) && take.id === 'trim-unplaced'
                                        );
                                        const take = lane.takes[index];
                                        if (!isRecord(take)) {
                                            throw new Error('Expected prospective owner');
                                        }
                                        if (change === 'missing') {
                                            lane.takes.splice(index, 1);
                                        }
                                        if (change === 'replaced') {
                                            lane.takes[index] = { ...take };
                                        }
                                        if (change === 'diverged') {
                                            take.sourceOffsetBeats = 12;
                                        }
                                    });
                                    observedRefusal = validation.validateDocument(changed);
                                    return observedRefusal;
                                },
                            },
                        };
                    });
                try {
                    await redo();
                } finally {
                    spy.mockRestore();
                }
                expect(observedRefusal).toBe('Audio trim did not reach its owned source fields');
                expect(getCrdtDoc('root')).toEqual(raw);
                expect(undoHistoryStore.value?.past).toHaveLength(0);
                expect(undoHistoryStore.value?.future).toHaveLength(1);
            }
        );

        it.each(
            [false, true].flatMap((withTakes) => (['past', 'future'] as const).map((side) => ({ withTakes, side })))
        )(
            'rejects a saved missing take-source capture withTakes=$withTakes side=$side',
            async ({ withTakes, side }) => {
                await trimAudio(
                    { startBeat: 8, endBeat: 16, stretchMode: 'timestretch', stretchRatio: 2 },
                    9,
                    false,
                    withTakes
                );
                if (side === 'future') {
                    expect((await undo()).headConsumed).toBe(true);
                    await vi.waitFor(() =>
                        expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
                    );
                }
                const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
                const entries = saved[side];
                if (!Array.isArray(entries) || !isRecord(entries[0])) {
                    throw new TypeError('Expected the saved modern trim');
                }
                for (const key of ['inverseAction', 'redoAction']) {
                    const action = entries[0][key];
                    if (!isRecord(action) || !isRecord(action.payload)) {
                        throw new Error('Expected the complete modern trim capture');
                    }
                    expect(action.payload.takeSourceTransitions).toHaveLength(withTakes ? 1 : 0);
                    delete action.payload.takeSourceTransitions;
                    expect
                        .soft(handleRestoreAudioClipStartTrim.validateSessionActionArguments?.(action.payload))
                        .toBe(false);
                }
                const trackState = trackStore.value;
                if (!trackState) {
                    throw new Error('Expected the trimmed track owner');
                }
                trackStore.set({ ...trackState, selectedTrackId: null });
                flushAutomergeStorageWrites();
                const raw = structuredClone(getCrdtDoc('root'));
                const heads = Automerge.getHeads(getCrdtDoc('root')!);
                const owners = ownerProjections();
                sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
                reloadSavedProject();
                expect(getCrdtDoc('root')).toEqual(raw);
                expect(Automerge.getHeads(getCrdtDoc('root')!)).toEqual(heads);
                expect(ownerProjections()).toEqual(owners);
                expect.soft(undoHistoryStore.value?.[side]).toEqual([]);
                await expectReplayRefused(side === 'past' ? 'undo' : 'redo');
            }
        );

        it('keeps an explicit empty take-source capture through two binary reload Undo/Redo cycles', async () => {
            const { before, satellites } = await trimAudio({ startBeat: 1.5, endBeat: 2, audioOffsetSeconds: 0.1 });
            const after = structuredClone(clipOnTrack(TRACK_ID, 'clip-a'));
            const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
            if (!Array.isArray(saved.past) || !isRecord(saved.past[0])) {
                throw new TypeError('Expected the saved no-take trim');
            }
            for (const key of ['inverseAction', 'redoAction']) {
                const action = saved.past[0][key];
                if (!isRecord(action) || !isRecord(action.payload)) {
                    throw new Error('Expected the no-take source capture');
                }
                expect(Object.hasOwn(action.payload, 'takeSourceTransitions')).toBe(true);
                expect(action.payload.takeSourceTransitions).toEqual([]);
            }
            for (let cycle = 0; cycle < 2; cycle += 1) {
                reloadSavedProject();
                expect((await undo()).headConsumed).toBe(true);
                expect(clipOnTrack(TRACK_ID, 'clip-a')).toEqual(before);
                expect(takeLaneStore.value).toEqual(satellites.takes);
                reloadSavedProject();
                await redo();
                expect(clipOnTrack(TRACK_ID, 'clip-a')).toEqual(after);
                expect(takeLaneStore.value).toEqual(satellites.takes);
            }
        });

        it('restores original region source absence through two binary Undo/Redo cycles beside a later peer comp row', async () => {
            const { before, satellites } = await trimAudio(
                {
                    startBeat: 8,
                    endBeat: 16,
                    loopEnabled: true,
                    loopLength: 4,
                    stretchMode: 'timestretch',
                    stretchRatio: 2,
                },
                9,
                false,
                true,
                true
            );
            const after = structuredClone(clipOnTrack(TRACK_ID, 'clip-a'));
            const captured = structuredClone(takeLaneStore.value);
            expect(captured?.lanes[0]?.activeCompRegions[0]?.audioSource).toMatchObject({
                startBeat: 8,
                audioOffsetSeconds: 4,
                loopLength: 4,
            });
            const peer = { startBeat: 18, endBeat: 19, takeId: 'trim-peer' };
            mutateCrdtDoc<{ takeLanes: NonNullable<typeof captured> }>({
                id: 'root',
                changeFn: (doc) => {
                    doc.takeLanes.lanes[0]!.activeCompRegions.push(peer);
                },
            });
            for (let cycle = 0; cycle < 2; cycle += 1) {
                reloadSavedProject();
                expect((await undo()).headConsumed).toBe(true);
                expect(clipOnTrack(TRACK_ID, 'clip-a')).toEqual(before);
                expect(takeLaneStore.value).toEqual({
                    lanes: satellites.takes!.lanes.map((lane) => ({
                        ...lane,
                        activeCompRegions: [...lane.activeCompRegions, peer],
                    })),
                });
                expect(Object.hasOwn(takeLaneStore.value!.lanes[0]!.activeCompRegions[0]!, 'audioSource')).toBe(false);
                reloadSavedProject();
                await redo();
                expect(clipOnTrack(TRACK_ID, 'clip-a')).toEqual(after);
                expect(takeLaneStore.value).toEqual({
                    lanes: captured!.lanes.map((lane) => ({
                        ...lane,
                        activeCompRegions: [...lane.activeCompRegions, peer],
                    })),
                });
            }
        });

        it.each(['derived', 'before-and-after', 'malformed'] as const)(
            'refuses saved region source %s forgery in both copies',
            async (change) => {
                await trimAudio(
                    {
                        startBeat: 8,
                        endBeat: 16,
                        loopEnabled: true,
                        loopLength: 4,
                        stretchMode: 'timestretch',
                        stretchRatio: 2,
                    },
                    9,
                    false,
                    true,
                    true
                );
                expect((await undo()).headConsumed).toBe(true);
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
                );
                const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
                if (!Array.isArray(saved.future) || !isRecord(saved.future[0])) {
                    throw new Error('Expected saved trim future');
                }
                for (const key of ['inverseAction', 'redoAction']) {
                    const action = saved.future[0][key];
                    if (
                        !isRecord(action) ||
                        !isRecord(action.payload) ||
                        !Array.isArray(action.payload.takeSourceTransitions) ||
                        !isRecord(action.payload.takeSourceTransitions[0])
                    ) {
                        throw new Error('Expected region capture');
                    }
                    const transition = action.payload.takeSourceTransitions[0];
                    if (
                        !Array.isArray(transition.regionsBefore) ||
                        !isRecord(transition.regionsBefore[0]) ||
                        !Array.isArray(transition.regionsAfter) ||
                        !isRecord(transition.regionsAfter[0]) ||
                        !isRecord(transition.regionsAfter[0].audioSource)
                    ) {
                        throw new Error('Expected region source');
                    }
                    transition.regionsAfter[0].audioSource.audioOffsetSeconds = 9;
                    if (change === 'before-and-after') {
                        transition.regionsBefore[0].audioSource = structuredClone(
                            transition.regionsAfter[0].audioSource
                        );
                    }
                    if (change === 'malformed') {
                        action.payload.takeSourceTransitions = null;
                    }
                }
                sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
                reloadSavedProject();
                const raw = structuredClone(getCrdtDoc('root'));
                const history = structuredClone(undoHistoryStore.value);
                expect(undoHistoryStore.value?.future).toHaveLength(change === 'before-and-after' ? 1 : 0);
                await redo();
                expect(getCrdtDoc('root')).toEqual(raw);
                expect(undoHistoryStore.value).toEqual(history);
                expect(Object.hasOwn(takeLaneStore.value!.lanes[0]!.activeCompRegions[0]!, 'audioSource')).toBe(false);
            }
        );

        it.each([
            'raw-missing',
            'raw-replaced',
            'raw-diverged',
            'prospective-missing',
            'prospective-replaced',
            'prospective-diverged',
        ] as const)('atomically refuses %s owned region', async (change) => {
            await trimAudio(
                {
                    startBeat: 8,
                    endBeat: 16,
                    loopEnabled: true,
                    loopLength: 4,
                    stretchMode: 'timestretch',
                    stretchRatio: 2,
                },
                9,
                false,
                true,
                true
            );
            expect((await undo()).headConsumed).toBe(true);
            const raw = structuredClone(getCrdtDoc('root'));
            const execute = handleRestoreAudioClipStartTrim.execute;
            let peer: Readonly<Record<string, unknown>> | undefined;
            let observed = false;
            const alter = (document: Readonly<Record<string, unknown>>) =>
                Automerge.change(Automerge.clone(document), (doc) => {
                    if (!isRecord(doc.takeLanes) || !Array.isArray(doc.takeLanes.lanes)) {
                        throw new Error('Expected raw lanes');
                    }
                    const lane = doc.takeLanes.lanes[0];
                    if (!isRecord(lane) || !Array.isArray(lane.activeCompRegions)) {
                        throw new Error('Expected raw regions');
                    }
                    const region = lane.activeCompRegions[0];
                    if (!isRecord(region)) {
                        throw new Error('Expected raw region');
                    }
                    if (change.endsWith('missing')) {
                        lane.activeCompRegions.splice(0, 1);
                    }
                    if (change.endsWith('replaced')) {
                        const replacement = { ...region };
                        if (isRecord(region.audioSource)) {
                            replacement.audioSource = { ...region.audioSource };
                        }
                        lane.activeCompRegions[0] = replacement;
                    }
                    if (change.endsWith('diverged')) {
                        region.audioSource = {
                            startBeat: 8,
                            audioOffsetSeconds: 9,
                            audioLoopStartSeconds: 4,
                            audioLoopPassEntrySeconds: 4,
                            audioLoopPassOriginBeat: 8,
                            loopOriginBeat: 8,
                            loopLength: 4,
                        };
                    }
                });
            const spy = vi.spyOn(handleRestoreAudioClipStartTrim, 'execute').mockImplementation((action, context) => {
                const result = execute(action, context);
                if (
                    !result ||
                    typeof result !== 'object' ||
                    !('commitValidation' in result) ||
                    !result.commitValidation
                ) {
                    return result;
                }
                const validation = result.commitValidation;
                return {
                    ...result,
                    commitValidation: {
                        ...validation,
                        beforeCommit: () => {
                            if (change.startsWith('raw-')) {
                                const current = getCrdtDoc('root');
                                if (!current) {
                                    throw new Error('Expected raw root');
                                }
                                peer = alter(current);
                                replaceCrdtDocInLineage({ id: 'root', doc: peer });
                                observed = true;
                            }
                            return validation.beforeCommit();
                        },
                        validateDocument: (document) => {
                            if (!change.startsWith('prospective-')) {
                                return validation.validateDocument(document);
                            }
                            observed = true;
                            const refusal = validation.validateDocument(alter(document));
                            expect(refusal).toBe('Audio trim did not reach its owned source fields');
                            return refusal;
                        },
                    },
                };
            });
            try {
                await redo();
            } finally {
                spy.mockRestore();
            }
            expect(observed).toBe(true);
            expect(getCrdtDoc('root')).toEqual(peer ?? raw);
            expect(clipOnTrack(TRACK_ID, 'clip-a')?.startBeat).toBe(8);
            expect(undoHistoryStore.value?.past).toHaveLength(0);
            expect(undoHistoryStore.value?.future).toHaveLength(1);
        });

        it('keeps the captured restore out of public command execution and discovery', async () => {
            await trimAudio({ startBeat: 1.5, endBeat: 2, audioOffsetSeconds: 0.1 });
            const action = capturedAudioRestore();
            expect(isExecutableAppActionType(action.type)).toBe(false);
            const envelope = createVersionedCommandEnvelope({
                action,
                availableDeviceVersions: {},
                expectedEffect: 'Restore captured trim',
                normalizedProjectRevision: 'source-trim-public-refusal',
                objectReferences: [],
                parameterUnits: [],
                reason: 'Internal replay is not an executable command',
                time: [],
            });
            expect(parseVersionedCommandEnvelope(JSON.stringify(envelope)).status).toBe('invalid');
        });

        it('refuses every present-undefined modern source facet before writes', async () => {
            await trimAudio({ startBeat: 1.5, endBeat: 2, audioOffsetSeconds: 0.1 });
            const action = capturedAudioRestore();
            const raw = structuredClone(getCrdtDoc('root'));
            const history = structuredClone(undoHistoryStore.value);
            for (const field of [
                'audioOffsetSeconds',
                'audioUnwrappedOffsetSeconds',
                'audioLoopStartSeconds',
                'audioLoopPassEntrySeconds',
                'audioLoopPassOriginBeat',
            ]) {
                const malformed = { ...action.payload, after: { ...action.payload.after, [field]: undefined } };
                expect(handleRestoreAudioClipStartTrim.validateSessionActionArguments?.(malformed), field).toBe(false);
            }
            expect(getCrdtDoc('root')).toEqual(raw);
            expect(undoHistoryStore.value).toEqual(history);
        });

        it.each(cases)(
            'restores $name exactly through binary and session Undo/Redo',
            async ({ fields, trim, entry, map }) => {
                const { before, peer, satellites } = await trimAudio(fields, trim, map);
                const after = structuredClone(clipOnTrack(TRACK_ID, 'clip-a'));
                expect(after?.audioOffsetSeconds).toBeCloseTo(entry, 12);
                expect(after?.endBeat).toBe(before?.endBeat);
                if (fields.loopEnabled) {
                    expect(after?.loopLength).toBe(fields.loopLength ?? 8);
                    expect(after?.audioLoopPassOriginBeat).toBe(0);
                }
                reloadSavedProject();
                expect(undoHistoryStore.value?.past).toHaveLength(1);
                expect((await undo()).headConsumed).toBe(true);
                expect(clipOnTrack(TRACK_ID, 'clip-a')).toEqual(before);
                expect(clipOnTrack(TRACK_ID, 'clip-peer')).toEqual(peer);
                expect({
                    gain: gainEnvelopeStore.value,
                    warp: warpStateStore.value,
                    takes: takeLaneStore.value,
                }).toEqual(satellites);
                reloadSavedProject();
                expect(undoHistoryStore.value?.future).toHaveLength(1);
                await redo();
                expect(clipOnTrack(TRACK_ID, 'clip-a')).toEqual(after);
                expect(clipOnTrack(TRACK_ID, 'clip-peer')).toEqual(peer);
                expect({
                    gain: gainEnvelopeStore.value,
                    warp: warpStateStore.value,
                    takes: takeLaneStore.value,
                }).toEqual(satellites);
            }
        );

        it('keeps the beat-16 downbeat material on its song second when a head handle is trimmed back across a tempo change (#5042)', async () => {
            // 120 BPM until beat 14, then 60: beat 8.5 is 4.25 s, beat 16 is
            // 7 s + 2 s = 9 s. The clip enters at 6 s of source at beat 16, so
            // the trim to 8.5 reveals 4.75 s of handle and enters at 1.25 s.
            const downbeatSecond = 9;
            const downbeatSource = 6;
            const liveSourceAt = (clip: Clip, beat: number) =>
                projectAudioLoopPassSegments({
                    clip,
                    loopLengthBeats: clip.endBeat - clip.startBeat,
                    iterationStartBeat: beat,
                    iterationEndBeat: clip.endBeat,
                    stretchRatio: 1,
                    tempoAtClipStart: readTempoAtBeat({ beat: clip.startBeat }),
                    secondsAtBeat: (at) => readSecondsAtBeat({ beat: at }),
                })[0]?.sourceStartSeconds;
            const offlinePlayback = (clip: Clip, regionStartBeat: number) => {
                const [playback] = projectOfflineAudioClipPlaybacks({
                    clip,
                    bufferDurationSeconds: 30,
                    regionStartBeat,
                    regionStartSec: readSecondsAtBeat({ beat: regionStartBeat }),
                    durationSeconds: 30,
                    compensationDelay: 0,
                    projectBeatToSeconds: (beat) => readSecondsAtBeat({ beat }),
                    resolveTempoAtBeat: (beat) => readTempoAtBeat({ beat }),
                });
                if (!playback) {
                    throw new Error('Expected the offline source read');
                }
                return playback;
            };
            const expectDownbeatHeld = (clip: Clip | undefined) => {
                if (!clip) {
                    throw new Error('Expected the trimmed clip');
                }
                expect(readSecondsAtBeat({ beat: 16 })).toBe(downbeatSecond);
                expect(liveSourceAt(clip, 16)).toBeCloseTo(downbeatSource, 12);
                expect(offlinePlayback(clip, 16).bufferOffsetSec).toBeCloseTo(downbeatSource, 12);
                // From the clip's own head, the offline render reaches the
                // downbeat material at the downbeat's song second.
                const fromHead = offlinePlayback(clip, 0);
                expect(fromHead.startSec + (downbeatSource - fromHead.bufferOffsetSec)).toBeCloseTo(downbeatSecond, 12);
            };

            const { before } = await trimAudio(
                { startBeat: 16, endBeat: 24, audioOffsetBeats: 6, audioOffsetSeconds: downbeatSource },
                8.5,
                true,
                false,
                false,
                14
            );
            expectDownbeatHeld(before);
            const after = structuredClone(clipOnTrack(TRACK_ID, 'clip-a'));
            expect(after?.startBeat).toBe(8.5);
            expect(after?.audioOffsetSeconds).toBeCloseTo(1.25, 12);
            expectDownbeatHeld(after);

            expect((await undo()).headConsumed).toBe(true);
            expect(clipOnTrack(TRACK_ID, 'clip-a')).toEqual(before);
            expectDownbeatHeld(clipOnTrack(TRACK_ID, 'clip-a'));

            await redo();
            expect(clipOnTrack(TRACK_ID, 'clip-a')).toEqual(after);
            expectDownbeatHeld(clipOnTrack(TRACK_ID, 'clip-a'));
        });

        it('preserves unrelated live name, gain and mute during the exact owned restore', async () => {
            const { before } = await trimAudio({ startBeat: 1.5, endBeat: 2, audioOffsetSeconds: 0.1 });
            const current = trackStore.value!;
            trackStore.set({
                ...current,
                tracks: current.tracks.map((track) => ({
                    ...track,
                    clips: track.clips.map((clip) =>
                        clip.id === 'clip-a' ? { ...clip, name: 'Peer name', gain: 0.3, muted: true } : clip
                    ),
                })),
            });
            flushAutomergeStorageWrites();
            expect((await undo()).headConsumed).toBe(true);
            expect(clipOnTrack(TRACK_ID, 'clip-a')).toEqual({ ...before, name: 'Peer name', gain: 0.3, muted: true });
            await redo();
            expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({
                startBeat: 1.75,
                audioOffsetSeconds: 0.225,
                name: 'Peer name',
                gain: 0.3,
                muted: true,
            });
        });

        it.each(['retained-source', 'owner', 'clock'] as const)(
            'refuses a changed live %s without consuming history or writing',
            async (change) => {
                await trimAudio({ startBeat: 1.5, endBeat: 2, audioOffsetSeconds: 0.1 });
                const state = trackStore.value!;
                const source = clipOnTrack(TRACK_ID, 'clip-a')!;
                if (change === 'clock') {
                    tempoMapStore.set({ changes: [{ id: 'changed-clock', beat: 0, tempo: 60, curve: 'instant' }] });
                } else if (change === 'owner') {
                    trackStore.set({
                        ...state,
                        tracks: [
                            {
                                ...state.tracks[0]!,
                                clips: state.tracks[0]!.clips.filter((clip) => clip.id !== source.id),
                            },
                            dummyTrack({
                                id: 'foreign-owner',
                                clips: [{ ...source, trackId: 'foreign-owner' }],
                            }),
                        ],
                    });
                } else {
                    trackStore.set({
                        ...state,
                        tracks: state.tracks.map((track) => ({
                            ...track,
                            clips: track.clips.map((clip) =>
                                clip.id === source.id ? { ...clip, audioOffsetSeconds: 0.9 } : clip
                            ),
                        })),
                    });
                }
                flushAutomergeStorageWrites();
                const raw = structuredClone(getCrdtDoc('root'));
                const history = structuredClone(undoHistoryStore.value);
                expect((await undo()).headConsumed).toBe(false);
                expect(getCrdtDoc('root')).toEqual(raw);
                expect(undoHistoryStore.value).toEqual(history);
            }
        );

        it.each(['source', 'geometry', 'owner', 'unrelated-facet', 'modern-presence'] as const)(
            'rejects a saved malformed %s pair before hydration writes',
            async (change) => {
                await trimAudio({ startBeat: 1.5, endBeat: 2, audioOffsetSeconds: 0.1 });
                const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
                if (!Array.isArray(saved.past) || !isRecord(saved.past[0])) {
                    throw new Error('Expected trim entry');
                }
                for (const key of ['inverseAction', 'redoAction']) {
                    const action = saved.past[0][key];
                    if (
                        !isRecord(action) ||
                        !isRecord(action.payload) ||
                        !isRecord(action.payload.before) ||
                        !isRecord(action.payload.after)
                    ) {
                        throw new Error('Expected trim capture pair');
                    }
                    if (change === 'source') {
                        action.payload.after.audioOffsetSeconds = 0.9;
                    }
                    if (change === 'geometry') {
                        action.payload.after.endBeat = 3;
                    }
                    if (change === 'owner') {
                        action.payload.before.trackId = 'foreign-owner';
                    }
                    if (change === 'unrelated-facet') {
                        action.payload.after.name = 'Forged name';
                    }
                    if (change === 'modern-presence') {
                        action.payload.after.audioOffsetSeconds = null;
                    }
                }
                sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
                const raw = structuredClone(getCrdtDoc('root'));
                hydrateProductionContracts();
                expect(undoHistoryStore.value?.past).toEqual([]);
                expect(undoHistoryStore.value?.future).toEqual([]);
                expect((await undo()).headConsumed).toBe(false);
                expect(getCrdtDoc('root')).toEqual(raw);
            }
        );
    });

    describe.each([false, true])('relative removal placement saved=%s', (saved) => {
        it.each([false, true])('preserves peer prepends, clip order and overlap hits grouped=%s', async (grouped) => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
            timelineViewStore.set({ scrollX: 0, scrollY: 0, pixelsPerBeat: 20, autoScrollEnabled: false });
            trackStore.set({
                tracks: [
                    dummyTrack({
                        id: TRACK_ID,
                        kind: 'midi',
                        clips: [
                            createClipFixture('clip-a', 0, 4),
                            createClipFixture('clip-b', 2, 6),
                            createClipFixture('clip-c', 4, 8),
                        ],
                    }),
                ],
                selectedTrackId: TRACK_ID,
                ghostClips: [],
            });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            expect(hitTestClipEdge(60, 20)?.clipId).toBe('clip-b');
            const originalClips = structuredClone(trackStore.value!.tracks[0]!.clips);
            const groupId = grouped ? 'relative-removal-group' : undefined;
            const historyLength = grouped ? 2 : 1;
            await executeAppAction(
                { type: 'removeClip', payload: { clipId: 'clip-b', ripple: false } },
                { source: 'manual', groupId }
            );
            if (grouped) {
                await executeAppAction(
                    { type: 'removeClip', payload: { clipId: 'clip-c', ripple: false } },
                    { source: 'manual', groupId }
                );
            }
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(
                    historyLength
                )
            );
            if (saved) {
                reloadSavedProject();
            }
            const peer = createClipFixture('peer-x', 20, 24);
            syncPeerProject((project) => project.tracks.tracks[0]!.clips.unshift(peer));
            const restored = [peer, ...originalClips];
            const away = grouped ? ['peer-x', 'clip-a'] : ['peer-x', 'clip-a', 'clip-c'];
            for (let cycle = 0; cycle < 2; cycle += 1) {
                expect((await undo()).headConsumed).toBe(true);
                expect(hitTestClipEdge(60, 20)?.clipId).toBe('clip-b');
                expect(getCrdtDoc<PeerProject>('root')?.tracks.tracks[0]?.clips).toEqual(restored);
                expect(trackStore.value?.tracks[0]?.clips).toEqual(restored);
                expect(undoHistoryStore.value?.past).toHaveLength(0);
                expect(undoHistoryStore.value?.future).toHaveLength(historyLength);
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(
                        historyLength
                    )
                );
                if (saved) {
                    reloadSavedProject();
                }
                await redo();
                expect(getCrdtDoc<PeerProject>('root')?.tracks.tracks[0]?.clips.map((clip) => clip.id)).toEqual(away);
                expect(trackStore.value?.tracks[0]?.clips.map((clip) => clip.id)).toEqual(away);
                expect(undoHistoryStore.value?.past).toHaveLength(historyLength);
                expect(undoHistoryStore.value?.future).toHaveLength(0);
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(
                        historyLength
                    )
                );
                if (saved) {
                    reloadSavedProject();
                }
            }
        });
    });

    it('restores saved removal using farther witnesses after both immediate neighbors disappear', async () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        timelineViewStore.set({ scrollX: 0, scrollY: 0, pixelsPerBeat: 20, autoScrollEnabled: false });
        const original = [
            createClipFixture('clip-a', 0, 4),
            createClipFixture('left-neighbor', 12, 16),
            createClipFixture('clip-b', 2, 6),
            createClipFixture('right-neighbor', 16, 20),
            createClipFixture('clip-c', 4, 8),
        ];
        trackStore.set({
            tracks: [dummyTrack({ id: TRACK_ID, kind: 'midi', clips: original })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-b', ripple: false } });
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
        );
        reloadSavedProject();
        const peers = [
            createClipFixture('peer-x', 24, 28),
            createClipFixture('peer-y', 28, 32),
            createClipFixture('peer-z', 32, 36),
        ];
        syncPeerProject((project) => {
            project.tracks.tracks[0]!.clips.splice(1, 2);
            project.tracks.tracks[0]!.clips.unshift(...peers);
        });
        const restored = [...peers, original[0]!, original[2]!, original[4]!];
        for (let cycle = 0; cycle < 2; cycle += 1) {
            const entry = undoHistoryStore.value?.past[0];
            if (entry?.kind !== 'action' || entry.inverseAction?.type !== 'restoreClip') {
                throw new Error('Expected the saved removal inverse');
            }
            expect(projectClipReplayPrefix([entry.inverseAction])?.clips.map((owner) => owner.clip.id)).toEqual(
                restored.map((clip) => clip.id)
            );
            expect((await undo()).headConsumed).toBe(true);
            expect(hitTestClipEdge(60, 20)?.clipId).toBe('clip-b');
            expect(getCrdtDoc<PeerProject>('root')?.tracks.tracks[0]?.clips).toEqual(restored);
            expect(trackStore.value?.tracks[0]?.clips).toEqual(restored);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
            );
            reloadSavedProject();
            await redo();
            const away = ['peer-x', 'peer-y', 'peer-z', 'clip-a', 'clip-c'];
            expect(getCrdtDoc<PeerProject>('root')?.tracks.tracks[0]?.clips.map((clip) => clip.id)).toEqual(away);
            expect(trackStore.value?.tracks[0]?.clips.map((clip) => clip.id)).toEqual(away);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );
            reloadSavedProject();
        }
    });

    it.each([
        { clipOrder: null },
        { clipOrder: [] },
        { clipOrder: ['clip-a', 'clip-a'] },
        { clipOrder: ['clip-b', 'clip-a'] },
    ])('drops saved removal with a malformed order $clipOrder before hydration', async ({ clipOrder }) => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a', ripple: false } });
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
        );
        const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        if (
            !Array.isArray(saved.past) ||
            !isRecord(saved.past[0]) ||
            !isRecord(saved.past[0].inverseAction) ||
            !isRecord(saved.past[0].inverseAction.payload)
        ) {
            throw new Error('Expected genuine saved removal');
        }
        saved.past[0].inverseAction.payload.clipOrder = clipOrder;
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
        const raw = structuredClone(getCrdtDoc('root'));
        const heads = Automerge.getHeads(getCrdtDoc('root')!);
        reloadSavedProject();
        expect(getCrdtDoc('root')).toEqual(raw);
        expect(Automerge.getHeads(getCrdtDoc('root')!)).toEqual(heads);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        await expectReplayRefused('undo');
    });

    it('refuses saved removal before any write when its surviving witnesses reverse', async () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        trackStore.set({
            tracks: [
                dummyTrack({
                    id: TRACK_ID,
                    kind: 'midi',
                    clips: [
                        createClipFixture('clip-a', 0, 4),
                        createClipFixture('clip-b', 2, 6),
                        createClipFixture('clip-c', 4, 8),
                    ],
                }),
            ],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-b', ripple: false } });
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
        );
        reloadSavedProject();
        syncPeerProject((project) => {
            const clips = project.tracks.tracks[0]!.clips;
            project.tracks.tracks[0]!.clips = [{ ...clips[1]! }, { ...clips[0]! }];
        });
        const entry = undoHistoryStore.value?.past[0];
        if (entry?.kind !== 'action' || entry.inverseAction?.type !== 'restoreClip') {
            throw new Error('Expected the saved removal inverse');
        }
        expect(projectClipReplayPrefix([entry.inverseAction])).toBeNull();
        await expectReplayRefused('undo');
        reloadSavedProject();
        await expectReplayRefused('undo');
    });

    it.each([
        {
            name: 'middle with no peer',
            movedId: 'clip-b',
            peer: 'none',
            restored: ['clip-a', 'clip-b', 'clip-c'],
            away: ['clip-a', 'clip-c'],
            restoredHit: 'clip-c',
        },
        {
            name: 'middle with peer append',
            movedId: 'clip-b',
            peer: 'append',
            restored: ['clip-a', 'clip-b', 'clip-c', 'peer-tail'],
            away: ['clip-a', 'clip-c', 'peer-tail'],
            restoredHit: 'clip-c',
        },
        {
            name: 'middle with left neighbor removed',
            movedId: 'clip-b',
            peer: 'remove-left',
            restored: ['clip-b', 'clip-c'],
            away: ['clip-c'],
            restoredHit: 'clip-c',
        },
        {
            name: 'middle with both neighbors removed',
            movedId: 'clip-b',
            peer: 'remove-both',
            restored: ['clip-b'],
            away: [],
            restoredHit: 'clip-b',
        },
        {
            name: 'tail with no peer',
            movedId: 'clip-c',
            peer: 'none',
            restored: ['clip-a', 'clip-b', 'clip-c'],
            away: ['clip-a', 'clip-b'],
            restoredHit: 'clip-c',
        },
    ] as const)(
        'saved cross-track $name restores order and the real overlap hit for two cycles',
        async ({ movedId, peer, restored, away, restoredHit }) => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
            timelineViewStore.set({ scrollX: 0, scrollY: 0, pixelsPerBeat: 20, autoScrollEnabled: false });
            trackStore.set({
                tracks: [
                    dummyTrack({
                        id: TRACK_ID,
                        kind: 'midi',
                        clips: [
                            createClipFixture('clip-a', 0, 4),
                            createClipFixture('clip-b', 2, 6),
                            createClipFixture('clip-c', 4, 8),
                        ],
                    }),
                    dummyTrack({
                        id: 'destination',
                        kind: 'midi',
                        clips: [],
                        alternatives: [],
                        activeAlternativeId: '',
                    }),
                ],
                selectedTrackId: TRACK_ID,
                ghostClips: [],
            });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            expect(hitTestClipEdge(100, 20)?.clipId).toBe('clip-c');

            await executeAppAction(
                { type: 'moveClip', payload: { clipId: movedId, trackId: 'destination', startBeat: 12 } },
                { source: 'manual' }
            );
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );
            const peerNote = { id: 'peer-tail-note', pitch: 67, startBeat: 0, duration: 1, velocity: 88 };
            if (peer === 'append') {
                syncPeerProject((project) => {
                    project.tracks.tracks[0]!.clips.push(createClipFixture('peer-tail', 12, 16));
                    project.midi.notesByClipId['peer-tail'] = [peerNote];
                });
            } else if (peer === 'remove-left') {
                syncPeerProject((project) => {
                    project.tracks.tracks[0]!.clips.splice(0, 1);
                });
            } else if (peer === 'remove-both') {
                syncPeerProject((project) => {
                    project.tracks.tracks[0]!.clips.splice(0, 2);
                });
            }
            reloadSavedProject();
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            for (let cycle = 0; cycle < 2; cycle += 1) {
                expect((await undo()).headConsumed).toBe(true);
                expect(getCrdtDoc<PeerProject>('root')?.tracks.tracks[0]?.clips.map((clip) => clip.id)).toEqual(
                    restored
                );
                expect(trackStore.value?.tracks[0]?.clips.map((clip) => clip.id)).toEqual(restored);
                expect(hitTestClipEdge(100, 20)?.clipId).toBe(restoredHit);
                expect(undoHistoryStore.value?.past).toHaveLength(0);
                expect(undoHistoryStore.value?.future).toHaveLength(1);
                expectValidProject();
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
                );
                reloadSavedProject();

                await redo();
                const raw = getCrdtDoc<PeerProject>('root');
                expect(raw?.tracks.tracks[0]?.clips.map((clip) => clip.id)).toEqual(away);
                expect(trackStore.value?.tracks[0]?.clips.map((clip) => clip.id)).toEqual(away);
                expect(raw?.tracks.tracks[1]?.clips.map((clip) => clip.id)).toEqual([movedId]);
                expect(trackStore.value?.tracks[1]?.clips.map((clip) => clip.id)).toEqual([movedId]);
                expect(raw?.midi.notesByClipId['peer-tail']).toEqual(peer === 'append' ? [peerNote] : undefined);
                expect(midiStore.value?.notesByClipId['peer-tail']).toEqual(raw?.midi.notesByClipId['peer-tail']);
                expect(undoHistoryStore.value?.past).toHaveLength(1);
                expect(undoHistoryStore.value?.future).toHaveLength(0);
                expectValidProject();
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
                );
                reloadSavedProject();
            }
        }
    );

    it('refuses a saved cross-track return when its captured neighbors have reversed', async () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        trackStore.set({
            tracks: [
                dummyTrack({
                    id: TRACK_ID,
                    kind: 'midi',
                    clips: [
                        createClipFixture('clip-a', 0, 4),
                        createClipFixture('clip-b', 2, 6),
                        createClipFixture('clip-c', 4, 8),
                    ],
                }),
                dummyTrack({
                    id: 'destination',
                    kind: 'midi',
                    clips: [],
                    alternatives: [],
                    activeAlternativeId: '',
                }),
            ],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        await executeAppAction(
            { type: 'moveClip', payload: { clipId: 'clip-b', trackId: 'destination', startBeat: 12 } },
            { source: 'manual' }
        );
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
        );
        syncPeerProject((project) => {
            project.tracks.tracks[0]!.clips.splice(0, 1);
            project.tracks.tracks[0]!.clips.push(createClipFixture('clip-a', 0, 4));
        });
        reloadSavedProject();
        expect(getCrdtDoc<PeerProject>('root')?.tracks.tracks[0]?.clips.map((clip) => clip.id)).toEqual([
            'clip-c',
            'clip-a',
        ]);
        await expectReplayRefused('undo');
        expectValidProject();
    });

    it('drops a saved cross-track move with a malformed captured clip slot before Undo', async () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        trackStore.set({
            tracks: [
                dummyTrack({
                    id: TRACK_ID,
                    kind: 'midi',
                    clips: [createClipFixture('clip-a', 0, 4), createClipFixture('clip-b', 2, 6)],
                }),
                dummyTrack({
                    id: 'destination',
                    kind: 'midi',
                    clips: [],
                    alternatives: [],
                    activeAlternativeId: '',
                }),
            ],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        await executeAppAction(
            { type: 'moveClip', payload: { clipId: 'clip-b', trackId: 'destination', startBeat: 12 } },
            { source: 'manual' }
        );
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
        );
        const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        const past = saved.past;
        if (!Array.isArray(past) || !isRecord(past[0])) {
            throw new Error('Expected a saved move');
        }
        for (const [actionName, placementName] of [
            ['inverseAction', 'replacement'],
            ['redoAction', 'expected'],
        ] as const) {
            const action = past[0][actionName];
            if (!isRecord(action) || !isRecord(action.payload)) {
                throw new Error('Expected paired saved placement');
            }
            const placement = action.payload[placementName];
            if (!isRecord(placement)) {
                throw new Error('Expected paired saved placement');
            }
            placement.clipIndex = -1;
        }
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
        const raw = structuredClone(getCrdtDoc('root'));
        const owners = ownerProjections();
        hydrateProductionContracts();
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect((await undo()).headConsumed).toBe(false);
        expect(getCrdtDoc('root')).toEqual(raw);
        expect(ownerProjections()).toEqual(owners);
    });

    it.each(['none', 'unrelated-append'] as const)(
        'replays a saved split after %s without losing its captured insertion slot',
        async (peer: 'none' | 'unrelated-append') => {
            seedSplitTakeLane();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            await executeAppAction(
                { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2, rightClipId: 'clip-right' } },
                { source: 'manual' }
            );
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );
            expect((await undo()).headConsumed).toBe(true);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
            );
            const peerNote = { id: 'peer-tail-note', pitch: 67, startBeat: 0, duration: 1, velocity: 88 };
            if (peer === 'unrelated-append') {
                syncPeerProject((project) => {
                    project.tracks.tracks[0]!.clips.push(createClipFixture('peer-tail', 12, 16));
                    project.midi.notesByClipId['peer-tail'] = [peerNote];
                });
            }
            reloadSavedProject();
            expect(undoHistoryStore.value?.future).toHaveLength(1);
            expect(getCrdtDoc<PeerProject>('root')?.takeLanes.lanes).toHaveLength(1);
            let beforeRedo = ['clip-a', 'clip-b'];
            let afterRedo = ['clip-a', 'clip-b', 'clip-right'];
            if (peer === 'unrelated-append') {
                beforeRedo = [...beforeRedo, 'peer-tail'];
                afterRedo = [...afterRedo, 'peer-tail'];
            }
            for (let cycle = 0; cycle < 2; cycle += 1) {
                await redo();
                const raw = getCrdtDoc<PeerProject>('root');
                expect(raw?.tracks.tracks[0]?.clips.map((clip) => clip.id)).toEqual(afterRedo);
                expect(trackStore.value?.tracks[0]?.clips.map((clip) => clip.id)).toEqual(afterRedo);
                expect(raw?.midi.notesByClipId['peer-tail']).toEqual(
                    peer === 'unrelated-append' ? [peerNote] : undefined
                );
                expect(midiStore.value?.notesByClipId['peer-tail']).toEqual(raw?.midi.notesByClipId['peer-tail']);
                expect(undoHistoryStore.value?.past).toHaveLength(1);
                expect(undoHistoryStore.value?.future).toHaveLength(0);
                expectValidProject();
                if (cycle === 0) {
                    expect((await undo()).headConsumed).toBe(true);
                    expect(getCrdtDoc<PeerProject>('root')?.tracks.tracks[0]?.clips.map((clip) => clip.id)).toEqual(
                        beforeRedo
                    );
                    expect(undoHistoryStore.value?.past).toHaveLength(0);
                    expect(undoHistoryStore.value?.future).toHaveLength(1);
                }
            }
        }
    );

    it('refuses a late saved split peer edit after staging the right clip', async () => {
        seedSplitTakeLane();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        await executeAppAction(
            { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2, rightClipId: 'clip-right' } },
            { source: 'manual' }
        );
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
        );
        expect((await undo()).headConsumed).toBe(true);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
        );
        reloadSavedProject();
        const before = getCrdtDoc<PeerProject>('root');
        if (!before) {
            throw new Error('Expected saved split project');
        }
        expect(before.takeLanes.lanes).toHaveLength(1);
        const peer = Automerge.change(Automerge.clone(before), (project) => {
            project.tracks.tracks[0]!.clips[0]!.name = 'Peer source';
        });
        let sawStagedRight = false;
        let publishedPeer = false;
        const unsubscribe = trackStore.subscribe((state) => {
            if (publishedPeer) {
                return;
            }
            const projectedRight = state?.tracks[0]?.clips.some((clip) => clip.id === 'clip-right');
            const rawRight = getCrdtDoc<PeerProject>('root')?.tracks.tracks[0]?.clips.some(
                (clip) => clip.id === 'clip-right'
            );
            if (projectedRight && !rawRight) {
                sawStagedRight = true;
                publishedPeer = true;
                replaceCrdtDocInLineage({ id: 'root', doc: peer });
            }
        });
        const originalExecute = handleRestoreClipSplitState.execute;
        let returnedGuard = false;
        let commitChecks = 0;
        const executeSpy = vi.spyOn(handleRestoreClipSplitState, 'execute').mockImplementation((action, context) => {
            const result = originalExecute(action, context);
            if (!result || typeof result !== 'object' || !('commitValidation' in result) || !result.commitValidation) {
                return result;
            }
            returnedGuard = true;
            const validation = result.commitValidation;
            return {
                ...result,
                commitValidation: {
                    ...validation,
                    beforeCommit: () => {
                        commitChecks += 1;
                        return validation.beforeCommit();
                    },
                },
            };
        });
        try {
            await redo();
        } finally {
            executeSpy.mockRestore();
            unsubscribe();
        }
        expect(sawStagedRight).toBe(true);
        expect(publishedPeer).toBe(true);
        expect(returnedGuard).toBe(true);
        expect(commitChecks).toBeGreaterThan(0);
        expect(getCrdtDoc('root')).toEqual(peer);
        expect(trackStore.value?.tracks[0]?.clips.map((clip) => clip.id)).toEqual(['clip-a', 'clip-b']);
        expect(trackStore.value?.tracks[0]?.clips[0]?.name).toBe('Peer source');
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(undoHistoryStore.value?.future).toHaveLength(1);
    });

    it('retains the saved Redo inverse through a synchronous descendant peer publication', async () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' });
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
        );
        reloadSavedProject();
        expect((await undo()).headConsumed).toBe(true);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
        );
        reloadSavedProject();
        const laterTake = { ...createTake('clip-a', 'Later peer take', 0, 4), selected: true };
        const laterLane = {
            ...createTakeLane(TRACK_ID),
            id: 'descendant-listener-lane',
            takes: [laterTake],
            activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: laterTake.id }],
        };
        syncPeerProject((project) => {
            project.takeLanes.lanes.push(laterLane);
        });
        let replaced = false;
        const unsubscribe = subscribeToCrdtChanges((docId) => {
            if (docId !== 'root' || replaced) {
                return;
            }
            const current = getCrdtDoc<PeerProject>('root');
            if (!current || current.tracks.tracks[0]?.clips.some((clip) => clip.id === 'clip-a')) {
                return;
            }
            replaced = true;
            unsubscribe();
            replaceCrdtDocInLineage({
                id: 'root',
                doc: Automerge.change(Automerge.clone(current), (project) => {
                    project.tracks.tracks[0]!.name = 'Peer descendant';
                }),
            });
        });
        try {
            await redo();
        } finally {
            unsubscribe();
        }
        expect(replaced).toBe(true);
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeUndefined();
        expect(takeLaneStore.value?.lanes).toEqual([]);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
        );
        reloadSavedProject();
        expect((await undo()).headConsumed).toBe(true);
        expect(takeLaneStore.value?.lanes).toEqual([laterLane]);
        expect(getCrdtDoc<PeerProject>('root')!.takeLanes).toEqual({ lanes: [laterLane] });
        expect(trackStore.value?.tracks[0]?.name).toBe('Peer descendant');
        expectValidProject();
    });

    it.each(['none', 'source', 'target'] as const)(
        'replays a saved sequential duplicate then removal against its created owner prefix: peer=%s',
        async (peer) => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
            midiStore.set({
                probabilitySeed: 1,
                notesByClipId: {
                    'clip-a': [{ id: 'source-note', pitch: 60, startBeat: 1, duration: 2, velocity: 100 }],
                },
                ccByClipId: { 'clip-a': [{ id: 'source-cc', controller: 64, value: 127, beat: 2, channel: 0 }] },
                pitchBendByClipId: {},
            });
            setEnvelope('clip-a', {
                clipId: 'clip-a',
                enabled: true,
                points: [{ id: 'source-gain', beatOffset: 0, gainDb: -3 }],
            });
            setWarpState('clip-a', {
                enabled: true,
                markers: [{ id: 'source-warp', originalBeat: 0, warpedBeat: 0.5 }],
                stretchMode: 'repitch',
                originalTempo: 120,
            });
            automationStore.set({ lanes: [automationLane('source-lane', 'clip-a')] });
            flushAutomergeStorageWrites();
            trackStore.set({ ...trackStore.value!, selectedTrackId: null });
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            const original = ownerProjections();
            const options = { groupId: 'duplicate-then-remove', groupLabel: 'Duplicate then remove clip' };
            await executeUserAppAction(
                {
                    type: 'duplicateClipAt',
                    payload: {
                        clipId: 'clip-a',
                        targetClipId: 'clip-copy',
                        destinationTrackId: TRACK_ID,
                        startBeat: 12,
                    },
                },
                options
            );
            expect(clipOnTrack(TRACK_ID, 'clip-copy')).toBeDefined();
            await executeUserAppAction(
                { type: 'removeClip', payload: { clipId: 'clip-copy', ripple: false } },
                options
            );
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
            );
            const raw = structuredClone(getCrdtDoc('root'));
            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            expect(undoHistoryStore.value?.future).toHaveLength(2);
            expect(ownerProjections()).toEqual(original);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(2)
            );
            reloadSavedProject();
            if (peer !== 'none') {
                syncPeerProject((project) => {
                    if (peer === 'source') {
                        project.tracks.tracks[0]!.clips[0]!.name = 'Peer source rename';
                    } else {
                        project.tracks.tracks[0]!.clips.push(createClipFixture('clip-copy', 12, 16));
                    }
                });
                await expectReplayRefused('redo');
                return;
            }
            const duplicateEntry = undoHistoryStore.value?.future.find(
                (entry) => entry.kind === 'action' && entry.action.type === 'duplicateClipAt'
            );
            if (duplicateEntry?.kind !== 'action') {
                throw new Error('Expected the saved duplicate producer');
            }
            const projected = projectClipReplayPrefix([duplicateEntry.redoAction ?? duplicateEntry.action])?.clips.find(
                (owner) => owner.clip.id === 'clip-copy'
            );
            expect(projected).toBeDefined();
            const originalExecute = handleRemoveClip.execute;
            let produced: Clip | undefined;
            const removal = vi.spyOn(handleRemoveClip, 'execute').mockImplementation((action, context) => {
                if (action.payload.clipId === 'clip-copy') {
                    produced = structuredClone(clipOnTrack(TRACK_ID, 'clip-copy'));
                }
                return originalExecute(action, context);
            });
            try {
                await redo();
            } finally {
                removal.mockRestore();
            }
            expect(produced).toStrictEqual(projected?.clip);
            expect(undoHistoryStore.value?.future).toEqual([]);
            expect(undoHistoryStore.value?.past).toHaveLength(2);
            expect(ownerProjections()).toEqual(original);
            expect(getCrdtDoc('root')).toEqual(raw);
            expectValidProject();
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
            );
            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            expect(ownerProjections()).toEqual(original);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(2)
            );
            reloadSavedProject();
            await redo();
            expect(undoHistoryStore.value?.future).toEqual([]);
            expect(ownerProjections()).toEqual(original);
            expect(getCrdtDoc('root')).toEqual(raw);
        }
    );

    it.each(['source-midi', 'publication-observer', 'creator-throw'] as const)(
        'aborts a saved duplicate/remove group without publishing after %s diverges',
        async (failure) => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
            midiStore.set({
                ...midiStore.value!,
                notesByClipId: {
                    'clip-a': [
                        {
                            id: 'prefix-source-note',
                            pitch: 60,
                            startBeat: 0,
                            duration: 1,
                            velocity: 90,
                            expression: { pressure: [{ offsetBeats: 0.5, value: 0.25 }] },
                        },
                    ],
                },
            });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            const options = { groupId: 'creator-midi-refusal', groupLabel: 'Duplicate then remove' };
            await executeUserAppAction(
                {
                    type: 'duplicateClipAt',
                    payload: {
                        clipId: 'clip-a',
                        targetClipId: 'clip-copy',
                        destinationTrackId: TRACK_ID,
                        startBeat: 12,
                    },
                },
                options
            );
            await executeUserAppAction(
                { type: 'removeClip', payload: { clipId: 'clip-copy', ripple: false } },
                options
            );
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
            );
            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(2)
            );
            reloadSavedProject();
            if (failure === 'source-midi') {
                syncPeerProject((project) => {
                    project.midi.notesByClipId['clip-a']![0]!.velocity = 42;
                });
            }
            const raw = structuredClone(getCrdtDoc('root'));
            const heads = Automerge.getHeads(getCrdtDoc('root')!);
            const owners = ownerProjections();
            const localTracks = structuredClone(trackStore.value);
            const history = structuredClone(undoHistoryStore.value);
            let observed = false;
            const publish = midiStore.set;
            let publication: { mockRestore: () => void } | null = null;
            if (failure !== 'source-midi') {
                publication = vi.spyOn(midiStore, 'set').mockImplementation((state) => {
                    if (!observed && state?.notesByClipId['clip-copy']?.length) {
                        observed = true;
                        if (failure === 'creator-throw') {
                            throw new Error('Creator MIDI publication refused');
                        }
                        publish(state);
                        const current = midiStore.value!;
                        const note = structuredClone(current.notesByClipId['clip-copy']![0]!);
                        note.velocity = 42;
                        publish({ ...current, notesByClipId: { ...current.notesByClipId, 'clip-copy': [note] } });
                        return;
                    }
                    publish(state);
                });
            }
            try {
                if (failure === 'creator-throw') {
                    await expect(redo()).rejects.toThrow('Creator MIDI publication refused');
                } else {
                    await redo();
                }
            } finally {
                publication?.mockRestore();
            }
            expect(getCrdtDoc('root')).toEqual(raw);
            expect(Automerge.getHeads(getCrdtDoc('root')!)).toEqual(heads);
            expect(ownerProjections()).toEqual(owners);
            expect(trackStore.value).toEqual(localTracks);
            expect(undoHistoryStore.value).toEqual(history);
            if (failure !== 'source-midi') {
                expect(observed).toBe(true);
            }
            projectCrdtToStores({ resetProjections: true });
            expect(ownerProjections()).toEqual(owners);
            if (failure === 'source-midi') {
                syncPeerProject((project) => {
                    project.midi.notesByClipId['clip-a']![0]!.velocity = 90;
                });
            }
            // A changed explicit attempt must build its own receipt after the abort.
            await redo();
            expect(undoHistoryStore.value?.future).toHaveLength(0);
            expect(clipOnTrack(TRACK_ID, 'clip-copy')).toBeUndefined();
        }
    );

    it('replays saved split-created MIDI followed by removal for two hydrated cycles', async () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        midiStore.set({
            ...midiStore.value!,
            notesByClipId: {
                'clip-a': [{ id: 'sustained-prefix', pitch: 60, startBeat: 1, duration: 2, velocity: 90 }],
            },
            ccByClipId: { 'clip-a': [{ id: 'prefix-cc', controller: 64, value: 127, beat: 1, channel: 0 }] },
            pitchBendByClipId: { 'clip-a': [{ id: 'prefix-bend', value: 4096, beat: 1, channel: 0 }] },
        });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        trackStore.set({ ...trackStore.value!, selectedTrackId: null });
        const original = ownerProjections();
        const options = { groupId: 'split-created-removal', groupLabel: 'Split then remove' };
        await executeUserAppAction(
            { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2, rightClipId: 'split-copy' } },
            options
        );
        await executeUserAppAction({ type: 'removeClip', payload: { clipId: 'split-copy', ripple: false } }, options);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
        );
        const removed = ownerProjections();
        const raw = structuredClone(getCrdtDoc('root'));
        for (let cycle = 0; cycle < 2; cycle += 1) {
            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            expect(ownerProjections()).toEqual(original);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(2)
            );
            reloadSavedProject();
            await redo();
            expect(undoHistoryStore.value?.future).toHaveLength(0);
            expect(ownerProjections()).toEqual(removed);
            expect(getCrdtDoc('root')).toEqual(raw);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
            );
        }
    });

    it('keeps a saved split paired take capture when a listener publishes another root', async () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        await executeAppAction(
            { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2, rightClipId: 'listener-right' } },
            { source: 'manual' }
        );
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
        );
        reloadSavedProject();
        const laterTake = { ...createTake('listener-right', 'Later right take', 2, 4), selected: true };
        const laterLane = {
            ...createTakeLane(TRACK_ID),
            id: 'listener-right-lane',
            takes: [laterTake],
            activeCompRegions: [],
        };
        syncPeerProject((project) => {
            project.takeLanes.lanes.push(laterLane);
        });
        const held = undoHistoryStore.value?.past[0];
        if (
            held?.kind !== 'action' ||
            held.inverseAction?.type !== 'restoreClipSplitState' ||
            held.redoAction?.type !== 'restoreClipSplitState'
        ) {
            throw new Error('Expected genuine saved paired split capture');
        }
        const inverseCapture = held.inverseAction.payload.retiredTakeLanes;
        const redoCapture = held.redoAction.payload.retiredTakeLanes;
        const previousValue = structuredClone(inverseCapture);
        expect(inverseCapture).toBe(redoCapture);
        expect(inverseCapture).toEqual([]);
        const current = getCrdtDoc<PeerProject>('root');
        if (!current) {
            throw new Error('Expected saved split root');
        }
        const foreignSnapshot = Automerge.change(Automerge.clone(current), (project) => {
            project.tracks.tracks[0]!.name = 'Peer published split root';
        });
        let replaced = false;
        const unsubscribe = subscribeToCrdtChanges((docId) => {
            if (docId !== 'root' || replaced) {
                return;
            }
            replaced = true;
            unsubscribe();
            replaceCrdtDocInLineage({ id: 'root', doc: foreignSnapshot });
        });
        try {
            expect((await undo()).headConsumed).toBe(true);
        } finally {
            unsubscribe();
        }
        expect(replaced).toBe(true);
        expect(getCrdtDoc('root')).toEqual(foreignSnapshot);
        expect(held.inverseAction.payload.retiredTakeLanes).toBe(inverseCapture);
        expect(held.redoAction.payload.retiredTakeLanes).toBe(redoCapture);
        expect(inverseCapture).toEqual(previousValue);
        expect(clipOnTrack(TRACK_ID, 'listener-right')).toBeDefined();
        expect(takeLaneStore.value?.lanes).toEqual([laterLane]);
        expectValidProject();
    });

    it.each(['ordinary', 'ambiguous'] as const)(
        'keeps a saved remove inverse after a listener publishes another root terminal=%s',
        async (terminal) => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' });
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );
            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
            );
            reloadSavedProject();
            const laterTake = { ...createTake('clip-a', 'Later peer take', 0, 4), selected: true };
            const laterLane = {
                ...createTakeLane(TRACK_ID),
                id: 'listener-remove-lane',
                takes: [laterTake],
                activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: laterTake.id }],
            };
            syncPeerProject((project) => {
                project.takeLanes.lanes.push(laterLane);
            });
            const held = undoHistoryStore.value?.future[0];
            if (held?.kind !== 'action' || held.inverseAction?.type !== 'restoreClip') {
                throw new Error('Expected genuine saved removal inverse');
            }
            const heldInverse = held.inverseAction;
            const previousValue = structuredClone(heldInverse);
            const retiredCapture = heldInverse.payload.retiredTakeLanes;
            const current = getCrdtDoc<PeerProject>('root');
            if (!current) {
                throw new Error('Expected restored root with later take');
            }
            const foreignSnapshot = Automerge.change(Automerge.clone(current), (project) => {
                project.tracks.tracks[0]!.name = 'Peer published removal root';
            });
            let replaced = false;
            const unsubscribe = subscribeToCrdtChanges((docId) => {
                if (docId !== 'root' || replaced) {
                    return;
                }
                replaced = true;
                unsubscribe();
                replaceCrdtDocInLineage({ id: 'root', doc: foreignSnapshot });
            });
            if (terminal === 'ambiguous') {
                let throwAfterPublication = true;
                configureAutomergeStoragePort({
                    getDoc: (docId) => getCrdtDoc<Record<string, unknown>>(docId),
                    getDocHeads: (docId) => Automerge.getHeads(getCrdtDoc(docId)!),
                    getSemanticMessage: () => undefined,
                    hasDoc: (docId) => getCrdtDoc(docId) !== undefined,
                    mutateDoc: ({ docId, changeFn, message, changedKeys, snapshotTransaction }) => {
                        mutateCrdtDoc({ id: docId, changeFn, message, localSlots: changedKeys, snapshotTransaction });
                        if (throwAfterPublication) {
                            throwAfterPublication = false;
                            throw new Error('Controlled failure after own remove publication');
                        }
                    },
                });
            }
            try {
                if (terminal === 'ambiguous') {
                    await expect(redo()).rejects.toSatisfy(isAppActionCommittedError);
                } else {
                    await redo();
                }
            } finally {
                unsubscribe();
                registerCrdtStorageRuntime();
            }
            expect(replaced).toBe(true);
            expect(getCrdtDoc('root')).toEqual(foreignSnapshot);
            expect(held.inverseAction).toBe(heldInverse);
            expect(held.inverseAction).toEqual(previousValue);
            expect(held.inverseAction.payload.retiredTakeLanes).toBe(retiredCapture);
            expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeDefined();
            expect(takeLaneStore.value?.lanes).toEqual([laterLane]);
            expect(undoHistoryStore.value?.future).toEqual([]);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expectValidProject();
        }
    );

    it.each([false, true])(
        'restores a saved middle clip in its exact slot and retains peer material=%s',
        async (withPeer) => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
            const left = createClipFixture('clip-a', 0, 4);
            const middle = { ...createClipFixture('clip-b', 4, 8), gain: 0.75, fadeInBeats: 0.25 };
            const right = createClipFixture('clip-c', 8, 12);
            trackStore.set({
                tracks: [dummyTrack({ id: TRACK_ID, kind: 'midi', clips: [left, middle, right] })],
                selectedTrackId: null,
                ghostClips: [],
            });
            midiStore.set({
                probabilitySeed: 1,
                notesByClipId: {
                    'clip-b': [{ id: 'middle-note', pitch: 60, startBeat: 0, duration: 4, velocity: 90 }],
                },
                ccByClipId: { 'clip-b': [{ id: 'middle-cc', controller: 1, value: 64, beat: 1, channel: 0 }] },
                pitchBendByClipId: { 'clip-b': [{ id: 'middle-bend', value: 256, beat: 2, channel: 0 }] },
            });
            flushAutomergeStorageWrites();
            projectCrdtToStores();
            const before = ownerProjections();
            await executeAppAction({ type: 'removeClip', payload: { clipId: middle.id } }, { source: 'manual' });
            await vi.waitFor(() => expect(persistedInverse().payload.clipIndex).toBe(1));
            reloadSavedProject();
            const expected = structuredClone(before);
            if (withPeer) {
                const peer = { ...createClipFixture('peer-clip', 20, 24), gain: 0.3 };
                syncPeerProject((project) => project.tracks.tracks[0]!.clips.splice(1, 0, peer));
                expected.tracks!.tracks[0]!.clips.splice(2, 0, peer);
            }
            const removed = ownerProjections();
            for (let cycle = 0; cycle < 2; cycle += 1) {
                expect((await undo()).headConsumed).toBe(true);
                expect(ownerProjections()).toEqual(expected);
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
                );
                reloadSavedProject();
                expect(ownerProjections()).toEqual(expected);
                await redo();
                expect(ownerProjections()).toEqual(removed);
                await vi.waitFor(() => expect(persistedInverse().payload.clipIndex).toBe(1));
                reloadSavedProject();
                expect(ownerProjections()).toEqual(removed);
            }
        }
    );

    it('keeps legacy persisted removal entries without a clip slot or retired takes replayable', async () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        trackStore.set({
            ...trackStore.value!,
            tracks: [
                ...trackStore.value!.tracks,
                dummyTrack({
                    id: 'other-track',
                    kind: 'midi',
                    clips: [{ ...createClipFixture('other-clip', 8, 12), trackId: 'other-track' }],
                }),
            ],
        });
        flushAutomergeStorageWrites();
        await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' });
        await vi.waitFor(() => expect(persistedInverse().payload.clipIndex).toBe(0));
        const removedRaw = structuredClone(getCrdtDoc('root'));
        const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        const entries = saved.past as {
            action: unknown;
            redoAction?: unknown;
            inverseAction: { payload: Record<string, unknown> };
        }[];
        expect(entries[0]!.inverseAction.payload.retiredTakeLanes).toEqual([]);
        delete entries[0]!.inverseAction.payload.clipIndex;
        delete entries[0]!.inverseAction.payload.clipOrder;
        delete entries[0]!.inverseAction.payload.retiredTakeLanes;
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
        reloadSavedProject();
        expect(getCrdtDoc('root')).toEqual(removedRaw);
        const removedOwners = ownerProjections();
        const entry = undoHistoryStore.value?.past[0];
        if (entry?.kind !== 'action' || entry.inverseAction?.type !== 'restoreClip') {
            throw new Error('Expected a hydrated legacy restore capture');
        }
        expect(Object.hasOwn(entry.inverseAction.payload, 'retiredTakeLanes')).toBe(true);
        expect(entry.inverseAction.payload.retiredTakeLanes).toEqual([]);
        expect(entry.action).toEqual(entries[0]!.action);
        expect(entry.redoAction).toEqual(entries[0]!.redoAction);
        for (const ripplePlan of [entry.inverseAction.payload.ripplePlan, null]) {
            const legacy = structuredClone(entry.inverseAction);
            legacy.payload.ripplePlan = ripplePlan;
            expect(
                projectClipReplayPrefix([legacy])?.clips.map((owner) => [owner.owningTrackId, owner.clip.id])
            ).toEqual([
                [TRACK_ID, 'clip-b'],
                [TRACK_ID, 'clip-a'],
                ['other-track', 'other-clip'],
            ]);
        }
        expect((await undo()).headConsumed).toBe(true);
        expect(trackStore.value?.tracks[0]?.clips.map((clip) => clip.id)).toEqual(['clip-b', 'clip-a']);
        expect(trackStore.value?.tracks[1]?.clips.map((clip) => clip.id)).toEqual(['other-clip']);
        expect(getCrdtDoc<PeerProject>('root')?.tracks.tracks).toEqual(trackStore.value?.tracks);
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect(undoHistoryStore.value?.future).toHaveLength(1);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
        );
        reloadSavedProject();
        expect(undoHistoryStore.value?.future).toHaveLength(1);
        await redo();
        expect(getCrdtDoc('root')).toEqual(removedRaw);
        expect(ownerProjections()).toEqual(removedOwners);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(undoHistoryStore.value?.future).toEqual([]);
    });

    it.each([
        { name: 'null', capture: null },
        { name: 'object', capture: {} },
        { name: 'malformed array', capture: [{}] },
    ])('rejects a present $name take-retirement capture during legacy hydration', async ({ capture }) => {
        await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' });
        await vi.waitFor(() => expect(persistedInverse().payload.retiredTakeLanes).toEqual([]));
        const before = structuredClone(getCrdtDoc('root'));
        const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        const entries = saved.past as { inverseAction: { payload: Record<string, unknown> } }[];
        entries[0]!.inverseAction.payload.retiredTakeLanes = capture;
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
        reloadSavedProject();
        expect(getCrdtDoc('root')).toEqual(before);
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect(undoHistoryStore.value?.future).toEqual([]);
        await expectReplayRefused('undo');
    });

    it('projects a restored clip into an empty owner track between its adjacent tracks', async () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        trackStore.set({
            tracks: [
                dummyTrack({
                    id: 'before-track',
                    kind: 'midi',
                    clips: [{ ...createClipFixture('before-clip', 0, 4), trackId: 'before-track' }],
                }),
                dummyTrack({ id: TRACK_ID, kind: 'midi', clips: [createClipFixture('clip-a', 4, 8)] }),
                dummyTrack({
                    id: 'after-track',
                    kind: 'midi',
                    clips: [{ ...createClipFixture('after-clip', 8, 12), trackId: 'after-track' }],
                }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
        await executeAppAction(
            { type: 'removeClip', payload: { clipId: 'clip-a', ripple: false } },
            { source: 'manual' }
        );
        const entry = undoHistoryStore.value?.past[0];
        if (entry?.kind !== 'action' || entry.inverseAction?.type !== 'restoreClip') {
            throw new Error('Expected a real empty-owner restore capture');
        }
        expect(
            projectClipReplayPrefix([entry.inverseAction])?.clips.map((owner) => [owner.owningTrackId, owner.clip.id])
        ).toEqual([
            ['before-track', 'before-clip'],
            [TRACK_ID, 'clip-a'],
            ['after-track', 'after-clip'],
        ]);
    });

    it.each(['clip-a', 'clip-b'] as const)(
        'replays a saved grouped split and removal of %s in exact track order for two cycles',
        async (removedId) => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            trackStore.set({ ...trackStore.value!, selectedTrackId: null });
            expectValidProject();
            const original = ownerProjections();
            const originalRaw = structuredClone(getCrdtDoc('root'));
            const group = { source: 'manual' as const, groupId: `split-remove-${removedId}` };
            await executeAppAction(
                { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2, rightClipId: 'clip-right' } },
                group
            );
            await executeAppAction({ type: 'removeClip', payload: { clipId: removedId, ripple: false } }, group);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
            );
            const splitOrder = removedId === 'clip-a' ? ['clip-b', 'clip-right'] : ['clip-a', 'clip-right'];
            expect(trackStore.value?.tracks[0]?.clips.map((clip) => clip.id)).toEqual(splitOrder);
            const forward = ownerProjections();
            const forwardRaw = structuredClone(getCrdtDoc('root'));
            reloadSavedProject();
            expectValidProject();
            for (let cycle = 0; cycle < 2; cycle += 1) {
                expect((await undo()).headConsumed).toBe(true);
                expect(trackStore.value?.tracks[0]?.clips.map((clip) => clip.id)).toEqual(['clip-a', 'clip-b']);
                expect(ownerProjections()).toEqual(original);
                expect(getCrdtDoc('root')).toEqual(originalRaw);
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(2)
                );
                reloadSavedProject();
                expectValidProject();
                await redo();
                expect(trackStore.value?.tracks[0]?.clips.map((clip) => clip.id)).toEqual(splitOrder);
                expect(ownerProjections()).toEqual(forward);
                expect(getCrdtDoc('root')).toEqual(forwardRaw);
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
                );
                reloadSavedProject();
                expectValidProject();
            }
        }
    );

    it.each([false, true])(
        'saved grouped remove then split retains its sole re-keyed take and late-right material=%s',
        async (withLateRight) => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: true });
            const removed = {
                ...createClipFixture('clip-a', 0, 2),
                type: 'audio' as const,
                audioBufferId: 'source-buffer',
            };
            const source = {
                ...createClipFixture('clip-b', 2, 6),
                type: 'audio' as const,
                audioBufferId: 'source-buffer',
                audioOffsetBeats: 4,
            };
            const peerClip = { ...createClipFixture('peer-clip', 16, 20), trackId: 'peer-track' };
            trackStore.set({
                tracks: [
                    dummyTrack({ id: TRACK_ID, kind: 'audio', clips: [removed, source] }),
                    dummyTrack({ id: 'peer-track', kind: 'midi', clips: [peerClip] }),
                ],
                selectedTrackId: null,
                ghostClips: [],
            });
            const leftTake = { ...createTake(removed.id, 'Left source', 0, 2), id: 'left-source-take' };
            const rightTake = {
                ...createTake(source.id, 'Right source', 2, 6, 1.25),
                id: 'right-source-take',
                passAnchorSeconds: -0.5,
                passDepthSeconds: 2,
            };
            const peerTake = { ...createTake(peerClip.id, 'Peer source', 16, 20, 3), id: 'peer-take', selected: true };
            const peerLane = {
                ...createTakeLane('peer-track'),
                id: 'peer-lane',
                takes: [peerTake],
                activeCompRegions: [{ startBeat: 17, endBeat: 19, takeId: peerTake.id }],
            };
            takeLaneStore.set({
                lanes: [
                    {
                        ...createTakeLane(TRACK_ID),
                        id: 'sole-rekey-lane',
                        takes: [leftTake, rightTake],
                        activeCompRegions: [{ startBeat: 0, endBeat: 2, takeId: leftTake.id }],
                    },
                    peerLane,
                ],
            });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            const before = ownerProjections();
            const group = { source: 'manual' as const, groupId: 'sole-rekey-group' };
            await executeAppAction({ type: 'removeClip', payload: { clipId: removed.id } }, group);
            await executeAppAction(
                { type: 'splitClip', payload: { clipId: source.id, beat: 2, rightClipId: 'split-right' } },
                group
            );
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
            );
            expect(takeLaneStore.value?.lanes.find((lane) => lane.id === 'sole-rekey-lane')?.takes).toEqual([
                {
                    ...rightTake,
                    clipId: 'split-right',
                    endBeat: 4,
                    passOriginBeat: 0,
                    passOriginSourceSeconds: 2,
                },
            ]);
            const expectRightPhysicalSource = () => {
                const take = takeLaneStore.value?.lanes
                    .find((lane) => lane.id === 'sole-rekey-lane')
                    ?.takes.find((take) => take.id === rightTake.id);
                const clip = clipOnTrack(TRACK_ID, 'split-right');
                if (!take || !clip) {
                    throw new Error('Expected the surviving right take and its owner clip');
                }
                const physical = resolveAudioTakeSource(take, clip, {
                    secondsAtBeat: (beat) => beat / 2,
                    beatAtSeconds: (seconds) => seconds * 2,
                    tempoAtBeat: () => 120,
                });
                if (!physical || 'status' in physical) {
                    throw new Error('Expected the captured placed pass to resolve its physical source');
                }
                // At 120 BPM the original four-beat media entry is 2s. Ripple
                // moves its origin to beat 0; the pass begins at -2.5s, so its
                // 2s depth reads source 5.5s–6.5s over the right fragment [2, 4).
                expect(physical.offsetSecondsAt(2)).toBe(5.5);
                expect(physical.offsetSecondsAt(4)).toBe(6.5);
            };
            expectRightPhysicalSource();
            const late = {
                ...createTake('split-right', 'Late right pass', 2, 4, 0.5),
                id: 'late-right-take',
                selected: true,
                passAnchorSeconds: 1,
                passDepthSeconds: 1,
            };
            if (withLateRight) {
                syncPeerProject((project) => {
                    const lane = project.takeLanes.lanes.find((row) => row.id === 'sole-rekey-lane')!;
                    lane.takes.push(late);
                    lane.activeCompRegions.push({ startBeat: 2.25, endBeat: 3.5, takeId: late.id });
                });
            }
            const forward = ownerProjections();
            // A new browser document resets this UI preference; replay must not.
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
            reloadSavedProject();
            expect(ownerProjections()).toEqual(forward);
            for (let cycle = 0; cycle < 2; cycle += 1) {
                expect((await undo()).headConsumed).toBe(true);
                expect(ownerProjections()).toEqual(before);
                expect(takeLaneStore.value?.lanes.find((lane) => lane.id === peerLane.id)).toEqual(peerLane);
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(2)
                );
                const future = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future as {
                    action: AppAction;
                    inverseAction: { payload: { retiredTakeLanes: { retiredTakeIds?: string[] }[] } };
                }[];
                const capture = future.find((entry) => entry.action.type === 'splitClip')!.inverseAction.payload
                    .retiredTakeLanes;
                expect(capture.flatMap((lane) => lane.retiredTakeIds ?? [])).toEqual(withLateRight ? [late.id] : []);
                reloadSavedProject();
                expect(ownerProjections()).toEqual(before);
                await redo();
                expect(undoHistoryStore.value?.future).toHaveLength(0);
                expect(ownerProjections()).toEqual(forward);
                const liveClipIds = new Set(
                    trackStore.value!.tracks.flatMap((track) => track.clips.map((clip) => clip.id))
                );
                const takes = takeLaneStore.value!.lanes.flatMap((lane) => lane.takes);
                expect(new Set(takes.map((take) => take.id)).size).toBe(takes.length);
                expect(takes.every((take) => liveClipIds.has(take.clipId))).toBe(true);
                expectRightPhysicalSource();
                expect(takeLaneStore.value?.lanes.find((lane) => lane.id === peerLane.id)).toEqual(peerLane);
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
                );
                reloadSavedProject();
                expect(ownerProjections()).toEqual(forward);
                expectRightPhysicalSource();
            }
        }
    );

    it.each([false, true])(
        'saved removal retains ripple=%s with the opposite reloaded workspace mode',
        async (ripple) => {
            setActionHistoryMetadataPort({
                record: recordActionHistoryEntry,
                recordBatch: recordActionHistoryEntries,
                markReverted: markActionHistoryEntryReverted,
                clear: clearActionHistory,
            });
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: ripple });
            const peerClip = { ...createClipFixture('peer-mode-clip', 20, 24), trackId: 'peer-mode-track' };
            trackStore.set({
                ...trackStore.value!,
                selectedTrackId: null,
                tracks: [
                    ...trackStore.value!.tracks,
                    dummyTrack({ id: 'peer-mode-track', clips: [peerClip], kind: 'midi' }),
                ],
            });
            const take = { ...createTake('clip-a', 'Removed pass', 0, 4, 0.25), id: 'mode-take', selected: true };
            const peerTake = {
                ...createTake(peerClip.id, 'Peer pass', 20, 24, 1),
                id: 'peer-mode-take',
                selected: true,
            };
            const peerLane = {
                ...createTakeLane(peerClip.trackId),
                id: 'peer-mode-lane',
                takes: [peerTake],
                activeCompRegions: [{ startBeat: 21, endBeat: 23, takeId: peerTake.id }],
            };
            takeLaneStore.set({
                lanes: [
                    {
                        ...createTakeLane(TRACK_ID),
                        id: 'mode-lane',
                        takes: [take],
                        activeCompRegions: [{ startBeat: 1, endBeat: 3, takeId: take.id }],
                    },
                    peerLane,
                ],
            });
            midiStore.set({
                probabilitySeed: 42,
                notesByClipId: {
                    'clip-a': [{ id: 'mode-note', pitch: 60, startBeat: 0.5, duration: 3, velocity: 90 }],
                    [peerClip.id]: [{ id: 'peer-mode-note', pitch: 72, startBeat: 1, duration: 2, velocity: 80 }],
                },
                ccByClipId: { 'clip-a': [{ id: 'mode-cc', controller: 64, value: 127, beat: 2, channel: 1 }] },
                pitchBendByClipId: { 'clip-a': [{ id: 'mode-bend', value: 123, beat: 1, channel: 1 }] },
            });
            const shifted = automationLane('mode-shifted', 'clip-b');
            shifted.points = [{ id: 'mode-point', beat: 5, value: 0.4, curve: 'linear', tension: 0 }];
            automationStore.set({
                lanes: [
                    shifted,
                    { ...automationLane('mode-peer', peerClip.id), trackId: peerClip.trackId },
                    // Existing removal replay appends restored automation lanes.
                    automationLane('mode-removed', 'clip-a'),
                ],
            });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            const before = ownerProjections();
            // Change the UI preference while the real dispatcher is held at
            // snapshot admission. The committed producer must choose the new mode.
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: !ripple });
            let admit!: () => void;
            let entered!: () => void;
            const admission = new Promise<void>((resolve) => {
                admit = resolve;
            });
            const waiting = new Promise<void>((resolve) => {
                entered = resolve;
            });
            configureAutomergeStoragePort({
                getDoc: (docId) => getCrdtDoc<Record<string, unknown>>(docId),
                getDocHeads: (docId) => Automerge.getHeads(getCrdtDoc(docId)!),
                getSemanticMessage: () => undefined,
                hasDoc: (docId) => getCrdtDoc(docId) !== undefined,
                mutateDoc: ({ docId, changeFn, message, changedKeys, snapshotTransaction }) => {
                    mutateCrdtDoc({ id: docId, changeFn, message, localSlots: changedKeys, snapshotTransaction });
                },
                waitForSnapshotTransaction: () => {
                    entered();
                    return admission;
                },
            });
            const dispatch = executeAppAction(
                { type: 'removeClip', payload: { clipId: 'clip-a' } },
                { source: 'manual' }
            );
            await waiting;
            expect(ownerProjections()).toEqual(before);
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: ripple });
            admit();
            await dispatch;
            registerCrdtStorageRuntime();
            expect(clipOnTrack(TRACK_ID, 'clip-b')).toMatchObject({
                startBeat: ripple ? 0 : 4,
                endBeat: ripple ? 4 : 8,
            });
            const forward = ownerProjections();
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );
            const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
            expect((saved.past as { redoAction: AppAction }[])[0]!.redoAction).toEqual({
                type: 'removeClip',
                payload: { clipId: 'clip-a', ripple },
            });
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: !ripple });
            reloadSavedProject();
            for (let cycle = 0; cycle < 2; cycle += 1) {
                expect((await undo()).headConsumed).toBe(true);
                expect(ownerProjections()).toEqual(before);
                expect(timelineEditingStore.value?.rippleEditing).toBe(!ripple);
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
                );
                reloadSavedProject();
                await redo();
                expect(undoHistoryStore.value?.future).toHaveLength(0);
                expect(ownerProjections()).toEqual(forward);
                expect(takeLaneStore.value?.lanes.find((lane) => lane.id === peerLane.id)).toEqual(peerLane);
                expect(timelineEditingStore.value?.rippleEditing).toBe(!ripple);
                reloadSavedProject();
            }
        }
    );

    it.each(['absent redo', 'absent choice'] as const)('retains legacy removal replay with %s', async (legacy) => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' });
        const forward = ownerProjections();
        expect((await undo()).headConsumed).toBe(true);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
        );
        const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        const entry = (
            saved.future as { redoAction?: { payload: { ripple?: boolean } }; redoActionOperationVersion?: number }[]
        )[0]!;
        if (legacy === 'absent redo') {
            delete entry.redoAction;
            delete entry.redoActionOperationVersion;
        } else {
            delete entry.redoAction!.payload.ripple;
        }
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
        hydrateProductionContracts();
        expect(undoHistoryStore.value?.future).toHaveLength(1);
        await redo();
        expect(undoHistoryStore.value?.future).toHaveLength(0);
        expect(ownerProjections()).toEqual(forward);
    });

    it.each([
        { name: 'forward mode', leg: 'action', key: 'ripple', value: 'true' },
        { name: 'redo mode null', leg: 'redoAction', key: 'ripple', value: null },
        { name: 'redo mode number', leg: 'redoAction', key: 'ripple', value: 1 },
        { name: 'foreign redo target', leg: 'redoAction', key: 'clipId', value: 'clip-b' },
        { name: 'extra redo argument', leg: 'redoAction', key: 'unknown', value: true },
        { name: 'explicit true forward false redo', leg: 'redoAction', key: 'ripple', value: false, forward: true },
        { name: 'explicit false forward true redo', leg: 'redoAction', key: 'ripple', value: true, forward: false },
    ])('rejects saved removal $name before hydration and replay writes', async ({ leg, key, value, forward }) => {
        await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' });
        expect((await undo()).headConsumed).toBe(true);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
        );
        const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        const entries = saved.future as Record<string, { payload: Record<string, unknown> }>[];
        entries[0]![leg]!.payload[key] = value;
        if (forward !== undefined) {
            entries[0]!.action!.payload.ripple = forward;
        }
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
        const raw = structuredClone(getCrdtDoc('root'));
        const owners = ownerProjections();
        const heads = Automerge.getHeads(getCrdtDoc('root')!);
        hydrateProductionContracts();
        expect(undoHistoryStore.value?.future).toEqual([]);
        const hydratedHistory = structuredClone(undoHistoryStore.value);
        await redo();
        expect(undoHistoryStore.value).toEqual(hydratedHistory);
        expect(getCrdtDoc('root')).toEqual(raw);
        expect(ownerProjections()).toEqual(owners);
        expect(Automerge.getHeads(getCrdtDoc('root')!)).toEqual(heads);
    });

    it('replays a saved grouped ripple removal then split repeatedly', async () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: true });
        const removedLane = automationLane('remove-split-a', 'clip-a');
        const shiftedLane = automationLane('remove-split-b', 'clip-b');
        shiftedLane.points = [{ id: 'remove-split-point', beat: 6.5, value: 0.75, curve: 'linear', tension: 0 }];
        automationStore.set({ lanes: [removedLane, shiftedLane] });
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: {
                'clip-b': [{ id: 'remove-split-note', pitch: 60, startBeat: 0, duration: 4, velocity: 90 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        trackStore.set({ ...trackStore.value!, selectedTrackId: null });
        flushAutomergeStorageWrites();
        await executeAppAction(
            { type: 'removeClip', payload: { clipId: 'clip-a' } },
            { source: 'manual', groupId: 'fresh-remove-split' }
        );
        expect(clipOnTrack(TRACK_ID, 'clip-b')).toMatchObject({ startBeat: 0, endBeat: 4 });
        await executeAppAction(
            { type: 'splitClip', payload: { clipId: 'clip-b', beat: 2, rightClipId: 'fresh-right' } },
            { source: 'manual', groupId: 'fresh-remove-split' }
        );
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
        );
        const forwardOwners = ownerProjections();
        reloadSavedProject();
        expect(undoHistoryStore.value?.past).toHaveLength(2);
        for (let cycle = 0; cycle < 2; cycle += 1) {
            expect((await undo()).headConsumed).toBe(true);
            expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ startBeat: 0, endBeat: 4 });
            expect(clipOnTrack(TRACK_ID, 'clip-b')).toMatchObject({ startBeat: 4, endBeat: 8 });
            expect(clipOnTrack(TRACK_ID, 'fresh-right')).toBeUndefined();
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(2)
            );
            reloadSavedProject();
            await redo();
            expect(undoHistoryStore.value?.future).toHaveLength(0);
            expect(undoHistoryStore.value?.past).toHaveLength(2);
            expect(ownerProjections()).toEqual(forwardOwners);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
            );
            reloadSavedProject();
        }
    });

    it('atomic ripple repair: captures adjacent removals at their actual prefix and replays every owner', async () => {
        const firstLane = automationLane('atomic-a', 'clip-a');
        firstLane.points[0]!.beat = 1;
        const secondLane = automationLane('atomic-b', 'clip-b');
        secondLane.points[0]!.beat = 5;
        automationStore.set({ lanes: [firstLane, secondLane] });
        for (const clipId of ['clip-a', 'clip-b']) {
            setEnvelope(clipId, {
                clipId,
                enabled: true,
                points: [{ id: 'clip-local-gain', beatOffset: 1, gainDb: -3 }],
            });
            setWarpState(clipId, {
                enabled: true,
                stretchMode: 'repitch',
                originalTempo: 120,
                markers: [{ id: `warp-${clipId}`, originalBeat: 1, warpedBeat: 1.5 }],
            });
        }
        const firstTake = createTake('clip-a', 'First pass', 0, 4);
        const secondTake = createTake('clip-b', 'Second pass', 4, 8);
        takeLaneStore.set({
            lanes: [
                {
                    ...createTakeLane(TRACK_ID),
                    id: 'atomic-take-lane',
                    takes: [firstTake, secondTake],
                    activeCompRegions: [
                        { startBeat: 0, endBeat: 4, takeId: firstTake.id },
                        { startBeat: 4, endBeat: 8, takeId: secondTake.id },
                    ],
                },
            ],
        });
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: {
                'clip-a': [{ id: 'atomic-note-a', pitch: 60, startBeat: 0, duration: 1, velocity: 90 }],
                'clip-b': [{ id: 'atomic-note-b', pitch: 72, startBeat: 0, duration: 1, velocity: 80 }],
            },
            ccByClipId: {
                'clip-a': [{ id: 'atomic-cc-a', controller: 64, value: 127, beat: 1, channel: 1 }],
                'clip-b': [{ id: 'atomic-cc-b', controller: 1, value: 64, beat: 1, channel: 2 }],
            },
            pitchBendByClipId: {
                'clip-a': [{ id: 'atomic-pb-a', value: 200, beat: 1, channel: 1 }],
                'clip-b': [{ id: 'atomic-pb-b', value: -200, beat: 1, channel: 2 }],
            },
        });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        const originalOwners = ownerProjections();
        expect(originalOwners.gain!.envelopes['clip-a']).toBeDefined();
        expect(originalOwners.gain!.envelopes['clip-b']).toBeDefined();
        const result = await executeAppActionBatch(
            [
                { type: 'removeClip', payload: { clipId: 'clip-a' } },
                { type: 'removeClip', payload: { clipId: 'clip-b' } },
            ],
            { source: 'manual', groupId: 'atomic-ripple-repair' }
        );
        expect(result.status).toBe('committed');
        expect(trackStore.value!.tracks[0]!.clips).toEqual([]);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
        );
        expect(persistedInverse(0).payload.ripplePlan).toMatchObject({
            shiftedClips: [{ clipId: 'clip-b', origStartBeat: 4, origEndBeat: 8, automationDelta: -4 }],
        });
        // The second removal actually sees clip-b and its automation at beat 0,
        // and a shared take lane from which the first pass has already retired.
        expect.soft(persistedInverse(1).payload.clipSnapshot).toMatchObject({ startBeat: 0, endBeat: 4 });
        expect.soft(persistedInverse(1).payload.ripplePlan).toMatchObject({
            clipAutomationLanes: [{ id: 'atomic-b', points: [{ beat: 1 }] }],
        });
        expect
            .soft(persistedInverse(1).payload.retiredTakeLanes)
            .toMatchObject([{ lane: { takes: [{ id: secondTake.id }] }, retiredTakeIds: [secondTake.id] }]);
        const removedRaw = structuredClone(getCrdtDoc('root'));
        reloadSavedProject();
        const removedOwners = ownerProjections();
        for (let cycle = 0; cycle < 2; cycle += 1) {
            expect((await undo()).headConsumed).toBe(true);
            const restoredOwners = ownerProjections();
            expect(restoredOwners.tracks!.tracks[0]!.clips).toEqual(
                expect.arrayContaining(originalOwners.tracks!.tracks[0]!.clips)
            );
            expect(restoredOwners.tracks!.tracks[0]!.clips).toHaveLength(2);
            // Restore appends lanes in inverse order; each identified lane's
            // complete material, including its point order, must be exact.
            expect(restoredOwners.automation!.lanes).toHaveLength(originalOwners.automation!.lanes.length);
            for (const lane of originalOwners.automation!.lanes) {
                expect(restoredOwners.automation!.lanes.find((restored) => restored.id === lane.id)).toEqual(lane);
            }
            expect({ ...restoredOwners, tracks: undefined, automation: undefined }).toEqual({
                ...originalOwners,
                tracks: undefined,
                automation: undefined,
            });
            const raw = getCrdtDoc<PeerProject>('root')!;
            expect(raw.tracks.tracks[0]!.clips).toEqual(restoredOwners.tracks!.tracks[0]!.clips);
            expect(raw.midi).toEqual(restoredOwners.midi);
            expect(raw.automation).toEqual(restoredOwners.automation);
            expect(raw.takeLanes).toEqual(restoredOwners.takes);
            expect(raw.gainEnvelopes).toEqual(restoredOwners.gain);
            expect(raw.warpStates).toEqual(restoredOwners.warp);
            expect(
                captureAgentProjectInspectionState({ projectDocument: raw, targetIds: [] }).projectInvariantsValid
            ).toBe(true);
            expect(undoHistoryStore.value!.past).toHaveLength(0);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(2)
            );
            reloadSavedProject();
            await redo();
            expect(getCrdtDoc('root')).toEqual(removedRaw);
            expect(ownerProjections()).toEqual(removedOwners);
            expect(undoHistoryStore.value!.past).toHaveLength(2);
            expect(undoHistoryStore.value!.future).toHaveLength(0);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
            );
            reloadSavedProject();
        }
    });

    describe.each([false, true])('MIDI identity repair grouped=%s', (grouped) => {
        async function persistMidiRemoval(): Promise<void> {
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
            const otherTrack = createTrack({ id: 'identity-track', name: 'Identity track', kind: 'midi' });
            otherTrack.clips = [{ ...createClipFixture('clip-c', 8, 12), trackId: otherTrack.id }];
            trackStore.set({ ...trackStore.value!, tracks: [...trackStore.value!.tracks, otherTrack] });
            midiStore.set({
                probabilitySeed: 1,
                notesByClipId: {
                    'clip-a': [{ id: 'captured-note', pitch: 60, startBeat: 0, duration: 1, velocity: 90 }],
                },
                ccByClipId: { 'clip-a': [{ id: 'captured-cc', controller: 64, value: 127, beat: 1, channel: 1 }] },
                pitchBendByClipId: { 'clip-a': [{ id: 'captured-pb', value: 200, beat: 1, channel: 1 }] },
            });
            setEnvelope('clip-b', { clipId: 'clip-b', enabled: true, points: [] });
            flushAutomergeStorageWrites();
            const actions = [{ type: 'removeClip' as const, payload: { clipId: 'clip-a' } }];
            if (grouped) {
                actions.push({ type: 'removeClip', payload: { clipId: 'clip-c' } });
                expect(
                    (await executeAppActionBatch(actions, { source: 'manual', groupId: 'midi-identity-repair' })).status
                ).toBe('committed');
            } else {
                await executeAppAction(actions[0]!, { source: 'manual' });
            }
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(
                    grouped ? 2 : 1
                )
            );
            reloadSavedProject();
        }

        describe.each(['note', 'cc', 'pb'] as const)('peer %s row', (row) => {
            it.each(['captured-note', 'captured-cc', 'captured-pb'])(
                'refuses reuse of %s before any replay write',
                async (id) => {
                    await persistMidiRemoval();
                    syncPeerProject((project) => {
                        project.midi.notesByClipId['clip-b'] =
                            row === 'note' ? [{ id, pitch: 72, startBeat: 0, duration: 1, velocity: 80 }] : [];
                        project.midi.ccByClipId['clip-b'] =
                            row === 'cc' ? [{ id, controller: 1, value: 64, beat: 1, channel: 2 }] : [];
                        project.midi.pitchBendByClipId['clip-b'] =
                            row === 'pb' ? [{ id, value: -200, beat: 1, channel: 2 }] : [];
                    });
                    expect(
                        captureAgentProjectInspectionState({ projectDocument: getCrdtDoc('root')!, targetIds: [] })
                            .projectInvariantsValid
                    ).toBe(true);
                    await expectReplayRefused('undo');
                    expect(
                        captureAgentProjectInspectionState({ projectDocument: getCrdtDoc('root')!, targetIds: [] })
                            .projectInvariantsValid
                    ).toBe(true);
                }
            );
        });

        it('preserves unrelated peer rows and clip-local gain identities through saved Undo and Redo', async () => {
            await persistMidiRemoval();
            syncPeerProject((project) => {
                project.midi.notesByClipId['clip-b'] = [
                    { id: 'peer-note', pitch: 72, startBeat: 0, duration: 1, velocity: 80 },
                ];
                project.midi.ccByClipId['clip-b'] = [{ id: 'peer-cc', controller: 1, value: 64, beat: 1, channel: 2 }];
                project.midi.pitchBendByClipId['clip-b'] = [{ id: 'peer-pb', value: -200, beat: 1, channel: 2 }];
                project.gainEnvelopes.envelopes['clip-b'] = {
                    clipId: 'clip-b',
                    enabled: true,
                    points: [{ id: 'captured-note', beatOffset: 1, gainDb: -3 }],
                };
            });
            const peerOwners = ownerProjections();
            expect(
                captureAgentProjectInspectionState({ projectDocument: getCrdtDoc('root')!, targetIds: [] })
                    .projectInvariantsValid
            ).toBe(true);
            expect((await undo()).headConsumed).toBe(true);
            expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeDefined();
            expect(midiStore.value!.notesByClipId['clip-a']![0]!.id).toBe('captured-note');
            expect(midiStore.value!.ccByClipId['clip-a']![0]!.id).toBe('captured-cc');
            expect(midiStore.value!.pitchBendByClipId['clip-a']![0]!.id).toBe('captured-pb');
            expect(
                captureAgentProjectInspectionState({ projectDocument: getCrdtDoc('root')!, targetIds: [] })
                    .projectInvariantsValid
            ).toBe(true);
            for (const slot of ['notesByClipId', 'ccByClipId', 'pitchBendByClipId'] as const) {
                expect(midiStore.value![slot]['clip-b']).toEqual(peerOwners.midi![slot]['clip-b']);
            }
            expect(gainEnvelopeStore.value).toEqual(peerOwners.gain);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(
                    grouped ? 2 : 1
                )
            );
            reloadSavedProject();
            await redo();
            expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeUndefined();
            expect(ownerProjections()).toEqual(peerOwners);
            expect(getCrdtDoc<PeerProject>('root')!.midi).toEqual(peerOwners.midi);
        });
    });

    it.each(['disjoint', 'warp-local', 'gain-local'] as const)(
        'saved MIDI removal replays with a %s peer identity',
        async (namespace) => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
            const otherClip = {
                ...createClipFixture('other-audio', 10, 14),
                trackId: 'other-track',
                type: 'audio' as const,
                audioBufferId: 'other-buffer',
            };
            trackStore.set({
                ...trackStore.value!,
                tracks: [
                    ...trackStore.value!.tracks,
                    dummyTrack({
                        id: otherClip.trackId,
                        kind: 'audio',
                        clips: [otherClip],
                        alternatives: [],
                        activeAlternativeId: '',
                    }),
                ],
            });
            const note = { id: 'captured-note', pitch: 60, startBeat: 0, duration: 1, velocity: 90 };
            midiStore.set({ ...midiStore.value!, notesByClipId: { 'clip-a': [note] } });
            setWarpState(otherClip.id, {
                enabled: true,
                markers: [{ id: 'initial-marker', originalBeat: 0, warpedBeat: 0.5 }],
                stretchMode: 'repitch',
                originalTempo: 120,
            });
            setEnvelope(otherClip.id, {
                clipId: otherClip.id,
                enabled: true,
                points: [{ id: 'initial-gain-point', beatOffset: 0, gainDb: -6 }],
            });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            expectValidProject();

            await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' });
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );
            expect(persistedInverse().payload.midiNotesSnapshot).toEqual([note]);
            reloadSavedProject();
            syncPeerProject((project) => {
                project.warpStates.states[otherClip.id]!.markers[0]!.id =
                    namespace === 'warp-local' ? note.id : 'disjoint-marker';
                project.gainEnvelopes.envelopes[otherClip.id]!.points[0]!.id =
                    namespace === 'gain-local' ? note.id : 'disjoint-gain-point';
            });
            expectValidProject();
            const peerWarp = structuredClone(warpStateStore.value);
            const peerGain = structuredClone(gainEnvelopeStore.value);

            for (let cycle = 0; cycle < 2; cycle += 1) {
                expect((await undo()).headConsumed).toBe(true);
                expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeDefined();
                expect(midiStore.value?.notesByClipId['clip-a']).toEqual([note]);
                expect(getCrdtDoc<PeerProject>('root')?.midi.notesByClipId['clip-a']).toEqual([note]);
                expect(warpStateStore.value).toEqual(peerWarp);
                expect(gainEnvelopeStore.value).toEqual(peerGain);
                expectValidProject();

                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
                );
                reloadSavedProject();
                await redo();
                expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeUndefined();
                expect(midiStore.value?.notesByClipId['clip-a']).toBeUndefined();
                expect(warpStateStore.value).toEqual(peerWarp);
                expect(gainEnvelopeStore.value).toEqual(peerGain);
                expectValidProject();
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
                );
                reloadSavedProject();
            }
        }
    );

    it.each(['satellite', 'automation'] as const)(
        'rejects a saved removeClip with a foreign %s owner before hydration and Undo',
        async (owner) => {
            const { saved, plan } = await persistRemovalWithDistinctOwners();
            if (owner === 'satellite') {
                if (
                    !Array.isArray(plan.clipSatellites) ||
                    !isRecord(plan.clipSatellites[0]) ||
                    !isRecord(plan.clipSatellites[0].gainEnvelope)
                ) {
                    throw new Error('Expected captured clip-a satellite');
                }
                plan.clipSatellites[0].clipId = 'clip-b';
                plan.clipSatellites[0].gainEnvelope.clipId = 'clip-b';
            } else {
                if (!Array.isArray(plan.clipAutomationLanes) || !isRecord(plan.clipAutomationLanes[0])) {
                    throw new Error('Expected captured clip-a automation lane');
                }
                plan.clipAutomationLanes[0].clipId = 'clip-b';
            }
            sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
            const beforeRaw = structuredClone(getCrdtDoc('root'));
            const beforeOwners = ownerProjections();

            hydrateProductionContracts();
            expect(undoHistoryStore.value?.past).toEqual([]);
            expect(undoHistoryStore.value?.future).toEqual([]);
            const hydratedHistory = structuredClone(undoHistoryStore.value);
            expect(getCrdtDoc('root')).toEqual(beforeRaw);
            expect(ownerProjections()).toEqual(beforeOwners);

            expect((await undo()).headConsumed).toBe(false);
            expect(getCrdtDoc('root')).toEqual(beforeRaw);
            expect(ownerProjections()).toEqual(beforeOwners);
            expect(undoHistoryStore.value).toEqual(hydratedHistory);
        }
    );

    it('restores only the removed owner from a genuine saved gain, warp, and multiple automation capture', async () => {
        const { original } = await persistRemovalWithDistinctOwners();
        reloadSavedProject();
        const removedRaw = structuredClone(getCrdtDoc('root'));
        const removedOwners = ownerProjections();
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(undoHistoryStore.value?.future).toEqual([]);

        for (let round = 0; round < 2; round += 1) {
            expect((await undo()).headConsumed).toBe(true);
            expect(clipOnTrack(TRACK_ID, 'clip-a')).toEqual(original.tracks?.tracks[0]?.clips[0]);
            expect(clipOnTrack(TRACK_ID, 'clip-b')).toEqual(original.tracks?.tracks[0]?.clips[1]);
            expect(gainEnvelopeStore.value).toEqual(original.gain);
            expect(warpStateStore.value).toEqual(original.warp);
            const restoredLanes = [original.automation!.lanes[2], ...original.automation!.lanes.slice(0, 2)];
            expect(automationStore.value?.lanes).toEqual(restoredLanes);
            expect(getCrdtDoc('root')).toMatchObject({
                gainEnvelopes: original.gain,
                warpStates: original.warp,
                automation: { lanes: restoredLanes },
            });
            expect(undoHistoryStore.value?.past).toEqual([]);
            expect(undoHistoryStore.value?.future).toHaveLength(1);

            await redo();
            expect(getCrdtDoc('root')).toEqual(removedRaw);
            expect(ownerProjections()).toEqual(removedOwners);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expect(undoHistoryStore.value?.future).toEqual([]);
        }
    });

    it.each([false, true])(
        'restores loop anchors through a saved split and ripple group anchored=%s',
        async (anchored) => {
            const source = createClipFixture('clip-b', 4, 12);
            if (anchored) {
                source.loopLength = 4;
            }
            trackStore.set({
                tracks: [
                    dummyTrack({
                        id: TRACK_ID,
                        kind: 'midi',
                        clips: [createClipFixture('clip-a', 0, 4), source],
                    }),
                ],
                selectedTrackId: null,
                ghostClips: [],
            });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            if (anchored) {
                await executeAppAction(
                    { type: 'setClipLoop', payload: { clipId: 'clip-b', enabled: true } },
                    { source: 'manual', skipUndo: true }
                );
                expect(clipOnTrack(TRACK_ID, 'clip-b')?.loopOriginBeat).toBe(4);
            } else {
                expect(Object.hasOwn(clipOnTrack(TRACK_ID, 'clip-b')!, 'loopOriginBeat')).toBe(false);
            }
            expectValidProject();
            const original = ownerProjections();
            const originalRaw = structuredClone(getCrdtDoc('root'));
            const group = { source: 'manual' as const, groupId: `split-ripple-loop-${anchored}` };
            await executeAppAction(
                { type: 'splitClip', payload: { clipId: 'clip-b', beat: 8, rightClipId: 'clip-right' } },
                group
            );
            await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a', ripple: true } }, group);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
            );
            const changed = ownerProjections();
            const changedRaw = structuredClone(getCrdtDoc('root'));
            reloadSavedProject();
            expectValidProject();
            const removal = undoHistoryStore.value?.past[1];
            if (removal?.kind !== 'action' || removal.inverseAction?.type !== 'restoreClip') {
                throw new Error('Expected a genuine saved ripple inverse');
            }
            const prefix = projectClipReplayPrefix([removal.inverseAction]);
            expect(prefix?.clips.find((owner) => owner.clip.id === 'clip-b')?.clip.loopOriginBeat).toBe(
                anchored ? 4 : undefined
            );
            // A looping MIDI fragment carries the source's anchor, so it keeps
            // playing the source's passes from the split on.
            expect(prefix?.clips.find((owner) => owner.clip.id === 'clip-right')?.clip.loopOriginBeat).toBe(
                anchored ? 4 : undefined
            );
            for (let cycle = 0; cycle < 2; cycle += 1) {
                expect((await undo()).headConsumed).toBe(true);
                expect(ownerProjections()).toEqual(original);
                expect(getCrdtDoc('root')).toEqual(originalRaw);
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(2)
                );
                reloadSavedProject();
                expectValidProject();
                await redo();
                expect(ownerProjections()).toEqual(changed);
                expect(getCrdtDoc('root')).toEqual(changedRaw);
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
                );
                reloadSavedProject();
                expectValidProject();
            }
        }
    );

    it.each(['valid', 'malformed'] as const)('preserves a saved split articulation for %s MIDI', async (kind) => {
        const originalNote = {
            id: 'independent-articulation-note',
            pitch: 60,
            startBeat: 1,
            duration: 2,
            velocity: 100,
            articulation: 'staccato',
        };
        midiStore.set({ ...midiStore.value!, notesByClipId: { 'clip-a': [originalNote] } });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        await executeAppAction(
            { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2, rightClipId: 'independent-right' } },
            { source: 'manual' }
        );
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
        );
        const capture = () => {
            const raw = getCrdtDoc<PeerProject>('root');
            if (!raw) {
                throw new Error('Expected independent MIDI root');
            }
            return {
                raw: structuredClone(raw),
                storeMidi: structuredClone(midiStore.value),
                history: structuredClone(undoHistoryStore.value),
                executablePast: undoStore.value?.past.length,
                executableFuture: undoStore.value?.future.length,
                persistedMirror: parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)),
            };
        };
        const producedMidi = capture().raw.midi;
        const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        const originalSaved = structuredClone(saved);
        if (!Array.isArray(saved.past)) {
            throw new TypeError('Expected produced MIDI split history');
        }
        const readSourceNote = (snapshot: Record<string, unknown>) => {
            const source = snapshot.sourceMidi;
            if (!isRecord(source) || !isRecord(source.notes) || !Array.isArray(source.notes.value)) {
                throw new Error('Expected produced MIDI source notes slot');
            }
            const note = source.notes.value[0];
            if (!isRecord(note)) {
                throw new Error('Expected produced MIDI source note');
            }
            return { note, notes: source.notes.value };
        };
        for (const [action, side] of [
            ['inverseAction', 'replacement'],
            ['redoAction', 'expected'],
        ] as const) {
            const { note } = readSourceNote(savedSplitSnapshot(saved.past[0], action, side));
            expect(note.articulation).toBe('staccato');
            if (kind === 'malformed') {
                note.articulation = ' bad ';
            }
        }
        const onlyTwoChanges = structuredClone(saved);
        if (!Array.isArray(onlyTwoChanges.past)) {
            throw new TypeError('Expected copied MIDI split history');
        }
        for (const [action, side] of [
            ['inverseAction', 'replacement'],
            ['redoAction', 'expected'],
        ] as const) {
            readSourceNote(savedSplitSnapshot(onlyTwoChanges.past[0], action, side)).note.articulation = 'staccato';
        }
        expect(onlyTwoChanges).toEqual(originalSaved);
        const replacement = readSourceNote(savedSplitSnapshot(saved.past[0], 'inverseAction', 'replacement'));
        const decodedReplacement = decodeMidiClipDataSnapshots({
            notesSnapshot: replacement.notes,
            controlChangeSnapshot: null,
            pitchBendSnapshot: null,
        });
        expect(decodedReplacement !== null).toBe(kind === 'valid');
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
        reloadSavedProject();
        const beforeUndo = capture();
        expect(beforeUndo.raw.midi.notesByClipId['clip-a']?.[0]?.articulation).toBe('staccato');
        expect(beforeUndo.storeMidi?.notesByClipId['clip-a']?.[0]?.articulation).toBe('staccato');
        expect(beforeUndo.raw.midi).toEqual(producedMidi);
        const outcome = await undo();
        flushAutomergeStorageWrites();
        const afterUndo = capture();
        if (kind === 'valid') {
            expect(outcome.headConsumed).toBe(true);
            expect(afterUndo.raw.midi.notesByClipId['clip-a']).toEqual([originalNote]);
            expect(afterUndo.storeMidi?.notesByClipId['clip-a']).toEqual([originalNote]);
            expect(afterUndo.executablePast).toBe(0);
            expect(afterUndo.executableFuture).toBe(1);
            await redo();
            expect(getCrdtDoc<PeerProject>('root')?.midi).toEqual(producedMidi);
            expect(midiStore.value?.notesByClipId['clip-a']?.[0]?.articulation).toBe('staccato');
        } else {
            expect(outcome.headConsumed).toBe(false);
            expect(afterUndo.raw.midi).toEqual(beforeUndo.raw.midi);
            expect(afterUndo.storeMidi).toEqual(beforeUndo.storeMidi);
            expect(afterUndo.executablePast).toBe(beforeUndo.executablePast);
            expect(afterUndo.executableFuture).toBe(beforeUndo.executableFuture);
            expect(afterUndo.history).toEqual(beforeUndo.history);
        }
    });

    it('rejects a saved split whose paired captures change the surviving left source', async () => {
        const source = createClipFixture('clip-b', 4, 12);
        source.loopLength = 4;
        const tailNote = { id: 'loop-tail', pitch: 60, startBeat: 3.5, duration: 0.25, velocity: 90 };
        trackStore.set({
            tracks: [dummyTrack({ id: TRACK_ID, kind: 'midi', clips: [createClipFixture('clip-a', 0, 4), source] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        midiStore.set({ ...midiStore.value!, notesByClipId: { 'clip-b': [tailNote] } });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        await executeAppAction(
            { type: 'setClipLoop', payload: { clipId: 'clip-b', enabled: true } },
            { source: 'manual', skipUndo: true }
        );
        expect(clipOnTrack(TRACK_ID, 'clip-b')?.loopOriginBeat).toBe(4);
        await executeAppAction(
            { type: 'splitClip', payload: { clipId: 'clip-b', beat: 8, rightClipId: 'clip-right' } },
            { source: 'manual' }
        );
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
        );
        const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        if (!Array.isArray(saved.past)) {
            throw new TypeError('Expected saved split history');
        }
        for (const [actionName, side] of [
            ['inverseAction', 'replacement'],
            ['redoAction', 'expected'],
        ] as const) {
            const snapshot = savedSplitSnapshot(saved.past[0], actionName, side);
            if (!isRecord(snapshot.leftClip)) {
                throw new TypeError('Expected saved left clip');
            }
            expect(snapshot.leftClip.loopOriginBeat).toBe(4);
            snapshot.leftClip.loopOriginBeat = 3;
        }
        const raw = structuredClone(getCrdtDoc('root'));
        const owners = ownerProjections();
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
        reloadSavedProject();
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect(getCrdtDoc('root')).toEqual(raw);
        expect(ownerProjections()).toEqual(owners);
        await expectReplayRefused('undo');
        expect(midiStore.value?.notesByClipId['clip-b']).toContainEqual(tailNote);
        expect(
            isBeatInClipLoopWindow({
                relativeBeat: tailNote.startBeat,
                startBeat: 4,
                loopOriginBeat: clipOnTrack(TRACK_ID, 'clip-b')?.loopOriginBeat,
                loopLengthBeats: 4,
                loopEnabled: true,
            })
        ).toBe(true);
    });

    it('replays a saved sequential ripple group through restored automation and shared shifted owners', async () => {
        await persistSequentialRippleGroup();
        for (let round = 0; round < 2; round += 1) {
            expect((await undo()).headConsumed).toBe(true);
            expect(clipOnTrack(TRACK_ID, 'clip-c')).toMatchObject({ startBeat: 4.125, endBeat: 8.125 });
            expect(clipOnTrack(TRACK_ID, 'clip-b')).toMatchObject({ startBeat: 8.125, endBeat: 12.125 });
            expect(
                automationStore.value?.lanes.find((lane) => lane.id === 'restored-prefix-lane')?.points[0]?.beat
            ).toBe(4.625);
            expect(
                automationStore.value?.lanes.find((lane) => lane.id === 'shared-shifted-lane')?.points[0]?.beat
            ).toBe(8.625);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(2)
            );
            reloadSavedProject();
            await redo();
            expect(clipOnTrack(TRACK_ID, 'clip-b')).toMatchObject({ startBeat: 0.125, endBeat: 4.125 });
            expect(automationStore.value?.lanes.find((lane) => lane.id === 'restored-prefix-lane')).toBeUndefined();
            expect(
                automationStore.value?.lanes.find((lane) => lane.id === 'shared-shifted-lane')?.points[0]?.beat
            ).toBe(0.625);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
            );
            reloadSavedProject();
        }
    });

    it('projects the full lane restored by a non-ripple sibling before an earlier ripple inverse', async () => {
        await persistSequentialRippleGroup(false);
        expect((await undo()).headConsumed).toBe(true);
        expect(clipOnTrack(TRACK_ID, 'clip-c')).toMatchObject({ startBeat: 4.125, endBeat: 8.125 });
        expect(
            automationStore.value?.lanes.find((lane) => lane.id === 'restored-prefix-lane')?.points[0]
        ).toMatchObject({ beat: 4.625, value: 0.3 });
        expect(clipOnTrack(TRACK_ID, 'clip-b')).toMatchObject({ startBeat: 8.125, endBeat: 12.125 });
    });

    it('restores a saved grouped removal after its duplicate reused the freed clip identity', async () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        const originalTake = { ...createTake('clip-a', 'Original pass', 0, 4), id: 'reused-pass' };
        const originalLane = {
            ...createTakeLane(TRACK_ID),
            id: 'reused-pass-lane',
            takes: [originalTake],
            activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: originalTake.id }],
        };
        takeLaneStore.set({ lanes: [originalLane] });
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: {
                'clip-a': [{ id: 'original-note', pitch: 60, startBeat: 0, duration: 1, velocity: 90 }],
                'clip-b': [{ id: 'copy-note', pitch: 67, startBeat: 0, duration: 1, velocity: 90 }],
            },
            ccByClipId: { 'clip-b': [{ id: 'copy-cc', controller: 1, value: 64, beat: 1, channel: 0 }] },
            pitchBendByClipId: { 'clip-b': [{ id: 'copy-bend', value: 256, beat: 2, channel: 0 }] },
        });
        setEnvelope('clip-b', {
            clipId: 'clip-b',
            enabled: true,
            points: [{ id: 'copy-envelope-point', beatOffset: 0, gainDb: -3 }],
        });
        setWarpState('clip-b', {
            enabled: true,
            markers: [{ id: 'copy-marker', originalBeat: 0, warpedBeat: 0.5 }],
            stretchMode: 'repitch',
            originalTempo: 120,
        });
        automationStore.set({ lanes: [automationLane('copy-lane', 'clip-b')] });
        trackStore.set({
            ...trackStore.value!,
            selectedTrackId: null,
            tracks: [
                ...trackStore.value!.tracks,
                dummyTrack({ id: 'copy-take-host', alternatives: [], activeAlternativeId: '' }),
            ],
        });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        const original = ownerProjections();
        const originalRaw = structuredClone(getCrdtDoc('root'));
        await executeAppAction(
            { type: 'removeClip', payload: { clipId: 'clip-a', ripple: false } },
            { groupId: 'remove-reuse' }
        );
        await executeAppAction(
            {
                type: 'duplicateClipAt',
                payload: { clipId: 'clip-b', targetClipId: 'clip-a', destinationTrackId: TRACK_ID, startBeat: 8 },
            },
            { groupId: 'remove-reuse' }
        );
        syncPeerProject((project) => {
            const copyTake = { ...createTake('clip-a', 'Copy pass', 8, 12), id: originalTake.id };
            project.takeLanes.lanes.push({
                ...createTakeLane('copy-take-host'),
                id: originalLane.id,
                takes: [copyTake],
                activeCompRegions: [{ startBeat: 8, endBeat: 12, takeId: copyTake.id }],
            });
        });
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
        );
        reloadSavedProject();
        expect(clipOnTrack(TRACK_ID, 'clip-a')?.startBeat).toBe(8);
        expect((await undo({ stepOverConflicts: false })).headConsumed).toBe(true);
        expect(ownerProjections()).toEqual(original);
        expect(getCrdtDoc('root')).toEqual(originalRaw);
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect(undoHistoryStore.value?.future).toHaveLength(2);
    });

    it('rejects a saved removal whose retired recording host alone was redirected', async () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        trackStore.set({
            ...trackStore.value!,
            tracks: [...trackStore.value!.tracks, dummyTrack({ id: 'empty-host', clips: [] })],
        });
        const take = createTake('clip-a', 'Recorded source', 0, 4);
        takeLaneStore.set({
            lanes: [
                {
                    ...createTakeLane(TRACK_ID),
                    takes: [take],
                    activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: take.id }],
                },
            ],
        });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a', ripple: false } });
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
        );
        const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        const inverse = persistedInverse();
        const captures = inverse.payload.retiredTakeLanes;
        if (!Array.isArray(captures) || !isRecord(captures[0]) || !isRecord(captures[0].lane)) {
            throw new Error('Expected the real removal source capture');
        }
        captures[0].lane.trackId = 'empty-host';
        if (!Array.isArray(saved.past) || !isRecord(saved.past[0])) {
            throw new Error('Expected the saved removal entry');
        }
        saved.past[0].inverseAction = inverse;
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
        const raw = structuredClone(getCrdtDoc('root'));
        reloadSavedProject();
        await undo();
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeUndefined();
        expect(takeLaneStore.value?.lanes).toEqual([]);
        expect(getCrdtDoc('root')).toEqual(raw);
    });

    it('rejects a substituted real retirement proof after the same clip lane and take ids were reused on another host', async () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        const other = createTrack({ id: 'reused-source-host', name: 'Other host', kind: 'midi' });
        trackStore.set({ ...trackStore.value!, tracks: [...trackStore.value!.tracks, other] });
        const take = createTake('clip-a', 'First event', 0, 4);
        const lane = { ...createTakeLane(TRACK_ID), id: 'reused-source-lane', takes: [take] };
        takeLaneStore.set({ lanes: [lane] });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        const original = structuredClone(clipOnTrack(TRACK_ID, 'clip-a'));
        await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' });
        syncPeerProject((project) => {
            if (!original) {
                throw new Error('Expected original source clip');
            }
            project.tracks.tracks
                .find((track) => track.id === other.id)!
                .clips.push({ ...original, trackId: other.id });
            project.takeLanes.lanes.push({ ...lane, trackId: other.id });
        });
        await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' });
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
        );
        const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        if (!Array.isArray(saved.past)) {
            throw new TypeError('Expected both actual retirement events');
        }
        const first = saved.past[0];
        const second = saved.past[1];
        if (
            !isRecord(first) ||
            !isRecord(second) ||
            !isRecord(first.inverseAction) ||
            !isRecord(second.inverseAction) ||
            !isRecord(first.inverseAction.payload) ||
            !isRecord(second.inverseAction.payload)
        ) {
            throw new Error('Expected actual producer inverses');
        }
        const payload = first.inverseAction.payload;
        if (
            !Array.isArray(payload.retiredTakeLanes) ||
            !isRecord(payload.retiredTakeLanes[0]) ||
            !isRecord(payload.retiredTakeLanes[0].lane)
        ) {
            throw new Error('Expected first event owner');
        }
        expect(first.id).not.toBe(second.id);
        payload.retiredTakeLanes[0].lane.trackId = other.id;
        payload.retiredTakeSourceProof = structuredClone(second.inverseAction.payload.retiredTakeSourceProof);
        saved.past = [first];
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
        reloadSavedProject();
        expect(undoHistoryStore.value?.past).toEqual([]);
        await expectReplayRefused('undo');
        expect(clipOnTrack(other.id, 'clip-a')).toBeUndefined();
    });

    it('rejects a paired saved split whose right MIDI source window was redirected', async () => {
        await executeAppAction({
            type: 'splitClip',
            payload: { clipId: 'clip-a', beat: 2, rightClipId: 'clip-right' },
        });
        expect((await undo()).headConsumed).toBe(true);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
        );
        const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        if (!Array.isArray(saved.future) || !isRecord(saved.future[0])) {
            throw new Error('Expected the real split entry');
        }
        for (const [side, snapshot] of [
            ['inverseAction', 'expected'],
            ['redoAction', 'replacement'],
        ] as const) {
            const action = saved.future[0][side];
            if (!isRecord(action) || !isRecord(action.payload)) {
                throw new Error('Expected the split action');
            }
            const state = action.payload[snapshot];
            if (!isRecord(state) || !isRecord(state.rightClip)) {
                throw new Error('Expected the producer right fragment');
            }
            state.rightClip.midiOffsetBeats = 123;
        }
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
        const raw = structuredClone(getCrdtDoc('root'));
        reloadSavedProject();
        await redo();
        expect(undoHistoryStore.value?.future).toEqual([]);
        expect(clipOnTrack(TRACK_ID, 'clip-right')).toBeUndefined();
        expect(getCrdtDoc('root')).toEqual(raw);
    });

    it.each([false, true])('keeps saved removal after a real audio move across tracks=%s', async (crossTrack) => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        const source = { ...createClipFixture('clip-a', 0, 4), type: 'audio' as const, audioBufferId: 'recorded' };
        const take = { ...createTake(source.id, 'Recorded pass', 0, 4), selected: true };
        const lane = {
            ...createTakeLane(TRACK_ID),
            takes: [take],
            activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: take.id }],
        };
        trackStore.set({
            tracks: [
                dummyTrack({
                    id: TRACK_ID,
                    kind: 'audio',
                    clips: [source],
                    alternatives: [],
                    activeAlternativeId: '',
                }),
                dummyTrack({
                    id: 'audio-target',
                    kind: 'audio',
                    clips: [],
                    alternatives: [],
                    activeAlternativeId: '',
                }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        takeLaneStore.set({ lanes: [lane] });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        const targetTrackId = crossTrack ? 'audio-target' : TRACK_ID;
        await executeAppAction({
            type: 'moveClip',
            payload: { clipId: source.id, trackId: targetTrackId, startBeat: 8 },
        });
        expect(clipOnTrack(targetTrackId, source.id)?.startBeat).toBe(8);
        expect(takeLaneStore.value?.lanes).toEqual([lane]);
        const moved = ownerProjections();
        await executeAppAction({ type: 'removeClip', payload: { clipId: source.id, ripple: false } });
        expect(takeLaneStore.value?.lanes).toEqual([]);
        expect(undoHistoryStore.value?.past).toHaveLength(2);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
        );
        reloadSavedProject();
        expect(undoHistoryStore.value?.past).toHaveLength(2);
        expect((await undo({ stepOverConflicts: false })).headConsumed).toBe(true);
        expect(ownerProjections()).toEqual(moved);
        expect(getCrdtDoc<PeerProject>('root')?.takeLanes).toEqual(moved.takes);
        expectValidProject();
        expect((await undo({ stepOverConflicts: false })).headConsumed).toBe(true);
        expect(clipOnTrack(TRACK_ID, source.id)).toEqual(source);
        expect(takeLaneStore.value?.lanes).toEqual([lane]);
        await redo();
        expect(ownerProjections()).toEqual(moved);
        await redo();
        expect(clipOnTrack(targetTrackId, source.id)).toBeUndefined();
        expect(takeLaneStore.value?.lanes).toEqual([]);
        expectValidProject();
    });

    it('four repairs: grouped split then remove replays only its completed prefix', async () => {
        const { originalOwners, removedRaw, removedOwners } = await persistSplitRemoveGroup();
        reloadSavedProject();
        expect(undoHistoryStore.value?.past).toHaveLength(2);
        expect((await undo()).headConsumed).toBe(true);
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ startBeat: 0, endBeat: 4 });
        expect(clipOnTrack(TRACK_ID, 'clip-right')).toBeUndefined();
        expect(ownerProjections()).toEqual(originalOwners);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(2)
        );
        reloadSavedProject();
        await redo();
        expect(undoHistoryStore.value?.future).toEqual([]);
        expect(getCrdtDoc('root')).toEqual(removedRaw);
        expect(ownerProjections()).toEqual(removedOwners);
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ endBeat: 2 });
        expect(clipOnTrack(TRACK_ID, 'clip-right')).toBeUndefined();
    });

    it('preflights saved grouped removals whose retired lane id was reused between the real Commands', async () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        const firstTake = { ...createTake('clip-a', 'First owner', 0, 4), id: 'first-owner-take' };
        const secondTake = { ...createTake('clip-b', 'Second owner', 4, 8), id: 'second-owner-take' };
        trackStore.set({
            tracks: [
                dummyTrack({ id: TRACK_ID, clips: [createClipFixture('clip-a', 0, 4)] }),
                dummyTrack({
                    id: 'other-track',
                    clips: [{ ...createClipFixture('clip-b', 4, 8), trackId: 'other-track' }],
                }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        takeLaneStore.set({
            lanes: [{ ...createTakeLane(TRACK_ID), id: 'reused-lane', takes: [firstTake] }],
        });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        await executeAppAction(
            { type: 'removeClip', payload: { clipId: 'clip-a' } },
            { source: 'manual', groupId: 'reused-retired-owner' }
        );
        expect(takeLaneStore.value?.lanes).toEqual([]);
        syncPeerProject((project) => {
            project.takeLanes.lanes.push({
                ...createTakeLane('other-track'),
                id: 'reused-lane',
                takes: [secondTake],
            });
        });
        await executeAppAction(
            { type: 'removeClip', payload: { clipId: 'clip-b' } },
            { source: 'manual', groupId: 'reused-retired-owner' }
        );
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
        );
        expect(persistedInverse(0).payload.retiredTakeLanes).toMatchObject([
            { lane: { id: 'reused-lane', trackId: TRACK_ID }, retiredTakeIds: [firstTake.id] },
        ]);
        expect(persistedInverse(1).payload.retiredTakeLanes).toMatchObject([
            { lane: { id: 'reused-lane', trackId: 'other-track' }, retiredTakeIds: [secondTake.id] },
        ]);
        reloadSavedProject();
        expect(takeLaneStore.value?.lanes).toEqual([]);
        expect(undoHistoryStore.value?.past).toHaveLength(2);
        await expectReplayRefused('undo');
    });

    it('refuses conflicting take owners reserved by an earlier saved removal sibling', async () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        const retired = { ...createTake('clip-a', 'Original owner', 0, 4), id: 'reused-sibling-take' };
        takeLaneStore.set({ lanes: [{ ...createTakeLane(TRACK_ID), id: 'sibling-lane', takes: [retired] }] });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        await executeAppAction(
            { type: 'removeClip', payload: { clipId: 'clip-a' } },
            { source: 'manual', groupId: 'reserved-take-owners' }
        );
        syncPeerProject((project) => {
            project.takeLanes.lanes.push({
                ...createTakeLane(TRACK_ID),
                id: 'sibling-lane',
                takes: [{ ...retired, clipId: 'clip-b', startBeat: 4, endBeat: 8 }],
            });
        });
        await executeAppAction(
            { type: 'removeClip', payload: { clipId: 'clip-b' } },
            { source: 'manual', groupId: 'reserved-take-owners' }
        );
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
        );
        reloadSavedProject();
        expectValidProject();
        expect(takeLaneStore.value?.lanes).toEqual([]);
        await expectReplayRefused('undo');
    });

    describe.each([false, true])('saved take identity collision grouped=%s', (grouped) => {
        it.each(['same-lane', 'same-track-replacement', 'foreign-lane'] as const)(
            'refuses saved removal Undo when a %s peer owns its retired take id',
            async (occupancy) => {
                timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
                const removed = { ...createClipFixture('clip-a', 0, 4), type: 'audio' as const };
                const survivor = { ...createClipFixture('clip-b', 4, 8), type: 'audio' as const };
                const other = { ...survivor, id: 'other-clip', trackId: 'other-track' };
                const clips = [removed, survivor];
                if (grouped) {
                    clips.push({ ...createClipFixture('clip-c', 8, 12), type: 'audio' });
                }
                trackStore.set({
                    tracks: [
                        dummyTrack({
                            id: TRACK_ID,
                            kind: 'audio',
                            clips,
                        }),
                        dummyTrack({
                            id: 'other-track',
                            kind: 'audio',
                            clips: [other],
                            alternatives: [],
                            activeAlternativeId: '',
                        }),
                    ],
                    selectedTrackId: TRACK_ID,
                    ghostClips: [],
                });
                const retired = { ...createTake(removed.id, 'Removed choice', 0, 4), selected: true };
                const takes = [retired];
                if (grouped) {
                    takes.push(createTake('clip-c', 'Sibling pass', 8, 12));
                }
                takeLaneStore.set({
                    lanes: [
                        {
                            ...createTakeLane(TRACK_ID),
                            id: 'removed-comp-lane',
                            takes,
                            activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: retired.id }],
                        },
                    ],
                });
                flushAutomergeStorageWrites();
                stopProjectionBridge = setupProjectionBridge();
                projectCrdtToStores();
                const removal = { type: 'removeClip' as const, payload: { clipId: removed.id } };
                if (grouped) {
                    expect(
                        (
                            await executeAppActionBatch(
                                [removal, { type: 'removeClip', payload: { clipId: 'clip-c' } }],
                                { source: 'manual', groupId: 'comped-remove-group' }
                            )
                        ).status
                    ).toBe('committed');
                } else {
                    await executeAppAction(removal, { source: 'manual' });
                }
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(
                        grouped ? 2 : 1
                    )
                );
                expect(persistedInverse().payload.retiredTakeLanes).toMatchObject([
                    { retiredTakeIds: [retired.id], lane: { takes } },
                ]);
                reloadSavedProject();
                const peerTake = {
                    ...createTake(occupancy === 'foreign-lane' ? other.id : survivor.id, 'Peer choice', 4, 8, 9),
                    id: retired.id,
                    selected: true,
                    passAnchorSeconds: 1,
                    passDepthSeconds: 3,
                };
                syncPeerProject((project) => {
                    project.takeLanes.lanes.push({
                        ...createTakeLane(occupancy === 'foreign-lane' ? 'other-track' : TRACK_ID),
                        id: occupancy === 'same-lane' ? 'removed-comp-lane' : 'peer-comp-lane',
                        takes: [peerTake],
                        activeCompRegions: [{ startBeat: 4, endBeat: 8, takeId: peerTake.id }],
                    });
                });
                expectValidProject();
                expect(undoHistoryStore.value?.past).toHaveLength(grouped ? 2 : 1);
                await expectReplayRefused('undo');
            }
        );

        describe.each(['undo', 'redo'] as const)('split %s', (replay) => {
            it.each(['same-lane', 'foreign-lane'] as const)(
                'refuses a %s peer owner replacing a captured re-key take',
                async (occupancy) => {
                    await persistCompedSplit(grouped);
                    const capturedTakeId = takeLaneStore
                        .value!.lanes.find((lane) => lane.id === 'comp-lane')!
                        .takes.find((take) => take.clipId === 'clip-a')!.id;
                    reloadSavedProject();
                    if (replay === 'redo') {
                        expect((await undo()).headConsumed).toBe(true);
                        await vi.waitFor(() =>
                            expect(
                                parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future
                            ).toHaveLength(grouped ? 2 : 1)
                        );
                        reloadSavedProject();
                    }
                    syncPeerProject((project) => {
                        const source = project.takeLanes.lanes.find((lane) => lane.id === 'comp-lane')!;
                        for (let index = source.takes.length - 1; index >= 0; index -= 1) {
                            if (source.takes[index]!.id === capturedTakeId) {
                                source.takes.splice(index, 1);
                            }
                        }
                        for (let index = source.activeCompRegions.length - 1; index >= 0; index -= 1) {
                            if (source.activeCompRegions[index]!.takeId === capturedTakeId) {
                                source.activeCompRegions.splice(index, 1);
                            }
                        }
                        const track = project.tracks.tracks.find((row) => row.id === TRACK_ID)!;
                        track.clips.push({ ...createClipFixture('peer-clip', 24, 28), type: 'audio' });
                        let target = source;
                        if (occupancy === 'foreign-lane') {
                            target = project.takeLanes.lanes.find((lane) => lane.id === 'other-lane')!;
                        }
                        const startBeat = occupancy === 'same-lane' ? 24 : 20;
                        const endBeat = occupancy === 'same-lane' ? 28 : 21;
                        target.takes.push({
                            ...createTake(
                                occupancy === 'same-lane' ? 'peer-clip' : 'unrelated-clip',
                                'Peer owned pass',
                                startBeat,
                                endBeat,
                                7
                            ),
                            id: capturedTakeId,
                            selected: true,
                            passAnchorSeconds: 2,
                            passDepthSeconds: 4,
                        });
                        target.activeCompRegions = [{ startBeat, endBeat, takeId: capturedTakeId }];
                    });
                    expectValidProject();
                    expect(undoHistoryStore.value?.[replay === 'undo' ? 'past' : 'future']).toHaveLength(
                        grouped ? 2 : 1
                    );
                    await expectReplayRefused(replay);
                }
            );
        });

        it('refuses paired saved Redo whose minted right take id is already globally occupied', async () => {
            await persistCompedSplit(grouped);
            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(
                    grouped ? 2 : 1
                )
            );
            const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
            const entries = saved.future as { inverseAction: SavedSplitAction; redoAction: SavedSplitAction }[];
            const entry = entries.find((row) =>
                row.redoAction.payload.reKeyedTakeLanes?.some((transition) =>
                    transition.takesAfter.some((take) => take.clipId === 'clip-right')
                )
            )!;
            const occupiedId = takeLaneStore.value!.lanes.find((lane) => lane.id === 'other-lane')!.takes[0]!.id;
            const mintedId = entry.redoAction.payload
                .reKeyedTakeLanes!.flatMap((transition) => transition.takesAfter)
                .find((take) => take.clipId === 'clip-right')!.id;
            const remapTakeId = (id: string): string => (id === mintedId ? occupiedId : id);
            for (const action of [entry.inverseAction, entry.redoAction]) {
                for (const transition of action.payload.reKeyedTakeLanes ?? []) {
                    for (const take of [...transition.takesBefore, ...transition.takesAfter]) {
                        take.id = remapTakeId(take.id);
                    }
                    for (const region of [...transition.regionsBefore, ...transition.regionsAfter]) {
                        region.takeId = remapTakeId(region.takeId);
                    }
                }
                action.payload.retiredTakeLanes = action.payload.retiredTakeLanes?.map((retired) => ({
                    ...retired,
                    retiredTakeIds: retired.retiredTakeIds?.map(remapTakeId),
                    lane: {
                        ...retired.lane,
                        takes: retired.lane.takes.map((take) => ({ ...take, id: remapTakeId(take.id) })),
                        activeCompRegions: retired.lane.activeCompRegions.map((region) => ({
                            ...region,
                            takeId: remapTakeId(region.takeId),
                        })),
                    },
                }));
            }
            expect(entry.inverseAction.payload.reKeyedTakeLanes).toEqual(entry.redoAction.payload.reKeyedTakeLanes);
            expect(entry.inverseAction.payload.retiredTakeLanes).toEqual(entry.redoAction.payload.retiredTakeLanes);
            sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
            reloadSavedProject();
            expectValidProject();
            await expectReplayRefused('redo');
        });
    });

    it.each(['undo', 'redo'] as const)(
        'saved split %s restores missing moved takes behind a later synced selection',
        async (replay) => {
            const original = {
                ...createTake('clip-a', 'Captured selected pass', 0, 4, 3),
                id: 'captured-selected-take',
                selected: true,
                passAnchorSeconds: -1,
                passDepthSeconds: 2,
            };
            const untouched = { ...createTake('clip-b', 'Unchanged deleted pass', 4, 8), id: 'untouched-take' };
            takeLaneStore.set({
                lanes: [
                    {
                        ...createTakeLane(TRACK_ID),
                        id: 'selected-transition-lane',
                        takes: [original, untouched],
                        activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: original.id }],
                    },
                ],
            });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            await executeAppAction(
                { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2, rightClipId: 'clip-right' } },
                { source: 'manual' }
            );
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );
            const splitTakes = structuredClone(
                takeLaneStore.value!.lanes[0]!.takes.filter((take) => take.id !== untouched.id)
            );
            expect(splitTakes).toHaveLength(2);
            reloadSavedProject();
            if (replay === 'redo') {
                expect((await undo()).headConsumed).toBe(true);
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
                );
                reloadSavedProject();
            }
            const later = {
                ...createTake('clip-b', 'Later peer choice', 4, 8, 7),
                id: 'later-selected-take',
                selected: true,
                passAnchorSeconds: 1,
                passDepthSeconds: 3,
            };
            syncPeerProject((project) => {
                const lane = project.takeLanes.lanes.find((row) => row.id === 'selected-transition-lane')!;
                for (let index = lane.takes.length - 1; index >= 0; index -= 1) {
                    if (lane.takes[index]!.id === original.id || lane.takes[index]!.id === untouched.id) {
                        lane.takes.splice(index, 1);
                    }
                }
                for (const take of lane.takes) {
                    take.selected = false;
                }
                lane.takes.push(later);
                for (let index = lane.activeCompRegions.length - 1; index >= 0; index -= 1) {
                    if (!lane.takes.some((take) => take.id === lane.activeCompRegions[index]!.takeId)) {
                        lane.activeCompRegions.splice(index, 1);
                    }
                }
                lane.activeCompRegions.push({ startBeat: 5, endBeat: 6, takeId: later.id });
            });
            if (replay === 'undo') {
                expect((await undo()).headConsumed).toBe(true);
            } else {
                await redo();
            }
            const restoredTakes = replay === 'undo' ? [original] : splitTakes;
            const expectedTakes = [...restoredTakes.map((take) => ({ ...take, selected: false })), later];
            const lane = takeLaneStore.value!.lanes[0]!;
            expect(lane.takes).toEqual(expectedTakes);
            expect(lane.takes.filter((take) => take.selected).map((take) => take.id)).toEqual([later.id]);
            expect(lane.activeCompRegions).toEqual([
                ...restoredTakes.map((take) => ({
                    startBeat: take.startBeat,
                    endBeat: take.endBeat,
                    takeId: take.id,
                })),
                { startBeat: 5, endBeat: 6, takeId: later.id },
            ]);
            expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ startBeat: 0, endBeat: replay === 'undo' ? 4 : 2 });
            expect(clipOnTrack(TRACK_ID, 'clip-right')).toEqual(
                replay === 'undo' ? undefined : expect.objectContaining({ startBeat: 2, endBeat: 4 })
            );
            expect(getCrdtDoc<PeerProject>('root')!.takeLanes).toEqual(takeLaneStore.value);
            expect(
                takeLaneSelection.resolve(takeLaneStore.value!, {
                    type: 'selectTake',
                    payload: { trackId: TRACK_ID, takeId: later.id },
                })?.selectedTakeId
            ).toBe(later.id);
            expect(undoHistoryStore.value?.past).toHaveLength(replay === 'undo' ? 0 : 1);
            expect(undoHistoryStore.value?.future).toHaveLength(replay === 'undo' ? 1 : 0);
        }
    );

    it('replays a saved comped split through binary reload while preserving a peer selection and unrelated lane', async () => {
        await persistCompedSplit();
        const splitLane = takeLaneStore.value!.lanes.find((lane) => lane.id === 'comp-lane')!;
        expect(splitLane.takes.some((take) => take.clipId === 'clip-right')).toBe(true);
        expect(splitLane.activeCompRegions).toHaveLength(2);
        syncPeerProject((project) => {
            // Split-root selection is restored as a group, so the peer's saved
            // choice selects both fragments of the comped split take.
            const compLane = project.takeLanes.lanes.find((lane) => lane.id === 'comp-lane')!;
            for (const take of compLane.takes) {
                take.selected = true;
            }
            project.takeLanes.lanes.find((lane) => lane.id === 'other-lane')!.takes[0]!.selected = true;
        });
        reloadSavedProject();
        const splitOwners = ownerProjections();
        const splitRaw = structuredClone(getCrdtDoc('root'));
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect((await undo()).headConsumed).toBe(true);
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ startBeat: 8, endBeat: 16 });
        expect(clipOnTrack(TRACK_ID, 'clip-right')).toBeUndefined();
        const restoredLane = takeLaneStore.value!.lanes.find((lane) => lane.id === 'comp-lane')!;
        expect(restoredLane.takes).toHaveLength(1);
        expect(restoredLane.takes[0]).toMatchObject({ clipId: 'clip-a', startBeat: 8, endBeat: 16, selected: true });
        expect(restoredLane.activeCompRegions).toEqual([
            { startBeat: 8, endBeat: 16, takeId: restoredLane.takes[0]!.id },
        ]);
        expect(takeLaneStore.value!.lanes.find((lane) => lane.id === 'other-lane')).toEqual(
            splitOwners.takes!.lanes.find((lane) => lane.id === 'other-lane')
        );
        expect(getCrdtDoc<{ takeLanes: NonNullable<typeof takeLaneStore.value> }>('root')!.takeLanes.lanes).toEqual(
            takeLaneStore.value!.lanes
        );
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
        );
        reloadSavedProject();
        await redo();
        expect(ownerProjections()).toEqual(splitOwners);
        // Replay does not reissue the forward event. Its exact historical member
        // remains authoritative after the current publication slot is cleared.
        const expectedRaw = { ...splitRaw };
        delete expectedRaw[AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY];
        expect(getCrdtDoc('root')?.[AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY]).toBeUndefined();
        expect(getCrdtDoc('root')).toEqual(expectedRaw);
    });

    it('keeps a later edit to an unchanged captured take and a live selection through saved split replay', async () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        const left = createTake('clip-a', 'Split take', 0, 4);
        const untouched = createTake('clip-b', 'Unchanged take', 4, 8);
        takeLaneStore.set({
            lanes: [
                {
                    ...createTakeLane(TRACK_ID),
                    id: 'shared-split-lane',
                    takes: [left, untouched],
                    activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: left.id }],
                },
            ],
        });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        await executeAppAction(
            { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2, rightClipId: 'clip-right' } },
            { source: 'manual' }
        );
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
        );
        reloadSavedProject();
        syncPeerProject((project) => {
            const takes = project.takeLanes.lanes.find((lane) => lane.id === 'shared-split-lane')!.takes;
            takes.find((take) => take.id === left.id)!.selected = true;
            const other = takes.find((take) => take.id === untouched.id)!;
            other.name = 'Peer untouched media';
            other.sourceOffsetBeats = 3.25;
        });
        reloadSavedProject();
        for (let cycle = 0; cycle < 2; cycle += 1) {
            expect((await undo()).headConsumed).toBe(true);
            expect(takeLaneStore.value?.lanes[0]?.takes).toContainEqual(
                expect.objectContaining({ id: left.id, selected: true })
            );
            expect(takeLaneStore.value?.lanes[0]?.takes).toContainEqual(
                expect.objectContaining({ id: untouched.id, name: 'Peer untouched media', sourceOffsetBeats: 3.25 })
            );
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
            );
            reloadSavedProject();
            await redo();
            expect(takeLaneStore.value?.lanes[0]?.takes).toContainEqual(
                expect.objectContaining({ id: left.id, selected: true })
            );
            expect(takeLaneStore.value?.lanes[0]?.takes).toContainEqual(
                expect.objectContaining({ id: untouched.id, name: 'Peer untouched media', sourceOffsetBeats: 3.25 })
            );
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );
            reloadSavedProject();
        }
    });

    it.each([false, true].flatMap((grouped) => ['trim', 'delete'].map((edit) => ({ grouped, edit }))))(
        'refuses a saved comped split Undo after a peer $edit of its right region: grouped=$grouped',
        async ({ grouped, edit }) => {
            await persistCompedSplit(grouped);
            reloadSavedProject();
            syncPeerProject((project) => {
                const lane = project.takeLanes.lanes.find((candidate) => candidate.id === 'comp-lane')!;
                const index = lane.activeCompRegions.findIndex((region) => region.startBeat === 14);
                expect(index).toBeGreaterThanOrEqual(0);
                const region = lane.activeCompRegions[index]!;
                expect(lane.takes.some((take) => take.id === region.takeId)).toBe(true);
                if (edit === 'trim') {
                    region.startBeat = 15;
                } else {
                    lane.activeCompRegions.splice(index, 1);
                }
            });
            reloadSavedProject();
            expect(undoHistoryStore.value?.past).toHaveLength(grouped ? 2 : 1);
            expectValidProject();
            await expectReplayRefused('undo');
            expectValidProject();
        }
    );

    it.each(['undo', 'redo'] as const)(
        'refuses saved grouped comped split %s before writes when a peer edits the surviving take media',
        async (leg) => {
            await persistCompedSplit(true);
            reloadSavedProject();
            if (leg === 'redo') {
                expect((await undo()).headConsumed).toBe(true);
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(2)
                );
                reloadSavedProject();
            }
            syncPeerProject((project) => {
                const take = project.takeLanes.lanes
                    .find((lane) => lane.id === 'comp-lane')!
                    .takes.find((row) => row.clipId === 'clip-a')!;
                take.name = 'Peer retained media';
                take.sourceOffsetBeats = 3.25;
            });
            reloadSavedProject();
            expect(takeLaneStore.value?.lanes.find((lane) => lane.id === 'comp-lane')?.takes).toContainEqual(
                expect.objectContaining({ name: 'Peer retained media', sourceOffsetBeats: 3.25 })
            );
            await expectReplayRefused(leg);
            expect(undoHistoryStore.value?.past).toHaveLength(leg === 'undo' ? 2 : 0);
            expect(undoHistoryStore.value?.future).toHaveLength(leg === 'undo' ? 0 : 2);
        }
    );

    it.each(['foreign-lane', 'unpaired-capture'] as const)(
        'rejects a saved comped split with %s before hydration or replay writes',
        async (corruption) => {
            await persistCompedSplit();
            const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
            const entry = (saved.past as Record<string, unknown>[])[0]!;
            const inverse = (
                entry.inverseAction as { payload: { reKeyedTakeLanes: { laneId: string; trackId: string }[] } }
            ).payload;
            const redo = (entry.redoAction as { payload: { reKeyedTakeLanes: { laneId: string; trackId: string }[] } })
                .payload;
            expect(inverse.reKeyedTakeLanes).toHaveLength(1);
            if (corruption === 'foreign-lane') {
                inverse.reKeyedTakeLanes[0]!.laneId = 'other-lane';
                inverse.reKeyedTakeLanes[0]!.trackId = 'other-track';
                redo.reKeyedTakeLanes[0]!.laneId = 'other-lane';
                redo.reKeyedTakeLanes[0]!.trackId = 'other-track';
            } else {
                redo.reKeyedTakeLanes = [];
            }
            sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
            const raw = structuredClone(getCrdtDoc('root'));
            reloadSavedProject();
            const owners = ownerProjections();
            expect(undoHistoryStore.value?.past).toEqual([]);
            expect((await undo()).headConsumed).toBe(false);
            expect(getCrdtDoc('root')).toEqual(raw);
            expect(ownerProjections()).toEqual(owners);
        }
    );

    it('refuses saved split Redo after a peer reuses its minted MIDI note identity', async () => {
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: {
                'clip-a': [{ id: 'peer-owner-fresh-source-note', pitch: 60, startBeat: 0, duration: 4, velocity: 90 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        flushAutomergeStorageWrites();
        agentProjectInspectionPort.setProvider(captureAgentProjectInspectionState);
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        await executeAppAction(
            { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2, rightClipId: 'clip-right' } },
            { source: 'manual' }
        );
        const mintedNoteId = midiStore.value!.notesByClipId['clip-right']![0]!.id;
        expect(mintedNoteId).not.toBe('peer-owner-fresh-source-note');
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
        );
        reloadSavedProject();
        expect((await undo()).headConsumed).toBe(true);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
        );
        reloadSavedProject();
        expect(Object.hasOwn(midiStore.value!.notesByClipId, 'clip-right')).toBe(false);
        syncPeerProject((project) => {
            project.midi.notesByClipId['clip-b'] = [
                { id: mintedNoteId, pitch: 72, startBeat: 0, duration: 1, velocity: 80 },
            ];
        });
        expectValidProject();
        await expectReplayRefused('redo');
        expectValidProject();
    });

    it('keeps a saved comped split pending when a peer reuses its captured lane id on another track', async () => {
        await persistCompedSplit();
        syncPeerProject((project) => {
            project.takeLanes.lanes.find((lane) => lane.id === 'comp-lane')!.id = 'replacement-comp-lane';
            project.takeLanes.lanes.find((lane) => lane.id === 'other-lane')!.id = 'comp-lane';
        });
        reloadSavedProject();
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        await expectReplayRefused('undo');
    });

    it.each(['clipSatellites', 'clipAutomationLanes'] as const)(
        'refuses a hydrated grouped split whose pre-split %s guard is missing',
        async (field) => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
            const otherTrack = createTrack({ id: 'other-track', name: 'Other track', kind: 'midi' });
            otherTrack.clips = [{ ...createClipFixture('clip-c', 8, 12), trackId: otherTrack.id }];
            trackStore.set({ ...trackStore.value!, tracks: [...trackStore.value!.tracks, otherTrack] });
            prepareAutomationMove();
            setEnvelope('clip-a', {
                clipId: 'clip-a',
                enabled: true,
                points: [{ id: 'captured-gain', beatOffset: 1, gainDb: -6 }],
            });
            flushAutomergeStorageWrites();
            await executeAppAction(
                { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2, rightClipId: 'clip-right' } },
                { source: 'manual', groupId: 'split-peer-guard' }
            );
            await executeAppAction(
                { type: 'removeClip', payload: { clipId: 'clip-c' } },
                { source: 'manual', groupId: 'split-peer-guard' }
            );
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
            );
            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(2)
            );

            const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
            if (!Array.isArray(saved.future)) {
                throw new TypeError('Expected saved grouped future');
            }
            const splitEntry = saved.future.find(
                (entry) => isRecord(entry) && isRecord(entry.action) && entry.action.type === 'splitClip'
            );
            delete savedSplitSnapshot(splitEntry, 'inverseAction', 'replacement')[field];
            delete savedSplitSnapshot(splitEntry, 'redoAction', 'expected')[field];
            sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
            reloadSavedProject();
            expect(undoHistoryStore.value?.future).toHaveLength(0);

            setEnvelope('clip-a', {
                clipId: 'clip-a',
                enabled: true,
                points: [{ id: 'peer-gain', beatOffset: 1, gainDb: -42 }],
            });
            flushAutomergeStorageWrites();
            await expectReplayRefused('redo');
        }
    );

    it('four repairs: never borrows a later group sibling to satisfy an absent split fragment', async () => {
        await persistSplitRemoveGroup();
        const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        if (!Array.isArray(saved.past)) {
            throw new TypeError('Expected saved split/remove entries');
        }
        saved.past.reverse();
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
        reloadSavedProject();
        expect(undoHistoryStore.value?.past).toHaveLength(2);
        await expectReplayRefused('undo');
    });

    it.each(['geometry', 'midi', 'gain', 'warp'] as const)(
        'four repairs: completed split/remove prefix preserves refusal after peer %s edits',
        async (change) => {
            await persistSplitRemoveGroup();
            syncPeerProject((project) => {
                if (change === 'geometry') {
                    project.tracks.tracks[0]!.clips[0]!.endBeat = 1.9;
                }
                if (change === 'midi') {
                    project.midi.notesByClipId['clip-a']![0]!.velocity = 42;
                }
                if (change === 'gain') {
                    project.gainEnvelopes.envelopes['clip-a']!.points[0]!.gainDb = -42;
                }
                if (change === 'warp') {
                    project.warpStates.states['clip-a']!.originalTempo = 123;
                }
            });
            reloadSavedProject();
            expect(undoHistoryStore.value?.past).toHaveLength(2);
            await expectReplayRefused('undo');
        }
    );

    it('four repairs: split/remove replay preserves a peer edit on the surviving left automation lane', async () => {
        await persistSplitRemoveGroup();
        syncPeerProject((project) => {
            project.automation.lanes.find((lane) => lane.clipId === 'clip-a')!.points[0]!.value = 0.42;
        });
        reloadSavedProject();
        const editedLanes = structuredClone(automationStore.value!.lanes.filter((lane) => lane.clipId === 'clip-a'));
        expect((await undo()).headConsumed).toBe(true);
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ startBeat: 0, endBeat: 4 });
        expect(automationStore.value!.lanes.filter((lane) => lane.clipId === 'clip-a')).toEqual(editedLanes);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(2)
        );
        reloadSavedProject();
        await redo();
        expect(automationStore.value!.lanes.filter((lane) => lane.clipId === 'clip-a')).toEqual(editedLanes);
    });

    it('refuses duplicated restored lane identities across a saved sequential ripple group before writes', async () => {
        await persistSequentialRippleGroup();
        const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        if (!Array.isArray(saved.past)) {
            throw new TypeError('Expected saved sequential ripple history');
        }
        const entry = saved.past[0];
        if (
            !isRecord(entry) ||
            !isRecord(entry.inverseAction) ||
            !isRecord(entry.inverseAction.payload) ||
            !isRecord(entry.inverseAction.payload.ripplePlan)
        ) {
            throw new TypeError('Expected first removed clip capture');
        }
        const lanes = entry.inverseAction.payload.ripplePlan.clipAutomationLanes;
        if (!Array.isArray(lanes) || !isRecord(lanes[0])) {
            throw new TypeError('Expected captured removed lane');
        }
        lanes[0].id = 'restored-prefix-lane';
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
        reloadSavedProject();
        expect(undoHistoryStore.value?.past).toHaveLength(2);
        await expectReplayRefused('undo');
    });

    it.each(['geometry', 'automation'] as const)(
        'refuses a peer %s change across a saved sequential ripple group without partial writes',
        async (change) => {
            await persistSequentialRippleGroup();
            syncPeerProject((project) => {
                if (change === 'geometry') {
                    const clip = project.tracks.tracks[0]?.clips.find((row) => row.id === 'clip-b');
                    if (!clip) {
                        throw new Error('Expected shared shifted clip');
                    }
                    clip.startBeat = 1.125;
                    clip.endBeat = 5.125;
                } else {
                    const point = project.automation.lanes.find((lane) => lane.id === 'shared-shifted-lane')?.points[0];
                    if (!point) {
                        throw new Error('Expected shared shifted automation');
                    }
                    point.value = 0.9;
                }
            });
            await expectReplayRefused('undo');
        }
    );

    it('four repairs: impossible saved ripple capture cannot shift a later peer clip', async () => {
        await persistRippleRemoval(false);
        syncPeerProject((project) => {
            const track = project.tracks.tracks.find((row) => row.id === TRACK_ID);
            if (!track) {
                throw new Error('Expected track');
            }
            track.clips.push(createClipFixture('peer-later', 10, 12));
        });
        const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        if (!Array.isArray(saved.past) || !isRecord(saved.past[0])) {
            throw new Error('Expected saved history');
        }
        const inverse = saved.past[0].inverseAction;
        if (!isRecord(inverse) || !isRecord(inverse.payload) || !isRecord(inverse.payload.ripplePlan)) {
            throw new Error('Expected ripple plan');
        }
        const shifts = inverse.payload.ripplePlan.shiftedClips;
        if (!Array.isArray(shifts)) {
            throw new TypeError('Expected shifts');
        }
        shifts.push({
            clipId: 'peer-later',
            origStartBeat: 11,
            origEndBeat: 13,
            automationDelta: -1,
            expectedAutomationLanes: [],
        });
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
        const beforeRaw = structuredClone(getCrdtDoc('root'));
        const beforeHeads = Automerge.getHeads(getCrdtDoc('root')!);
        reloadSavedProject();
        expect(getCrdtDoc('root')).toEqual(beforeRaw);
        expect(Automerge.getHeads(getCrdtDoc('root')!)).toEqual(beforeHeads);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toEqual([])
        );
        const mirror = sessionStorage.getItem(UNDO_SESSION_KEY);
        await expectReplayRefused('undo');
        expect(sessionStorage.getItem(UNDO_SESSION_KEY)).toBe(mirror);
        expect.soft(undoHistoryStore.value?.past).toHaveLength(0);
        expect.soft(clipOnTrack(TRACK_ID, 'peer-later')).toMatchObject({ startBeat: 10, endBeat: 12 });
        const raw = getCrdtDoc<{ tracks: { tracks: { clips: Clip[] }[] } }>('root');
        expect.soft(raw?.tracks.tracks[0]?.clips.find((clip) => clip.id === 'peer-later')).toMatchObject({
            startBeat: 10,
            endBeat: 12,
        });
    });

    it('rejects a saved non-ripple removal with a forged but geometrically valid shifted peer', async () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        trackStore.set({
            ...trackStore.value!,
            tracks: trackStore.value!.tracks.map((track) => ({
                ...track,
                clips: track.clips.map((clip) => (clip.id === 'clip-b' ? { ...clip, startBeat: 0, endBeat: 4 } : clip)),
            })),
        });
        flushAutomergeStorageWrites();
        await executeAppAction(
            { type: 'removeClip', payload: { clipId: 'clip-a', ripple: false } },
            { source: 'manual' }
        );
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
        );
        const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        const entries = saved.past as {
            action: { payload: { ripple: boolean } };
            inverseAction: { payload: { ripplePlan: { shiftedClips: unknown[] } } };
        }[];
        expect(entries[0]!.action.payload.ripple).toBe(false);
        expect(entries[0]!.inverseAction.payload.ripplePlan.shiftedClips).toEqual([]);
        entries[0]!.inverseAction.payload.ripplePlan.shiftedClips.push({
            clipId: 'clip-b',
            origStartBeat: 4,
            origEndBeat: 8,
            automationDelta: -4,
            expectedAutomationLanes: [],
        });
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
        const before = structuredClone(getCrdtDoc('root'));
        const beforeHeads = Automerge.getHeads(getCrdtDoc('root')!);
        reloadSavedProject();
        expect(getCrdtDoc('root')).toEqual(before);
        expect(Automerge.getHeads(getCrdtDoc('root')!)).toEqual(beforeHeads);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(undoHistoryStore.value?.future).toHaveLength(0);
        await expectReplayRefused('undo');
        expect(clipOnTrack(TRACK_ID, 'clip-b')).toMatchObject({ startBeat: 0, endBeat: 4 });
        expect(
            getCrdtDoc<PeerProject>('root')?.tracks.tracks[0]?.clips.find((clip) => clip.id === 'clip-b')
        ).toMatchObject({
            startBeat: 0,
            endBeat: 4,
        });
    });

    it('redoes a saved split after deletion shortens its index and peers prepend before the left fragment', async () => {
        await executeAppAction({
            type: 'splitClip',
            payload: { clipId: 'clip-a', beat: 2, rightClipId: 'clip-right' },
        });
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
        );
        reloadSavedProject();
        syncPeerProject((project) => project.tracks.tracks[0]!.clips.splice(1, 1));
        expect((await undo()).headConsumed).toBe(true);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
        );
        reloadSavedProject();
        syncPeerProject((project) =>
            project.tracks.tracks[0]!.clips.unshift(
                createClipFixture('peer-one', 20, 24),
                createClipFixture('peer-two', 24, 28)
            )
        );
        for (let cycle = 0; cycle < 2; cycle += 1) {
            await redo();
            expect(getCrdtDoc<PeerProject>('root')?.tracks.tracks[0]?.clips.map((clip) => clip.id)).toEqual([
                'peer-one',
                'peer-two',
                'clip-a',
                'clip-right',
            ]);
            expect(trackStore.value?.tracks[0]?.clips.map((clip) => clip.id)).toEqual([
                'peer-one',
                'peer-two',
                'clip-a',
                'clip-right',
            ]);
            expect(undoHistoryStore.value?.future).toHaveLength(0);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );
            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
            );
            reloadSavedProject();
        }
    });

    it.each([false, true])('restores saved split order after peer deletion and prepend: legacy=%s', async (legacy) => {
        syncPeerProject((project) => {
            project.tracks.tracks[0]!.clips.unshift(createClipFixture('predecessor', 12, 16));
        });
        await executeAppAction(
            { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2, rightClipId: 'clip-right' } },
            { source: 'manual' }
        );
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
        );
        if (legacy) {
            const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
            if (!Array.isArray(saved.past) || !isRecord(saved.past[0])) {
                throw new Error('Expected saved split');
            }
            for (const action of [saved.past[0].inverseAction, saved.past[0].redoAction]) {
                if (!isRecord(action) || !isRecord(action.payload)) {
                    throw new Error('Expected saved split payload');
                }
                for (const snapshot of [action.payload.expected, action.payload.replacement]) {
                    if (!isRecord(snapshot)) {
                        throw new Error('Expected saved split snapshot');
                    }
                    delete snapshot.rightClipOrder;
                }
            }
            sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
        }
        reloadSavedProject();
        syncPeerProject((project) => {
            const clips = project.tracks.tracks[0]!.clips;
            const right = clips.pop();
            if (!right || right.id !== 'clip-right') {
                throw new Error('Expected appended split fragment');
            }
            clips.splice(0, 1);
            clips.splice(1, 0, createClipFixture('between', 16, 20), { ...right });
        });
        const split = structuredClone(getCrdtDoc<PeerProject>('root'));
        expect(trackStore.value?.tracks[0]?.clips.map((clip) => clip.id)).toEqual([
            'clip-a',
            'between',
            'clip-right',
            'clip-b',
        ]);
        expect((await undo()).headConsumed).toBe(true);
        expect(trackStore.value?.tracks[0]?.clips.map((clip) => clip.id)).toEqual(['clip-a', 'between', 'clip-b']);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
        );
        reloadSavedProject();
        syncPeerProject((project) => {
            project.tracks.tracks[0]!.clips.unshift(
                createClipFixture('peer-one', 20, 24),
                createClipFixture('peer-two', 24, 28)
            );
        });
        for (let cycle = 0; cycle < 2; cycle += 1) {
            await redo();
            const expectedOrder = ['peer-one', 'peer-two', 'clip-a', 'between', 'clip-right', 'clip-b'];
            expect(getCrdtDoc<PeerProject>('root')?.tracks.tracks[0]?.clips.map((clip) => clip.id)).toEqual(
                expectedOrder
            );
            expect(trackStore.value?.tracks[0]?.clips.map((clip) => clip.id)).toEqual(expectedOrder);
            expect(
                getCrdtDoc<PeerProject>('root')?.tracks.tracks[0]?.clips.filter((clip) => !clip.id.startsWith('peer-'))
            ).toEqual(split?.tracks.tracks[0]?.clips);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expect(undoHistoryStore.value?.future).toHaveLength(0);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );
            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            const unsplitOrder = ['peer-one', 'peer-two', 'clip-a', 'between', 'clip-b'];
            expect(getCrdtDoc<PeerProject>('root')?.tracks.tracks[0]?.clips.map((clip) => clip.id)).toEqual(
                unsplitOrder
            );
            expect(trackStore.value?.tracks[0]?.clips.map((clip) => clip.id)).toEqual(unsplitOrder);
            expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ startBeat: 0, endBeat: 4 });
            expect(undoHistoryStore.value?.past).toHaveLength(0);
            expect(undoHistoryStore.value?.future).toHaveLength(1);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
            );
            reloadSavedProject();
        }
    });

    describe.each([false, true])('saved ripple shifted-owner freshness with grouped=%s', (grouped) => {
        it.each([
            'geometry',
            'track',
            'deleted-clip',
            'point',
            'deleted-lane',
            'clip-owner',
            'track-owner',
            'added-lane',
        ] as const)('refuses a synced shifted %s edit before every replay write', async (change) => {
            await persistRippleRemoval(grouped);
            syncPeerProject((project) => {
                const track = project.tracks.tracks.find((row) => row.id === TRACK_ID);
                const otherTrack = project.tracks.tracks.find((row) => row.id === 'other-track');
                const clip = track?.clips.find((row) => row.id === 'clip-b');
                const lane = project.automation.lanes.find((row) => row.id === 'shifted-lane');
                if (!track || !otherTrack || !clip || !lane) {
                    throw new Error('Expected genuine ripple-shifted owners');
                }
                if (change === 'geometry') {
                    clip.startBeat = 1;
                    clip.endBeat = 5;
                } else if (change === 'track') {
                    track.clips = track.clips.filter((row) => row.id !== clip.id);
                    otherTrack.clips.push({ ...clip, trackId: otherTrack.id });
                } else if (change === 'deleted-clip') {
                    track.clips = track.clips.filter((row) => row.id !== clip.id);
                    project.automation.lanes = project.automation.lanes.filter((row) => row.clipId !== clip.id);
                } else if (change === 'point') {
                    lane.points[0]!.beat = 0.75;
                    lane.points[0]!.value = 0.9;
                } else if (change === 'deleted-lane') {
                    project.automation.lanes = project.automation.lanes.filter((row) => row.id !== lane.id);
                } else if (change === 'clip-owner') {
                    lane.clipId = 'peer-clip';
                    lane.trackId = otherTrack.id;
                } else if (change === 'track-owner') {
                    lane.trackId = otherTrack.id;
                } else {
                    project.automation.lanes.push(automationLane('peer-added-shifted-lane', clip.id));
                }
            });
            await expectReplayRefused('undo');
        });

        it('round trips a genuine fractional automated ripple while preserving unrelated peer material', async () => {
            await persistRippleRemoval(grouped, true, true);
            syncPeerProject((project) => {
                const otherTrack = project.tracks.tracks.find((row) => row.id === 'other-track');
                const peerClip = otherTrack?.clips.find((row) => row.id === 'peer-clip');
                if (!otherTrack || !peerClip) {
                    throw new Error('Expected unrelated peer clip');
                }
                peerClip.name = 'Peer phrase';
                const lane = automationLane('peer-unrelated-lane', peerClip.id);
                project.automation.lanes.push({ ...lane, trackId: otherTrack.id });
            });
            setArrangementEventBus({ emit: () => Promise.resolve() });
            const tracksBeforeSelection = trackStore.value!.tracks;
            selectTrack('other-track');
            expect(trackStore.value?.tracks).toBe(tracksBeforeSelection);
            trackStore.set({
                ...trackStore.value!,
                ghostClips: [createClipFixture('local-ghost', 9, 10)],
            });
            const removedRaw = structuredClone(getCrdtDoc('root'));
            const peerLane = structuredClone(
                automationStore.value?.lanes.find((row) => row.id === 'peer-unrelated-lane')
            );
            for (let round = 0; round < 2; round += 1) {
                expect((await undo()).headConsumed).toBe(true);
                expect(clipOnTrack(TRACK_ID, 'clip-b')).toMatchObject({ startBeat: 4.125, endBeat: 8.125 });
                expect(
                    automationStore.value?.lanes
                        .find((row) => row.id === 'shifted-lane')
                        ?.points.map((point) => point.beat)
                ).toEqual([4.625, 7.625]);
                expect(clipOnTrack('other-track', 'peer-clip')?.name).toBe('Peer phrase');
                expect(automationStore.value?.lanes.find((row) => row.id === 'peer-unrelated-lane')).toEqual(peerLane);
                expect(trackStore.value?.selectedTrackId).toBe('other-track');
                expect(trackStore.value?.ghostClips).toEqual([createClipFixture('local-ghost', 9, 10)]);
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(
                        grouped ? 2 : 1
                    )
                );
                if (round === 1) {
                    reloadSavedProject();
                }
                await redo();
                expect(getCrdtDoc('root')).toEqual(removedRaw);
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(
                        grouped ? 2 : 1
                    )
                );
                if (round === 0) {
                    reloadSavedProject();
                    trackStore.set({
                        ...trackStore.value!,
                        selectedTrackId: 'other-track',
                        ghostClips: [createClipFixture('local-ghost', 9, 10)],
                    });
                }
            }
        });

        it.each([false, true])(
            'reads historical absent automation captures and authenticates an empty scope=%s',
            async (empty) => {
                await persistRippleRemoval(grouped, !empty);
                const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
                if (!Array.isArray(saved.past)) {
                    throw new TypeError('Expected saved ripple history');
                }
                for (const entry of saved.past) {
                    if (
                        !isRecord(entry) ||
                        !isRecord(entry.inverseAction) ||
                        !isRecord(entry.inverseAction.payload) ||
                        !isRecord(entry.inverseAction.payload.ripplePlan) ||
                        !Array.isArray(entry.inverseAction.payload.ripplePlan.shiftedClips)
                    ) {
                        throw new TypeError('Expected saved shifted captures');
                    }
                    for (const shifted of entry.inverseAction.payload.ripplePlan.shiftedClips) {
                        if (!isRecord(shifted)) {
                            throw new TypeError('Expected saved shifted row');
                        }
                        delete shifted.expectedAutomationLanes;
                    }
                }
                sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
                reloadSavedProject();
                expect(undoHistoryStore.value?.past).toHaveLength(grouped ? 2 : 1);
                if (empty) {
                    expect((await undo()).headConsumed).toBe(true);
                    expect(clipOnTrack(TRACK_ID, 'clip-b')).toMatchObject({ startBeat: 4, endBeat: 8 });
                    await redo();
                    expect(clipOnTrack(TRACK_ID, 'clip-b')).toMatchObject({ startBeat: 0, endBeat: 4 });
                } else {
                    await expectReplayRefused('undo');
                }
            }
        );

        it('refreshes the saved automated ripple capture for the actual Redo before the next Undo', async () => {
            await persistRippleRemoval(grouped, true, true);
            expect((await undo()).headConsumed).toBe(true);
            syncPeerProject((project) => {
                const lane = project.automation.lanes.find((row) => row.id === 'shifted-lane');
                if (!lane) {
                    throw new Error('Expected restored automation owner');
                }
                lane.points[0]!.beat = 4.875;
                lane.points[0]!.value = 0.9;
            });
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(
                    grouped ? 2 : 1
                )
            );
            reloadSavedProject();
            await redo();
            expect(automationStore.value?.lanes.find((row) => row.id === 'shifted-lane')?.points[0]).toMatchObject({
                beat: 0.875,
                value: 0.9,
            });
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(
                    grouped ? 2 : 1
                )
            );
            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            expect(automationStore.value?.lanes.find((row) => row.id === 'shifted-lane')?.points[0]).toMatchObject({
                beat: 4.875,
                value: 0.9,
            });
            expect(clipOnTrack(TRACK_ID, 'clip-b')).toMatchObject({ startBeat: 4.125, endBeat: 8.125 });
        });

        it.each(['foreign-track', 'unsupported-curve', 'duplicate-shift', 'unknown-field'] as const)(
            'rejects a genuine saved shifted capture changed to %s before hydration writes',
            async (corruption) => {
                await persistRippleRemoval(grouped);
                const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
                if (!Array.isArray(saved.past)) {
                    throw new TypeError('Expected saved ripple entry');
                }
                const entry = saved.past.find(
                    (candidate) =>
                        isRecord(candidate) &&
                        isRecord(candidate.action) &&
                        isRecord(candidate.action.payload) &&
                        candidate.action.payload.clipId === 'clip-a'
                );
                if (
                    !isRecord(entry) ||
                    !isRecord(entry.inverseAction) ||
                    !isRecord(entry.inverseAction.payload) ||
                    !isRecord(entry.inverseAction.payload.ripplePlan)
                ) {
                    throw new TypeError('Expected genuine captured ripple plan');
                }
                const plan = entry.inverseAction.payload.ripplePlan;
                if (!Array.isArray(plan.shiftedClips) || !isRecord(plan.shiftedClips[0])) {
                    throw new TypeError('Expected genuine shifted clip');
                }
                const shifted = plan.shiftedClips[0];
                if (!Array.isArray(shifted.expectedAutomationLanes) || !isRecord(shifted.expectedAutomationLanes[0])) {
                    throw new TypeError('Expected genuine shifted automation capture');
                }
                if (corruption === 'foreign-track') {
                    shifted.expectedAutomationLanes[0].trackId = 'other-track';
                } else if (corruption === 'unsupported-curve') {
                    const points = shifted.expectedAutomationLanes[0].points;
                    if (!Array.isArray(points) || !isRecord(points[0])) {
                        throw new TypeError('Expected captured automation point');
                    }
                    points[0].curve = 'unsupported';
                } else if (corruption === 'duplicate-shift') {
                    plan.shiftedClips.push(structuredClone(shifted));
                } else {
                    shifted.unrecordedOwner = 'peer-clip';
                }
                sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
                const raw = structuredClone(getCrdtDoc('root'));
                reloadSavedProject();
                expect(undoHistoryStore.value?.past).toEqual([]);
                expect(getCrdtDoc('root')).toEqual(raw);
                await expectReplayRefused('undo');
            }
        );
    });

    describe.each([false, true])('saved removal owner freshness with grouped=%s', (grouped) => {
        it.each([0, 1])(
            'rejects a foreign automation track owner in captured lane %s before hydration and Undo',
            async (laneIndex) => {
                const { saved, plan } = await persistRemovalWithDistinctOwners(grouped);
                const otherTrack = createTrack({ id: 'other-track', name: 'Other track', kind: 'midi' });
                trackStore.set({ ...trackStore.value!, tracks: [...trackStore.value!.tracks, otherTrack] });
                if (!Array.isArray(plan.clipAutomationLanes) || !isRecord(plan.clipAutomationLanes[laneIndex])) {
                    throw new Error('Expected a captured removal automation lane');
                }
                expect(plan.clipAutomationLanes[laneIndex].trackId).toBe(TRACK_ID);
                plan.clipAutomationLanes[laneIndex].trackId = otherTrack.id;
                sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));

                reloadSavedProject();
                expect(undoHistoryStore.value?.past).toEqual([]);
                expect(undoHistoryStore.value?.future).toEqual([]);
                const beforeRaw = structuredClone(getCrdtDoc('root'));
                const beforeHeads = Automerge.getHeads(getCrdtDoc('root')!);
                const beforeOwners = ownerProjections();
                const beforeHistory = structuredClone(undoHistoryStore.value);

                expect((await undo()).headConsumed).toBe(false);
                expect(getCrdtDoc('root')).toEqual(beforeRaw);
                expect(Automerge.getHeads(getCrdtDoc('root')!)).toEqual(beforeHeads);
                projectCrdtToStores({ resetProjections: true });
                expect(ownerProjections()).toEqual(beforeOwners);
                expect(undoHistoryStore.value).toEqual(beforeHistory);
                expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeUndefined();
                if (grouped) {
                    expect(clipOnTrack(TRACK_ID, 'clip-c')).toBeUndefined();
                }
            }
        );

        it('refuses a later clip identity recreated by a synced peer on another track before any replay write', async () => {
            await persistRemovalWithDistinctOwners(grouped);
            reloadSavedProject();
            expect(undoHistoryStore.value?.past).toHaveLength(grouped ? 2 : 1);
            const peerTrack = createTrack({ id: 'peer-track', name: 'Peer track', kind: 'midi' });
            const peerClip = {
                ...createClipFixture('clip-a', 12.5, 16.75),
                trackId: peerTrack.id,
                name: 'Peer recreation',
            };
            peerTrack.clips = [peerClip];
            syncPeerProject((project) => {
                project.tracks.tracks.push(peerTrack);
            });
            expect(clipOnTrack(peerTrack.id, 'clip-a')).toEqual(peerClip);
            expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeUndefined();
            const beforeRaw = structuredClone(getCrdtDoc('root'));
            const beforeHeads = Automerge.getHeads(getCrdtDoc('root')!);
            const beforeOwners = ownerProjections();
            const beforeHistory = structuredClone(undoHistoryStore.value);
            const writes = [
                vi.spyOn(trackStore, 'set'),
                vi.spyOn(midiStore, 'set'),
                vi.spyOn(gainEnvelopeStore, 'set'),
                vi.spyOn(warpStateStore, 'set'),
                vi.spyOn(automationStore, 'set'),
                vi.spyOn(takeLaneStore, 'set'),
                vi.spyOn(undoHistoryStore, 'set'),
            ];
            try {
                expect((await undo()).headConsumed).toBe(false);
                expect(getCrdtDoc('root')).toEqual(beforeRaw);
                expect(Automerge.getHeads(getCrdtDoc('root')!)).toEqual(beforeHeads);
                expect(ownerProjections()).toEqual(beforeOwners);
                expect(undoHistoryStore.value).toEqual(beforeHistory);
                expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeUndefined();
                if (grouped) {
                    expect(clipOnTrack(TRACK_ID, 'clip-c')).toBeUndefined();
                }
                for (const write of writes) {
                    expect(write).not.toHaveBeenCalled();
                }
            } finally {
                for (const write of writes) {
                    write.mockRestore();
                }
            }
            projectCrdtToStores({ resetProjections: true });
            expect(ownerProjections()).toEqual(beforeOwners);
            expect(clipOnTrack(peerTrack.id, 'clip-a')).toEqual(peerClip);
        });

        it('restores captured target owners while keeping later peer owners and current selection and ghosts', async () => {
            midiStore.set({
                probabilitySeed: 1,
                notesByClipId: {
                    'clip-a': [{ id: 'captured-note', pitch: 60, startBeat: 0, duration: 1, velocity: 90 }],
                },
                ccByClipId: { 'clip-a': [{ id: 'captured-cc', controller: 1, value: 20, beat: 0, channel: 1 }] },
                pitchBendByClipId: { 'clip-a': [{ id: 'captured-pb', value: 0.2, beat: 0, channel: 1 }] },
            });
            const { original } = await persistRemovalWithDistinctOwners(grouped);
            reloadSavedProject();
            const peer = createTrack({ id: 'peer-track', name: 'Peer track', kind: 'audio' });
            const ghost = { ...createClipFixture('current-ghost', 16, 20), isGhost: true };
            trackStore.set({
                ...trackStore.value!,
                tracks: [...trackStore.value!.tracks, peer],
                selectedTrackId: peer.id,
                ghostClips: [ghost],
            });
            midiStore.set({
                ...midiStore.value!,
                notesByClipId: {
                    ...midiStore.value!.notesByClipId,
                    'clip-b': [{ id: 'peer-note', pitch: 67, startBeat: 1, duration: 0.5, velocity: 79 }],
                },
            });
            setEnvelope('clip-b', {
                clipId: 'clip-b',
                enabled: true,
                points: [{ id: 'peer-gain', beatOffset: 0, gainDb: -12 }],
            });
            setWarpState('clip-b', {
                enabled: true,
                markers: [{ id: 'peer-warp', originalBeat: 0, warpedBeat: 2 }],
                stretchMode: 'repitch',
                originalTempo: 120,
            });
            const peerAutomation = automationStore.value!.lanes.map((lane) => ({ ...lane, enabled: false }));
            automationStore.set({ lanes: peerAutomation });
            flushAutomergeStorageWrites();
            const removedRaw = structuredClone(getCrdtDoc('root'));
            const removedOwners = ownerProjections();
            for (let round = 0; round < 2; round += 1) {
                expect((await undo()).headConsumed).toBe(true);
                expect(clipOnTrack(TRACK_ID, 'clip-a')).toEqual(original.tracks!.tracks[0]!.clips[0]);
                expect(gainEnvelopeStore.value?.envelopes['clip-a']).toEqual(original.gain?.envelopes['clip-a']);
                expect(warpStateStore.value?.states['clip-a']).toEqual(original.warp?.states['clip-a']);
                expect(midiStore.value?.notesByClipId['clip-a']).toEqual(original.midi?.notesByClipId['clip-a']);
                expect(midiStore.value?.ccByClipId['clip-a']).toEqual(original.midi?.ccByClipId['clip-a']);
                expect(midiStore.value?.pitchBendByClipId['clip-a']).toEqual(
                    original.midi?.pitchBendByClipId['clip-a']
                );
                expect(midiStore.value?.notesByClipId['clip-b']).toEqual(removedOwners.midi?.notesByClipId['clip-b']);
                expect(gainEnvelopeStore.value?.envelopes['clip-b']).toEqual(removedOwners.gain?.envelopes['clip-b']);
                expect(warpStateStore.value?.states['clip-b']).toEqual(removedOwners.warp?.states['clip-b']);
                expect(automationStore.value?.lanes).toEqual([
                    ...peerAutomation,
                    ...original.automation!.lanes.slice(0, 2),
                ]);
                expect(trackStore.value?.selectedTrackId).toBe(peer.id);
                expect(trackStore.value?.ghostClips).toEqual([ghost]);
                expect(getCrdtDoc('root')).toMatchObject({
                    midi: midiStore.value,
                    gainEnvelopes: gainEnvelopeStore.value,
                    warpStates: warpStateStore.value,
                    automation: automationStore.value,
                });
                expect(undoHistoryStore.value?.past).toEqual([]);
                expect(undoHistoryStore.value?.future).toHaveLength(grouped ? 2 : 1);
                await redo();
                expect(getCrdtDoc('root')).toEqual(removedRaw);
                expect(ownerProjections()).toEqual(removedOwners);
                expect(undoHistoryStore.value?.past).toHaveLength(grouped ? 2 : 1);
                expect(undoHistoryStore.value?.future).toEqual([]);
            }
        });

        it.each(['notes', 'controlChanges', 'pitchBends', 'gain', 'warp', 'automation'] as const)(
            'refuses later target %s before any replay write and keeps the history pending',
            async (owner) => {
                midiStore.set({
                    probabilitySeed: 1,
                    notesByClipId: {
                        'clip-a': [{ id: 'captured-note', pitch: 60, startBeat: 0, duration: 1, velocity: 90 }],
                    },
                    ccByClipId: { 'clip-a': [{ id: 'captured-cc', controller: 1, value: 20, beat: 0, channel: 1 }] },
                    pitchBendByClipId: { 'clip-a': [{ id: 'captured-pb', value: 0.2, beat: 0, channel: 1 }] },
                });
                await persistRemovalWithDistinctOwners(grouped);
                hydrateProductionContracts();
                expect(undoHistoryStore.value?.past).toHaveLength(grouped ? 2 : 1);

                const midi = midiStore.value!;
                if (owner === 'notes') {
                    midiStore.set({
                        ...midi,
                        notesByClipId: {
                            ...midi.notesByClipId,
                            'clip-a': [{ id: 'later-note', pitch: 64, startBeat: 0, duration: 1, velocity: 75 }],
                        },
                    });
                } else if (owner === 'controlChanges') {
                    midiStore.set({
                        ...midi,
                        ccByClipId: {
                            ...midi.ccByClipId,
                            'clip-a': [{ id: 'later-cc', controller: 1, value: 75, beat: 0, channel: 1 }],
                        },
                    });
                } else if (owner === 'pitchBends') {
                    midiStore.set({
                        ...midi,
                        pitchBendByClipId: {
                            ...midi.pitchBendByClipId,
                            'clip-a': [{ id: 'later-pb', value: 0.75, beat: 0, channel: 1 }],
                        },
                    });
                } else if (owner === 'gain') {
                    setEnvelope('clip-a', {
                        clipId: 'clip-a',
                        enabled: true,
                        points: [{ id: 'later-gain', beatOffset: 0, gainDb: -3 }],
                    });
                } else if (owner === 'warp') {
                    setWarpState('clip-a', {
                        enabled: true,
                        markers: [{ id: 'later-warp', originalBeat: 0, warpedBeat: 1 }],
                        stretchMode: 'repitch',
                        originalTempo: 120,
                    });
                } else {
                    automationStore.set({
                        lanes: [...automationStore.value!.lanes, automationLane('later-lane', 'clip-a')],
                    });
                }
                flushAutomergeStorageWrites();
                const beforeRaw = structuredClone(getCrdtDoc('root'));
                const beforeHeads = Automerge.getHeads(getCrdtDoc('root')!);
                const beforeOwners = ownerProjections();
                const beforeHistory = structuredClone(undoHistoryStore.value);
                const writes = [
                    vi.spyOn(trackStore, 'set'),
                    vi.spyOn(midiStore, 'set'),
                    vi.spyOn(gainEnvelopeStore, 'set'),
                    vi.spyOn(warpStateStore, 'set'),
                    vi.spyOn(automationStore, 'set'),
                    vi.spyOn(takeLaneStore, 'set'),
                    vi.spyOn(undoHistoryStore, 'set'),
                ];
                try {
                    expect((await undo()).headConsumed).toBe(false);
                    expect(getCrdtDoc('root')).toEqual(beforeRaw);
                    expect(Automerge.getHeads(getCrdtDoc('root')!)).toEqual(beforeHeads);
                    expect(ownerProjections()).toEqual(beforeOwners);
                    expect(undoHistoryStore.value).toEqual(beforeHistory);
                    expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeUndefined();
                    if (grouped) {
                        expect(clipOnTrack(TRACK_ID, 'clip-c')).toBeUndefined();
                    }
                    for (const write of writes) {
                        expect(write).not.toHaveBeenCalled();
                    }
                } finally {
                    for (const write of writes) {
                        write.mockRestore();
                    }
                }
            }
        );
    });

    it('rejects duplicate MIDI note identities in a persisted removeClip capture before hydration and Undo', async () => {
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: {
                'clip-a': [{ id: 'captured-note', pitch: 60, startBeat: 0, duration: 1, velocity: 90 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        flushAutomergeStorageWrites();
        await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' });
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
        );

        const persisted = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        if (!Array.isArray(persisted.past)) {
            throw new TypeError('Expected saved removal entries');
        }
        const entry = persisted.past[0];
        if (!isRecord(entry) || !isRecord(entry.inverseAction) || !isRecord(entry.inverseAction.payload)) {
            throw new Error('Expected saved removal inverse');
        }
        const snapshot = entry.inverseAction.payload.midiNotesSnapshot;
        if (!Array.isArray(snapshot) || !isRecord(snapshot[0])) {
            throw new Error('Expected captured MIDI note');
        }
        expect(snapshot).toHaveLength(1);
        snapshot.push({ ...snapshot[0], pitch: 61 });
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(persisted));

        hydrateProductionContracts();
        const hydratedPast = undoHistoryStore.value?.past.length;
        const undoResult = await undo();
        const rawNotes = getCrdtDoc<{
            midi: { notesByClipId: Record<string, { id: string; pitch: number }[]> };
        }>('root')?.midi.notesByClipId['clip-a'];
        const observed = {
            hydratedPast,
            undoResult,
            clipRestored: clipOnTrack(TRACK_ID, 'clip-a') !== undefined,
            projectedNotes: midiStore.value?.notesByClipId['clip-a']?.map(({ id, pitch }) => ({ id, pitch })),
            rawNotes: rawNotes?.map(({ id, pitch }) => ({ id, pitch })),
            historyPast: undoHistoryStore.value?.past.length,
            historyFuture: undoHistoryStore.value?.future.length,
        };
        expect(observed).toEqual({
            hydratedPast: 0,
            undoResult: { headConsumed: false },
            clipRestored: false,
            projectedNotes: undefined,
            rawNotes: undefined,
            historyPast: 0,
            historyFuture: 0,
        });
    });

    describe.each(['midiNotesSnapshot', 'midiCcSnapshot', 'midiPitchBendSnapshot'] as const)(
        'saved restoreClip %s owner admission',
        (field) => {
            it.each(['malformed', 'missing', 'duplicate'] as const)(
                'drops a %s required capture before hydration or Undo writes',
                async (corruption) => {
                    midiStore.set({
                        probabilitySeed: 1,
                        notesByClipId: {
                            'clip-a': [{ id: 'note', pitch: 60, startBeat: 0, duration: 1, velocity: 90 }],
                        },
                        ccByClipId: { 'clip-a': [{ id: 'cc', controller: 1, value: 64, beat: 0.5, channel: 1 }] },
                        pitchBendByClipId: { 'clip-a': [{ id: 'pb', value: 256, beat: 0.75, channel: 1 }] },
                    });
                    flushAutomergeStorageWrites();
                    await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' });
                    await vi.waitFor(() =>
                        expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
                    );
                    const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
                    if (!Array.isArray(saved.past)) {
                        throw new TypeError('Expected saved removal entries');
                    }
                    const entry = saved.past[0];
                    if (!isRecord(entry) || !isRecord(entry.inverseAction) || !isRecord(entry.inverseAction.payload)) {
                        throw new Error('Expected saved removal inverse');
                    }
                    const payload = entry.inverseAction.payload;
                    if (corruption === 'missing') {
                        delete payload[field];
                    } else if (corruption === 'malformed') {
                        payload[field] = [{ id: 'incomplete-row' }];
                    } else {
                        const rows = payload[field];
                        if (!Array.isArray(rows) || !isRecord(rows[0])) {
                            throw new Error('Expected captured MIDI row');
                        }
                        rows.push({ ...rows[0] });
                    }
                    sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
                    reloadSavedProject();
                    expect(undoHistoryStore.value?.past).toEqual([]);
                    await expectReplayRefused('undo');
                }
            );
        }
    );

    it.each([
        {
            name: 'gain envelope point',
            corrupt: (satellite: {
                gainEnvelope: { points: { gainDb: unknown }[] };
                warpState: { markers: { originalBeat: unknown }[] };
            }) => {
                satellite.gainEnvelope.points[0]!.gainDb = 'bad';
            },
        },
        {
            name: 'warp marker',
            corrupt: (satellite: {
                gainEnvelope: { points: { gainDb: unknown }[] };
                warpState: { markers: { originalBeat: unknown }[] };
            }) => {
                satellite.warpState.markers[0]!.originalBeat = 'bad';
            },
        },
    ])('rejects a malformed persisted removeClip $name before real undo writes', async ({ corrupt }) => {
        setEnvelope('clip-a', {
            clipId: 'clip-a',
            enabled: true,
            points: [{ id: 'envelope-point-a', beatOffset: 0, gainDb: -6 }],
        });
        setWarpState('clip-a', {
            enabled: true,
            markers: [{ id: 'warp-marker-a', originalBeat: 0, warpedBeat: 0.5 }],
            stretchMode: 'repitch',
            originalTempo: 120,
        });
        flushAutomergeStorageWrites();
        await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' });
        await vi.waitFor(() =>
            expect((parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past as unknown[]).length).toBe(1)
        );

        const persisted = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        const entries = persisted.past as {
            inverseAction: {
                payload: {
                    ripplePlan: {
                        clipSatellites: {
                            gainEnvelope: { points: { gainDb: unknown }[] };
                            warpState: { markers: { originalBeat: unknown }[] };
                        }[];
                    };
                };
            };
        }[];
        const satellite = entries[0]!.inverseAction.payload.ripplePlan.clipSatellites[0]!;
        expect(satellite.gainEnvelope.points[0]?.gainDb).toBe(-6);
        expect(satellite.warpState.markers[0]?.originalBeat).toBe(0);
        corrupt(satellite);
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(persisted));

        const beforeRaw = structuredClone(getCrdtDoc('root'));
        const beforeGainProjection = structuredClone(gainEnvelopeStore.value);
        const beforeWarpProjection = structuredClone(warpStateStore.value);
        hydrateProductionContracts();
        expect(undoStore.value?.past).toHaveLength(0);
        await undo();
        expect(getCrdtDoc('root')).toEqual(beforeRaw);
        expect(gainEnvelopeStore.value).toEqual(beforeGainProjection);
        expect(warpStateStore.value).toEqual(beforeWarpProjection);
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeUndefined();
    });

    it.each(['gain', 'warp'] as const)(
        'rejects a saved removeClip with duplicate %s satellite identities before real Undo',
        async (owner) => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
            trackStore.set({ ...trackStore.value!, selectedTrackId: null });
            setEnvelope('clip-a', {
                clipId: 'clip-a',
                enabled: true,
                points: [
                    { id: 'gain-a', beatOffset: 0, gainDb: -6 },
                    { id: 'gain-b', beatOffset: 2, gainDb: -12 },
                ],
            });
            setWarpState('clip-a', {
                enabled: true,
                markers: [
                    { id: 'warp-a', originalBeat: 0, warpedBeat: 0.5 },
                    { id: 'warp-b', originalBeat: 2, warpedBeat: 2.5 },
                ],
                stretchMode: 'repitch',
                originalTempo: 120,
            });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            const original = ownerProjections();
            expectValidProject();
            await executeAppAction(
                { type: 'removeClip', payload: { clipId: 'clip-a', ripple: false } },
                { source: 'manual' }
            );
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );
            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            expect(ownerProjections()).toEqual(original);
            await redo();
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );
            reloadSavedProject();
            expectValidProject();

            const persisted = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
            const entries = persisted.past as {
                inverseAction: {
                    payload: {
                        ripplePlan: {
                            clipSatellites: {
                                gainEnvelope: { points: { id: string }[] };
                                warpState: { markers: { id: string }[] };
                            }[];
                        };
                    };
                };
            }[];
            const satellite = entries[0]!.inverseAction.payload.ripplePlan.clipSatellites[0]!;
            const rows = owner === 'gain' ? satellite.gainEnvelope.points : satellite.warpState.markers;
            expect(rows).toHaveLength(2);
            expect(rows[0]!.id).not.toBe(rows[1]!.id);
            rows[1]!.id = rows[0]!.id;
            sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(persisted));
            reloadSavedProject();
            expect(undoHistoryStore.value?.past).toEqual([]);
            await expectReplayRefused('undo');
            expectValidProject();
        }
    );

    it('restores real gain and warp captures after removal, persistence, and fresh hydration', async () => {
        const envelope = {
            clipId: 'clip-a',
            enabled: true,
            points: [{ id: 'envelope-point-a', beatOffset: 0, gainDb: -6 }],
        };
        const warpState = {
            enabled: true,
            markers: [{ id: 'warp-marker-a', originalBeat: 0, warpedBeat: 0.5 }],
            stretchMode: 'repitch' as const,
            originalTempo: 120,
        };
        setEnvelope('clip-a', envelope);
        setWarpState('clip-a', warpState);
        flushAutomergeStorageWrites();

        await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' });
        await vi.waitFor(() =>
            expect((parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past as unknown[]).length).toBe(1)
        );
        expect(gainEnvelopeStore.value?.envelopes['clip-a']).toBeUndefined();
        expect(warpStateStore.value?.states['clip-a']).toBeUndefined();

        hydrateProductionContracts();
        expect(undoStore.value?.past).toHaveLength(1);
        await undo();
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeDefined();
        expect(gainEnvelopeStore.value?.envelopes['clip-a']).toEqual(envelope);
        expect(warpStateStore.value?.states['clip-a']).toEqual(warpState);
        expect(
            getCrdtDoc<{
                gainEnvelopes: { envelopes: Record<string, unknown> };
                warpStates: { states: Record<string, unknown> };
            }>('root')
        ).toMatchObject({
            gainEnvelopes: { envelopes: { 'clip-a': envelope } },
            warpStates: { states: { 'clip-a': warpState } },
        });

        await redo();
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeUndefined();
        expect(gainEnvelopeStore.value?.envelopes['clip-a']).toBeUndefined();
        expect(warpStateStore.value?.states['clip-a']).toBeUndefined();
        expect(
            getCrdtDoc<{
                gainEnvelopes: { envelopes: Record<string, unknown> };
                warpStates: { states: Record<string, unknown> };
            }>('root')
        ).toMatchObject({ gainEnvelopes: { envelopes: {} }, warpStates: { states: {} } });
    });

    it('restores every removed clip automation lane from real persisted capture through Undo and Redo', async () => {
        const removedLanes = [automationLane('clip-lane-a', 'clip-a'), automationLane('clip-lane-b', 'clip-a')];
        removedLanes[1]!.points[0]!.value = 0.75;
        const unrelatedLane = automationLane('unrelated-lane');
        automationStore.set({ lanes: [...removedLanes, unrelatedLane] });
        setEnvelope('clip-a', {
            clipId: 'clip-a',
            enabled: true,
            points: [{ id: 'gain-a', beatOffset: 0, gainDb: -6 }],
        });
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: { 'clip-a': [{ id: 'note-a', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        flushAutomergeStorageWrites();

        await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' });
        await vi.waitFor(() =>
            expect((parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past as unknown[]).length).toBe(1)
        );
        expect(persistedInverse().payload.ripplePlan).toMatchObject({ clipAutomationLanes: removedLanes });
        const shiftedUnrelatedLane = structuredClone(automationStore.value?.lanes[0]);
        expect(automationStore.value?.lanes).toEqual([shiftedUnrelatedLane]);
        hydrateProductionContracts();
        expect(undoStore.value?.past).toHaveLength(1);
        await undo();
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeDefined();
        expect(automationStore.value?.lanes).toEqual([unrelatedLane, ...removedLanes]);
        expect(getCrdtDoc<{ automation: { lanes: AutomationLane[] } }>('root')?.automation.lanes).toEqual([
            unrelatedLane,
            ...removedLanes,
        ]);
        expect(midiStore.value?.notesByClipId['clip-a']).toHaveLength(1);
        expect(gainEnvelopeStore.value?.envelopes['clip-a']?.points[0]?.gainDb).toBe(-6);
        expect(undoStore.value?.future).toHaveLength(1);

        await redo();
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeUndefined();
        expect(automationStore.value?.lanes).toEqual([shiftedUnrelatedLane]);
        expect(getCrdtDoc<{ automation: { lanes: AutomationLane[] } }>('root')?.automation.lanes).toEqual([
            shiftedUnrelatedLane,
        ]);
        expect(undoStore.value?.past).toHaveLength(1);
    });

    it.each([
        { name: 'duplicate captured sibling identity', replacementId: 'clip-lane-a', replaceBoth: false },
        {
            name: 'captured siblings colliding with a resident lane',
            replacementId: 'unrelated-lane',
            replaceBoth: true,
        },
    ])(
        'rejects saved removeClip with $name before Undo can consume history',
        async ({ replacementId, replaceBoth }) => {
            const first = automationLane('clip-lane-a', 'clip-a');
            const second = automationLane('clip-lane-b', 'clip-a');
            second.points[0]!.value = 0.75;
            automationStore.set({ lanes: [first, second, automationLane('unrelated-lane')] });
            flushAutomergeStorageWrites();

            await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' });
            await vi.waitFor(() =>
                expect(
                    (parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past as unknown[]).length
                ).toBe(1)
            );
            const persisted = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
            const entries = persisted.past as {
                inverseAction: { payload: { ripplePlan: { clipAutomationLanes: { id: string }[] } } };
            }[];
            const captured = entries[0]!.inverseAction.payload.ripplePlan.clipAutomationLanes;
            expect(captured.map((lane) => lane.id)).toEqual(['clip-lane-a', 'clip-lane-b']);
            if (replaceBoth) {
                captured[0]!.id = replacementId;
            }
            captured[1]!.id = replacementId;
            sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(persisted));

            const beforeRaw = structuredClone(getCrdtDoc('root'));
            const beforeTrack = structuredClone(trackStore.value);
            const beforeMidi = structuredClone(midiStore.value);
            const beforeGain = structuredClone(gainEnvelopeStore.value);
            const beforeWarp = structuredClone(warpStateStore.value);
            const beforeTakes = structuredClone(takeLaneStore.value);
            const beforeAutomation = structuredClone(automationStore.value);
            hydrateProductionContracts();
            expect(undoHistoryStore.value?.past).toEqual([]);
            expect(undoHistoryStore.value?.future).toEqual([]);
            const hydratedHistory = structuredClone(undoHistoryStore.value);

            expect((await undo()).headConsumed).toBe(false);
            expect(getCrdtDoc('root')).toEqual(beforeRaw);
            expect(trackStore.value).toEqual(beforeTrack);
            expect(midiStore.value).toEqual(beforeMidi);
            expect(gainEnvelopeStore.value).toEqual(beforeGain);
            expect(warpStateStore.value).toEqual(beforeWarp);
            expect(takeLaneStore.value).toEqual(beforeTakes);
            expect(automationStore.value).toEqual(beforeAutomation);
            expect(undoHistoryStore.value).toEqual(hydratedHistory);
        }
    );

    it.each([
        {
            name: 'point value',
            corrupt: (lane: Record<string, unknown>) => {
                (lane.points as { value: unknown }[])[0]!.value = 'bad';
            },
        },
        {
            name: 'point curve',
            corrupt: (lane: Record<string, unknown>) => {
                (lane.points as { curve: unknown }[])[0]!.curve = 'bad';
            },
        },
    ])(
        'rejects a persisted removeClip with malformed automation $name before real Undo writes',
        async ({ corrupt }) => {
            const removedLanes = [automationLane('clip-lane-a', 'clip-a'), automationLane('clip-lane-b', 'clip-a')];
            const unrelatedLane = automationLane('unrelated-lane');
            automationStore.set({ lanes: [...removedLanes, unrelatedLane] });
            setEnvelope('clip-a', {
                clipId: 'clip-a',
                enabled: true,
                points: [{ id: 'gain-a', beatOffset: 0, gainDb: -6 }],
            });
            midiStore.set({
                probabilitySeed: 1,
                notesByClipId: { 'clip-a': [{ id: 'note-a', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }] },
                ccByClipId: {},
                pitchBendByClipId: {},
            });
            flushAutomergeStorageWrites();

            await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' });
            await vi.waitFor(() =>
                expect(
                    (parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past as unknown[]).length
                ).toBe(1)
            );
            const persisted = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
            const entries = persisted.past as {
                inverseAction: { payload: { ripplePlan: { clipAutomationLanes: Record<string, unknown>[] } } };
            }[];
            expect(entries[0]!.inverseAction.payload.ripplePlan.clipAutomationLanes).toHaveLength(2);
            corrupt(entries[0]!.inverseAction.payload.ripplePlan.clipAutomationLanes[0]!);
            sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(persisted));

            const beforeRaw = structuredClone(getCrdtDoc('root'));
            const beforeTrack = structuredClone(trackStore.value);
            const beforeMidi = structuredClone(midiStore.value);
            const beforeGain = structuredClone(gainEnvelopeStore.value);
            const beforeAutomation = structuredClone(automationStore.value);
            hydrateProductionContracts();
            expect(undoStore.value?.past).toHaveLength(0);
            expect(undoStore.value?.future).toHaveLength(0);
            await undo();
            expect(getCrdtDoc('root')).toEqual(beforeRaw);
            expect(trackStore.value).toEqual(beforeTrack);
            expect(midiStore.value).toEqual(beforeMidi);
            expect(gainEnvelopeStore.value).toEqual(beforeGain);
            expect(automationStore.value).toEqual(beforeAutomation);
            expect(undoStore.value?.past).toHaveLength(0);
            expect(undoStore.value?.future).toHaveLength(0);
        }
    );

    it('drawClip: the recorded entry serializes, rehydrates, and its discard inverse still replays', async () => {
        const action = {
            type: 'drawClip' as const,
            payload: {
                id: 'clip-draw-1',
                trackId: TRACK_ID,
                startBeat: 2,
                endBeat: 4,
                name: 'Clip 2',
                type: 'midi' as const,
                ripple: true,
            },
        };
        const described = handleDrawClip.describe(action);
        void handleDrawClip.execute(action);
        commitUndoEntry(
            createUndoEntry(
                'Draw clip (ripple)',
                action,
                described.inverseAction ?? null,
                'manual',
                described.redoAction
            )
        );
        await flushPersistence();

        // The mirror serialized the whole entry: forward, inverse, and the redo
        // carrying the captured ripple plan, each stamped with its version.
        const persisted = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        const persistedPast = persisted.past as Record<string, unknown>[];
        expect(persistedPast).toHaveLength(1);
        expect(persistedPast[0]).toMatchObject({
            label: 'Draw clip (ripple)',
            actionOperationVersion: 1,
            inverseActionOperationVersion: 1,
            redoActionOperationVersion: 1,
        });

        // A fresh hydration (the reload path) keeps the entry: a label present
        // after re-hydration proves contracts AND whole-entry validation passed.
        hydrateProductionContracts();
        expect(undoStore.value?.past.map((entry) => entry.label)).toEqual(['Draw clip (ripple)']);

        // Its inverse — the exact payload hydration validated — replays against
        // the restored project: the drawn clip goes, the shifted neighbor
        // returns to its origin.
        const inverse = persistedInverse();
        expect(inverse.type).toBe('discardDrawnClip');
        void handleDiscardDrawnClip.execute(inverse as never);
        expect(clipOnTrack(TRACK_ID, 'clip-draw-1')).toBeUndefined();
        expect(clipOnTrack(TRACK_ID, 'clip-b')?.startBeat).toBe(4);
    });

    it('drawClip: a redo rehydrated from the mirror replays the captured plan, not a live re-plan', async () => {
        const action = {
            type: 'drawClip' as const,
            payload: {
                id: 'clip-draw-1',
                trackId: TRACK_ID,
                startBeat: 2,
                endBeat: 4,
                name: 'Clip 2',
                type: 'midi' as const,
                ripple: true,
            },
        };
        const described = handleDrawClip.describe(action);
        void handleDrawClip.execute(action);
        commitUndoEntry(
            createUndoEntry(
                'Draw clip (ripple)',
                action,
                described.inverseAction ?? null,
                'manual',
                described.redoAction
            )
        );
        void handleDiscardDrawnClip.execute(
            described.inverseAction! as Extract<
                import('#/utils/handlerContract').AppAction,
                { type: 'discardDrawnClip' }
            >
        );
        await flushPersistence();

        hydrateProductionContracts();
        expect(undoStore.value?.past.map((entry) => entry.label)).toEqual(['Draw clip (ripple)']);

        // The persisted redo carries the captured plan...
        const persisted = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        const persistedPast = persisted.past as { redoAction: { type: string; payload: Record<string, unknown> } }[];
        expect(persistedPast[0]!.redoAction.type).toBe('restoreDrawnClip');

        // ...and replays it even with ripple editing now OFF, where a live
        // re-plan would find nothing to shift.
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        void handleRestoreDrawnClip.execute(persistedPast[0]!.redoAction as never);
        expect(clipOnTrack(TRACK_ID, 'clip-draw-1')?.startBeat).toBe(2);
        expect(clipOnTrack(TRACK_ID, 'clip-b')?.startBeat).toBe(6);
    });

    it('duplicateClipAt: the recorded entry serializes, rehydrates, and its discard inverse still replays', async () => {
        const action = {
            type: 'duplicateClipAt' as const,
            payload: { clipId: 'clip-a', destinationTrackId: TRACK_ID, startBeat: 8, targetClipId: 'copy-1' },
        };
        const described = handleDuplicateClipAt.describe(action);
        void handleDuplicateClipAt.execute(action);
        commitUndoEntry(createUndoEntry('Duplicate clip at destination', action, described.inverseAction ?? null));
        await flushPersistence();

        const persisted = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        const persistedPast = persisted.past as Record<string, unknown>[];
        expect(persistedPast).toHaveLength(1);
        expect(persistedPast[0]).toMatchObject({
            label: 'Duplicate clip at destination',
            actionOperationVersion: 1,
            inverseActionOperationVersion: 1,
        });
        expect(clipOnTrack(TRACK_ID, 'copy-1')).toBeDefined();

        hydrateProductionContracts();
        expect(undoStore.value?.past.map((entry) => entry.label)).toEqual(['Duplicate clip at destination']);

        const inverse = persistedInverse();
        expect(inverse.type).toBe('discardDuplicatedClip');
        void handleDiscardDuplicatedClip.execute(inverse as never);
        expect(clipOnTrack(TRACK_ID, 'copy-1')).toBeUndefined();
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeDefined();
    });

    it('moveClips: the recorded entry serializes with its captured shifts, rehydrates, and its restore inverse still replays', async () => {
        const action = {
            type: 'moveClips' as const,
            payload: {
                moves: [{ clipId: 'clip-a', trackId: TRACK_ID, startBeat: 6 }],
                ripple: true,
            },
        };
        const described = handleMoveClips.describe(action);
        void handleMoveClips.execute(action);
        commitUndoEntry(
            createUndoEntry(
                'Move clip (ripple)',
                action,
                described.inverseAction ?? null,
                'manual',
                described.redoAction
            )
        );
        await flushPersistence();

        const persisted = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        const persistedPast = persisted.past as Record<string, unknown>[];
        expect(persistedPast).toHaveLength(1);
        expect(persistedPast[0]).toMatchObject({
            label: 'Move clip (ripple)',
            actionOperationVersion: 1,
            inverseActionOperationVersion: 1,
            redoActionOperationVersion: 1,
        });
        // The captured neighbor shifts survived serialization inside the inverse.
        const persistedInverseAction = persistedPast[0]!.inverseAction as {
            payload: { neighborShifts: unknown[] };
        };
        expect(persistedInverseAction.payload.neighborShifts).toEqual([
            { clipId: 'clip-b', origStartBeat: 4, origEndBeat: 8 },
        ]);
        const persistedRedoAction = persistedPast[0]!.redoAction as {
            type: string;
            payload: Record<string, unknown>;
        };
        expect(persistedRedoAction).toEqual({
            type: 'restoreClipMoves',
            payload: {
                movedClips: [{ clipId: 'clip-a', trackId: TRACK_ID, startBeat: 6 }],
                neighborShifts: [{ clipId: 'clip-b', origStartBeat: 0, origEndBeat: 4 }],
                expectedPlacements: [
                    { clipId: 'clip-a', trackId: TRACK_ID, startBeat: 0, endBeat: 4 },
                    { clipId: 'clip-b', trackId: TRACK_ID, startBeat: 4, endBeat: 8 },
                ],
            },
        });

        hydrateProductionContracts();
        expect(undoStore.value?.past.map((entry) => entry.label)).toEqual(['Move clip (ripple)']);
        expect(undoHistoryStore.value?.past[0]).toMatchObject({
            redoAction: { type: 'restoreClipMoves' },
        });

        const inverse = persistedInverse();
        expect(inverse.type).toBe('restoreClipMoves');
        void handleRestoreClipMoves.execute(inverse as never);
        expect(clipOnTrack(TRACK_ID, 'clip-a')?.startBeat).toBe(0);
        expect(clipOnTrack(TRACK_ID, 'clip-b')?.startBeat).toBe(4);

        void handleRestoreClipMoves.execute(persistedRedoAction as never);
        expect(clipOnTrack(TRACK_ID, 'clip-a')?.startBeat).toBe(6);
        expect(clipOnTrack(TRACK_ID, 'clip-b')?.startBeat).toBe(0);
    });

    it.each([
        {
            name: 'splitClip',
            action: { type: 'splitClip' as const, payload: { clipId: 'clip-a', beat: 2, rightClipId: 'clip-right' } },
            inverse: 'restoreClipSplitState',
        },
        {
            name: 'moveClip',
            action: { type: 'moveClip' as const, payload: { clipId: 'clip-a', trackId: TRACK_ID, startBeat: 9 } },
            inverse: 'restoreClipPlacement',
        },
        {
            name: 'removeClip',
            action: { type: 'removeClip' as const, payload: { clipId: 'clip-a' } },
            inverse: 'restoreClip',
        },
    ])('$name: production action survives session hydration and real undo/redo', async ({ action, inverse }) => {
        await executeAppAction(action, { source: 'manual' });
        const afterAction = structuredClone(trackStore.value);
        await vi.waitFor(() =>
            expect((parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past as unknown[]).length).toBe(1)
        );
        const persisted = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        const past = persisted.past as { inverseAction: { type: string } }[];
        expect(past).toHaveLength(1);
        expect(past[0]?.inverseAction.type).toBe(inverse);

        hydrateProductionContracts();
        expect(undoStore.value?.past).toHaveLength(1);
        await undo();
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ startBeat: 0, endBeat: 4 });
        await redo();
        expect(undoStore.value?.past).toHaveLength(1);
        expect(trackStore.value).toEqual(afterAction);
        const projectClips = getCrdtDoc<{ tracks: { tracks: { clips: Clip[] }[] } }>('root')?.tracks.tracks[0]?.clips;
        expect(projectClips?.map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual(
            trackStore.value?.tracks[0]?.clips.map((clip) => [clip.id, clip.startBeat, clip.endBeat])
        );
    });

    it.each([false, true])(
        'split Redo refuses a right-fragment identity recreated by a synced peer on another track, grouped=%s',
        async (grouped) => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
            if (grouped) {
                const otherTrack = createTrack({ id: 'group-track', name: 'Group track', kind: 'midi' });
                otherTrack.clips = [{ ...createClipFixture('clip-c', 8, 12), trackId: otherTrack.id }];
                trackStore.set({ ...trackStore.value!, tracks: [...trackStore.value!.tracks, otherTrack] });
            }
            prepareAutomationMove();
            await executeAppAction(
                { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2, rightClipId: 'clip-right' } },
                { source: 'manual', groupId: grouped ? 'peer-split-group' : undefined }
            );
            if (grouped) {
                await executeAppAction(
                    { type: 'removeClip', payload: { clipId: 'clip-c' } },
                    { source: 'manual', groupId: 'peer-split-group' }
                );
            }
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(
                    grouped ? 2 : 1
                )
            );
            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(
                    grouped ? 2 : 1
                )
            );
            reloadSavedProject();

            const peerTrack = createTrack({ id: 'peer-track', name: 'Peer track', kind: 'midi' });
            const peerClip = {
                ...createClipFixture('clip-right', 12.5, 16.75),
                trackId: peerTrack.id,
                name: 'Peer recreation',
            };
            peerTrack.clips = [peerClip];
            syncPeerProject((project) => {
                project.tracks.tracks.push(peerTrack);
            });
            expect(clipOnTrack(peerTrack.id, 'clip-right')).toEqual(peerClip);
            expect(clipOnTrack(TRACK_ID, 'clip-right')).toBeUndefined();

            const beforeRaw = structuredClone(getCrdtDoc('root'));
            const beforeHeads = Automerge.getHeads(getCrdtDoc('root')!);
            const beforeOwners = ownerProjections();
            const beforeHistory = structuredClone(undoHistoryStore.value);
            const writes = [
                vi.spyOn(trackStore, 'set'),
                vi.spyOn(midiStore, 'set'),
                vi.spyOn(gainEnvelopeStore, 'set'),
                vi.spyOn(warpStateStore, 'set'),
                vi.spyOn(automationStore, 'set'),
                vi.spyOn(takeLaneStore, 'set'),
                vi.spyOn(undoHistoryStore, 'set'),
            ];
            try {
                await redo();
                expect(getCrdtDoc('root')).toEqual(beforeRaw);
                expect(Automerge.getHeads(getCrdtDoc('root')!)).toEqual(beforeHeads);
                expect(ownerProjections()).toEqual(beforeOwners);
                expect(undoHistoryStore.value).toEqual(beforeHistory);
                expect(clipOnTrack(TRACK_ID, 'clip-right')).toBeUndefined();
                for (const write of writes) {
                    expect(write).not.toHaveBeenCalled();
                }
            } finally {
                for (const write of writes) {
                    write.mockRestore();
                }
            }
            projectCrdtToStores({ resetProjections: true });
            expect(ownerProjections()).toEqual(beforeOwners);
            expect(clipOnTrack(peerTrack.id, 'clip-right')).toEqual(peerClip);
        }
    );

    describe.each([false, true])('saved take-lane identity owners with grouped=%s', (grouped) => {
        it.each([
            ['remove', 'saved-id'],
            ['remove', 'peer-id'],
            ['split', 'saved-id'],
            ['split', 'peer-id'],
        ] as const)(
            'refuses %s replay after a %s foreign lane collision before every owner write',
            async (operation, collision) => {
                timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
                const otherTrack = createTrack({ id: 'other-track', name: 'Other track', kind: 'midi' });
                otherTrack.clips = [{ ...createClipFixture('other-clip', 8, 12), trackId: otherTrack.id }];
                trackStore.set({ ...trackStore.value!, tracks: [...trackStore.value!.tracks, otherTrack] });
                const residentTake = { ...createTake('other-clip', 'Resident take', 8, 12), selected: true };
                const residentLane = {
                    ...createTakeLane(otherTrack.id),
                    id: 'resident-lane',
                    takes: [residentTake],
                    activeCompRegions: [{ startBeat: 8, endBeat: 12, takeId: residentTake.id }],
                };
                takeLaneStore.set({ lanes: [residentLane] });
                if (operation === 'remove') {
                    const removedTake = { ...createTake('clip-a', 'Removed take', 0, 4), selected: true };
                    takeLaneStore.set({
                        lanes: [
                            {
                                ...createTakeLane(TRACK_ID),
                                id: 'captured-lane',
                                takes: [removedTake],
                                activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: removedTake.id }],
                            },
                            residentLane,
                        ],
                    });
                    await persistRemovalWithDistinctOwners(grouped);
                } else {
                    automationStore.set({ lanes: [automationLane('source-lane', 'clip-a')] });
                    flushAutomergeStorageWrites();
                    stopProjectionBridge = setupProjectionBridge();
                    projectCrdtToStores();
                    const split = {
                        type: 'splitClip' as const,
                        payload: { clipId: 'clip-a', beat: 2, rightClipId: 'clip-right' },
                    };
                    if (grouped) {
                        const result = await executeAppActionBatch(
                            [
                                split,
                                {
                                    type: 'splitClip',
                                    payload: { clipId: 'other-clip', beat: 10, rightClipId: 'other-right' },
                                },
                            ],
                            { source: 'manual', groupId: 'saved-split-group' }
                        );
                        expect(result.status).toBe('committed');
                    } else {
                        await executeAppAction(split, { source: 'manual' });
                    }
                    const rightTake = { ...createTake('clip-right', 'Later right take', 2, 4), selected: true };
                    syncPeerProject((project) => {
                        project.takeLanes.lanes.push({
                            ...createTakeLane(TRACK_ID),
                            id: 'captured-lane',
                            takes: [rightTake],
                            activeCompRegions: [{ startBeat: 2, endBeat: 4, takeId: rightTake.id }],
                        });
                    });
                    expect((await undo()).headConsumed).toBe(true);
                    expect(clipOnTrack(TRACK_ID, 'clip-right')).toBeUndefined();
                }
                const stack = operation === 'remove' ? 'past' : 'future';
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY))[stack]).toHaveLength(
                        grouped ? 2 : 1
                    )
                );
                const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
                const entries = saved[stack];
                if (!Array.isArray(entries) || !isRecord(entries[0])) {
                    throw new Error('Expected real saved clip edit');
                }
                if (collision === 'saved-id') {
                    const actions: ('inverseAction' | 'redoAction')[] = ['inverseAction'];
                    if (operation === 'split') {
                        actions.push('redoAction');
                    }
                    for (const actionName of actions) {
                        const action = entries[0][actionName];
                        if (
                            !isRecord(action) ||
                            !isRecord(action.payload) ||
                            !Array.isArray(action.payload.retiredTakeLanes)
                        ) {
                            throw new Error('Expected captured retirement');
                        }
                        const capture = action.payload.retiredTakeLanes[0];
                        if (!isRecord(capture) || !isRecord(capture.lane)) {
                            throw new Error('Expected captured lane');
                        }
                        expect(capture.lane).toMatchObject({ id: 'captured-lane', trackId: TRACK_ID });
                        capture.lane.id = residentLane.id;
                    }
                    sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
                }
                reloadSavedProject();
                // Saved-source corruption is refused during admission; a live
                // peer collision remains admitted and must be refused at replay.
                let expectedHistoryLength = 1;
                if (grouped) {
                    expectedHistoryLength = 2;
                }
                if (collision === 'saved-id') {
                    expectedHistoryLength = 0;
                }
                expect(undoHistoryStore.value?.[stack]).toHaveLength(expectedHistoryLength);
                if (collision === 'peer-id') {
                    syncPeerProject((project) => {
                        const foreignLane = project.takeLanes.lanes.find((lane) => lane.id === residentLane.id);
                        if (!foreignLane) {
                            throw new Error('Expected resident foreign lane');
                        }
                        foreignLane.id = 'captured-lane';
                    });
                }
                await expectReplayRefused(operation === 'remove' ? 'undo' : 'redo');
                expect(clipOnTrack(TRACK_ID, operation === 'remove' ? 'clip-a' : 'clip-right')).toBeUndefined();
            }
        );
    });

    it('merges saved removal takes into a new correct-track lane while preserving peer selection and disjoint comp material', async () => {
        const retired = { ...createTake('clip-a', 'Removed choice', 0, 4), selected: true };
        takeLaneStore.set({
            lanes: [
                {
                    id: 'captured-lane',
                    trackId: TRACK_ID,
                    takes: [retired],
                    activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: retired.id }],
                },
            ],
        });
        await persistRemovalWithDistinctOwners();
        reloadSavedProject();
        const later = { ...createTake('clip-b', 'Later choice', 4, 8), selected: true };
        syncPeerProject((project) => {
            project.takeLanes.lanes.push({
                id: 'new-correct-lane',
                trackId: TRACK_ID,
                takes: [later],
                activeCompRegions: [{ startBeat: 4.25, endBeat: 7.75, takeId: later.id }],
            });
        });
        expect((await undo()).headConsumed).toBe(true);
        const expected = [
            {
                id: 'new-correct-lane',
                trackId: TRACK_ID,
                takes: [{ ...retired, selected: false }, later],
                activeCompRegions: [
                    { startBeat: 0, endBeat: 4, takeId: retired.id },
                    { startBeat: 4.25, endBeat: 7.75, takeId: later.id },
                ],
            },
        ];
        expect(takeLaneStore.value?.lanes).toEqual(expected);
        expect(getCrdtDoc<{ takeLanes: { lanes: unknown[] } }>('root')?.takeLanes.lanes).toEqual(expected);
        expect(takeLaneStore.value?.lanes[0]?.takes.filter((take) => take.selected)).toEqual([later]);
    });

    describe.each(['remove', 'split-undo'] as const)('retired source content: operation=%s', (operation) => {
        describe.each([false, true])('grouped=%s', (grouped) => {
            it.each([
                'source offset',
                'audio placement',
                'take geometry',
                'comp span',
                'comp source',
                'take name',
                'selection',
                'lane index',
                'lane metadata',
            ] as const)(
                'rejects valid forged %s with genuine producer evidence and unchanged identities',
                async (facet) => {
                    const { side, entryId } = await persistRetiredSourceContent(
                        operation,
                        grouped,
                        facet === 'audio placement' ? 'placed-audio' : 'midi'
                    );
                    const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
                    const entries = saved[side];
                    if (!Array.isArray(entries)) {
                        throw new TypeError('Expected actual persisted source-content entries');
                    }
                    const entry = entries.find((candidate) => isRecord(candidate) && candidate.id === entryId);
                    if (!isRecord(entry)) {
                        throw new Error('Expected source-content producer entry');
                    }
                    const captures: unknown[] = [];
                    for (const key of operation === 'remove' ? ['inverseAction'] : ['inverseAction', 'redoAction']) {
                        const action = entry[key];
                        if (
                            !isRecord(action) ||
                            !isRecord(action.payload) ||
                            !Array.isArray(action.payload.retiredTakeLanes)
                        ) {
                            throw new Error('Expected real retired content payload');
                        }
                        const capture = action.payload.retiredTakeLanes[0];
                        if (
                            !isRecord(capture) ||
                            !isRecord(capture.lane) ||
                            !Array.isArray(capture.lane.takes) ||
                            !Array.isArray(capture.lane.activeCompRegions)
                        ) {
                            throw new Error('Expected exact producer lane');
                        }
                        const take = capture.lane.takes[0];
                        const other = capture.lane.takes[1];
                        const region = capture.lane.activeCompRegions[0];
                        if (
                            !isRecord(take) ||
                            !isRecord(other) ||
                            !isRecord(region) ||
                            typeof take.startBeat !== 'number' ||
                            typeof take.endBeat !== 'number' ||
                            typeof region.startBeat !== 'number'
                        ) {
                            throw new Error('Expected actual captured take and comp region');
                        }
                        const identities = [
                            capture.lane.id,
                            capture.lane.trackId,
                            take.id,
                            take.clipId,
                            other.id,
                            other.clipId,
                        ];
                        const proof = structuredClone(action.payload.retiredTakeSourceProof);
                        if (facet === 'source offset') {
                            take.sourceOffsetBeats = 123;
                        } else if (facet === 'audio placement') {
                            take.passAnchorSeconds = -7;
                            take.passDepthSeconds = 123;
                        } else if (facet === 'take geometry') {
                            take.startBeat += 0.25;
                            take.endBeat -= 0.25;
                        } else if (facet === 'comp span') {
                            region.startBeat += 0.25;
                        } else if (facet === 'comp source') {
                            region.takeId = other.id;
                        } else if (facet === 'take name') {
                            take.name = 'Forged source pass';
                        } else if (facet === 'selection') {
                            take.selected = false;
                        } else if (facet === 'lane index') {
                            capture.laneIndex = 1;
                        } else {
                            capture.lane.automationLaneId = 'forged-automation-owner';
                        }
                        expect([
                            capture.lane.id,
                            capture.lane.trackId,
                            take.id,
                            take.clipId,
                            other.id,
                            other.clipId,
                        ]).toEqual(identities);
                        expect(action.payload.retiredTakeSourceProof).toEqual(proof);
                        if (operation === 'remove') {
                            expect(isRestoreClipSessionPayload(action.payload)).toBe(true);
                        } else {
                            expect(isRestoreClipSplitSessionPayload(action.payload)).toBe(true);
                        }
                        captures.push(action.payload.retiredTakeLanes);
                    }
                    if (operation === 'split-undo') {
                        expect(captures[0]).toEqual(captures[1]);
                    }
                    const raw = structuredClone(getCrdtDoc('root'));
                    const heads = Automerge.getHeads(getCrdtDoc('root')!);
                    const owners = ownerProjections();
                    sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
                    reloadSavedProject();
                    expect(getCrdtDoc('root')).toEqual(raw);
                    expect(Automerge.getHeads(getCrdtDoc('root')!)).toEqual(heads);
                    expect(ownerProjections()).toEqual(owners);
                    expect(undoHistoryStore.value?.[side]).toEqual([]);
                    await expectReplayRefused(operation === 'remove' ? 'undo' : 'redo');
                }
            );

            it.each(['midi', 'placed-audio', 'omitted'] as const)(
                'restores authentic %s content through reload and a fresh retirement',
                async (variant) => {
                    const { side, lane, clip } = await persistRetiredSourceContent(operation, grouped, variant);
                    const timeline = {
                        secondsAtBeat: (beat: number) => beat / 2,
                        beatAtSeconds: (seconds: number) => seconds * 2,
                        tempoAtBeat: () => 120,
                    };
                    const expected = lane.takes.map((take) => {
                        const media = resolveTakeMedia(take, clip, timeline);
                        if (!media) {
                            throw new Error('Expected the captured take source to resolve');
                        }
                        return {
                            earliestBeat: media.earliestBeat,
                            sourceStartBeat: media.sourceStartBeat,
                            offset: media.offsetAt(clip.startBeat),
                        };
                    });
                    expect(Object.hasOwn(lane.takes[1]!, 'sourceOffsetBeats')).toBe(false);
                    if (variant === 'omitted') {
                        expect(Object.hasOwn(lane.takes[0]!, 'sourceOffsetBeats')).toBe(false);
                    }
                    for (let cycle = 0; cycle < 2; cycle += 1) {
                        reloadSavedProject();
                        expect(undoHistoryStore.value?.[side]).toHaveLength(grouped ? 2 : 1);
                        if (operation === 'remove') {
                            expect((await undo({ stepOverConflicts: false })).headConsumed).toBe(true);
                        } else {
                            await redo();
                        }
                        expect(takeLaneStore.value?.lanes).toEqual([lane]);
                        expect(getCrdtDoc<PeerProject>('root')?.takeLanes.lanes).toEqual([lane]);
                        const restoredClip = clipOnTrack(TRACK_ID, clip.id);
                        if (!restoredClip) {
                            throw new Error('Expected real restored source clip');
                        }
                        expect(
                            takeLaneStore.value?.lanes[0]?.takes.map((take) => {
                                const media = resolveTakeMedia(take, restoredClip, timeline);
                                if (!media) {
                                    throw new Error('Expected the restored take source to resolve');
                                }
                                return {
                                    earliestBeat: media.earliestBeat,
                                    sourceStartBeat: media.sourceStartBeat,
                                    offset: media.offsetAt(restoredClip.startBeat),
                                };
                            })
                        ).toEqual(expected);
                        if (cycle === 0) {
                            if (operation === 'remove') {
                                await redo();
                            } else {
                                expect((await undo({ stepOverConflicts: false })).headConsumed).toBe(true);
                            }
                            await vi.waitFor(() =>
                                expect(
                                    parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY))[side]
                                ).toHaveLength(grouped ? 2 : 1)
                            );
                            expect(takeLaneStore.value?.lanes).toEqual([]);
                        }
                    }
                }
            );
        });
    });

    it.each(['remove', 'split-undo'] as const)(
        'take preservation: rejects a cleared real %s capture with its issued source proof intact',
        async (operation) => {
            if (operation === 'remove') {
                await persistRemovalAcrossRecordingTracks();
            } else {
                await persistSplitRetirement();
            }
            const side = operation === 'remove' ? 'past' : 'future';
            const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
            const entries = saved[side];
            if (!Array.isArray(entries) || !isRecord(entries[0])) {
                throw new Error('Expected real saved retirement entry');
            }
            for (const key of operation === 'remove' ? ['inverseAction'] : ['inverseAction', 'redoAction']) {
                const action = entries[0][key];
                if (
                    !isRecord(action) ||
                    !isRecord(action.payload) ||
                    !isRecord(action.payload.retiredTakeSourceProof)
                ) {
                    throw new Error('Expected issued source proof');
                }
                expect(action.payload.retiredTakeLanes).toHaveLength(operation === 'remove' ? 2 : 1);
                expect(action.payload.retiredTakeSourceProof.changeHash).toMatch(/^[a-f0-9]{64}$/);
                action.payload.retiredTakeLanes = [];
            }
            const raw = structuredClone(getCrdtDoc('root'));
            sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
            reloadSavedProject();
            expect(getCrdtDoc('root')).toEqual(raw);
            expect(undoHistoryStore.value?.[side]).toEqual([]);
            await expectReplayRefused(operation === 'remove' ? 'undo' : 'redo');
        }
    );

    it.each([false, true])(
        'take preservation: missing recording host refuses saved remove Undo before writes grouped=%s',
        async (grouped) => {
            await persistRemovalAcrossRecordingTracks(grouped);
            reloadSavedProject();
            syncPeerProject((project) => {
                project.tracks.tracks.splice(
                    project.tracks.tracks.findIndex((track) => track.id === 'other-track'),
                    1
                );
            });
            await flushPersistence();
            expect(undoHistoryStore.value?.past).toHaveLength(grouped ? 2 : 1);
            await expectReplayRefused('undo');
            expect(undoHistoryStore.value?.past).toHaveLength(grouped ? 2 : 1);
            expect(trackStore.value?.tracks.some((track) => track.id === 'other-track')).toBe(false);
            expect(takeLaneStore.value?.lanes).toEqual([]);
        }
    );

    it('take preservation: admits a recording host restored by the earlier grouped Undo member', async () => {
        const groupId = 'restored-recording-host-group';
        const { primaryLane, otherLane } = await persistRemovalAcrossRecordingTracks(false, groupId);
        setArrangementEventBus({ emit: () => Promise.resolve() });
        await executeAppAction(
            { type: 'removeTrack', payload: { trackId: 'other-track' } },
            { source: 'manual', groupId }
        );
        expect(undoHistoryStore.value?.past).toHaveLength(2);
        expect((await undo()).headConsumed).toBe(true);
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect(takeLaneStore.value?.lanes).toEqual([primaryLane, otherLane]);
        expect(getCrdtDoc<PeerProject>('root')?.takeLanes.lanes).toEqual([primaryLane, otherLane]);
    });

    it('saved retirement owner coherence restores distinct recording tracks after binary reload', async () => {
        const { primaryLane, otherLane } = await persistRemovalAcrossRecordingTracks();
        reloadSavedProject();
        expect(undoHistoryStore.value?.past).toHaveLength(1);

        expect((await undo()).headConsumed).toBe(true);
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeDefined();
        expect(takeLaneStore.value?.lanes).toEqual([primaryLane, otherLane]);
        expect(getCrdtDoc<PeerProject>('root')?.takeLanes.lanes).toEqual([primaryLane, otherLane]);
        expect(getCrdtDoc<PeerProject>('root')?.tracks.tracks).toEqual(trackStore.value?.tracks);
    });

    it.each([
        { owner: 'lane ID', field: 'id', duplicate: 'primary-lane' },
        { owner: 'recording track', field: 'trackId', duplicate: TRACK_ID },
    ] as const)(
        'saved retirement owner coherence rejects a duplicate $owner before Undo',
        async ({ field, duplicate }) => {
            await persistRemovalAcrossRecordingTracks();
            await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-b' } }, { source: 'manual' });
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
            );
            const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
            const past = saved.past;
            if (!Array.isArray(past) || !isRecord(past[0]) || !isRecord(past[1])) {
                throw new Error('Expected two real persisted removal entries');
            }
            const malformedEntry = past[0];
            const validEntry = past[1];
            if (
                !isRecord(malformedEntry.action) ||
                !isRecord(malformedEntry.action.payload) ||
                !isRecord(malformedEntry.inverseAction) ||
                !isRecord(malformedEntry.inverseAction.payload) ||
                !Array.isArray(malformedEntry.inverseAction.payload.retiredTakeLanes) ||
                !isRecord(validEntry.action) ||
                !isRecord(validEntry.action.payload) ||
                typeof validEntry.id !== 'string'
            ) {
                throw new Error('Expected real saved removal owners and unrelated history');
            }
            expect(malformedEntry.action.payload.clipId).toBe('clip-a');
            expect(validEntry.action.payload.clipId).toBe('clip-b');
            const secondCapture = malformedEntry.inverseAction.payload.retiredTakeLanes[1];
            if (!isRecord(secondCapture) || !isRecord(secondCapture.lane)) {
                throw new Error('Expected the second real retirement capture');
            }
            secondCapture.lane[field] = duplicate;
            const validEntryId = validEntry.id;
            const removedRaw = structuredClone(getCrdtDoc('root'));
            const removedHeads = Automerge.getHeads(getCrdtDoc('root')!);
            sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
            reloadSavedProject();

            expect(getCrdtDoc('root')).toEqual(removedRaw);
            expect(Automerge.getHeads(getCrdtDoc('root')!)).toEqual(removedHeads);
            expect(undoHistoryStore.value?.past.map((entry) => entry.id)).toEqual([validEntryId]);
            expect(undoStore.value?.past).toHaveLength(1);
            expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeUndefined();
            expect(takeLaneStore.value?.lanes).toEqual([]);
            expect(getCrdtDoc<PeerProject>('root')?.takeLanes.lanes).toEqual([]);

            expect((await undo()).headConsumed).toBe(true);
            expect(clipOnTrack(TRACK_ID, 'clip-b')).toBeDefined();
            expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeUndefined();
            expect(undoHistoryStore.value?.future.map((entry) => entry.id)).toEqual([validEntryId]);
            await vi.waitFor(() => {
                const persisted = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
                expect(persisted.future).toMatchObject([{ id: validEntryId }]);
            });
            await expectReplayRefused('undo');
            expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeUndefined();
        }
    );

    it.each([false, true])(
        'removeClip retains placed audio pass fields and refuses a live foreign retired lane owner=%s',
        async (foreignOwner) => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
            const audio: Clip = {
                ...createClipFixture('recorded-audio', 8, 16),
                type: 'audio',
                audioBufferId: 'recorded-loop-buffer',
                audioOffsetBeats: -4,
            };
            trackStore.set({
                tracks: [
                    dummyTrack({ id: TRACK_ID, kind: 'audio', clips: [audio] }),
                    createTrack({ id: 'other-track', name: 'Other track', kind: 'audio' }),
                ],
                selectedTrackId: TRACK_ID,
                ghostClips: [],
            });
            // A recording begun at beat 12 in loop [8, 16): the second pass
            // sounds before the media origin and reads two seconds into it.
            const placed = placeTakeOnClipMedia(
                { ...createTake(audio.id, 'Pass 2', 8, 16, 4), selected: true },
                {
                    recordPointBeat: 12,
                    mediaOriginSeconds: 6,
                    clipMediaOriginSeconds: 6,
                    timeline: {
                        secondsAtBeat: (beat) => beat / 2,
                        beatAtSeconds: (seconds) => seconds * 2,
                        tempoAtBeat: () => 120,
                    },
                }
            );
            const lane = {
                ...createTakeLane(TRACK_ID),
                takes: [placed],
                activeCompRegions: [{ startBeat: 8, endBeat: 16, takeId: placed.id }],
            };
            takeLaneStore.set({ lanes: [lane] });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            expect(placed).toMatchObject({ sourceOffsetBeats: 4, passAnchorSeconds: -2, passDepthSeconds: 2 });
            expect(takeLaneStore.value?.lanes).toEqual([lane]);
            expect(getCrdtDoc<{ takeLanes: { lanes: unknown[] } }>('root')?.takeLanes.lanes).toEqual([lane]);

            await executeAppAction({ type: 'removeClip', payload: { clipId: audio.id } }, { source: 'manual' });
            await vi.waitFor(() => {
                const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
                expect(saved.past).toHaveLength(1);
                expect(saved.past).toMatchObject([
                    {
                        inverseAction: {
                            type: 'restoreClip',
                            payload: { retiredTakeLanes: [{ lane, retiredTakeIds: [placed.id] }] },
                        },
                    },
                ]);
            });
            if (foreignOwner) {
                const capturedHistory = structuredClone(undoHistoryStore.value);
                // Recording lanes retain their host across clip moves, so a
                // different captured host is valid. A live foreign owner of
                // that captured lane identity must still refuse restoration.
                syncPeerProject((project) => {
                    project.takeLanes.lanes.push({ ...createTakeLane('other-track'), id: lane.id });
                });
                const raw = structuredClone(getCrdtDoc('root'));
                const owners = ownerProjections();
                hydrateProductionContracts();
                expect(undoHistoryStore.value).toEqual(capturedHistory);
                const history = structuredClone(undoHistoryStore.value);
                expect((await undo()).headConsumed).toBe(false);
                expect(getCrdtDoc('root')).toEqual(raw);
                expect(ownerProjections()).toEqual(owners);
                expect(undoHistoryStore.value).toEqual(history);
                return;
            }
            reloadSavedProject();
            expect(undoStore.value?.past).toHaveLength(1);
            expect(clipOnTrack(TRACK_ID, audio.id)).toBeUndefined();
            expect(takeLaneStore.value?.lanes).toEqual([]);
            await undo();
            expect(clipOnTrack(TRACK_ID, audio.id)).toEqual(audio);
            expect(takeLaneStore.value?.lanes).toEqual([lane]);
            expect(getCrdtDoc<{ takeLanes: { lanes: unknown[] } }>('root')?.takeLanes.lanes).toEqual([lane]);
            expect(undoStore.value?.past).toHaveLength(0);
            expect(undoStore.value?.future).toHaveLength(1);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
            );
            hydrateProductionContracts();
            expect(undoStore.value?.future).toHaveLength(1);
            await redo();
            expect(clipOnTrack(TRACK_ID, audio.id)).toBeUndefined();
            expect(takeLaneStore.value?.lanes).toEqual([]);
            expect(getCrdtDoc<{ takeLanes: { lanes: unknown[] } }>('root')?.takeLanes.lanes).toEqual([]);
            expect(undoStore.value?.past).toHaveLength(1);
            expect(undoStore.value?.future).toHaveLength(0);
        }
    );

    it('rehydrates a rich paired move capture and restores exact automation with real Undo and Redo', async () => {
        const originalLanes = prepareAutomationMove();
        await executeAppAction(
            { type: 'moveClip', payload: { clipId: 'clip-a', trackId: TRACK_ID, startBeat: 9 } },
            { source: 'manual' }
        );
        const movedLanes = structuredClone(automationStore.value?.lanes);
        const movedAuthority = structuredClone(getCrdtDoc('root'));
        await vi.waitFor(() =>
            expect((parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past as unknown[]).length).toBe(1)
        );
        const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        const past = saved.past;
        if (!Array.isArray(past)) {
            throw new TypeError('Expected persisted history');
        }
        expect(savedMovePoint(past[0], 'inverseAction', 'replacement')).toMatchObject(originalLanes[0]!.points[0]!);
        hydrateProductionContracts();
        expect(undoStore.value?.past).toHaveLength(1);
        await undo();
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ startBeat: 0, endBeat: 4 });
        expect(automationStore.value?.lanes).toEqual(originalLanes);
        expect(getCrdtDoc<{ automation: { lanes: AutomationLane[] } }>('root')?.automation.lanes).toEqual(
            originalLanes
        );
        await redo();
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ startBeat: 9, endBeat: 13 });
        expect(automationStore.value?.lanes).toEqual(movedLanes);
        expect(getCrdtDoc('root')).toEqual(movedAuthority);
    });

    it.each(['expected', 'replacement'] as const)(
        'rejects a saved move whose %s automation owner disagrees with its placement',
        async (leg) => {
            trackStore.set({
                ...trackStore.value!,
                tracks: [
                    ...trackStore.value!.tracks,
                    createTrack({
                        id: 'unrelated-track',
                        name: 'Unrelated track',
                        kind: 'midi',
                        withoutDefaultDevice: true,
                    }),
                ],
            });
            prepareAutomationMove();
            await executeAppAction(
                { type: 'moveClip', payload: { clipId: 'clip-a', trackId: TRACK_ID, startBeat: 0.1 } },
                { source: 'manual' }
            );
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );
            const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
            if (!Array.isArray(saved.past) || !isRecord(saved.past[0])) {
                throw new Error('Expected saved move');
            }
            for (const [actionName, placementName] of [
                ['inverseAction', leg],
                ['redoAction', leg === 'expected' ? 'replacement' : 'expected'],
            ] as const) {
                const action = saved.past[0][actionName];
                if (!isRecord(action) || !isRecord(action.payload)) {
                    throw new Error('Expected saved move action');
                }
                const placement = action.payload[placementName];
                if (
                    !isRecord(placement) ||
                    !Array.isArray(placement.automationLanes) ||
                    !isRecord(placement.automationLanes[0])
                ) {
                    throw new Error('Expected saved move lane');
                }
                placement.automationLanes[0].trackId = 'unrelated-track';
            }
            sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
            const raw = structuredClone(getCrdtDoc('root'));
            const owners = ownerProjections();
            hydrateProductionContracts();
            expect(undoHistoryStore.value?.past).toEqual([]);
            const history = structuredClone(undoHistoryStore.value);
            expect((await undo()).headConsumed).toBe(false);
            expect(getCrdtDoc('root')).toEqual(raw);
            expect(ownerProjections()).toEqual(owners);
            expect(undoHistoryStore.value).toEqual(history);
        }
    );

    it.each([
        {
            name: 'unsupported curve',
            corrupt: (point: Record<string, unknown>) => {
                point.curve = 'unsupported';
            },
        },
        {
            name: 'negative beat',
            corrupt: (point: Record<string, unknown>) => {
                point.beat = -1;
            },
        },
        {
            name: 'empty point id',
            corrupt: (point: Record<string, unknown>) => {
                point.id = '';
            },
        },
        {
            name: 'negative stair steps',
            corrupt: (point: Record<string, unknown>) => {
                point.stairSteps = -1;
            },
        },
    ])('rejects paired saved move automation with $name before real Undo writes', async ({ corrupt }) => {
        prepareAutomationMove();
        await executeAppAction(
            { type: 'moveClip', payload: { clipId: 'clip-a', trackId: TRACK_ID, startBeat: 9 } },
            { source: 'manual' }
        );
        await vi.waitFor(() =>
            expect((parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past as unknown[]).length).toBe(1)
        );
        const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        const past = saved.past;
        if (!Array.isArray(past)) {
            throw new TypeError('Expected persisted history');
        }
        corrupt(savedMovePoint(past[0], 'inverseAction', 'replacement'));
        corrupt(savedMovePoint(past[0], 'redoAction', 'expected'));
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
        const beforeAuthority = structuredClone(getCrdtDoc('root'));
        const beforeTracks = structuredClone(trackStore.value);
        const beforeAutomation = structuredClone(automationStore.value);
        hydrateProductionContracts();
        expect(undoStore.value?.past).toHaveLength(0);
        await undo();
        expect(getCrdtDoc('root')).toEqual(beforeAuthority);
        expect(trackStore.value).toEqual(beforeTracks);
        expect(automationStore.value).toEqual(beforeAutomation);
        expect(undoStore.value?.past).toHaveLength(0);
        expect(undoStore.value?.future).toHaveLength(0);
    });

    it.each([
        {
            name: 'splitClip',
            action: { type: 'splitClip' as const, payload: { clipId: 'clip-a', beat: 2, rightClipId: 'clip-right' } },
            corrupt: (entry: unknown) => {
                (entry as { inverseAction: { payload: { rightClipId: string } } }).inverseAction.payload.rightClipId =
                    'other-right';
            },
        },
        {
            name: 'moveClip',
            action: { type: 'moveClip' as const, payload: { clipId: 'clip-a', trackId: TRACK_ID, startBeat: 9 } },
            corrupt: (entry: unknown) => {
                (
                    entry as { redoAction: { payload: { replacement: { startBeat: number } } } }
                ).redoAction.payload.replacement.startBeat = 11;
            },
        },
        {
            name: 'removeClip',
            action: { type: 'removeClip' as const, payload: { clipId: 'clip-a' } },
            corrupt: (entry: unknown) => {
                (
                    entry as { inverseAction: { payload: { clipSnapshot: { id: string } } } }
                ).inverseAction.payload.clipSnapshot.id = 'other-clip';
            },
        },
        {
            name: 'moveClip nonfinite placement',
            action: { type: 'moveClip' as const, payload: { clipId: 'clip-a', trackId: TRACK_ID, startBeat: 9 } },
            corrupt: (entry: unknown) => {
                (
                    entry as { inverseAction: { payload: { expected: { startBeat: number } } } }
                ).inverseAction.payload.expected.startBeat = Number.POSITIVE_INFINITY;
            },
        },
        {
            name: 'removeClip malformed snapshot',
            action: { type: 'removeClip' as const, payload: { clipId: 'clip-a' } },
            corrupt: (entry: unknown) => {
                const payload = (
                    entry as {
                        inverseAction: {
                            payload: {
                                clipSnapshot: { type: string };
                                ripplePlan: { removedClips: { type: string }[] };
                            };
                        };
                    }
                ).inverseAction.payload;
                payload.clipSnapshot.type = 'other';
                payload.ripplePlan.removedClips[0]!.type = 'other';
            },
        },
    ])(
        '$name: forged replay relationship is dropped on hydration without project writes',
        async ({ action, corrupt }) => {
            await executeAppAction(action, { source: 'manual' });
            await vi.waitFor(() =>
                expect(
                    (parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past as unknown[]).length
                ).toBe(1)
            );
            const projectBefore = structuredClone(trackStore.value);
            const persisted = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
            const past = persisted.past as unknown[];
            corrupt(past[0]);
            sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(persisted));
            hydrateProductionContracts();
            expect(undoStore.value?.past).toEqual([]);
            expect(trackStore.value).toEqual(projectBefore);
        }
    );

    it('fractional move retains exact captured geometry through hydration, undo, and redo', async () => {
        await executeAppAction(
            { type: 'moveClip', payload: { clipId: 'clip-a', trackId: TRACK_ID, startBeat: 0.1 } },
            { source: 'manual' }
        );
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ startBeat: 0.1, endBeat: 4.1 });
        expect(undoStore.value?.past).toHaveLength(1);
        await vi.waitFor(() => expect(sessionStorage.getItem(UNDO_SESSION_KEY)).not.toBeNull());
        expect((parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past as unknown[]).length).toBe(1);
        hydrateProductionContracts();
        expect(undoStore.value?.past).toHaveLength(1);
        await undo();
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ startBeat: 0, endBeat: 4 });
        expect(
            getCrdtDoc<{ tracks: { tracks: { clips: Clip[] }[] } }>('root')?.tracks.tracks[0]?.clips.find(
                (clip) => clip.id === 'clip-a'
            )
        ).toMatchObject({ startBeat: 0, endBeat: 4 });
        await redo();
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ startBeat: 0.1, endBeat: 4.1 });
        expect(
            getCrdtDoc<{ tracks: { tracks: { clips: Clip[] }[] } }>('root')?.tracks.tracks[0]?.clips.find(
                (clip) => clip.id === 'clip-a'
            )
        ).toMatchObject({ startBeat: 0.1, endBeat: 4.1 });
    });

    describe.each(['undo', 'redo'] as const)('saved split optional owners before %s', (replay) => {
        it.each(['clip', 'track'] as const)(
            'rejects a paired right automation capture rebound to another %s',
            async (owner) => {
                const lanes = prepareAutomationMove();
                automationStore.set({ lanes: [...lanes, automationLane('unrelated-clip-lane', 'clip-b')] });
                flushAutomergeStorageWrites();
                await executeAppAction(
                    { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2.25, rightClipId: 'clip-right' } },
                    { source: 'manual' }
                );
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
                );
                if (replay === 'redo') {
                    expect((await undo()).headConsumed).toBe(true);
                    await vi.waitFor(() =>
                        expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
                    );
                }
                const stack = replay === 'undo' ? 'past' : 'future';
                const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
                const entries = saved[stack];
                if (!Array.isArray(entries)) {
                    throw new TypeError('Expected saved split stack');
                }
                for (const [actionName, side] of [
                    ['inverseAction', 'expected'],
                    ['redoAction', 'replacement'],
                ] as const) {
                    const snapshot = savedSplitSnapshot(entries[0], actionName, side);
                    if (!Array.isArray(snapshot.clipAutomationLanes) || !isRecord(snapshot.clipAutomationLanes[0])) {
                        throw new Error('Expected genuine captured right automation');
                    }
                    expect(snapshot.clipAutomationLanes[0]).toMatchObject({ clipId: 'clip-right', trackId: TRACK_ID });
                    snapshot.clipAutomationLanes[0][owner === 'clip' ? 'clipId' : 'trackId'] =
                        owner === 'clip' ? 'clip-b' : 'other-track';
                }
                sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
                const raw = structuredClone(getCrdtDoc('root'));
                reloadSavedProject();
                const owners = ownerProjections();
                expect.soft(undoHistoryStore.value?.[stack]).toEqual([]);
                await expectReplayRefused(replay);
                expect.soft(getCrdtDoc('root')).toEqual(raw);
                expect.soft(ownerProjections()).toEqual(owners);
            }
        );

        it.each(['foreign-outer', 'foreign-nested', 'duplicate'] as const)(
            'rejects paired source satellite capture with %s ownership',
            async (corruption) => {
                setEnvelope('clip-a', {
                    clipId: 'clip-a',
                    enabled: true,
                    points: [{ id: 'gain-a', beatOffset: 0, gainDb: -6 }],
                });
                setEnvelope('clip-b', {
                    clipId: 'clip-b',
                    enabled: true,
                    points: [{ id: 'gain-b', beatOffset: 0, gainDb: -18 }],
                });
                flushAutomergeStorageWrites();
                stopProjectionBridge = setupProjectionBridge();
                projectCrdtToStores();
                await executeAppAction(
                    { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2.25, rightClipId: 'clip-right' } },
                    { source: 'manual' }
                );
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
                );
                if (replay === 'redo') {
                    expect((await undo()).headConsumed).toBe(true);
                    await vi.waitFor(() =>
                        expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
                    );
                }
                const stack = replay === 'undo' ? 'past' : 'future';
                const side = replay === 'undo' ? 'replacement' : 'expected';
                const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
                const entries = saved[stack];
                if (!Array.isArray(entries)) {
                    throw new TypeError('Expected saved split stack');
                }
                for (const [actionName, snapshotSide] of [
                    ['inverseAction', side],
                    ['redoAction', side === 'expected' ? 'replacement' : 'expected'],
                ] as const) {
                    const snapshot = savedSplitSnapshot(entries[0], actionName, snapshotSide);
                    if (
                        !Array.isArray(snapshot.clipSatellites) ||
                        !isRecord(snapshot.clipSatellites[0]) ||
                        !isRecord(snapshot.clipSatellites[0].gainEnvelope)
                    ) {
                        throw new Error('Expected genuine captured source satellite');
                    }
                    const satellite = snapshot.clipSatellites[0];
                    const envelope = satellite.gainEnvelope;
                    if (!isRecord(envelope)) {
                        throw new TypeError('Expected captured gain envelope');
                    }
                    expect(satellite.clipId).toBe('clip-a');
                    if (corruption === 'duplicate') {
                        snapshot.clipSatellites.push(structuredClone(satellite));
                    } else {
                        envelope.clipId = 'clip-b';
                        if (corruption === 'foreign-outer') {
                            satellite.clipId = 'clip-b';
                        }
                    }
                }
                sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
                const raw = structuredClone(getCrdtDoc('root'));
                reloadSavedProject();
                const owners = ownerProjections();
                expect.soft(undoHistoryStore.value?.[stack]).toEqual([]);
                await expectReplayRefused(replay);
                expect.soft(getCrdtDoc('root')).toEqual(raw);
                expect.soft(ownerProjections()).toEqual(owners);
            }
        );
    });

    it.each([2.25, 0.5, 1 / 3])(
        'four repairs: round trips a genuine rich split at %s across binary project reload and both history legs',
        async (beat) => {
            prepareAutomationMove();
            automationStore.set({
                lanes: automationStore.value!.lanes.map((lane, index) => {
                    if (index !== 0) {
                        return lane;
                    }
                    return {
                        ...lane,
                        trimPoints: lane.trimPoints?.map((point, pointIndex) => ({
                            ...point,
                            id: `trim-original-${pointIndex}`,
                        })),
                        ghostPoints: lane.ghostPoints?.map((point, pointIndex) => ({
                            ...point,
                            id: `ghost-original-${pointIndex}`,
                        })),
                    };
                }),
            });
            trackStore.set({ ...trackStore.value!, selectedTrackId: null });
            setEnvelope('clip-a', {
                clipId: 'clip-a',
                enabled: true,
                points: [
                    { id: 'gain-start', beatOffset: 0, gainDb: -6 },
                    { id: 'gain-end', beatOffset: 3.75, gainDb: -12 },
                ],
            });
            setWarpState('clip-a', {
                enabled: true,
                markers: [
                    { id: 'warp-left', originalBeat: 0.5, warpedBeat: 0.75 },
                    { id: 'warp-right', originalBeat: 3, warpedBeat: 3.25 },
                ],
                stretchMode: 'repitch',
                originalTempo: 120,
            });
            midiStore.set({
                probabilitySeed: 1,
                notesByClipId: {
                    'clip-a': [{ id: 'straddling-note', pitch: 60, startBeat: 1.5, duration: 2, velocity: 100 }],
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            });
            flushAutomergeStorageWrites();
            const originalOwners = ownerProjections();
            await executeAppAction(
                { type: 'splitClip', payload: { clipId: 'clip-a', beat, rightClipId: 'clip-right' } },
                { source: 'manual' }
            );
            const splitRaw = structuredClone(getCrdtDoc('root'));
            const splitOwnersBeforeReload = ownerProjections();
            for (const lane of originalOwners.automation!.lanes.filter((candidate) => candidate.clipId === 'clip-a')) {
                const copied = automationStore.value!.lanes.find(
                    (candidate) => candidate.clipId === 'clip-right' && candidate.parameterId === lane.parameterId
                )!;
                for (const slot of ['points', 'trimPoints', 'ghostPoints'] as const) {
                    const sourcePoints = lane[slot]?.filter((point) => point.beat >= beat) ?? [];
                    const copiedPoints = copied[slot]?.filter((point) => point.beat > beat) ?? [];
                    expect(copiedPoints.map(({ id: _id, ...point }) => point)).toEqual(
                        sourcePoints.filter((point) => point.beat > beat).map(({ id: _id, ...point }) => point)
                    );
                    for (const point of sourcePoints) {
                        if (point.id) {
                            expect(copied[slot]?.some((copy) => copy.id === point.id)).toBe(false);
                        }
                    }
                }
            }
            expect(clipOnTrack(TRACK_ID, 'clip-a')?.endBeat).toBe(beat);
            expect(clipOnTrack(TRACK_ID, 'clip-right')?.startBeat).toBe(beat);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );
            reloadSavedProject();
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            const splitOwners = ownerProjections();
            expect(splitOwners).toEqual(splitOwnersBeforeReload);
            expect(
                captureAgentProjectInspectionState({ projectDocument: getCrdtDoc('root')!, targetIds: [] })
                    .projectInvariantsValid
            ).toBe(true);
            expect((await undo()).headConsumed).toBe(true);
            expect(ownerProjections()).toEqual(originalOwners);
            expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ startBeat: 0, endBeat: 4 });
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
            );
            reloadSavedProject();
            expect(undoHistoryStore.value?.future).toHaveLength(1);
            await redo();
            expect(getCrdtDoc('root')).toEqual(splitRaw);
            expect(ownerProjections()).toEqual(splitOwners);
            expect(undoHistoryStore.value?.future).toEqual([]);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
        }
    );

    it('retains explicit empty MIDI ownership and fractional split values through binary reload and both history legs', async () => {
        prepareAutomationMove();
        const beat = 1 / 3;
        trackStore.set({ ...trackStore.value!, selectedTrackId: null });
        setEnvelope('clip-a', {
            clipId: 'clip-a',
            enabled: true,
            points: [
                { id: 'fractional-gain-left', beatOffset: 0.125, gainDb: -6.375 },
                { id: 'fractional-gain-right', beatOffset: 3.625, gainDb: -12.875 },
            ],
        });
        setWarpState('clip-a', {
            enabled: true,
            markers: [
                { id: 'fractional-warp-left', originalBeat: 0.125, warpedBeat: 0.1875 },
                { id: 'fractional-warp-right', originalBeat: 3.625, warpedBeat: 3.8125 },
            ],
            stretchMode: 'repitch',
            originalTempo: 123.456,
        });
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: {
                'clip-a': [
                    {
                        id: 'fractional-note',
                        pitch: 60,
                        startBeat: 0.125,
                        duration: 0.75,
                        velocity: 99,
                        probability: 0.625,
                    },
                ],
            },
            ccByClipId: { 'clip-a': [] },
            pitchBendByClipId: { 'clip-right': [] },
        });
        flushAutomergeStorageWrites();
        const originalOwners = ownerProjections();

        await executeAppAction(
            { type: 'splitClip', payload: { clipId: 'clip-a', beat, rightClipId: 'clip-right' } },
            { source: 'manual' }
        );
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
        );
        const splitRaw = structuredClone(getCrdtDoc('root'));
        const splitOwners = ownerProjections();
        expect([
            Object.hasOwn(splitOwners.midi!.ccByClipId, 'clip-a'),
            Object.hasOwn(splitOwners.midi!.ccByClipId, 'clip-right'),
            Object.hasOwn(splitOwners.midi!.pitchBendByClipId, 'clip-a'),
            Object.hasOwn(splitOwners.midi!.pitchBendByClipId, 'clip-right'),
        ]).toEqual([true, false, false, true]);

        reloadSavedProject();
        expect(ownerProjections()).toEqual(splitOwners);
        expect((await undo()).headConsumed).toBe(true);
        expect(ownerProjections()).toEqual(originalOwners);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
        );
        reloadSavedProject();
        expect(undoHistoryStore.value?.future).toHaveLength(1);
        await redo();
        expect(getCrdtDoc('root')).toEqual(splitRaw);
        expect(ownerProjections()).toEqual(splitOwners);
    });

    it.each(['automation', 'clip'] as const)(
        'refuses split Redo before writes when a synced peer %s reuses a captured automation point identity',
        async (owner) => {
            prepareAutomationMove();
            await executeAppAction(
                { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2, rightClipId: 'clip-right' } },
                { source: 'manual' }
            );
            const copiedPoint = automationStore.value?.lanes.find((lane) => lane.clipId === 'clip-right')?.points[0];
            if (copiedPoint?.id === undefined) {
                throw new Error('Expected a captured right-fragment point identity');
            }
            const copiedPointId = copiedPoint.id;
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );
            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
            );
            reloadSavedProject();
            syncPeerProject((project) => {
                if (owner === 'clip') {
                    const track = project.tracks.tracks.find((candidate) => candidate.id === TRACK_ID);
                    if (!track) {
                        throw new Error('Expected the unrelated drawn clip track');
                    }
                    track.clips.push(createClipFixture(copiedPointId, 12.125, 16.125));
                    return;
                }
                const unrelated = project.automation.lanes.find((lane) => lane.id === 'unrelated-lane');
                if (!unrelated) {
                    throw new Error('Expected unrelated peer automation owner');
                }
                unrelated.points.push({ ...copiedPoint, id: copiedPointId, beat: 12.125, value: 0.875 });
            });
            expect(
                captureAgentProjectInspectionState({ projectDocument: getCrdtDoc('root')!, targetIds: [] })
                    .projectInvariantsValid
            ).toBe(true);
            await expectReplayRefused('redo');
        }
    );

    it('keeps a split valid when a real drawn clip already owns its preferred automation point identity', async () => {
        prepareAutomationMove();
        const occupiedId = 'asp-split-clip-right-0-point-0';
        const draw = {
            type: 'drawClip' as const,
            payload: {
                id: occupiedId,
                trackId: TRACK_ID,
                startBeat: 12,
                endBeat: 16,
                name: 'Unrelated drawn clip',
                type: 'midi' as const,
                ripple: false,
            },
        };
        const split = {
            type: 'splitClip' as const,
            payload: {
                clipId: 'clip-a',
                beat: 0.75,
                rightClipId: 'clip-right',
            },
        };
        await executeAppAction(draw, { source: 'manual' });
        expect(
            captureAgentProjectInspectionState({ projectDocument: getCrdtDoc('root')!, targetIds: [] })
                .projectInvariantsValid
        ).toBe(true);
        await executeAppAction(split, { source: 'manual' });
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
        );
        projectCrdtToStores({ resetProjections: true });
        const original = clipOnTrack(TRACK_ID, occupiedId);
        expect(original).toBeDefined();
        const splitOwners = ownerProjections();
        expect(clipOnTrack(TRACK_ID, occupiedId)).toEqual(original);
        expect(
            captureAgentProjectInspectionState({ projectDocument: getCrdtDoc('root')!, targetIds: [] })
                .projectInvariantsValid
        ).toBe(true);
        reloadSavedProject();
        expect(agentProjectRepairStateStore.value).toBeNull();
        expect((await undo()).headConsumed).toBe(true);
        expect(clipOnTrack(TRACK_ID, occupiedId)).toEqual(original);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
        );
        reloadSavedProject();
        await redo();
        expect(clipOnTrack(TRACK_ID, occupiedId)).toEqual(original);
        expect(ownerProjections()).toEqual(splitOwners);
        expect(
            captureAgentProjectInspectionState({ projectDocument: getCrdtDoc('root')!, targetIds: [] })
                .projectInvariantsValid
        ).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
        );
        await redo();
        expect(ownerProjections()).toEqual(splitOwners);
    });

    it('captures the actual reserved automation identities when an admitted restoreClip precedes a split', async () => {
        prepareAutomationMove();
        const occupiedId = 'asp-split-clip-right-0-point-0';
        await executeAppAction(
            {
                type: 'drawClip',
                payload: {
                    id: occupiedId,
                    trackId: TRACK_ID,
                    startBeat: 12,
                    endBeat: 16,
                    name: 'Unrelated restored clip',
                    type: 'midi',
                    ripple: false,
                },
            },
            { source: 'manual' }
        );
        await executeAppAction({ type: 'removeClip', payload: { clipId: occupiedId } }, { source: 'manual' });
        await vi.waitFor(() => expect(undoStore.value?.past).toHaveLength(2));
        const removal = undoHistoryStore.value?.past.at(-1);
        const restore = removal?.kind === 'action' ? removal.inverseAction : null;
        if (restore?.type !== 'restoreClip') {
            throw new Error(`Expected the real removal inverse: ${JSON.stringify(removal)}`);
        }
        const result = await executeAppActionBatch(
            [
                structuredClone(restore),
                { type: 'splitClip', payload: { clipId: 'clip-a', beat: 0.75, rightClipId: 'clip-right' } },
            ],
            { source: 'manual', groupId: 'restore-split-identities' }
        );
        expect(result).toMatchObject({ status: 'committed' });
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(3)
        );
        const splitEntry = undoHistoryStore.value?.past.at(-1);
        const redoAction = splitEntry?.kind === 'action' ? splitEntry.redoAction : null;
        if (redoAction?.type !== 'restoreClipSplitState') {
            throw new Error('Expected the split replay capture');
        }
        expect(automationStore.value?.lanes.filter((lane) => lane.clipId === 'clip-right')).toEqual(
            redoAction.payload.replacement.clipAutomationLanes
        );
        expect(
            captureAgentProjectInspectionState({ projectDocument: getCrdtDoc('root')!, targetIds: [] })
                .projectInvariantsValid
        ).toBe(true);
        projectCrdtToStores({ resetProjections: true });
        const splitOwners = ownerProjections();
        reloadSavedProject();
        expect((await undo()).headConsumed).toBe(true);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
        );
        reloadSavedProject();
        await redo();
        expect(clipOnTrack(TRACK_ID, occupiedId)).toBeDefined();
        expect(ownerProjections()).toEqual(splitOwners);
        expect((await undo()).headConsumed).toBe(true);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
        );
        reloadSavedProject();
        await redo();
        expect(ownerProjections()).toEqual(splitOwners);
    });

    it('keeps preferred copied automation IDs when matching gain point IDs are clip-local', async () => {
        prepareAutomationMove();
        const id = 'asp-split-clip-right-0-point-0';
        setEnvelope('clip-b', { clipId: 'clip-b', enabled: true, points: [{ id, beatOffset: 0, gainDb: -42 }] });
        flushAutomergeStorageWrites();
        projectCrdtToStores({ resetProjections: true });
        const originalOwners = ownerProjections();
        await executeAppAction(
            { type: 'splitClip', payload: { clipId: 'clip-a', beat: 0.75, rightClipId: 'clip-right' } },
            { source: 'manual' }
        );
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
        );
        expect(
            automationStore.value?.lanes
                .filter((lane) => lane.clipId === 'clip-right')
                .flatMap((lane) => lane.points.map((point) => point.id))
        ).toContain(id);
        const splitOwners = ownerProjections();
        expect(
            captureAgentProjectInspectionState({ projectDocument: getCrdtDoc('root')!, targetIds: [] })
                .projectInvariantsValid
        ).toBe(true);
        reloadSavedProject();
        expect(agentProjectRepairStateStore.value).toBeNull();
        expect((await undo()).headConsumed).toBe(true);
        expect(ownerProjections()).toEqual(originalOwners);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
        );
        reloadSavedProject();
        await redo();
        expect(ownerProjections()).toEqual(splitOwners);
    });

    it.each(['point', 'trim', 'ghost', 'seam', 'lane', 'objectPoint'] as const)(
        'keeps a split replayable when a reminted automation %s id collides with an unrelated owner',
        async (kind) => {
            let collisionPointId = `asp-split-clip-right-0-${kind}-0`;
            if (kind === 'lane') {
                collisionPointId = 'auto-split-clip-right-0';
            } else if (kind === 'seam') {
                collisionPointId = 'asp-split-clip-right-0';
            } else if (kind === 'objectPoint') {
                collisionPointId = 'asp-split-clip-right-0-point-0';
            }
            prepareAutomationMove();
            automationStore.set({
                lanes: automationStore.value!.lanes.map((lane) => {
                    if (lane.id === 'clip-lane-a') {
                        return {
                            ...lane,
                            trimPoints: lane.trimPoints?.map((point) => ({ ...point, id: 'source-trim' })),
                            ghostPoints: lane.ghostPoints?.map((point) => ({ ...point, id: 'source-ghost' })),
                        };
                    }
                    if (lane.id !== 'unrelated-lane') {
                        return lane;
                    }
                    const point = { ...lane.points[0]!, id: collisionPointId, beat: 0.125, value: 0.875 };
                    const copy = { ...lane, points: [point] };
                    if (kind === 'lane') {
                        copy.id = collisionPointId;
                        point.id = 'unrelated-point';
                    }
                    if (kind === 'objectPoint') {
                        point.id = 'unrelated-point';
                        copy.objects = [
                            {
                                id: 'unrelated-object',
                                laneId: lane.id,
                                name: 'Unrelated object',
                                startBeat: 0,
                                endBeat: 1,
                                points: [{ ...lane.points[0]!, id: collisionPointId, beat: 0.125, value: 0.625 }],
                            },
                        ];
                    }
                    return copy;
                }),
            });
            flushAutomergeStorageWrites();
            projectCrdtToStores({ resetProjections: true });
            const originalOwners = ownerProjections();
            expect(
                captureAgentProjectInspectionState({ projectDocument: getCrdtDoc('root')!, targetIds: [] })
                    .projectInvariantsValid
            ).toBe(true);

            await executeAppAction(
                { type: 'splitClip', payload: { clipId: 'clip-a', beat: 0.75, rightClipId: 'clip-right' } },
                { source: 'manual' }
            );
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
            );
            const splitOwners = ownerProjections();
            const collisionOwners = splitOwners.automation!.lanes.flatMap((lane) => {
                const owners: string[] = [];
                if (lane.id === collisionPointId) {
                    owners.push(lane.id);
                }
                const points = [...lane.points];
                if (lane.trimPoints) {
                    points.push(...lane.trimPoints);
                }
                if (lane.ghostPoints) {
                    points.push(...lane.ghostPoints);
                }
                for (const point of points) {
                    if (point.id === collisionPointId) {
                        owners.push(lane.id);
                    }
                }
                for (const object of lane.objects) {
                    for (const point of object.points) {
                        if (point.id === collisionPointId) {
                            owners.push(object.id);
                        }
                    }
                }
                return owners;
            });
            expect.soft(collisionOwners).toHaveLength(1);
            expect
                .soft(
                    captureAgentProjectInspectionState({ projectDocument: getCrdtDoc('root')!, targetIds: [] })
                        .projectInvariantsValid
                )
                .toBe(true);

            reloadSavedProject();
            expect.soft(agentProjectRepairStateStore.value).toBeNull();
            expect.soft(ownerProjections()).toEqual(splitOwners);
            expect.soft(undoHistoryStore.value?.past).toHaveLength(1);
            expect.soft((await undo()).headConsumed).toBe(true);
            expect.soft(ownerProjections()).toEqual(originalOwners);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
            );
            reloadSavedProject();
            await redo();
            expect(ownerProjections()).toEqual(splitOwners);
            expect((await undo()).headConsumed).toBe(true);
            expect(ownerProjections()).toEqual(originalOwners);
        }
    );

    it('rejects a saved split with a foreign retired right-fragment lane owner before Redo writes', async () => {
        trackStore.set({
            ...trackStore.value!,
            tracks: [
                dummyTrack({
                    id: TRACK_ID,
                    kind: 'audio',
                    clips: [{ ...createClipFixture('clip-a', 0, 4), type: 'audio', audioBufferId: 'recorded-buffer' }],
                }),
                createTrack({ id: 'other-track', name: 'Other track', kind: 'audio' }),
            ],
        });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        await executeAppAction(
            { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2, rightClipId: 'clip-right' } },
            { source: 'manual' }
        );
        const placed = placeTakeOnClipMedia(
            { ...createTake('clip-right', 'Later pass', 2, 4, 1), selected: true },
            {
                recordPointBeat: 3,
                mediaOriginSeconds: 1.5,
                clipMediaOriginSeconds: 1,
                timeline: {
                    secondsAtBeat: (beat) => beat / 2,
                    beatAtSeconds: (seconds) => seconds * 2,
                    tempoAtBeat: () => 120,
                },
            }
        );
        const lane = {
            ...createTakeLane(TRACK_ID),
            takes: [placed],
            activeCompRegions: [{ startBeat: 2, endBeat: 4, takeId: placed.id }],
        };
        syncPeerProject((project) => {
            project.takeLanes.lanes.push(lane);
        });
        expect((await undo()).headConsumed).toBe(true);
        expect(takeLaneStore.value?.lanes).toEqual([]);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
        );
        const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        if (!Array.isArray(saved.future) || !isRecord(saved.future[0])) {
            throw new Error('Expected saved split future');
        }
        for (const actionName of ['inverseAction', 'redoAction'] as const) {
            const action = saved.future[0][actionName];
            if (!isRecord(action) || !isRecord(action.payload) || !Array.isArray(action.payload.retiredTakeLanes)) {
                throw new Error('Expected saved split retired takes');
            }
            expect(action.payload.retiredTakeLanes).toMatchObject([{ lane, retiredTakeIds: [placed.id] }]);
            const retired = action.payload.retiredTakeLanes[0];
            if (!isRecord(retired) || !isRecord(retired.lane)) {
                throw new Error('Expected saved split lane');
            }
            retired.lane.trackId = 'other-track';
        }
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
        const raw = structuredClone(getCrdtDoc('root'));
        const owners = ownerProjections();
        hydrateProductionContracts();
        expect(undoHistoryStore.value?.future).toEqual([]);
        const history = structuredClone(undoHistoryStore.value);
        await redo();
        expect(getCrdtDoc('root')).toEqual(raw);
        expect(ownerProjections()).toEqual(owners);
        expect(undoHistoryStore.value).toEqual(history);
    });

    it('split hydrated redo keeps a later synced surviving take as the unique selection', async () => {
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        await executeAppAction(
            { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2, rightClipId: 'clip-right' } },
            { source: 'manual' }
        );
        await vi.waitFor(() =>
            expect((parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past as unknown[]).length).toBe(1)
        );
        hydrateProductionContracts();
        const retired = {
            id: 'peer-right-take',
            clipId: 'clip-right',
            name: 'Peer right pass',
            startBeat: 2,
            endBeat: 4,
            sourceOffsetBeats: 8,
            selected: true,
        };
        syncPeerProject((project) => {
            project.takeLanes.lanes.push({
                id: 'peer-lane',
                trackId: TRACK_ID,
                takes: [retired],
                activeCompRegions: [{ startBeat: 2, endBeat: 4, takeId: retired.id }],
            });
        });
        expect(takeLaneStore.value?.lanes[0]?.takes).toEqual([retired]);
        await undo();
        expect(clipOnTrack(TRACK_ID, 'clip-right')).toBeUndefined();
        expect(takeLaneStore.value?.lanes).toEqual([]);
        await vi.waitFor(() =>
            expect((parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future as unknown[]).length).toBe(
                1
            )
        );
        reloadSavedProject();
        const later = {
            id: 'peer-left-take',
            clipId: 'clip-a',
            name: 'Later peer choice',
            startBeat: 0,
            endBeat: 2,
            selected: true,
        };
        syncPeerProject((project) => {
            project.takeLanes.lanes.push({
                id: 'new-correct-lane',
                trackId: TRACK_ID,
                takes: [later],
                activeCompRegions: [{ startBeat: 0.5, endBeat: 1.5, takeId: later.id }],
            });
        });
        const history = structuredClone(undoHistoryStore.value);
        expect(undoStore.value?.past).toHaveLength(0);
        expect(undoStore.value?.future).toHaveLength(1);
        expect(history?.future).toHaveLength(1);
        await redo();
        expect(clipOnTrack(TRACK_ID, 'clip-right')).toMatchObject({ startBeat: 2, endBeat: 4 });
        const expected = [
            {
                id: 'new-correct-lane',
                trackId: TRACK_ID,
                takes: [{ ...retired, selected: false }, later],
                activeCompRegions: [
                    { startBeat: 0.5, endBeat: 1.5, takeId: later.id },
                    { startBeat: 2, endBeat: 4, takeId: retired.id },
                ],
            },
        ];
        expect(takeLaneStore.value?.lanes).toEqual(expected);
        expect(getCrdtDoc<{ takeLanes: { lanes: unknown[] } }>('root')?.takeLanes.lanes).toEqual(expected);
        expect(takeLaneStore.value?.lanes[0]?.takes.filter((take) => take.selected)).toEqual([later]);
        expect(
            takeLaneSelection.resolve(takeLaneStore.value!, {
                type: 'selectTake',
                payload: { trackId: TRACK_ID, takeId: later.id },
            })?.selectedTakeId
        ).toBe(later.id);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(0);
    });

    it.each([false, true])('split restores later right-fragment take after redo with hydration=%s', async (reload) => {
        await executeAppAction(
            { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2, rightClipId: 'clip-right' } },
            { source: 'manual' }
        );
        await vi.waitFor(() =>
            expect((parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past as unknown[]).length).toBe(1)
        );
        if (reload) {
            hydrateProductionContracts();
        }
        const lanes = [
            {
                id: 'peer-lane',
                trackId: TRACK_ID,
                takes: [
                    {
                        id: 'peer-take',
                        clipId: 'clip-right',
                        name: 'peer take',
                        startBeat: 2,
                        endBeat: 4,
                        selected: true,
                    },
                ],
                activeCompRegions: [{ startBeat: 2, endBeat: 4, takeId: 'peer-take' }],
            },
        ];
        takeLaneStore.set({ lanes });
        flushAutomergeStorageWrites();
        await undo();
        expect(clipOnTrack(TRACK_ID, 'clip-right')).toBeUndefined();
        expect(takeLaneStore.value?.lanes).toEqual([]);
        expect(undoStore.value?.future).toHaveLength(1);
        await vi.waitFor(() =>
            expect((parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future as unknown[]).length).toBe(
                1
            )
        );
        if (reload) {
            hydrateProductionContracts();
        }
        expect(undoStore.value?.future).toHaveLength(1);
        await redo();
        expect(clipOnTrack(TRACK_ID, 'clip-right')).toMatchObject({ startBeat: 2, endBeat: 4 });
        expect({
            projection: takeLaneStore.value?.lanes,
            authority: getCrdtDoc<{ takeLanes: { lanes: unknown[] } }>('root')?.takeLanes.lanes,
        }).toEqual({ projection: lanes, authority: lanes });
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(0);
        if (reload) {
            await vi.waitFor(() =>
                expect(
                    (parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past as unknown[]).length
                ).toBe(1)
            );
            hydrateProductionContracts();
            expect(undoStore.value?.past).toHaveLength(1);
            expect(undoStore.value?.future).toHaveLength(0);
            expect(clipOnTrack(TRACK_ID, 'clip-right')).toMatchObject({ startBeat: 2, endBeat: 4 });
            expect({
                projection: takeLaneStore.value?.lanes,
                authority: getCrdtDoc<{ takeLanes: { lanes: unknown[] } }>('root')?.takeLanes.lanes,
            }).toEqual({ projection: lanes, authority: lanes });
        }
    });

    it.each([
        { deniedFirst: false, grouped: false },
        { deniedFirst: true, grouped: false },
        { deniedFirst: false, grouped: true },
        { deniedFirst: true, grouped: true },
    ])(
        'preserves split captures after refused Undo deniedFirst=$deniedFirst grouped=$grouped',
        async ({ deniedFirst, grouped }) => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            await executeAppAction(
                { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2, rightClipId: 'refused-right' } },
                { groupId: grouped ? 'refused-splits' : undefined }
            );
            if (grouped) {
                await executeAppAction(
                    { type: 'splitClip', payload: { clipId: 'clip-b', beat: 6, rightClipId: 'refused-right-b' } },
                    { groupId: 'refused-splits' }
                );
            }
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(
                    grouped ? 2 : 1
                )
            );
            reloadSavedProject();
            const laterTake = { ...createTake('refused-right', 'Later take', 2, 4), selected: true };
            syncPeerProject((project) => {
                project.takeLanes.lanes.push({
                    ...createTakeLane(TRACK_ID),
                    id: 'later-right-lane',
                    takes: [laterTake],
                    activeCompRegions: [],
                });
            });
            await flushPersistence();
            const beforeHistory = structuredClone(undoHistoryStore.value);
            const beforeRaw = structuredClone(getCrdtDoc('root'));
            const beforeHeads = Automerge.getHeads(getCrdtDoc('root')!);
            const beforeOwners = ownerProjections();
            const beforeMirror = sessionStorage.getItem(UNDO_SESSION_KEY);
            if (deniedFirst) {
                if (grouped) {
                    refuseBatchAtCommit();
                } else {
                    productionBriefAdmissionPort.setGuard(() => {
                        let checks = 0;
                        return { allowsCurrent: () => ++checks === 1 };
                    });
                }
                expect((await undo()).headConsumed).toBe(false);
                expect(getCrdtDoc('root')).toEqual(beforeRaw);
                expect(Automerge.getHeads(getCrdtDoc('root')!)).toEqual(beforeHeads);
                expect(ownerProjections()).toEqual(beforeOwners);
                expect(sessionStorage.getItem(UNDO_SESSION_KEY)).toBe(beforeMirror);
                expect
                    .soft(undoHistoryStore.value, 'refused execution must preserve the captured replay payload')
                    .toEqual(beforeHistory);
            }
            productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => true }));
            const foreignTrack = createTrack({ name: 'Foreign', kind: 'midi' });
            foreignTrack.id = 'foreign-track';
            foreignTrack.clips = [{ ...createClipFixture('foreign-clip', 0, 4), trackId: foreignTrack.id }];
            const foreignTake = { ...createTake('foreign-clip', 'Independent take', 0, 4), selected: true };
            const foreignLane = {
                ...createTakeLane(foreignTrack.id),
                id: 'later-right-lane',
                takes: [foreignTake],
                activeCompRegions: [],
            };
            syncPeerProject((project) => {
                project.takeLanes.lanes = [foreignLane];
                project.tracks.tracks.push(foreignTrack);
            });
            expectValidProject();
            expect(
                (await undo()).headConsumed,
                'same valid replay must succeed regardless of an earlier refused attempt'
            ).toBe(true);
            expect(clipOnTrack(TRACK_ID, 'refused-right')).toBeUndefined();
            expect(takeLaneStore.value?.lanes).toEqual([foreignLane]);
            expect(undoHistoryStore.value?.past).toHaveLength(0);
            expect(undoHistoryStore.value?.future).toHaveLength(grouped ? 2 : 1);
            if (grouped) {
                expect(clipOnTrack(TRACK_ID, 'refused-right-b')).toBeUndefined();
            }
        }
    );

    it.each(
        (['committed', 'warning', 'ambiguous', 'rollback', 'displaced'] as const).flatMap((terminal) =>
            [false, true].map((grouped) => ({ terminal, grouped }))
        )
    )(
        'installs split captures only for its own committed Undo terminal=$terminal grouped=$grouped',
        async ({ terminal, grouped }) => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            await executeAppAction(
                { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2, rightClipId: 'terminal-right' } },
                { groupId: grouped ? 'terminal-splits' : undefined }
            );
            if (grouped) {
                await executeAppAction(
                    { type: 'splitClip', payload: { clipId: 'clip-b', beat: 6, rightClipId: 'terminal-right-b' } },
                    { groupId: 'terminal-splits' }
                );
            }
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(
                    grouped ? 2 : 1
                )
            );
            reloadSavedProject();
            const laterTake = { ...createTake('terminal-right', 'Later right take', 2, 4), selected: true };
            const laterLane = {
                ...createTakeLane(TRACK_ID),
                id: 'terminal-later-lane',
                takes: [laterTake],
                activeCompRegions: [],
            };
            syncPeerProject((project) => {
                project.takeLanes.lanes.push(laterLane);
            });
            const rootBeforeUndo = Automerge.clone(getCrdtDoc('root')!);
            const heldEntry = undoHistoryStore.value?.past.find(
                (entry) =>
                    entry.kind === 'action' &&
                    entry.action.type === 'splitClip' &&
                    entry.action.payload.clipId === 'clip-a'
            );
            if (
                heldEntry?.kind !== 'action' ||
                heldEntry.inverseAction?.type !== 'restoreClipSplitState' ||
                heldEntry.redoAction?.type !== 'restoreClipSplitState'
            ) {
                throw new Error('Expected paired split capture');
            }
            const capture = heldEntry.inverseAction.payload.retiredTakeLanes;
            expect(heldEntry.redoAction.payload.retiredTakeLanes).toBe(capture);
            expect(capture).toEqual([]);
            const originalExecute = handleRestoreClipSplitState.execute;
            let intercepted = false;
            const restoreEffect = vi
                .spyOn(handleRestoreClipSplitState, 'execute')
                .mockImplementation(async (action, context) => {
                    const result = await originalExecute(action, context);
                    if (!result?.afterCommit || !result.afterAmbiguousCommit) {
                        throw new Error('Expected deferred split capture');
                    }
                    const afterCommit = result.afterCommit;
                    const afterAmbiguousCommit = result.afterAmbiguousCommit;
                    return {
                        ...result,
                        afterCommit: async () => {
                            if (terminal === 'warning' && !intercepted) {
                                intercepted = true;
                                throw new Error('Controlled split committed warning');
                            }
                            if (terminal === 'rollback' && !intercepted) {
                                intercepted = true;
                                replaceCrdtDocInLineage({ id: 'root', doc: rootBeforeUndo });
                            }
                            await afterCommit();
                        },
                        afterAmbiguousCommit: async () => {
                            if (terminal === 'displaced' && !intercepted) {
                                intercepted = true;
                                replaceCrdtDocInLineage({ id: 'root', doc: Automerge.clone(getCrdtDoc('root')!) });
                            }
                            await afterAmbiguousCommit();
                            if (terminal === 'warning') {
                                throw new Error('Controlled unreconciled split committed warning');
                            }
                        },
                    };
                });
            if (terminal === 'ambiguous' || terminal === 'displaced') {
                let throwAfterPublication = true;
                configureAutomergeStoragePort({
                    getDoc: (docId) => getCrdtDoc<Record<string, unknown>>(docId),
                    getDocHeads: (docId) => Automerge.getHeads(getCrdtDoc(docId)!),
                    getSemanticMessage: () => undefined,
                    hasDoc: (docId) => getCrdtDoc(docId) !== undefined,
                    mutateDoc: ({ docId, changeFn, message, changedKeys, snapshotTransaction }) => {
                        mutateCrdtDoc({ id: docId, changeFn, message, localSlots: changedKeys, snapshotTransaction });
                        if (throwAfterPublication) {
                            throwAfterPublication = false;
                            throw new Error('Controlled failure after own split Undo publication');
                        }
                    },
                });
            }
            try {
                if (terminal === 'warning' || terminal === 'ambiguous' || terminal === 'displaced') {
                    await expect(undo()).rejects.toSatisfy(isAppActionCommittedError);
                } else {
                    expect((await undo()).headConsumed).toBe(true);
                }
            } finally {
                restoreEffect.mockRestore();
                registerCrdtStorageRuntime();
            }
            expect(heldEntry.inverseAction.payload.retiredTakeLanes).toBe(capture);
            expect(heldEntry.redoAction.payload.retiredTakeLanes).toBe(capture);
            expect(undoHistoryStore.value?.past).toHaveLength(0);
            expect(undoHistoryStore.value?.future).toHaveLength(grouped ? 2 : 1);
            if (terminal === 'rollback' || terminal === 'displaced') {
                expect(intercepted).toBe(true);
                expect(capture).toEqual([]);
                return;
            }
            expect(capture).toEqual([{ lane: laterLane, laneIndex: 0, retiredTakeIds: [laterTake.id] }]);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(
                    grouped ? 2 : 1
                )
            );
            reloadSavedProject();
            await redo();
            expect(takeLaneStore.value?.lanes).toEqual([laterLane]);
            expectValidProject();
        }
    );

    it.each([false, true])(
        'four repairs: keeps a paired remove capture unchanged when Redo aborts at commit grouped=%s',
        async (grouped) => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            if (grouped) {
                const result = await executeAppActionBatch(
                    [
                        { type: 'removeClip', payload: { clipId: 'clip-a' } },
                        { type: 'removeClip', payload: { clipId: 'clip-b' } },
                    ],
                    { source: 'manual', groupId: 'remove-abort-probe' }
                );
                expect(result.status, JSON.stringify(result)).toBe('committed');
            } else {
                await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' });
            }
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(
                    grouped ? 2 : 1
                )
            );
            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(
                    grouped ? 2 : 1
                )
            );
            reloadSavedProject();
            const laterTake = { ...createTake('clip-a', 'Later restored take', 0, 4), selected: true };
            syncPeerProject((project) => {
                project.takeLanes.lanes.push({
                    ...createTakeLane(TRACK_ID),
                    id: 'later-restored-lane',
                    takes: [laterTake],
                    activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: laterTake.id }],
                });
            });
            await flushPersistence();
            const raw = structuredClone(getCrdtDoc('root'));
            const heads = Automerge.getHeads(getCrdtDoc('root')!);
            const owners = ownerProjections();
            const history = structuredClone(undoHistoryStore.value);
            const heldInverse =
                undoHistoryStore.value?.future[0]?.kind === 'action'
                    ? undoHistoryStore.value.future[0].inverseAction
                    : null;
            const heldCapture = structuredClone(heldInverse);
            const mirror = sessionStorage.getItem(UNDO_SESSION_KEY);
            const historyWrite = vi.spyOn(undoHistoryStore, 'set');
            if (grouped) {
                refuseBatchAtCommit();
            } else {
                productionBriefAdmissionPort.setGuard(() => {
                    let checks = 0;
                    return { allowsCurrent: () => ++checks === 1 };
                });
            }

            try {
                await redo();
                expect.soft(getCrdtDoc('root')).toEqual(raw);
                expect.soft(Automerge.getHeads(getCrdtDoc('root')!)).toEqual(heads);
                expect.soft(ownerProjections()).toEqual(owners);
                expect.soft(historyWrite).not.toHaveBeenCalled();
                expect.soft(sessionStorage.getItem(UNDO_SESSION_KEY)).toBe(mirror);
                expect.soft(undoHistoryStore.value).toEqual(history);
                expect.soft(heldInverse).toEqual(heldCapture);
            } finally {
                historyWrite.mockRestore();
            }
        }
    );

    it.each([
        { grouped: false, warning: false, ambiguous: false, foreign: false },
        { grouped: true, warning: false, ambiguous: false, foreign: false },
        { grouped: false, warning: true, ambiguous: false, foreign: false },
        { grouped: true, warning: true, ambiguous: false, foreign: false },
        { grouped: false, warning: false, ambiguous: true, foreign: false },
        { grouped: true, warning: false, ambiguous: true, foreign: false },
        { grouped: false, warning: false, ambiguous: true, foreign: true },
        { grouped: true, warning: false, ambiguous: true, foreign: true },
        { grouped: false, warning: true, ambiguous: false, foreign: true },
        { grouped: true, warning: true, ambiguous: false, foreign: true },
    ])(
        'four repairs: installs fresh remove capture only after committed Redo $grouped warning=$warning ambiguous=$ambiguous foreign=$foreign',
        async ({ grouped, warning, ambiguous, foreign }) => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            if (grouped) {
                const result = await executeAppActionBatch(
                    [
                        { type: 'removeClip', payload: { clipId: 'clip-a' } },
                        { type: 'removeClip', payload: { clipId: 'clip-b' } },
                    ],
                    { source: 'manual', groupId: 'remove-abort-probe' }
                );
                expect(result.status, JSON.stringify(result)).toBe('committed');
            } else {
                await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' });
            }
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(
                    grouped ? 2 : 1
                )
            );
            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(
                    grouped ? 2 : 1
                )
            );
            reloadSavedProject();
            const laterTake = { ...createTake('clip-a', 'Later restored take', 0, 4), selected: true };
            syncPeerProject((project) => {
                project.takeLanes.lanes.push({
                    ...createTakeLane(TRACK_ID),
                    id: 'later-restored-lane',
                    takes: [laterTake],
                    activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: laterTake.id }],
                });
            });
            await flushPersistence();
            const beforeRedoHeads = Automerge.getHeads(getCrdtDoc('root')!);
            let replacedHistoricalView: ReturnType<typeof getCrdtDoc>;
            const peerOwners = ownerProjections();
            const heldEntry = undoHistoryStore.value?.future.find(
                (entry) =>
                    entry.kind === 'action' &&
                    entry.action.type === 'removeClip' &&
                    entry.action.payload.clipId === 'clip-a'
            );
            if (heldEntry?.kind !== 'action') {
                throw new Error('Expected retained removal entry');
            }
            const previousInverse = structuredClone(heldEntry.inverseAction);
            const heldEntries = undoHistoryStore.value!.future.filter((entry) => entry.kind === 'action');
            const inverseReferences = heldEntries.map((entry) => entry.inverseAction);
            const inverseValues = heldEntries.map((entry) => structuredClone(entry.inverseAction));
            const originalExecute = handleRemoveClip.execute;
            let replaced = false;
            const removalEffect = vi.spyOn(handleRemoveClip, 'execute');
            if (foreign) {
                removalEffect.mockImplementation(async (action, context) => {
                    const result = await originalExecute(action, context);
                    if (!result?.afterAmbiguousCommit) {
                        throw new Error('Expected real deferred removal effect');
                    }
                    const afterAmbiguousCommit = result.afterAmbiguousCommit;
                    return {
                        ...result,
                        afterAmbiguousCommit: async () => {
                            if (!replaced) {
                                replaced = true;
                                const replacement = Automerge.clone(getCrdtDoc('root')!);
                                replaceCrdtDocInLineage({ id: 'root', doc: replacement });
                                expect(getCrdtDoc('root')).toBe(replacement);
                            }
                            await afterAmbiguousCommit();
                        },
                    };
                });
            }
            macroStore.set({ macros: [], recording: warning, currentRecording: [] });
            const macroWrite = vi.spyOn(macroStore, 'set');
            if (warning) {
                macroWrite.mockImplementationOnce(() => {
                    if (foreign && !replaced) {
                        replaced = true;
                        const current = getCrdtDoc('root')!;
                        const replacement = Automerge.view(current, beforeRedoHeads);
                        expect(Automerge.hasHeads(replacement, Automerge.getHeads(current))).toBe(true);
                        expect(Automerge.getHeads(replacement)).toEqual(beforeRedoHeads);
                        replacedHistoricalView = replacement;
                        replaceCrdtDocInLineage({ id: 'root', doc: replacement });
                        expect(getCrdtDoc('root')).toBe(replacement);
                    }
                    throw new Error('Controlled committed macro warning');
                });
            }
            if (ambiguous) {
                let throwAfterPublication = true;
                configureAutomergeStoragePort({
                    getDoc: (docId) => getCrdtDoc<Record<string, unknown>>(docId),
                    getDocHeads: (docId) => Automerge.getHeads(getCrdtDoc(docId)!),
                    getSemanticMessage: () => undefined,
                    hasDoc: (docId) => getCrdtDoc(docId) !== undefined,
                    mutateDoc: ({ docId, changeFn, message, changedKeys, snapshotTransaction }) => {
                        mutateCrdtDoc({ id: docId, changeFn, message, localSlots: changedKeys, snapshotTransaction });
                        if (throwAfterPublication) {
                            throwAfterPublication = false;
                            throw new Error('Controlled failure after own raw root publication');
                        }
                    },
                });
            }
            try {
                if (warning || ambiguous) {
                    await expect(redo()).rejects.toSatisfy(isAppActionCommittedError);
                } else {
                    await redo();
                }
                expect(undoHistoryStore.value?.future).toEqual([]);
                expect(undoHistoryStore.value?.past).toHaveLength(grouped ? 2 : 1);
                for (const [index, entry] of heldEntries.entries()) {
                    if (foreign && warning) {
                        expect(entry.inverseAction).toBe(inverseReferences[index]);
                        expect(entry.inverseAction).toEqual(inverseValues[index]);
                    } else {
                        expect(entry.inverseAction).not.toBe(inverseReferences[index]);
                    }
                }
                if (!foreign || !warning) {
                    expect(heldEntry.inverseAction).not.toEqual(previousInverse);
                }
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(
                        grouped ? 2 : 1
                    )
                );
                registerCrdtStorageRuntime();
                if (foreign) {
                    expect(replaced).toBe(true);
                    if (warning) {
                        expect(getCrdtDoc('root')).toBe(replacedHistoricalView);
                    }
                    const persisted = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
                    expect(persisted.future).toEqual([]);
                    if (warning) {
                        expect(
                            undoHistoryStore.value?.past.map((entry) =>
                                entry.kind === 'action' ? entry.inverseAction : null
                            )
                        ).toEqual(inverseValues);
                    }
                    if (warning) {
                        // save(view) includes shared backend futures. Fork the
                        // installed frontier before exercising its binary reload.
                        const savedFrontier = Automerge.clone(getCrdtDoc('root')!);
                        expect(savedFrontier).toEqual(replacedHistoricalView);
                        expect(Automerge.getHeads(savedFrontier)).toEqual(beforeRedoHeads);
                        replaceCrdtDocInLineage({ id: 'root', doc: savedFrontier });
                    }
                    reloadSavedProject();
                    if (warning) {
                        await expectReplayRefused('undo');
                    } else {
                        expect((await undo({ stepOverConflicts: false })).headConsumed).toBe(true);
                        expect(takeLaneStore.value).toEqual(peerOwners.takes);
                        expect(midiStore.value).toEqual(peerOwners.midi);
                        expect(getCrdtDoc<PeerProject>('root')?.takeLanes).toEqual(peerOwners.takes);
                    }
                    return;
                }
                reloadSavedProject();
                expect((await undo()).headConsumed).toBe(true);
                expect(takeLaneStore.value).toEqual(peerOwners.takes);
                expect(midiStore.value).toEqual(peerOwners.midi);
                expect(automationStore.value).toEqual(peerOwners.automation);
                expect(gainEnvelopeStore.value).toEqual(peerOwners.gain);
                expect(warpStateStore.value).toEqual(peerOwners.warp);
                const raw = getCrdtDoc<PeerProject>('root');
                expect(raw?.takeLanes).toEqual(peerOwners.takes);
            } finally {
                macroWrite.mockRestore();
                removalEffect.mockRestore();
            }
        }
    );

    it.each([
        {
            name: 'audio offset',
            corrupt: (clip: Record<string, unknown>) => {
                clip.audioOffsetBeats = 'older-file-offset';
            },
        },
        {
            name: 'nested pitch curve',
            corrupt: (clip: Record<string, unknown>) => {
                clip.kneadState = {
                    blobs: [
                        {
                            id: 'blob-a',
                            startTime: 0,
                            endTime: 1,
                            pitchCenterCents: 12,
                            pitchCurveCents: ['bad'],
                            voicedConfidence: 0.9,
                        },
                    ],
                    retuneSpeedMs: 50,
                    humanizePercent: 10,
                    formantPreserve: true,
                };
            },
        },
    ])('rejects malformed $name capture before real undo writes', async ({ corrupt }) => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' });
        await vi.waitFor(() =>
            expect((parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past as unknown[]).length).toBe(1)
        );
        const persisted = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        const entries = persisted.past as {
            inverseAction: {
                payload: {
                    clipSnapshot: Record<string, unknown>;
                    ripplePlan: { removedClips: Record<string, unknown>[] };
                };
            };
        }[];
        corrupt(entries[0]!.inverseAction.payload.clipSnapshot);
        corrupt(entries[0]!.inverseAction.payload.ripplePlan.removedClips[0]!);
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(persisted));
        const before = structuredClone(getCrdtDoc('root'));
        hydrateProductionContracts();
        expect(undoStore.value?.past).toHaveLength(0);
        await undo();
        expect(getCrdtDoc('root')).toEqual(before);
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeUndefined();
    });

    it('restores valid audio, link, and pitch captures without dropping optional fields', async () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        const original = {
            ...createClipFixture('clip-a', 0, 4),
            type: 'audio' as const,
            audioBufferId: 'buffer-a',
            fileId: 'file-a',
            assetHash: 'hash-a',
            audioOffsetBeats: 0.25,
            midiOffsetBeats: 0.5,
            stretchMode: 'repitch' as const,
            stretchRatio: 1.2,
            loopEnabled: true,
            loopLength: 4,
            followAction: 'play_next' as const,
            generating: false,
            isGhost: false,
            isInlineEditing: true,
            parentClipId: 'parent-a',
            isLinkedInstance: true,
            sourceKeyRoot: 4,
            sourceScaleName: 'major',
            overrides: { gain: true },
            kneadState: {
                blobs: [
                    {
                        id: 'blob-a',
                        startTime: 0,
                        endTime: 1,
                        pitchCenterCents: 12,
                        originalPitchCenterCents: 10,
                        pitchCurveCents: [0, 3],
                        voicedConfidence: 0.9,
                    },
                ],
                retuneSpeedMs: 50,
                humanizePercent: 10,
                formantPreserve: true,
            },
        };
        const state = trackStore.value!;
        trackStore.set({
            ...state,
            tracks: state.tracks.map((track) => ({
                ...track,
                clips: track.clips.map((clip) => (clip.id === 'clip-a' ? original : clip)),
            })),
        });
        flushAutomergeStorageWrites();
        await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' });
        await vi.waitFor(() =>
            expect((parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past as unknown[]).length).toBe(1)
        );
        hydrateProductionContracts();
        expect(undoStore.value?.past).toHaveLength(1);
        await undo();
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toEqual(original);
        expect(
            getCrdtDoc<{ tracks: { tracks: { clips: Clip[] }[] } }>('root')?.tracks.tracks[0]?.clips.find(
                (clip) => clip.id === 'clip-a'
            )
        ).toEqual(original);
    });

    it('keeps a real addClip capture with omitted optional values through remove and session reload', async () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        await executeAppAction(
            {
                type: 'addClip',
                payload: {
                    id: 'new-clip',
                    trackId: TRACK_ID,
                    startBeat: 9,
                    endBeat: 13,
                    name: 'New clip',
                    type: 'midi',
                },
            },
            { source: 'manual' }
        );
        expect(clipOnTrack(TRACK_ID, 'new-clip')).toMatchObject({ startBeat: 9, endBeat: 13 });
        await executeAppAction({ type: 'removeClip', payload: { clipId: 'new-clip' } }, { source: 'manual' });
        expect(undoStore.value?.past).toHaveLength(2);
        await vi.waitFor(() =>
            expect((parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past as unknown[]).length).toBe(2)
        );
        hydrateProductionContracts();
        expect(undoStore.value?.past).toHaveLength(2);
        await undo();
        expect(clipOnTrack(TRACK_ID, 'new-clip')).toMatchObject({ startBeat: 9, endBeat: 13 });
        expect(
            getCrdtDoc<{ tracks: { tracks: { clips: Clip[] }[] } }>('root')?.tracks.tracks[0]?.clips.find(
                (clip) => clip.id === 'new-clip'
            )
        ).toMatchObject({ startBeat: 9, endBeat: 13 });
    });

    it.each([
        { operation: 'remove' as const, grouped: false, enabled: true },
        { operation: 'remove' as const, grouped: true, enabled: false },
        { operation: 'split' as const, grouped: false, enabled: true },
        { operation: 'split' as const, grouped: false, enabled: false },
    ])(
        'loop anchor survives saved $operation replay grouped=$grouped enabled=$enabled',
        async ({ operation, grouped, enabled }) => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
            trackStore.set({
                ...trackStore.value!,
                selectedTrackId: null,
                tracks: trackStore.value!.tracks.map((track) => ({
                    ...track,
                    clips: track.clips.map((clip) => (clip.id === 'clip-a' ? { ...clip, loopLength: 2 } : clip)),
                })),
            });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            await executeAppAction(
                { type: 'setClipLoop', payload: { clipId: 'clip-a', enabled: true } },
                { source: 'manual', skipUndo: true }
            );
            if (!enabled) {
                await executeAppAction(
                    { type: 'setClipLoop', payload: { clipId: 'clip-a', enabled: false } },
                    { source: 'manual', skipUndo: true }
                );
            }
            expect(clipOnTrack(TRACK_ID, 'clip-a')?.loopOriginBeat).toBe(0);
            expect(clipOnTrack(TRACK_ID, 'clip-a')?.loopEnabled).toBe(enabled);
            const before = ownerProjections();
            if (operation === 'remove') {
                if (grouped) {
                    const result = await executeAppActionBatch(
                        [
                            { type: 'removeClip', payload: { clipId: 'clip-a' } },
                            { type: 'removeClip', payload: { clipId: 'clip-b' } },
                        ],
                        { source: 'manual', groupId: 'loop-remove-group' }
                    );
                    expect(result.status).toBe('committed');
                } else {
                    await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' });
                }
            } else {
                await executeAppAction(
                    { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2, rightClipId: 'clip-right' } },
                    { source: 'manual' }
                );
            }
            const pastLength = grouped ? 2 : 1;
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(pastLength)
            );
            const changed = ownerProjections();
            reloadSavedProject();
            expect(undoHistoryStore.value?.past).toHaveLength(pastLength);
            for (let cycle = 0; cycle < 2; cycle += 1) {
                expect((await undo()).headConsumed).toBe(true);
                expect(ownerProjections()).toEqual(before);
                expect(clipOnTrack(TRACK_ID, 'clip-a')?.loopOriginBeat).toBe(0);
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(
                        grouped ? 2 : 1
                    )
                );
                reloadSavedProject();
                await redo();
                expect(ownerProjections()).toEqual(changed);
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(
                        pastLength
                    )
                );
                reloadSavedProject();
            }
        }
    );

    it.each([false, true])('peer-owned restored clip refuses saved remove Redo grouped=%s', async (grouped) => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        if (grouped) {
            const result = await executeAppActionBatch(
                [
                    { type: 'removeClip', payload: { clipId: 'clip-a' } },
                    { type: 'removeClip', payload: { clipId: 'clip-b' } },
                ],
                { source: 'manual', groupId: 'peer-replacement-group' }
            );
            expect(result.status).toBe('committed');
        } else {
            await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' });
        }
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(grouped ? 2 : 1)
        );
        reloadSavedProject();
        expect((await undo()).headConsumed).toBe(true);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(
                grouped ? 2 : 1
            )
        );
        reloadSavedProject();
        const peerClip = {
            ...createClipFixture('clip-a', 20, 24),
            trackId: 'peer-track',
            name: 'Peer clip',
            gain: 0.35,
        };
        const peerNote = { id: 'peer-new-note', pitch: 71, startBeat: 20, duration: 1, velocity: 80 };
        syncPeerProject((project) => {
            project.tracks.tracks[0]!.clips.splice(0, 1);
            const peerTrack = createTrack({ id: 'peer-track', name: 'Peer track', kind: 'midi' });
            peerTrack.clips = [peerClip];
            project.tracks.tracks.push(peerTrack);
            project.midi.notesByClipId['clip-a'] = [peerNote];
        });
        expectValidProject();
        expect(clipOnTrack('peer-track', 'clip-a')).toEqual(peerClip);
        await flushPersistence();
        const saved = sessionStorage.getItem(UNDO_SESSION_KEY);
        await expectReplayRefused('redo');
        expect(sessionStorage.getItem(UNDO_SESSION_KEY)).toBe(saved);
        expect(clipOnTrack('peer-track', 'clip-a')).toEqual(peerClip);
        expect(midiStore.value?.notesByClipId['clip-a']).toEqual([peerNote]);
    });

    it.each(
        (['notes', 'cc', 'bends', 'unrelated'] as const).flatMap((facet) =>
            [false, true].map((grouped) => ({ facet, grouped }))
        )
    )('saved remove Redo authenticates peer-only $facet edits: grouped=$grouped', async ({ facet, grouped }) => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        trackStore.set({
            ...trackStore.value!,
            tracks: trackStore.value!.tracks.map((track) => {
                if (track.id === TRACK_ID) {
                    return { ...track, clips: [...track.clips, createClipFixture('unrelated-midi', 16, 20)] };
                }
                return track;
            }),
        });
        midiStore.set({
            ...midiStore.value!,
            notesByClipId: {
                'clip-a': [{ id: 'owned-note', pitch: 60, startBeat: 0, duration: 1, velocity: 90 }],
                'unrelated-midi': [{ id: 'untouched-note', pitch: 72, startBeat: 0, duration: 1, velocity: 90 }],
            },
            ccByClipId: { 'clip-a': [{ id: 'owned-cc', controller: 64, value: 127, beat: 0, channel: 0 }] },
            pitchBendByClipId: { 'clip-a': [{ id: 'owned-bend', value: 0, beat: 0, channel: 0 }] },
        });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        const count = grouped ? 2 : 1;
        if (grouped) {
            const result = await executeAppActionBatch(
                [
                    { type: 'removeClip', payload: { clipId: 'clip-a' } },
                    { type: 'removeClip', payload: { clipId: 'clip-b' } },
                ],
                { source: 'manual', groupId: 'peer-midi-only' }
            );
            expect(result.status).toBe('committed');
        } else {
            await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } });
        }
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(count)
        );
        reloadSavedProject();
        expect((await undo()).headConsumed).toBe(true);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(count)
        );
        reloadSavedProject();
        syncPeerProject((project) => {
            if (facet === 'notes') {
                project.midi.notesByClipId['clip-a']![0]!.velocity = 42;
            } else if (facet === 'cc') {
                project.midi.ccByClipId['clip-a']![0]!.value = 42;
            } else if (facet === 'bends') {
                project.midi.pitchBendByClipId['clip-a']![0]!.value = 1;
            } else {
                project.midi.notesByClipId['unrelated-midi']![0]!.velocity = 42;
            }
        });
        expect(undoHistoryStore.value?.future).toHaveLength(count);
        if (facet === 'unrelated') {
            await redo();
            expect(undoHistoryStore.value?.future).toHaveLength(0);
            expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeUndefined();
            expect(midiStore.value?.notesByClipId['unrelated-midi']?.[0]?.velocity).toBe(42);
            expect(getCrdtDoc<PeerProject>('root')?.midi.notesByClipId['unrelated-midi']?.[0]?.velocity).toBe(42);
        } else {
            await expectReplayRefused('redo');
        }
    });

    it.each([false, true])('saved remove Undo refuses hidden peer owners grouped=%s', async (grouped) => {
        const capturedNote = { id: 'captured-hidden-note', pitch: 60, startBeat: 0, duration: 1, velocity: 90 };
        midiStore.set({ ...midiStore.value!, notesByClipId: { 'clip-a': [capturedNote] } });
        const { original } = await persistRemovalWithDistinctOwners(grouped);
        const mirrorWrite = vi.spyOn(Storage.prototype, 'setItem');
        try {
            reloadSavedProject();
            await vi.waitFor(() => expect(mirrorWrite).toHaveBeenCalledWith(UNDO_SESSION_KEY, expect.any(String)));
        } finally {
            mirrorWrite.mockRestore();
        }
        expect(undoHistoryStore.value?.past).toHaveLength(grouped ? 2 : 1);
        const capturedGain = original.gain?.envelopes['clip-a'];
        const capturedWarp = original.warp?.states['clip-a'];
        if (!capturedGain || !capturedWarp) {
            throw new Error('Expected genuine removed clip satellites');
        }
        const peerGain = {
            ...capturedGain,
            points: capturedGain.points.map((point) => ({ ...point, gainDb: -3 })),
        };
        const peerWarp = { ...capturedWarp, originalTempo: 123 };
        const peerNote = { ...capturedNote, id: 'peer-hidden-note', pitch: 72 };
        const peerLane = automationLane('peer-hidden-lane', 'clip-a');
        syncPeerProject((project) => {
            project.gainEnvelopes.envelopes['clip-a'] = peerGain;
            project.warpStates.states['clip-a'] = peerWarp;
            project.midi.notesByClipId['clip-a'] = [peerNote];
            project.automation.lanes.push(peerLane);
        });
        expect(getCrdtDoc<PeerProject>('root')?.gainEnvelopes.envelopes['clip-a']?.points[0]?.gainDb).toBe(-3);
        expect(gainEnvelopeStore.value?.envelopes['clip-a']).toEqual(peerGain);
        const pending = runWithAutomergeStorageTransaction(undefined, () => {
            const envelopes = { ...gainEnvelopeStore.value!.envelopes };
            const states = { ...warpStateStore.value!.states };
            const notesByClipId = { ...midiStore.value!.notesByClipId };
            delete envelopes['clip-a'];
            delete states['clip-a'];
            delete notesByClipId['clip-a'];
            gainEnvelopeStore.set({ ...gainEnvelopeStore.value!, envelopes });
            warpStateStore.set({ ...warpStateStore.value!, states });
            midiStore.set({ ...midiStore.value!, notesByClipId });
            automationStore.set({
                ...automationStore.value!,
                lanes: automationStore.value!.lanes.filter((lane) => lane.clipId !== 'clip-a'),
            });
        });
        expect(pending.status).toBe('returned');
        expect(gainEnvelopeStore.value?.envelopes['clip-a']).toBeUndefined();
        expect(warpStateStore.value?.states['clip-a']).toBeUndefined();
        expect(midiStore.value?.notesByClipId['clip-a']).toBeUndefined();
        expect(automationStore.value?.lanes.some((lane) => lane.clipId === 'clip-a')).toBe(false);
        setArrangementEventBus({ emit: () => Promise.resolve() });
        const pendingBeforeSelection = countPendingAutomergeStorageWrites();
        selectTrack(null);
        const localGhost = createClipFixture('hidden-peer-local-ghost', 9, 10);
        trackStore.set({ ...trackStore.value!, ghostClips: [localGhost] });
        expect(countPendingAutomergeStorageWrites()).toBe(pendingBeforeSelection);
        expect(trackStore.value?.selectedTrackId).toBeNull();
        const raw = structuredClone(getCrdtDoc('root'));
        const heads = Automerge.getHeads(getCrdtDoc('root')!);
        const owners = ownerProjections();
        const history = structuredClone(undoHistoryStore.value);
        const mirror = sessionStorage.getItem(UNDO_SESSION_KEY);
        const writes = [
            vi.spyOn(trackStore, 'set'),
            vi.spyOn(midiStore, 'set'),
            vi.spyOn(gainEnvelopeStore, 'set'),
            vi.spyOn(warpStateStore, 'set'),
            vi.spyOn(automationStore, 'set'),
            vi.spyOn(takeLaneStore, 'set'),
            vi.spyOn(undoHistoryStore, 'set'),
            vi.spyOn(Storage.prototype, 'setItem'),
        ];
        try {
            expect.soft((await undo()).headConsumed).toBe(false);
            expect.soft(getCrdtDoc('root')).toEqual(raw);
            expect.soft(Automerge.getHeads(getCrdtDoc('root')!)).toEqual(heads);
            expect.soft(ownerProjections()).toEqual(owners);
            expect.soft(undoHistoryStore.value).toEqual(history);
            expect.soft(sessionStorage.getItem(UNDO_SESSION_KEY)).toBe(mirror);
            expect.soft(clipOnTrack(TRACK_ID, 'clip-a')).toBeUndefined();
            for (const write of writes) {
                expect.soft(write).not.toHaveBeenCalled();
            }
        } finally {
            for (const write of writes) {
                write.mockRestore();
            }
            pending.abort();
        }
        projectCrdtToStores();
        expect(getCrdtDoc('root')).toEqual(raw);
        expect(Automerge.getHeads(getCrdtDoc('root')!)).toEqual(heads);
        expect(undoHistoryStore.value).toEqual(history);
        expect(sessionStorage.getItem(UNDO_SESSION_KEY)).toBe(mirror);
        expect(getCrdtDoc<PeerProject>('root')?.gainEnvelopes.envelopes['clip-a']).toEqual(peerGain);
        expect(gainEnvelopeStore.value?.envelopes['clip-a']).toEqual(peerGain);
        expect(warpStateStore.value?.states['clip-a']).toEqual(peerWarp);
        expect(midiStore.value?.notesByClipId['clip-a']).toEqual([peerNote]);
        expect(automationStore.value?.lanes).toContainEqual(peerLane);
        expect(trackStore.value?.selectedTrackId).toBeNull();
        expect(trackStore.value?.ghostClips).toEqual([localGhost]);
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeUndefined();
    });

    it.each(
        [false, true].flatMap((grouped) => [
            { grouped, settle: 'abort', peerMidi: true },
            { grouped, settle: 'commit', peerMidi: true },
            { grouped, settle: 'commit', peerMidi: false },
        ])
    )(
        'saved remove Redo preserves a foreign pending capture grouped=$grouped settle=$settle peerMidi=$peerMidi',
        async ({ grouped, settle, peerMidi }) => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
            const committedNote = { id: 'captured-note', pitch: 60, startBeat: 0, duration: 1, velocity: 90 };
            const committedTake = { ...createTake('clip-a', 'Committed take A', 0, 4), selected: true };
            const committedLane = {
                ...createTakeLane(TRACK_ID),
                id: 'captured-take-lane',
                takes: [committedTake],
                activeCompRegions: [],
            };
            midiStore.set({
                probabilitySeed: 1,
                notesByClipId: { 'clip-a': [committedNote] },
                ccByClipId: {},
                pitchBendByClipId: {},
            });
            takeLaneStore.set({ lanes: [committedLane] });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            if (grouped) {
                const result = await executeAppActionBatch(
                    [
                        { type: 'removeClip', payload: { clipId: 'clip-a' } },
                        { type: 'removeClip', payload: { clipId: 'clip-b' } },
                    ],
                    { source: 'manual', groupId: 'pending-owner-group' }
                );
                expect(result.status).toBe('committed');
            } else {
                await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' });
            }
            const entryCount = grouped ? 2 : 1;
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(entryCount)
            );
            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(
                    entryCount
                )
            );
            reloadSavedProject();

            const pendingNote = peerMidi ? { ...committedNote, pitch: 72 } : committedNote;
            const pendingTake = { ...committedTake, name: 'Unpublished take B' };
            const pending = runWithAutomergeStorageTransaction(undefined, () => {
                if (peerMidi) {
                    midiStore.set({ ...midiStore.value!, notesByClipId: { 'clip-a': [pendingNote] } });
                }
                takeLaneStore.set({ lanes: [{ ...committedLane, takes: [pendingTake] }] });
            });
            expect(pending.status).toBe('returned');
            expect(midiStore.value?.notesByClipId['clip-a']).toEqual([pendingNote]);
            expect(getCrdtDoc<PeerProject>('root')?.midi.notesByClipId['clip-a']).toEqual([committedNote]);
            expect(takeLaneStore.value?.lanes[0]?.takes[0]?.name).toBe(pendingTake.name);
            expect(getCrdtDoc<PeerProject>('root')?.takeLanes.lanes[0]?.takes[0]?.name).toBe(committedTake.name);
            const raw = structuredClone(getCrdtDoc('root'));
            const heads = Automerge.getHeads(getCrdtDoc('root')!);
            const owners = ownerProjections();
            const history = structuredClone(undoHistoryStore.value);
            const mirror = sessionStorage.getItem(UNDO_SESSION_KEY);
            const held = undoHistoryStore.value?.future.find(
                (entry) =>
                    entry.kind === 'action' &&
                    entry.action.type === 'removeClip' &&
                    entry.action.payload.clipId === 'clip-a'
            );
            if (held?.kind !== 'action') {
                throw new Error('Expected the genuine saved removal inverse');
            }
            const inverse = held.inverseAction;
            try {
                await redo();
                expect(getCrdtDoc('root')).toEqual(raw);
                expect(Automerge.getHeads(getCrdtDoc('root')!)).toEqual(heads);
                expect(ownerProjections()).toEqual(owners);
                expect(undoHistoryStore.value).toEqual(history);
                expect(sessionStorage.getItem(UNDO_SESSION_KEY)).toBe(mirror);
                expect(held.inverseAction).toBe(inverse);
            } finally {
                if (settle === 'commit') {
                    pending.commit();
                } else {
                    pending.abort();
                }
            }

            const expectedNote = settle === 'commit' ? pendingNote : committedNote;
            const expectedTake = settle === 'commit' ? pendingTake : committedTake;
            projectCrdtToStores();
            expect(getCrdtDoc<PeerProject>('root')?.midi.notesByClipId['clip-a']).toEqual([expectedNote]);
            expect(midiStore.value?.notesByClipId['clip-a']).toEqual([expectedNote]);
            const expectedTakeLanes = { lanes: [{ ...committedLane, takes: [expectedTake] }] };
            expect(getCrdtDoc<PeerProject>('root')?.takeLanes).toEqual(expectedTakeLanes);
            expect(takeLaneStore.value).toEqual(expectedTakeLanes);
            if (settle === 'commit' && peerMidi) {
                // Committed peer MIDI differs from the restored removal capture.
                // A late take alone may refresh the inverse; a changed note may not.
                const mirrorWrite = vi.spyOn(Storage.prototype, 'setItem');
                try {
                    await expectReplayRefused('redo');
                    expect(mirrorWrite).not.toHaveBeenCalled();
                } finally {
                    mirrorWrite.mockRestore();
                }
                expect(sessionStorage.getItem(UNDO_SESSION_KEY)).toBe(mirror);
                expect(held.inverseAction).toBe(inverse);
                expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeDefined();
                expect(getCrdtDoc<PeerProject>('root')?.midi.notesByClipId['clip-a']).toEqual([pendingNote]);
                expect(getCrdtDoc<PeerProject>('root')?.takeLanes).toEqual(expectedTakeLanes);
                return;
            }
            await redo();
            expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeUndefined();
            if (settle === 'commit') {
                expect(held.inverseAction).not.toBe(inverse);
                expect(held.inverseAction).not.toEqual(inverse);
            }
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(entryCount)
            );
            reloadSavedProject();
            expect((await undo()).headConsumed).toBe(true);
            expect(getCrdtDoc<PeerProject>('root')?.midi.notesByClipId['clip-a']).toEqual([expectedNote]);
            expect(midiStore.value?.notesByClipId['clip-a']).toEqual([expectedNote]);
            expect(getCrdtDoc<PeerProject>('root')?.takeLanes).toEqual(expectedTakeLanes);
            expect(takeLaneStore.value).toEqual(expectedTakeLanes);
            expectValidProject();
        }
    );
    it('drops a saved removal with negative clip placement before hydration', async () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        prepareAutomationMove();
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: {
                'clip-a': [{ id: 'negative-geometry-note', pitch: 60, startBeat: 0, duration: 1, velocity: 90 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        flushAutomergeStorageWrites();
        expectValidProject();
        await executeAppAction(
            { type: 'removeClip', payload: { clipId: 'clip-a', ripple: false } },
            { source: 'manual' }
        );
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
        );
        const saved = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        if (!Array.isArray(saved.past)) {
            throw new TypeError('Expected genuine removal history');
        }
        const entry = saved.past[0];
        if (!isRecord(entry) || !isRecord(entry.inverseAction) || !isRecord(entry.inverseAction.payload)) {
            throw new Error('Expected genuine removal inverse');
        }
        const capture = entry.inverseAction.payload;
        if (
            !isRecord(capture.clipSnapshot) ||
            !isRecord(capture.ripplePlan) ||
            !Array.isArray(capture.ripplePlan.removedClips) ||
            !isRecord(capture.ripplePlan.removedClips[0])
        ) {
            throw new Error('Expected paired genuine clip capture');
        }
        expect(capture.clipSnapshot.startBeat).toBe(0);
        expect(capture.ripplePlan.removedClips[0].startBeat).toBe(0);
        capture.clipSnapshot.startBeat = -1;
        capture.ripplePlan.removedClips[0].startBeat = -1;
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
        reloadSavedProject();
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        const raw = structuredClone(getCrdtDoc('root'));
        const heads = Automerge.getHeads(getCrdtDoc('root')!);
        const owners = ownerProjections();
        expect((await undo()).headConsumed).toBe(false);
        expect(getCrdtDoc('root')).toEqual(raw);
        expect(Automerge.getHeads(getCrdtDoc('root')!)).toEqual(heads);
        expect(ownerProjections()).toEqual(owners);
        expectValidProject();
    });

    it.each([
        ['remove', 'beforeCommit'],
        ['splitUndo', 'beforeCommit'],
        ['remove', 'documentChange'],
        ['splitUndo', 'documentChange'],
    ] as const)(
        'refuses %s source publication when the actual retiring lane host changes at %s',
        async (operation, timing) => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
            const other = createTrack({ id: 'late-source-host', name: 'Other host', kind: 'midi' });
            trackStore.set({ ...trackStore.value!, tracks: [...trackStore.value!.tracks, other] });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            if (operation === 'splitUndo') {
                await executeAppAction(
                    { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2, rightClipId: 'late-source-right' } },
                    { source: 'manual' }
                );
            }
            const clipId = operation === 'remove' ? 'clip-a' : 'late-source-right';
            const take = createTake(clipId, 'Actual retiring source', 0, 4);
            syncPeerProject((project) => {
                project.takeLanes.lanes.push({
                    ...createTakeLane(TRACK_ID),
                    id: 'late-source-lane',
                    takes: [take],
                });
            });
            const history = structuredClone(undoHistoryStore.value);
            let peer: unknown;
            let checked = false;
            const intervene = () => {
                checked = true;
                runOutsideAutomergeStoragePublisherScope(() =>
                    syncPeerProject((project) => {
                        project.takeLanes.lanes[0]!.trackId = other.id;
                    })
                );
                peer = structuredClone(getCrdtDoc('root'));
            };
            if (timing === 'documentChange') {
                configureAutomergeStoragePort({
                    getDoc: getCrdtDoc,
                    getDocHeads: (id) => {
                        const doc = getCrdtDoc(id);
                        return doc && Automerge.getHeads(doc);
                    },
                    getSemanticMessage: () => undefined,
                    hasDoc: (id) => getCrdtDoc(id) !== undefined,
                    mutateDoc: ({ docId, changedKeys, changeFn, message, snapshotTransaction }) => {
                        if (docId === 'root' && !checked) {
                            intervene();
                        }
                        mutateCrdtDoc({ id: docId, changeFn, message, snapshotTransaction, localSlots: changedKeys });
                    },
                });
            }
            function intercept<Action extends AppAction>(handler: ActionHandler<Action>) {
                const execute = handler.execute;
                return vi.spyOn(handler, 'execute').mockImplementation((action, context) => {
                    const result = execute(action, context);
                    if (
                        !result ||
                        typeof result !== 'object' ||
                        !('commitValidation' in result) ||
                        !result.commitValidation
                    ) {
                        throw new Error('Actual retirement must carry a commit guard');
                    }
                    const validation = result.commitValidation;
                    return {
                        ...result,
                        commitValidation: {
                            ...validation,
                            beforeCommit: () => {
                                if (timing === 'beforeCommit') {
                                    intervene();
                                }
                                return validation.beforeCommit();
                            },
                        },
                    };
                });
            }
            const spy = operation === 'remove' ? intercept(handleRemoveClip) : intercept(handleRestoreClipSplitState);
            try {
                if (operation === 'remove') {
                    await expect(
                        executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a' } }, { source: 'manual' })
                    ).rejects.toThrow(
                        timing === 'beforeCommit'
                            ? 'Action conflicts with current project state: removeClip'
                            : 'Retired take source effect did not reach committed owners'
                    );
                } else {
                    expect((await undo()).headConsumed).toBe(false);
                }
            } finally {
                spy.mockRestore();
                registerCrdtStorageRuntime();
            }
            expect(checked).toBe(true);
            expect(getCrdtDoc('root')).toEqual(peer);
            expect(takeLaneStore.value?.lanes[0]).toMatchObject({ trackId: other.id, takes: [take] });
            expect(clipOnTrack(TRACK_ID, clipId)).toBeDefined();
            expect(undoHistoryStore.value).toEqual(history);
        }
    );

    it('refuses split Undo while a foreign unpublished take owns its capture input', async () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        await executeAppAction(
            { type: 'splitClip', payload: { clipId: 'clip-a', beat: 2, rightClipId: 'pending-right' } },
            { source: 'manual' }
        );
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(1)
        );
        reloadSavedProject();
        const committedTake = { ...createTake('pending-right', 'Committed take A', 2, 4), selected: true };
        const committedLane = {
            ...createTakeLane(TRACK_ID),
            id: 'pending-split-lane',
            takes: [committedTake],
            activeCompRegions: [],
        };
        syncPeerProject((project) => {
            project.takeLanes.lanes.push(committedLane);
        });
        const pendingTake = { ...committedTake, name: 'Unpublished take B' };
        const pending = runWithAutomergeStorageTransaction(undefined, () => {
            takeLaneStore.set({ lanes: [{ ...committedLane, takes: [pendingTake] }] });
        });
        expect(pending.status).toBe('returned');
        expect(takeLaneStore.value?.lanes[0]?.takes[0]?.name).toBe(pendingTake.name);
        expect(getCrdtDoc<PeerProject>('root')?.takeLanes.lanes[0]?.takes[0]?.name).toBe(committedTake.name);
        const raw = structuredClone(getCrdtDoc('root'));
        const heads = Automerge.getHeads(getCrdtDoc('root')!);
        const owners = ownerProjections();
        const history = structuredClone(undoHistoryStore.value);
        const mirror = sessionStorage.getItem(UNDO_SESSION_KEY);
        try {
            expect((await undo()).headConsumed).toBe(false);
            expect(getCrdtDoc('root')).toEqual(raw);
            expect(Automerge.getHeads(getCrdtDoc('root')!)).toEqual(heads);
            expect(ownerProjections()).toEqual(owners);
            expect(undoHistoryStore.value).toEqual(history);
            expect(sessionStorage.getItem(UNDO_SESSION_KEY)).toBe(mirror);
        } finally {
            pending.abort();
        }
        projectCrdtToStores();
        expect((await undo()).headConsumed).toBe(true);
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
        );
        reloadSavedProject();
        await redo();
        expect(getCrdtDoc<PeerProject>('root')?.takeLanes.lanes).toEqual([committedLane]);
        expect(takeLaneStore.value?.lanes).toEqual([committedLane]);
        expectValidProject();
    });

    it('refuses a second forward batch removal while its take capture is foreign unpublished state', async () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
        trackStore.set({ ...trackStore.value!, selectedTrackId: null });
        const committedTake = { ...createTake('clip-b', 'Committed forward take A', 4, 8), selected: true };
        const committedLane = {
            ...createTakeLane(TRACK_ID),
            id: 'forward-held-lane',
            takes: [committedTake],
            activeCompRegions: [],
        };
        takeLaneStore.set({ lanes: [committedLane] });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        expectValidProject();
        const actions = (): AppAction[] => [
            { type: 'removeClip', payload: { clipId: 'clip-a', ripple: false } },
            { type: 'removeClip', payload: { clipId: 'clip-b', ripple: false } },
        ];
        const pending = runWithAutomergeStorageTransaction(undefined, () => {
            takeLaneStore.set({ lanes: [{ ...committedLane, takes: [{ ...committedTake, name: 'Unpublished B' }] }] });
        });
        expect(pending.status).toBe('returned');
        expect(getCrdtDoc<PeerProject>('root')?.takeLanes.lanes).toEqual([committedLane]);
        const raw = structuredClone(getCrdtDoc('root'));
        const heads = Automerge.getHeads(getCrdtDoc('root')!);
        const owners = ownerProjections();
        const history = structuredClone(undoHistoryStore.value);
        try {
            const result = await executeAppActionBatch(actions(), {
                source: 'manual',
                groupId: 'forward-capture-group',
            });
            expect(result.status).toBe('conflicted');
            expect(getCrdtDoc('root')).toEqual(raw);
            expect(Automerge.getHeads(getCrdtDoc('root')!)).toEqual(heads);
            expect(ownerProjections()).toEqual(owners);
            expect(undoHistoryStore.value).toEqual(history);
        } finally {
            pending.abort();
        }
        projectCrdtToStores();
        const settled = await executeAppActionBatch(actions(), {
            source: 'manual',
            groupId: 'forward-capture-group',
        });
        expect(settled.status).toBe('committed');
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
        );
        reloadSavedProject();
        expect((await undo()).headConsumed).toBe(true);
        expect(getCrdtDoc<PeerProject>('root')?.takeLanes.lanes).toEqual([committedLane]);
        expect(takeLaneStore.value?.lanes).toEqual([committedLane]);
        expectValidProject();
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(2)
        );
        reloadSavedProject();
        await redo();
        expect(getCrdtDoc<PeerProject>('root')?.tracks.tracks[0]?.clips).toEqual([]);
        expect(getCrdtDoc<PeerProject>('root')?.takeLanes.lanes).toEqual([]);
        expectValidProject();
    });

    it.each(['note', 'take', 'distinct'] as const)(
        'replays a saved remove then duplicate after discard frees identity source=%s',
        async (source) => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
            const noteId = 'captured-reusable-identity';
            const takeId = 'captured-reusable-take';
            let copyId = 'independent-copy-identity';
            if (source === 'note') {
                copyId = noteId;
            } else if (source === 'take') {
                copyId = takeId;
            }
            const retiredTake = { ...createTake('clip-a', 'Removed pass', 0, 4), id: takeId };
            const peerTake = { ...createTake('clip-b', 'Retained pass', 4, 8), id: 'retained-peer-take' };
            const mixedLane = {
                ...createTakeLane(TRACK_ID),
                id: 'mixed-retirement-lane',
                takes: [retiredTake, peerTake],
                activeCompRegions: [
                    { startBeat: 0, endBeat: 4, takeId },
                    { startBeat: 4, endBeat: 8, takeId: peerTake.id },
                ],
            };
            midiStore.set({
                probabilitySeed: 1,
                notesByClipId: { 'clip-a': [{ id: noteId, pitch: 60, startBeat: 0, duration: 1, velocity: 90 }] },
                ccByClipId: {},
                pitchBendByClipId: {},
            });
            takeLaneStore.set({ lanes: [mixedLane] });
            flushAutomergeStorageWrites();
            stopProjectionBridge = setupProjectionBridge();
            projectCrdtToStores();
            trackStore.set({ ...trackStore.value!, selectedTrackId: null });
            flushAutomergeStorageWrites();
            expectValidProject();
            const originalRaw = structuredClone(getCrdtDoc('root'));
            const originalOwners = ownerProjections();
            const groupId = 'remove-duplicate-group';
            const options = { source: 'manual' as const, groupId };
            await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-a', ripple: false } }, options);
            expect(takeLaneStore.value?.lanes).toEqual([
                {
                    ...mixedLane,
                    takes: [peerTake],
                    activeCompRegions: [{ startBeat: 4, endBeat: 8, takeId: peerTake.id }],
                },
            ]);
            await executeAppAction(
                {
                    type: 'duplicateClipAt',
                    payload: { clipId: 'clip-b', targetClipId: copyId, destinationTrackId: TRACK_ID, startBeat: 12 },
                },
                options
            );
            expect(clipOnTrack(TRACK_ID, copyId)).toBeDefined();
            expectValidProject();
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
            );
            reloadSavedProject();
            expect(undoHistoryStore.value!.past.map((entry) => entry.groupId)).toEqual([groupId, groupId]);
            for (let cycle = 0; cycle < 2; cycle += 1) {
                expect((await undo({ stepOverConflicts: false })).headConsumed).toBe(true);
                expect(getCrdtDoc('root')).toEqual(originalRaw);
                expect(ownerProjections()).toEqual(originalOwners);
                expectValidProject();
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(2)
                );
                reloadSavedProject();
                await redo();
                expect(clipOnTrack(TRACK_ID, 'clip-a')).toBeUndefined();
                expect(clipOnTrack(TRACK_ID, copyId)).toBeDefined();
                expectValidProject();
                await vi.waitFor(() =>
                    expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
                );
                reloadSavedProject();
            }
        }
    );

    it('round-trips a revert-created trim loop removal and replays its exact inverse after reload', async () => {
        setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            recordBatch: recordActionHistoryEntries,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });
        clearActionHistory();
        const loopedClip = { ...createClipFixture('clip-a', 0, 4), loopEnabled: true };
        trackStore.set({
            ...trackStore.value!,
            tracks: trackStore.value!.tracks.map((track) =>
                track.id === TRACK_ID ? { ...track, clips: [loopedClip] } : track
            ),
        });
        flushAutomergeStorageWrites();

        await executeAppAction({ type: 'trimClipEnd', payload: { clipId: 'clip-a', newEndBeat: 8 } });
        await vi.waitFor(() => expect(actionHistoryStore.value?.entries).toHaveLength(1));
        const originalHistory = actionHistoryStore.value!.entries[0]!;
        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ endBeat: 8, loopLength: 4 });

        await expect(revertAction(originalHistory.id)).resolves.toEqual({ status: 'executed' });
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(2)
        );
        const revertEntry = undoHistoryStore.value!.past[1]!;
        expect(revertEntry).toMatchObject({
            kind: 'action',
            forwardOrigin: 'revert',
            action: {
                type: 'trimClipEnd',
                payload: {
                    clipId: 'clip-a',
                    newEndBeat: 4,
                    expectedEndBeat: 8,
                    loopChange: { from: { loopLength: 4 }, to: { loopLength: null } },
                },
            },
            inverseAction: {
                type: 'trimClipEnd',
                payload: {
                    clipId: 'clip-a',
                    newEndBeat: 8,
                    expectedEndBeat: 4,
                    loopChange: { from: { loopLength: null }, to: { loopLength: 4 } },
                },
            },
            redoAction: {
                type: 'trimClipEnd',
                payload: {
                    clipId: 'clip-a',
                    newEndBeat: 4,
                    expectedEndBeat: 8,
                    loopChange: { from: { loopLength: 4 }, to: { loopLength: null } },
                },
            },
        });
        if (revertEntry.kind !== 'action') {
            throw new Error('Expected the revert-created action entry');
        }
        expect(handleTrimClipEnd.validateSessionEntry?.(revertEntry)).toBe(true);
        const revertedClip = clipOnTrack(TRACK_ID, 'clip-a');
        expect(revertedClip).toMatchObject({ endBeat: 4, loopEnabled: true });
        expect(Object.hasOwn(revertedClip ?? {}, 'loopLength')).toBe(false);

        stampSessionUndoWitness();
        reloadSavedProject();
        expect(undoHistoryStore.value?.past).toHaveLength(2);
        expect(undoHistoryStore.value?.past[1]).toMatchObject({ kind: 'action', forwardOrigin: 'revert' });
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ endBeat: 4, loopEnabled: true });
        expect(Object.hasOwn(clipOnTrack(TRACK_ID, 'clip-a') ?? {}, 'loopLength')).toBe(false);

        expect((await undo()).headConsumed).toBe(true);
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ endBeat: 8, loopLength: 4 });
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
        );
        stampSessionUndoWitness();
        reloadSavedProject();
        expect(undoHistoryStore.value?.future).toHaveLength(1);
        expect(undoHistoryStore.value?.future[0]).toMatchObject({ kind: 'action', forwardOrigin: 'revert' });
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ endBeat: 8, loopLength: 4 });

        await redo();
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ endBeat: 4, loopEnabled: true });
        expect(Object.hasOwn(clipOnTrack(TRACK_ID, 'clip-a') ?? {}, 'loopLength')).toBe(false);
        expect(undoHistoryStore.value?.future).toEqual([]);
    });

    it('round-trips a revert-created trim after a later loop-length change', async () => {
        setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            recordBatch: recordActionHistoryEntries,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });
        clearActionHistory();
        const loopedClip = { ...createClipFixture('clip-a', 0, 4), loopEnabled: true };
        trackStore.set({
            ...trackStore.value!,
            tracks: trackStore.value!.tracks.map((track) =>
                track.id === TRACK_ID ? { ...track, clips: [loopedClip] } : track
            ),
        });
        flushAutomergeStorageWrites();

        await executeAppAction({ type: 'trimClipEnd', payload: { clipId: 'clip-a', newEndBeat: 8 } });
        await vi.waitFor(() => expect(actionHistoryStore.value?.entries).toHaveLength(1));
        const originalHistory = actionHistoryStore.value!.entries[0]!;
        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ endBeat: 8, loopLength: 4 });

        await executeAppAction({ type: 'setClipLoopLength', payload: { clipId: 'clip-a', loopLength: 2 } });
        await vi.waitFor(() => expect(actionHistoryStore.value?.entries).toHaveLength(2));
        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(2));
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ endBeat: 8, loopLength: 2 });

        await expect(revertAction(originalHistory.id)).resolves.toEqual({ status: 'executed' });
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(3)
        );
        const revertEntry = undoHistoryStore.value!.past[2]!;
        expect(revertEntry).toMatchObject({
            kind: 'action',
            forwardOrigin: 'revert',
            action: {
                type: 'trimClipEnd',
                payload: {
                    clipId: 'clip-a',
                    newEndBeat: 4,
                    expectedEndBeat: 8,
                    loopChange: { from: { loopLength: 4 }, to: { loopLength: null } },
                },
            },
            inverseAction: {
                type: 'trimClipEnd',
                payload: {
                    clipId: 'clip-a',
                    newEndBeat: 8,
                    expectedEndBeat: 4,
                    loopChange: { from: { loopLength: null }, to: { loopLength: 4 } },
                },
            },
            redoAction: {
                type: 'trimClipEnd',
                payload: {
                    clipId: 'clip-a',
                    newEndBeat: 4,
                    expectedEndBeat: 8,
                    loopChange: { from: { loopLength: 4 }, to: { loopLength: null } },
                },
            },
        });
        if (revertEntry.kind !== 'action') {
            throw new Error('Expected the revert-created action entry');
        }
        expect(handleTrimClipEnd.validateSessionEntry?.(revertEntry)).toBe(true);
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ endBeat: 4, loopEnabled: true, loopLength: 2 });

        stampSessionUndoWitness();
        reloadSavedProject();
        expect(undoHistoryStore.value?.past).toHaveLength(3);
        expect(undoHistoryStore.value?.past[2]).toMatchObject({ kind: 'action', forwardOrigin: 'revert' });
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ endBeat: 4, loopEnabled: true, loopLength: 2 });

        expect((await undo()).headConsumed).toBe(true);
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ endBeat: 8, loopLength: 2 });
        await vi.waitFor(() =>
            expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).future).toHaveLength(1)
        );
        stampSessionUndoWitness();
        reloadSavedProject();
        expect(undoHistoryStore.value?.future).toHaveLength(1);
        expect(undoHistoryStore.value?.future[0]).toMatchObject({ kind: 'action', forwardOrigin: 'revert' });
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ endBeat: 8, loopLength: 2 });

        await redo();
        expect(clipOnTrack(TRACK_ID, 'clip-a')).toMatchObject({ endBeat: 4, loopEnabled: true, loopLength: 2 });
        expect(undoHistoryStore.value?.future).toEqual([]);
    });
});
