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
import { defaultMidiStoreState } from '#/modules/MIDI/stores';
import {
    getChordTrackHandlers,
    getMidiGrooveHandlers,
    getMidiNoteTransformHandlers,
    getWebMidiInputHandlers,
    setMidiStoreState,
} from '#/modules/MIDI/useCases';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { setSidechainRoutes } from '#/modules/Routing/useCases';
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
import { registerProductionCommandHandlers } from '../registerProductionCommandHandlers';
import { stampSessionUndoWitness } from '../stampSessionUndoWitness';
import { validateVersionedCommandArguments } from '../versionedCommandArgumentKeys';

const UNDO_SESSION_KEY = 'sourdaw-undo-session';
const PROJECT_ID = 't5-8312-track-lifecycle-stem-tamper';
const TRACK_TARGET = 'track-target';
const CLIP_TARGET = 'clip-target';

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

type ArrangementEvents = {
    'track.removed': TrackRemovedPayload;
    'track.selectionChanged': TrackSelectionChangedPayload;
};

type SavedEntry = Record<string, unknown>;

type TamperCase = {
    label: string;
    type: string;
    run: () => Promise<unknown>;
    mutate: (entry: SavedEntry) => SavedEntry;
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

function livePastTypes(): string[] {
    return (undoStore.value?.past ?? []).map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind));
}

function seedProject(): void {
    const clip = {
        id: CLIP_TARGET,
        trackId: TRACK_TARGET,
        name: 'Clip',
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
    const track = {
        ...createTrack({
            id: TRACK_TARGET,
            name: 'Synth',
            kind: 'midi',
            initialAlternativeId: 'alt-target',
            withoutDefaultDevice: true,
        }),
        clips: [clip],
        alternatives: [{ id: 'alt-target', name: 'Alternative 1', clips: [clip] }],
    };
    setTrackStoreState({ ...defaultTrackState, tracks: [track] });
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
        const ownerValidation =
            internalReplayOwnerValidationByActionType[
                candidate.type as keyof typeof internalReplayOwnerValidationByActionType
            ];
        if (ownerValidation === 'owner-only') {
            continue;
        }
        const payload = candidate.payload === undefined ? {} : candidate.payload;
        expect(validateVersionedCommandArguments(candidate.type, payload), candidate.type).toBe(true);
    }
}

function withPayloadField(
    entry: SavedEntry,
    field: 'action' | 'inverseAction' | 'redoAction',
    update: (payload: SavedEntry) => SavedEntry
): SavedEntry {
    const target = isRecord(entry[field]) ? entry[field] : {};
    const payload = isRecord(target.payload) ? target.payload : {};
    return { ...entry, [field]: { ...target, payload: update(payload) } };
}

