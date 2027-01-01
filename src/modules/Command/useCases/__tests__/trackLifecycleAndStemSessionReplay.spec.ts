import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { initInputMonitoringProjectAccess } from '#/app/initInputMonitoringProjectAccess';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { type TrackRemovedPayload, type TrackSelectionChangedPayload } from '#/modules/Arrangement/events';
import {
    defaultGainEnvelopeStoreState,
    defaultTrackState,
    defaultWarpStateStoreState,
    gainEnvelopeStore,
    takeLaneStore,
    trackStore,
    warpStateStore,
} from '#/modules/Arrangement/stores';
import {
    createTrack,
    getArrangementHandlers,
    setArrangementEventBus,
    setTrackStoreState,
    setVcaRuntimeProjectionDependencies,
} from '#/modules/Arrangement/useCases';
import { getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
import { automationStore, modulationStore } from '#/modules/Automation/stores';
import { getAutomationHandlers } from '#/modules/Automation/useCases';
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
import { defaultMidiStoreState, midiStore } from '#/modules/MIDI/stores';
import {
    getChordTrackHandlers,
    getMidiGrooveHandlers,
    getMidiNoteTransformHandlers,
    getWebMidiInputHandlers,
    setMidiStoreState,
} from '#/modules/MIDI/useCases';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { getAllSidechainRoutes, setSidechainRoutes } from '#/modules/Routing/useCases';
import { committedLoopStationStore } from '#/modules/SessionLauncher/stores';
import { resetLoopStationForProject } from '#/modules/SessionLauncher/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';
import { type AppAction } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { internalReplayOwnerValidationByActionType } from '../../models/InternalReplayOwnerValidation';
import { clearHandlerRegistry } from '../../stores/handlerRegistry';
import { undoStore } from '../../stores/undoStore';
import { clearUndoHistory } from '../clearUndoHistory';
import { executeAppAction } from '../executeAppAction';
import { reconcileSessionUndoForProject } from '../reconcileSessionUndoForProject';
import { redo } from '../redo';
import { registerProductionCommandHandlers } from '../registerProductionCommandHandlers';
import { stampSessionUndoWitness } from '../stampSessionUndoWitness';
import { undo } from '../undo';

const UNDO_SESSION_KEY = 'sourdaw-undo-session';
const PROJECT_ID = 't5-8312-track-lifecycle-stem-replay';
const TRACK_TARGET = 'track-target';
const TRACK_OTHER = 'track-other';
const TRACK_SENTINEL = 'track-sentinel';
const CLIP_TARGET = 'clip-target';

type NotificationEvents = { 'ui.notify': NotifyPayload; 'ui.confirm': ConfirmPayload; 'ui.prompt': PromptPayload };
type ArrangementEvents = {
    'track.removed': TrackRemovedPayload;
    'track.selectionChanged': TrackSelectionChangedPayload;
};

function registerProduction(): void {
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
        getWebMidiInputHandlers(),
    ]);
}

function reconcile(): void {
    reconcileSessionUndoForProject({ projectId: PROJECT_ID, captureWitness: captureDurableDocumentWitness });
}

function liveTypes(side: 'past' | 'future'): string[] {
    return (undoStore.value?.[side] ?? []).map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind));
}

function findTrack(trackId: string) {
    return trackStore.value?.tracks.find((track) => track.id === trackId);
}

