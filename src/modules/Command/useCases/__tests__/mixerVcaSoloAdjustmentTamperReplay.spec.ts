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
import {
    adjustmentLayerStore,
    type AdjustmentLayer,
    defaultTrackState,
    defaultVcaGroupState,
    vcaGroupStore,
} from '#/modules/Arrangement/stores';
import {
    createTrack,
    getArrangementHandlers,
    setTrackStoreState,
    setVcaRuntimeProjectionDependencies,
} from '#/modules/Arrangement/useCases';
import { getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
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
const PROJECT_ID = 't5-8312-mixer-vca-solo-adjustment-tamper';
const TRACK_A = 'track-a';
const TRACK_B = 'track-b';
const LAYER_ID = 'layer-1';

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

function makeLayer(): AdjustmentLayer {
    return {
        id: LAYER_ID,
        name: 'Volume layer',
        effectType: 'volume',
        parameters: [{ name: 'Gain', value: 0, min: -60, max: 12, unit: 'dB' }],
        affectedTrackIds: [TRACK_A],
        insertionIndex: 0,
        regions: [],
        enabled: true,
        mix: 0.5,
        color: '#fff',
    };
}

function seedProject(): void {
    const trackA = {
        ...createTrack({ id: TRACK_A, name: 'Drums', kind: 'audio', withoutDefaultDevice: true }),
        soloed: true,
        vcaGroupId: 'vca-a',
        frozen: true,
        frozenBufferId: 'buf-a',
        freezeState: {
            status: 'frozen' as const,
            freezeId: 'freeze-a',
            frozenBufferId: 'buf-a',
            sourceContentHash: 'hash-a',
        },
    };
    const trackB = {
        ...createTrack({ id: TRACK_B, name: 'Bass', kind: 'audio', withoutDefaultDevice: true }),
        soloed: true,
    };
    setTrackStoreState({ ...defaultTrackState, tracks: [trackA, trackB] });
    vcaGroupStore.set({
        groups: [
            { id: 'vca-a', name: 'A', gain: 1, muted: false, trackIds: [TRACK_A] },
            { id: 'vca-b', name: 'B', gain: 1, muted: false, trackIds: [] },
        ],
    });
    adjustmentLayerStore.set({ layers: [makeLayer()] });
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
        expect(
            validateVersionedCommandArguments(candidate.type, candidate.payload === undefined ? {} : candidate.payload),
            candidate.type
        ).toBe(true);
    }
}

describe('solo, VCA, and adjustment layer reload tamper rejection (#8312 slice 3)', () => {
    beforeEach(() => {
        setNotificationEventBus(createEventBus<NotificationEvents>());
        fillActionDispatchRegisteredPorts();
        fillAudioEngineToken();
        setVcaRuntimeProjectionDependencies({ reconcileVcaRuntimeGain: vi.fn() });
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('t5-8312 slice 3 tamper');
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
        vcaGroupStore.set(defaultVcaGroupState);
        adjustmentLayerStore.set({ layers: [] });
        vi.unstubAllGlobals();
    });

    it('drops tampered entries for all 6 commands and both addAdjustmentRegion paths while neutral schema accepts them', async () => {
        const expectedLayer = makeLayer();
        const cases: Array<{
            label: string;
            type: string;
            run: () => Promise<unknown>;
            mutate: (entry: SavedEntry) => SavedEntry;
        }> = [
            {
                label: 'clearSolos with inverted direction',
                type: 'clearSolos',
                run: () => executeAppAction({ type: 'clearSolos' }),
                mutate: (entry) => ({
                    ...entry,
                    inverseAction: entry.redoAction,
                    redoAction: entry.inverseAction,
                }),
            },
            {
                label: 'createVcaGroup with mismatched name',
                type: 'createVcaGroup',
                run: () =>
                    executeAppAction({
                        type: 'createVcaGroup',
                        payload: { name: 'Created', trackIds: [TRACK_A] },
                    }),
                mutate: (entry) => {
                    const action = isRecord(entry.action) ? entry.action : {};
                    const payload = isRecord(action.payload) ? action.payload : {};
                    return { ...entry, action: { ...action, payload: { ...payload, name: 'Tampered' } } };
                },
            },
            {
                label: 'setVcaGain with mismatched gain',
                type: 'setVcaGain',
                run: () => executeAppAction({ type: 'setVcaGain', payload: { vcaGroupId: 'vca-a', gain: 0.5 } }),
                mutate: (entry) => ({
                    ...entry,
                    action: { type: 'setVcaGain', payload: { vcaGroupId: 'vca-a', gain: 0.25 } },
                }),
            },
            {
                label: 'assignToVca with mismatched trackId',
                type: 'assignToVca',
                run: () =>
                    executeAppAction({ type: 'assignToVca', payload: { trackId: TRACK_B, vcaGroupId: 'vca-b' } }),
                mutate: (entry) => ({
                    ...entry,
                    action: { type: 'assignToVca', payload: { trackId: TRACK_A, vcaGroupId: 'vca-b' } },
                }),
            },
            {
                label: 'removeFromVca with mismatched trackId',
                type: 'removeFromVca',
                run: () => executeAppAction({ type: 'removeFromVca', payload: { trackId: TRACK_A } }),
                mutate: (entry) => ({
                    ...entry,
                    action: { type: 'removeFromVca', payload: { trackId: TRACK_B } },
                }),
            },
            {
                label: 'addAdjustmentRegion manual path with tampered fingerprint',
                type: 'addAdjustmentRegion',
                run: () =>
                    executeAppAction({
                        type: 'addAdjustmentRegion',
                        payload: { layerId: LAYER_ID, startBeat: 2, endBeat: 6 },
                    }),
                mutate: (entry) => {
                    const inverse = isRecord(entry.inverseAction) ? entry.inverseAction : {};
                    const payload = isRecord(inverse.payload) ? inverse.payload : {};
                    return {
                        ...entry,
                        inverseAction: {
                            ...inverse,
                            payload: { ...payload, expectedLayersFingerprint: JSON.stringify(payload.layers) },
                        },
                    };
                },
            },
            {
                label: 'addAdjustmentRegion guarded path with missing inverse expectedTracks',
                type: 'addAdjustmentRegion',
                run: () =>
                    executeAppAction({
                        type: 'addAdjustmentRegion',
                        payload: {
                            layerId: LAYER_ID,
                            regionId: 'region-tamper-guarded',
                            startBeat: 4,
                            endBeat: 8,
                            expectedLayer,
                            expectedTracks: [{ trackId: TRACK_A, trackName: 'Drums', frozen: true }],
                        },
                    }),
                mutate: (entry) => {
                    const inverse = isRecord(entry.inverseAction) ? entry.inverseAction : {};
                    const payload = isRecord(inverse.payload) ? inverse.payload : {};
                    const stripped: Record<string, unknown> = {};
                    for (const [key, value] of Object.entries(payload)) {
                        if (key !== 'expectedTracks') {
                            stripped[key] = value;
                        }
                    }
                    return { ...entry, inverseAction: { ...inverse, payload: stripped } };
                },
            },
        ];

        for (const item of cases) {
            seedProject();
            await item.run();
            const tampered = reloadWithTamperedLastEntry(item.type, item.mutate);
            assertNeutralSchemaAcceptsEntry(tampered);
            expect(livePastTypes(), item.label).not.toContain(item.type);
        }
    });
});
