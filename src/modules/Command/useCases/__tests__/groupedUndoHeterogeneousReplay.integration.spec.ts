import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { configureAudioEngineRuntime } from '#/app/configureAudioEngineRuntime';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { initInputMonitoringProjectAccess } from '#/app/initInputMonitoringProjectAccess';
import { registerCommandPorts } from '#/app/registerCommandPorts';
import { registerKernelPorts } from '#/app/registerKernelPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    defaultGainEnvelopeStoreState,
    defaultTrackState,
    defaultWarpStateStoreState,
    gainEnvelopeStore,
    takeLaneStore,
    trackStore,
    warpStateStore,
    type GainEnvelopeStoreState,
    type TakeLaneStoreState,
    type Track,
    type TrackStoreState,
} from '#/modules/Arrangement/stores';
import { addClip, createTrack, setArrangementEventBus, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { getAudioContext, getTrackStrip, removeBusStrip } from '#/modules/AudioEngine/useCases';
import { automationStore, type AutomationStoreState } from '#/modules/Automation/stores';
import {
    captureDurableDocumentWitness,
    createCrdtDoc,
    getCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { midiStore, type MidiStoreState } from '#/modules/MIDI/stores';
import { type AppAction } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { type ActionUndoEntry, type UndoEntry } from '../../models/UndoEntry';
import { clearHandlerRegistry, registerHandlerMap } from '../../stores/handlerRegistry';
import { macroStore } from '../../stores/macroStore';
import { undoStore as undoHistoryStore } from '../../stores/undoStore';
import { setActionHistoryMetadataPort } from '../actionHistoryMetadataPort';
import { clearUndoHistory } from '../clearUndoHistory';
import { executeAppActionBatch } from '../executeAppActionBatch';
import { executeUserAppAction } from '../executeUserAppAction';
import { getCommandHandler } from '../getCommandHandler';
import { reconcileSessionUndoForProject } from '../reconcileSessionUndoForProject';
import { redo } from '../redo';
import { registerProductionCommandHandlers } from '../registerProductionCommandHandlers';
import { resetActionReplayAuthority } from '../resetActionReplayAuthority';
import { stampSessionUndoWitness } from '../stampSessionUndoWitness';
import { undo } from '../undo';

beforeEach(() => {
    fillActionDispatchRegisteredPorts();
});

// #3814 — sequential single actions sharing one `groupId` form heterogeneous
// groups legitimately, and a grouped undo replays the group's inverses as one
// atomic batch newest-first. The batch preflight used to validate every member
// against the LIVE pre-batch state, while the batch's sequential execution
// gives each member the writes of its predecessors — so a member whose
// predecessors restore its preconditions (a duplicated clip a `restoreTrack`
// sibling brings back) could never pass, wrote nothing, and failed identically
// on every retry: the group was permanently un-undoable.
//
// These specs run the REAL production handlers, the REAL stores and the REAL
// undo machinery over the issue's reproduce: a clip re-homing, a clip
// duplication and a destroying track removal sharing one group. The re-homing
// action's handler ships without `validate`, so `createHandler` marks it a
// singleton and `executeAppAction` keeps its entry out of every history group;
// the grouped atomic replay is therefore the [duplicateClip, removeTrack] pair
// and the re-homing inverse replays on the following press. One gesture, and
// the undo presses must walk the whole gesture back with no conflict noise.

const SOURCE_TRACK_ID = 'track-t1';
const REMOVED_TRACK_ID = 'track-t2';
const MOVED_CLIP_ID = 'clip-c';
const SURVIVOR_CLIP_ID = 'clip-d';
const GROUP_LABEL = 'Move, duplicate, delete track';

const SOURCE_NOTES = [
    { id: 'note-c1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 },
    { id: 'note-c2', pitch: 64, startBeat: 1, duration: 1, velocity: 90 },
] as const;

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

/** The track lifecycle events `removeTrack`/`restoreTrack` publish post-commit
 *  through the DI-injected Arrangement bus; the fixture registers a bare one so
 *  the effects run without a bootstrapped app shell. */
type ArrangementTrackEvents = {
    'track.removed': { trackId: string };
    'track.selectionChanged': { trackId: string | null; previousTrackId: string | null };
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function clipSeed(trackId: string, id: string, startBeat: number, endBeat: number, type: 'audio' | 'midi') {
    return {
        id,
        trackId,
        startBeat,
        endBeat,
        name: `Clip ${id}`,
        type,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ffffff',
    };
}

function seedProject(options: {
    readonly sourceClipType: 'audio' | 'midi';
    readonly routeSourceToRemoved: boolean;
}): void {
    const sourceTrack: Track = createTrack({ id: SOURCE_TRACK_ID, name: 'Source', kind: options.sourceClipType });
    if (options.routeSourceToRemoved) {
        sourceTrack.outputId = REMOVED_TRACK_ID;
    }
    // The re-homing move must stay a placement the timeline itself allows: a
    // clip of one kind cannot land on a track of the other kind.
    const removedTrack = createTrack({ id: REMOVED_TRACK_ID, name: 'Removed', kind: options.sourceClipType });
    setTrackStoreState({
        ...defaultTrackState,
        tracks: [sourceTrack, removedTrack],
    });
    if (addClip(clipSeed(SOURCE_TRACK_ID, MOVED_CLIP_ID, 0, 4, options.sourceClipType)) === null) {
        throw new Error('Expected the moved clip fixture to seed');
    }
    if (addClip(clipSeed(REMOVED_TRACK_ID, SURVIVOR_CLIP_ID, 8, 12, options.sourceClipType)) === null) {
        throw new Error('Expected the surviving clip fixture to seed');
    }
    if (options.sourceClipType === 'midi') {
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: { [MOVED_CLIP_ID]: SOURCE_NOTES.map((note) => ({ ...note })) },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
    }
}

/** Dispatches the issue's gesture and returns the id the duplicate minted. */
async function dispatchGroupedGesture(groupId: string): Promise<string> {
    await executeUserAppAction(
        { type: 'moveClip', payload: { clipId: MOVED_CLIP_ID, trackId: REMOVED_TRACK_ID, startBeat: 4 } },
        { groupId, groupLabel: GROUP_LABEL }
    );
    await executeUserAppAction(
        { type: 'duplicateClip', payload: { clipId: MOVED_CLIP_ID } },
        { groupId, groupLabel: GROUP_LABEL }
    );
    const duplicateClipId = clipIdsOnTrack(REMOVED_TRACK_ID).find(
        (clipId) => clipId !== MOVED_CLIP_ID && clipId !== SURVIVOR_CLIP_ID
    );
    if (!duplicateClipId) {
        throw new Error('Expected the duplicated clip on the removed track');
    }
    await executeUserAppAction(
        { type: 'removeTrack', payload: { trackId: REMOVED_TRACK_ID } },
        { groupId, groupLabel: GROUP_LABEL }
    );
    return duplicateClipId;
}

function clipIdsOnTrack(trackId: string): readonly string[] {
    return trackStore.value?.tracks.find((track) => track.id === trackId)?.clips.map((clip) => clip.id) ?? [];
}

function inverseOfPastAction(actionType: AppAction['type']): AppAction | null {
    const entries = undoHistoryStore.value?.past ?? [];
    for (const entry of [...entries].reverse()) {
        if (entry.kind === 'action' && entry.action.type === actionType) {
            return entry.inverseAction;
        }
    }
    return null;
}

function expectGroupedPairOnPast(groupId: string): void {
    const past = undoHistoryStore.value?.past ?? [];
    const grouped = past.filter((entry): entry is ActionUndoEntry => entry.kind === 'action');
    expect(grouped.map((entry) => [entry.action.type, entry.groupId])).toEqual([
        ['moveClip', undefined],
        ['duplicateClip', groupId],
        ['removeTrack', groupId],
    ]);
}

function expectTrackOrderAndSurvivor(movedClipBackWithTrack: boolean): void {
    expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, REMOVED_TRACK_ID]);
    // The surviving clip keeps its place; the moved clip returns with the
    // track the group restored, before the re-homing single replays.
    const expectedClips = movedClipBackWithTrack ? [SURVIVOR_CLIP_ID, MOVED_CLIP_ID] : [SURVIVOR_CLIP_ID];
    expect(clipIdsOnTrack(REMOVED_TRACK_ID)).toEqual(expectedClips);
}

describe('grouped undo replays mixed re-homing and destruction (#3814)', () => {
    let notifications: NotifyPayload[] = [];
    let unsubscribeFromNotifications: () => void = () => undefined;

    beforeEach(() => {
        Container.clear();
        fillAudioEngineToken();
        // Restoring a removed track rearms its committed input monitoring.
        initInputMonitoringProjectAccess();
        const notificationEventBus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeFromNotifications = notificationEventBus.on('ui.notify', (notification) => {
            notifications.push(notification);
        });
        setNotificationEventBus(notificationEventBus);
        setArrangementEventBus(createEventBus<ArrangementTrackEvents>());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('grouped undo heterogeneous replay integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        for (const handlerMap of getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true })) {
            registerHandlerMap(handlerMap);
        }
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        automationStore.set({ lanes: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        setTrackStoreState({ ...defaultTrackState });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        unsubscribeFromNotifications();
        unsubscribeFromNotifications = () => undefined;
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('replays the whole gesture: the group undoes as one batch and the re-homing single follows', async () => {
        seedProject({ sourceClipType: 'audio', routeSourceToRemoved: false });
        const groupId = `grouped-undo-plain-${crypto.randomUUID()}`;

        await dispatchGroupedGesture(groupId);

        expect(clipIdsOnTrack(REMOVED_TRACK_ID)).toEqual([]);
        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID]);
        expectGroupedPairOnPast(groupId);

        // The full replay order `executeActionGroupUndo` would build from this
        // gesture's entries, including the re-homing single's inverse. The
        // batch preflight calls each member's `validate` against LIVE state
        // before anything runs, so the re-homing inverse — whose track only a
        // prior sibling's restore re-establishes — must pass there through its
        // projection, exactly as the two grouped members do.
        const pastEntries = undoHistoryStore.value?.past ?? [];
        const replayInverses = [...pastEntries]
            .reverse()
            .flatMap((entry) => (entry.kind === 'action' && entry.inverseAction !== null ? [entry.inverseAction] : []));
        expect(replayInverses.map((action) => action.type)).toEqual([
            'restoreTrack',
            'discardDuplicatedClip',
            'restoreClipPlacement',
        ]);
        for (const [actionIndex, action] of replayInverses.entries()) {
            const handler = getCommandHandler(action);
            if (!handler?.validate) {
                throw new Error(`Expected a validating handler for ${action.type}`);
            }
            expect(handler.validate(action, { actions: replayInverses, actionIndex })).toBe(true);
        }

        // First press: the grouped pair replays as ONE atomic batch — the
        // track (carrying the moved clip) comes back and the duplicate is
        // dropped — and the group is consumed whole.
        await expect(undo()).resolves.toEqual({ headConsumed: true });

        expect(notifications).toEqual([]);
        expectTrackOrderAndSurvivor(true);
        expect(clipIdsOnTrack(SOURCE_TRACK_ID)).toEqual([]);
        expect(undoHistoryStore.value?.past).toHaveLength(1);

        // Second press: the re-homing single (never grouped — its handler is
        // a singleton batch) replays the clip's original placement.
        await expect(undo()).resolves.toEqual({ headConsumed: true });

        expect(notifications).toEqual([]);
        expect(clipIdsOnTrack(SOURCE_TRACK_ID)).toEqual([MOVED_CLIP_ID]);
        const restoredClip = trackStore.value?.tracks
            .find((track) => track.id === SOURCE_TRACK_ID)
            ?.clips.find((clip) => clip.id === MOVED_CLIP_ID);
        expect(restoredClip).toMatchObject({ trackId: SOURCE_TRACK_ID, startBeat: 0, endBeat: 4 });
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect(undoHistoryStore.value?.future).toHaveLength(3);
    });

    it('replays the whole gesture when the duplicate carries generated MIDI state', async () => {
        seedProject({ sourceClipType: 'midi', routeSourceToRemoved: false });
        const groupId = `grouped-undo-generated-${crypto.randomUUID()}`;

        const duplicateClipId = await dispatchGroupedGesture(groupId);

        // The duplicate's inverse carries a generated-MIDI guard over the
        // copied notes — the leg the restoreTrack sibling used to break.
        const discardInverse = inverseOfPastAction('duplicateClip');
        expect(discardInverse?.type).toBe('discardDuplicatedClip');
        expect(
            discardInverse?.type === 'discardDuplicatedClip'
                ? discardInverse.payload.generatedMidiStateGuard
                : undefined
        ).toBeDefined();
        expectGroupedPairOnPast(groupId);

        await expect(undo()).resolves.toEqual({ headConsumed: true });

        expect(notifications).toEqual([]);
        expectTrackOrderAndSurvivor(true);
        expect(clipIdsOnTrack(SOURCE_TRACK_ID)).toEqual([]);
        // The duplicate's MIDI data is gone; the moved clip's notes came back
        // with the restored track.
        expect(midiStore.value?.notesByClipId[duplicateClipId]).toBeUndefined();
        expect(midiStore.value?.notesByClipId[MOVED_CLIP_ID]).toEqual(SOURCE_NOTES.map((note) => ({ ...note })));
        expect(undoHistoryStore.value?.past).toHaveLength(1);

        await expect(undo()).resolves.toEqual({ headConsumed: true });

        expect(notifications).toEqual([]);
        expect(clipIdsOnTrack(SOURCE_TRACK_ID)).toEqual([MOVED_CLIP_ID]);
        expectTrackOrderAndSurvivor(false);
        // The source clip's notes are exactly what they were before the
        // gesture — untouched by the duplicate's discard.
        expect(midiStore.value?.notesByClipId[MOVED_CLIP_ID]).toEqual(SOURCE_NOTES.map((note) => ({ ...note })));
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect(undoHistoryStore.value?.future).toHaveLength(3);
    });

    it('refuses honestly when an external edit diverges the restored-track routing expectation', async () => {
        seedProject({ sourceClipType: 'audio', routeSourceToRemoved: true });
        const groupId = `grouped-undo-diverged-${crypto.randomUUID()}`;

        await dispatchGroupedGesture(groupId);

        expectGroupedPairOnPast(groupId);
        // removeTrack reconciled the source track's output away from the
        // removed id. An external edit (no undo entry — a peer sync, not a
        // local gesture) moves it again, so the group's restoreTrack inverse
        // can no longer honestly re-establish its captured routing.
        const store = trackStore.value;
        if (!store) {
            throw new Error('Expected the track store to be initialized');
        }
        const reconciledOutputId = store.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId;
        if (!reconciledOutputId || reconciledOutputId === REMOVED_TRACK_ID) {
            throw new Error('Expected removeTrack to have reconciled the source routing');
        }
        setTrackStoreState({
            ...store,
            tracks: store.tracks.map((track) =>
                track.id === SOURCE_TRACK_ID ? { ...track, outputId: 'hw_out' } : track
            ),
        });

        await expect(undo()).resolves.toEqual({ headConsumed: false });

        // Nothing applied, the group stays on `past` retryable, and the
        // conflict is reported by name.
        expect(notifications).toEqual([
            { message: `Cannot undo "${GROUP_LABEL}": project state has changed`, level: 'warning' },
        ]);
        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID]);
        expect(clipIdsOnTrack(SOURCE_TRACK_ID)).toEqual([]);
        expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe('hw_out');
        expectGroupedPairOnPast(groupId);
        expect(undoHistoryStore.value?.future).toEqual([]);
    });
});

const PERSISTED_PROJECT_ID = 'grouped-undo-heterogeneous-replay-project';
const UNDO_SESSION_KEY = 'sourdaw-undo-session';
const CLIP_GAIN_GROUP_LABEL = 'Adjust clip gain and delete clip';
const CLIP_AND_TRACK_GROUP_LABEL = 'Delete clip and track';
const CLIP_A_ID = 'clip-a';
const CLIP_D_ID = 'clip-d';
const PEER_CLIP_ID = 'peer-clip';

type PersistedRootDoc = {
    tracks?: TrackStoreState;
    midi?: MidiStoreState;
    automation?: AutomationStoreState;
    gainEnvelopes?: GainEnvelopeStoreState;
    takeLanes?: TakeLaneStoreState;
};

type SavedUndoMirror = {
    past: unknown[];
    future: unknown[];
    projectId?: string;
    witness?: string;
};

function rootDoc(): PersistedRootDoc {
    const document = getCrdtDoc<PersistedRootDoc>('root');
    if (!document) {
        throw new Error('Expected the production root document');
    }
    return document;
}

function registerSavedHandlers(deferSessionRestore = false): void {
    clearHandlerRegistry();
    registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }), {
        deferSessionRestore,
    });
}

