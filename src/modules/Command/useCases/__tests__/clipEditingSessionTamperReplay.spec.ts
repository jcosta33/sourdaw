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
import { defaultTrackState } from '#/modules/Arrangement/stores';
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

import { clearHandlerRegistry } from '../../stores/handlerRegistry';
import { undoStore } from '../../stores/undoStore';
import { clearUndoHistory } from '../clearUndoHistory';
import { executeAppAction } from '../executeAppAction';
import { reconcileSessionUndoForProject } from '../reconcileSessionUndoForProject';
import { registerProductionCommandHandlers } from '../registerProductionCommandHandlers';
import { stampSessionUndoWitness } from '../stampSessionUndoWitness';
import { validateVersionedCommandArguments } from '../versionedCommandArgumentKeys';

const UNDO_SESSION_KEY = 'sourdaw-undo-session';
const PROJECT_ID = 't5-8312-clip-editing-tamper';
const MIDI_TRACK_ID = 'track-midi';
const AUDIO_TRACK_ID = 'track-audio';
const CLIP_1 = 'clip-1';
const CLIP_2 = 'clip-2';
const AUDIO_CLIP_A = 'audio-clip-a';
const AUDIO_CLIP_B = 'audio-clip-b';

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

type SavedEntry = Record<string, unknown>;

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

function livePastTypes(): string[] {
    return (undoStore.value?.past ?? []).map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind));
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
    automationStore.set({
        lanes: [
            {
                ...createAutomationLane(MIDI_TRACK_ID, 'gain', 'Clip gain', 0, 2),
                id: 'lane-clip-1',
                clipId: CLIP_1,
                points: [{ id: 'pt-1', beat: 1, value: 0.7, curve: 'linear' as const, tension: 0 }],
            },
        ],
    });
    flushAutomergeStorageWrites();
    reconcile();
}

function reloadWithTamperedLastEntry(expectedType: string, mutate: (entry: SavedEntry) => SavedEntry): SavedEntry {
    flushAutomergeStorageWrites();
    stampSessionUndoWitness();
    const raw = JSON.parse(sessionStorage.getItem(UNDO_SESSION_KEY) ?? 'null') as unknown;
    if (!isRecord(raw) || !Array.isArray(raw.past) || raw.past.length === 0) {
        throw new Error('Expected saved undo past stack');
    }
    const lastIndex = raw.past.length - 1;
    const original = raw.past[lastIndex];
    if (!isRecord(original) || !isRecord(original.action) || original.action.type !== expectedType) {
        throw new Error(`Expected last saved undo entry to be ${expectedType}`);
    }
    const tampered = mutate(original);
    sessionStorage.setItem(
        UNDO_SESSION_KEY,
        JSON.stringify({ ...raw, past: [...raw.past.slice(0, lastIndex), tampered] })
    );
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
    return tampered;
}

function assertNeutralSchemaAcceptsEntry(entry: SavedEntry): void {
    const actionFields: Array<unknown> = [entry.action];
    if (entry.inverseAction !== null && entry.inverseAction !== undefined) {
        actionFields.push(entry.inverseAction);
    }
    if (entry.redoAction !== undefined) {
        actionFields.push(entry.redoAction);
    }
    for (const candidate of actionFields) {
        if (!isRecord(candidate) || typeof candidate.type !== 'string') {
            throw new Error('Expected entry action with string type');
        }
        expect(validateVersionedCommandArguments(candidate.type, candidate.payload)).toBe(true);
    }
}

describe('clip-editing reload tamper rejection passes neutral schema and fails owner validator', () => {
    beforeEach(() => {
        setNotificationEventBus(createEventBus<NotificationEvents>());
        fillActionDispatchRegisteredPorts();
        fillAudioEngineToken();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('t5-8312 clip editing tamper');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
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
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        setTrackStoreState(defaultTrackState);
        automationStore.set({ lanes: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        vi.unstubAllGlobals();
    });

    it('drops glueClips when migratedAbsoluteNoteClipIds is tampered while neutral schema still accepts it', async () => {
        await executeAppAction({ type: 'glueClips', payload: { clipIds: [CLIP_1, CLIP_2] } });
        const tampered = reloadWithTamperedLastEntry('glueClips', (entry) => {
            const inverse = isRecord(entry.inverseAction) ? entry.inverseAction : {};
            const payload = isRecord(inverse.payload) ? inverse.payload : {};
            const expected = isRecord(payload.expected) ? payload.expected : {};
            const midi = isRecord(expected.midi) ? expected.midi : {};
            return {
                ...entry,
                inverseAction: {
                    ...inverse,
                    payload: {
                        ...payload,
                        expected: {
                            ...expected,
                            midi: { ...midi, migratedAbsoluteNoteClipIds: { present: true, value: [CLIP_1] } },
                        },
                    },
                },
            };
        });
        assertNeutralSchemaAcceptsEntry(tampered);
        expect(livePastTypes()).not.toContain('glueClips');
    });

    it('drops tampered entries for crossfade, loop, stretch, and duplicate commands while neutral schema accepts them', async () => {
        const cases: Array<{
            type: string;
            run: () => Promise<unknown>;
            mutate: (entry: SavedEntry) => SavedEntry;
        }> = [
            {
                type: 'crossfadeClips',
                run: () =>
                    executeAppAction({
                        type: 'crossfadeClips',
                        payload: { clipAId: AUDIO_CLIP_A, clipBId: AUDIO_CLIP_B },
                    }),
                mutate: (entry) => ({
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
                mutate: (entry) => {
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
                mutate: (entry) => ({
                    ...entry,
                    action: { type: 'setClipLoopLength', payload: { clipId: CLIP_1, loopLength: 3 } },
                }),
            },
            {
                type: 'setClipStretchMode',
                run: () =>
                    executeAppAction({ type: 'setClipStretchMode', payload: { clipId: CLIP_1, mode: 'timestretch' } }),
                mutate: (entry) => ({
                    ...entry,
                    action: { type: 'setClipStretchMode', payload: { clipId: CLIP_1, mode: 'repitch' } },
                }),
            },
            {
                type: 'setClipStretchRatio',
                run: () => executeAppAction({ type: 'setClipStretchRatio', payload: { clipId: CLIP_1, ratio: 2 } }),
                mutate: (entry) => ({
                    ...entry,
                    action: { type: 'setClipStretchRatio', payload: { clipId: CLIP_1, ratio: 3 } },
                }),
            },
            {
                type: 'fitClipToBeats',
                run: () => executeAppAction({ type: 'fitClipToBeats', payload: { clipId: CLIP_2, targetBeats: 8 } }),
                mutate: (entry) => ({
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
                mutate: (entry) => ({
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
                mutate: (entry) => ({
                    ...entry,
                    inverseAction: { type: 'discardDuplicatedClip', payload: { clipId: 'clip-dup-bar-tamper' } },
                }),
            },
        ];

        for (const item of cases) {
            await item.run();
            const tampered = reloadWithTamperedLastEntry(item.type, item.mutate);
            assertNeutralSchemaAcceptsEntry(tampered);
            expect(livePastTypes()).not.toContain(item.type);
        }
    });
});
