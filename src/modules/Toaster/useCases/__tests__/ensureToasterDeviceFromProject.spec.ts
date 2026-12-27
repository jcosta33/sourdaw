import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { defaultTrackState, sanitizeTrackSnapshot, trackStore, type Track } from '#/modules/Arrangement/stores';
import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, resetActionReplayAuthority, undo } from '#/modules/Command/useCases';

import { createDefaultKit } from '../../models/ToasterKit';
import { fromToasterKitState, toToasterKitState } from '../../models/ToasterKitState';
import {
    pendingPadSelectionStore,
    registerToasterDevice,
    resetToasterDeviceLifecycleState,
    selectPad,
    toasterStore,
    toggleStep,
    updateKit,
} from '../../stores/toasterStore';
import { disposeToasterDevice } from '../disposeToasterDevice';
import { ensureToasterDeviceFromProject } from '../ensureToasterDeviceFromProject';
import { initToasterKitPersistence } from '../initToasterKitPersistence';
import { observePublishedToasterKit } from '../observePublishedToasterKit';
import { reconcileToasterKitsFromProject } from '../reconcileToasterKitsFromProject';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioContext: () => ({}),
    getTrackStrip: vi.fn(() => ({ deviceNodes: [] })),
    ensureTrackStrip: vi.fn(() => ({ status: 'ready', externalPluginActivations: [] })),
    setTrackGain: vi.fn(),
    setTrackPan: vi.fn(),
    setTrackMute: vi.fn(),
    applyRuntimeGraphDelta: vi.fn(() => ({ acceptance: 'accepted', application: 'applied' })),
    mirrorDeviceChainDelta: vi.fn(() => Promise.resolve()),
    deactivateTrackStrip: vi.fn(),
    clearReportedLatency: vi.fn(),
    initializeTrackStripFromSnapshot: vi.fn(() => ({ acceptance: 'accepted', application: 'applied' })),
    matchesRuntimeDeviceChainTopology: vi.fn(() => true),
}));

const DEVICE_ID = 'toaster-ensure-1';

