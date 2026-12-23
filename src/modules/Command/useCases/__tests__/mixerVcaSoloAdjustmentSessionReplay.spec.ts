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
    getVcaGroupsState,
    trackStore,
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
import { dbToGain } from '#/utils/audioLevelLaw';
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
const PROJECT_ID = 't5-8312-mixer-vca-solo-adjustment-replay';
const TRACK_A = 'track-a';
const TRACK_B = 'track-b';
const TRACK_C = 'track-c';
const LAYER_ID = 'layer-1';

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

function findTrack(trackId: string) {
    return trackStore.value?.tracks.find((track) => track.id === trackId);
}

function makeLayer(overrides: Partial<AdjustmentLayer> = {}): AdjustmentLayer {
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
        ...overrides,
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
    const trackC = createTrack({ id: TRACK_C, name: 'Keys', kind: 'midi', withoutDefaultDevice: true });
    setTrackStoreState({ ...defaultTrackState, tracks: [trackA, trackB, trackC] });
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
    const before = findTrack(TRACK_C)?.color;
    await executeAppAction({ type: 'setTrackColor', payload: { trackId: TRACK_C, color: '#ff5500' } });
    return before;
}

describe('solo, VCA, and adjustment layer session replay contracts (#8312 slice 3)', () => {
    beforeEach(() => {
        setNotificationEventBus(createEventBus<NotificationEvents>());
        fillActionDispatchRegisteredPorts();
        fillAudioEngineToken();
        setVcaRuntimeProjectionDependencies({ reconcileVcaRuntimeGain: vi.fn() });
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('t5-8312 slice 3 replay');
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

    it('registers all four new internal replay types as required', () => {
        expect(internalReplayOwnerValidationByActionType.restoreTrackSoloStates).toBe('required');
        expect(internalReplayOwnerValidationByActionType.restoreLegacyVcaState).toBe('required');
        expect(internalReplayOwnerValidationByActionType.restoreAdjustmentLayerMutation).toBe('required');
        expect(internalReplayOwnerValidationByActionType.removeAdjustmentRegion).toBe('required');
    });

    it('replays clearSolos across reload for multiple soloed tracks and preserves sentinel history', async () => {
        const sentinelColor = await seedEarlierSentinelEdit();
        await executeAppAction({ type: 'clearSolos' });
        expect(findTrack(TRACK_A)?.soloed).toBe(false);
        expect(findTrack(TRACK_B)?.soloed).toBe(false);
        expect(findTrack(TRACK_C)?.soloed).toBe(false);

        reloadSavedProject();
        expect(liveTypes('past')).toEqual(['setTrackColor', 'clearSolos']);
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrack(TRACK_A)?.soloed).toBe(true);
        expect(findTrack(TRACK_B)?.soloed).toBe(true);
        expect(findTrack(TRACK_C)?.soloed).toBe(false);

        reloadSavedProject();
        expect(liveTypes('future')).toEqual(['clearSolos']);
        await redo();
        expect(findTrack(TRACK_A)?.soloed).toBe(false);
        expect(findTrack(TRACK_B)?.soloed).toBe(false);
        expect(findTrack(TRACK_C)?.soloed).toBe(false);

        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrack(TRACK_C)?.color).toBe(sentinelColor);
    });

    it('replays createVcaGroup without caller id, setVcaGain forms, assignToVca, and removeFromVca', async () => {
        const sentinelColor = await seedEarlierSentinelEdit();
        await executeAppAction({
            type: 'createVcaGroup',
            payload: { name: 'Created', trackIds: [TRACK_A, TRACK_B] },
        });
        const createdGroup = getVcaGroupsState().find((group) => group.name === 'Created');
        if (!createdGroup) {
            throw new Error('Expected created VCA group');
        }
        expect(findTrack(TRACK_A)?.vcaGroupId).toBe(createdGroup.id);
        expect(findTrack(TRACK_B)?.vcaGroupId).toBe(createdGroup.id);

        reloadSavedProject();
        expect((await undo()).headConsumed).toBe(true);
        expect(getVcaGroupsState().some((group) => group.id === createdGroup.id)).toBe(false);
        expect(findTrack(TRACK_A)?.vcaGroupId).toBe('vca-a');
        expect(findTrack(TRACK_B)?.vcaGroupId).toBeNull();

        reloadSavedProject();
        expect(liveTypes('future')).toEqual(['createVcaGroup']);
        await redo();
        expect(getVcaGroupsState().some((group) => group.id === createdGroup.id)).toBe(true);
        expect(findTrack(TRACK_A)?.vcaGroupId).toBe(createdGroup.id);
        expect(findTrack(TRACK_B)?.vcaGroupId).toBe(createdGroup.id);

        await executeAppAction({ type: 'setVcaGain', payload: { vcaGroupId: 'vca-a', gain: 0.5 } });
        await executeAppAction({ type: 'setVcaGain', payload: { vcaGroupId: 'vca-a', gainDb: -3 } });
        await executeAppAction({ type: 'setVcaGain', payload: { vcaGroupId: 'vca-a', deltaDb: -3 } });
        const afterDeltaGain = getVcaGroupsState().find((group) => group.id === 'vca-a')?.gain;
        expect(afterDeltaGain).toBeCloseTo(dbToGain(-6), 10);

        reloadSavedProject();
        expect((await undo()).headConsumed).toBe(true);
        expect(getVcaGroupsState().find((group) => group.id === 'vca-a')?.gain).toBeCloseTo(dbToGain(-3), 10);
        expect((await undo()).headConsumed).toBe(true);
        expect(getVcaGroupsState().find((group) => group.id === 'vca-a')?.gain).toBe(0.5);
        expect((await undo()).headConsumed).toBe(true);
        expect(getVcaGroupsState().find((group) => group.id === 'vca-a')?.gain).toBe(1);

        reloadSavedProject();
        await redo();
        await redo();
        await redo();
        expect(getVcaGroupsState().find((group) => group.id === 'vca-a')?.gain).toBeCloseTo(dbToGain(-6), 10);

        await executeAppAction({ type: 'assignToVca', payload: { trackId: TRACK_A, vcaGroupId: 'vca-b' } });
        await executeAppAction({ type: 'assignToVca', payload: { trackId: TRACK_C, vcaGroupId: 'vca-b' } });
        await executeAppAction({ type: 'removeFromVca', payload: { trackId: TRACK_A } });

        reloadSavedProject();
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrack(TRACK_A)?.vcaGroupId).toBe('vca-b');
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrack(TRACK_C)?.vcaGroupId).toBeNull();
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrack(TRACK_A)?.vcaGroupId).toBe(createdGroup.id);

        reloadSavedProject();
        await redo();
        await redo();
        await redo();
        expect(findTrack(TRACK_A)?.vcaGroupId).toBeNull();
        expect(findTrack(TRACK_C)?.vcaGroupId).toBe('vca-b');

        for (let step = 0; step < 8; step++) {
            expect((await undo()).headConsumed).toBe(true);
        }
        expect(findTrack(TRACK_C)?.color).toBe(sentinelColor);
    });

    it('replays addAdjustmentRegion manual path with frozen->stale->frozen->stale transitions across reload', async () => {
        const sentinelColor = await seedEarlierSentinelEdit();
        await executeAppAction({
            type: 'addAdjustmentRegion',
            payload: { layerId: LAYER_ID, startBeat: 2, endBeat: 6 },
        });
        expect(adjustmentLayerStore.value?.layers[0]?.regions).toHaveLength(1);
        expect(findTrack(TRACK_A)?.freezeState.status).toBe('stale');

        reloadSavedProject();
        expect(liveTypes('past')).toEqual(['setTrackColor', 'addAdjustmentRegion']);
        expect((await undo()).headConsumed).toBe(true);
        expect(adjustmentLayerStore.value?.layers[0]?.regions).toHaveLength(0);
        expect(findTrack(TRACK_A)?.freezeState.status).toBe('frozen');

        reloadSavedProject();
        expect(liveTypes('future')).toEqual(['addAdjustmentRegion']);
        await redo();
        expect(adjustmentLayerStore.value?.layers[0]?.regions).toHaveLength(1);
        expect(findTrack(TRACK_A)?.freezeState.status).toBe('stale');

        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrack(TRACK_C)?.color).toBe(sentinelColor);
    });

    it('replays addAdjustmentRegion guarded path with expectedLayer, regionId, and expectedTracks', async () => {
        const sentinelColor = await seedEarlierSentinelEdit();
        const expectedLayer = structuredClone(adjustmentLayerStore.value?.layers[0]);
        if (!expectedLayer) {
            throw new Error('Expected seeded adjustment layer');
        }
        const expectedTracks = [{ trackId: TRACK_A, trackName: 'Drums', frozen: true }];
        await executeAppAction({
            type: 'addAdjustmentRegion',
            payload: {
                layerId: LAYER_ID,
                regionId: 'region-guarded-1',
                startBeat: 4,
                endBeat: 8,
                blend: 0.75,
                fadeInBeats: 0.5,
                fadeOutBeats: 1,
                expectedLayer,
                expectedTracks,
            },
        });
        expect(adjustmentLayerStore.value?.layers[0]?.regions.map((region) => region.id)).toEqual(['region-guarded-1']);

        reloadSavedProject();
        expect(liveTypes('past')).toEqual(['setTrackColor', 'addAdjustmentRegion']);
        expect((await undo()).headConsumed).toBe(true);
        expect(adjustmentLayerStore.value?.layers[0]?.regions).toHaveLength(0);

        reloadSavedProject();
        expect(liveTypes('future')).toEqual(['addAdjustmentRegion']);
        await redo();
        expect(adjustmentLayerStore.value?.layers[0]?.regions[0]).toMatchObject({
            id: 'region-guarded-1',
            startBeat: 4,
            endBeat: 8,
            blend: 0.75,
            fadeInBeats: 0.5,
            fadeOutBeats: 1,
        });

        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(findTrack(TRACK_C)?.color).toBe(sentinelColor);
    });
});
