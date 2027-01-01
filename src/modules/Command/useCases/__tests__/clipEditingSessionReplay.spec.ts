import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, gainEnvelopeStore, trackStore } from '#/modules/Arrangement/stores';
import { addClip, createTrack, getArrangementHandlers, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { createAutomationLane, getAutomationHandlers } from '#/modules/Automation/useCases';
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
} from '#/modules/MIDI/useCases';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';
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
const PROJECT_ID = 't5-8312-clip-editing-replay';
const MIDI_TRACK_ID = 'track-midi';
const AUDIO_TRACK_ID = 'track-audio';
const CLIP_1 = 'clip-1';
const CLIP_2 = 'clip-2';
const AUDIO_CLIP_A = 'audio-clip-a';
const AUDIO_CLIP_B = 'audio-clip-b';
const TEMPO = 120;

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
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

function findClip(clipId: string) {
    return trackStore.value?.tracks.flatMap((track) => track.clips).find((clip) => clip.id === clipId);
}

function findTrackColor(trackId: string): string | undefined {
    return trackStore.value?.tracks.find((track) => track.id === trackId)?.color;
}

function seedProject(): void {
    setTrackStoreState({
        ...defaultTrackState,
        tracks: [
            createTrack({ id: MIDI_TRACK_ID, name: 'Keys', kind: 'midi', withoutDefaultDevice: true }),
            createTrack({ id: AUDIO_TRACK_ID, name: 'Guitar', kind: 'audio', withoutDefaultDevice: true }),
        ],
    });
    addClip({ id: CLIP_1, trackId: MIDI_TRACK_ID, startBeat: 0, endBeat: 4, name: 'Part A', type: 'midi' });
    addClip({ id: CLIP_2, trackId: MIDI_TRACK_ID, startBeat: 4, endBeat: 8, name: 'Part B', type: 'midi' });
    addClip({
        id: AUDIO_CLIP_A,
        trackId: AUDIO_TRACK_ID,
        startBeat: 0,
        endBeat: 4,
        name: 'Audio A',
        type: 'audio',
        audioBufferId: 'buf-a',
    });
    addClip({
        id: AUDIO_CLIP_B,
        trackId: AUDIO_TRACK_ID,
        startBeat: 4,
        endBeat: 8,
        name: 'Audio B',
        type: 'audio',
        audioBufferId: 'buf-b',
    });
    midiStore.set({
        probabilitySeed: 1,
        notesByClipId: {
            [CLIP_1]: [{ id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 100, channel: 0 }],
            [CLIP_2]: [{ id: 'n2', pitch: 64, startBeat: 0, duration: 1, velocity: 90, channel: 0 }],
        },
        ccByClipId: {},
        pitchBendByClipId: {},
    });
    const clipLane = {
        ...createAutomationLane(MIDI_TRACK_ID, 'gain', 'Clip gain', 0, 2),
        id: 'lane-clip-1',
        clipId: CLIP_1,
        points: [{ id: 'pt-1', beat: 1, value: 0.7, curve: 'linear' as const, tension: 0 }],
    };
    automationStore.set({ lanes: [clipLane] });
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

function setCanonicalAudioOffset(clipId: string, audioOffsetSeconds: number): void {
    const current = trackStore.value;
    if (!current) {
        throw new Error('Expected track store state');
    }
    setTrackStoreState({
        ...current,
        tracks: current.tracks.map((track) => ({
            ...track,
            clips: track.clips.map((clip) => (clip.id === clipId ? { ...clip, audioOffsetSeconds } : clip)),
        })),
    });
    flushAutomergeStorageWrites();
}

async function seedEarlierSentinelEdit(): Promise<string | undefined> {
    const before = findTrackColor(MIDI_TRACK_ID);
    await executeAppAction({ type: 'setTrackColor', payload: { trackId: MIDI_TRACK_ID, color: '#ff5500' } });
    return before;
}

describe('arrangement clip-editing session replay contracts (#8312 slice 2)', () => {
    beforeEach(() => {
        setNotificationEventBus(createEventBus<NotificationEvents>());
        fillActionDispatchRegisteredPorts();
        fillAudioEngineToken();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('t5-8312 clip editing replay');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        clearUndoHistory();
        registerProduction();
        transportStore.set({ ...defaultTransportState, tempo: TEMPO });
        seedProject();
    });

    afterEach(() => {
        clearHandlerRegistry();
        clearUndoHistory();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        transportStore.set(defaultTransportState);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        setTrackStoreState(defaultTrackState);
        automationStore.set({ lanes: [] });
        gainEnvelopeStore.set({ envelopes: {} });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        vi.unstubAllGlobals();
    });

    it('registers all five internal clip-editing replay types as required and leaves discardDuplicatedClip optional', () => {
        expect(internalReplayOwnerValidationByActionType.restoreClipGlueState).toBe('required');
        expect(internalReplayOwnerValidationByActionType.restoreCrossfadeClips).toBe('required');
        expect(internalReplayOwnerValidationByActionType.restoreClipLoop).toBe('required');
        expect(internalReplayOwnerValidationByActionType.restoreClipLoopLength).toBe('required');
        expect(internalReplayOwnerValidationByActionType.restoreClipStretchState).toBe('required');
        expect(internalReplayOwnerValidationByActionType.discardDuplicatedClip).toBe('optional');
    });

    it('replays glueClips with MIDI notes, gain envelope satellite, and clip automation across reload', async () => {
        const sentinelColor = await seedEarlierSentinelEdit();
        gainEnvelopeStore.set({
            envelopes: {
                [CLIP_1]: {
                    clipId: CLIP_1,
                    enabled: true,
                    points: [{ id: 'ge-1', beatOffset: 1, gainDb: -3 }],
                },
            },
        });
        flushAutomergeStorageWrites();
        await executeAppAction({ type: 'glueClips', payload: { clipIds: [CLIP_1, CLIP_2] } });
        const gluedId = trackStore.value?.tracks.find((t) => t.id === MIDI_TRACK_ID)?.clips[0]?.id;
        if (!gluedId) {
            throw new Error('Expected glued clip id');
        }
        expect(automationStore.value?.lanes[0]?.clipId).toBe(gluedId);
        expect(gainEnvelopeStore.value?.envelopes[gluedId]?.points[0]?.gainDb).toBe(-3);
        expect(midiStore.value?.notesByClipId[gluedId]?.map((n) => n.id)).toEqual(['n1', 'n2']);

        reloadSavedProject();
        expect(liveTypes('past')).toEqual(['setTrackColor', 'glueClips']);

        expect((await undo()).headConsumed).toBe(true);
        expect(trackStore.value?.tracks.find((t) => t.id === MIDI_TRACK_ID)?.clips.map((c) => c.id)).toEqual([
            CLIP_1,
            CLIP_2,
        ]);
        expect(automationStore.value?.lanes[0]?.clipId).toBe(CLIP_1);
        expect(gainEnvelopeStore.value?.envelopes[CLIP_1]?.points[0]?.gainDb).toBe(-3);
        expect(gainEnvelopeStore.value?.envelopes[gluedId]).toBeUndefined();
        expect(midiStore.value?.notesByClipId[CLIP_1]?.map((n) => n.id)).toEqual(['n1']);
        expect(midiStore.value?.notesByClipId[CLIP_2]?.map((n) => n.id)).toEqual(['n2']);

        reloadSavedProject();
        expect(liveTypes('future')).toEqual(['glueClips']);
        await redo();
        expect(trackStore.value?.tracks.find((t) => t.id === MIDI_TRACK_ID)?.clips.map((c) => c.id)).toEqual([gluedId]);
        expect(automationStore.value?.lanes[0]?.clipId).toBe(gluedId);
        expect(gainEnvelopeStore.value?.envelopes[gluedId]?.points[0]?.gainDb).toBe(-3);
        expect(midiStore.value?.notesByClipId[gluedId]?.map((n) => n.id)).toEqual(['n1', 'n2']);

        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrackColor(MIDI_TRACK_ID)).toBe(sentinelColor);
    });

    it('replays crossfadeClips for canonical and beat-only audio clips with exact offset and fade restoration', async () => {
        const sentinelColor = await seedEarlierSentinelEdit();
        setCanonicalAudioOffset(AUDIO_CLIP_B, 1.5);
        await executeAppAction({ type: 'crossfadeClips', payload: { clipAId: AUDIO_CLIP_A, clipBId: AUDIO_CLIP_B } });
        expect(findClip(AUDIO_CLIP_A)?.endBeat).toBe(4.25);
        expect(findClip(AUDIO_CLIP_B)?.startBeat).toBe(3.75);
        expect(findClip(AUDIO_CLIP_B)?.audioOffsetSeconds).toBe(1.375);

        reloadSavedProject();
        expect((await undo()).headConsumed).toBe(true);
        expect(findClip(AUDIO_CLIP_A)?.endBeat).toBe(4);
        expect(findClip(AUDIO_CLIP_A)?.fadeOutBeats).toBe(0);
        expect(findClip(AUDIO_CLIP_B)?.startBeat).toBe(4);
        expect(findClip(AUDIO_CLIP_B)?.fadeInBeats).toBe(0);
        expect(findClip(AUDIO_CLIP_B)?.audioOffsetSeconds).toBe(1.5);

        reloadSavedProject();
        expect(liveTypes('future')).toEqual(['crossfadeClips']);
        await redo();
        expect(findClip(AUDIO_CLIP_A)?.endBeat).toBe(4.25);
        expect(findClip(AUDIO_CLIP_B)?.audioOffsetSeconds).toBe(1.375);

        addClip({
            id: 'beat-a',
            trackId: AUDIO_TRACK_ID,
            startBeat: 12,
            endBeat: 16,
            name: 'Beat A',
            type: 'audio',
            audioBufferId: 'buf-c',
        });
        addClip({
            id: 'beat-b',
            trackId: AUDIO_TRACK_ID,
            startBeat: 16,
            endBeat: 20,
            name: 'Beat B',
            type: 'audio',
            audioBufferId: 'buf-d',
        });
        flushAutomergeStorageWrites();
        await executeAppAction({
            type: 'crossfadeClips',
            payload: { clipAId: 'beat-a', clipBId: 'beat-b', durationBeats: 1 },
        });
        reloadSavedProject();
        expect((await undo()).headConsumed).toBe(true);
        expect(findClip('beat-a')?.endBeat).toBe(16);
        expect(findClip('beat-a')?.fadeOutBeats).toBe(0);
        await redo();
        expect(findClip('beat-a')?.endBeat).toBe(16.5);
        expect(findClip('beat-b')?.startBeat).toBe(16);
        expect(findClip('beat-a')?.fadeOutBeats).toBe(0.5);
        expect(findClip('beat-b')?.fadeInBeats).toBe(0.5);

        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrackColor(MIDI_TRACK_ID)).toBe(sentinelColor);
    });

    it('replays setClipLoop and setClipLoopLength across reload preserving anchors and future stack', async () => {
        const sentinelColor = await seedEarlierSentinelEdit();
        await executeAppAction({ type: 'setClipLoop', payload: { clipId: CLIP_1, enabled: true } });
        const mintedAnchor = findClip(CLIP_1)?.loopOriginBeat;
        expect(mintedAnchor).toBe(0);

        reloadSavedProject();
        expect((await undo()).headConsumed).toBe(true);
        expect(findClip(CLIP_1)?.loopEnabled).toBeUndefined();
        expect(findClip(CLIP_1)?.loopLength).toBeUndefined();
        expect(Object.hasOwn(findClip(CLIP_1) ?? {}, 'loopOriginBeat')).toBe(false);

        reloadSavedProject();
        expect(liveTypes('future')).toEqual(['setClipLoop']);
        await redo();
        expect(findClip(CLIP_1)?.loopEnabled).toBe(true);
        expect(findClip(CLIP_1)?.loopOriginBeat).toBe(mintedAnchor);
        expect(findClip(CLIP_1)?.loopLength).toBe(4);

        await executeAppAction({ type: 'setClipLoop', payload: { clipId: CLIP_1, enabled: false } });
        reloadSavedProject();
        expect((await undo()).headConsumed).toBe(true);
        expect(findClip(CLIP_1)?.loopEnabled).toBe(true);
        expect(findClip(CLIP_1)?.loopOriginBeat).toBe(mintedAnchor);
        await redo();
        expect(findClip(CLIP_1)?.loopEnabled).toBe(false);

        await executeAppAction({ type: 'setClipLoopLength', payload: { clipId: CLIP_1, loopLength: 2 } });
        await executeAppAction({ type: 'setClipLoopLength', payload: { clipId: CLIP_1, loopLength: 1 } });
        reloadSavedProject();
        expect((await undo()).headConsumed).toBe(true);
        expect(findClip(CLIP_1)?.loopLength).toBe(2);
        await redo();
        expect(findClip(CLIP_1)?.loopLength).toBe(1);

        // The enable stored loopLength 4 (#8996); undoing the length edits and
        // the disable restores it, and only undoing the enable removes it.
        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(findClip(CLIP_1)?.loopLength).toBe(4);
        expect((await undo()).headConsumed).toBe(true);
        expect(findClip(CLIP_1)?.loopLength).toBe(4);
        expect((await undo()).headConsumed).toBe(true);
        expect(findClip(CLIP_1)?.loopLength).toBeUndefined();
        expect(findClip(CLIP_1)?.loopEnabled).toBeUndefined();
        expect(Object.hasOwn(findClip(CLIP_1) ?? {}, 'loopOriginBeat')).toBe(false);
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrackColor(MIDI_TRACK_ID)).toBe(sentinelColor);
    });

    it('replays stretch mode, repitch and timestretch ratio, and fitClipToBeats individually across reload', async () => {
        const sentinelColor = await seedEarlierSentinelEdit();
        await executeAppAction({ type: 'setClipStretchMode', payload: { clipId: CLIP_1, mode: 'repitch' } });
        await executeAppAction({ type: 'setClipStretchRatio', payload: { clipId: CLIP_1, ratio: 10 } });
        expect(findClip(CLIP_1)?.stretchRatio).toBe(4);
        expect(findClip(CLIP_1)?.endBeat).toBe(1);

        reloadSavedProject();
        expect((await undo()).headConsumed).toBe(true);
        expect(findClip(CLIP_1)?.stretchRatio).toBeUndefined();
        expect(findClip(CLIP_1)?.endBeat).toBe(4);
        reloadSavedProject();
        expect(liveTypes('future')).toEqual(['setClipStretchRatio']);
        await redo();
        expect(findClip(CLIP_1)?.stretchRatio).toBe(4);
        expect(findClip(CLIP_1)?.endBeat).toBe(1);

        await executeAppAction({ type: 'setClipStretchMode', payload: { clipId: CLIP_1, mode: 'timestretch' } });
        await executeAppAction({ type: 'setClipStretchRatio', payload: { clipId: CLIP_1, ratio: 2 } });
        expect(findClip(CLIP_1)?.endBeat).toBe(1);
        reloadSavedProject();
        expect((await undo()).headConsumed).toBe(true);
        expect(findClip(CLIP_1)?.stretchRatio).toBe(4);
        await redo();
        expect(findClip(CLIP_1)?.stretchRatio).toBe(2);
        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(findClip(CLIP_1)?.stretchMode).toBe('repitch');

        await executeAppAction({ type: 'fitClipToBeats', payload: { clipId: CLIP_2, targetBeats: 8 } });
        await executeAppAction({ type: 'setClipStretchMode', payload: { clipId: AUDIO_CLIP_A, mode: 'timestretch' } });
        await executeAppAction({ type: 'setClipStretchMode', payload: { clipId: AUDIO_CLIP_A, mode: 'off' } });
        await executeAppAction({ type: 'fitClipToBeats', payload: { clipId: AUDIO_CLIP_A, targetBeats: 8 } });
        reloadSavedProject();
        expect((await undo()).headConsumed).toBe(true);
        expect(findClip(AUDIO_CLIP_A)?.stretchMode).toBe('off');
        expect(findClip(AUDIO_CLIP_A)?.endBeat).toBe(4);
        await redo();
        expect(findClip(AUDIO_CLIP_A)?.stretchMode).toBe('repitch');
        expect(findClip(AUDIO_CLIP_A)?.endBeat).toBe(8);

        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(findClip(CLIP_2)?.endBeat).toBe(8);
        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrackColor(MIDI_TRACK_ID)).toBe(sentinelColor);
    });

    it('replays duplicateClip and duplicateClipToNextBar without caller targetClipId including cloned notes and lanes', async () => {
        const sentinelColor = await seedEarlierSentinelEdit();
        const midiClips = () => trackStore.value?.tracks.find((t) => t.id === MIDI_TRACK_ID)?.clips ?? [];
        const beforeIds = new Set(midiClips().map((c) => c.id));

        await executeAppAction({ type: 'duplicateClip', payload: { clipId: CLIP_1 } });
        const dupId = midiClips().find((c) => !beforeIds.has(c.id))?.id;
        if (!dupId) {
            throw new Error('Expected duplicateClip to materialize a targetClipId');
        }
        expect(automationStore.value?.lanes.some((lane) => lane.clipId === dupId)).toBe(true);
        expect(midiStore.value?.notesByClipId[dupId]?.map((n) => n.pitch)).toEqual([60]);
        beforeIds.add(dupId);

        await executeAppAction({ type: 'duplicateClipToNextBar', payload: { clipId: CLIP_2 } });
        const dupBarId = midiClips().find((c) => !beforeIds.has(c.id))?.id;
        if (!dupBarId) {
            throw new Error('Expected duplicateClipToNextBar to materialize a targetClipId');
        }

        reloadSavedProject();
        expect(liveTypes('past')).toEqual(['setTrackColor', 'duplicateClip', 'duplicateClipToNextBar']);
        expect((await undo()).headConsumed).toBe(true);
        expect(findClip(dupBarId)).toBeUndefined();
        reloadSavedProject();
        expect(liveTypes('future')).toEqual(['duplicateClipToNextBar']);
        await redo();
        expect(findClip(dupBarId)).toBeDefined();

        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(findClip(dupId)).toBeUndefined();
        expect(automationStore.value?.lanes.some((lane) => lane.clipId === dupId)).toBe(false);
        await redo();
        expect(findClip(dupId)).toBeDefined();
        expect(automationStore.value?.lanes.some((lane) => lane.clipId === dupId)).toBe(true);
        expect(midiStore.value?.notesByClipId[dupId]?.map((n) => n.pitch)).toEqual([60]);

        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrackColor(MIDI_TRACK_ID)).toBe(sentinelColor);
    });
});