function makeTracks(options: {
    deviceId?: string;
    deviceType?: string;
    trackKind?: Track['kind'] | 'vca';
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

    const tracks = sanitizeTrackSnapshot({
        tracks: [
            {
                id: 'track-1',
                name: 'Drums',
                kind: trackKind === 'vca' ? 'midi' : trackKind,
                devices: [device],
            },
        ],
        selectedTrackId: null,
    }).tracks;

    if (trackKind === 'vca' && tracks[0]) {
        Object.defineProperty(tracks[0], 'kind', { configurable: true, enumerable: true, value: 'vca' });
    }

    return tracks;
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
        clearUndoHistory();
        resetActionReplayAuthority();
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
        clearUndoHistory();
        resetActionReplayAuthority();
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

        // Pause persistence so trackStore still holds savedChunk while live memory has step 1 toggled.
        stopPersistence();
        toggleStep(DEVICE_ID, 0, 1);
        expect(toasterStore.value?.[DEVICE_ID]?.kit.patterns[0]?.tracks[0]?.steps[1]?.active).toBe(true);

        // Reconciliation must see savedChunk as already observed and leave the live step 1 edit intact.
        reconcileToasterKitsFromProject();
        expect(toasterStore.value?.[DEVICE_ID]?.kit.patterns[0]?.tracks[0]?.steps[1]?.active).toBe(true);
        expect(observePublishedToasterKit({ deviceId: DEVICE_ID, trackId: 'track-1' })).toBeNull();

        // Resume persistence, prime the subscriber baseline with a non-kit write, and verify subsequent edits commit.
        stopPersistence = initToasterKitPersistence();
        selectPad(DEVICE_ID, 0);
        toggleStep(DEVICE_ID, 0, 2);
        await vi.waitFor(() => {
            const updatedChunk = trackStore.value?.tracks[0]?.devices[0]?.deviceState;
            expect(updatedChunk).not.toEqual(savedChunk);
            const decodedUpdated = fromToasterKitState(updatedChunk);
            expect(decodedUpdated.patterns[0]?.tracks[0]?.steps[2]?.active).toBe(true);
        });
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

    it('refuses missing targets, ineligible or duplicate track targets, and non-toaster device types', () => {
        expect(ensureToasterDeviceFromProject(DEVICE_ID)).toBe(false);
        expect(toasterStore.value).toEqual({});

        trackStore.set({ ...defaultTrackState, tracks: makeTracks({ deviceType: 'levain' }) });
        expect(ensureToasterDeviceFromProject(DEVICE_ID)).toBe(false);
        expect(toasterStore.value).toEqual({});

        trackStore.set({ ...defaultTrackState, tracks: makeTracks({ trackKind: 'vca' }) });
        expect(ensureToasterDeviceFromProject(DEVICE_ID)).toBe(false);
        expect(toasterStore.value).toEqual({});

        const firstTrack = makeTracks({ deviceId: DEVICE_ID })[0];
        const secondTrack = makeTracks({ deviceId: DEVICE_ID })[0];
        if (!firstTrack || !secondTrack) {
            throw new Error('Expected fixture tracks');
        }
        trackStore.set({ ...defaultTrackState, tracks: [firstTrack, { ...secondTrack, id: 'track-2' }] });
        expect(ensureToasterDeviceFromProject(DEVICE_ID)).toBe(false);
        expect(toasterStore.value).toEqual({});
    });

    it('refuses to resurrect a removed device after disposeToasterDevice and drops stale blind writes', async () => {
        const savedKit = createDefaultKit();
        savedKit.patterns[0]!.tracks[0]!.steps[0]!.active = true;
        trackStore.set({ ...defaultTrackState, tracks: makeTracks({ deviceState: toToasterKitState(savedKit) }) });
        registerToasterDevice(DEVICE_ID, savedKit);

        await executeAppAction({ type: 'removeDevice', payload: { deviceId: DEVICE_ID } });
        expect(trackStore.value?.tracks[0]?.devices).toEqual([]);
        disposeToasterDevice(DEVICE_ID);

        updateKit(DEVICE_ID, { swing: 0.9 });
        selectPad(DEVICE_ID, 4);

        const created = ensureToasterDeviceFromProject(DEVICE_ID);

        expect(created).toBe(false);
        expect(toasterStore.value?.[DEVICE_ID]).toBeUndefined();
        expect(pendingPadSelectionStore.value?.[DEVICE_ID]).toBeUndefined();
    });

    it('restores a device after removeDevice -> disposeToasterDevice -> Undo before audioDevice.loaded while dropping stale removed-window writes', async () => {
        const savedKit = createDefaultKit();
        savedKit.patterns[0]!.tracks[0]!.steps[0]!.active = true;
        savedKit.patterns[0]!.tracks[0]!.steps[3]!.active = true;
        savedKit.patterns[0]!.tracks[0]!.steps[5]!.active = true;
        const savedChunk = toToasterKitState(savedKit);
        trackStore.set({ ...defaultTrackState, tracks: makeTracks({ deviceState: savedChunk }) });
        registerToasterDevice(DEVICE_ID, savedKit);

        await executeAppAction({ type: 'removeDevice', payload: { deviceId: DEVICE_ID } });
        expect(trackStore.value?.tracks[0]?.devices).toEqual([]);
        disposeToasterDevice(DEVICE_ID);

        // Blind writes during the removed window must be refused and never reach the restored device.
        updateKit(DEVICE_ID, { swing: 0.9 });
        selectPad(DEVICE_ID, 4);

        // Undo runs restoreDevice into trackStore before any audioDevice.loaded arrives.
        const undoResult = await undo();
        expect(undoResult.headConsumed).toBe(true);
        expect(toasterStore.value?.[DEVICE_ID]).toBeUndefined();

        const created = ensureToasterDeviceFromProject(DEVICE_ID);
        expect(created).toBe(true);

        const restored = toasterStore.value?.[DEVICE_ID];
        expect(restored?.kit.patterns[0]?.tracks[0]?.steps[0]?.active).toBe(true);
        expect(restored?.kit.patterns[0]?.tracks[0]?.steps[3]?.active).toBe(true);
        expect(restored?.kit.patterns[0]?.tracks[0]?.steps[5]?.active).toBe(true);
        expect(restored?.kit.swing).toBe(0);
        expect(restored?.selectedPadIndex).toBe(0);

        toggleStep(DEVICE_ID, 0, 2);
        await vi.waitFor(() => {
            const updatedChunk = trackStore.value?.tracks[0]?.devices[0]?.deviceState;
            expect(updatedChunk).not.toEqual(savedChunk);
            const decodedUpdated = fromToasterKitState(updatedChunk);
            expect(decodedUpdated.patterns[0]?.tracks[0]?.steps[2]?.active).toBe(true);
        });
    });
});