function seedProject(): void {
    const clip = {
        id: CLIP_TARGET,
        trackId: TRACK_TARGET,
        name: 'Target Clip',
        startBeat: 0,
        endBeat: 4,
        type: 'midi' as const,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#2266aa',
        locked: false,
        muted: false,
    };
    const targetTrack = {
        ...createTrack({
            id: TRACK_TARGET,
            name: 'Lead',
            kind: 'midi',
            initialAlternativeId: 'alt-target',
            withoutDefaultDevice: true,
        }),
        clips: [clip],
        alternatives: [{ id: 'alt-target', name: 'Alternative 1', clips: [clip] }],
    };
    const otherTrack = {
        ...createTrack({
            id: TRACK_OTHER,
            name: 'Routed',
            kind: 'audio',
            initialAlternativeId: 'alt-other',
            withoutDefaultDevice: true,
        }),
        sends: [{ busId: TRACK_TARGET, level: 0.5, preFader: false }],
        outputId: TRACK_TARGET,
    };
    const sentinelTrack = createTrack({
        id: TRACK_SENTINEL,
        name: 'Sentinel',
        kind: 'audio',
        withoutDefaultDevice: true,
    });

    setTrackStoreState({
        ...defaultTrackState,
        tracks: [targetTrack, otherTrack, sentinelTrack],
        selectedTrackId: TRACK_TARGET,
    });
    setMidiStoreState({
        ...defaultMidiStoreState,
        notesByClipId: { [CLIP_TARGET]: [{ id: 'n-1', pitch: 60, velocity: 100, startBeat: 0, duration: 1 }] },
        ccByClipId: { [CLIP_TARGET]: [{ id: 'cc-1', controller: 1, value: 64, beat: 1, channel: 0 }] },
        pitchBendByClipId: { [CLIP_TARGET]: [{ id: 'pb-1', value: 2048, beat: 2, channel: 0 }] },
    });
    automationStore.set({
        lanes: [
            {
                id: 'auto-clip-target',
                trackId: TRACK_TARGET,
                clipId: CLIP_TARGET,
                parameterId: 'volume',
                parameterName: 'Volume',
                points: [{ id: 'pt-1', beat: 0, value: 0.8, curve: 'linear', tension: 0 }],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: 0,
                maxValue: 1,
            },
        ],
    });
    gainEnvelopeStore.set({
        envelopes: {
            [CLIP_TARGET]: {
                clipId: CLIP_TARGET,
                enabled: true,
                points: [{ id: 'env-pt-1', beatOffset: 1, gainDb: -3 }],
            },
        },
    });
    takeLaneStore.set({
        lanes: [
            {
                id: 'take-lane-target',
                trackId: TRACK_TARGET,
                takes: [
                    {
                        id: 'take-orphan',
                        clipId: 'deleted-clip-orphan',
                        name: 'Orphan Take',
                        startBeat: 0,
                        endBeat: 4,
                        selected: false,
                    },
                ],
                activeCompRegions: [],
            },
        ],
    });
    modulationStore.set({
        modulators: [
            {
                id: 'mod-owned',
                name: 'Owned LFO',
                trackId: TRACK_TARGET,
                kind: 'lfo',
                config: { kind: 'lfo', waveform: 'sine', rate: 2, sync: true, phase: 0, depth: 0.5 },
                mappings: [
                    { targetTrackId: TRACK_OTHER, targetDeviceId: 'dev-other', targetParamId: 'gain', amount: 0.3 },
                ],
                enabled: true,
            },
            {
                id: 'mod-incoming',
                name: 'Other LFO',
                trackId: TRACK_OTHER,
                kind: 'lfo',
                config: { kind: 'lfo', waveform: 'triangle', rate: 1, sync: false, phase: 0, depth: 0.4 },
                mappings: [
                    { targetTrackId: TRACK_TARGET, targetDeviceId: 'dev-target', targetParamId: 'pan', amount: -0.2 },
                ],
                enabled: true,
            },
        ],
    });
    setSidechainRoutes([
        {
            id: 'sc-1',
            sourceTrackId: TRACK_TARGET,
            targetTrackId: TRACK_OTHER,
            targetDeviceId: 'comp-other',
            targetParameterId: 'threshold',
            gain: 0.75,
        },
    ]);
    flushAutomergeStorageWrites();
    reconcile();
}

function reloadSavedProject(): void {
    flushAutomergeStorageWrites();
    stampSessionUndoWitness();
    const current = getCrdtDoc('root');
    if (!current) {
        throw new Error('Expected root CRDT document');
    }
    const saved = Automerge.save(current);
    removeCrdtDoc('root');
    clearUndoHistory();
    replaceCrdtDoc({ id: 'root', doc: Automerge.load(saved) });
    projectCrdtToStores({ resetProjections: true });
    registerProduction();
    reconcile();
}

async function seedEarlierSentinelEdit(): Promise<string | undefined> {
    const before = findTrack(TRACK_SENTINEL)?.color;
    await executeAppAction({ type: 'setTrackColor', payload: { trackId: TRACK_SENTINEL, color: '#ff5500' } });
    return before;
}

function makeStemImportAction(): Extract<AppAction, { type: 'importStemSet' }> {
    return {
        type: 'importStemSet',
        payload: {
            selectionId: 'sel-replay',
            groupName: 'Imported Stems',
            projectTempo: 120,
            folderId: 'folder-replay',
            folderColor: '#445566',
            folderAlternativeId: 'alt-folder-replay',
            stems: [
                {
                    stemId: 'stem-1',
                    sourceName: 'hihat.wav',
                    role: 'hi-hat',
                    sourceTempo: 100,
                    durationSeconds: 6,
                    sourceBytes: 1024,
                    decodedBytes: 2048,
                    audioBufferId: 'buf-stem-1',
                    trackId: 'track-stem-1',
                    trackName: 'Hi-Hat',
                    trackGain: 0.58,
                    trackPan: 15,
                    trackColor: '#aa3333',
                    trackAlternativeId: 'alt-stem-1',
                    clipId: 'clip-stem-1',
                },
                {
                    stemId: 'stem-2',
                    sourceName: 'guitar-r.wav',
                    role: 'guitar-right',
                    sourceTempo: 120,
                    durationSeconds: 4,
                    sourceBytes: 512,
                    decodedBytes: 1024,
                    audioBufferId: 'buf-stem-2',
                    trackId: 'track-stem-2',
                    trackName: 'Guitar R',
                    trackGain: 0.62,
                    trackPan: 20,
                    trackColor: '#33aa33',
                    trackAlternativeId: 'alt-stem-2',
                    clipId: 'clip-stem-2',
                },
            ],
        },
    };
}

