import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { defaultTrackState, sanitizeTrackSnapshot, trackStore, type Track } from '#/modules/Arrangement/stores';
import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';

import { createDefaultKit } from '../../models/ToasterKit';
import { toToasterKitState } from '../../models/ToasterKitState';
import {
    registerToasterDevice,
    resetToasterDeviceLifecycleState,
    toasterStore,
    toggleStep,
    unregisterToasterDevice,
} from '../../stores/toasterStore';
import { ensureToasterDeviceFromProject } from '../ensureToasterDeviceFromProject';
import { initToasterKitPersistence } from '../initToasterKitPersistence';
import { reconcileToasterKitsFromProject } from '../reconcileToasterKitsFromProject';

const DEVICE_ID = 'toaster-ensure-1';

function makeTracks(options: {
    deviceId?: string;
    deviceType?: string;
    trackKind?: Track['kind'];
    deviceState?: ReturnType<typeof toToasterKitState>;
}): Track[] {
    const { deviceId = DEVICE_ID, deviceType = 'toaster', trackKind = 'midi', deviceState } = options;
    const device: Track['devices'][number] = {
        id: deviceId,
        name: 'Toaster',
        type: deviceType,
        bypassed: false,
        parameterValues: {},
    };
    if (deviceState !== undefined) {
        device.deviceState = deviceState;
    }

    return sanitizeTrackSnapshot({
        tracks: [
            {
                id: 'track-1',
                name: 'Drums',
                kind: trackKind,
                devices: [device],
            },
        ],
        selectedTrackId: null,
    }).tracks;
}

describe('ensureToasterDeviceFromProject', () => {
    let stopPersistence: () => void;

    beforeEach(() => {
        vi.clearAllMocks();
        fillActionDispatchRegisteredPorts();
        fillAudioEngineToken();
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        trackStore.set({ ...defaultTrackState, tracks: [] });
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
        stopPersistence = initToasterKitPersistence();
    });

    afterEach(() => {
        stopPersistence();
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
        trackStore.set({ ...defaultTrackState, tracks: [] });
        clearHandlerRegistry();
    });

    it('hydrates an eligible unregistered Toaster device from saved deviceState and initializes its reconciliation baseline', async () => {
        const savedKit = createDefaultKit();
        savedKit.patterns[0]!.tracks[0]!.steps[0]!.active = true;
        savedKit.patterns[0]!.tracks[0]!.steps[3]!.active = true;
        savedKit.patterns[0]!.tracks[0]!.steps[5]!.active = true;
        const savedChunk = toToasterKitState(savedKit);
        trackStore.set({ ...defaultTrackState, tracks: makeTracks({ deviceState: savedChunk }) });

        const created = ensureToasterDeviceFromProject(DEVICE_ID);

        expect(created).toBe(true);
        const hydrated = toasterStore.value?.[DEVICE_ID];
        expect(hydrated?.kit.patterns[0]?.tracks[0]?.steps[0]?.active).toBe(true);
        expect(hydrated?.kit.patterns[0]?.tracks[0]?.steps[3]?.active).toBe(true);
        expect(hydrated?.kit.patterns[0]?.tracks[0]?.steps[5]?.active).toBe(true);

        // Reconciliation immediately after seeding treats the saved chunk as already observed.
        reconcileToasterKitsFromProject();
        expect(toasterStore.value?.[DEVICE_ID]).toBe(hydrated);

        // Subsequent edits still commit through initToasterKitPersistence.
        toggleStep(DEVICE_ID, 0, 2);
        await Promise.resolve();
        const updatedChunk = trackStore.value?.tracks[0]?.devices[0]?.deviceState;
        expect(updatedChunk).not.toEqual(savedChunk);
    });

    it('returns false idempotently when the device is already registered without clobbering live state', () => {
        const savedKit = createDefaultKit();
        savedKit.patterns[0]!.tracks[0]!.steps[4]!.active = true;
        trackStore.set({ ...defaultTrackState, tracks: makeTracks({ deviceState: toToasterKitState(savedKit) }) });

        const liveKit = createDefaultKit();
        liveKit.patterns[0]!.tracks[0]!.steps[1]!.active = true;
        registerToasterDevice(DEVICE_ID, liveKit);
        const before = toasterStore.value?.[DEVICE_ID];

        const created = ensureToasterDeviceFromProject(DEVICE_ID);

        expect(created).toBe(false);
        expect(toasterStore.value?.[DEVICE_ID]).toBe(before);
        expect(toasterStore.value?.[DEVICE_ID]?.kit.patterns[0]?.tracks[0]?.steps[1]?.active).toBe(true);
        expect(toasterStore.value?.[DEVICE_ID]?.kit.patterns[0]?.tracks[0]?.steps[4]?.active).toBe(false);
    });

    it('refuses missing targets, ineligible track targets, and non-toaster device types', () => {
        expect(ensureToasterDeviceFromProject(DEVICE_ID)).toBe(false);
        expect(toasterStore.value).toEqual({});

        trackStore.set({ ...defaultTrackState, tracks: makeTracks({ deviceType: 'levain' }) });
        expect(ensureToasterDeviceFromProject(DEVICE_ID)).toBe(false);
        expect(toasterStore.value).toEqual({});

        trackStore.set({ ...defaultTrackState, tracks: makeTracks({ trackKind: 'vca' }) });
        expect(ensureToasterDeviceFromProject(DEVICE_ID)).toBe(false);
        expect(toasterStore.value).toEqual({});
    });

    it('refuses to resurrect a retired device after unregisterToasterDevice', () => {
        const savedKit = createDefaultKit();
        savedKit.patterns[0]!.tracks[0]!.steps[0]!.active = true;
        trackStore.set({ ...defaultTrackState, tracks: makeTracks({ deviceState: toToasterKitState(savedKit) }) });

        registerToasterDevice(DEVICE_ID, savedKit);
        unregisterToasterDevice(DEVICE_ID);

        const created = ensureToasterDeviceFromProject(DEVICE_ID);

        expect(created).toBe(false);
        expect(toasterStore.value?.[DEVICE_ID]).toBeUndefined();
    });
});