function isSavedUndoMirror(value: unknown): value is SavedUndoMirror {
    return (
        typeof value === 'object' &&
        value !== null &&
        'past' in value &&
        Array.isArray(value.past) &&
        'future' in value &&
        Array.isArray(value.future)
    );
}

function resetPersistedStores(): void {
    setTrackStoreState(structuredClone(defaultTrackState));
    midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
    automationStore.set({ lanes: [] });
    gainEnvelopeStore.set(structuredClone(defaultGainEnvelopeStoreState));
    takeLaneStore.set({ lanes: [] });
    warpStateStore.set(structuredClone(defaultWarpStateStoreState));
}

function saveAndReloadPersistedProject(rewriteMirror?: (mirror: SavedUndoMirror) => void): void {
    flushAutomergeStorageWrites();
    stampSessionUndoWitness();
    const rawMirror = sessionStorage.getItem(UNDO_SESSION_KEY);
    if (rawMirror === null) {
        throw new Error('Expected the undo session mirror before reload');
    }
    const parsedUnknown: unknown = JSON.parse(rawMirror);
    if (!isSavedUndoMirror(parsedUnknown)) {
        throw new Error('Expected valid undo session mirror shape');
    }
    if (rewriteMirror) {
        rewriteMirror(parsedUnknown);
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(parsedUnknown));
    }
    const savedBytes = Automerge.save(rootDoc());

    // Simulate a fresh boot: reset settled state, wipe in-memory stores and
    // undo stacks (deferred so the mirror stays intact), and drop the CRDT root.
    registerSavedHandlers(false);
    removeCrdtDoc('root');
    registerSavedHandlers(true);
    expect(undoHistoryStore.value).toEqual({ past: [], future: [] });
    resetPersistedStores();

    const loaded = Automerge.load<PersistedRootDoc>(savedBytes);
    replaceCrdtDoc({ id: 'root', doc: loaded });
    projectCrdtToStores({ resetProjections: true });
    reconcileSessionUndoForProject({
        projectId: PERSISTED_PROJECT_ID,
        captureWitness: captureDurableDocumentWitness,
    });
}

function actionTypesAndGroups(entries: readonly UndoEntry[]) {
    return entries
        .filter((entry): entry is ActionUndoEntry => entry.kind === 'action')
        .map((entry) => [entry.action.type, entry.groupId]);
}

function expectClipAAbsent(trackId: string): void {
    const projectedTrack = trackStore.value?.tracks.find((track) => track.id === trackId);
    const rawTrack = rootDoc().tracks?.tracks.find((track) => track.id === trackId);
    expect(projectedTrack).toBeDefined();
    expect(rawTrack).toBeDefined();
    expect(projectedTrack?.clips.find((clip) => clip.id === CLIP_A_ID)).toBeUndefined();
    expect(rawTrack?.clips.find((clip) => clip.id === CLIP_A_ID)).toBeUndefined();
}

function expectClipAPresent(options: {
    readonly trackId: string;
    readonly expectedGain?: number;
    readonly expectedStartBeat?: number;
    readonly expectedEndBeat?: number;
}): void {
    const projectedTrack = trackStore.value?.tracks.find((track) => track.id === options.trackId);
    const rawTrack = rootDoc().tracks?.tracks.find((track) => track.id === options.trackId);
    expect(projectedTrack).toBeDefined();
    expect(rawTrack).toBeDefined();
    const expected: Record<string, number> = {};
    if (options.expectedGain !== undefined) {
        expected.gain = options.expectedGain;
    }
    if (options.expectedStartBeat !== undefined) {
        expected.startBeat = options.expectedStartBeat;
    }
    if (options.expectedEndBeat !== undefined) {
        expected.endBeat = options.expectedEndBeat;
    }
    expect(projectedTrack?.clips.find((clip) => clip.id === CLIP_A_ID)).toMatchObject(expected);
    expect(rawTrack?.clips.find((clip) => clip.id === CLIP_A_ID)).toMatchObject(expected);
}