describe('track lifecycle and stem import session replay contracts (#8312 slice 4)', () => {
    beforeEach(() => {
        setNotificationEventBus(createEventBus<NotificationEvents>());
        setArrangementEventBus(createEventBus<ArrangementEvents>());
        fillActionDispatchRegisteredPorts();
        fillAudioEngineToken();
        initInputMonitoringProjectAccess();
        setVcaRuntimeProjectionDependencies({ reconcileVcaRuntimeGain: vi.fn() });
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('t5-8312 slice 4 replay');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        resetLoopStationForProject();
        committedLoopStationStore.set({ slots: [] });
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        clearUndoHistory();
        registerProduction();
        transportStore.set({ ...defaultTransportState, tempo: 120 });
        seedProject();
    });

    afterEach(() => {
        clearHandlerRegistry();
        clearUndoHistory();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        transportStore.set(defaultTransportState);
        setTrackStoreState(defaultTrackState);
        setMidiStoreState(defaultMidiStoreState);
        automationStore.set({ lanes: [] });
        gainEnvelopeStore.set(defaultGainEnvelopeStoreState);
        warpStateStore.set(defaultWarpStateStoreState);
        takeLaneStore.set({ lanes: [] });
        modulationStore.set({ modulators: [] });
        setSidechainRoutes([]);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        vi.unstubAllGlobals();
    });

    it('registers expected owner validation modes for slice 4 replay actions', () => {
        expect(internalReplayOwnerValidationByActionType.restoreTrack).toBe('owner-only');
        expect(internalReplayOwnerValidationByActionType.restoreTracks).toBe('owner-only');
        expect(internalReplayOwnerValidationByActionType.discardImportedStemSet).toBe('required');
    });

    it('replays removeTrack across reload restoring routing, MIDI, automation, satellites, orphan take (#7733), sidechain, and modulation', async () => {
        const sentinelColor = await seedEarlierSentinelEdit();
        await executeAppAction({
            type: 'removeTrack',
            payload: { trackId: TRACK_TARGET, expectedKind: 'midi', expectedClipIds: [CLIP_TARGET] },
        });
        expect(findTrack(TRACK_TARGET)).toBeUndefined();
        expect(findTrack(TRACK_OTHER)?.outputId).toBe('master');
        expect(takeLaneStore.value?.lanes).toHaveLength(0);

        reloadSavedProject();
        expect(liveTypes('past')).toEqual(['setTrackColor', 'removeTrack']);
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrack(TRACK_TARGET)?.clips.map((clip) => clip.id)).toEqual([CLIP_TARGET]);
        expect(findTrack(TRACK_OTHER)?.outputId).toBe(TRACK_TARGET);
        expect(findTrack(TRACK_OTHER)?.sends).toEqual([{ busId: TRACK_TARGET, level: 0.5, preFader: false }]);
        expect(midiStore.value?.notesByClipId[CLIP_TARGET]).toHaveLength(1);
        expect(midiStore.value?.ccByClipId[CLIP_TARGET]).toHaveLength(1);
        expect(midiStore.value?.pitchBendByClipId[CLIP_TARGET]).toHaveLength(1);
        expect(automationStore.value?.lanes.map((lane) => lane.id)).toEqual(['auto-clip-target']);
        expect(gainEnvelopeStore.value?.envelopes[CLIP_TARGET]?.points).toHaveLength(1);
        expect(takeLaneStore.value?.lanes[0]?.takes[0]?.clipId).toBe('deleted-clip-orphan');
        expect(getAllSidechainRoutes().map((route) => route.id)).toEqual(['sc-1']);
        expect(modulationStore.value?.modulators.map((mod) => mod.id)).toEqual(['mod-owned', 'mod-incoming']);
        expect(modulationStore.value?.modulators[1]?.mappings).toHaveLength(1);

        reloadSavedProject();
        expect(liveTypes('future')).toEqual(['removeTrack']);
        await redo();
        expect(findTrack(TRACK_TARGET)).toBeUndefined();

        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrack(TRACK_SENTINEL)?.color).toBe(sentinelColor);
    });

    it('replays duplicateTrack with MIDI notes and clip-scoped automation lanes across reload', async () => {
        const sentinelColor = await seedEarlierSentinelEdit();
        await executeAppAction({
            type: 'duplicateTrack',
            payload: { trackId: TRACK_TARGET, targetTrackId: 'track-dup-1', select: false },
        });
        const dupTrack = findTrack('track-dup-1');
        expect(dupTrack?.clips).toHaveLength(1);
        const dupClipId = dupTrack?.clips[0]?.id ?? '';
        expect(midiStore.value?.notesByClipId[dupClipId]).toHaveLength(1);
        expect(automationStore.value?.lanes.filter((lane) => lane.clipId === dupClipId)).toHaveLength(1);

        reloadSavedProject();
        expect(liveTypes('past')).toEqual(['setTrackColor', 'duplicateTrack']);
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrack('track-dup-1')).toBeUndefined();

        reloadSavedProject();
        expect(liveTypes('future')).toEqual(['duplicateTrack']);
        await redo();
        expect(findTrack('track-dup-1')?.clips.map((clip) => clip.id)).toEqual([dupClipId]);
        expect(midiStore.value?.notesByClipId[dupClipId]).toHaveLength(1);
        expect(automationStore.value?.lanes.filter((lane) => lane.clipId === dupClipId)).toHaveLength(1);

        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrack(TRACK_SENTINEL)?.color).toBe(sentinelColor);
    });

    it('replays removeTrack across reload with its committed loop slots preserved by the undo mirror', async () => {
        const loop = {
            id: 'sentinel-loop',
            trackId: TRACK_SENTINEL,
            row: 0,
            column: 1,
            lengthBeats: 4,
            audioBufferId: 'sentinel-loop-pcm',
            layers: [
                {
                    id: 'sentinel-loop-pcm',
                    layerIndex: 0,
                    recordedAt: '2026-12-10T12:00:00.000Z',
                    muted: false,
                    volume: 1,
                },
            ],
            volume: 1,
            quantize: false,
            fadeBeats: 0.25,
        };
        committedLoopStationStore.set({ slots: [loop] });
        flushAutomergeStorageWrites();

        await executeAppAction({
            type: 'removeTrack',
            payload: { trackId: TRACK_SENTINEL, expectedKind: 'audio' },
        });
        expect(findTrack(TRACK_SENTINEL)).toBeUndefined();
        expect(committedLoopStationStore.value?.slots).toEqual([]);

        reloadSavedProject();
        expect(liveTypes('past')).toEqual(['removeTrack']);
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrack(TRACK_SENTINEL)).toBeDefined();
        expect(committedLoopStationStore.value?.slots).toEqual([loop]);
    });

    it('replays importStemSet across reload with folder and two stems', async () => {
        const sentinelColor = await seedEarlierSentinelEdit();
        await executeAppAction(makeStemImportAction());
        expect(findTrack('folder-replay')?.kind).toBe('folder');
        expect(findTrack('track-stem-1')?.parentId).toBe('folder-replay');
        expect(findTrack('track-stem-2')?.parentId).toBe('folder-replay');

        reloadSavedProject();
        expect(liveTypes('past')).toEqual(['setTrackColor', 'importStemSet']);
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrack('folder-replay')).toBeUndefined();
        expect(findTrack('track-stem-1')).toBeUndefined();
        expect(findTrack('track-stem-2')).toBeUndefined();

        reloadSavedProject();
        expect(liveTypes('future')).toEqual(['importStemSet']);
        await redo();
        expect(findTrack('folder-replay')?.kind).toBe('folder');
        expect(findTrack('track-stem-1')?.clips[0]?.id).toBe('clip-stem-1');
        expect(findTrack('track-stem-2')?.clips[0]?.id).toBe('clip-stem-2');

        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrack(TRACK_SENTINEL)?.color).toBe(sentinelColor);
    });

    it('replays createBus with explicit initialGain and default gain across reload', async () => {
        const sentinelColor = await seedEarlierSentinelEdit();
        await executeAppAction({
            type: 'createBus',
            payload: { name: 'Delay Bus', busId: 'bus-explicit', initialGain: 0.45 },
        });
        await executeAppAction({
            type: 'createBus',
            payload: { name: 'Reverb Bus', busId: 'bus-default' },
        });
        expect(findTrack('bus-explicit')?.gain).toBe(0.45);
        expect(findTrack('bus-default')?.gain).toBe(0.8);

        reloadSavedProject();
        expect(liveTypes('past')).toEqual(['setTrackColor', 'createBus', 'createBus']);
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrack('bus-default')).toBeUndefined();
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrack('bus-explicit')).toBeUndefined();

        reloadSavedProject();
        expect(liveTypes('future')).toEqual(['createBus', 'createBus']);
        await redo();
        expect(findTrack('bus-explicit')?.gain).toBe(0.45);
        await redo();
        expect(findTrack('bus-default')?.gain).toBe(0.8);

        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrack(TRACK_SENTINEL)?.color).toBe(sentinelColor);
    });
});
