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
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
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
import { isRecord } from '#/utils/structuralEquality';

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

function reloadSavedProject(rewrite?: (saved: unknown) => unknown): void {
    flushAutomergeStorageWrites();
    stampSessionUndoWitness();
    if (rewrite) {
        const raw = sessionStorage.getItem(UNDO_SESSION_KEY);
        if (raw) {
            sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(rewrite(JSON.parse(raw))));
        }
    }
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

function rewriteLastPastEntry(
    saved: unknown,
    mutate: (entry: Record<string, unknown>) => Record<string, unknown>
): unknown {
    if (!isRecord(saved) || !Array.isArray(saved.past)) {
        return saved;
    }
    const lastIndex = saved.past.length - 1;
    return {
        ...saved,
        past: saved.past.map((entry, index) => (index === lastIndex && isRecord(entry) ? mutate(entry) : entry)),
    };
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

    it('replays glueClips with MIDI notes and clip-scoped automation lane across reload and rejects tampering', async () => {
        const sentinelColor = await seedEarlierSentinelEdit();
        await executeAppAction({ type: 'glueClips', payload: { clipIds: [CLIP_1, CLIP_2] } });
        const glued = trackStore.value?.tracks.find((t) => t.id === MIDI_TRACK_ID)?.clips;
        expect(glued).toHaveLength(1);
        const gluedId = glued?.[0]?.id;
        expect(gluedId).toBeDefined();
        expect(automationStore.value?.lanes[0]?.clipId).toBe(gluedId);

        reloadSavedProject();
        expect(liveTypes('past')).toEqual(['setTrackColor', 'glueClips']);

        expect((await undo()).headConsumed).toBe(true);
        expect(trackStore.value?.tracks.find((t) => t.id === MIDI_TRACK_ID)?.clips.map((c) => c.id)).toEqual([
            CLIP_1,
            CLIP_2,
        ]);
        expect(automationStore.value?.lanes[0]?.clipId).toBe(CLIP_1);

        await redo();
        expect(trackStore.value?.tracks.find((t) => t.id === MIDI_TRACK_ID)?.clips.map((c) => c.id)).toEqual([gluedId]);
        expect(automationStore.value?.lanes[0]?.clipId).toBe(gluedId);

        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrackColor(MIDI_TRACK_ID)).toBe(sentinelColor);

        await executeAppAction({ type: 'glueClips', payload: { clipIds: [CLIP_1, CLIP_2] } });
        reloadSavedProject((saved) =>
            rewriteLastPastEntry(saved, (entry) => ({
                ...entry,
                inverseAction: {
                    type: 'restoreClipGlueState',
                    payload: { expected: {}, replacement: {} },
                },
            }))
        );
        expect(liveTypes('past')).not.toContain('glueClips');
    });

    it('replays crossfadeClips for beat-only and canonical audio clips with default and explicit duration', async () => {
        const sentinelColor = await seedEarlierSentinelEdit();
        setCanonicalAudioOffset(AUDIO_CLIP_B, 1.5);
        await executeAppAction({
            type: 'crossfadeClips',
            payload: { clipAId: AUDIO_CLIP_A, clipBId: AUDIO_CLIP_B },
        });
        expect(findClip(AUDIO_CLIP_A)?.endBeat).toBe(4.25);
        expect(findClip(AUDIO_CLIP_B)?.startBeat).toBe(3.75);
        const crossfadedOffset = findClip(AUDIO_CLIP_B)?.audioOffsetSeconds;
        expect(crossfadedOffset).toBeDefined();

        reloadSavedProject();
        expect(liveTypes('past')).toEqual(['setTrackColor', 'crossfadeClips']);
        expect((await undo()).headConsumed).toBe(true);
        expect(findClip(AUDIO_CLIP_A)?.endBeat).toBe(4);
        expect(findClip(AUDIO_CLIP_B)?.startBeat).toBe(4);
        expect(findClip(AUDIO_CLIP_B)?.audioOffsetSeconds).toBe(1.5);
        await redo();
        expect(findClip(AUDIO_CLIP_A)?.endBeat).toBe(4.25);
        expect(findClip(AUDIO_CLIP_B)?.audioOffsetSeconds).toBe(crossfadedOffset);

        const beatOnlyA = 'audio-beat-a';
        const beatOnlyB = 'audio-beat-b';
        addClip({
            id: beatOnlyA,
            trackId: AUDIO_TRACK_ID,
            startBeat: 12,
            endBeat: 16,
            name: 'Beat A',
            type: 'audio',
            audioBufferId: 'buf-c',
        });
        addClip({
            id: beatOnlyB,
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
            payload: { clipAId: beatOnlyA, clipBId: beatOnlyB, durationBeats: 1 },
        });
        reloadSavedProject();
        expect(liveTypes('past')).toEqual(['setTrackColor', 'crossfadeClips', 'crossfadeClips']);
        expect((await undo()).headConsumed).toBe(true);
        expect(findClip(beatOnlyA)?.endBeat).toBe(16);
        expect(findClip(beatOnlyB)?.startBeat).toBe(16);
        await redo();
        expect(findClip(beatOnlyA)?.endBeat).toBe(16.5);
        expect(findClip(beatOnlyB)?.startBeat).toBe(16);
        expect(findClip(beatOnlyA)?.fadeOutBeats).toBe(0.5);
        expect(findClip(beatOnlyB)?.fadeInBeats).toBe(0.5);

        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrackColor(MIDI_TRACK_ID)).toBe(sentinelColor);
    });

    it('replays setClipLoop preserving absent and existing loopOriginBeat anchors across reload', async () => {
        const sentinelColor = await seedEarlierSentinelEdit();
        expect(findClip(CLIP_1)?.loopOriginBeat).toBeUndefined();

        await executeAppAction({ type: 'setClipLoop', payload: { clipId: CLIP_1, enabled: true } });
        const mintedAnchor = findClip(CLIP_1)?.loopOriginBeat;
        expect(mintedAnchor).toBe(0);

        reloadSavedProject();
        expect(liveTypes('past')).toEqual(['setTrackColor', 'setClipLoop']);
        expect((await undo()).headConsumed).toBe(true);
        expect(findClip(CLIP_1)?.loopEnabled).toBeUndefined();
        expect(Object.hasOwn(findClip(CLIP_1) ?? {}, 'loopOriginBeat')).toBe(false);

        await redo();
        expect(findClip(CLIP_1)?.loopEnabled).toBe(true);

        await executeAppAction({ type: 'setClipLoop', payload: { clipId: CLIP_1, enabled: false } });
        reloadSavedProject();
        expect(liveTypes('past')).toEqual(['setTrackColor', 'setClipLoop', 'setClipLoop']);
        expect((await undo()).headConsumed).toBe(true);
        expect(findClip(CLIP_1)?.loopEnabled).toBe(true);
        expect(findClip(CLIP_1)?.loopOriginBeat).toBe(mintedAnchor);

        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrackColor(MIDI_TRACK_ID)).toBe(sentinelColor);
    });

    it('replays setClipLoopLength from unset and existing length across reload', async () => {
        const sentinelColor = await seedEarlierSentinelEdit();
        await executeAppAction({ type: 'setClipLoopLength', payload: { clipId: CLIP_1, loopLength: 2 } });
        reloadSavedProject();
        expect(liveTypes('past')).toEqual(['setTrackColor', 'setClipLoopLength']);
        expect((await undo()).headConsumed).toBe(true);
        expect(findClip(CLIP_1)?.loopLength).toBeUndefined();
        await redo();
        expect(findClip(CLIP_1)?.loopLength).toBe(2);

        await executeAppAction({ type: 'setClipLoopLength', payload: { clipId: CLIP_1, loopLength: 1 } });
        reloadSavedProject();
        expect((await undo()).headConsumed).toBe(true);
        expect(findClip(CLIP_1)?.loopLength).toBe(2);
        await redo();
        expect(findClip(CLIP_1)?.loopLength).toBe(1);

        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrackColor(MIDI_TRACK_ID)).toBe(sentinelColor);
    });

    it('replays setClipStretchMode, setClipStretchRatio (repitch + clamp), and fitClipToBeats across reload', async () => {
        const sentinelColor = await seedEarlierSentinelEdit();
        await executeAppAction({ type: 'setClipStretchMode', payload: { clipId: CLIP_1, mode: 'repitch' } });
        await executeAppAction({ type: 'setClipStretchRatio', payload: { clipId: CLIP_1, ratio: 10 } });
        expect(findClip(CLIP_1)?.stretchRatio).toBe(4);
        expect(findClip(CLIP_1)?.endBeat).toBe(1);

        reloadSavedProject();
        expect(liveTypes('past')).toEqual(['setTrackColor', 'setClipStretchMode', 'setClipStretchRatio']);
        expect((await undo()).headConsumed).toBe(true);
        expect(findClip(CLIP_1)?.stretchRatio).toBeUndefined();
        expect(findClip(CLIP_1)?.endBeat).toBe(4);
        await redo();
        expect(findClip(CLIP_1)?.stretchRatio).toBe(4);
        expect(findClip(CLIP_1)?.endBeat).toBe(1);

        await executeAppAction({ type: 'fitClipToBeats', payload: { clipId: CLIP_2, targetBeats: 8 } });
        expect(findClip(CLIP_2)?.stretchMode).toBeUndefined();
        expect(findClip(CLIP_2)?.endBeat).toBe(12);
        await executeAppAction({ type: 'setClipStretchMode', payload: { clipId: AUDIO_CLIP_A, mode: 'timestretch' } });
        await executeAppAction({ type: 'setClipStretchMode', payload: { clipId: AUDIO_CLIP_A, mode: 'off' } });
        expect(findClip(AUDIO_CLIP_A)?.stretchMode).toBe('off');
        await executeAppAction({ type: 'fitClipToBeats', payload: { clipId: AUDIO_CLIP_A, targetBeats: 8 } });
        expect(findClip(AUDIO_CLIP_A)?.stretchMode).toBe('repitch');
        expect(findClip(AUDIO_CLIP_A)?.endBeat).toBe(8);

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
        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrackColor(MIDI_TRACK_ID)).toBe(sentinelColor);
    });

    it('replays duplicateClip and duplicateClipToNextBar without caller-supplied targetClipId across reload', async () => {
        const sentinelColor = await seedEarlierSentinelEdit();
        const midiTrackClips = () => trackStore.value?.tracks.find((t) => t.id === MIDI_TRACK_ID)?.clips ?? [];
        const beforeIds = new Set(midiTrackClips().map((c) => c.id));

        await executeAppAction({ type: 'duplicateClip', payload: { clipId: CLIP_1 } });
        const dupId = midiTrackClips().find((c) => !beforeIds.has(c.id))?.id;
        if (!dupId) {
            throw new Error('Expected duplicateClip to materialize a targetClipId');
        }
        expect(automationStore.value?.lanes.some((lane) => lane.clipId === dupId)).toBe(true);
        beforeIds.add(dupId);

        await executeAppAction({ type: 'duplicateClipToNextBar', payload: { clipId: CLIP_2 } });
        const dupBarId = midiTrackClips().find((c) => !beforeIds.has(c.id))?.id;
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
        await redo();
        expect(findClip(dupId)).toBeDefined();

        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrackColor(MIDI_TRACK_ID)).toBe(sentinelColor);
    });

    it('drops tampered entries for every remaining clip-editing family on reload', async () => {
        const tamperCases = [
            {
                type: 'crossfadeClips',
                run: () =>
                    executeAppAction({
                        type: 'crossfadeClips',
                        payload: { clipAId: AUDIO_CLIP_A, clipBId: AUDIO_CLIP_B },
                    }),
                mutate: (entry: Record<string, unknown>) => ({
                    ...entry,
                    action: {
                        type: 'crossfadeClips',
                        payload: { clipAId: AUDIO_CLIP_A, clipBId: AUDIO_CLIP_B, durationBeats: 2 },
                    },
                }),
            },
            {
                type: 'setClipLoop',
                run: () => executeAppAction({ type: 'setClipLoop', payload: { clipId: CLIP_1, enabled: true } }),
                mutate: (entry: Record<string, unknown>) => {
                    const inverse = isRecord(entry.inverseAction) ? entry.inverseAction : {};
                    const payload = isRecord(inverse.payload) ? inverse.payload : {};
                    const replacement: Record<string, unknown> = {};
                    if (isRecord(payload.replacement)) {
                        for (const [key, value] of Object.entries(payload.replacement)) {
                            if (key !== 'loopOriginBeat') {
                                replacement[key] = value;
                            }
                        }
                    }
                    return { ...entry, inverseAction: { ...inverse, payload: { ...payload, replacement } } };
                },
            },
            {
                type: 'setClipLoopLength',
                run: () => executeAppAction({ type: 'setClipLoopLength', payload: { clipId: CLIP_1, loopLength: 2 } }),
                mutate: (entry: Record<string, unknown>) => ({
                    ...entry,
                    action: { type: 'setClipLoopLength', payload: { clipId: CLIP_1, loopLength: 3 } },
                }),
            },
            {
                type: 'setClipStretchMode',
                run: () =>
                    executeAppAction({ type: 'setClipStretchMode', payload: { clipId: CLIP_1, mode: 'timestretch' } }),
                mutate: (entry: Record<string, unknown>) => ({
                    ...entry,
                    action: { type: 'setClipStretchMode', payload: { clipId: CLIP_1, mode: 'repitch' } },
                }),
            },
            {
                type: 'setClipStretchRatio',
                run: () => executeAppAction({ type: 'setClipStretchRatio', payload: { clipId: CLIP_1, ratio: 2 } }),
                mutate: (entry: Record<string, unknown>) => ({
                    ...entry,
                    action: { type: 'setClipStretchRatio', payload: { clipId: CLIP_1, ratio: 3 } },
                }),
            },
            {
                type: 'fitClipToBeats',
                run: () => executeAppAction({ type: 'fitClipToBeats', payload: { clipId: CLIP_2, targetBeats: 8 } }),
                mutate: (entry: Record<string, unknown>) => ({
                    ...entry,
                    action: { type: 'fitClipToBeats', payload: { clipId: CLIP_2, targetBeats: 6 } },
                }),
            },
            {
                type: 'duplicateClip',
                run: () =>
                    executeAppAction({
                        type: 'duplicateClip',
                        payload: { clipId: CLIP_1, targetClipId: 'clip-dup-tamper' },
                    }),
                mutate: (entry: Record<string, unknown>) => ({
                    ...entry,
                    inverseAction: { type: 'discardDuplicatedClip', payload: { clipId: 'clip-dup-tamper' } },
                }),
            },
            {
                type: 'duplicateClipToNextBar',
                run: () =>
                    executeAppAction({
                        type: 'duplicateClipToNextBar',
                        payload: { clipId: CLIP_2, targetClipId: 'clip-dup-bar-tamper' },
                    }),
                mutate: (entry: Record<string, unknown>) => ({
                    ...entry,
                    inverseAction: { type: 'discardDuplicatedClip', payload: { clipId: 'clip-dup-bar-tamper' } },
                }),
            },
        ];

        for (const tamperCase of tamperCases) {
            await tamperCase.run();
            reloadSavedProject((saved) => rewriteLastPastEntry(saved, tamperCase.mutate));
            expect(liveTypes('past')).not.toContain(tamperCase.type);
        }
    });
});