const TAMPER_CASES: readonly TamperCase[] = [
    {
        label: 'removeTrack with mismatched expectedMuted guard',
        type: 'removeTrack',
        run: () => executeAppAction({ type: 'removeTrack', payload: { trackId: TRACK_TARGET, expectedMuted: false } }),
        mutate: (entry) => withPayloadField(entry, 'action', (payload) => ({ ...payload, expectedMuted: true })),
    },
    {
        label: 'removeTrack with spoofed batchRestoreTracks and unrelated routingPatches',
        type: 'removeTrack',
        run: () => executeAppAction({ type: 'removeTrack', payload: { trackId: TRACK_TARGET } }),
        mutate: (entry) =>
            withPayloadField(entry, 'inverseAction', (payload) => ({
                ...payload,
                batchRestoreTracks: [
                    { trackId: TRACK_TARGET, trackIndex: 0 },
                    { trackId: 'track-other', trackIndex: 1 },
                ],
                routingPatches: [
                    {
                        trackId: 'track-other',
                        expected: { outputId: TRACK_TARGET, sends: [] },
                        replacement: { outputId: 'master', sends: [] },
                    },
                ],
            })),
    },
    {
        label: 'restoreTrack owner-only payload with tampered trackName',
        type: 'removeTrack',
        run: () => executeAppAction({ type: 'removeTrack', payload: { trackId: TRACK_TARGET } }),
        mutate: (entry) =>
            withPayloadField(entry, 'inverseAction', (payload) => ({ ...payload, trackName: 'Tampered Name' })),
    },
    {
        label: 'duplicateTrack with tampered redo restoreTracks trackName',
        type: 'duplicateTrack',
        run: () =>
            executeAppAction({ type: 'duplicateTrack', payload: { trackId: TRACK_TARGET, targetTrackId: 'dup-1' } }),
        mutate: (entry) =>
            withPayloadField(entry, 'redoAction', (payload) => {
                const restores = Array.isArray(payload.restores) ? payload.restores : [];
                const first = isRecord(restores[0]) ? restores[0] : {};
                return { ...payload, restores: [{ ...first, trackName: 'Tampered' }] };
            }),
    },
    {
        label: 'duplicateTrack with tampered inverse guard midiByClipIdJson',
        type: 'duplicateTrack',
        run: () =>
            executeAppAction({ type: 'duplicateTrack', payload: { trackId: TRACK_TARGET, targetTrackId: 'dup-2' } }),
        mutate: (entry) =>
            withPayloadField(entry, 'inverseAction', (payload) => {
                const guard = isRecord(payload.generatedMidiStateGuard) ? payload.generatedMidiStateGuard : {};
                return { ...payload, generatedMidiStateGuard: { ...guard, midiByClipIdJson: '{}' } };
            }),
    },
    {
        label: 'importStemSet with mismatched redo projectTempo',
        type: 'importStemSet',
        run: () =>
            executeAppAction({
                type: 'importStemSet',
                payload: {
                    selectionId: 'sel-tamper',
                    groupName: 'Stems',
                    projectTempo: 120,
                    folderId: 'folder-tamper',
                    stems: [
                        {
                            stemId: 'stem-1',
                            sourceName: 'hihat.wav',
                            role: 'hi-hat',
                            sourceTempo: 120,
                            durationSeconds: 4,
                            sourceBytes: 100,
                            decodedBytes: 200,
                            audioBufferId: 'buf-1',
                            trackId: 'track-stem-1',
                            trackName: 'Hi-Hat',
                            trackGain: 0.58,
                            trackPan: 15,
                            clipId: 'clip-stem-1',
                        },
                    ],
                },
            }),
        mutate: (entry) => withPayloadField(entry, 'redoAction', (payload) => ({ ...payload, projectTempo: 140 })),
    },
    {
        label: 'discardImportedStemSet inverse with tampered stem midiByClipIdJson guard',
        type: 'importStemSet',
        run: () =>
            executeAppAction({
                type: 'importStemSet',
                payload: {
                    selectionId: 'sel-tamper-2',
                    groupName: 'Stems',
                    projectTempo: 120,
                    folderId: 'folder-tamper-2',
                    stems: [
                        {
                            stemId: 'stem-1',
                            sourceName: 'guitar-l.wav',
                            role: 'guitar-left',
                            sourceTempo: 120,
                            durationSeconds: 4,
                            sourceBytes: 100,
                            decodedBytes: 200,
                            audioBufferId: 'buf-1',
                            trackId: 'track-stem-1',
                            trackName: 'Guitar L',
                            trackGain: 0.62,
                            trackPan: -20,
                            clipId: 'clip-stem-1',
                        },
                    ],
                },
            }),
        mutate: (entry) =>
            withPayloadField(entry, 'inverseAction', (payload) => {
                const guards = Array.isArray(payload.guards) ? structuredClone(payload.guards) : [];
                const stemEntry = isRecord(guards[1]) ? guards[1] : {};
                const guard = isRecord(stemEntry.generatedMidiStateGuard) ? stemEntry.generatedMidiStateGuard : {};
                guards[1] = { ...stemEntry, generatedMidiStateGuard: { ...guard, midiByClipIdJson: '{}' } };
                return { ...payload, guards };
            }),
    },
    {
        label: 'createBus with mismatched initialGain',
        type: 'createBus',
        run: () =>
            executeAppAction({
                type: 'createBus',
                payload: { name: 'Bus', busId: 'bus-tamper', initialGain: 0.5 },
            }),
        mutate: (entry) => withPayloadField(entry, 'action', (payload) => ({ ...payload, initialGain: 0.9 })),
    },
    {
        label: 'createBus with non-empty midiByClipIdJson guard',
        type: 'createBus',
        run: () =>
            executeAppAction({
                type: 'createBus',
                payload: { name: 'Bus 2', busId: 'bus-tamper-2' },
            }),
        mutate: (entry) =>
            withPayloadField(entry, 'inverseAction', (payload) => {
                const guard = isRecord(payload.generatedMidiStateGuard) ? payload.generatedMidiStateGuard : {};
                return { ...payload, generatedMidiStateGuard: { ...guard, midiByClipIdJson: '{"x":1}' } };
            }),
    },
];

describe('track lifecycle and stem import reload tamper rejection (#8312 slice 4)', () => {
    beforeEach(() => {
        setNotificationEventBus(createEventBus<NotificationEvents>());
        setArrangementEventBus(createEventBus<ArrangementEvents>());
        fillActionDispatchRegisteredPorts();
        fillAudioEngineToken();
        initInputMonitoringProjectAccess();
        setVcaRuntimeProjectionDependencies({ reconcileVcaRuntimeGain: vi.fn() });
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('t5-8312 slice 4 tamper');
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

    it.each(TAMPER_CASES)('drops $label while neutral schema accepts it', async ({ type, run, mutate }) => {
        await run();
        const tampered = reloadWithTamperedLastEntry(type, mutate);
        assertNeutralSchemaAcceptsEntry(tampered);
        expect(livePastTypes()).not.toContain(type);
    });
});
