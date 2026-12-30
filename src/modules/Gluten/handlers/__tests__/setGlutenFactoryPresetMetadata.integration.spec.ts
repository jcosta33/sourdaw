import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    defaultTrackState,
    type Device,
    sanitizeTrackSnapshot,
    type Track,
    trackStore,
} from '#/modules/Arrangement/stores';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeUserAppAction,
    reconcileSessionUndoForProject,
    redo,
    registerProductionCommandHandlers,
    stampSessionUndoWitness,
    undo,
} from '#/modules/Command/useCases';
import {
    captureDurableDocumentWitness,
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { getGlutenState, glutenMeterStore, glutenStore } from '../../stores/glutenStore';
import { getGlutenFactoryPreset } from '../../useCases/getGlutenFactoryPreset';
import { encodeGlutenPresetParameters } from '../../useCases/glutenParamBridge/encodeGlutenPresetParameters';
import { glutenPreviewLedger } from '../../useCases/glutenParamBridge/glutenParamPreviewLedger';
import { hydrateGlutenPatchFromProject } from '../../useCases/glutenParamBridge/hydrateGlutenPatchFromProject';
import { setGlutenParamWithAudio } from '../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { hydrateGlutenDisclosureFromProject } from '../../useCases/hydrateGlutenDisclosureFromProject';
import { selectGlutenFactoryPreset } from '../../useCases/selectGlutenFactoryPreset';

const updateDeviceParam = vi.hoisted(() =>
    vi.fn<(trackId: string, deviceId: string, key: string, value: number) => void>()
);

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam,
}));

const PROJECT_ID = 'gluten-preset-name-persist';
type Root = { tracks: { tracks: Track[] } };

let notifications: NotifyPayload[] = [];

function presetParameters(presetId: string): Record<string, number> {
    const preset = getGlutenFactoryPreset(presetId);
    if (!preset) {
        throw new Error(`Expected Gluten factory preset ${presetId}`);
    }
    const encoded = encodeGlutenPresetParameters(preset.patch);
    if (!encoded) {
        throw new Error(`Expected encodable parameters for ${presetId}`);
    }
    return encoded;
}

async function flushRafBatch(): Promise<void> {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
}

function lastEngineWrite(paramId: string): number | undefined {
    return updateDeviceParam.mock.calls.findLast(([, , key]) => key === paramId)?.[3];
}

function rawTrack(): Track {
    const track = getCrdtDoc<Root>('root')?.tracks.tracks[0];
    if (!track) {
        throw new Error('Expected the committed Gluten track');
    }
    return track;
}

function getDevice(deviceId: string): Device {
    const device = rawTrack().devices.find((candidate) => candidate.id === deviceId);
    if (!device) {
        throw new Error(`Expected device ${deviceId}`);
    }
    return device;
}

function registerHandlers(): void {
    clearHandlerRegistry();
    registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
    reconcileSessionUndoForProject({ projectId: PROJECT_ID, captureWitness: captureDurableDocumentWitness });
}

async function seedDevices(devices: readonly Device[]): Promise<void> {
    trackStore.set({
        ...defaultTrackState,
        tracks: sanitizeTrackSnapshot({
            tracks: [
                {
                    id: 'track',
                    name: 'Compressor',
                    kind: 'audio',
                    devices: devices.map((device) => structuredClone(device)),
                },
            ],
            selectedTrackId: 'track',
        }).tracks,
    });
    flushAutomergeStorageWrites();
}

function seedDefaultGluten(): Promise<void> {
    const busGlue = presetParameters('glue-bus');
    return seedDevices([
        {
            id: 'a',
            name: 'Gluten A',
            type: 'gluten',
            bypassed: false,
            parameterValues: busGlue,
            deviceState: { version: 1, data: { disclosureTier: 'shape', sentinel: 'keep' } },
        },
    ]);
}

function simulateReload(): void {
    const persisted = structuredClone(rawTrack());
    glutenStore.set({});
    glutenMeterStore.set({});
    trackStore.set({
        ...defaultTrackState,
        tracks: sanitizeTrackSnapshot({ tracks: [persisted] }).tracks,
    });
    hydrateGlutenPatchFromProject('a');
    hydrateGlutenDisclosureFromProject('a');
}