describe('grouped undo replay and CRDT reload for #3814 clip-gain and removeTrack defects', () => {
    let notifications: NotifyPayload[] = [];
    let unsubscribeFromNotifications: () => void = () => undefined;
    let audioContext: AudioContext | null = null;
    let originalCreateStereoPanner: PropertyDescriptor | undefined;

    beforeEach(() => {
        Container.clear();
        registerProjectSlotProjections();
        registerCommandPorts();
        registerKernelPorts();
        fillAudioEngineToken();
        configureAudioEngineRuntime();
        audioContext = getAudioContext();
        originalCreateStereoPanner = Object.getOwnPropertyDescriptor(audioContext, 'createStereoPanner');
        if (typeof audioContext.createStereoPanner !== 'function') {
            Object.defineProperty(audioContext, 'createStereoPanner', {
                value: () => ({
                    pan: {
                        value: 0,
                        setValueAtTime: (): void => {},
                        linearRampToValueAtTime: (): void => {},
                        setTargetAtTime: (): void => {},
                        cancelScheduledValues: (): void => {},
                    },
                    connect: (destination: AudioNode) => destination,
                    disconnect: () => {},
                }),
                configurable: true,
            });
        }
        initInputMonitoringProjectAccess();
        const notificationEventBus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeFromNotifications = notificationEventBus.on('ui.notify', (notification) => {
            notifications.push(notification);
        });
        setNotificationEventBus(notificationEventBus);
        setArrangementEventBus(createEventBus<ArrangementTrackEvents>());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('grouped undo saved session replay integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        registerSavedHandlers();
        clearUndoHistory();
        resetActionReplayAuthority();
        reconcileSessionUndoForProject({
            projectId: PERSISTED_PROJECT_ID,
            captureWitness: captureDurableDocumentWitness,
        });
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        resetPersistedStores();
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        resetPersistedStores();
        flushAutomergeStorageWrites();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        unsubscribeFromNotifications();
        unsubscribeFromNotifications = () => undefined;
        for (const busId of ['bus-1', 'bus-2']) {
            const busMeterPort = getTrackStrip(busId)?.meterNode?.port;
            if (busMeterPort && typeof busMeterPort.close !== 'function') {
                Object.defineProperty(busMeterPort, 'close', { value: () => undefined, configurable: true });
            }
            removeBusStrip(busId);
        }
        if (audioContext) {
            if (originalCreateStereoPanner) {
                Object.defineProperty(audioContext, 'createStereoPanner', originalCreateStereoPanner);
            } else {
                Reflect.deleteProperty(audioContext, 'createStereoPanner');
            }
            audioContext = null;
            originalCreateStereoPanner = undefined;
        }
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    describe('Defect 1: setClipGain followed by removeClip sharing one groupId', () => {
        function seedDefect1Project(includeSourceTrack = false): void {
            const tracks: Track[] = [];
            if (includeSourceTrack) {
                tracks.push(createTrack({ id: SOURCE_TRACK_ID, name: 'Source', kind: 'audio' }));
            }
            tracks.push(createTrack({ id: REMOVED_TRACK_ID, name: 'Target', kind: 'audio' }));
            setTrackStoreState({
                ...defaultTrackState,
                tracks,
            });
            if (addClip(clipSeed(REMOVED_TRACK_ID, CLIP_A_ID, 0, 4, 'audio')) === null) {
                throw new Error('Expected clip-a to seed');
            }
            if (addClip({ ...clipSeed(REMOVED_TRACK_ID, CLIP_D_ID, 8, 12, 'audio'), gain: 0.8 }) === null) {
                throw new Error('Expected clip-d to seed');
            }
            flushAutomergeStorageWrites();
        }

        async function dispatchGainAndRemoveGroup(groupId: string): Promise<void> {
            await executeUserAppAction(
                { type: 'setClipGain', payload: { clipId: CLIP_A_ID, gain: 0.5 } },
                { groupId, groupLabel: CLIP_GAIN_GROUP_LABEL }
            );
            await executeUserAppAction(
                { type: 'removeClip', payload: { clipId: CLIP_A_ID, ripple: false } },
                { groupId, groupLabel: CLIP_GAIN_GROUP_LABEL }
            );
        }

        it('survives Automerge save/reload and replays two full Undo/Redo cycles with exact raw CRDT and projected gain', async () => {
            seedDefect1Project();
            const groupId = `gain-remove-cycle-${crypto.randomUUID()}`;

            await dispatchGainAndRemoveGroup(groupId);
            expectClipAAbsent(REMOVED_TRACK_ID);
            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['setClipGain', groupId],
                ['removeClip', groupId],
            ]);

            saveAndReloadPersistedProject();

            expectClipAAbsent(REMOVED_TRACK_ID);
            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['setClipGain', groupId],
                ['removeClip', groupId],
            ]);
            expect(undoHistoryStore.value?.future).toEqual([]);

            // Cycle 1: Undo -> Redo
            await expect(undo()).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectClipAPresent({ trackId: REMOVED_TRACK_ID, expectedGain: 1 });
            expect(undoHistoryStore.value?.past).toEqual([]);
            expect(actionTypesAndGroups(undoHistoryStore.value?.future ?? [])).toEqual([
                ['setClipGain', groupId],
                ['removeClip', groupId],
            ]);

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expectClipAAbsent(REMOVED_TRACK_ID);
            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['setClipGain', groupId],
                ['removeClip', groupId],
            ]);
            expect(undoHistoryStore.value?.future).toEqual([]);

            // Cycle 2: Undo -> Redo -> Undo
            await expect(undo()).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectClipAPresent({ trackId: REMOVED_TRACK_ID, expectedGain: 1 });
            expect(undoHistoryStore.value?.past).toEqual([]);
            expect(actionTypesAndGroups(undoHistoryStore.value?.future ?? [])).toEqual([
                ['setClipGain', groupId],
                ['removeClip', groupId],
            ]);

            committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expectClipAAbsent(REMOVED_TRACK_ID);
            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['setClipGain', groupId],
                ['removeClip', groupId],
            ]);
            expect(undoHistoryStore.value?.future).toEqual([]);

            await expect(undo()).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectClipAPresent({ trackId: REMOVED_TRACK_ID, expectedGain: 1 });
            expect(undoHistoryStore.value?.past).toEqual([]);
            expect(actionTypesAndGroups(undoHistoryStore.value?.future ?? [])).toEqual([
                ['setClipGain', groupId],
                ['removeClip', groupId],
            ]);
        });

        it('refuses Redo atomically when a peer changes clip-a gain after Undo', async () => {
            seedDefect1Project();
            const groupId = `gain-remove-redo-conflict-${crypto.randomUUID()}`;

            await dispatchGainAndRemoveGroup(groupId);
            saveAndReloadPersistedProject();

            await expect(undo()).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expectClipAPresent({ trackId: REMOVED_TRACK_ID, expectedGain: 1 });

            // Peer edits clip-a gain without an undo entry.
            const liveState = trackStore.value!;
            setTrackStoreState({
                ...liveState,
                tracks: liveState.tracks.map((track) => {
                    if (track.id !== REMOVED_TRACK_ID) {
                        return track;
                    }
                    return {
                        ...track,
                        clips: track.clips.map((clip) => (clip.id === CLIP_A_ID ? { ...clip, gain: 0.25 } : clip)),
                    };
                }),
            });
            flushAutomergeStorageWrites();

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();

            expect(committed).toBe(0);
            expect(notifications).toEqual([
                { message: `Cannot redo "${CLIP_GAIN_GROUP_LABEL}": project state has changed`, level: 'warning' },
            ]);
            expectClipAPresent({ trackId: REMOVED_TRACK_ID, expectedGain: 0.25 });
            expect(undoHistoryStore.value?.past).toEqual([]);
            expect(actionTypesAndGroups(undoHistoryStore.value?.future ?? [])).toEqual([
                ['setClipGain', groupId],
                ['removeClip', groupId],
            ]);
        });

        it('refuses Undo atomically when a peer recreates clip-a on another track before Undo', async () => {
            seedDefect1Project(true);
            const groupId = `gain-remove-peer-recreate-${crypto.randomUUID()}`;

            await dispatchGainAndRemoveGroup(groupId);
            saveAndReloadPersistedProject();

            if (addClip({ ...clipSeed(SOURCE_TRACK_ID, CLIP_A_ID, 2, 6, 'audio'), gain: 0.9 }) === null) {
                throw new Error('Expected peer recreation of clip-a to succeed');
            }
            flushAutomergeStorageWrites();

            await expect(undo()).resolves.toEqual({ headConsumed: false });
            flushAutomergeStorageWrites();

            expect(notifications).toEqual([
                { message: `Cannot undo "${CLIP_GAIN_GROUP_LABEL}": project state has changed`, level: 'warning' },
            ]);
            expectClipAPresent({ trackId: SOURCE_TRACK_ID, expectedGain: 0.9 });
            expectClipAAbsent(REMOVED_TRACK_ID);
            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['setClipGain', groupId],
                ['removeClip', groupId],
            ]);
            expect(undoHistoryStore.value?.future).toEqual([]);
        });

        it('refuses Undo atomically when saved restoreClip gain diverges from setClipGain expectedGain', async () => {
            seedDefect1Project();
            const groupId = `gain-remove-corrupt-restore-${crypto.randomUUID()}`;

            await dispatchGainAndRemoveGroup(groupId);
            saveAndReloadPersistedProject((mirror) => {
                const removeEntry = mirror.past[1] as {
                    inverseAction?: {
                        type?: string;
                        payload?: {
                            clipSnapshot?: { gain?: number };
                            ripplePlan?: { removedClips?: Array<{ gain?: number }> } | null;
                        };
                    };
                };
                if (removeEntry.inverseAction?.type !== 'restoreClip' || !removeEntry.inverseAction.payload) {
                    throw new Error('Expected restoreClip inverse in saved mirror');
                }
                if (removeEntry.inverseAction.payload.clipSnapshot) {
                    removeEntry.inverseAction.payload.clipSnapshot.gain = 0.75;
                }
                if (removeEntry.inverseAction.payload.ripplePlan?.removedClips?.[0]) {
                    removeEntry.inverseAction.payload.ripplePlan.removedClips[0].gain = 0.75;
                }
            });

            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['setClipGain', groupId],
                ['removeClip', groupId],
            ]);

            await expect(undo()).resolves.toEqual({ headConsumed: false });
            flushAutomergeStorageWrites();

            expect(notifications).toEqual([
                { message: `Cannot undo "${CLIP_GAIN_GROUP_LABEL}": project state has changed`, level: 'warning' },
            ]);
            expectClipAAbsent(REMOVED_TRACK_ID);
            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['setClipGain', groupId],
                ['removeClip', groupId],
            ]);
            expect(undoHistoryStore.value?.future).toEqual([]);
        });

        it('replays Undo and Redo for sequential setClipGain -> removeTrack sharing one groupId', async () => {
            seedDefect1Project();
            const groupId = `gain-remove-track-${crypto.randomUUID()}`;

            await executeUserAppAction(
                { type: 'setClipGain', payload: { clipId: CLIP_A_ID, gain: 0.5 } },
                { groupId, groupLabel: CLIP_GAIN_GROUP_LABEL }
            );
            await executeUserAppAction(
                { type: 'removeTrack', payload: { trackId: REMOVED_TRACK_ID } },
                { groupId, groupLabel: CLIP_GAIN_GROUP_LABEL }
            );
            flushAutomergeStorageWrites();

            expect(trackStore.value?.tracks).toEqual([]);
            expect(rootDoc().tracks?.tracks).toEqual([]);
            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['setClipGain', groupId],
                ['removeTrack', groupId],
            ]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectClipAPresent({ trackId: REMOVED_TRACK_ID, expectedGain: 1 });
            expect(undoHistoryStore.value?.past).toEqual([]);
            expect(actionTypesAndGroups(undoHistoryStore.value?.future ?? [])).toEqual([
                ['setClipGain', groupId],
                ['removeTrack', groupId],
            ]);

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expect(trackStore.value?.tracks).toEqual([]);
            expect(rootDoc().tracks?.tracks).toEqual([]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectClipAPresent({ trackId: REMOVED_TRACK_ID, expectedGain: 1 });
        });

        it('commits batched [setClipGain, removeTrack] with requireCompensation: true and replays Undo and Redo', async () => {
            seedDefect1Project();
            const groupId = `batched-gain-remove-track-${crypto.randomUUID()}`;

            const result = await executeAppActionBatch(
                [
                    { type: 'setClipGain', payload: { clipId: CLIP_A_ID, gain: 0.5 } },
                    { type: 'removeTrack', payload: { trackId: REMOVED_TRACK_ID } },
                ],
                { groupId, groupLabel: CLIP_GAIN_GROUP_LABEL, requireCompensation: true }
            );
            flushAutomergeStorageWrites();

            expect(result).toMatchObject({ status: 'committed' });
            expect(trackStore.value?.tracks).toEqual([]);
            expect(rootDoc().tracks?.tracks).toEqual([]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectClipAPresent({ trackId: REMOVED_TRACK_ID, expectedGain: 1 });

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expect(trackStore.value?.tracks).toEqual([]);
            expect(rootDoc().tracks?.tracks).toEqual([]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectClipAPresent({ trackId: REMOVED_TRACK_ID, expectedGain: 1 });
        });

        it('replays Undo and Redo for sequential setClipGain -> removeClip(ripple: true) sharing one groupId', async () => {
            seedDefect1Project();
            const groupId = `gain-remove-clip-ripple-${crypto.randomUUID()}`;

            await executeUserAppAction(
                { type: 'setClipGain', payload: { clipId: CLIP_A_ID, gain: 0.5 } },
                { groupId, groupLabel: CLIP_GAIN_GROUP_LABEL }
            );
            await executeUserAppAction(
                { type: 'removeClip', payload: { clipId: CLIP_A_ID, ripple: true } },
                { groupId, groupLabel: CLIP_GAIN_GROUP_LABEL }
            );
            flushAutomergeStorageWrites();

            expectClipAAbsent(REMOVED_TRACK_ID);
            expect(
                trackStore.value?.tracks
                    .find((track) => track.id === REMOVED_TRACK_ID)
                    ?.clips.find((clip) => clip.id === CLIP_D_ID)
            ).toMatchObject({ startBeat: 4, endBeat: 8, gain: 0.8 });
            expect(
                rootDoc()
                    .tracks?.tracks.find((track) => track.id === REMOVED_TRACK_ID)
                    ?.clips.find((clip) => clip.id === CLIP_D_ID)
            ).toMatchObject({ startBeat: 4, endBeat: 8, gain: 0.8 });

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectClipAPresent({
                trackId: REMOVED_TRACK_ID,
                expectedGain: 1,
                expectedStartBeat: 0,
                expectedEndBeat: 4,
            });
            expect(
                trackStore.value?.tracks
                    .find((track) => track.id === REMOVED_TRACK_ID)
                    ?.clips.find((clip) => clip.id === CLIP_D_ID)
            ).toMatchObject({ startBeat: 8, endBeat: 12, gain: 0.8 });
            expect(
                rootDoc()
                    .tracks?.tracks.find((track) => track.id === REMOVED_TRACK_ID)
                    ?.clips.find((clip) => clip.id === CLIP_D_ID)
            ).toMatchObject({ startBeat: 8, endBeat: 12, gain: 0.8 });

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expectClipAAbsent(REMOVED_TRACK_ID);
            expect(
                trackStore.value?.tracks
                    .find((track) => track.id === REMOVED_TRACK_ID)
                    ?.clips.find((clip) => clip.id === CLIP_D_ID)
            ).toMatchObject({ startBeat: 4, endBeat: 8, gain: 0.8 });

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectClipAPresent({
                trackId: REMOVED_TRACK_ID,
                expectedGain: 1,
                expectedStartBeat: 0,
                expectedEndBeat: 4,
            });
            expect(
                trackStore.value?.tracks
                    .find((track) => track.id === REMOVED_TRACK_ID)
                    ?.clips.find((clip) => clip.id === CLIP_D_ID)
            ).toMatchObject({ startBeat: 8, endBeat: 12, gain: 0.8 });
        });
    });

    describe('Defect 2: removeClip followed by removeTrack of its owning track sharing one groupId (in-session Undo/Redo & CRDT reload)', () => {
        const CLIP_A_NOTES = [
            { id: 'note-a1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 },
            { id: 'note-a2', pitch: 64, startBeat: 1, duration: 1, velocity: 90 },
        ];
        const CLIP_D_NOTES = [{ id: 'note-d1', pitch: 67, startBeat: 0, duration: 2, velocity: 110 }];
        const CLIP_A_ENVELOPE = {
            clipId: CLIP_A_ID,
            enabled: true,
            points: [
                { id: 'env-p1', beatOffset: 0.5, gainDb: -3 },
                { id: 'env-p2', beatOffset: 2.5, gainDb: 1.5 },
            ],
        };
        const CLIP_A_LANE = {
            id: 'lane-clip-a',
            trackId: REMOVED_TRACK_ID,
            clipId: CLIP_A_ID,
            parameterId: 'device:dev-1:cutoff',
            parameterName: 'Cutoff',
            points: [
                { id: 'auto-p1', beat: 0.5, value: 0.2, curve: 'linear' as const, tension: 0 },
                { id: 'auto-p2', beat: 2.5, value: 0.8, curve: 'linear' as const, tension: 0 },
            ],
            objects: [],
            visible: true,
            enabled: true,
            collapsed: false,
            minValue: 0,
            maxValue: 1,
        };
        const CLIP_D_LANE = {
            id: 'lane-clip-d',
            trackId: REMOVED_TRACK_ID,
            clipId: CLIP_D_ID,
            parameterId: 'device:dev-1:resonance',
            parameterName: 'Resonance',
            points: [
                { id: 'auto-d1', beat: 9, value: 0.3, curve: 'linear' as const, tension: 0 },
                { id: 'auto-d2', beat: 11, value: 0.7, curve: 'linear' as const, tension: 0 },
            ],
            objects: [],
            visible: true,
            enabled: true,
            collapsed: false,
            minValue: 0,
            maxValue: 1,
        };
        const TAKE_LANE = {
            id: 'take-lane-t2',
            trackId: REMOVED_TRACK_ID,
            takes: [
                { id: 'take-a', clipId: CLIP_A_ID, name: 'Take A', startBeat: 0, endBeat: 4, selected: true },
                { id: 'take-d', clipId: CLIP_D_ID, name: 'Take D', startBeat: 8, endBeat: 12, selected: false },
            ],
            activeCompRegions: [],
        };

        function seedDefect2Project(options?: {
            readonly includeClipDLane?: boolean;
            readonly sourceOutputId?: string;
        }): void {
            const sourceTrack: Track = {
                ...createTrack({ id: SOURCE_TRACK_ID, name: 'Source', kind: 'midi' }),
                outputId: options?.sourceOutputId ?? REMOVED_TRACK_ID,
            };
            const targetTrack = createTrack({ id: REMOVED_TRACK_ID, name: 'Target', kind: 'midi' });
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [sourceTrack, targetTrack],
            });
            if (addClip(clipSeed(REMOVED_TRACK_ID, CLIP_A_ID, 0, 4, 'midi')) === null) {
                throw new Error('Expected clip-a to seed');
            }
            if (addClip(clipSeed(REMOVED_TRACK_ID, CLIP_D_ID, 8, 12, 'midi')) === null) {
                throw new Error('Expected clip-d to seed');
            }
            midiStore.set({
                probabilitySeed: 1,
                notesByClipId: {
                    [CLIP_A_ID]: structuredClone(CLIP_A_NOTES),
                    [CLIP_D_ID]: structuredClone(CLIP_D_NOTES),
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            });
            gainEnvelopeStore.set({
                envelopes: { [CLIP_A_ID]: structuredClone(CLIP_A_ENVELOPE) },
            });
            const seededLanes = [structuredClone(CLIP_A_LANE)];
            if (options?.includeClipDLane) {
                seededLanes.push(structuredClone(CLIP_D_LANE));
            }
            automationStore.set({ lanes: seededLanes });
            takeLaneStore.set({
                lanes: [structuredClone(TAKE_LANE)],
            });
            flushAutomergeStorageWrites();
        }

        async function dispatchRemoveClipAndTrackGroup(groupId: string, ripple: boolean): Promise<void> {
            await executeUserAppAction(
                { type: 'removeClip', payload: { clipId: CLIP_A_ID, ripple } },
                { groupId, groupLabel: CLIP_AND_TRACK_GROUP_LABEL }
            );
            await executeUserAppAction(
                { type: 'removeTrack', payload: { trackId: REMOVED_TRACK_ID } },
                { groupId, groupLabel: CLIP_AND_TRACK_GROUP_LABEL }
            );
        }

        function expectRestoredTrackAndClipGraph(options?: {
            readonly includeClipDLane?: boolean;
            readonly expectedSourceOutputId?: string;
        }): void {
            const raw = rootDoc();
            const expectedSourceOutputId = options?.expectedSourceOutputId ?? REMOVED_TRACK_ID;
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, REMOVED_TRACK_ID]);
            expect(raw.tracks?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, REMOVED_TRACK_ID]);

            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe(
                expectedSourceOutputId
            );
            expect(raw.tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe(
                expectedSourceOutputId
            );

            expectClipAPresent({
                trackId: REMOVED_TRACK_ID,
                expectedStartBeat: 0,
                expectedEndBeat: 4,
            });
            const projectedD = trackStore.value?.tracks
                .find((track) => track.id === REMOVED_TRACK_ID)
                ?.clips.find((clip) => clip.id === CLIP_D_ID);
            const rawD = raw.tracks?.tracks
                .find((track) => track.id === REMOVED_TRACK_ID)
                ?.clips.find((clip) => clip.id === CLIP_D_ID);
            expect(projectedD).toMatchObject({ id: CLIP_D_ID, startBeat: 8, endBeat: 12 });
            expect(rawD).toMatchObject({ id: CLIP_D_ID, startBeat: 8, endBeat: 12 });

            expect(midiStore.value?.notesByClipId[CLIP_A_ID]).toEqual(CLIP_A_NOTES);
            expect(raw.midi?.notesByClipId[CLIP_A_ID]).toEqual(CLIP_A_NOTES);
            expect(midiStore.value?.notesByClipId[CLIP_D_ID]).toEqual(CLIP_D_NOTES);
            expect(raw.midi?.notesByClipId[CLIP_D_ID]).toEqual(CLIP_D_NOTES);

            expect(gainEnvelopeStore.value?.envelopes[CLIP_A_ID]).toEqual(CLIP_A_ENVELOPE);
            expect(raw.gainEnvelopes?.envelopes[CLIP_A_ID]).toEqual(CLIP_A_ENVELOPE);

            const expectedLanes = options?.includeClipDLane ? [CLIP_A_LANE, CLIP_D_LANE] : [CLIP_A_LANE];
            expect(automationStore.value?.lanes).toHaveLength(expectedLanes.length);
            expect(raw.automation?.lanes).toHaveLength(expectedLanes.length);
            for (const expectedLane of expectedLanes) {
                expect(automationStore.value?.lanes.find((lane) => lane.id === expectedLane.id)).toEqual(expectedLane);
                expect(raw.automation?.lanes.find((lane) => lane.id === expectedLane.id)).toEqual(expectedLane);
            }

            expect(takeLaneStore.value?.lanes).toEqual([TAKE_LANE]);
            expect(raw.takeLanes?.lanes).toEqual([TAKE_LANE]);
        }

        function expectRemovedTrackAndClipGraph(): void {
            const raw = rootDoc();
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID]);
            expect(raw.tracks?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID]);
            expect(midiStore.value?.notesByClipId).toEqual({});
            expect(raw.midi?.notesByClipId).toEqual({});
            expect(gainEnvelopeStore.value?.envelopes).toEqual({});
            expect(raw.gainEnvelopes?.envelopes).toEqual({});
            expect(automationStore.value?.lanes).toEqual([]);
            expect(raw.automation?.lanes).toEqual([]);
            expect(takeLaneStore.value?.lanes).toEqual([]);
            expect(raw.takeLanes?.lanes).toEqual([]);
        }

        it('replays two full Undo/Redo cycles restoring track, clips, MIDI, satellites, automation, and takes', async () => {
            seedDefect2Project();
            const groupId = `remove-clip-track-cycle-${crypto.randomUUID()}`;

            await dispatchRemoveClipAndTrackGroup(groupId, false);
            expectRemovedTrackAndClipGraph();
            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['removeClip', groupId],
                ['removeTrack', groupId],
            ]);

            flushAutomergeStorageWrites();

            expectRemovedTrackAndClipGraph();
            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['removeClip', groupId],
                ['removeTrack', groupId],
            ]);
            expect(undoHistoryStore.value?.future).toEqual([]);

            // Cycle 1: Undo -> Redo
            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestoredTrackAndClipGraph();
            expect(undoHistoryStore.value?.past).toEqual([]);
            expect(actionTypesAndGroups(undoHistoryStore.value?.future ?? [])).toEqual([
                ['removeClip', groupId],
                ['removeTrack', groupId],
            ]);

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expectRemovedTrackAndClipGraph();
            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['removeClip', groupId],
                ['removeTrack', groupId],
            ]);
            expect(undoHistoryStore.value?.future).toEqual([]);

            // Cycle 2: Undo -> Redo -> Undo
            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestoredTrackAndClipGraph();
            expect(undoHistoryStore.value?.past).toEqual([]);
            expect(actionTypesAndGroups(undoHistoryStore.value?.future ?? [])).toEqual([
                ['removeClip', groupId],
                ['removeTrack', groupId],
            ]);

            committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expectRemovedTrackAndClipGraph();
            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['removeClip', groupId],
                ['removeTrack', groupId],
            ]);
            expect(undoHistoryStore.value?.future).toEqual([]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestoredTrackAndClipGraph();
            expect(undoHistoryStore.value?.past).toEqual([]);
            expect(actionTypesAndGroups(undoHistoryStore.value?.future ?? [])).toEqual([
                ['removeClip', groupId],
                ['removeTrack', groupId],
            ]);
        });

        it('replays Undo and Redo when removeClip(..., ripple: true) shifts clip-d before removeTrack', async () => {
            seedDefect2Project({ includeClipDLane: true });
            const groupId = `remove-clip-ripple-track-${crypto.randomUUID()}`;

            await dispatchRemoveClipAndTrackGroup(groupId, true);
            expectRemovedTrackAndClipGraph();

            flushAutomergeStorageWrites();

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestoredTrackAndClipGraph({ includeClipDLane: true });

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expectRemovedTrackAndClipGraph();

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestoredTrackAndClipGraph({ includeClipDLane: true });
        });

        it('refuses Undo atomically when a peer recreates clip-a on track-t1 before Undo', async () => {
            seedDefect2Project();
            const groupId = `remove-clip-track-peer-clip-${crypto.randomUUID()}`;

            await dispatchRemoveClipAndTrackGroup(groupId, false);
            flushAutomergeStorageWrites();

            if (addClip(clipSeed(SOURCE_TRACK_ID, CLIP_A_ID, 0, 4, 'midi')) === null) {
                throw new Error('Expected peer clip-a on track-t1 to seed');
            }
            flushAutomergeStorageWrites();

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: false });
            flushAutomergeStorageWrites();

            expect(notifications).toEqual([
                { message: `Cannot undo "${CLIP_AND_TRACK_GROUP_LABEL}": project state has changed`, level: 'warning' },
            ]);
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID]);
            expect(rootDoc().tracks?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID]);
            expectClipAPresent({ trackId: SOURCE_TRACK_ID });
            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['removeClip', groupId],
                ['removeTrack', groupId],
            ]);
            expect(undoHistoryStore.value?.future).toEqual([]);
        });

        it('refuses Undo atomically when a peer creates track-t2 before Undo', async () => {
            seedDefect2Project();
            const groupId = `remove-clip-track-peer-track-${crypto.randomUUID()}`;

            await dispatchRemoveClipAndTrackGroup(groupId, false);
            flushAutomergeStorageWrites();

            const peerTrack = createTrack({ id: REMOVED_TRACK_ID, name: 'Peer T2', kind: 'midi' });
            setTrackStoreState({
                ...trackStore.value!,
                tracks: [...trackStore.value!.tracks, peerTrack],
            });
            flushAutomergeStorageWrites();

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: false });
            flushAutomergeStorageWrites();

            expect(notifications).toEqual([
                { message: `Cannot undo "${CLIP_AND_TRACK_GROUP_LABEL}": project state has changed`, level: 'warning' },
            ]);
            expect(trackStore.value?.tracks.find((track) => track.id === REMOVED_TRACK_ID)?.name).toBe('Peer T2');
            expect(trackStore.value?.tracks.find((track) => track.id === REMOVED_TRACK_ID)?.clips).toEqual([]);
            expect(rootDoc().tracks?.tracks.find((track) => track.id === REMOVED_TRACK_ID)?.clips).toEqual([]);
            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['removeClip', groupId],
                ['removeTrack', groupId],
            ]);
            expect(undoHistoryStore.value?.future).toEqual([]);
        });

        it('refuses Undo in preflight when a peer holds a colliding MIDI note ID so restoreTrack writes nothing', async () => {
            seedDefect2Project();
            const groupId = `remove-clip-track-peer-note-${crypto.randomUUID()}`;

            await dispatchRemoveClipAndTrackGroup(groupId, false);
            flushAutomergeStorageWrites();

            if (addClip(clipSeed(SOURCE_TRACK_ID, PEER_CLIP_ID, 0, 2, 'midi')) === null) {
                throw new Error('Expected peer clip to seed');
            }
            const peerNotes = [{ id: 'note-a1', pitch: 72, startBeat: 0, duration: 1, velocity: 80 }];
            midiStore.set({
                ...midiStore.value!,
                notesByClipId: {
                    ...midiStore.value!.notesByClipId,
                    [PEER_CLIP_ID]: peerNotes,
                },
            });
            flushAutomergeStorageWrites();

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: false });
            flushAutomergeStorageWrites();

            expect(notifications).toEqual([
                { message: `Cannot undo "${CLIP_AND_TRACK_GROUP_LABEL}": project state has changed`, level: 'warning' },
            ]);
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID]);
            expect(rootDoc().tracks?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID]);
            expect(midiStore.value?.notesByClipId[PEER_CLIP_ID]).toEqual(peerNotes);
            expect(rootDoc().midi?.notesByClipId[PEER_CLIP_ID]).toEqual(peerNotes);
            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['removeClip', groupId],
                ['removeTrack', groupId],
            ]);
            expect(undoHistoryStore.value?.future).toEqual([]);
        });

        it('refuses Redo atomically when a peer edits clip-a after Undo before Redo', async () => {
            seedDefect2Project();
            const groupId = `remove-clip-track-peer-edit-redo-${crypto.randomUUID()}`;

            await dispatchRemoveClipAndTrackGroup(groupId, false);
            flushAutomergeStorageWrites();

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expectRestoredTrackAndClipGraph();

            const liveState = trackStore.value!;
            setTrackStoreState({
                ...liveState,
                tracks: liveState.tracks.map((track) => {
                    if (track.id !== REMOVED_TRACK_ID) {
                        return track;
                    }
                    return {
                        ...track,
                        clips: track.clips.map((clip) => (clip.id === CLIP_A_ID ? { ...clip, gain: 0.3 } : clip)),
                    };
                }),
            });
            flushAutomergeStorageWrites();

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();

            expect(committed).toBe(0);
            expect(notifications).toEqual([
                { message: `Cannot redo "${CLIP_AND_TRACK_GROUP_LABEL}": project state has changed`, level: 'warning' },
            ]);
            expectClipAPresent({ trackId: REMOVED_TRACK_ID, expectedGain: 0.3 });
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, REMOVED_TRACK_ID]);
            expect(rootDoc().tracks?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, REMOVED_TRACK_ID]);
            expect(undoHistoryStore.value?.past).toEqual([]);
            expect(actionTypesAndGroups(undoHistoryStore.value?.future ?? [])).toEqual([
                ['removeClip', groupId],
                ['removeTrack', groupId],
            ]);
        });

        it('replays Undo and Redo when a grouped setTrackOutput on a surviving track follows removeClip and removeTrack', async () => {
            seedDefect2Project();
            const groupId = `remove-clip-track-routing-${crypto.randomUUID()}`;

            await dispatchRemoveClipAndTrackGroup(groupId, false);
            await executeUserAppAction(
                { type: 'setTrackOutput', payload: { trackId: SOURCE_TRACK_ID, outputId: 'hw_out' } },
                { groupId, groupLabel: CLIP_AND_TRACK_GROUP_LABEL }
            );
            flushAutomergeStorageWrites();

            expectRemovedTrackAndClipGraph();
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe('hw_out');
            expect(rootDoc().tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe('hw_out');
            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['removeClip', groupId],
                ['removeTrack', groupId],
                ['setTrackOutput', groupId],
            ]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestoredTrackAndClipGraph();
            expect(undoHistoryStore.value?.past).toEqual([]);
            expect(actionTypesAndGroups(undoHistoryStore.value?.future ?? [])).toEqual([
                ['removeClip', groupId],
                ['removeTrack', groupId],
                ['setTrackOutput', groupId],
            ]);

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expectRemovedTrackAndClipGraph();
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe('hw_out');
            expect(rootDoc().tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe('hw_out');
            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['removeClip', groupId],
                ['removeTrack', groupId],
                ['setTrackOutput', groupId],
            ]);
            expect(undoHistoryStore.value?.future).toEqual([]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestoredTrackAndClipGraph();
        });

        it('replays Undo and Redo when setTrackOutput to the removed track runs between removeClip and removeTrack', async () => {
            seedDefect2Project({ sourceOutputId: 'master' });
            const groupId = `remove-clip-route-track-${crypto.randomUUID()}`;

            await executeUserAppAction(
                { type: 'removeClip', payload: { clipId: CLIP_A_ID, ripple: false } },
                { groupId, groupLabel: CLIP_AND_TRACK_GROUP_LABEL }
            );
            await executeUserAppAction(
                { type: 'setTrackOutput', payload: { trackId: SOURCE_TRACK_ID, outputId: REMOVED_TRACK_ID } },
                { groupId, groupLabel: CLIP_AND_TRACK_GROUP_LABEL }
            );
            await executeUserAppAction(
                { type: 'removeTrack', payload: { trackId: REMOVED_TRACK_ID } },
                { groupId, groupLabel: CLIP_AND_TRACK_GROUP_LABEL }
            );
            flushAutomergeStorageWrites();

            expectRemovedTrackAndClipGraph();
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe('master');
            expect(rootDoc().tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe('master');
            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['removeClip', groupId],
                ['setTrackOutput', groupId],
                ['removeTrack', groupId],
            ]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestoredTrackAndClipGraph({ expectedSourceOutputId: 'master' });
            expect(undoHistoryStore.value?.past).toEqual([]);
            expect(actionTypesAndGroups(undoHistoryStore.value?.future ?? [])).toEqual([
                ['removeClip', groupId],
                ['setTrackOutput', groupId],
                ['removeTrack', groupId],
            ]);

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expectRemovedTrackAndClipGraph();
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe('master');
            expect(rootDoc().tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe('master');
            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['removeClip', groupId],
                ['setTrackOutput', groupId],
                ['removeTrack', groupId],
            ]);
            expect(undoHistoryStore.value?.future).toEqual([]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestoredTrackAndClipGraph({ expectedSourceOutputId: 'master' });
        });

        it('replays Undo and Redo when guarded setTrackOutput on a reconciled surviving track follows removeClip and removeTrack', async () => {
            seedDefect2Project({ sourceOutputId: REMOVED_TRACK_ID });
            const groupId = `remove-clip-track-guarded-routing-${crypto.randomUUID()}`;

            await dispatchRemoveClipAndTrackGroup(groupId, false);
            await executeUserAppAction(
                {
                    type: 'setTrackOutput',
                    payload: { trackId: SOURCE_TRACK_ID, outputId: 'hw_out', expectedOutputId: 'master' },
                },
                { groupId, groupLabel: CLIP_AND_TRACK_GROUP_LABEL }
            );
            flushAutomergeStorageWrites();

            expectRemovedTrackAndClipGraph();
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe('hw_out');
            expect(rootDoc().tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe('hw_out');
            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['removeClip', groupId],
                ['removeTrack', groupId],
                ['setTrackOutput', groupId],
            ]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestoredTrackAndClipGraph({ expectedSourceOutputId: REMOVED_TRACK_ID });
            expect(undoHistoryStore.value?.past).toEqual([]);
            expect(actionTypesAndGroups(undoHistoryStore.value?.future ?? [])).toEqual([
                ['removeClip', groupId],
                ['removeTrack', groupId],
                ['setTrackOutput', groupId],
            ]);

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expectRemovedTrackAndClipGraph();
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe('hw_out');
            expect(rootDoc().tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe('hw_out');
            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['removeClip', groupId],
                ['removeTrack', groupId],
                ['setTrackOutput', groupId],
            ]);
            expect(undoHistoryStore.value?.future).toEqual([]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestoredTrackAndClipGraph({ expectedSourceOutputId: REMOVED_TRACK_ID });
        });

        it('replays Undo and Redo when removeTrack removes the reconciled surviving source track after removeClip and removeTrack', async () => {
            seedDefect2Project({ sourceOutputId: REMOVED_TRACK_ID });
            const groupId = `remove-clip-both-tracks-${crypto.randomUUID()}`;

            await dispatchRemoveClipAndTrackGroup(groupId, false);
            await executeUserAppAction(
                { type: 'removeTrack', payload: { trackId: SOURCE_TRACK_ID } },
                { groupId, groupLabel: CLIP_AND_TRACK_GROUP_LABEL }
            );
            flushAutomergeStorageWrites();

            const expectBothTracksRemoved = () => {
                const raw = rootDoc();
                expect(trackStore.value?.tracks).toEqual([]);
                expect(raw.tracks?.tracks).toEqual([]);
                expect(midiStore.value?.notesByClipId).toEqual({});
                expect(raw.midi?.notesByClipId).toEqual({});
                expect(gainEnvelopeStore.value?.envelopes).toEqual({});
                expect(raw.gainEnvelopes?.envelopes).toEqual({});
                expect(automationStore.value?.lanes).toEqual([]);
                expect(raw.automation?.lanes).toEqual([]);
                expect(takeLaneStore.value?.lanes).toEqual([]);
                expect(raw.takeLanes?.lanes).toEqual([]);
            };

            expectBothTracksRemoved();
            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['removeClip', groupId],
                ['removeTrack', groupId],
                ['removeTrack', groupId],
            ]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestoredTrackAndClipGraph({ expectedSourceOutputId: REMOVED_TRACK_ID });
            expect(undoHistoryStore.value?.past).toEqual([]);
            expect(actionTypesAndGroups(undoHistoryStore.value?.future ?? [])).toEqual([
                ['removeClip', groupId],
                ['removeTrack', groupId],
                ['removeTrack', groupId],
            ]);

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expectBothTracksRemoved();
            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['removeClip', groupId],
                ['removeTrack', groupId],
                ['removeTrack', groupId],
            ]);
            expect(undoHistoryStore.value?.future).toEqual([]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestoredTrackAndClipGraph({ expectedSourceOutputId: REMOVED_TRACK_ID });
        });

        it('replays batched [setSend, removeSend] Undo and Redo through planned send state', async () => {
            const busTrack = createTrack({ id: 'bus-1', name: 'Verb', kind: 'bus' });
            const sourceTrack: Track = {
                ...createTrack({ id: SOURCE_TRACK_ID, name: 'Source', kind: 'audio' }),
                sends: [{ busId: 'bus-1', level: 0.6, preFader: false }],
            };
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [sourceTrack, busTrack],
            });
            flushAutomergeStorageWrites();

            const groupId = `batched-set-remove-send-${crypto.randomUUID()}`;
            const result = await executeAppActionBatch(
                [
                    { type: 'setSend', payload: { trackId: SOURCE_TRACK_ID, busId: 'bus-1', level: 0.2 } },
                    { type: 'removeSend', payload: { trackId: SOURCE_TRACK_ID, busId: 'bus-1' } },
                ],
                { groupId, groupLabel: 'Set and remove send', requireCompensation: true }
            );
            flushAutomergeStorageWrites();

            expect(result).toMatchObject({ status: 'committed' });
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual([]);
            expect(rootDoc().tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual([]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual([
                { busId: 'bus-1', level: 0.6, preFader: false },
            ]);
            expect(rootDoc().tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual([
                { busId: 'bus-1', level: 0.6, preFader: false },
            ]);

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual([]);
            expect(rootDoc().tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual([]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual([
                { busId: 'bus-1', level: 0.6, preFader: false },
            ]);
        });

        it('commits batched [createBus, addSend, setSend] with requireCompensation: true and replays Undo', async () => {
            const sourceTrack = createTrack({ id: SOURCE_TRACK_ID, name: 'Source', kind: 'audio' });
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [sourceTrack],
            });
            flushAutomergeStorageWrites();

            const groupId = `batched-create-bus-set-send-${crypto.randomUUID()}`;
            const result = await executeAppActionBatch(
                [
                    { type: 'createBus', payload: { busId: 'bus-1', name: 'Verb' } },
                    {
                        type: 'addSend',
                        payload: { trackId: SOURCE_TRACK_ID, busId: 'bus-1', level: 0.7, preFader: true },
                    },
                    { type: 'setSend', payload: { trackId: SOURCE_TRACK_ID, busId: 'bus-1', level: 0.4 } },
                ],
                { groupId, groupLabel: 'Create bus and set send', requireCompensation: true }
            );
            flushAutomergeStorageWrites();

            expect(result).toMatchObject({ status: 'committed' });
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, 'bus-1']);
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual([
                { busId: 'bus-1', level: 0.4, preFader: true },
            ]);
            expect(rootDoc().tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual([
                { busId: 'bus-1', level: 0.4, preFader: true },
            ]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID]);
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual([]);
        });

        it('commits batched [restoreTrack(bus), setSend] and captures planned setSend inverse for Undo', async () => {
            const busTrack = createTrack({ id: 'bus-1', name: 'Verb', kind: 'bus' });
            const sourceTrack: Track = {
                ...createTrack({ id: SOURCE_TRACK_ID, name: 'Source', kind: 'audio' }),
                sends: [{ busId: 'bus-1', level: 0.7, preFader: true }],
            };
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [sourceTrack, busTrack],
            });
            const removeAction: AppAction = { type: 'removeTrack', payload: { trackId: 'bus-1' } };
            const removeDescription = getCommandHandler(removeAction)?.describe(removeAction);
            if (removeDescription?.inverseAction?.type !== 'restoreTrack') {
                throw new Error('Expected bus removal restoreTrack snapshot');
            }
            const snapshot = removeDescription.inverseAction.payload;
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [{ ...sourceTrack, sends: [] }],
            });
            flushAutomergeStorageWrites();

            const groupId = `batched-restore-bus-set-send-${crypto.randomUUID()}`;
            const result = await executeAppActionBatch(
                [
                    { type: 'restoreTrack', payload: snapshot },
                    { type: 'setSend', payload: { trackId: SOURCE_TRACK_ID, busId: 'bus-1', level: 0.4 } },
                ],
                { groupId, groupLabel: 'Restore bus and set send' }
            );
            flushAutomergeStorageWrites();

            expect(result).toMatchObject({ status: 'committed' });
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, 'bus-1']);
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual([
                { busId: 'bus-1', level: 0.4, preFader: true },
            ]);
            expect(rootDoc().tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual([
                { busId: 'bus-1', level: 0.4, preFader: true },
            ]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual([
                { busId: 'bus-1', level: 0.7, preFader: true },
            ]);
            expect(rootDoc().tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual([
                { busId: 'bus-1', level: 0.7, preFader: true },
            ]);
        });

        it('replays sequential removeTrack(t2 holding clip-a) + addClip(id: clip-a on t1) sharing one groupId', async () => {
            seedDefect2Project({ sourceOutputId: 'master' });
            const groupId = `remove-track-reuse-clip-id-${crypto.randomUUID()}`;

            await executeUserAppAction(
                { type: 'removeTrack', payload: { trackId: REMOVED_TRACK_ID } },
                { groupId, groupLabel: 'Remove track and reuse clip id' }
            );
            await executeUserAppAction(
                {
                    type: 'addClip',
                    payload: {
                        id: CLIP_A_ID,
                        trackId: SOURCE_TRACK_ID,
                        startBeat: 0,
                        endBeat: 4,
                        name: 'Reused A',
                        type: 'midi',
                    },
                },
                { groupId, groupLabel: 'Remove track and reuse clip id' }
            );
            flushAutomergeStorageWrites();

            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID]);
            expect(clipIdsOnTrack(SOURCE_TRACK_ID)).toEqual([CLIP_A_ID]);
            expect(
                rootDoc()
                    .tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID)
                    ?.clips.map((c) => c.id)
            ).toEqual([CLIP_A_ID]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestoredTrackAndClipGraph({ expectedSourceOutputId: 'master' });
            expect(clipIdsOnTrack(SOURCE_TRACK_ID)).toEqual([]);

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID]);
            expect(clipIdsOnTrack(SOURCE_TRACK_ID)).toEqual([CLIP_A_ID]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestoredTrackAndClipGraph({ expectedSourceOutputId: 'master' });
            expect(clipIdsOnTrack(SOURCE_TRACK_ID)).toEqual([]);
        });

        it('replays sequential removeClip -> removeTrack -> nudgeClip(clip with lane) sharing one groupId', async () => {
            seedDefect2Project({ sourceOutputId: REMOVED_TRACK_ID });
            const survivingClipId = 'clip-surviving';
            if (addClip(clipSeed(SOURCE_TRACK_ID, survivingClipId, 0, 4, 'midi')) === null) {
                throw new Error('Expected surviving clip to seed');
            }
            const survivingLane = {
                id: 'lane-surviving-clip',
                trackId: SOURCE_TRACK_ID,
                clipId: survivingClipId,
                parameterId: 'device:dev-s:mix',
                parameterName: 'Mix',
                points: [
                    { id: 'surv-p1', beat: 1, value: 0.25, curve: 'linear' as const, tension: 0 },
                    { id: 'surv-p2', beat: 3, value: 0.75, curve: 'linear' as const, tension: 0 },
                ],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: 0,
                maxValue: 1,
            };
            const existingLanes = automationStore.value?.lanes ?? [];
            automationStore.set({
                lanes: [...existingLanes, structuredClone(survivingLane)],
            });
            flushAutomergeStorageWrites();

            const groupId = `remove-clip-track-nudge-lane-${crypto.randomUUID()}`;
            await executeUserAppAction(
                { type: 'removeClip', payload: { clipId: CLIP_A_ID, ripple: false } },
                { groupId, groupLabel: 'Delete clip, track, and nudge clip with lane' }
            );
            await executeUserAppAction(
                { type: 'removeTrack', payload: { trackId: REMOVED_TRACK_ID } },
                { groupId, groupLabel: 'Delete clip, track, and nudge clip with lane' }
            );
            await executeUserAppAction(
                { type: 'nudgeClip', payload: { clipId: survivingClipId, beats: 4 } },
                { groupId, groupLabel: 'Delete clip, track, and nudge clip with lane' }
            );
            flushAutomergeStorageWrites();

            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID]);
            expect(
                trackStore.value?.tracks
                    .find((track) => track.id === SOURCE_TRACK_ID)
                    ?.clips.find((clip) => clip.id === survivingClipId)
            ).toMatchObject({ startBeat: 4, endBeat: 8 });
            expect(automationStore.value?.lanes.find((lane) => lane.id === survivingLane.id)?.points).toEqual([
                { id: 'surv-p1', beat: 5, value: 0.25, curve: 'linear', tension: 0 },
                { id: 'surv-p2', beat: 7, value: 0.75, curve: 'linear', tension: 0 },
            ]);

            const expectAllRestoredWithSurvivingLane = () => {
                const raw = rootDoc();
                expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, REMOVED_TRACK_ID]);
                expect(raw.tracks?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, REMOVED_TRACK_ID]);
                expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe(
                    REMOVED_TRACK_ID
                );
                expect(
                    trackStore.value?.tracks
                        .find((track) => track.id === SOURCE_TRACK_ID)
                        ?.clips.find((clip) => clip.id === survivingClipId)
                ).toMatchObject({ startBeat: 0, endBeat: 4 });
                expect(
                    raw.tracks?.tracks
                        .find((track) => track.id === SOURCE_TRACK_ID)
                        ?.clips.find((clip) => clip.id === survivingClipId)
                ).toMatchObject({ startBeat: 0, endBeat: 4 });
                expectClipAPresent({ trackId: REMOVED_TRACK_ID, expectedStartBeat: 0, expectedEndBeat: 4 });
                expect(automationStore.value?.lanes.find((lane) => lane.id === survivingLane.id)).toEqual(
                    survivingLane
                );
                expect(raw.automation?.lanes.find((lane) => lane.id === survivingLane.id)).toEqual(survivingLane);
                expect(automationStore.value?.lanes.find((lane) => lane.id === CLIP_A_LANE.id)).toEqual(CLIP_A_LANE);
                expect(raw.automation?.lanes.find((lane) => lane.id === CLIP_A_LANE.id)).toEqual(CLIP_A_LANE);
            };

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectAllRestoredWithSurvivingLane();

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID]);
            expect(
                trackStore.value?.tracks
                    .find((track) => track.id === SOURCE_TRACK_ID)
                    ?.clips.find((clip) => clip.id === survivingClipId)
            ).toMatchObject({ startBeat: 4, endBeat: 8 });
            expect(automationStore.value?.lanes.find((lane) => lane.id === survivingLane.id)?.points).toEqual([
                { id: 'surv-p1', beat: 5, value: 0.25, curve: 'linear', tension: 0 },
                { id: 'surv-p2', beat: 7, value: 0.75, curve: 'linear', tension: 0 },
            ]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectAllRestoredWithSurvivingLane();
        });

        it('replays sequential removeClip -> removeTrack(expectedClipIds) sharing one groupId', async () => {
            seedDefect2Project();
            const groupId = `remove-clip-guarded-track-${crypto.randomUUID()}`;

            await executeUserAppAction(
                { type: 'removeClip', payload: { clipId: CLIP_A_ID, ripple: false } },
                { groupId, groupLabel: CLIP_AND_TRACK_GROUP_LABEL }
            );
            await executeUserAppAction(
                { type: 'removeTrack', payload: { trackId: REMOVED_TRACK_ID, expectedClipIds: [CLIP_D_ID] } },
                { groupId, groupLabel: CLIP_AND_TRACK_GROUP_LABEL }
            );
            flushAutomergeStorageWrites();

            expectRemovedTrackAndClipGraph();

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestoredTrackAndClipGraph();

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expectRemovedTrackAndClipGraph();

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestoredTrackAndClipGraph();
        });

        it('replays Undo and Redo when removeSend follows removeTrack and reorders routingPatch sends by busId', async () => {
            const initialSends = [
                { busId: 'bus-1', level: 0.4, preFader: false },
                { busId: REMOVED_TRACK_ID, level: 0.5, preFader: false },
                { busId: 'bus-2', level: 0.6, preFader: true },
            ];
            const sourceTrack: Track = {
                ...createTrack({ id: SOURCE_TRACK_ID, name: 'Source', kind: 'midi' }),
                outputId: 'hw_out',
                sends: initialSends,
            };
            const targetTrack = createTrack({ id: REMOVED_TRACK_ID, name: 'Target', kind: 'midi' });
            const bus1 = createTrack({ id: 'bus-1', name: 'Bus 1', kind: 'bus' });
            const bus2 = createTrack({ id: 'bus-2', name: 'Bus 2', kind: 'bus' });
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [sourceTrack, targetTrack, bus1, bus2],
            });
            if (addClip(clipSeed(REMOVED_TRACK_ID, CLIP_A_ID, 0, 4, 'midi')) === null) {
                throw new Error('Expected clip-a to seed');
            }
            if (addClip(clipSeed(REMOVED_TRACK_ID, CLIP_D_ID, 8, 12, 'midi')) === null) {
                throw new Error('Expected clip-d to seed');
            }
            midiStore.set({
                probabilitySeed: 1,
                notesByClipId: {
                    [CLIP_A_ID]: structuredClone(CLIP_A_NOTES),
                    [CLIP_D_ID]: structuredClone(CLIP_D_NOTES),
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            });
            gainEnvelopeStore.set({
                envelopes: { [CLIP_A_ID]: structuredClone(CLIP_A_ENVELOPE) },
            });
            automationStore.set({ lanes: [structuredClone(CLIP_A_LANE)] });
            takeLaneStore.set({ lanes: [structuredClone(TAKE_LANE)] });
            flushAutomergeStorageWrites();

            const groupId = `remove-clip-track-remove-send-${crypto.randomUUID()}`;
            await executeUserAppAction(
                { type: 'removeClip', payload: { clipId: CLIP_A_ID, ripple: false } },
                { groupId, groupLabel: CLIP_AND_TRACK_GROUP_LABEL }
            );
            await executeUserAppAction(
                { type: 'removeTrack', payload: { trackId: REMOVED_TRACK_ID } },
                { groupId, groupLabel: CLIP_AND_TRACK_GROUP_LABEL }
            );
            await executeUserAppAction(
                { type: 'removeSend', payload: { trackId: SOURCE_TRACK_ID, busId: 'bus-1' } },
                { groupId, groupLabel: CLIP_AND_TRACK_GROUP_LABEL }
            );
            flushAutomergeStorageWrites();

            const expectAfterForward = () => {
                expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, 'bus-1', 'bus-2']);
                expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual([
                    { busId: 'bus-2', level: 0.6, preFader: true },
                ]);
                expect(rootDoc().tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual([
                    { busId: 'bus-2', level: 0.6, preFader: true },
                ]);
            };
            expectAfterForward();

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            const expectRestoredWithSends = () => {
                expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([
                    SOURCE_TRACK_ID,
                    REMOVED_TRACK_ID,
                    'bus-1',
                    'bus-2',
                ]);
                expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual(
                    initialSends
                );
                expect(rootDoc().tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual(
                    initialSends
                );
                expect(
                    trackStore.value?.tracks
                        .find((track) => track.id === REMOVED_TRACK_ID)
                        ?.clips.map((clip) => clip.id)
                ).toEqual([CLIP_A_ID, CLIP_D_ID]);
            };
            expectRestoredWithSends();

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expectAfterForward();

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestoredWithSends();
        });

        const removeClipAndTrackInitialSends = [
            { busId: REMOVED_TRACK_ID, level: 0.5, preFader: false },
            { busId: 'bus-1', level: 0.3, preFader: true },
        ];

        function seedRemoveClipAndTrackCrdtProject(): void {
            const bus1 = createTrack({ id: 'bus-1', name: 'Bus 1', kind: 'bus' });
            const sourceTrack: Track = {
                ...createTrack({ id: SOURCE_TRACK_ID, name: 'Source', kind: 'midi' }),
                outputId: REMOVED_TRACK_ID,
                sends: structuredClone(removeClipAndTrackInitialSends),
            };
            const targetTrack = createTrack({ id: REMOVED_TRACK_ID, name: 'Target', kind: 'midi' });
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [sourceTrack, targetTrack, bus1],
            });
            if (addClip(clipSeed(REMOVED_TRACK_ID, CLIP_A_ID, 0, 4, 'midi')) === null) {
                throw new Error('Expected clip-a to seed');
            }
            if (addClip(clipSeed(REMOVED_TRACK_ID, CLIP_D_ID, 8, 12, 'midi')) === null) {
                throw new Error('Expected clip-d to seed');
            }
            midiStore.set({
                probabilitySeed: 1,
                notesByClipId: {
                    [CLIP_A_ID]: structuredClone(CLIP_A_NOTES),
                    [CLIP_D_ID]: structuredClone(CLIP_D_NOTES),
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            });
            gainEnvelopeStore.set({
                envelopes: { [CLIP_A_ID]: structuredClone(CLIP_A_ENVELOPE) },
            });
            automationStore.set({ lanes: [structuredClone(CLIP_A_LANE)] });
            takeLaneStore.set({ lanes: [structuredClone(TAKE_LANE)] });
            flushAutomergeStorageWrites();
        }

        function expectRemoveClipAndTrackRemovedState(): void {
            const raw = rootDoc();
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, 'bus-1']);
            expect(raw.tracks?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, 'bus-1']);
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe('master');
            expect(raw.tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe('master');
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual([
                { busId: 'bus-1', level: 0.3, preFader: true },
            ]);
            expect(raw.tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual([
                { busId: 'bus-1', level: 0.3, preFader: true },
            ]);
            expect(midiStore.value?.notesByClipId).toEqual({});
            expect(raw.midi?.notesByClipId).toEqual({});
            expect(gainEnvelopeStore.value?.envelopes).toEqual({});
            expect(raw.gainEnvelopes?.envelopes).toEqual({});
            expect(automationStore.value?.lanes).toEqual([]);
            expect(raw.automation?.lanes).toEqual([]);
            expect(takeLaneStore.value?.lanes).toEqual([]);
            expect(raw.takeLanes?.lanes).toEqual([]);
        }

        it('persists Automerge CRDT state and replays the contracted removeClip -> removeTrack group across save/reload', async () => {
            seedRemoveClipAndTrackCrdtProject();

            const groupId = `remove-clip-track-crdt-reload-${crypto.randomUUID()}`;
            await dispatchRemoveClipAndTrackGroup(groupId, false);
            saveAndReloadPersistedProject();

            expectRemoveClipAndTrackRemovedState();
            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['removeClip', groupId],
                ['removeTrack', groupId],
            ]);
            expect(undoHistoryStore.value?.future).toEqual([]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);

            const restoredRaw = rootDoc();
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([
                SOURCE_TRACK_ID,
                REMOVED_TRACK_ID,
                'bus-1',
            ]);
            expect(restoredRaw.tracks?.tracks.map((track) => track.id)).toEqual([
                SOURCE_TRACK_ID,
                REMOVED_TRACK_ID,
                'bus-1',
            ]);
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe(
                REMOVED_TRACK_ID
            );
            expect(restoredRaw.tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe(
                REMOVED_TRACK_ID
            );
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual(
                removeClipAndTrackInitialSends
            );
            expect(restoredRaw.tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual(
                removeClipAndTrackInitialSends
            );
            expect(
                trackStore.value?.tracks.find((track) => track.id === REMOVED_TRACK_ID)?.clips.map((clip) => clip.id)
            ).toEqual([CLIP_A_ID, CLIP_D_ID]);
            expect(
                restoredRaw.tracks?.tracks.find((track) => track.id === REMOVED_TRACK_ID)?.clips.map((clip) => clip.id)
            ).toEqual([CLIP_A_ID, CLIP_D_ID]);
            expect(midiStore.value?.notesByClipId).toEqual({
                [CLIP_A_ID]: CLIP_A_NOTES,
                [CLIP_D_ID]: CLIP_D_NOTES,
            });
            expect(restoredRaw.midi?.notesByClipId).toEqual({
                [CLIP_A_ID]: CLIP_A_NOTES,
                [CLIP_D_ID]: CLIP_D_NOTES,
            });
            expect(gainEnvelopeStore.value?.envelopes).toEqual({ [CLIP_A_ID]: CLIP_A_ENVELOPE });
            expect(restoredRaw.gainEnvelopes?.envelopes).toEqual({ [CLIP_A_ID]: CLIP_A_ENVELOPE });
            expect(automationStore.value?.lanes).toEqual([CLIP_A_LANE]);
            expect(restoredRaw.automation?.lanes).toEqual([CLIP_A_LANE]);
            expect(takeLaneStore.value?.lanes).toEqual([TAKE_LANE]);
            expect(restoredRaw.takeLanes?.lanes).toEqual([TAKE_LANE]);
            expect(undoHistoryStore.value?.past).toEqual([]);
            expect(actionTypesAndGroups(undoHistoryStore.value?.future ?? [])).toEqual([
                ['removeClip', groupId],
                ['removeTrack', groupId],
            ]);

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expectRemoveClipAndTrackRemovedState();
            expect(actionTypesAndGroups(undoHistoryStore.value?.past ?? [])).toEqual([
                ['removeClip', groupId],
                ['removeTrack', groupId],
            ]);
            expect(undoHistoryStore.value?.future).toEqual([]);
        });

        it('drops a persisted removeClip -> removeTrack group whole on reload without leaving an orphaned removeTrack entry when an older sibling lacks a session-mirror contract', async () => {
            seedRemoveClipAndTrackCrdtProject();

            const groupId = `remove-clip-track-uncontracted-reload-${crypto.randomUUID()}`;
            await dispatchRemoveClipAndTrackGroup(groupId, false);
            saveAndReloadPersistedProject((mirror) => {
                if (mirror.past.length !== 2) {
                    throw new Error(`Expected 2 entries in saved mirror, got ${mirror.past.length}`);
                }
                const removeClipEntry = mirror.past[0];
                if (typeof removeClipEntry !== 'object' || removeClipEntry === null) {
                    throw new Error('Expected first saved mirror entry to be an object');
                }
                if (
                    !('action' in removeClipEntry) ||
                    typeof removeClipEntry.action !== 'object' ||
                    removeClipEntry.action === null ||
                    !('type' in removeClipEntry.action) ||
                    removeClipEntry.action.type !== 'removeClip'
                ) {
                    throw new Error('Expected first saved mirror entry action to be removeClip');
                }
                if (
                    !('inverseAction' in removeClipEntry) ||
                    typeof removeClipEntry.inverseAction !== 'object' ||
                    removeClipEntry.inverseAction === null ||
                    !('type' in removeClipEntry.inverseAction) ||
                    removeClipEntry.inverseAction.type !== 'restoreClip'
                ) {
                    throw new Error('Expected first saved mirror entry inverseAction to be restoreClip');
                }
                const removeTrackEntry = mirror.past[1];
                if (typeof removeTrackEntry !== 'object' || removeTrackEntry === null) {
                    throw new Error('Expected second saved mirror entry to be an object');
                }
                if (
                    !('action' in removeTrackEntry) ||
                    typeof removeTrackEntry.action !== 'object' ||
                    removeTrackEntry.action === null ||
                    !('type' in removeTrackEntry.action) ||
                    removeTrackEntry.action.type !== 'removeTrack'
                ) {
                    throw new Error('Expected second saved mirror entry action to be removeTrack');
                }
                if (
                    !('inverseAction' in removeTrackEntry) ||
                    typeof removeTrackEntry.inverseAction !== 'object' ||
                    removeTrackEntry.inverseAction === null ||
                    !('type' in removeTrackEntry.inverseAction) ||
                    removeTrackEntry.inverseAction.type !== 'restoreTrack'
                ) {
                    throw new Error('Expected second saved mirror entry inverseAction to be restoreTrack');
                }
                removeClipEntry.inverseAction.type = 'uncontractedSyntheticAction';
            });

            expectRemoveClipAndTrackRemovedState();
            expect(undoHistoryStore.value?.past).toEqual([]);
            expect(undoHistoryStore.value?.future).toEqual([]);
        });

        it('commits batched [setSend, removeTrack(bus)] with requireCompensation: true and replays Undo and Redo', async () => {
            const busTrack = createTrack({ id: 'bus-1', name: 'Verb', kind: 'bus' });
            const sourceTrack: Track = {
                ...createTrack({ id: SOURCE_TRACK_ID, name: 'Source', kind: 'audio' }),
                sends: [{ busId: 'bus-1', level: 0.7, preFader: true }],
            };
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [sourceTrack, busTrack],
            });
            flushAutomergeStorageWrites();

            const groupId = `batched-set-send-remove-bus-${crypto.randomUUID()}`;
            const result = await executeAppActionBatch(
                [
                    { type: 'setSend', payload: { trackId: SOURCE_TRACK_ID, busId: 'bus-1', level: 0.3 } },
                    { type: 'removeTrack', payload: { trackId: 'bus-1' } },
                ],
                { groupId, groupLabel: 'Adjust send and remove bus', requireCompensation: true }
            );
            flushAutomergeStorageWrites();

            expect(result).toMatchObject({ status: 'committed' });
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID]);
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual([]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, 'bus-1']);
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual([
                { busId: 'bus-1', level: 0.7, preFader: true },
            ]);
            expect(rootDoc().tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual([
                { busId: 'bus-1', level: 0.7, preFader: true },
            ]);

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID]);
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual([]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, 'bus-1']);
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual([
                { busId: 'bus-1', level: 0.7, preFader: true },
            ]);
        });

        it('replays batched [removeTrack(bus), removeTrack(dependent)] with requireCompensation: true preserving sibling output and sends', async () => {
            const busTrack = createTrack({ id: 'bus-1', name: 'Verb', kind: 'bus' });
            const dependentTrack: Track = {
                ...createTrack({ id: SOURCE_TRACK_ID, name: 'Source', kind: 'audio' }),
                outputId: 'bus-1',
                sends: [{ busId: 'bus-1', level: 0.5, preFader: true }],
            };
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [dependentTrack, busTrack],
            });
            flushAutomergeStorageWrites();

            const groupId = `batched-remove-bus-and-dependent-${crypto.randomUUID()}`;
            const result = await executeAppActionBatch(
                [
                    { type: 'removeTrack', payload: { trackId: 'bus-1' } },
                    { type: 'removeTrack', payload: { trackId: SOURCE_TRACK_ID } },
                ],
                { groupId, groupLabel: 'Remove bus and dependent track', requireCompensation: true }
            );
            flushAutomergeStorageWrites();

            expect(result).toMatchObject({ status: 'committed' });
            expect(trackStore.value?.tracks).toEqual([]);
            expect(rootDoc().tracks?.tracks).toEqual([]);

            const expectRestoredDependentWithBus = () => {
                expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, 'bus-1']);
                expect(rootDoc().tracks?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, 'bus-1']);
                const restoredTrack = trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID);
                const rawTrack = rootDoc().tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID);
                expect(restoredTrack?.outputId).toBe('bus-1');
                expect(rawTrack?.outputId).toBe('bus-1');
                expect(restoredTrack?.sends).toEqual([{ busId: 'bus-1', level: 0.5, preFader: true }]);
                expect(rawTrack?.sends).toEqual([{ busId: 'bus-1', level: 0.5, preFader: true }]);
            };

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestoredDependentWithBus();

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expect(trackStore.value?.tracks).toEqual([]);
            expect(rootDoc().tracks?.tracks).toEqual([]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestoredDependentWithBus();
        });

        it('replays batched [removeTrack(track-0), removeTrack(track-2)] with requireCompensation: true preserving exact track order', async () => {
            const t0 = createTrack({ id: 'track-0', name: 'Track 0', kind: 'audio' });
            const t1 = createTrack({ id: 'track-1', name: 'Track 1', kind: 'audio' });
            const t2 = createTrack({ id: 'track-2', name: 'Track 2', kind: 'audio' });
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [t0, t1, t2],
            });
            flushAutomergeStorageWrites();

            const groupId = `batched-remove-nonadjacent-tracks-${crypto.randomUUID()}`;
            const result = await executeAppActionBatch(
                [
                    { type: 'removeTrack', payload: { trackId: 'track-0' } },
                    { type: 'removeTrack', payload: { trackId: 'track-2' } },
                ],
                { groupId, groupLabel: 'Remove two tracks', requireCompensation: true }
            );
            flushAutomergeStorageWrites();

            expect(result).toMatchObject({ status: 'committed' });
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['track-1']);
            expect(rootDoc().tracks?.tracks.map((track) => track.id)).toEqual(['track-1']);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['track-0', 'track-1', 'track-2']);
            expect(rootDoc().tracks?.tracks.map((track) => track.id)).toEqual(['track-0', 'track-1', 'track-2']);

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['track-1']);
            expect(rootDoc().tracks?.tracks.map((track) => track.id)).toEqual(['track-1']);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['track-0', 'track-1', 'track-2']);
            expect(rootDoc().tracks?.tracks.map((track) => track.id)).toEqual(['track-0', 'track-1', 'track-2']);
        });

        it('replays batched [removeTrack(bus), setTrackOutput] with requireCompensation: true via planned post-removal outputId', async () => {
            const busTrack = createTrack({ id: 'bus-1', name: 'Verb', kind: 'bus' });
            const sourceTrack: Track = {
                ...createTrack({ id: SOURCE_TRACK_ID, name: 'Source', kind: 'audio' }),
                outputId: 'bus-1',
            };
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [sourceTrack, busTrack],
            });
            flushAutomergeStorageWrites();

            const groupId = `batched-remove-bus-set-output-${crypto.randomUUID()}`;
            const result = await executeAppActionBatch(
                [
                    { type: 'removeTrack', payload: { trackId: 'bus-1' } },
                    { type: 'setTrackOutput', payload: { trackId: SOURCE_TRACK_ID, outputId: 'hw_out' } },
                ],
                { groupId, groupLabel: 'Remove bus and route output', requireCompensation: true }
            );
            flushAutomergeStorageWrites();

            expect(result).toMatchObject({ status: 'committed' });
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID]);
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe('hw_out');

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, 'bus-1']);
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe('bus-1');
            expect(rootDoc().tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe('bus-1');

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID]);
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe('hw_out');

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, 'bus-1']);
            expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe('bus-1');
        });

        it('replays batched [removeTrack(bus-1), setTrackOutput(hw_out), removeTrack(dependent)] with requireCompensation: true', async () => {
            const bus1 = createTrack({ id: 'bus-1', name: 'Bus 1', kind: 'bus' });
            const dependent: Track = {
                ...createTrack({ id: SOURCE_TRACK_ID, name: 'Source', kind: 'audio' }),
                outputId: 'bus-1',
                sends: [{ busId: 'bus-1', level: 0.5, preFader: true }],
            };
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [dependent, bus1],
            });
            flushAutomergeStorageWrites();

            const groupId = `batched-remove-bus-edit-output-remove-dep-${crypto.randomUUID()}`;
            const result = await executeAppActionBatch(
                [
                    { type: 'removeTrack', payload: { trackId: 'bus-1' } },
                    { type: 'setTrackOutput', payload: { trackId: SOURCE_TRACK_ID, outputId: 'hw_out' } },
                    { type: 'removeTrack', payload: { trackId: SOURCE_TRACK_ID } },
                ],
                { groupId, groupLabel: 'Remove bus, route output, remove dependent', requireCompensation: true }
            );
            flushAutomergeStorageWrites();

            expect(result).toMatchObject({ status: 'committed' });
            expect(trackStore.value?.tracks).toEqual([]);
            expect(rootDoc().tracks?.tracks).toEqual([]);

            const expectRestored = () => {
                expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, 'bus-1']);
                expect(rootDoc().tracks?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, 'bus-1']);
                const restored = trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID);
                const raw = rootDoc().tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID);
                expect(restored?.outputId).toBe('bus-1');
                expect(raw?.outputId).toBe('bus-1');
                expect(restored?.sends).toEqual([{ busId: 'bus-1', level: 0.5, preFader: true }]);
                expect(raw?.sends).toEqual([{ busId: 'bus-1', level: 0.5, preFader: true }]);
            };

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestored();

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expect(trackStore.value?.tracks).toEqual([]);
            expect(rootDoc().tracks?.tracks).toEqual([]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestored();
        });

        it('replays batched [removeTrack(bus-1), setSend(bus-2), removeTrack(dependent)] with requireCompensation: true', async () => {
            const bus1 = createTrack({ id: 'bus-1', name: 'Bus 1', kind: 'bus' });
            const bus2 = createTrack({ id: 'bus-2', name: 'Bus 2', kind: 'bus' });
            const initialSends = [
                { busId: 'bus-1', level: 0.5, preFader: true },
                { busId: 'bus-2', level: 0.4, preFader: false },
            ];
            const dependent: Track = {
                ...createTrack({ id: SOURCE_TRACK_ID, name: 'Source', kind: 'audio' }),
                outputId: 'bus-1',
                sends: initialSends,
            };
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [dependent, bus1, bus2],
            });
            flushAutomergeStorageWrites();

            const groupId = `batched-remove-bus-edit-send-remove-dep-${crypto.randomUUID()}`;
            const result = await executeAppActionBatch(
                [
                    { type: 'removeTrack', payload: { trackId: 'bus-1' } },
                    { type: 'setSend', payload: { trackId: SOURCE_TRACK_ID, busId: 'bus-2', level: 0.8 } },
                    { type: 'removeTrack', payload: { trackId: SOURCE_TRACK_ID } },
                ],
                { groupId, groupLabel: 'Remove bus, adjust send, remove dependent', requireCompensation: true }
            );
            flushAutomergeStorageWrites();

            expect(result).toMatchObject({ status: 'committed' });
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['bus-2']);
            expect(rootDoc().tracks?.tracks.map((track) => track.id)).toEqual(['bus-2']);

            const expectRestored = () => {
                expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, 'bus-1', 'bus-2']);
                expect(rootDoc().tracks?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, 'bus-1', 'bus-2']);
                const restored = trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID);
                const raw = rootDoc().tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID);
                expect(restored?.outputId).toBe('bus-1');
                expect(raw?.outputId).toBe('bus-1');
                expect(restored?.sends).toEqual(initialSends);
                expect(raw?.sends).toEqual(initialSends);
            };

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestored();

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['bus-2']);
            expect(rootDoc().tracks?.tracks.map((track) => track.id)).toEqual(['bus-2']);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestored();
        });

        it('replays downstream-first chained bus removal [removeTrack(bus-2), removeTrack(bus-1), removeTrack(dependent)] with requireCompensation: true', async () => {
            const bus1: Track = { ...createTrack({ id: 'bus-1', name: 'Bus 1', kind: 'bus' }), outputId: 'master' };
            const bus2: Track = { ...createTrack({ id: 'bus-2', name: 'Bus 2', kind: 'bus' }), outputId: 'bus-1' };
            const initialSends = [
                { busId: 'bus-2', level: 0.4, preFader: false },
                { busId: 'bus-1', level: 0.6, preFader: true },
            ];
            const dependent: Track = {
                ...createTrack({ id: SOURCE_TRACK_ID, name: 'Source', kind: 'audio' }),
                outputId: 'bus-2',
                sends: initialSends,
            };
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [dependent, bus2, bus1],
            });
            flushAutomergeStorageWrites();

            const groupId = `batched-chained-bus-removal-${crypto.randomUUID()}`;
            const result = await executeAppActionBatch(
                [
                    { type: 'removeTrack', payload: { trackId: 'bus-2' } },
                    { type: 'removeTrack', payload: { trackId: 'bus-1' } },
                    { type: 'removeTrack', payload: { trackId: SOURCE_TRACK_ID } },
                ],
                { groupId, groupLabel: 'Remove chained buses and dependent track', requireCompensation: true }
            );
            flushAutomergeStorageWrites();

            expect(result).toMatchObject({ status: 'committed' });
            expect(trackStore.value?.tracks).toEqual([]);
            expect(rootDoc().tracks?.tracks).toEqual([]);

            const expectRestoredChain = () => {
                expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, 'bus-2', 'bus-1']);
                expect(rootDoc().tracks?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, 'bus-2', 'bus-1']);
                expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe('bus-2');
                expect(rootDoc().tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.outputId).toBe('bus-2');
                expect(trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual(
                    initialSends
                );
                expect(rootDoc().tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID)?.sends).toEqual(
                    initialSends
                );
                expect(trackStore.value?.tracks.find((track) => track.id === 'bus-2')?.outputId).toBe('bus-1');
                expect(rootDoc().tracks?.tracks.find((track) => track.id === 'bus-2')?.outputId).toBe('bus-1');
                expect(trackStore.value?.tracks.find((track) => track.id === 'bus-1')?.outputId).toBe('master');
                expect(rootDoc().tracks?.tracks.find((track) => track.id === 'bus-1')?.outputId).toBe('master');
            };

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestoredChain();

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expect(trackStore.value?.tracks).toEqual([]);
            expect(rootDoc().tracks?.tracks).toEqual([]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestoredChain();
        });

        it('replays batched [removeTrack(bus-1), setTrackOutput(master), removeTrack(dependent)] when setTrackOutput is a no-op', async () => {
            const bus1 = createTrack({ id: 'bus-1', name: 'Bus 1', kind: 'bus' });
            const dependent: Track = {
                ...createTrack({ id: SOURCE_TRACK_ID, name: 'Source', kind: 'audio' }),
                outputId: 'bus-1',
                sends: [{ busId: 'bus-1', level: 0.5, preFader: true }],
            };
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [dependent, bus1],
            });
            flushAutomergeStorageWrites();

            const groupId = `batched-remove-bus-noop-output-remove-dep-${crypto.randomUUID()}`;
            const result = await executeAppActionBatch(
                [
                    { type: 'removeTrack', payload: { trackId: 'bus-1' } },
                    { type: 'setTrackOutput', payload: { trackId: SOURCE_TRACK_ID, outputId: 'master' } },
                    { type: 'removeTrack', payload: { trackId: SOURCE_TRACK_ID } },
                ],
                { groupId, groupLabel: 'Remove bus, noop output, remove dependent', requireCompensation: true }
            );
            flushAutomergeStorageWrites();

            expect(result).toMatchObject({ status: 'committed' });
            expect(trackStore.value?.tracks).toEqual([]);
            expect(rootDoc().tracks?.tracks).toEqual([]);

            const expectRestored = () => {
                expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, 'bus-1']);
                expect(rootDoc().tracks?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID, 'bus-1']);
                const restored = trackStore.value?.tracks.find((track) => track.id === SOURCE_TRACK_ID);
                const raw = rootDoc().tracks?.tracks.find((track) => track.id === SOURCE_TRACK_ID);
                expect(restored?.outputId).toBe('bus-1');
                expect(raw?.outputId).toBe('bus-1');
                expect(restored?.sends).toEqual([{ busId: 'bus-1', level: 0.5, preFader: true }]);
                expect(raw?.sends).toEqual([{ busId: 'bus-1', level: 0.5, preFader: true }]);
            };

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestored();

            let committed = 0;
            await redo({
                onCommitted: () => {
                    committed += 1;
                },
            });
            flushAutomergeStorageWrites();
            expect(committed).toBe(1);
            expect(notifications).toEqual([]);
            expect(trackStore.value?.tracks).toEqual([]);
            expect(rootDoc().tracks?.tracks).toEqual([]);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(notifications).toEqual([]);
            expectRestored();
        });
    });
});
