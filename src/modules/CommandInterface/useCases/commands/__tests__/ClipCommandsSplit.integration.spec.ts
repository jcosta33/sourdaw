import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    clipSelectionStore,
    defaultClipSelectionState,
    takeLaneStore,
    trackStore,
    type Clip,
    type Track,
} from '#/modules/Arrangement/stores';
import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
import { getAutomationHandlers } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, macroStore, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    redo,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    getDrumPreviewBranchHandlers,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDocInLineage,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { defaultMidiStoreState, midiStore } from '#/modules/MIDI/stores';
import { getChordTrackHandlers, getMidiGrooveHandlers, getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { defaultTransportState, playheadPositionRef, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { clipCommands } from '../ClipCommands';

const actionHarness = vi.hoisted(() => ({
    opens: [] as Promise<void>[],
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Command/useCases')>();
    return {
        ...actual,
        executeUserAppAction: (...args: Parameters<typeof actual.executeUserAppAction>) => {
            const opening = actual.executeUserAppAction(...args);
            actionHarness.opens.push(opening);
            return opening;
        },
    };
});

beforeEach(() => {
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
});

type NotificationEvents = { 'ui.notify': NotifyPayload; 'ui.confirm': ConfirmPayload; 'ui.prompt': PromptPayload };

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function createTrack(id: string, kind: 'audio' | 'midi', clips: Clip[]): Track {
    return {
        id,
        name: kind === 'audio' ? 'Audio 1' : 'MIDI 1',
        kind,
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#3b82f6',
        clips,
        devices: [],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
    };
}

function createClip(id: string, trackId: string, type: 'audio' | 'midi'): Clip {
    const base: Clip = {
        id,
        trackId,
        name: type === 'audio' ? 'Audio Clip' : 'MIDI Clip',
        startBeat: 0,
        endBeat: 8,
        type,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ffffff',
        locked: false,
        muted: false,
    };
    if (type === 'audio') {
        base.audioBufferId = 'audio-buf-1';
        base.audioOffsetBeats = 0;
    }
    return base;
}

function hydrateProductionContracts(): void {
    clearHandlerRegistry();
    registerProductionCommandHandlers([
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
    ]);
}

function reopenSavedProject(): void {
    flushAutomergeStorageWrites();
    const doc = getCrdtDoc('root');
    if (!doc) {
        throw new Error('Expected root CRDT document');
    }
    const loaded = Automerge.load(Automerge.save(doc));
    expect(loaded).toEqual(doc);
    replaceCrdtDocInLineage({ id: 'root', doc: loaded });
    projectCrdtToStores({ resetProjections: true });
    hydrateProductionContracts();
}

function documentContent(doc: unknown) {
    if (!doc || typeof doc !== 'object') {
        return doc;
    }
    const { _storagePublicationEvidence: _evidence, ...rest } = doc as Record<string, unknown>;
    return structuredClone(rest);
}
function savedUndo(): { past: unknown[]; future: unknown[] } {
    const raw = sessionStorage.getItem('sourdaw-undo-session');
    if (!raw) {
        return { past: [], future: [] };
    }
    return JSON.parse(raw);
}

function runSplitAtPlayhead(onCommitted?: () => void): Promise<void> {
    const splitCommand = clipCommands.find((entry) => entry.id === 'split-clip');
    if (!splitCommand || typeof splitCommand.action !== 'function') {
        throw new Error('Expected split-clip command entry');
    }
    const index = actionHarness.opens.length;
    splitCommand.action(onCommitted);
    const opening = actionHarness.opens[index];
    if (!opening) {
        throw new Error('Expected split-clip to dispatch through executeUserAppAction');
    }
    return opening;
}

describe('Command palette Split Clip at Playhead integration', () => {
    let stopProjectionBridge: () => void = () => undefined;
    let notifications: NotifyPayload[] = [];
    let unsubscribeNotifications: () => void = () => undefined;

    beforeEach(() => {
        Container.clear();
        actionHarness.opens.length = 0;
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('clip commands split integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        sessionStorage.removeItem('sourdaw-undo-session');
        hydrateProductionContracts();
        const notificationEventBus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeNotifications = notificationEventBus.on('ui.notify', (payload) => {
            notifications.push(payload);
        });
        setNotificationEventBus(notificationEventBus);
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        takeLaneStore.set({ lanes: [] });
        midiStore.set(structuredClone(defaultMidiStoreState));
        tempoMapStore.set({ changes: [] });
        transportStore.set({ ...defaultTransportState, tempo: 120 });
        playheadPositionRef.current = 0;
    });

    afterEach(() => {
        unsubscribeNotifications();
        unsubscribeNotifications = () => undefined;
        stopProjectionBridge();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        clipSelectionStore.set(defaultClipSelectionState);
        takeLaneStore.set({ lanes: [] });
        midiStore.set(structuredClone(defaultMidiStoreState));
        tempoMapStore.set({ changes: [] });
        transportStore.set(structuredClone(defaultTransportState));
        playheadPositionRef.current = 0;
        sessionStorage.removeItem('sourdaw-undo-session');
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        Container.clear();
    });

    it.each(['audio', 'midi'] as const)(
        'routes %s Split Clip at Playhead through persisted Command history and replays undo/redo across CRDT reload while preserving peer tracks',
        async (clipType) => {
            const trackId = `track-${clipType}`;
            const clipId = `clip-${clipType}`;
            const clip = createClip(clipId, trackId, clipType);
            const peerClip = createClip('peer-clip', 'peer-track', clipType);
            const peerTrack = createTrack('peer-track', clipType, [peerClip]);
            trackStore.set({
                tracks: [createTrack(trackId, clipType, [clip]), peerTrack],
                selectedTrackId: trackId,
                ghostClips: [],
            });
            if (clipType === 'midi') {
                midiStore.set({
                    ...defaultMidiStoreState,
                    notesByClipId: {
                        [clipId]: [
                            { id: 'note-left', pitch: 60, startBeat: 1, duration: 1, velocity: 100 },
                            { id: 'note-straddle', pitch: 64, startBeat: 3, duration: 2, velocity: 100 },
                            { id: 'note-right', pitch: 67, startBeat: 6, duration: 1, velocity: 100 },
                        ],
                        'peer-clip': [{ id: 'peer-note', pitch: 72, startBeat: 2, duration: 1, velocity: 90 }],
                    },
                });
            }
            clipSelectionStore.set({
                ...defaultClipSelectionState,
                selectedClipId: clipId,
                selectedClipIds: [clipId],
            });
            playheadPositionRef.current = 4;
            flushAutomergeStorageWrites();

            const beforeTracks = structuredClone(trackStore.value!.tracks);
            const beforeMidi = structuredClone(midiStore.value);
            const beforeDoc = documentContent(getCrdtDoc('root'));

            const onCommitted = vi.fn();
            await runSplitAtPlayhead(onCommitted);

            await vi.waitFor(() => {
                expect(undoStore.value?.past).toHaveLength(1);
                expect(savedUndo().past).toHaveLength(1);
            });
            expect(onCommitted).toHaveBeenCalledTimes(1);
            expect(notifications).toEqual([]);
            flushAutomergeStorageWrites();

            const afterTracks = structuredClone(trackStore.value!.tracks);
            const afterMidi = structuredClone(midiStore.value);
            const afterDoc = documentContent(getCrdtDoc('root'));
            expect(afterTracks[0]?.clips).toHaveLength(2);
            expect(afterTracks[0]?.clips.map((c) => [c.startBeat, c.endBeat])).toEqual([
                [0, 4],
                [4, 8],
            ]);
            expect(afterTracks[1]).toEqual(beforeTracks[1]);
            expect(afterMidi?.notesByClipId['peer-clip']).toEqual(beforeMidi?.notesByClipId['peer-clip']);

            reopenSavedProject();
            expect(trackStore.value?.tracks[1]).toEqual(beforeTracks[1]);
            expect(undoStore.value?.past).toHaveLength(1);
            expect((await undo()).headConsumed).toBe(true);
            flushAutomergeStorageWrites();
            expect(trackStore.value?.tracks).toEqual(beforeTracks);
            expect(midiStore.value).toEqual(beforeMidi);
            expect(documentContent(getCrdtDoc('root'))).toEqual(beforeDoc);

            await vi.waitFor(() => expect(savedUndo().future).toHaveLength(1));
            reopenSavedProject();
            expect(undoStore.value?.future).toHaveLength(1);
            await redo();
            flushAutomergeStorageWrites();
            expect(trackStore.value?.tracks).toEqual(afterTracks);
            expect(midiStore.value).toEqual(afterMidi);
            expect(documentContent(getCrdtDoc('root'))).toEqual(afterDoc);
        }
    );

    it.each(['audio', 'midi'] as const)(
        'leaves %s clip, stores, CRDT, and history unchanged when playhead is outside clip bounds',
        async (clipType) => {
            const trackId = `track-${clipType}`;
            const clipId = `clip-${clipType}`;
            const clip = createClip(clipId, trackId, clipType);
            trackStore.set({
                tracks: [createTrack(trackId, clipType, [clip])],
                selectedTrackId: trackId,
                ghostClips: [],
            });
            if (clipType === 'midi') {
                midiStore.set({
                    ...defaultMidiStoreState,
                    notesByClipId: {
                        [clipId]: [{ id: 'note-1', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }],
                    },
                });
            }
            clipSelectionStore.set({
                ...defaultClipSelectionState,
                selectedClipId: clipId,
                selectedClipIds: [clipId],
            });
            playheadPositionRef.current = 12;
            flushAutomergeStorageWrites();

            const beforeTracks = structuredClone(trackStore.value!.tracks);
            const beforeMidi = structuredClone(midiStore.value);
            const beforeDoc = documentContent(getCrdtDoc('root'));

            const onCommitted = vi.fn();
            await runSplitAtPlayhead(onCommitted);
            flushAutomergeStorageWrites();

            expect(onCommitted).not.toHaveBeenCalled();
            expect(notifications).toEqual([]);
            expect(undoStore.value?.past).toEqual([]);
            expect(savedUndo().past).toEqual([]);
            expect(trackStore.value?.tracks).toEqual(beforeTracks);
            expect(midiStore.value).toEqual(beforeMidi);
            expect(documentContent(getCrdtDoc('root'))).toEqual(beforeDoc);
        }
    );

    it.each([
        { label: 'locked clip', locked: true, frozen: false, expectedFragment: 'is locked' },
        { label: 'frozen track', locked: false, frozen: true, expectedFragment: 'is frozen' },
    ])(
        'refuses Split Clip at Playhead on a $label with a warning notification and writes no history or state',
        async ({ locked, frozen, expectedFragment }) => {
            const trackId = 'track-protected';
            const clipId = 'clip-protected';
            const clip: Clip = { ...createClip(clipId, trackId, 'audio'), locked };
            const track: Track = { ...createTrack(trackId, 'audio', [clip]), frozen };
            trackStore.set({
                tracks: [track],
                selectedTrackId: trackId,
                ghostClips: [],
            });
            clipSelectionStore.set({
                ...defaultClipSelectionState,
                selectedClipId: clipId,
                selectedClipIds: [clipId],
            });
            playheadPositionRef.current = 4;
            flushAutomergeStorageWrites();

            const beforeTracks = structuredClone(trackStore.value!.tracks);
            const beforeDoc = documentContent(getCrdtDoc('root'));

            const onCommitted = vi.fn();
            await runSplitAtPlayhead(onCommitted);
            flushAutomergeStorageWrites();

            expect(onCommitted).not.toHaveBeenCalled();
            expect(notifications).toHaveLength(1);
            expect(notifications[0]?.level).toBe('warning');
            expect(notifications[0]?.message).toContain(expectedFragment);
            expect(undoStore.value?.past).toEqual([]);
            expect(savedUndo().past).toEqual([]);
            expect(trackStore.value?.tracks).toEqual(beforeTracks);
            expect(documentContent(getCrdtDoc('root'))).toEqual(beforeDoc);
        }
    );
});