describe('Gluten factory preset name persistence, undo and hydration', () => {
    beforeEach(async () => {
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        glutenPreviewLedger.reset();
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        updateDeviceParam.mockClear();
        clearUndoHistory();
        sessionStorage.removeItem('sourdaw-undo-session');
        configureAutomergeStoragePort(null);
        notifications = [];
        const events = createEventBus<{
            'ui.notify': NotifyPayload;
            'ui.confirm': ConfirmPayload;
            'ui.prompt': PromptPayload;
        }>();
        events.on('ui.notify', (payload) => {
            notifications.push(payload);
        });
        setNotificationEventBus(events);
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => {} });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        resetCrdtProjectAuthority(PROJECT_ID);
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        registerHandlers();
        glutenStore.set({});
        glutenMeterStore.set({});
        await seedDefaultGluten();
    });

    afterEach(() => {
        glutenPreviewLedger.reset();
        clearHandlerRegistry();
        trackStore.set({ ...defaultTrackState, tracks: [] });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        glutenStore.set({});
        glutenMeterStore.set({});
        clearUndoHistory();
        sessionStorage.removeItem('sourdaw-undo-session');
    });

    it('commits Bus Glue over equal Init values and restores names across undo, redo and reload', async () => {
        hydrateGlutenPatchFromProject('a');
        expect(getGlutenState('a').patch.name).toBe('Init');
        expect(getDevice('a').deviceState).toEqual({
            version: 1,
            data: { disclosureTier: 'shape', sentinel: 'keep' },
        });

        await selectGlutenFactoryPreset('a', 'glue-bus');

        expect(getDevice('a').deviceState).toEqual({
            version: 1,
            data: { disclosureTier: 'shape', sentinel: 'keep', presetName: 'Bus Glue' },
        });
        expect(getDevice('a').parameterValues).toEqual(presetParameters('glue-bus'));
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(getGlutenState('a').patch.name).toBe('Bus Glue');

        simulateReload();
        expect(getGlutenState('a').patch.name).toBe('Bus Glue');
        expect(getGlutenState('a').patch.threshold).toBe(-18);

        await undo();

        expect(getDevice('a').deviceState).toEqual({
            version: 1,
            data: { disclosureTier: 'shape', sentinel: 'keep' },
        });
        expect(getDevice('a').parameterValues).toEqual(presetParameters('glue-bus'));
        expect(getGlutenState('a').patch.name).toBe('Init');

        await redo();

        expect(getDevice('a').deviceState).toEqual({
            version: 1,
            data: { disclosureTier: 'shape', sentinel: 'keep', presetName: 'Bus Glue' },
        });
        expect(getGlutenState('a').patch.name).toBe('Bus Glue');
    });

    it('undoes Gentle Glue back to Bus Glue while preserving later disclosure and session validation', async () => {
        await selectGlutenFactoryPreset('a', 'glue-bus');
        await selectGlutenFactoryPreset('a', 'glue-gentle');

        expect(getGlutenState('a').patch.name).toBe('Gentle Glue');
        expect(getGlutenState('a').patch.threshold).toBe(-12);
        expect(getDevice('a').deviceState?.data.presetName).toBe('Gentle Glue');

        await executeUserAppAction({
            type: 'setDeviceState',
            payload: {
                deviceId: 'a',
                state: { version: 1, data: { ...getDevice('a').deviceState?.data, disclosureTier: 'build' } },
            },
        });
        expect(getDevice('a').deviceState?.data.disclosureTier).toBe('build');

        flushAutomergeStorageWrites();
        stampSessionUndoWitness();
        registerHandlers();
        expect(undoHistoryStore.value?.past).toHaveLength(2);

        await undo();
        hydrateGlutenPatchFromProject('a');
        hydrateGlutenDisclosureFromProject('a');

        expect(getDevice('a').deviceState?.data).toMatchObject({
            presetName: 'Bus Glue',
            disclosureTier: 'build',
            sentinel: 'keep',
        });
        expect(getDevice('a').parameterValues.threshold).toBe(-18);
        expect(getDevice('a').parameterValues.ratio).toBe(4);
        expect(getGlutenState('a').patch.name).toBe('Bus Glue');
        expect(getGlutenState('a').patch.threshold).toBe(-18);
        expect(getGlutenState('a').uiLevel).toBe(3);

        await redo();

        expect(getDevice('a').deviceState?.data).toMatchObject({
            presetName: 'Gentle Glue',
            disclosureTier: 'build',
            sentinel: 'keep',
        });
        expect(getDevice('a').parameterValues.threshold).toBe(-12);
        expect(getGlutenState('a').patch.name).toBe('Gentle Glue');
        expect(getGlutenState('a').patch.threshold).toBe(-12);
    });

    it('clears an open threshold preview on preset load so unrelated undo cannot reassert it', async () => {
        const gentle = presetParameters('glue-gentle');

        hydrateGlutenPatchFromProject('a');
        setGlutenParamWithAudio('a', 'threshold', -55, true);
        await flushRafBatch();
        expect(glutenPreviewLedger.isGlutenParamPreviewLive('a', 'threshold')).toBe(true);

        await selectGlutenFactoryPreset('a', 'glue-gentle');

        expect(getGlutenState('a').patch.threshold).toBe(gentle.threshold);
        expect(lastEngineWrite('threshold')).toBe(gentle.threshold);

        setGlutenParamWithAudio('a', 'ratio', 5);
        await vi.waitFor(() => {
            expect(getDevice('a').parameterValues.ratio).toBe(5);
        });

        await undo();

        expect(getDevice('a').parameterValues.ratio).toBe(gentle.ratio);
        expect(getGlutenState('a').patch.threshold).toBe(gentle.threshold);
        expect(lastEngineWrite('threshold')).toBe(gentle.threshold);
        expect(glutenPreviewLedger.isGlutenParamPreviewLive('a', 'threshold')).toBe(false);
    });

    it('restores absent deviceState and Init name on undo when loading Bus Glue onto a legacy device', async () => {
        const busGlue = presetParameters('glue-bus');
        await seedDevices([
            {
                id: 'a',
                name: 'Gluten A',
                type: 'gluten',
                bypassed: false,
                parameterValues: busGlue,
            },
        ]);
        hydrateGlutenPatchFromProject('a');
        expect(getDevice('a').deviceState).toBeUndefined();
        expect(getGlutenState('a').patch.name).toBe('Init');

        await selectGlutenFactoryPreset('a', 'glue-bus');

        expect(getDevice('a').deviceState).toEqual({ version: 1, data: { presetName: 'Bus Glue' } });
        expect(getGlutenState('a').patch.name).toBe('Bus Glue');

        await undo();

        expect(Object.hasOwn(getDevice('a'), 'deviceState')).toBe(false);
        expect(getDevice('a').parameterValues).toEqual(busGlue);
        expect(getGlutenState('a').patch.name).toBe('Init');

        simulateReload();
        expect(getGlutenState('a').patch.name).toBe('Init');
    });

    it('refuses preset selection and leaves unsupported version deviceState and values untouched', async () => {
        const futureState = { version: 99, data: { presetName: 'Future Preset', sentinel: 'keep' } };
        await seedDevices([
            {
                id: 'a',
                name: 'Gluten A',
                type: 'gluten',
                bypassed: false,
                parameterValues: { threshold: -33, ratio: 3 },
                deviceState: futureState,
            },
        ]);
        hydrateGlutenPatchFromProject('a');
        expect(getGlutenState('a').patch.name).toBe('Init');

        await selectGlutenFactoryPreset('a', 'glue-gentle');

        expect(getDevice('a').deviceState).toEqual(futureState);
        expect(getDevice('a').parameterValues).toEqual({ threshold: -33, ratio: 3 });
        expect(getGlutenState('a').patch.name).toBe('Init');
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect(notifications).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    level: 'warning',
                    message: 'This Gluten preset state was saved by a newer version and cannot be changed here.',
                }),
            ])
        );
    });
});
