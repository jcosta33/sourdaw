import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { logger as appLogger } from '#/infra/logger/appLogger';
import { trackStore, type Device, type Track } from '#/modules/Arrangement/stores';
import { createTrack, getEligibleDeviceParameterValues, getTrackStoreState } from '#/modules/Arrangement/useCases';
import { updateDevicePatch } from '#/modules/AudioEngine/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { grinderNeuralProfileParams } from '../../models/GrinderNeuralProfileParams';
import { DEFAULT_PATCH, migrateGrinderPatch } from '../../models/GrinderPatch';
import { restoreGrinderNeuralLibraryResult } from '../../repositories/neuralLibraryPersistence/restoreGrinderNeuralLibrary';
import { parseGrinderNamFile } from '../../services/parseGrinderNamFile';
import {
    DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
    grinderNeuralLibraryStore,
    setGrinderNeuralLibraryState,
} from '../../stores/grinderNeuralLibraryStore';
import { getGrinderState, replaceGrinderProjectParameters, setGrinderParam } from '../../stores/grinderStore';
import { captureOfflineGrinder } from '../captureOfflineGrinder';
import { grinderNeuralHydration } from '../grinderNeuralHydrationState';
import { applyRectifierHeavyRuntime } from '../grinderParamBridge/applyRectifierHeavyRuntime';
import { encodeGrinderPatchCommands } from '../grinderParamBridge/encodeGrinderPatchCommands';
import { rectifierHeavyInstallations } from '../grinderParamBridge/rectifierHeavyInstallationState';
import { syncGrinderPatchToAudio } from '../grinderParamBridge/syncGrinderPatchToAudio';
import { initGrinderSubscribers } from '../grinderSubscriber';
import { hydrateGrinderNeuralModelFromProject } from '../hydrateGrinderNeuralModelFromProject';
import { importGrinderNeuralModels } from '../importGrinderNeuralModels';
import { prepareOfflineGrinder } from '../prepareOfflineGrinder';
import { reconcileGrinderNeuralModelsFromProject } from '../reconcileGrinderNeuralModelsFromProject';
import { resetGrinderForProject } from '../resetGrinderForProject';
import { restoreGrinderNeuralLibrary } from '../restoreGrinderNeuralLibrary';

const mocks = vi.hoisted(() => ({
    resolveEligibleDeviceWriteTarget: vi.fn(),
    getEligibleDeviceParameterValues: vi.fn(),
    getTrackStoreState: vi.fn(),
    updateDevicePatch: vi.fn(),
    restoreGrinderNeuralLibraryResult: vi.fn(),
    pickFiles: vi.fn(),
    persistGrinderNeuralLibrary: vi.fn(),
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/stores')>();
    return {
        ...actual,
        resolveEligibleDeviceWriteTarget: mocks.resolveEligibleDeviceWriteTarget,
    };
});

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/useCases')>();
    return {
        ...actual,
        getEligibleDeviceParameterValues: mocks.getEligibleDeviceParameterValues,
        getTrackStoreState: mocks.getTrackStoreState,
    };
});

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        updateDevicePatch: mocks.updateDevicePatch,
    };
});

vi.mock('#/modules/Project/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Project/useCases')>();
    return {
        ...actual,
        pickFiles: mocks.pickFiles,
    };
});

vi.mock('../../repositories/neuralLibraryPersistence/persistGrinderNeuralLibrary', () => ({
    persistGrinderNeuralLibrary: mocks.persistGrinderNeuralLibrary,
}));

vi.mock('../../repositories/neuralLibraryPersistence/restoreGrinderNeuralLibrary', () => ({
    restoreGrinderNeuralLibraryResult: mocks.restoreGrinderNeuralLibraryResult,
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

const MODEL_A_DOCUMENT = {
    architecture: 'Linear',
    version: '0.5.4',
    sample_rate: 48_000,
    config: { receptive_field: 2, bias: false },
    weights: [0.25, -0.5],
};

const MODEL_B_DOCUMENT = {
    architecture: 'Linear',
    version: '0.5.4',
    sample_rate: 48_000,
    config: { receptive_field: 2, bias: false },
    weights: [0.75, 0.125],
};

function makeImportedEntry(name: string, document: typeof MODEL_A_DOCUMENT) {
    return parseGrinderNamFile({ file_name: `${name}.nam`, file_text: JSON.stringify(document) });
}

function makeSavedParams(entry: ReturnType<typeof makeImportedEntry>): Record<string, number> {
    return {
        neuralEnabled: 1,
        engineMode: 1,
        neuralModelMode: 1,
        ...Object.fromEntries(grinderNeuralProfileParams(entry.profile)),
    };
}

function makeLegacyScalarOnlyParams(entry: ReturnType<typeof makeImportedEntry>): Record<string, number> {
    const params = makeSavedParams(entry);
    for (const key of Object.keys(params)) {
        if (key.startsWith('neuralCustomModelDigest')) {
            delete params[key];
        }
    }
    return params;
}

function makeTrackWithDevices(trackId: string, devices: Device[]): Track {
    return {
        ...createTrack({ id: trackId, name: trackId, kind: 'audio' }),
        devices,
    };
}

type LifecyclePayload = { deviceId: string; deviceType: string };
type LifecycleEvent = 'audioDevice.loaded' | 'audioDevice.removed';

function createEventBus() {
    const listeners: Record<LifecycleEvent, Set<(payload: LifecyclePayload) => void>> = {
        'audioDevice.loaded': new Set(),
        'audioDevice.removed': new Set(),
    };
    return {
        on(event: LifecycleEvent, handler: (payload: LifecyclePayload) => void) {
            listeners[event].add(handler);
            return () => {
                listeners[event].delete(handler);
            };
        },
        emit(event: LifecycleEvent, payload: LifecyclePayload) {
            for (const handler of [...listeners[event]]) {
                handler(payload);
            }
        },
    };
}

function seedProjectDevice(trackId: string, device: Device): void {
    mocks.resolveEligibleDeviceWriteTarget.mockImplementation((deviceId: string) =>
        deviceId === device.id ? { status: 'eligible', trackId, deviceId } : { status: 'missing' }
    );
    mocks.getEligibleDeviceParameterValues.mockImplementation((deviceId: string) =>
        deviceId === device.id ? device.parameterValues : null
    );
    mocks.getTrackStoreState.mockReturnValue({
        tracks: [makeTrackWithDevices(trackId, [device])],
        selectedTrackId: null,
    });
}

describe('prepareOfflineGrinder', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        resetGrinderForProject();
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
        mocks.getTrackStoreState.mockReturnValue({ tracks: [], selectedTrackId: null });
    });

    afterEach(() => {
        resetGrinderForProject();
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
    });

    it('restores the neural library on cold start and applies the resolved NAM patch', async () => {
        const entry = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const parameterValues = makeSavedParams(entry);
        mocks.restoreGrinderNeuralLibraryResult.mockResolvedValueOnce({ ok: true, entries: [entry] });
        const applyPatch = vi.fn();

        const captured = captureOfflineGrinder({ deviceId: 'grinder-1', device: { parameterValues } });
        await prepareOfflineGrinder({ deviceId: 'grinder-1', captured, applyPatch });

        expect(restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1);
        expect(applyPatch).toHaveBeenCalledTimes(1);
        const sent = applyPatch.mock.calls[0]?.[0] as { neuralModelMode: string; modelJson: string };
        expect(sent.neuralModelMode).toBe('imported');
        expect(JSON.parse(sent.modelJson)).toEqual(MODEL_A_DOCUMENT);
    });

    it('resolves directly from a warm in-memory library without reading IndexedDB', async () => {
        const entry = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entry] });
        const applyPatch = vi.fn();

        const captured = captureOfflineGrinder({
            deviceId: 'grinder-1',
            device: { parameterValues: makeSavedParams(entry) },
        });
        await prepareOfflineGrinder({ deviceId: 'grinder-1', captured, applyPatch });

        expect(restoreGrinderNeuralLibraryResult).not.toHaveBeenCalled();
        expect(applyPatch).toHaveBeenCalledTimes(1);
        const sent = applyPatch.mock.calls[0]?.[0] as { modelJson: string } | undefined;
        if (!sent) {
            throw new Error('Expected applyPatch to receive the resolved neural patch');
        }
        expect(JSON.parse(sent.modelJson)).toEqual(MODEL_A_DOCUMENT);
    });

    it('skips hydration and IndexedDB restore for builtin-mode Grinder devices', async () => {
        const applyPatch = vi.fn();
        const captured = captureOfflineGrinder({
            deviceId: 'grinder-1',
            device: { parameterValues: { neuralModelMode: 0, neuralModelSlot: 2 } },
        });

        await prepareOfflineGrinder({ deviceId: 'grinder-1', captured, applyPatch });

        expect(restoreGrinderNeuralLibraryResult).not.toHaveBeenCalled();
        expect(applyPatch).not.toHaveBeenCalled();
    });

    it('fails fast with the library error when cold restore fails and the referenced NAM is missing', async () => {
        mocks.restoreGrinderNeuralLibraryResult.mockResolvedValueOnce({
            ok: false,
            error: { code: 'permission_denied', message: 'Storage access was denied.' },
        });
        const captured = captureOfflineGrinder({
            deviceId: 'grinder-1',
            device: { parameterValues: { neuralModelMode: 1, neuralCustomModelDigest0: 0x1234 } },
        });

        await expect(prepareOfflineGrinder({ deviceId: 'grinder-1', captured, applyPatch: vi.fn() })).rejects.toThrow(
            /Imported Grinder NAM content is unavailable.*Storage access was denied/
        );
    });

    it('fails fast when applyPatch is omitted for a Grinder carrying an imported NAM model', async () => {
        const entry = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entry] });
        const captured = captureOfflineGrinder({
            deviceId: 'grinder-1',
            device: { parameterValues: makeSavedParams(entry) },
        });

        await expect(prepareOfflineGrinder({ deviceId: 'grinder-1', captured })).rejects.toThrow(
            /requires a patch target/
        );
    });

    it('aborts promptly when the cancellation signal fires during cold library restore', async () => {
        const pendingRestore = Promise.withResolvers<{ ok: true; entries: [] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(pendingRestore.promise);
        const controller = new AbortController();
        const applyPatch = vi.fn();
        const captured = captureOfflineGrinder({
            deviceId: 'grinder-1',
            device: { parameterValues: { neuralModelMode: 1, neuralCustomModelDigest0: 0x1234 } },
        });

        const preparing = prepareOfflineGrinder({
            deviceId: 'grinder-1',
            captured,
            applyPatch,
            signal: controller.signal,
        });
        try {
            controller.abort();

            await expect(preparing).rejects.toThrow(/abort/i);
            expect(applyPatch).not.toHaveBeenCalled();
        } finally {
            pendingRestore.resolve({ ok: true, entries: [] });
            await restoreGrinderNeuralLibrary();
        }
    });

    it('fails fast with an ambiguity error when two library entries share a modelDigest with differing payloads', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const entryB = makeImportedEntry('amp-b', MODEL_B_DOCUMENT);
        const collidingB = {
            ...entryB,
            profile: { ...entryB.profile, modelDigest: entryA.profile.modelDigest },
        };
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [entryA, collidingB],
        });
        const applyPatch = vi.fn();

        const captured = captureOfflineGrinder({
            deviceId: 'grinder-ambiguous',
            device: { parameterValues: makeSavedParams(entryA) },
        });
        await expect(prepareOfflineGrinder({ deviceId: 'grinder-ambiguous', captured, applyPatch })).rejects.toThrow(
            /ambiguous/i
        );
        expect(applyPatch).not.toHaveBeenCalled();
    });

    it('captures from getTrackStoreState when prepareOfflineGrinder is called without a pre-captured snapshot', async () => {
        const entry = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entry] });
        seedProjectDevice('track-1', {
            id: 'grinder-live-read',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entry),
        });
        const applyPatch = vi.fn();

        await prepareOfflineGrinder({ deviceId: 'grinder-live-read', applyPatch });

        expect(applyPatch).toHaveBeenCalledTimes(1);
        const sent = applyPatch.mock.calls[0]?.[0] as { neuralModelMode: string; modelJson: string };
        expect(sent.neuralModelMode).toBe('imported');
        expect(JSON.parse(sent.modelJson)).toEqual(MODEL_A_DOCUMENT);
    });

    it('restores the neural library on cold start for a legacy scalar-only imported Grinder without digest words', async () => {
        const entry = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const legacyParams = makeLegacyScalarOnlyParams(entry);
        mocks.restoreGrinderNeuralLibraryResult.mockResolvedValueOnce({ ok: true, entries: [entry] });
        const applyPatch = vi.fn();

        const captured = captureOfflineGrinder({
            deviceId: 'grinder-legacy',
            device: { parameterValues: legacyParams },
        });
        await prepareOfflineGrinder({ deviceId: 'grinder-legacy', captured, applyPatch });

        expect(restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1);
        expect(applyPatch).toHaveBeenCalledTimes(1);
        const sent = applyPatch.mock.calls[0]?.[0] as { neuralModelMode: string; modelJson: string };
        expect(sent.neuralModelMode).toBe('imported');
        expect(JSON.parse(sent.modelJson)).toEqual(MODEL_A_DOCUMENT);
    });

    it('returns null from captureOfflineGrinder when device is explicitly null even if trackStore holds a matching Grinder', () => {
        const entry = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        seedProjectDevice('track-1', {
            id: 'grinder-explicit-null',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entry),
        });

        expect(captureOfflineGrinder({ deviceId: 'grinder-explicit-null', device: null })).toBeNull();
    });

    it('detaches captured parameterValues via structuredClone so later in-place mutations do not affect offline hydration', async () => {
        const entry = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entry] });
        const parameterValues = makeSavedParams(entry);
        const captured = captureOfflineGrinder({ deviceId: 'grinder-mutated', device: { parameterValues } });

        // Mutate caller-owned object in place immediately after capture.
        parameterValues.neuralModelMode = 0;
        parameterValues.neuralCustomModelDigest0 = 0;

        const applyPatch = vi.fn();
        await prepareOfflineGrinder({ deviceId: 'grinder-mutated', captured, applyPatch });

        expect(applyPatch).toHaveBeenCalledTimes(1);
        const sent = applyPatch.mock.calls[0]?.[0] as { neuralModelMode: string; modelJson: string };
        expect(sent.neuralModelMode).toBe('imported');
        expect(JSON.parse(sent.modelJson)).toEqual(MODEL_A_DOCUMENT);
    });

    it('resolves cleanly without calling applyPatch when a legacy scalar-only imported Grinder is absent from the library', async () => {
        const entry = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [] });
        const legacyParams = {
            neuralEnabled: 1,
            engineMode: 1,
            neuralModelMode: 1,
            ...Object.fromEntries(grinderNeuralProfileParams({ ...entry.profile, model: null, modelDigest: null })),
        };
        const captured = captureOfflineGrinder({
            deviceId: 'grinder-legacy-absent',
            device: { parameterValues: legacyParams },
        });
        const applyPatch = vi.fn();

        await expect(
            prepareOfflineGrinder({ deviceId: 'grinder-legacy-absent', captured, applyPatch })
        ).resolves.toBeUndefined();
        expect(applyPatch).not.toHaveBeenCalled();
    });

    it('fails fast on cold boot and repeat renders for a legacy scalar-only imported Grinder when IndexedDB restore fails', async () => {
        const entry = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const legacyParams = makeLegacyScalarOnlyParams(entry);
        mocks.restoreGrinderNeuralLibraryResult.mockResolvedValueOnce({
            ok: false,
            error: { code: 'permission_denied', message: 'Storage access was denied.' },
        });
        const captured = captureOfflineGrinder({
            deviceId: 'grinder-legacy-restore-failed',
            device: { parameterValues: legacyParams },
        });
        const applyPatch = vi.fn();

        // Cold boot: IndexedDB restore fails, so offline prepare must fail fast rather than silently rendering scalar substitute.
        await expect(
            prepareOfflineGrinder({ deviceId: 'grinder-legacy-restore-failed', captured, applyPatch })
        ).rejects.toThrow(/Imported Grinder NAM content is unavailable.*Storage access was denied/);
        expect(applyPatch).not.toHaveBeenCalled();
        expect(restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1);

        // Repeat render after hydrated: true (even after UI error banner clears) must continue to fail fast instead of returning early.
        setGrinderNeuralLibraryState({ error: null });
        await expect(
            prepareOfflineGrinder({ deviceId: 'grinder-legacy-restore-failed', captured, applyPatch })
        ).rejects.toThrow(/Imported Grinder NAM content is unavailable.*Storage access was denied/);
        expect(applyPatch).not.toHaveBeenCalled();
        expect(restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1);
    });

    it('resolves cleanly on cold boot and repeat renders for a legacy scalar-only imported Grinder when restore succeeds with an empty library', async () => {
        const entry = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const legacyParams = makeLegacyScalarOnlyParams(entry);
        mocks.restoreGrinderNeuralLibraryResult.mockResolvedValueOnce({ ok: true, entries: [] });
        const captured = captureOfflineGrinder({
            deviceId: 'grinder-legacy-empty-ok',
            device: { parameterValues: legacyParams },
        });
        const applyPatch = vi.fn();

        await expect(
            prepareOfflineGrinder({ deviceId: 'grinder-legacy-empty-ok', captured, applyPatch })
        ).resolves.toBeUndefined();
        expect(grinderNeuralLibraryStore.value?.restoreError).toBeNull();
        await expect(
            prepareOfflineGrinder({ deviceId: 'grinder-legacy-empty-ok', captured, applyPatch })
        ).resolves.toBeUndefined();
        expect(restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1);
        expect(applyPatch).not.toHaveBeenCalled();
    });

    it('resolves cleanly for a legacy scalar-only imported Grinder when a non-restore UI error is present and restoreError is null', async () => {
        const entry = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [],
            error: 'Failed to import neural model',
            restoreError: null,
        });
        const captured = captureOfflineGrinder({
            deviceId: 'grinder-legacy-ui-error-only',
            device: { parameterValues: makeLegacyScalarOnlyParams(entry) },
        });
        const applyPatch = vi.fn();

        await expect(
            prepareOfflineGrinder({ deviceId: 'grinder-legacy-ui-error-only', captured, applyPatch })
        ).resolves.toBeUndefined();
        expect(applyPatch).not.toHaveBeenCalled();
    });

    it('keeps explicit captured: null distinct from undefined without falling back to live trackStore', async () => {
        const entry = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [entry],
        });
        seedProjectDevice('track-1', {
            id: 'grinder-explicit-null',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entry),
        });
        const applyPatch = vi.fn();

        await prepareOfflineGrinder({ deviceId: 'grinder-explicit-null', captured: null, applyPatch });
        expect(applyPatch).not.toHaveBeenCalled();

        // Positive control: omitting captured (undefined) falls back to live trackStore and hydrates.
        await prepareOfflineGrinder({ deviceId: 'grinder-explicit-null', applyPatch });
        expect(applyPatch).toHaveBeenCalledTimes(1);
    });

    it('ignores a non-Grinder device sharing the same deviceId even when it carries imported Grinder parameter keys', async () => {
        const entry = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [entry],
        });
        seedProjectDevice('track-1', {
            id: 'shared-non-grinder-id',
            name: 'EQ',
            type: 'eq',
            bypassed: false,
            parameterValues: makeSavedParams(entry),
        });
        const applyPatch = vi.fn();

        expect(captureOfflineGrinder({ deviceId: 'shared-non-grinder-id' })).toBeNull();
        await expect(prepareOfflineGrinder({ deviceId: 'shared-non-grinder-id', applyPatch })).resolves.toBeUndefined();
        expect(applyPatch).not.toHaveBeenCalled();
    });
});

describe('live Grinder NAM reload hydration', () => {
    let loggerWarn: ReturnType<typeof vi.fn<(...args: unknown[]) => void>>;
    let disposeSubscribers: (() => void) | undefined;

    beforeEach(() => {
        vi.resetAllMocks();
        resetGrinderForProject();
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
        loggerWarn = vi.fn<(...args: unknown[]) => void>();
    });

    afterEach(() => {
        disposeSubscribers?.();
        disposeSubscribers = undefined;
        vi.restoreAllMocks();
        resetGrinderForProject();
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it('restores the library and hydrates a live GrinderNode web-only on audioDevice.loaded without mounting GrinderPanel', async () => {
        const entry = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const pendingRestore = Promise.withResolvers<{ ok: true; entries: (typeof entry)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(pendingRestore.promise);
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entry),
        });

        const bus = createEventBus();
        disposeSubscribers = initGrinderSubscribers({ eventBus: bus, logger: { warn: loggerWarn } });

        bus.emit('audioDevice.loaded', { deviceId: 'grinder-1', deviceType: 'grinder' });
        expect(updateDevicePatch).not.toHaveBeenCalled();

        pendingRestore.resolve({ ok: true, entries: [entry] });
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));

        expect(updateDevicePatch).toHaveBeenCalledWith(
            'track-1',
            'grinder-1',
            expect.objectContaining({
                neuralModelMode: 'imported',
                modelJson: expect.any(String),
            }),
            { webOnly: true }
        );
        const sent = vi.mocked(updateDevicePatch).mock.calls[0]?.[2] as { modelJson: string };
        expect(JSON.parse(sent.modelJson)).toEqual(MODEL_A_DOCUMENT);
        expect(getGrinderState('grinder-1').patch.neuralModelName).toBe(entry.name);
        expect(getGrinderState('grinder-1').patch.neuralModelProfile?.model).not.toBeNull();
    });

    it('deduplicates concurrent IndexedDB restores when two Grinder devices load simultaneously', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const entryB = makeImportedEntry('amp-b', MODEL_B_DOCUMENT);
        const pendingRestore = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(pendingRestore.promise);

        const deviceA: Device = {
            id: 'grinder-a',
            name: 'Grinder A',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        };
        const deviceB: Device = {
            id: 'grinder-b',
            name: 'Grinder B',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryB),
        };
        mocks.resolveEligibleDeviceWriteTarget.mockImplementation((id: string) => ({
            status: 'eligible',
            trackId: 'track-1',
            deviceId: id,
        }));
        mocks.getEligibleDeviceParameterValues.mockImplementation((id: string) =>
            id === 'grinder-a' ? deviceA.parameterValues : deviceB.parameterValues
        );
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [makeTrackWithDevices('track-1', [deviceA, deviceB])],
            selectedTrackId: null,
        });

        const bus = createEventBus();
        disposeSubscribers = initGrinderSubscribers({ eventBus: bus, logger: { warn: loggerWarn } });

        bus.emit('audioDevice.loaded', { deviceId: 'grinder-a', deviceType: 'grinder' });
        bus.emit('audioDevice.loaded', { deviceId: 'grinder-b', deviceType: 'grinder' });
        try {
            await vi.waitFor(() => expect(restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1));
        } finally {
            pendingRestore.resolve({ ok: true, entries: [entryA, entryB] });
        }

        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(2));
        expect(restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1);
    });

    it('drops stale async hydration when the device is removed while restore is in flight', async () => {
        const entry = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const pendingRestore = Promise.withResolvers<{ ok: true; entries: (typeof entry)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(pendingRestore.promise);
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entry),
        });

        const bus = createEventBus();
        disposeSubscribers = initGrinderSubscribers({ eventBus: bus, logger: { warn: loggerWarn } });

        bus.emit('audioDevice.loaded', { deviceId: 'grinder-1', deviceType: 'grinder' });
        bus.emit('audioDevice.removed', { deviceId: 'grinder-1', deviceType: 'grinder' });

        pendingRestore.resolve({ ok: true, entries: [entry] });
        await vi.waitFor(() => expect(grinderNeuralLibraryStore.value?.hydrated).toBe(true));

        expect(updateDevicePatch).not.toHaveBeenCalled();
    });

    it('drops stale async hydration after resetGrinderForProject even if the new project reuses the device id and generation', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const entryB = makeImportedEntry('amp-b', MODEL_B_DOCUMENT);
        const pendingRestore = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(pendingRestore.promise);
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });

        const bus = createEventBus();
        disposeSubscribers = initGrinderSubscribers({ eventBus: bus, logger: { warn: loggerWarn } });

        // First project starts hydration on grinder-1 (generation 1, epoch N).
        bus.emit('audioDevice.loaded', { deviceId: 'grinder-1', deviceType: 'grinder' });
        resetGrinderForProject();
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);

        // New project reuses grinder-1 with model B and starts generation 1 in epoch N+1.
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryB),
        });
        bus.emit('audioDevice.loaded', { deviceId: 'grinder-1', deviceType: 'grinder' });

        // Both generations are 1, so only projectEpoch fences the stale first-project run from firing a second forced patch.
        pendingRestore.resolve({ ok: true, entries: [entryA, entryB] });
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));

        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        const sent = vi.mocked(updateDevicePatch).mock.calls[0]?.[2] as { modelJson: string };
        expect(JSON.parse(sent.modelJson)).toEqual(MODEL_B_DOCUMENT);
    });

    it('honors a user switching to another model while async restore is in flight', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const entryB = makeImportedEntry('amp-b', MODEL_B_DOCUMENT);
        const pendingRestore = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(pendingRestore.promise);
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });

        const bus = createEventBus();
        disposeSubscribers = initGrinderSubscribers({ eventBus: bus, logger: { warn: loggerWarn } });

        bus.emit('audioDevice.loaded', { deviceId: 'grinder-1', deviceType: 'grinder' });
        // User switches to model B before IndexedDB finishes restoring.
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryB),
        });

        pendingRestore.resolve({ ok: true, entries: [entryA, entryB] });
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));

        const sent = vi.mocked(updateDevicePatch).mock.calls[0]?.[2] as { modelJson: string };
        expect(JSON.parse(sent.modelJson)).toEqual(MODEL_B_DOCUMENT);
    });

    it('warns without rejecting when the referenced NAM model is missing during live reload', async () => {
        mocks.restoreGrinderNeuralLibraryResult.mockResolvedValueOnce({ ok: true, entries: [] });
        seedProjectDevice('track-1', {
            id: 'grinder-missing',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 1, neuralCustomModelDigest0: 0x1234 },
        });

        const bus = createEventBus();
        disposeSubscribers = initGrinderSubscribers({ eventBus: bus, logger: { warn: loggerWarn } });

        bus.emit('audioDevice.loaded', { deviceId: 'grinder-missing', deviceType: 'grinder' });
        await vi.waitFor(() => expect(loggerWarn).toHaveBeenCalledTimes(1));

        expect(loggerWarn).toHaveBeenCalledWith(expect.stringContaining('Imported Grinder NAM content is unavailable'));
        expect(updateDevicePatch).not.toHaveBeenCalled();
    });

    it('reconciles on CRDT changes without resending on unrelated edits, and re-hydrates after builtin undo', async () => {
        const entry = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entry] });
        const importedParams = makeSavedParams(entry);
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: importedParams,
        });

        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));

        // Unrelated knob edit keeps the same digest: must not re-post the patch.
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { ...importedParams, bass: 6.5 },
        });
        reconcileGrinderNeuralModelsFromProject();
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);

        // Switch to builtin via CRDT pushes builtin patch + neuralModelSlot, updates store, and clears hydrated digest.
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 0, neuralModelSlot: 1, gain: 2.5 },
        });
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(2));
        expect(updateDevicePatch).toHaveBeenNthCalledWith(2, 'track-1', 'grinder-1', {
            neuralModelMode: 'builtin',
            neuralModelSlot: 1,
        });
        expect(getGrinderState('grinder-1').patch.gain).toBe(2.5);
        expect(getGrinderState('grinder-1').patch.neuralModelSource).toBe('builtin');

        // Repeated reconciliation while already builtin is a no-op.
        reconcileGrinderNeuralModelsFromProject();
        expect(updateDevicePatch).toHaveBeenCalledTimes(2);

        // Undo back to imported re-hydrates it on both Web Audio and Native (3-arg call).
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: importedParams,
        });
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(3));
        expect(vi.mocked(updateDevicePatch).mock.calls[2]).toHaveLength(3);
        expect(getEligibleDeviceParameterValues).toHaveBeenCalled();
        expect(getTrackStoreState).toHaveBeenCalled();
    });

    it('preserves in-flight grinderStore knob edits on unrelated CRDT reconciliation when digest is already hydrated', async () => {
        const entry = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entry] });
        const importedParams = { ...makeSavedParams(entry), gain: 4 };
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: importedParams,
        });

        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));
        expect(getGrinderState('grinder-1').patch.gain).toBe(4);

        // Simulate an in-flight RAF-deferred knob drag in grinderStore before CRDT persists it.
        setGrinderParam('grinder-1', 'gain', 8.5);
        reconcileGrinderNeuralModelsFromProject();

        expect(getGrinderState('grinder-1').patch.gain).toBe(8.5);
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
    });

    it('deduplicates unavailable capture warnings and store writes across repeated CRDT reconciliations', async () => {
        const appLoggerWarn = vi.spyOn(appLogger, 'warn').mockImplementation(() => {});
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [] });
        seedProjectDevice('track-1', {
            id: 'grinder-missing',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 1, neuralCustomModelDigest0: 0x1234, gain: 3 },
        });

        const bus = createEventBus();
        disposeSubscribers = initGrinderSubscribers({ eventBus: bus, logger: { warn: loggerWarn } });

        // First forced load warns and projects unavailable state once.
        bus.emit('audioDevice.loaded', { deviceId: 'grinder-missing', deviceType: 'grinder' });
        await vi.waitFor(() => expect(loggerWarn).toHaveBeenCalledTimes(1));

        // Unrelated knob drag in store + repeated CRDT reconciliation must NOT re-warn on appLogger or clobber store.
        setGrinderParam('grinder-missing', 'gain', 7.5);
        reconcileGrinderNeuralModelsFromProject();
        expect(appLoggerWarn).toHaveBeenCalledTimes(0);
        expect(getGrinderState('grinder-missing').patch.gain).toBe(7.5);

        // Changing the referenced digest re-warns once on appLogger for the new missing model.
        seedProjectDevice('track-1', {
            id: 'grinder-missing',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 1, neuralCustomModelDigest0: 0x5678, gain: 3 },
        });
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(appLoggerWarn).toHaveBeenCalledTimes(1));
        expect(appLoggerWarn).toHaveBeenCalledWith(
            expect.stringContaining('Imported Grinder NAM content is unavailable')
        );
        expect(getGrinderState('grinder-missing').patch.gain).toBe(3);

        // Repeating reconciliation for the new digest does not warn a second time.
        reconcileGrinderNeuralModelsFromProject();
        expect(appLoggerWarn).toHaveBeenCalledTimes(1);
    });

    it('fences an in-flight forced load restore when syncGrinderPatchToAudio explicitly switches models', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const entryB = makeImportedEntry('amp-b', MODEL_B_DOCUMENT);
        const pendingRestore = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(pendingRestore.promise);
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });

        const bus = createEventBus();
        disposeSubscribers = initGrinderSubscribers({ eventBus: bus, logger: { warn: loggerWarn } });
        bus.emit('audioDevice.loaded', { deviceId: 'grinder-1', deviceType: 'grinder' });

        // Explicit user model switch to model B happens while IndexedDB restore is still pending.
        const explicitPatchCalls: Record<string, unknown>[] = [];
        syncGrinderPatchToAudio({
            patch: migrateGrinderPatch({
                ...DEFAULT_PATCH,
                neuralModelSource: 'imported',
                neuralModelProfile: entryB.profile,
            }),
            ref: { trackId: 'track-1', deviceId: 'grinder-1' },
            persist_device_param: vi.fn(),
            update_device_param: vi.fn(),
            update_device_patch: (_trackId, _deviceId, patch) => {
                explicitPatchCalls.push(patch);
            },
            resolve_eligible_device_write_target: () => ({
                status: 'eligible',
                trackId: 'track-1',
                deviceId: 'grinder-1',
            }),
        });
        expect(explicitPatchCalls).toHaveLength(1);

        // Update project truth to B as persisted by syncGrinderPatchToAudio.
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryB),
        });

        // Cold restore completes: must be fenced and must NOT send a duplicate updateDevicePatch.
        pendingRestore.resolve({ ok: true, entries: [entryA, entryB] });
        await vi.waitFor(() => expect(grinderNeuralLibraryStore.value?.hydrated).toBe(true));
        expect(updateDevicePatch).not.toHaveBeenCalled();

        // Subsequent CRDT reconciliation for the same digest B is also a no-op.
        reconcileGrinderNeuralModelsFromProject();
        expect(updateDevicePatch).not.toHaveBeenCalled();
    });

    it('coordinates applyRectifierHeavyRuntime undo back to an imported NAM so reconciliation does not race it', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });
        const encoded = encodeGrinderPatchCommands(
            migrateGrinderPatch({
                ...DEFAULT_PATCH,
                neuralModelSource: 'imported',
                neuralModelProfile: entryA.profile,
            })
        );
        const beforeValues = Object.fromEntries(
            encoded.flatMap((cmd) => (cmd.kind === 'parameter' ? [[cmd.key, cmd.value]] : []))
        );
        const device: Device = {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: beforeValues,
        };
        seedProjectDevice('track-1', device);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [device])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const play = vi.fn(async () => {});
        await applyRectifierHeavyRuntime(
            {
                trackId: 'track-1',
                deviceId: 'grinder-1',
                presetId: 'gr-rectifier-heavy' as const,
                direction: 'undo' as const,
                deviceIds: ['grinder-1'],
                ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
                before: beforeValues,
                after: { neuralModelMode: 0, neuralModelSlot: 0 },
            },
            { play, readEffectiveValue: () => undefined }
        );

        expect(play).toHaveBeenCalledTimes(1);

        // Reconciliation microtask runs after undo commit: must NOT emit a competing updateDevicePatch.
        reconcileGrinderNeuralModelsFromProject();
        expect(updateDevicePatch).not.toHaveBeenCalled();
    });

    it('rolls back hydration when applyRectifierHeavyRuntime rejects, and fences rollback after explicit sync or project reset', async () => {
        vi.spyOn(appLogger, 'error').mockImplementation(() => {});
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const entryB = makeImportedEntry('amp-b', MODEL_B_DOCUMENT);
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [entryA, entryB],
        });
        const encoded = encodeGrinderPatchCommands(
            migrateGrinderPatch({
                ...DEFAULT_PATCH,
                neuralModelSource: 'imported',
                neuralModelProfile: entryA.profile,
            })
        );
        const beforeValues = Object.fromEntries(
            encoded.flatMap((cmd) => (cmd.kind === 'parameter' ? [[cmd.key, cmd.value]] : []))
        );
        const device: Device = {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: beforeValues,
        };
        const undoPayload = {
            trackId: 'track-1',
            deviceId: 'grinder-1',
            presetId: 'gr-rectifier-heavy' as const,
            direction: 'undo' as const,
            deviceIds: ['grinder-1'],
            ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
            before: beforeValues,
            after: { neuralModelMode: 0, neuralModelSlot: 0 },
        };

        seedProjectDevice('track-1', device);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [device])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        // (a) Rejected preset play with no superseding sync rolls back lastHydratedDigest while preserving
        // importedActive because targetIsImported was true (even though hadImportedActive started false).
        expect(grinderNeuralHydration.needsBuiltinRevert('grinder-1')).toBe(false);
        await applyRectifierHeavyRuntime(undoPayload, {
            play: vi.fn(async () => {
                throw new Error('live audio refused');
            }),
            readEffectiveValue: () => undefined,
        });
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-1')).toBeUndefined();
        expect(grinderNeuralHydration.needsBuiltinRevert('grinder-1')).toBe(true);
        expect(notifyUser).toHaveBeenCalledTimes(1);

        // Because importedActive was preserved via targetIsImported, a subsequent CRDT builtin revert still fires.
        seedProjectDevice('track-1', {
            ...device,
            parameterValues: { neuralModelMode: 0, neuralModelSlot: 2 },
        });
        reconcileGrinderNeuralModelsFromProject();
        expect(updateDevicePatch).toHaveBeenCalledWith('track-1', 'grinder-1', {
            neuralModelMode: 'builtin',
            neuralModelSlot: 2,
        });
        vi.mocked(updateDevicePatch).mockClear();
        seedProjectDevice('track-1', device);

        // (b) Superseding explicit sync fences a stale preset rejection without clearing digest or popping a false toast.
        vi.mocked(notifyUser).mockClear();
        const supersededPlay = Promise.withResolvers<void>();
        const supersededRun = applyRectifierHeavyRuntime(undoPayload, {
            play: () => supersededPlay.promise,
            readEffectiveValue: () => undefined,
        });
        syncGrinderPatchToAudio({
            patch: migrateGrinderPatch({
                ...DEFAULT_PATCH,
                neuralModelSource: 'imported',
                neuralModelProfile: entryB.profile,
            }),
            ref: { trackId: 'track-1', deviceId: 'grinder-1' },
            persist_device_param: vi.fn(),
            update_device_param: vi.fn(),
            update_device_patch: vi.fn(),
            resolve_eligible_device_write_target: () => ({
                status: 'eligible',
                trackId: 'track-1',
                deviceId: 'grinder-1',
            }),
        });
        supersededPlay.reject(new Error('stale preset rejected'));
        await supersededRun;
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-1')).toBe(entryB.profile.modelDigest);
        expect(notifyUser).not.toHaveBeenCalled();

        // (c) Project switch clears installation tracking and fences stale rejection even when Project B reuses syncGeneration 1.
        resetGrinderForProject();
        vi.mocked(notifyUser).mockClear();
        const crossProjectPlay = Promise.withResolvers<void>();
        const crossProjectRun = applyRectifierHeavyRuntime(undoPayload, {
            play: () => crossProjectPlay.promise,
            readEffectiveValue: () => undefined,
        });
        expect(rectifierHeavyInstallations.size).toBe(1);
        resetGrinderForProject();
        expect(rectifierHeavyInstallations.size).toBe(0);
        grinderNeuralHydration.recordExplicitSync('grinder-1', entryB.profile.modelDigest ?? 'project-b');
        crossProjectPlay.reject(new Error('old project rejected'));
        await crossProjectRun;
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-1')).toBe(entryB.profile.modelDigest);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('re-hydrates a freshly loaded worklet web-only even when the Grinder digest was already hydrated', async () => {
        const entry = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entry] });
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entry),
        });

        // Initial CRDT reconciliation hydrates digest A on dual channel.
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));
        expect(vi.mocked(updateDevicePatch).mock.calls[0]).toHaveLength(3);

        // Fresh Web Audio worklet finishes loading later -> must still receive web-only patch.
        const bus = createEventBus();
        disposeSubscribers = initGrinderSubscribers({ eventBus: bus, logger: { warn: loggerWarn } });
        bus.emit('audioDevice.loaded', { deviceId: 'grinder-1', deviceType: 'grinder' });

        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(2));
        expect(updateDevicePatch).toHaveBeenNthCalledWith(
            2,
            'track-1',
            'grinder-1',
            expect.objectContaining({ neuralModelMode: 'imported', modelJson: expect.any(String) }),
            { webOnly: true }
        );
    });

    it('restores the neural library on cold live reload for a legacy scalar-only imported Grinder without digest words', async () => {
        const entry = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        mocks.restoreGrinderNeuralLibraryResult.mockResolvedValueOnce({ ok: true, entries: [entry] });
        seedProjectDevice('track-1', {
            id: 'grinder-legacy-live',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeLegacyScalarOnlyParams(entry),
        });

        const bus = createEventBus();
        disposeSubscribers = initGrinderSubscribers({ eventBus: bus, logger: { warn: loggerWarn } });
        bus.emit('audioDevice.loaded', { deviceId: 'grinder-legacy-live', deviceType: 'grinder' });

        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));
        expect(restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1);
        expect(updateDevicePatch).toHaveBeenCalledWith(
            'track-1',
            'grinder-legacy-live',
            expect.objectContaining({ neuralModelMode: 'imported', modelJson: expect.any(String) }),
            { webOnly: true }
        );
        const sent = vi.mocked(updateDevicePatch).mock.calls[0]?.[2] as { modelJson: string };
        expect(JSON.parse(sent.modelJson)).toEqual(MODEL_A_DOCUMENT);
    });

    it('isolates concurrent cold restore fences between CRDT reconciliation and audioDevice.loaded in both directions', async () => {
        const entry = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entry),
        });
        const bus = createEventBus();
        disposeSubscribers = initGrinderSubscribers({ eventBus: bus, logger: { warn: loggerWarn } });

        // Direction 1: CRDT reconcile starts first, audioDevice.loaded arrives while restore is pending.
        const pending1 = Promise.withResolvers<{ ok: true; entries: (typeof entry)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(pending1.promise);
        reconcileGrinderNeuralModelsFromProject();
        bus.emit('audioDevice.loaded', { deviceId: 'grinder-1', deviceType: 'grinder' });
        pending1.resolve({ ok: true, entries: [entry] });
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(2));
        const dir1Calls = vi.mocked(updateDevicePatch).mock.calls;
        expect(dir1Calls.some((call) => call.length === 3)).toBe(true);
        expect(dir1Calls.some((call) => call.length === 4 && (call[3] as { webOnly?: boolean }).webOnly === true)).toBe(
            true
        );

        // Direction 2: audioDevice.loaded starts first, CRDT reconcile arrives while restore is pending.
        vi.mocked(updateDevicePatch).mockClear();
        resetGrinderForProject();
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
        const pending2 = Promise.withResolvers<{ ok: true; entries: (typeof entry)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(pending2.promise);
        bus.emit('audioDevice.loaded', { deviceId: 'grinder-1', deviceType: 'grinder' });
        reconcileGrinderNeuralModelsFromProject();
        pending2.resolve({ ok: true, entries: [entry] });
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(2));
        const dir2Calls = vi.mocked(updateDevicePatch).mock.calls;
        expect(dir2Calls.some((call) => call.length === 3)).toBe(true);
        expect(dir2Calls.some((call) => call.length === 4 && (call[3] as { webOnly?: boolean }).webOnly === true)).toBe(
            true
        );
    });

    it('preserves imported-active tracking across unavailable and ambiguous issues so later builtin revert still syncs live audio', async () => {
        const appLoggerWarn = vi.spyOn(appLogger, 'warn').mockImplementation(() => {});
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const entryB = makeImportedEntry('amp-b', MODEL_B_DOCUMENT);
        const collidingB = {
            ...entryB,
            profile: { ...entryB.profile, modelDigest: entryA.profile.modelDigest },
        };
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });

        // Start hydrated on A.
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));

        // Transition to unavailable digest -> warns, does NOT clear imported-active state.
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 1, neuralCustomModelDigest0: 0x9999 },
        });
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(appLoggerWarn).toHaveBeenCalledTimes(1));

        // Transition to builtin -> must still push builtin patch + neuralModelSlot.
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 0, neuralModelSlot: 2, gain: 3.5 },
        });
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(2));
        expect(updateDevicePatch).toHaveBeenNthCalledWith(2, 'track-1', 'grinder-1', {
            neuralModelMode: 'builtin',
            neuralModelSlot: 2,
        });
        expect(getGrinderState('grinder-1').patch.gain).toBe(3.5);

        // Now hydrate A again, hit an ambiguous library collision, then revert to builtin.
        vi.mocked(updateDevicePatch).mockClear();
        appLoggerWarn.mockClear();
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));

        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [entryA, collidingB],
        });
        grinderNeuralHydration.markIssue('grinder-1', 'force-recheck');
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(appLoggerWarn).toHaveBeenCalledWith(expect.stringContaining('ambiguous')));

        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 0, neuralModelSlot: 1 },
        });
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(2));
        expect(updateDevicePatch).toHaveBeenNthCalledWith(2, 'track-1', 'grinder-1', {
            neuralModelMode: 'builtin',
            neuralModelSlot: 1,
        });
    });

    it('reverts to builtin and fences stale cold restore when project switches to builtin mid-restore', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const pendingRestore = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(pendingRestore.promise);
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });

        const bus = createEventBus();
        disposeSubscribers = initGrinderSubscribers({ eventBus: bus, logger: { warn: loggerWarn } });
        bus.emit('audioDevice.loaded', { deviceId: 'grinder-1', deviceType: 'grinder' });

        // Project switches to builtin while IndexedDB restore is still pending.
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 0, neuralModelSlot: 2, gain: 6 },
        });
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));
        expect(updateDevicePatch).toHaveBeenCalledWith('track-1', 'grinder-1', {
            neuralModelMode: 'builtin',
            neuralModelSlot: 2,
        });
        expect(getGrinderState('grinder-1').patch.gain).toBe(6);

        // Stale cold restore resolves afterwards -> must be fenced and NOT re-apply model A.
        pendingRestore.resolve({ ok: true, entries: [entryA] });
        await vi.waitFor(() => expect(grinderNeuralLibraryStore.value?.hydrated).toBe(true));
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
    });

    it('reverts to builtin with slot when CRDT omits neuralModelMode key', async () => {
        const entry = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entry] });
        seedProjectDevice('track-1', {
            id: 'grinder-omitted-mode',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entry),
        });

        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));
        expect(getGrinderState('grinder-omitted-mode').patch.neuralModelSource).toBe('imported');

        // CRDT undo / peer sync omits neuralModelMode entirely and supplies only neuralModelSlot.
        seedProjectDevice('track-1', {
            id: 'grinder-omitted-mode',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelSlot: 2 },
        });
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(2));

        expect(updateDevicePatch).toHaveBeenNthCalledWith(2, 'track-1', 'grinder-omitted-mode', {
            neuralModelMode: 'builtin',
            neuralModelSlot: 2,
        });
        expect(getGrinderState('grinder-omitted-mode').patch.neuralModelSource).toBe('builtin');
    });

    it('preserves importedActive across warm-library unavailable, ambiguous, legacy none, and model-less explicit syncs so builtin revert fires', async () => {
        const appLoggerWarn = vi.spyOn(appLogger, 'warn').mockImplementation(() => {});
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const entryB = makeImportedEntry('amp-b', MODEL_B_DOCUMENT);
        const collidingB = {
            ...entryB,
            profile: { ...entryB.profile, modelDigest: entryA.profile.modelDigest },
        };

        // 1. Warm-library load of unavailable capture -> revert to builtin.
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [] });
        seedProjectDevice('track-1', {
            id: 'grinder-warm-missing',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 1, neuralCustomModelDigest0: 0x1111 },
        });
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(appLoggerWarn).toHaveBeenCalledTimes(1));
        seedProjectDevice('track-1', {
            id: 'grinder-warm-missing',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 0, neuralModelSlot: 1 },
        });
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));
        expect(updateDevicePatch).toHaveBeenLastCalledWith('track-1', 'grinder-warm-missing', {
            neuralModelMode: 'builtin',
            neuralModelSlot: 1,
        });

        // 2. Warm-library load of ambiguous capture -> revert to builtin.
        vi.mocked(updateDevicePatch).mockClear();
        appLoggerWarn.mockClear();
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [entryA, collidingB],
        });
        seedProjectDevice('track-1', {
            id: 'grinder-warm-ambig',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(appLoggerWarn).toHaveBeenCalledTimes(1));
        seedProjectDevice('track-1', {
            id: 'grinder-warm-ambig',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 0, neuralModelSlot: 2 },
        });
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));
        expect(updateDevicePatch).toHaveBeenLastCalledWith('track-1', 'grinder-warm-ambig', {
            neuralModelMode: 'builtin',
            neuralModelSlot: 2,
        });

        // 3. Warm-library legacy scalar-only capture absent from library (resolved status === 'none') -> revert to builtin.
        vi.mocked(updateDevicePatch).mockClear();
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [] });
        seedProjectDevice('track-1', {
            id: 'grinder-legacy-none',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeLegacyScalarOnlyParams(entryA),
        });
        reconcileGrinderNeuralModelsFromProject();
        seedProjectDevice('track-1', {
            id: 'grinder-legacy-none',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 0, neuralModelSlot: 1 },
        });
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));
        expect(updateDevicePatch).toHaveBeenLastCalledWith('track-1', 'grinder-legacy-none', {
            neuralModelMode: 'builtin',
            neuralModelSlot: 1,
        });

        // 4. Model-less imported syncGrinderPatchToAudio -> revert to builtin.
        vi.mocked(updateDevicePatch).mockClear();
        syncGrinderPatchToAudio({
            patch: migrateGrinderPatch({
                ...DEFAULT_PATCH,
                neuralModelSource: 'imported',
                neuralModelProfile: { ...entryA.profile, model: null },
            }),
            ref: { trackId: 'track-1', deviceId: 'grinder-modelless' },
            persist_device_param: vi.fn(),
            update_device_param: vi.fn(),
            update_device_patch: vi.fn(),
            resolve_eligible_device_write_target: () => ({
                status: 'eligible',
                trackId: 'track-1',
                deviceId: 'grinder-modelless',
            }),
        });
        seedProjectDevice('track-1', {
            id: 'grinder-modelless',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 0, neuralModelSlot: 2 },
        });
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));
        expect(updateDevicePatch).toHaveBeenLastCalledWith('track-1', 'grinder-modelless', {
            neuralModelMode: 'builtin',
            neuralModelSlot: 2,
        });
    });

    it('does not wipe importedActive or dualGeneration when audioDevice.loaded fires on a built-in Grinder', async () => {
        vi.spyOn(appLogger, 'error').mockImplementation(() => {});
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });

        // Start hydrated with model A.
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));

        // Project switches to builtin, and audioDevice.loaded arrives BEFORE deferred CRDT reconcile microtask.
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 0, neuralModelSlot: 2 },
        });
        const bus = createEventBus();
        disposeSubscribers = initGrinderSubscribers({ eventBus: bus, logger: { warn: loggerWarn } });
        const dualTokenBeforeLoad = grinderNeuralHydration.begin('grinder-1', 'dual');
        bus.emit('audioDevice.loaded', { deviceId: 'grinder-1', deviceType: 'grinder' });
        expect(grinderNeuralHydration.isCurrent('grinder-1', dualTokenBeforeLoad)).toBe(true);
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);

        // Deferred CRDT reconcile microtask runs now -> MUST still revert Native + grinderStore.
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(2));
        expect(updateDevicePatch).toHaveBeenNthCalledWith(2, 'track-1', 'grinder-1', {
            neuralModelMode: 'builtin',
            neuralModelSlot: 2,
        });

        // audioDevice.loaded on a built-in Grinder while applyRectifierHeavyRuntime is pending must NOT bump dualGeneration or swallow rejection.
        vi.mocked(notifyUser).mockClear();
        const builtinDevice: Device = {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 0, neuralModelSlot: 0 },
        };
        seedProjectDevice('track-1', builtinDevice);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [builtinDevice])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        reconcileGrinderNeuralModelsFromProject();
        expect(grinderNeuralHydration.lastBuiltinSlot('grinder-1')).toBe(0);
        vi.mocked(updateDevicePatch).mockClear();
        const pendingPlay = Promise.withResolvers<void>();
        const applying = applyRectifierHeavyRuntime(
            {
                trackId: 'track-1',
                deviceId: 'grinder-1',
                presetId: 'gr-rectifier-heavy' as const,
                deviceIds: ['grinder-1'],
                ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
                before: { neuralModelMode: 0, neuralModelSlot: 1 },
                after: { neuralModelMode: 0, neuralModelSlot: 0 },
            },
            { play: () => pendingPlay.promise, readEffectiveValue: () => undefined }
        );
        const dualTokenDuringPreset = grinderNeuralHydration.begin('grinder-1', 'dual');
        bus.emit('audioDevice.loaded', { deviceId: 'grinder-1', deviceType: 'grinder' });
        expect(grinderNeuralHydration.isCurrent('grinder-1', dualTokenDuringPreset)).toBe(true);
        pendingPlay.reject(new Error('native rejected preset'));
        await applying;
        expect(notifyUser).toHaveBeenCalledTimes(1);
        expect(grinderNeuralHydration.needsBuiltinRevert('grinder-1')).toBe(false);
        vi.mocked(updateDevicePatch).mockClear();
        reconcileGrinderNeuralModelsFromProject();
        expect(updateDevicePatch).not.toHaveBeenCalled();
    });

    it('reverts Web-only without cancelling concurrent dual reconcile when project switches to builtin mid-restore without synchronous reconcile', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const pendingRestore = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(pendingRestore.promise);
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });

        const bus = createEventBus();
        disposeSubscribers = initGrinderSubscribers({ eventBus: bus, logger: { warn: loggerWarn } });

        // Both cold web reload and cold dual reconcile start while device is imported.
        bus.emit('audioDevice.loaded', { deviceId: 'grinder-1', deviceType: 'grinder' });
        reconcileGrinderNeuralModelsFromProject();

        // Project switches to builtin mid-restore WITHOUT calling reconcile synchronously.
        seedProjectDevice('track-1', {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 0, neuralModelSlot: 2, gain: 4.5 },
        });

        pendingRestore.resolve({ ok: true, entries: [entryA] });
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(2));

        // Web continuation pushed atomic web-only builtin + slot; dual continuation was NOT cancelled and pushed atomic dual builtin + slot.
        expect(updateDevicePatch).toHaveBeenCalledWith(
            'track-1',
            'grinder-1',
            { neuralModelMode: 'builtin', neuralModelSlot: 2 },
            { webOnly: true }
        );
        expect(updateDevicePatch).toHaveBeenCalledWith('track-1', 'grinder-1', {
            neuralModelMode: 'builtin',
            neuralModelSlot: 2,
        });
        expect(getGrinderState('grinder-1').patch.gain).toBe(4.5);
    });

    it('warns without unhandled rejection when restoreGrinderNeuralLibraryResult rejects during live hydration', async () => {
        mocks.restoreGrinderNeuralLibraryResult.mockRejectedValueOnce(new Error('IndexedDB unavailable'));
        seedProjectDevice('track-1', {
            id: 'grinder-db-fail',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 1, neuralCustomModelDigest0: 0x1234 },
        });

        const bus = createEventBus();
        disposeSubscribers = initGrinderSubscribers({ eventBus: bus, logger: { warn: loggerWarn } });
        bus.emit('audioDevice.loaded', { deviceId: 'grinder-db-fail', deviceType: 'grinder' });

        await vi.waitFor(() => expect(loggerWarn).toHaveBeenCalledTimes(1));
        expect(loggerWarn).toHaveBeenCalledWith(expect.stringContaining('IndexedDB unavailable'));
        expect(updateDevicePatch).not.toHaveBeenCalled();
    });

    it('does not bump dualGeneration on already-hydrated reconciliation while applyRectifierHeavyRuntime is pending', async () => {
        vi.spyOn(appLogger, 'error').mockImplementation(() => {});
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });
        const encoded = encodeGrinderPatchCommands(
            migrateGrinderPatch({
                ...DEFAULT_PATCH,
                neuralModelSource: 'imported',
                neuralModelProfile: entryA.profile,
            })
        );
        const beforeValues = Object.fromEntries(
            encoded.flatMap((cmd) => (cmd.kind === 'parameter' ? [[cmd.key, cmd.value]] : []))
        );
        const device: Device = {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: beforeValues,
        };
        seedProjectDevice('track-1', device);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [device])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const pendingPlay = Promise.withResolvers<void>();
        const applying = applyRectifierHeavyRuntime(
            {
                trackId: 'track-1',
                deviceId: 'grinder-1',
                presetId: 'gr-rectifier-heavy' as const,
                direction: 'undo' as const,
                deviceIds: ['grinder-1'],
                ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
                before: beforeValues,
                after: { neuralModelMode: 0, neuralModelSlot: 0 },
            },
            { play: () => pendingPlay.promise, readEffectiveValue: () => undefined }
        );

        // Reconcile fires on CRDT microtask for the exact already-hydrated digest while play() is still pending.
        const dualToken = grinderNeuralHydration.begin('grinder-1', 'dual');
        reconcileGrinderNeuralModelsFromProject();
        expect(grinderNeuralHydration.isCurrent('grinder-1', dualToken)).toBe(true);

        // play() then rejects -> must STILL roll back hydration and surface notifyUser (not falsely treated as superseded!).
        pendingPlay.reject(new Error('live audio refused undo'));
        await applying;
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-1')).toBeUndefined();
        expect(notifyUser).toHaveBeenCalledTimes(1);
    });

    it('retains importedActive across legacy scalar-only applyRectifierHeavyRuntime undo so subsequent CRDT builtin revert fires', async () => {
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [] });
        const legacyBefore = {
            neuralEnabled: 1,
            engineMode: 1,
            neuralModelMode: 1,
            neuralModelSlot: 2,
            neuralCustomTier: 0,
            neuralCustomInputDrive: 1.2,
            neuralCustomAsymmetry: 0.1,
            neuralCustomOutputTrim: 0,
            neuralCustomContourMix: 0.5,
            neuralCustomLstmBias: 0,
        };
        const device: Device = {
            id: 'grinder-legacy-undo',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: legacyBefore,
        };
        seedProjectDevice('track-1', device);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [device])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        await applyRectifierHeavyRuntime(
            {
                trackId: 'track-1',
                deviceId: 'grinder-legacy-undo',
                presetId: 'gr-rectifier-heavy' as const,
                direction: 'undo' as const,
                deviceIds: ['grinder-legacy-undo'],
                ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
                before: legacyBefore,
                after: { neuralModelMode: 0, neuralModelSlot: 0 },
            },
            { play: vi.fn(async () => undefined), readEffectiveValue: () => undefined }
        );
        expect(grinderNeuralHydration.needsBuiltinRevert('grinder-legacy-undo')).toBe(true);

        // Subsequent CRDT revert to built-in must still push builtin + slot.
        seedProjectDevice('track-1', {
            ...device,
            parameterValues: { neuralModelMode: 0, neuralModelSlot: 2 },
        });
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));
        expect(updateDevicePatch).toHaveBeenCalledWith('track-1', 'grinder-legacy-undo', {
            neuralModelMode: 'builtin',
            neuralModelSlot: 2,
        });
    });

    it('preserves importedActive when applyRectifierHeavyRuntime rejects switching imported to builtin so CRDT revert still fires', async () => {
        vi.spyOn(appLogger, 'error').mockImplementation(() => {});
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });
        const afterBuiltin = { neuralModelMode: 0, neuralModelSlot: 1 };
        const device: Device = {
            id: 'grinder-reject-revert',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: afterBuiltin,
        };
        seedProjectDevice('track-1', device);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [device])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        // Device was previously hydrated with an imported model before the preset switch to builtin.
        grinderNeuralHydration.markHydrated('grinder-reject-revert', entryA.profile.modelDigest ?? 'digest-a');

        await applyRectifierHeavyRuntime(
            {
                trackId: 'track-1',
                deviceId: 'grinder-reject-revert',
                presetId: 'gr-rectifier-heavy' as const,
                deviceIds: ['grinder-reject-revert'],
                ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
                before: makeSavedParams(entryA),
                after: afterBuiltin,
            },
            {
                play: vi.fn(async () => {
                    throw new Error('live audio refused builtin switch');
                }),
                readEffectiveValue: () => undefined,
            }
        );

        expect(grinderNeuralHydration.lastHydratedDigest('grinder-reject-revert')).toBeUndefined();
        expect(grinderNeuralHydration.needsBuiltinRevert('grinder-reject-revert')).toBe(true);
        expect(notifyUser).toHaveBeenCalledTimes(1);

        // Next CRDT reconcile sees builtin project truth and still forces builtin + slot onto live audio.
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));
        expect(updateDevicePatch).toHaveBeenCalledWith('track-1', 'grinder-reject-revert', {
            neuralModelMode: 'builtin',
            neuralModelSlot: 1,
        });
    });

    it('keeps applyRectifierHeavyRuntime syncGeneration intact while superseding dualToken on warm-library legacy none reconciliation', async () => {
        const errorSpy = vi.spyOn(appLogger, 'error').mockImplementation(() => {});
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [] });
        const legacyValues = {
            neuralEnabled: 1,
            engineMode: 1,
            neuralModelMode: 1,
            neuralModelSlot: 1,
            neuralCustomTier: 0,
            neuralCustomInputDrive: 1.2,
            neuralCustomAsymmetry: 0.1,
            neuralCustomOutputTrim: 0,
            neuralCustomContourMix: 0.5,
            neuralCustomLstmBias: 0,
        };
        const device: Device = {
            id: 'grinder-warm-none-race',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: legacyValues,
        };
        seedProjectDevice('track-1', device);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [device])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const pendingPlay = Promise.withResolvers<void>();
        const applying = applyRectifierHeavyRuntime(
            {
                trackId: 'track-1',
                deviceId: 'grinder-warm-none-race',
                presetId: 'gr-rectifier-heavy' as const,
                direction: 'undo' as const,
                deviceIds: ['grinder-warm-none-race'],
                ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
                before: legacyValues,
                after: { neuralModelMode: 0, neuralModelSlot: 0 },
            },
            { play: () => pendingPlay.promise, readEffectiveValue: () => undefined }
        );

        // Warm-library legacy 'none' reconcile supersedes older dual tokens without bumping syncGeneration.
        const dualToken = grinderNeuralHydration.begin('grinder-warm-none-race', 'dual');
        reconcileGrinderNeuralModelsFromProject();
        expect(grinderNeuralHydration.isCurrent('grinder-warm-none-race', dualToken)).toBe(false);

        pendingPlay.reject(new Error('live audio refused legacy undo'));
        await applying;
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(notifyUser).toHaveBeenCalledTimes(1);
    });

    it('keeps applyRectifierHeavyRuntime syncGeneration intact while superseding dualToken on warm-library duplicate unavailable reconciliation', async () => {
        const errorSpy = vi.spyOn(appLogger, 'error').mockImplementation(() => {});
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });
        const encoded = encodeGrinderPatchCommands(
            migrateGrinderPatch({
                ...DEFAULT_PATCH,
                neuralModelSource: 'imported',
                neuralModelProfile: entryA.profile,
            })
        );
        const importedValues = Object.fromEntries(
            encoded.flatMap((cmd) => (cmd.kind === 'parameter' ? [[cmd.key, cmd.value]] : []))
        );
        const device: Device = {
            id: 'grinder-warm-dup-issue',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: importedValues,
        };
        seedProjectDevice('track-1', device);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [device])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const bus = createEventBus();
        disposeSubscribers = initGrinderSubscribers({ eventBus: bus, logger: { warn: loggerWarn } });

        const pendingPlay = Promise.withResolvers<void>();
        const applying = applyRectifierHeavyRuntime(
            {
                trackId: 'track-1',
                deviceId: 'grinder-warm-dup-issue',
                presetId: 'gr-rectifier-heavy' as const,
                direction: 'undo' as const,
                deviceIds: ['grinder-warm-dup-issue'],
                ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
                before: importedValues,
                after: { neuralModelMode: 0, neuralModelSlot: 0 },
            },
            { play: () => pendingPlay.promise, readEffectiveValue: () => undefined }
        );

        // Library loses entryA while play() is pending; web-only reload records the unavailable issue key
        // without touching dualGeneration.
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [] });
        bus.emit('audioDevice.loaded', { deviceId: 'grinder-warm-dup-issue', deviceType: 'grinder' });
        await vi.waitFor(() => expect(grinderNeuralHydration.lastIssueKey('grinder-warm-dup-issue')).toBeDefined());

        // Subsequent !force CRDT reconcile for the same unavailable issue supersedes older dual tokens without bumping syncGeneration.
        const dualToken = grinderNeuralHydration.begin('grinder-warm-dup-issue', 'dual');
        reconcileGrinderNeuralModelsFromProject();
        expect(grinderNeuralHydration.isCurrent('grinder-warm-dup-issue', dualToken)).toBe(false);

        pendingPlay.reject(new Error('live audio refused missing undo'));
        await applying;
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(notifyUser).toHaveBeenCalledTimes(1);
    });

    it('keeps explicit sync current across cold-library legacy scalar-only reconciliation while applyRectifierHeavyRuntime is pending', async () => {
        const errorSpy = vi.spyOn(appLogger, 'error').mockImplementation(() => {});
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [] });
        const pendingRestore = Promise.withResolvers<{ ok: true; entries: [] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(pendingRestore.promise);
        const legacyValues = {
            neuralEnabled: 1,
            engineMode: 1,
            neuralModelMode: 1,
            neuralModelSlot: 1,
            neuralCustomTier: 0,
            neuralCustomInputDrive: 1.2,
            neuralCustomAsymmetry: 0.1,
            neuralCustomOutputTrim: 0,
            neuralCustomContourMix: 0.5,
            neuralCustomLstmBias: 0,
        };
        const device: Device = {
            id: 'grinder-cold-legacy-race',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: legacyValues,
        };
        seedProjectDevice('track-1', device);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [device])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const pendingPlay = Promise.withResolvers<void>();
        const applying = applyRectifierHeavyRuntime(
            {
                trackId: 'track-1',
                deviceId: 'grinder-cold-legacy-race',
                presetId: 'gr-rectifier-heavy' as const,
                direction: 'undo' as const,
                deviceIds: ['grinder-cold-legacy-race'],
                ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
                before: legacyValues,
                after: { neuralModelMode: 0, neuralModelSlot: 0 },
            },
            { play: () => pendingPlay.promise, readEffectiveValue: () => undefined }
        );

        try {
            // Cold-library reconciliation calls begin(deviceId, 'dual') to await IndexedDB restore.
            // Because syncGeneration is decoupled from dualGeneration, this must NOT supersede applyRectifierHeavyRuntime.
            grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
            reconcileGrinderNeuralModelsFromProject();
            await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1));

            pendingPlay.reject(new Error('live audio refused cold legacy undo'));
            await applying;
            expect(errorSpy).toHaveBeenCalledTimes(1);
            expect(notifyUser).toHaveBeenCalledTimes(1);
            expect(grinderNeuralHydration.needsBuiltinRevert('grinder-cold-legacy-race')).toBe(true);
        } finally {
            pendingRestore.resolve({ ok: true, entries: [] });
            await restoreGrinderNeuralLibrary();
        }
    });

    it('keeps explicit sync current across warm-library first-time unavailable reconciliation while applyRectifierHeavyRuntime is pending', async () => {
        const errorSpy = vi.spyOn(appLogger, 'error').mockImplementation(() => {});
        const warnSpy = vi.spyOn(appLogger, 'warn').mockImplementation(() => {});
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });
        const encoded = encodeGrinderPatchCommands(
            migrateGrinderPatch({
                ...DEFAULT_PATCH,
                neuralModelSource: 'imported',
                neuralModelProfile: entryA.profile,
            })
        );
        const importedValues = Object.fromEntries(
            encoded.flatMap((cmd) => (cmd.kind === 'parameter' ? [[cmd.key, cmd.value]] : []))
        );
        const device: Device = {
            id: 'grinder-warm-first-unavail',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: importedValues,
        };
        seedProjectDevice('track-1', device);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [device])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const pendingPlay = Promise.withResolvers<void>();
        const applying = applyRectifierHeavyRuntime(
            {
                trackId: 'track-1',
                deviceId: 'grinder-warm-first-unavail',
                presetId: 'gr-rectifier-heavy' as const,
                direction: 'undo' as const,
                deviceIds: ['grinder-warm-first-unavail'],
                ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
                before: importedValues,
                after: { neuralModelMode: 0, neuralModelSlot: 0 },
            },
            { play: () => pendingPlay.promise, readEffectiveValue: () => undefined }
        );

        // Library loses entryA while play() is pending; NO prior audioDevice.loaded populated lastIssueKey.
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [] });
        expect(grinderNeuralHydration.lastIssueKey('grinder-warm-first-unavail')).toBeUndefined();
        reconcileGrinderNeuralModelsFromProject();
        expect(warnSpy).toHaveBeenCalledTimes(1);

        // Rejection must still surface logger.error and notifyUser because unavailable reporting wrote no audio.
        pendingPlay.reject(new Error('live audio refused first-time unavailable undo'));
        await applying;
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(notifyUser).toHaveBeenCalledTimes(1);
    });

    it('fences a pending applyRectifierHeavyRuntime rejection when CRDT reconciliation hydrates a newer imported model', async () => {
        const errorSpy = vi.spyOn(appLogger, 'error').mockImplementation(() => {});
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const entryB = makeImportedEntry('amp-b', MODEL_B_DOCUMENT);
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [entryA, entryB],
        });
        const encodedA = encodeGrinderPatchCommands(
            migrateGrinderPatch({
                ...DEFAULT_PATCH,
                neuralModelSource: 'imported',
                neuralModelProfile: entryA.profile,
            })
        );
        const valuesA = Object.fromEntries(
            encodedA.flatMap((cmd) => (cmd.kind === 'parameter' ? [[cmd.key, cmd.value]] : []))
        );
        const deviceA: Device = {
            id: 'grinder-crdt-supersede',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: valuesA,
        };
        seedProjectDevice('track-1', deviceA);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [deviceA])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const pendingPlay = Promise.withResolvers<void>();
        const applying = applyRectifierHeavyRuntime(
            {
                trackId: 'track-1',
                deviceId: 'grinder-crdt-supersede',
                presetId: 'gr-rectifier-heavy' as const,
                direction: 'undo' as const,
                deviceIds: ['grinder-crdt-supersede'],
                ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
                before: valuesA,
                after: { neuralModelMode: 0, neuralModelSlot: 0 },
            },
            { play: () => pendingPlay.promise, readEffectiveValue: () => undefined }
        );

        // CRDT edit switches the device to entryB and hydrates it while entryA's preset play() is still pending.
        const deviceB: Device = { ...deviceA, parameterValues: makeSavedParams(entryB) };
        seedProjectDevice('track-1', deviceB);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [deviceB])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        reconcileGrinderNeuralModelsFromProject();
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-crdt-supersede')).toBe(entryB.profile.modelDigest);

        // Stale entryA rejection must be fenced by markHydrated's syncGeneration bump and must NOT clear entryB's digest.
        pendingPlay.reject(new Error('stale entryA refused'));
        await applying;
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-crdt-supersede')).toBe(entryB.profile.modelDigest);
        expect(errorSpy).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('fences an earlier cold web restore when a later warm web hydration resolves synchronously on the same channel', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const entryB = makeImportedEntry('amp-b', MODEL_B_DOCUMENT);
        const pendingRestore = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(pendingRestore.promise);
        seedProjectDevice('track-1', {
            id: 'grinder-web-fence',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });

        const coldHydration = hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-fence',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        try {
            // First cold web hydration starts awaiting IndexedDB on the 'web' channel.
            await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1));

            // Library becomes hydrated and a newer warm web hydration resolves entryB synchronously on 'web'.
            grinderNeuralLibraryStore.set({
                ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
                hydrated: true,
                entries: [entryA, entryB],
            });
            seedProjectDevice('track-1', {
                id: 'grinder-web-fence',
                name: 'Grinder',
                type: 'grinder',
                bypassed: false,
                parameterValues: makeSavedParams(entryB),
            });
            await hydrateGrinderNeuralModelFromProject({
                deviceId: 'grinder-web-fence',
                logger: { warn: loggerWarn },
                force: true,
                webOnly: true,
            });
            expect(updateDevicePatch).toHaveBeenCalledTimes(1);

            // Earlier cold restore finishes: awaiting coldHydration guarantees its continuation ran and was fenced.
            pendingRestore.resolve({ ok: true, entries: [entryA, entryB] });
            await coldHydration;
            expect(updateDevicePatch).toHaveBeenCalledTimes(1);
            const sent = vi.mocked(updateDevicePatch).mock.calls[0]?.[2] as { modelJson: string };
            expect(JSON.parse(sent.modelJson)).toEqual(MODEL_B_DOCUMENT);
        } finally {
            pendingRestore.resolve({ ok: true, entries: [entryA, entryB] });
            await coldHydration;
        }
    });

    it('fences a pending applyRectifierHeavyRuntime rejection when audioDevice.removed invalidates the device', async () => {
        const errorSpy = vi.spyOn(appLogger, 'error').mockImplementation(() => {});
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });
        const encoded = encodeGrinderPatchCommands(
            migrateGrinderPatch({
                ...DEFAULT_PATCH,
                neuralModelSource: 'imported',
                neuralModelProfile: entryA.profile,
            })
        );
        const beforeValues = Object.fromEntries(
            encoded.flatMap((cmd) => (cmd.kind === 'parameter' ? [[cmd.key, cmd.value]] : []))
        );
        const device: Device = {
            id: 'grinder-removed-fence',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: beforeValues,
        };
        seedProjectDevice('track-1', device);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [device])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const bus = createEventBus();
        disposeSubscribers = initGrinderSubscribers({ eventBus: bus, logger: { warn: loggerWarn } });

        const pendingPlay = Promise.withResolvers<void>();
        const applying = applyRectifierHeavyRuntime(
            {
                trackId: 'track-1',
                deviceId: 'grinder-removed-fence',
                presetId: 'gr-rectifier-heavy' as const,
                direction: 'undo' as const,
                deviceIds: ['grinder-removed-fence'],
                ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
                before: beforeValues,
                after: { neuralModelMode: 0, neuralModelSlot: 0 },
            },
            { play: () => pendingPlay.promise, readEffectiveValue: () => undefined }
        );

        // Removing the device invalidates syncGeneration and clears importedActive.
        bus.emit('audioDevice.removed', { deviceId: 'grinder-removed-fence', deviceType: 'grinder' });
        expect(grinderNeuralHydration.needsBuiltinRevert('grinder-removed-fence')).toBe(false);

        // Stale rejection must NOT re-add importedActive via clearHydratedDigestOnly and must NOT pop notifyUser.
        pendingPlay.reject(new Error('removed device refused'));
        await applying;
        expect(grinderNeuralHydration.needsBuiltinRevert('grinder-removed-fence')).toBe(false);
        expect(errorSpy).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('re-hydrates live audio when CRDT switches between two pre-digest modeled library entries instead of colliding on empty digest', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const entryB = makeImportedEntry('amp-b', MODEL_B_DOCUMENT);
        const legacyA = {
            ...entryA,
            id: 'legacy-a',
            profile: { ...entryA.profile, inputDrive: 1.1, modelDigest: null },
        };
        const legacyB = {
            ...entryB,
            id: 'legacy-b',
            profile: { ...entryB.profile, inputDrive: 1.7, modelDigest: null },
        };
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [legacyA, legacyB],
        });

        seedProjectDevice('track-1', {
            id: 'grinder-pre-digest-switch',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeLegacyScalarOnlyParams(legacyA),
        });
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));
        const firstSent = vi.mocked(updateDevicePatch).mock.calls[0]?.[2] as { modelJson: string };
        expect(JSON.parse(firstSent.modelJson)).toEqual(MODEL_A_DOCUMENT);

        // Switching to a second pre-digest modeled entry must derive a distinct canonical digest and push MODEL_B.
        seedProjectDevice('track-1', {
            id: 'grinder-pre-digest-switch',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeLegacyScalarOnlyParams(legacyB),
        });
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(2));
        const secondSent = vi.mocked(updateDevicePatch).mock.calls[1]?.[2] as { modelJson: string };
        expect(JSON.parse(secondSent.modelJson)).toEqual(MODEL_B_DOCUMENT);
    });

    it('emits neuralModelSlot: 0 when reverting a hydrated Grinder to built-in slot 0 via CRDT', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [entryA],
        });
        seedProjectDevice('track-1', {
            id: 'grinder-slot-zero-revert',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));

        seedProjectDevice('track-1', {
            id: 'grinder-slot-zero-revert',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralEnabled: 1, engineMode: 1, neuralModelMode: 0, neuralModelSlot: 0 },
        });
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(2));

        expect(updateDevicePatch).toHaveBeenNthCalledWith(2, 'track-1', 'grinder-slot-zero-revert', {
            neuralModelMode: 'builtin',
            neuralModelSlot: 0,
        });
    });

    it('clears the hydrated digest on absent legacy scalar-only capture so returning to the original digest re-hydrates', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [entryA],
        });

        seedProjectDevice('track-1', {
            id: 'grinder-legacy-none-roundtrip',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-legacy-none-roundtrip')).toBe(
            entryA.profile.modelDigest
        );

        // Transition via CRDT to an absent legacy scalar-only capture (resolved.status === 'none' while imported mode stays active).
        // Because A was hydrated, CRDT reconciliation must unload A by pushing a model-less imported patch and updating grinderStore.
        const legacyParams = {
            neuralEnabled: 1,
            engineMode: 1,
            neuralModelMode: 1,
            neuralCustomTier: 1,
            neuralCustomInputDrive: 3.5,
            neuralCustomAsymmetry: -0.4,
            neuralCustomOutputTrim: 0.7,
            neuralCustomContourMix: 0.8,
            neuralCustomLstmBias: -0.2,
            neuralCustomModelDigest0: -1,
            neuralCustomModelDigest1: -1,
            neuralCustomModelDigest2: -1,
            neuralCustomModelDigest3: -1,
        };
        seedProjectDevice('track-1', {
            id: 'grinder-legacy-none-roundtrip',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: legacyParams,
        });
        reconcileGrinderNeuralModelsFromProject();
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-legacy-none-roundtrip')).toBeUndefined();
        expect(grinderNeuralHydration.needsBuiltinRevert('grinder-legacy-none-roundtrip')).toBe(true);
        expect(updateDevicePatch).toHaveBeenCalledTimes(2);
        const unloadPatch = vi.mocked(updateDevicePatch).mock.calls[1]?.[2] as {
            neuralModelMode?: string;
            modelJson?: string;
            profile?: { inputDrive?: number; model?: unknown; modelDigest?: unknown };
        };
        expect(unloadPatch.neuralModelMode).toBe('imported');
        expect(unloadPatch.modelJson).toBeUndefined();
        expect(unloadPatch.profile?.inputDrive).toBe(3.5);
        expect(unloadPatch.profile?.model).toBeNull();
        expect(unloadPatch.profile?.modelDigest).toBeNull();
        expect(getGrinderState('grinder-legacy-none-roundtrip').patch.neuralModelProfile?.inputDrive).toBe(3.5);

        // Subsequent reconciliation on the same legacy L (after digest was cleared) emits no duplicate patch.
        reconcileGrinderNeuralModelsFromProject();
        expect(updateDevicePatch).toHaveBeenCalledTimes(2);

        // Returning to entryA must re-hydrate because clearHydratedDigestOnly dropped the stale digest.
        seedProjectDevice('track-1', {
            id: 'grinder-legacy-none-roundtrip',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(3));
        const thirdSent = vi.mocked(updateDevicePatch).mock.calls[2]?.[2] as { modelJson: string };
        expect(JSON.parse(thirdSent.modelJson)).toEqual(MODEL_A_DOCUMENT);

        // Local syncGrinderPatchToAudio(L) already clears lastHydratedDigest via recordExplicitSync, so a follow-up reconcile emits no duplicate patch.
        vi.mocked(updateDevicePatch).mockClear();
        const localLegacyPatch = migrateGrinderPatch({
            ...DEFAULT_PATCH,
            neuralModelSource: 'imported',
            neuralModelProfile: {
                ...entryA.profile,
                inputDrive: 3.5,
                model: null,
                modelDigest: null,
            },
        });
        syncGrinderPatchToAudio({
            patch: localLegacyPatch,
            ref: { trackId: 'track-1', deviceId: 'grinder-legacy-none-roundtrip' },
            persist_device_param: vi.fn(),
            update_device_param: vi.fn(),
            update_device_patch: vi.fn(),
            resolve_eligible_device_write_target: () => ({
                status: 'eligible',
                trackId: 'track-1',
                deviceId: 'grinder-legacy-none-roundtrip',
            }),
        });
        seedProjectDevice('track-1', {
            id: 'grinder-legacy-none-roundtrip',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: legacyParams,
        });
        reconcileGrinderNeuralModelsFromProject();
        expect(updateDevicePatch).not.toHaveBeenCalled();
    });

    it('warns again when the same hydration issue recurs after a successful web-only hydration', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [],
        });
        seedProjectDevice('track-1', {
            id: 'grinder-web-issue-reset',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });

        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-issue-reset',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(loggerWarn).toHaveBeenCalledTimes(1);

        // Deduplicated while issue persists.
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-issue-reset',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(loggerWarn).toHaveBeenCalledTimes(1);

        // Web-only reload succeeds when entryA is available, clearing lastIssueKeyByDevice via markWebHydrated.
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [entryA],
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-issue-reset',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);

        // Library loses entryA again: the same non-forced issue must warn again instead of being suppressed.
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [],
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-issue-reset',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(loggerWarn).toHaveBeenCalledTimes(2);
    });

    it('preserves newer CRDT importedActive and lastIssueKey when a stale builtin applyRectifierHeavyRuntime rejects', async () => {
        const errorSpy = vi.spyOn(appLogger, 'error').mockImplementation(() => {});
        const warnSpy = vi.spyOn(appLogger, 'warn').mockImplementation(() => {});
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [] });

        const builtinDevice: Device = {
            id: 'grinder-builtin-rollback-race',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 0, neuralModelSlot: 0 },
        };
        seedProjectDevice('track-1', builtinDevice);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [builtinDevice])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const pendingPlay = Promise.withResolvers<void>();
        const applying = applyRectifierHeavyRuntime(
            {
                trackId: 'track-1',
                deviceId: 'grinder-builtin-rollback-race',
                presetId: 'gr-rectifier-heavy' as const,
                deviceIds: ['grinder-builtin-rollback-race'],
                ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
                before: { neuralModelMode: 0, neuralModelSlot: 1 },
                after: { neuralModelMode: 0, neuralModelSlot: 0 },
            },
            { play: () => pendingPlay.promise, readEffectiveValue: () => undefined }
        );

        // CRDT switches the device to an unavailable imported capture while builtin play() is pending.
        const importedDevice: Device = { ...builtinDevice, parameterValues: makeSavedParams(entryA) };
        seedProjectDevice('track-1', importedDevice);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [importedDevice])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        reconcileGrinderNeuralModelsFromProject();
        expect(warnSpy).toHaveBeenCalledTimes(1);
        const recordedIssueKey = grinderNeuralHydration.lastIssueKey('grinder-builtin-rollback-race');
        expect(recordedIssueKey).toBeDefined();
        expect(grinderNeuralHydration.needsBuiltinRevert('grinder-builtin-rollback-race')).toBe(true);

        // Stale builtin play() rejects: rollback must NOT wipe importedActive or lastIssueKey.
        pendingPlay.reject(new Error('stale builtin preset refused'));
        await applying;
        expect(errorSpy).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();
        expect(grinderNeuralHydration.needsBuiltinRevert('grinder-builtin-rollback-race')).toBe(true);
        expect(grinderNeuralHydration.lastIssueKey('grinder-builtin-rollback-race')).toBe(recordedIssueKey);

        // Reconciling the same unavailable capture must NOT emit a duplicate warning.
        reconcileGrinderNeuralModelsFromProject();
        expect(warnSpy).toHaveBeenCalledTimes(1);

        // Subsequent CRDT revert back to builtin must still push builtin + slot.
        const revertedDevice: Device = {
            ...builtinDevice,
            parameterValues: { neuralModelMode: 0, neuralModelSlot: 2 },
        };
        seedProjectDevice('track-1', revertedDevice);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [revertedDevice])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));
        expect(updateDevicePatch).toHaveBeenCalledWith('track-1', 'grinder-builtin-rollback-race', {
            neuralModelMode: 'builtin',
            neuralModelSlot: 2,
        });
    });

    it('preserves a newer lastIssueKey when an imported applyRectifierHeavyRuntime rejects without emitting a duplicate warning', async () => {
        const errorSpy = vi.spyOn(appLogger, 'error').mockImplementation(() => {});
        const warnSpy = vi.spyOn(appLogger, 'warn').mockImplementation(() => {});
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });
        const encoded = encodeGrinderPatchCommands(
            migrateGrinderPatch({
                ...DEFAULT_PATCH,
                neuralModelSource: 'imported',
                neuralModelProfile: entryA.profile,
            })
        );
        const importedValues = Object.fromEntries(
            encoded.flatMap((cmd) => (cmd.kind === 'parameter' ? [[cmd.key, cmd.value]] : []))
        );
        const device: Device = {
            id: 'grinder-imported-issue-rollback',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: importedValues,
        };
        seedProjectDevice('track-1', device);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [device])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const pendingPlay = Promise.withResolvers<void>();
        const applying = applyRectifierHeavyRuntime(
            {
                trackId: 'track-1',
                deviceId: 'grinder-imported-issue-rollback',
                presetId: 'gr-rectifier-heavy' as const,
                direction: 'undo' as const,
                deviceIds: ['grinder-imported-issue-rollback'],
                ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
                before: importedValues,
                after: { neuralModelMode: 0, neuralModelSlot: 0 },
            },
            { play: () => pendingPlay.promise, readEffectiveValue: () => undefined }
        );

        // Library loses entryA while play() is pending; CRDT reconciliation records lastIssueKey.
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [] });
        reconcileGrinderNeuralModelsFromProject();
        expect(warnSpy).toHaveBeenCalledTimes(1);
        const recordedIssueKey = grinderNeuralHydration.lastIssueKey('grinder-imported-issue-rollback');
        expect(recordedIssueKey).toBeDefined();

        // Imported undo rejects: rollback clears lastHydratedDigest and retains importedActive WITHOUT wiping lastIssueKey.
        pendingPlay.reject(new Error('live audio refused imported undo'));
        await applying;
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(notifyUser).toHaveBeenCalledTimes(1);
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-imported-issue-rollback')).toBeUndefined();
        expect(grinderNeuralHydration.needsBuiltinRevert('grinder-imported-issue-rollback')).toBe(true);
        expect(grinderNeuralHydration.lastIssueKey('grinder-imported-issue-rollback')).toBe(recordedIssueKey);

        // Unrelated CRDT edit triggers reconciliation: must NOT emit a duplicate warning.
        reconcileGrinderNeuralModelsFromProject();
        expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it('clears hydrated state when a hydrated Grinder becomes missing before hydration or mid-cold-restore and re-hydrates when it returns', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const entryB = makeImportedEntry('amp-b', MODEL_B_DOCUMENT);
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [entryA, entryB],
        });

        // (a) Missing before hydration (!initial branch):
        seedProjectDevice('track-1', {
            id: 'grinder-missing-initial',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-missing-initial',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-missing-initial')).toBe(entryA.profile.modelDigest);

        // Device becomes ineligible/missing without emitting audioDevice.removed.
        mocks.resolveEligibleDeviceWriteTarget.mockReturnValue({ status: 'missing' });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-missing-initial',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-missing-initial')).toBeUndefined();
        expect(grinderNeuralHydration.needsBuiltinRevert('grinder-missing-initial')).toBe(false);

        // Returning with entryA re-hydrates because clearHydrated cleared the stale digest.
        seedProjectDevice('track-1', {
            id: 'grinder-missing-initial',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-missing-initial',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(2);

        // (b) Missing mid-cold-restore (!current branch):
        vi.mocked(updateDevicePatch).mockClear();
        seedProjectDevice('track-1', {
            id: 'grinder-missing-mid-restore',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-missing-mid-restore',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-missing-mid-restore')).toBe(
            entryA.profile.modelDigest
        );

        // Switch to cold library and entryB so restoreLibraryAndReReadTarget awaits IndexedDB.
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
        const pendingRestore = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(pendingRestore.promise);
        seedProjectDevice('track-1', {
            id: 'grinder-missing-mid-restore',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryB),
        });
        const hydrating = hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-missing-mid-restore',
            logger: { warn: loggerWarn },
            force: false,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1));

        // Device disappears mid-restore without emitting audioDevice.removed.
        mocks.resolveEligibleDeviceWriteTarget.mockReturnValue({ status: 'missing' });
        pendingRestore.resolve({ ok: true, entries: [entryA, entryB] });
        await hydrating;
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-missing-mid-restore')).toBeUndefined();
        expect(grinderNeuralHydration.needsBuiltinRevert('grinder-missing-mid-restore')).toBe(false);

        // Returning with entryA re-hydrates because !current cleared the stale digest.
        seedProjectDevice('track-1', {
            id: 'grinder-missing-mid-restore',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-missing-mid-restore',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(2);
    });

    it('includes library store error in hydration warnings and warns again when the library error changes', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [],
            error: 'IndexedDB quota exceeded',
        });
        seedProjectDevice('track-1', {
            id: 'grinder-library-error',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });

        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-library-error',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(loggerWarn).toHaveBeenCalledTimes(1);
        expect(loggerWarn).toHaveBeenLastCalledWith(expect.stringContaining('IndexedDB quota exceeded'));

        // Same error stays deduplicated.
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-library-error',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(loggerWarn).toHaveBeenCalledTimes(1);

        // Changing library error produces a distinct issue key and warns with the new detail.
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [],
            error: 'IndexedDB read permission denied',
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-library-error',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(loggerWarn).toHaveBeenCalledTimes(2);
        expect(loggerWarn).toHaveBeenLastCalledWith(expect.stringContaining('IndexedDB read permission denied'));
    });

    it('drops hydration without pushing a patch or phantom store entry when a Grinder is replaced mid-cold-restore by a same-ID non-Grinder device, and suppresses stale restore catch warnings', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const pendingRestore = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(pendingRestore.promise);
        seedProjectDevice('track-1', {
            id: 'shared-device-id',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });

        const hydrating = hydrateGrinderNeuralModelFromProject({
            deviceId: 'shared-device-id',
            logger: { warn: loggerWarn },
            force: false,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1));

        // Replace in place with a non-Grinder keeping the same ID (no audioDevice.removed emitted).
        seedProjectDevice('track-1', {
            id: 'shared-device-id',
            name: 'Gluten',
            type: 'gluten',
            bypassed: false,
            parameterValues: { inputGain: 3 },
        });
        pendingRestore.resolve({ ok: true, entries: [entryA] });
        await hydrating;

        expect(updateDevicePatch).not.toHaveBeenCalled();
        expect(grinderNeuralHydration.lastHydratedDigest('shared-device-id')).toBeUndefined();
        expect(grinderNeuralHydration.needsBuiltinRevert('shared-device-id')).toBe(false);
        expect(getGrinderState('shared-device-id').patch.neuralModelSource).toBe('builtin');

        // Stale restore catch failure after project reset/removal must not log a stale warning.
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
        const failingRestore = Promise.withResolvers<{ ok: true; entries: [] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(failingRestore.promise);
        seedProjectDevice('track-1', {
            id: 'grinder-stale-reject',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        const staleRun = hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-stale-reject',
            logger: { warn: loggerWarn },
            force: false,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(2));
        resetGrinderForProject();
        failingRestore.reject(new Error('stale IndexedDB error'));
        await staleRun;
        expect(loggerWarn).not.toHaveBeenCalled();
    });

    it('prunes vanished or non-Grinder-replaced devices during CRDT reconciliation and skips non-Grinder devices in tracks', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [entryA],
        });

        const grinderDevice: Device = {
            id: 'grinder-prune-me',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        };
        const nonGrinderDevice: Device = {
            id: 'gluten-neighbor',
            name: 'Gluten',
            type: 'gluten',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        };
        mocks.resolveEligibleDeviceWriteTarget.mockImplementation((deviceId: string) => {
            if (deviceId === grinderDevice.id || deviceId === nonGrinderDevice.id) {
                return { status: 'eligible', trackId: 'track-1', deviceId };
            }
            return { status: 'missing' };
        });
        mocks.getEligibleDeviceParameterValues.mockImplementation((deviceId: string) =>
            deviceId === grinderDevice.id ? grinderDevice.parameterValues : nonGrinderDevice.parameterValues
        );
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [makeTrackWithDevices('track-1', [nonGrinderDevice, grinderDevice])],
            selectedTrackId: null,
        });

        // Reconcile hydrates ONLY the Grinder and skips the non-Grinder even when its params look imported.
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));
        expect(mocks.resolveEligibleDeviceWriteTarget).not.toHaveBeenCalledWith('gluten-neighbor');
        expect(updateDevicePatch).toHaveBeenCalledWith('track-1', 'grinder-prune-me', expect.any(Object));
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-prune-me')).toBe(entryA.profile.modelDigest);

        // Now remove the Grinder via CRDT (replacing with same-ID non-Grinder, no audioDevice.removed emitted).
        const replacedNonGrinder: Device = {
            id: 'grinder-prune-me',
            name: 'Gluten',
            type: 'gluten',
            bypassed: false,
            parameterValues: { inputGain: 0 },
        };
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [makeTrackWithDevices('track-1', [replacedNonGrinder])],
            selectedTrackId: null,
        });
        reconcileGrinderNeuralModelsFromProject();
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-prune-me')).toBeUndefined();
        expect(grinderNeuralHydration.needsBuiltinRevert('grinder-prune-me')).toBe(false);

        // When the Grinder returns later via CRDT, reconcile must re-hydrate it.
        seedProjectDevice('track-1', grinderDevice);
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(2));
    });

    it('still logs error and notifies user when applyRectifierHeavyRuntime throws in buildRectifierHeavyPlayback before recordExplicitSync', async () => {
        const errorSpy = vi.spyOn(appLogger, 'error').mockImplementation(() => {});
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const encoded = encodeGrinderPatchCommands(
            migrateGrinderPatch({
                ...DEFAULT_PATCH,
                neuralModelSource: 'imported',
                neuralModelProfile: entryA.profile,
            })
        );
        const importedValues = Object.fromEntries(
            encoded.flatMap((cmd) => (cmd.kind === 'parameter' ? [[cmd.key, cmd.value]] : []))
        );
        // Library is missing entryA, so buildRectifierHeavyPlayback throws BEFORE recordExplicitSync (syncToken === null).
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [] });
        const device: Device = {
            id: 'grinder-pre-sync-throw',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: importedValues,
        };
        seedProjectDevice('track-1', device);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [device])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const play = vi.fn().mockResolvedValue(undefined);
        await applyRectifierHeavyRuntime(
            {
                trackId: 'track-1',
                deviceId: 'grinder-pre-sync-throw',
                presetId: 'gr-rectifier-heavy' as const,
                direction: 'undo' as const,
                deviceIds: ['grinder-pre-sync-throw'],
                ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
                before: importedValues,
                after: { neuralModelMode: 0, neuralModelSlot: 0 },
            },
            { play, readEffectiveValue: () => undefined }
        );

        expect(play).not.toHaveBeenCalled();
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(notifyUser).toHaveBeenCalledTimes(1);
    });

    it('fences an in-flight dual-channel cold restore on audioDevice.removed even if the device ID reappears before IndexedDB resolves', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const pendingRestore = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(pendingRestore.promise);
        const device: Device = {
            id: 'grinder-dual-remove-reappear',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        };
        seedProjectDevice('track-1', device);

        const bus = createEventBus();
        disposeSubscribers = initGrinderSubscribers({ eventBus: bus, logger: { warn: loggerWarn } });

        // Start dual-channel cold restore.
        const hydrating = hydrateGrinderNeuralModelFromProject({
            deviceId: device.id,
            logger: { warn: loggerWarn },
            force: false,
            webOnly: false,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1));

        // Device is removed and immediately re-added with the same ID before IndexedDB resolves.
        bus.emit('audioDevice.removed', { deviceId: device.id, deviceType: 'grinder' });
        seedProjectDevice('track-1', device);

        pendingRestore.resolve({ ok: true, entries: [entryA] });
        await hydrating;
        expect(updateDevicePatch).not.toHaveBeenCalled();
    });

    it('warns again on dual-channel unavailable recurrence after a dual CRDT markHydrated recovery', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [] });
        seedProjectDevice('track-1', {
            id: 'grinder-dual-issue-recovery',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });

        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-dual-issue-recovery',
            logger: { warn: loggerWarn },
            force: false,
            webOnly: false,
        });
        expect(loggerWarn).toHaveBeenCalledTimes(1);

        // Library regains entryA -> dual hydration calls markHydrated (must clear lastIssueKeyByDevice).
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-dual-issue-recovery',
            logger: { warn: loggerWarn },
            force: false,
            webOnly: false,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);

        // Library loses entryA again -> non-forced dual reconciliation must warn a second time.
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [] });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-dual-issue-recovery',
            logger: { warn: loggerWarn },
            force: false,
            webOnly: false,
        });
        expect(loggerWarn).toHaveBeenCalledTimes(2);
    });

    it('re-hydrates digest A after an intervening unavailable issue without a built-in detour', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const entryB = makeImportedEntry('amp-b', MODEL_B_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });

        seedProjectDevice('track-1', {
            id: 'grinder-issue-clears-digest',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-issue-clears-digest',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);

        // Switch directly to unavailable entryB -> markIssue clears lastHydratedDigestByDevice.
        seedProjectDevice('track-1', {
            id: 'grinder-issue-clears-digest',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryB),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-issue-clears-digest',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(loggerWarn).toHaveBeenCalledTimes(1);
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-issue-clears-digest')).toBeUndefined();

        // Switch directly back to entryA (no built-in detour) -> must re-hydrate live audio and grinderStore.
        seedProjectDevice('track-1', {
            id: 'grinder-issue-clears-digest',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-issue-clears-digest',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(2);
        expect(getGrinderState('grinder-issue-clears-digest').patch.neuralModelProfile?.modelDigest).toBe(
            entryA.profile.modelDigest
        );
    });

    it('warns again when a forced hydration (audioDevice.loaded) hits the same issue after a non-forced warning', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [] });
        seedProjectDevice('track-1', {
            id: 'grinder-force-warns-again',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });

        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-force-warns-again',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(loggerWarn).toHaveBeenCalledTimes(1);

        // Forced hydration (e.g., fresh worklet loaded) must still warn despite matching lastIssueKey.
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-force-warns-again',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        expect(loggerWarn).toHaveBeenCalledTimes(2);
    });

    it('ignores audioDevice.loaded events for non-Grinder device types without hydrating or touching grinderStore', () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });
        seedProjectDevice('track-1', {
            id: 'grinder-type-filter',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });

        const bus = createEventBus();
        disposeSubscribers = initGrinderSubscribers({ eventBus: bus, logger: { warn: loggerWarn } });

        bus.emit('audioDevice.loaded', { deviceId: 'grinder-type-filter', deviceType: 'gluten' });

        expect(updateDevicePatch).not.toHaveBeenCalled();
        expect(getGrinderState('grinder-type-filter').patch.neuralModelSource).toBe('builtin');
    });

    it('fences an in-flight cold restore on colliding/ineligible target so its later rejection logs no stale warning', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const failingRestore = Promise.withResolvers<{ ok: true; entries: [] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(failingRestore.promise);
        seedProjectDevice('track-1', {
            id: 'grinder-colliding-id',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });

        const inFlight = hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-colliding-id',
            logger: { warn: loggerWarn },
            force: false,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1));

        // Colliding duplicate Grinder ID makes write target ineligible; a second hydration sees !initial and invalidates the device.
        mocks.resolveEligibleDeviceWriteTarget.mockReturnValue({ status: 'ineligible', reason: 'duplicate-device-id' });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-colliding-id',
            logger: { warn: loggerWarn },
            force: false,
        });

        // Earlier cold restore now rejects: because !initial called invalidateDevice, no stale warning is logged.
        failingRestore.reject(new Error('stale restore after collision'));
        await inFlight;
        expect(loggerWarn).not.toHaveBeenCalled();
    });

    it('fences a sibling channel cold restore when post-restore re-read sees an ineligible or replaced target', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const sharedRestore = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(sharedRestore.promise);
        seedProjectDevice('track-1', {
            id: 'grinder-post-restore-replaced',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });

        const dualRun = hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-post-restore-replaced',
            logger: { warn: loggerWarn },
            force: false,
            webOnly: false,
        });
        const webRun = hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-post-restore-replaced',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1));

        // Dual post-restore re-read observes an ineligible/colliding target (!current) and must invalidate
        // the device so the sibling web-only continuation is fenced even if the ID immediately becomes eligible again.
        mocks.resolveEligibleDeviceWriteTarget.mockReturnValueOnce({
            status: 'ineligible',
            reason: 'duplicate-device-id',
        });

        sharedRestore.resolve({ ok: true, entries: [entryA] });
        await Promise.all([dualRun, webRun]);

        expect(updateDevicePatch).not.toHaveBeenCalled();
        expect(loggerWarn).not.toHaveBeenCalled();
    });

    it('fences an earlier in-flight cold restore when a later synchronous unavailable settlement runs on the same channel', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const pendingRestore = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(pendingRestore.promise);
        seedProjectDevice('track-1', {
            id: 'grinder-sync-unavail-fence',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });

        // Earlier cold restore starts on 'dual'.
        const coldRun = hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-sync-unavail-fence',
            logger: { warn: loggerWarn },
            force: false,
            webOnly: false,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1));

        // Library becomes hydrated without entryA; a synchronous unavailable settlement runs on 'dual'.
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [] });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-sync-unavail-fence',
            logger: { warn: loggerWarn },
            force: false,
            webOnly: false,
        });
        expect(loggerWarn).toHaveBeenCalledTimes(1);

        // Earlier cold restore later rejects (or resolves with stale entries): it must be fenced and emit no second warning or patch.
        pendingRestore.reject(new Error('superseded cold restore error'));
        await coldRun;
        expect(loggerWarn).toHaveBeenCalledTimes(1);
        expect(updateDevicePatch).not.toHaveBeenCalled();
    });

    it('clears lastIssueKey when transitioning from unavailable digest to absent legacy scalar-only capture so returning warns again', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [] });

        seedProjectDevice('track-1', {
            id: 'grinder-issue-legacy-issue',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-issue-legacy-issue',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(loggerWarn).toHaveBeenCalledTimes(1);
        expect(grinderNeuralHydration.lastIssueKey('grinder-issue-legacy-issue')).toBeDefined();

        // Transition to an absent legacy scalar-only capture (resolved.status === 'none' -> clearHydratedDigestOnly clears lastIssueKey).
        seedProjectDevice('track-1', {
            id: 'grinder-issue-legacy-issue',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: {
                neuralEnabled: 1,
                engineMode: 1,
                neuralModelMode: 1,
                neuralCustomTier: 1,
                neuralCustomInputDrive: 2.2,
                neuralCustomAsymmetry: 0.1,
                neuralCustomOutputTrim: 0.9,
                neuralCustomContourMix: 0.4,
                neuralCustomLstmBias: 0,
            },
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-issue-legacy-issue',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(grinderNeuralHydration.lastIssueKey('grinder-issue-legacy-issue')).toBeUndefined();

        // Returning to unavailable entryA must warn a second time and update grinderStore.
        seedProjectDevice('track-1', {
            id: 'grinder-issue-legacy-issue',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-issue-legacy-issue',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(loggerWarn).toHaveBeenCalledTimes(2);
    });

    it('ignores audioDevice.removed events for non-Grinder device types without invalidating hydrated state or in-flight restores', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });
        seedProjectDevice('track-1', {
            id: 'grinder-remove-type-filter',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });

        const bus = createEventBus();
        disposeSubscribers = initGrinderSubscribers({ eventBus: bus, logger: { warn: loggerWarn } });

        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-remove-type-filter',
            logger: { warn: loggerWarn },
            force: false,
        });
        const token = grinderNeuralHydration.begin('grinder-remove-type-filter', 'dual');
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-remove-type-filter')).toBe(
            entryA.profile.modelDigest
        );

        bus.emit('audioDevice.removed', { deviceId: 'grinder-remove-type-filter', deviceType: 'gluten' });

        expect(grinderNeuralHydration.lastHydratedDigest('grinder-remove-type-filter')).toBe(
            entryA.profile.modelDigest
        );
        expect(grinderNeuralHydration.isCurrent('grinder-remove-type-filter', token)).toBe(true);
    });

    it('keeps dual unload armed when audioDevice.loaded webOnly reconciles legacy L before dual CRDT reconciliation', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });
        seedProjectDevice('track-1', {
            id: 'grinder-web-before-dual-legacy',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-before-dual-legacy',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        vi.mocked(updateDevicePatch).mockClear();

        const legacyParams = {
            neuralEnabled: 1,
            engineMode: 1,
            neuralModelMode: 1,
            neuralCustomTier: 1,
            neuralCustomInputDrive: 2.1,
            neuralCustomAsymmetry: -0.2,
            neuralCustomOutputTrim: 0.85,
            neuralCustomContourMix: 0.3,
            neuralCustomLstmBias: 0.05,
            neuralCustomModelDigest0: -1,
            neuralCustomModelDigest1: -1,
            neuralCustomModelDigest2: -1,
            neuralCustomModelDigest3: -1,
        };
        seedProjectDevice('track-1', {
            id: 'grinder-web-before-dual-legacy',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: legacyParams,
        });

        // Web-only reload runs first: unloads Web Audio only, must NOT clear dual loaded state or digest.
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-before-dual-legacy',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        expect(updateDevicePatch).toHaveBeenLastCalledWith(
            'track-1',
            'grinder-web-before-dual-legacy',
            expect.objectContaining({
                neuralModelMode: 'imported',
                profile: expect.objectContaining({ inputDrive: 2.1, modelDigest: null }),
            }),
            { webOnly: true }
        );
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-web-before-dual-legacy')).toBeUndefined();
        expect(grinderNeuralHydration.snapshotLoadedModels('grinder-web-before-dual-legacy')).toEqual({
            web: false,
            dual: true,
        });
        expect(getGrinderState('grinder-web-before-dual-legacy').patch.neuralModelProfile).toMatchObject({
            inputDrive: 2.1,
            model: null,
            modelDigest: null,
        });
        vi.mocked(updateDevicePatch).mockClear();

        // Subsequent dual CRDT reconciliation MUST still push a dual unload (no webOnly option) so Native unloads A.
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-before-dual-legacy',
            logger: { warn: loggerWarn },
            force: false,
            webOnly: false,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        expect(vi.mocked(updateDevicePatch).mock.calls[0]).toHaveLength(3);
        expect(updateDevicePatch).toHaveBeenLastCalledWith(
            'track-1',
            'grinder-web-before-dual-legacy',
            expect.objectContaining({
                neuralModelMode: 'imported',
                profile: expect.objectContaining({ inputDrive: 2.1, modelDigest: null }),
            })
        );
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-web-before-dual-legacy')).toBeUndefined();

        // A third reconcile on the same legacy L emits no duplicate patch.
        vi.mocked(updateDevicePatch).mockClear();
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-before-dual-legacy',
            logger: { warn: loggerWarn },
            force: false,
            webOnly: false,
        });
        expect(updateDevicePatch).not.toHaveBeenCalled();
    });

    it('unloads web-only hydrated NAM A and updates grinderStore when CRDT switches to legacy model-less L', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });
        seedProjectDevice('track-1', {
            id: 'grinder-web-only-to-legacy',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });

        // Hydrate A web-only (lastHydratedDigest remains undefined, webLoadedModelDevices tracks A).
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-only-to-legacy',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-web-only-to-legacy')).toBeUndefined();
        vi.mocked(updateDevicePatch).mockClear();

        // CRDT switches to legacy model-less L -> dual reconcile must push a DUAL unload (no webOnly option,
        // because Native may also have loaded A directly via projectDeviceForNativeBody) and update grinderStore.
        seedProjectDevice('track-1', {
            id: 'grinder-web-only-to-legacy',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: {
                neuralEnabled: 1,
                engineMode: 1,
                neuralModelMode: 1,
                neuralCustomTier: 2,
                neuralCustomInputDrive: 1.6,
                neuralCustomAsymmetry: 0.15,
                neuralCustomOutputTrim: 0.9,
                neuralCustomContourMix: 0.4,
                neuralCustomLstmBias: 0,
            },
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-only-to-legacy',
            logger: { warn: loggerWarn },
            force: false,
            webOnly: false,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        expect(vi.mocked(updateDevicePatch).mock.calls[0]).toHaveLength(3);
        expect(updateDevicePatch).toHaveBeenLastCalledWith(
            'track-1',
            'grinder-web-only-to-legacy',
            expect.objectContaining({
                neuralModelMode: 'imported',
                profile: expect.objectContaining({ preferredTier: 'nano', inputDrive: 1.6, modelDigest: null }),
            })
        );
        expect(getGrinderState('grinder-web-only-to-legacy').patch.neuralModelProfile?.inputDrive).toBe(1.6);

        // Follow-up reconcile on same L emits no duplicate patch.
        vi.mocked(updateDevicePatch).mockClear();
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-only-to-legacy',
            logger: { warn: loggerWarn },
            force: false,
            webOnly: false,
        });
        expect(updateDevicePatch).not.toHaveBeenCalled();
    });

    it('unloads dual NAM A on CRDT legacy L even after an intervening unavailable issue cleared lastHydratedDigest', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const entryB = makeImportedEntry('amp-b', MODEL_B_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });
        seedProjectDevice('track-1', {
            id: 'grinder-issue-then-legacy',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-issue-then-legacy',
            logger: { warn: loggerWarn },
            force: false,
        });
        vi.mocked(updateDevicePatch).mockClear();

        // Unavailable B clears lastHydratedDigest via markIssue without unloading A.
        seedProjectDevice('track-1', {
            id: 'grinder-issue-then-legacy',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryB),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-issue-then-legacy',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(loggerWarn).toHaveBeenCalledTimes(1);
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-issue-then-legacy')).toBeUndefined();

        // Switching to legacy model-less L must still push a dual unload to clear A on both Web Audio and Native.
        seedProjectDevice('track-1', {
            id: 'grinder-issue-then-legacy',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: {
                neuralEnabled: 1,
                engineMode: 1,
                neuralModelMode: 1,
                neuralCustomTier: 1,
                neuralCustomInputDrive: 1.9,
                neuralCustomAsymmetry: -0.1,
                neuralCustomOutputTrim: 0.75,
                neuralCustomContourMix: 0.25,
                neuralCustomLstmBias: 0,
            },
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-issue-then-legacy',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        expect(vi.mocked(updateDevicePatch).mock.calls[0]).toHaveLength(3);
        expect(updateDevicePatch).toHaveBeenLastCalledWith(
            'track-1',
            'grinder-issue-then-legacy',
            expect.objectContaining({
                neuralModelMode: 'imported',
                profile: expect.objectContaining({ inputDrive: 1.9, modelDigest: null }),
            })
        );
        expect(getGrinderState('grinder-issue-then-legacy').patch.neuralModelProfile?.inputDrive).toBe(1.9);
    });

    it('unloads dual NAM A on CRDT legacy L after a rejected applyRectifierHeavyRuntime rollback', async () => {
        vi.spyOn(appLogger, 'error').mockImplementation(() => {});
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });
        const encoded = encodeGrinderPatchCommands(
            migrateGrinderPatch({
                ...DEFAULT_PATCH,
                neuralModelSource: 'imported',
                neuralModelProfile: entryA.profile,
            })
        );
        const importedValues = Object.fromEntries(
            encoded.flatMap((cmd) => (cmd.kind === 'parameter' ? [[cmd.key, cmd.value]] : []))
        );
        const device: Device = {
            id: 'grinder-reject-then-legacy',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: importedValues,
        };
        seedProjectDevice('track-1', device);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [device])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-reject-then-legacy',
            logger: { warn: loggerWarn },
            force: false,
        });
        vi.mocked(updateDevicePatch).mockClear();

        // Redo to built-in Rectifier Heavy rejects: rollback must preserve/restore dual loaded state because A was not unloaded.
        const builtinDevice: Device = { ...device, parameterValues: { neuralModelMode: 0, neuralModelSlot: 0 } };
        seedProjectDevice('track-1', builtinDevice);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [builtinDevice])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        await applyRectifierHeavyRuntime(
            {
                trackId: 'track-1',
                deviceId: 'grinder-reject-then-legacy',
                presetId: 'gr-rectifier-heavy' as const,
                deviceIds: ['grinder-reject-then-legacy'],
                ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
                before: importedValues,
                after: { neuralModelMode: 0, neuralModelSlot: 0 },
            },
            {
                play: vi.fn(async () => {
                    throw new Error('native refused preset');
                }),
                readEffectiveValue: () => undefined,
            }
        );
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-reject-then-legacy')).toBeUndefined();

        // CRDT now settles on legacy model-less L -> must push dual unload so both carriers drop A.
        seedProjectDevice('track-1', {
            ...device,
            parameterValues: {
                neuralEnabled: 1,
                engineMode: 1,
                neuralModelMode: 1,
                neuralCustomTier: 1,
                neuralCustomInputDrive: 2.3,
                neuralCustomAsymmetry: 0.05,
                neuralCustomOutputTrim: 0.8,
                neuralCustomContourMix: 0.35,
                neuralCustomLstmBias: -0.05,
            },
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-reject-then-legacy',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        expect(vi.mocked(updateDevicePatch).mock.calls[0]).toHaveLength(3);
        expect(updateDevicePatch).toHaveBeenLastCalledWith(
            'track-1',
            'grinder-reject-then-legacy',
            expect.objectContaining({
                neuralModelMode: 'imported',
                profile: expect.objectContaining({ inputDrive: 2.3, modelDigest: null }),
            })
        );
        expect(getGrinderState('grinder-reject-then-legacy').patch.neuralModelProfile?.inputDrive).toBe(2.3);
    });

    it('preserves Native pending-unload across syncGrinderPatchToAudio of an orphaned digested profile so later legacy L unloads dual', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const entryB = makeImportedEntry('amp-b', MODEL_B_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });
        seedProjectDevice('track-1', {
            id: 'grinder-orphan-sync-then-legacy',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-orphan-sync-then-legacy',
            logger: { warn: loggerWarn },
            force: false,
        });
        vi.mocked(updateDevicePatch).mockClear();

        // Sync an orphaned digested profile (model: null, modelDigest: digestB): Native refuses to unload A,
        // so recordExplicitSync must preserve dual unload pending while clearing lastHydratedDigest and webLoaded.
        const orphanedPatch = migrateGrinderPatch({
            ...DEFAULT_PATCH,
            neuralModelSource: 'imported',
            neuralModelProfile: {
                ...entryB.profile,
                model: null,
            },
        });
        syncGrinderPatchToAudio({
            patch: orphanedPatch,
            ref: { trackId: 'track-1', deviceId: 'grinder-orphan-sync-then-legacy' },
            persist_device_param: vi.fn(),
            update_device_param: vi.fn(),
            update_device_patch: vi.fn(),
            resolve_eligible_device_write_target: () => ({
                status: 'eligible',
                trackId: 'track-1',
                deviceId: 'grinder-orphan-sync-then-legacy',
            }),
        });
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-orphan-sync-then-legacy')).toBeUndefined();
        expect(grinderNeuralHydration.snapshotLoadedModels('grinder-orphan-sync-then-legacy')).toEqual({
            web: false,
            dual: true,
        });

        // Subsequent CRDT transition to legacy model-less L must push a dual unload (no webOnly) and update grinderStore.
        seedProjectDevice('track-1', {
            id: 'grinder-orphan-sync-then-legacy',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: {
                neuralEnabled: 1,
                engineMode: 1,
                neuralModelMode: 1,
                neuralCustomTier: 1,
                neuralCustomInputDrive: 2.7,
                neuralCustomAsymmetry: -0.1,
                neuralCustomOutputTrim: 0.9,
                neuralCustomContourMix: 0.5,
                neuralCustomLstmBias: 0,
            },
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-orphan-sync-then-legacy',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        expect(vi.mocked(updateDevicePatch).mock.calls[0]).toHaveLength(3);
        expect(updateDevicePatch).toHaveBeenLastCalledWith(
            'track-1',
            'grinder-orphan-sync-then-legacy',
            expect.objectContaining({
                neuralModelMode: 'imported',
                profile: expect.objectContaining({ inputDrive: 2.7, modelDigest: null }),
            })
        );
        expect(getGrinderState('grinder-orphan-sync-then-legacy').patch.neuralModelProfile?.inputDrive).toBe(2.7);
    });

    it('pushes a dual unload on CRDT legacy L after markIssue -> library import (Native direct load), while repeat and fresh legacy reconciles are no-ops', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [] });

        // (a) Fresh legacy L with no prior imported/loaded state is a no-op.
        const legacyParams = {
            neuralEnabled: 1,
            engineMode: 1,
            neuralModelMode: 1,
            neuralCustomTier: 1,
            neuralCustomInputDrive: 1.75,
            neuralCustomAsymmetry: 0.1,
            neuralCustomOutputTrim: 0.85,
            neuralCustomContourMix: 0.3,
            neuralCustomLstmBias: 0,
        };
        seedProjectDevice('track-1', {
            id: 'grinder-fresh-legacy',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: legacyParams,
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-fresh-legacy',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(updateDevicePatch).not.toHaveBeenCalled();

        // (b) Unavailable digest triggers markIssue (no prior hydration); user imports entryA so Native can load it directly.
        seedProjectDevice('track-1', {
            id: 'grinder-issue-import-legacy',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-issue-import-legacy',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(loggerWarn).toHaveBeenCalledTimes(1);
        expect(updateDevicePatch).not.toHaveBeenCalled();

        // User imports entryA into library, then CRDT transitions directly to legacy model-less L -> must push dual unload.
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });
        seedProjectDevice('track-1', {
            id: 'grinder-issue-import-legacy',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: legacyParams,
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-issue-import-legacy',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        expect(vi.mocked(updateDevicePatch).mock.calls[0]).toHaveLength(3);
        expect(updateDevicePatch).toHaveBeenLastCalledWith(
            'track-1',
            'grinder-issue-import-legacy',
            expect.objectContaining({
                neuralModelMode: 'imported',
                profile: expect.objectContaining({ inputDrive: 1.75, modelDigest: null }),
            })
        );

        // Repeat reconcile on settled legacy L is an idempotent no-op.
        vi.mocked(updateDevicePatch).mockClear();
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-issue-import-legacy',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(updateDevicePatch).not.toHaveBeenCalled();
    });

    it('restores webLoadedModelDevices on rejected applyRectifierHeavyRuntime rollback so a subsequent webOnly legacy L still unloads Web Audio', async () => {
        vi.spyOn(appLogger, 'error').mockImplementation(() => {});
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });
        const encoded = encodeGrinderPatchCommands(
            migrateGrinderPatch({
                ...DEFAULT_PATCH,
                neuralModelSource: 'imported',
                neuralModelProfile: entryA.profile,
            })
        );
        const importedValues = Object.fromEntries(
            encoded.flatMap((cmd) => (cmd.kind === 'parameter' ? [[cmd.key, cmd.value]] : []))
        );
        const device: Device = {
            id: 'grinder-web-rollback-legacy',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: importedValues,
        };
        seedProjectDevice('track-1', device);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [device])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        // Web-only hydration sets webLoadedModelDevices = true, dual = false.
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-rollback-legacy',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        expect(grinderNeuralHydration.snapshotLoadedModels('grinder-web-rollback-legacy')).toEqual({
            web: true,
            dual: false,
        });
        vi.mocked(updateDevicePatch).mockClear();

        // Forward apply to built-in Rectifier Heavy rejects -> rollback must restore webLoadedModelDevices = true.
        const builtinDevice: Device = { ...device, parameterValues: { neuralModelMode: 0, neuralModelSlot: 0 } };
        seedProjectDevice('track-1', builtinDevice);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [builtinDevice])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        await applyRectifierHeavyRuntime(
            {
                trackId: 'track-1',
                deviceId: 'grinder-web-rollback-legacy',
                presetId: 'gr-rectifier-heavy' as const,
                deviceIds: ['grinder-web-rollback-legacy'],
                ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
                before: importedValues,
                after: { neuralModelMode: 0, neuralModelSlot: 0 },
            },
            {
                play: vi.fn(async () => {
                    throw new Error('web rejected preset');
                }),
                readEffectiveValue: () => undefined,
            }
        );

        // Subsequent webOnly pass on legacy model-less L must unload Web Audio ({ webOnly: true }).
        seedProjectDevice('track-1', {
            ...device,
            parameterValues: {
                neuralEnabled: 1,
                engineMode: 1,
                neuralModelMode: 1,
                neuralCustomTier: 1,
                neuralCustomInputDrive: 2.05,
                neuralCustomAsymmetry: 0,
                neuralCustomOutputTrim: 0.9,
                neuralCustomContourMix: 0.3,
                neuralCustomLstmBias: 0,
            },
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-rollback-legacy',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        expect(updateDevicePatch).toHaveBeenLastCalledWith(
            'track-1',
            'grinder-web-rollback-legacy',
            expect.objectContaining({
                neuralModelMode: 'imported',
                profile: expect.objectContaining({ inputDrive: 2.05, modelDigest: null }),
            }),
            { webOnly: true }
        );
    });

    it('skips webOnly unload and preserves in-flight grinderStore edits when no Web-loaded NAM exists or after a webOnly unload already ran', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });
        const legacyParams = {
            neuralEnabled: 1,
            engineMode: 1,
            neuralModelMode: 1,
            neuralCustomTier: 1,
            neuralCustomInputDrive: 1.5,
            neuralCustomAsymmetry: 0,
            neuralCustomOutputTrim: 0.8,
            neuralCustomContourMix: 0.2,
            neuralCustomLstmBias: 0,
        };

        // (a) Fresh model-less legacy Grinder with no Web-loaded NAM: force + webOnly must not push or overwrite grinderStore.
        seedProjectDevice('track-1', {
            id: 'grinder-web-none-noop',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: legacyParams,
        });
        replaceGrinderProjectParameters('grinder-web-none-noop', { ...legacyParams, gain: 7.5 });

        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-none-noop',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        expect(updateDevicePatch).not.toHaveBeenCalled();
        expect(getGrinderState('grinder-web-none-noop').patch.gain).toBe(7.5);

        // (b) After web-only unload of NAM A, a repeated webOnly pass also preserves in-flight edits and emits no second patch.
        seedProjectDevice('track-1', {
            id: 'grinder-web-none-noop',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-none-noop',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        vi.mocked(updateDevicePatch).mockClear();

        seedProjectDevice('track-1', {
            id: 'grinder-web-none-noop',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: legacyParams,
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-none-noop',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        vi.mocked(updateDevicePatch).mockClear();

        replaceGrinderProjectParameters('grinder-web-none-noop', { ...legacyParams, gain: 8.25 });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-none-noop',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        expect(updateDevicePatch).not.toHaveBeenCalled();
        expect(getGrinderState('grinder-web-none-noop').patch.gain).toBe(8.25);
    });

    it('consumes webLoadedModelDevices on webOnly revert-to-builtin so a subsequent webOnly legacy L emits no unload patch', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });
        seedProjectDevice('track-1', {
            id: 'grinder-web-builtin-consume',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });

        // Hydrate A on web-only.
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-builtin-consume',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        expect(grinderNeuralHydration.snapshotLoadedModels('grinder-web-builtin-consume').web).toBe(true);
        vi.mocked(updateDevicePatch).mockClear();

        // Mid-restore web-only revert to built-in consumes webLoadedModelDevices.
        seedProjectDevice('track-1', {
            id: 'grinder-web-builtin-consume',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 0, neuralModelSlot: 2 },
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-builtin-consume',
            logger: { warn: loggerWarn },
            force: false,
            webOnly: true,
        });
        expect(updateDevicePatch).toHaveBeenCalledWith(
            'track-1',
            'grinder-web-builtin-consume',
            { neuralModelMode: 'builtin', neuralModelSlot: 2 },
            { webOnly: true }
        );
        expect(grinderNeuralHydration.snapshotLoadedModels('grinder-web-builtin-consume').web).toBe(false);
        vi.mocked(updateDevicePatch).mockClear();

        // Subsequent webOnly pass on legacy model-less L must NOT emit a spurious unload patch.
        seedProjectDevice('track-1', {
            id: 'grinder-web-builtin-consume',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: {
                neuralEnabled: 1,
                engineMode: 1,
                neuralModelMode: 1,
                neuralCustomTier: 1,
                neuralCustomInputDrive: 1.4,
                neuralCustomAsymmetry: 0,
                neuralCustomOutputTrim: 0.9,
                neuralCustomContourMix: 0.3,
                neuralCustomLstmBias: 0,
            },
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-builtin-consume',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        expect(updateDevicePatch).not.toHaveBeenCalled();
    });

    it('clears lastHydratedDigest on webOnly unload so returning to NAM A via non-forced dual reconciliation re-hydrates Web Audio', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });
        seedProjectDevice('track-1', {
            id: 'grinder-web-unload-return-a',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-unload-return-a',
            logger: { warn: loggerWarn },
            force: false,
        });
        vi.mocked(updateDevicePatch).mockClear();

        // Web-only reload lands on legacy L: unloads Web Audio and clears lastHydratedDigest while keeping dual armed.
        seedProjectDevice('track-1', {
            id: 'grinder-web-unload-return-a',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: {
                neuralEnabled: 1,
                engineMode: 1,
                neuralModelMode: 1,
                neuralCustomTier: 1,
                neuralCustomInputDrive: 1.8,
                neuralCustomAsymmetry: 0,
                neuralCustomOutputTrim: 0.9,
                neuralCustomContourMix: 0.3,
                neuralCustomLstmBias: 0,
            },
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-unload-return-a',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        vi.mocked(updateDevicePatch).mockClear();

        // Project switches back to A before dual reconcile runs: non-forced dual reconcile must NOT skip A!
        seedProjectDevice('track-1', {
            id: 'grinder-web-unload-return-a',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-unload-return-a',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        expect(vi.mocked(updateDevicePatch).mock.calls[0]).toHaveLength(3);
        const rehydrated = vi.mocked(updateDevicePatch).mock.calls[0]?.[2] as { modelJson: string };
        expect(JSON.parse(rehydrated.modelJson)).toEqual(MODEL_A_DOCUMENT);
    });

    it('clears web loaded state and lastHydratedDigest when forced audioDevice.loaded lands on builtin so returning to NAM A re-hydrates', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });
        seedProjectDevice('track-1', {
            id: 'grinder-forced-builtin-return-a',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-forced-builtin-return-a',
            logger: { warn: loggerWarn },
            force: false,
        });
        vi.mocked(updateDevicePatch).mockClear();

        // Project transiently switches to builtin and audioDevice.loaded (force: true, webOnly: true) fires.
        seedProjectDevice('track-1', {
            id: 'grinder-forced-builtin-return-a',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 0, neuralModelSlot: 1 },
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-forced-builtin-return-a',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        expect(updateDevicePatch).not.toHaveBeenCalled();
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-forced-builtin-return-a')).toBeUndefined();
        expect(grinderNeuralHydration.snapshotLoadedModels('grinder-forced-builtin-return-a')).toEqual({
            web: false,
            dual: true,
        });

        // Project switches back to A -> non-forced dual reconcile must re-hydrate A onto Web Audio.
        seedProjectDevice('track-1', {
            id: 'grinder-forced-builtin-return-a',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-forced-builtin-return-a',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        const rehydrated = vi.mocked(updateDevicePatch).mock.calls[0]?.[2] as { modelJson: string };
        expect(JSON.parse(rehydrated.modelJson)).toEqual(MODEL_A_DOCUMENT);
    });

    it('reconciles live legacy Grinders on importGrinderNeuralModels so a subsequent CRDT transition to unmatched legacy P2 unloads dual', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [] });
        mocks.persistGrinderNeuralLibrary.mockResolvedValue({ ok: true });
        mocks.pickFiles.mockResolvedValueOnce([
            new File([JSON.stringify(MODEL_A_DOCUMENT)], 'amp-a.nam', { type: 'application/json' }),
        ]);

        // Project opens with legacy scalar profile P1 matching M1 while library is empty.
        seedProjectDevice('track-1', {
            id: 'grinder-import-reconcile',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeLegacyScalarOnlyParams(entryA),
        });
        reconcileGrinderNeuralModelsFromProject();
        expect(updateDevicePatch).not.toHaveBeenCalled();

        // User imports M1 via importGrinderNeuralModels -> live Grinder must reconcile and hydrate M1 immediately.
        const imported = await importGrinderNeuralModels();
        expect(imported).toHaveLength(1);
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));
        const firstSent = vi.mocked(updateDevicePatch).mock.calls[0]?.[2] as { modelJson: string };
        expect(JSON.parse(firstSent.modelJson)).toEqual(MODEL_A_DOCUMENT);
        vi.mocked(updateDevicePatch).mockClear();

        // Subsequent CRDT transition from P1 to unmatched legacy P2 must push a dual unload (no webOnly option).
        seedProjectDevice('track-1', {
            id: 'grinder-import-reconcile',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: {
                neuralEnabled: 1,
                engineMode: 1,
                neuralModelMode: 1,
                neuralCustomTier: 1,
                neuralCustomInputDrive: 3.1,
                neuralCustomAsymmetry: -0.25,
                neuralCustomOutputTrim: 0.75,
                neuralCustomContourMix: 0.6,
                neuralCustomLstmBias: 0.1,
            },
        });
        reconcileGrinderNeuralModelsFromProject();
        await vi.waitFor(() => expect(updateDevicePatch).toHaveBeenCalledTimes(1));
        expect(vi.mocked(updateDevicePatch).mock.calls[0]).toHaveLength(3);
        expect(updateDevicePatch).toHaveBeenLastCalledWith(
            'track-1',
            'grinder-import-reconcile',
            expect.objectContaining({
                neuralModelMode: 'imported',
                profile: expect.objectContaining({ inputDrive: 3.1, modelDigest: null }),
            })
        );
    });

    it('fences both in-flight cold restore and pending applyRectifierHeavyRuntime tokens when CRDT pruning removes a Grinder without audioDevice.removed', async () => {
        vi.spyOn(appLogger, 'error').mockImplementation(() => {});
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);

        // (a) Cold restore token is fenced by CRDT pruning even if the same device ID reappears before IndexedDB settles.
        const pendingRestore = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(pendingRestore.promise);
        seedProjectDevice('track-1', {
            id: 'grinder-prune-cold',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        const coldRun = hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-prune-cold',
            logger: { warn: loggerWarn },
            force: false,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1));

        // Remove grinder-prune-cold from project WITHOUT emitting audioDevice.removed -> CRDT reconcile prunes it.
        mocks.getTrackStoreState.mockReturnValue({ tracks: [], selectedTrackId: null, ghostClips: [] });
        reconcileGrinderNeuralModelsFromProject();

        // Same device ID reappears before cold restore finishes; settling the stale restore must be fenced.
        seedProjectDevice('track-1', {
            id: 'grinder-prune-cold',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        pendingRestore.resolve({ ok: true, entries: [entryA] });
        await coldRun;
        expect(updateDevicePatch).not.toHaveBeenCalled();

        // (b) Pending applyRectifierHeavyRuntime sync token is fenced by CRDT pruning (no rollback or notifyUser toast).
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entryA] });
        const encoded = encodeGrinderPatchCommands(
            migrateGrinderPatch({
                ...DEFAULT_PATCH,
                neuralModelSource: 'imported',
                neuralModelProfile: entryA.profile,
            })
        );
        const importedValues = Object.fromEntries(
            encoded.flatMap((cmd) => (cmd.kind === 'parameter' ? [[cmd.key, cmd.value]] : []))
        );
        const device: Device = {
            id: 'grinder-prune-sync',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: importedValues,
        };
        seedProjectDevice('track-1', device);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [device])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const pendingPlay = Promise.withResolvers<void>();
        const applying = applyRectifierHeavyRuntime(
            {
                trackId: 'track-1',
                deviceId: 'grinder-prune-sync',
                presetId: 'gr-rectifier-heavy' as const,
                direction: 'undo' as const,
                deviceIds: ['grinder-prune-sync'],
                ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
                before: importedValues,
                after: { neuralModelMode: 0, neuralModelSlot: 0 },
            },
            { play: () => pendingPlay.promise, readEffectiveValue: () => undefined }
        );

        // Prune grinder-prune-sync via CRDT reconcile (no audioDevice.removed), then re-add same ID before rejection.
        mocks.getTrackStoreState.mockReturnValue({ tracks: [], selectedTrackId: null, ghostClips: [] });
        reconcileGrinderNeuralModelsFromProject();
        seedProjectDevice('track-1', device);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [device])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        vi.mocked(notifyUser).mockClear();
        pendingPlay.reject(new Error('stale preset after CRDT prune'));
        await applying;
        expect(notifyUser).not.toHaveBeenCalled();
        expect(grinderNeuralHydration.needsBuiltinRevert('grinder-prune-sync')).toBe(false);
    });

    it('clears lastHydratedDigest when webOnly hydrates a different digest B so returning to A re-hydrates, while keeping same-digest webOnly reloads deduplicated', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const entryB = makeImportedEntry('amp-b', MODEL_B_DOCUMENT);
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [entryA, entryB],
        });

        // (a) dual A -> webOnly A -> dual A keeps lastHydratedDigest intact and skips duplicate dual push.
        seedProjectDevice('track-1', {
            id: 'grinder-web-same-digest',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-same-digest',
            logger: { warn: loggerWarn },
            force: false,
        });
        vi.mocked(updateDevicePatch).mockClear();

        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-same-digest',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-web-same-digest')).toBe(entryA.profile.modelDigest);
        vi.mocked(updateDevicePatch).mockClear();

        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-same-digest',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(updateDevicePatch).not.toHaveBeenCalled();

        // (b) dual A -> webOnly B -> dual A clears lastHydratedDigest on mismatch so dual A re-hydrates live audio & grinderStore.
        seedProjectDevice('track-1', {
            id: 'grinder-web-swap-digest',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-swap-digest',
            logger: { warn: loggerWarn },
            force: false,
        });
        vi.mocked(updateDevicePatch).mockClear();

        seedProjectDevice('track-1', {
            id: 'grinder-web-swap-digest',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryB),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-swap-digest',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-web-swap-digest')).toBeUndefined();
        expect(getGrinderState('grinder-web-swap-digest').patch.neuralModelProfile?.modelDigest).toBe(
            entryB.profile.modelDigest
        );
        vi.mocked(updateDevicePatch).mockClear();

        seedProjectDevice('track-1', {
            id: 'grinder-web-swap-digest',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-web-swap-digest',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        expect(vi.mocked(updateDevicePatch).mock.calls[0]).toHaveLength(3);
        const rehydrated = vi.mocked(updateDevicePatch).mock.calls[0]?.[2] as { modelJson: string };
        expect(JSON.parse(rehydrated.modelJson)).toEqual(MODEL_A_DOCUMENT);
        expect(getGrinderState('grinder-web-swap-digest').patch.neuralModelProfile?.modelDigest).toBe(
            entryA.profile.modelDigest
        );
    });

    it('fences earlier web-channel cold restores on forced builtin audioDevice.loaded for both rejection and resolution', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);

        // (a) Rejection path: superseded web cold restore logs no stale warning while dual remains armed.
        const rejectingRestore = Promise.withResolvers<{ ok: true; entries: [] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(rejectingRestore.promise);
        seedProjectDevice('track-1', {
            id: 'grinder-forced-builtin-fence-reject',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        const staleRejectRun = hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-forced-builtin-fence-reject',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1));

        seedProjectDevice('track-1', {
            id: 'grinder-forced-builtin-fence-reject',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 0, neuralModelSlot: 1 },
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-forced-builtin-fence-reject',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        expect(grinderNeuralHydration.needsBuiltinRevert('grinder-forced-builtin-fence-reject')).toBe(true);

        rejectingRestore.reject(new Error('stale web restore error'));
        await staleRejectRun;
        expect(loggerWarn).not.toHaveBeenCalled();

        // (b) Resolution path: superseded web cold restore emits no redundant builtin patch or grinderStore overwrite.
        const resolvingRestore = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(resolvingRestore.promise);
        seedProjectDevice('track-1', {
            id: 'grinder-forced-builtin-fence-resolve',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        const staleResolveRun = hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-forced-builtin-fence-resolve',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(2));

        seedProjectDevice('track-1', {
            id: 'grinder-forced-builtin-fence-resolve',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 0, neuralModelSlot: 2, gain: 3.0 },
        });
        replaceGrinderProjectParameters('grinder-forced-builtin-fence-resolve', {
            neuralModelMode: 0,
            neuralModelSlot: 2,
            gain: 9.0,
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-forced-builtin-fence-resolve',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });

        resolvingRestore.resolve({ ok: true, entries: [entryA] });
        await staleResolveRun;
        expect(updateDevicePatch).not.toHaveBeenCalled();
        expect(getGrinderState('grinder-forced-builtin-fence-resolve').patch.gain).toBe(9.0);
        expect(grinderNeuralHydration.needsBuiltinRevert('grinder-forced-builtin-fence-resolve')).toBe(true);
    });

    it('fences a pending built-in applyRectifierHeavyRuntime forward apply tracked only in syncGenerationByDevice when CRDT prunes the Grinder', async () => {
        const errorSpy = vi.spyOn(appLogger, 'error').mockImplementation(() => {});
        const builtinDevice: Device = {
            id: 'grinder-prune-builtin-sync',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 0, neuralModelSlot: 0 },
        };
        seedProjectDevice('track-1', builtinDevice);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [builtinDevice])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        // Built-in forward apply records modelDigest: null, importedActive: false -> tracked ONLY in generation maps!
        const pendingPlay = Promise.withResolvers<void>();
        const applying = applyRectifierHeavyRuntime(
            {
                trackId: 'track-1',
                deviceId: 'grinder-prune-builtin-sync',
                presetId: 'gr-rectifier-heavy' as const,
                deviceIds: ['grinder-prune-builtin-sync'],
                ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
                before: { neuralModelMode: 0, neuralModelSlot: 1 },
                after: { neuralModelMode: 0, neuralModelSlot: 0 },
            },
            { play: () => pendingPlay.promise, readEffectiveValue: () => undefined }
        );
        expect(grinderNeuralHydration.needsBuiltinRevert('grinder-prune-builtin-sync')).toBe(false);

        // CRDT removes the Grinder WITHOUT audioDevice.removed -> pruneAbsentDevices must still discover it via syncGenerationByDevice.
        mocks.getTrackStoreState.mockReturnValue({ tracks: [], selectedTrackId: null, ghostClips: [] });
        reconcileGrinderNeuralModelsFromProject();

        // Same ID reappears before play() rejects -> fenced syncToken suppresses error logging and notifyUser toast.
        seedProjectDevice('track-1', builtinDevice);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [builtinDevice])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        vi.mocked(notifyUser).mockClear();
        pendingPlay.reject(new Error('stale builtin preset after CRDT prune'));
        await applying;
        expect(notifyUser).not.toHaveBeenCalled();
        expect(errorSpy).not.toHaveBeenCalled();
    });

    it('restores an unhydrated neural library before cold applyRectifierHeavyRuntime undo back to a digested NAM capture and fences concurrent reconciliation', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const pendingRestore = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(pendingRestore.promise);

        const encoded = encodeGrinderPatchCommands(
            migrateGrinderPatch({
                ...DEFAULT_PATCH,
                gain: 7.25,
                neuralModelSource: 'imported',
                neuralModelProfile: entryA.profile,
            })
        );
        const beforeValues = Object.fromEntries(
            encoded.flatMap((cmd) => (cmd.kind === 'parameter' ? [[cmd.key, cmd.value]] : []))
        );
        const device: Device = {
            id: 'grinder-cold-undo-digest',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: beforeValues,
        };
        seedProjectDevice('track-1', device);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [device])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const play = vi.fn<Parameters<typeof applyRectifierHeavyRuntime>[1]['play']>(async () => {});
        const undoRun = applyRectifierHeavyRuntime(
            {
                trackId: 'track-1',
                deviceId: 'grinder-cold-undo-digest',
                presetId: 'gr-rectifier-heavy' as const,
                direction: 'undo' as const,
                deviceIds: ['grinder-cold-undo-digest'],
                ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
                before: beforeValues,
                after: { neuralModelMode: 0, neuralModelSlot: 0 },
            },
            { play, readEffectiveValue: () => undefined }
        );

        // Concurrent CRDT hydration starts while IndexedDB restore is in flight.
        const concurrentHydration = hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-cold-undo-digest',
            logger: { warn: loggerWarn },
            force: false,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1));
        expect(play).not.toHaveBeenCalled();

        pendingRestore.resolve({ ok: true, entries: [entryA] });
        await Promise.all([undoRun, concurrentHydration]);

        expect(play).toHaveBeenCalledTimes(1);
        const sentPlayback = play.mock.calls[0]?.[0];
        if (!sentPlayback) {
            throw new Error('Expected applyRectifierHeavyRuntime to pass a playback payload to play()');
        }
        expect(JSON.parse(sentPlayback.native.modelJson ?? 'null')).toEqual(MODEL_A_DOCUMENT);
        const webNeural = sentPlayback.web.neural;
        expect(webNeural).toMatchObject({ neuralModelMode: 'imported', modelJson: expect.any(String) });
        const webModelJson =
            typeof webNeural === 'object' &&
            webNeural !== null &&
            'modelJson' in webNeural &&
            typeof webNeural.modelJson === 'string'
                ? webNeural.modelJson
                : 'null';
        expect(JSON.parse(webModelJson)).toEqual(MODEL_A_DOCUMENT);
        expect(sentPlayback.web.parameters).toContainEqual({ parameterId: 'gain', value: 7.25 });
        expect(getGrinderState('grinder-cold-undo-digest').patch.gain).toBe(7.25);
        expect(getGrinderState('grinder-cold-undo-digest').patch.neuralModelProfile?.modelDigest).toBe(
            entryA.profile.modelDigest
        );
        expect(notifyUser).not.toHaveBeenCalled();
        expect(updateDevicePatch).not.toHaveBeenCalled();
    });

    it('restores an unhydrated neural library before cold applyRectifierHeavyRuntime undo back to a legacy scalar-matched NAM capture', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const pendingRestore = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(pendingRestore.promise);

        const legacyBefore = {
            ...makeLegacyScalarOnlyParams(entryA),
            gain: 6.5,
        };
        const device: Device = {
            id: 'grinder-cold-undo-legacy',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: legacyBefore,
        };
        seedProjectDevice('track-1', device);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [device])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const play = vi.fn<Parameters<typeof applyRectifierHeavyRuntime>[1]['play']>(async () => {});
        const undoRun = applyRectifierHeavyRuntime(
            {
                trackId: 'track-1',
                deviceId: 'grinder-cold-undo-legacy',
                presetId: 'gr-rectifier-heavy' as const,
                direction: 'undo' as const,
                deviceIds: ['grinder-cold-undo-legacy'],
                ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
                before: legacyBefore,
                after: { neuralModelMode: 0, neuralModelSlot: 0 },
            },
            { play, readEffectiveValue: () => undefined }
        );
        const concurrentHydration = hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-cold-undo-legacy',
            logger: { warn: loggerWarn },
            force: false,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1));

        pendingRestore.resolve({ ok: true, entries: [entryA] });
        await Promise.all([undoRun, concurrentHydration]);

        expect(play).toHaveBeenCalledTimes(1);
        const sentPlayback = play.mock.calls[0]?.[0];
        if (!sentPlayback) {
            throw new Error('Expected applyRectifierHeavyRuntime to pass a playback payload to play()');
        }
        expect(sentPlayback.native.modelJson).not.toBeNull();
        expect(JSON.parse(sentPlayback.native.modelJson ?? 'null')).toEqual(MODEL_A_DOCUMENT);
        const webNeural = sentPlayback.web.neural;
        expect(webNeural).toMatchObject({ neuralModelMode: 'imported', modelJson: expect.any(String) });
        const webModelJson =
            typeof webNeural === 'object' &&
            webNeural !== null &&
            'modelJson' in webNeural &&
            typeof webNeural.modelJson === 'string'
                ? webNeural.modelJson
                : 'null';
        expect(JSON.parse(webModelJson)).toEqual(MODEL_A_DOCUMENT);
        expect(updateDevicePatch).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('fences cold applyRectifierHeavyRuntime across restoreGrinderNeuralLibrary awaits on superseding call, project reset, removal, ABA prune, and rejection', async () => {
        const errorSpy = vi.spyOn(appLogger, 'error').mockImplementation(() => {});
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const encoded = encodeGrinderPatchCommands(
            migrateGrinderPatch({
                ...DEFAULT_PATCH,
                neuralModelSource: 'imported',
                neuralModelProfile: entryA.profile,
            })
        );
        const beforeValues = Object.fromEntries(
            encoded.flatMap((cmd) => (cmd.kind === 'parameter' ? [[cmd.key, cmd.value]] : []))
        );
        const makePayload = (deviceId: string) => ({
            trackId: 'track-1',
            deviceId,
            presetId: 'gr-rectifier-heavy' as const,
            direction: 'undo' as const,
            deviceIds: [deviceId],
            ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
            before: beforeValues,
            after: { neuralModelMode: 0, neuralModelSlot: 0 },
        });
        const seedDevice = (deviceId: string, parameterValues: Record<string, number> = beforeValues) => {
            const dev: Device = { id: deviceId, name: 'Grinder', type: 'grinder', bypassed: false, parameterValues };
            seedProjectDevice('track-1', dev);
            trackStore.set({
                tracks: [makeTrackWithDevices('track-1', [dev])],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
        };

        // (a) Superseded by a newer applyRectifierHeavyRuntime during restore await.
        const restoreA = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(restoreA.promise);
        seedDevice('grinder-fence-superseded');
        const playOld = vi.fn(async () => {});
        const playNew = vi.fn(async () => {});
        const oldRun = applyRectifierHeavyRuntime(makePayload('grinder-fence-superseded'), {
            play: playOld,
            readEffectiveValue: () => undefined,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1));
        const newRun = applyRectifierHeavyRuntime(makePayload('grinder-fence-superseded'), {
            play: playNew,
            readEffectiveValue: () => undefined,
        });
        restoreA.resolve({ ok: true, entries: [entryA] });
        await Promise.all([oldRun, newRun]);
        expect(playOld).not.toHaveBeenCalled();
        expect(playNew).toHaveBeenCalledTimes(1);

        // (b) Project switch (resetGrinderForProject) during restore await.
        resetGrinderForProject();
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
        const restoreB = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(restoreB.promise);
        seedDevice('grinder-fence-reset');
        const playReset = vi.fn(async () => {});
        const resetRun = applyRectifierHeavyRuntime(makePayload('grinder-fence-reset'), {
            play: playReset,
            readEffectiveValue: () => undefined,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(2));
        resetGrinderForProject();
        restoreB.resolve({ ok: true, entries: [entryA] });
        await resetRun;
        expect(playReset).not.toHaveBeenCalled();

        // (c) Device removed during restore await.
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
        const restoreC = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(restoreC.promise);
        seedDevice('grinder-fence-removed');
        const playRemoved = vi.fn(async () => {});
        const removedRun = applyRectifierHeavyRuntime(makePayload('grinder-fence-removed'), {
            play: playRemoved,
            readEffectiveValue: () => undefined,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(3));
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [], selectedTrackId: null, ghostClips: [] });
        mocks.resolveEligibleDeviceWriteTarget.mockReturnValue({ status: 'ineligible', reason: 'missing' });
        restoreC.resolve({ ok: true, entries: [entryA] });
        await removedRun;
        expect(playRemoved).not.toHaveBeenCalled();

        // (d) ABA: device pruned via CRDT and re-added with the same ID during restore await -> must be fenced.
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
        const restoreD = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(restoreD.promise);
        seedDevice('grinder-fence-aba');
        const playAba = vi.fn(async () => {});
        const abaRun = applyRectifierHeavyRuntime(makePayload('grinder-fence-aba'), {
            play: playAba,
            readEffectiveValue: () => undefined,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(4));
        mocks.getTrackStoreState.mockReturnValue({ tracks: [], selectedTrackId: null, ghostClips: [] });
        reconcileGrinderNeuralModelsFromProject();
        seedDevice('grinder-fence-aba');
        restoreD.resolve({ ok: true, entries: [entryA] });
        await abaRun;
        expect(playAba).not.toHaveBeenCalled();

        // (e) restoreGrinderNeuralLibrary rejection: active logs & notifies; superseded returns quietly.
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
        const restoreRejectActive = Promise.withResolvers<{ ok: true; entries: [] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(restoreRejectActive.promise);
        seedDevice('grinder-fence-reject-active');
        vi.mocked(notifyUser).mockClear();
        errorSpy.mockClear();
        const activeRejectRun = applyRectifierHeavyRuntime(makePayload('grinder-fence-reject-active'), {
            play: vi.fn(async () => {}),
            readEffectiveValue: () => undefined,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(5));
        restoreRejectActive.reject(new Error('IndexedDB failed'));
        await activeRejectRun;
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(notifyUser).toHaveBeenCalledTimes(1);

        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
        const restoreRejectSuperseded = Promise.withResolvers<{ ok: true; entries: [] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(restoreRejectSuperseded.promise);
        seedDevice('grinder-fence-reject-superseded');
        vi.mocked(notifyUser).mockClear();
        errorSpy.mockClear();
        const supersededRejectRun = applyRectifierHeavyRuntime(makePayload('grinder-fence-reject-superseded'), {
            play: vi.fn(async () => {}),
            readEffectiveValue: () => undefined,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(6));
        resetGrinderForProject();
        restoreRejectSuperseded.reject(new Error('stale IndexedDB failure'));
        await supersededRejectRun;
        expect(errorSpy).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('prevents ABA generation-counter reuse across remove/re-add for both hydration channel restores and explicit sync tokens', async () => {
        const errorSpy = vi.spyOn(appLogger, 'error').mockImplementation(() => {});
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const entryB = makeImportedEntry('amp-b', MODEL_B_DOCUMENT);

        // (a) Channel generation ABA (resolve path): cold restore #1 starts (gen 1) -> remove -> re-add + warm settle #2 -> #1 settles and must stay fenced.
        const staleResolve = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(staleResolve.promise);
        seedProjectDevice('track-1', {
            id: 'grinder-aba-channel-resolve',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        const firstCold = hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-aba-channel-resolve',
            logger: { warn: loggerWarn },
            force: false,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1));

        // Remove/prune device -> bumpIfPresent advances generation to 2 (deleting would reset to 0!).
        mocks.getTrackStoreState.mockReturnValue({ tracks: [], selectedTrackId: null, ghostClips: [] });
        reconcileGrinderNeuralModelsFromProject();

        // Re-add same device ID with entryB and settle warm hydration #2 (gen 3; would collide with gen 1 if deleted!).
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [entryA, entryB],
        });
        seedProjectDevice('track-1', {
            id: 'grinder-aba-channel-resolve',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryB),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-aba-channel-resolve',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        vi.mocked(updateDevicePatch).mockClear();

        // Switch project back to entryA just before stale restore #1 resolves: #1 must stay fenced and emit NO patch!
        seedProjectDevice('track-1', {
            id: 'grinder-aba-channel-resolve',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        staleResolve.resolve({ ok: true, entries: [entryA, entryB] });
        await firstCold;
        expect(updateDevicePatch).not.toHaveBeenCalled();

        // (a2) Channel generation ABA (reject path): stale restore #1 rejects after remove -> re-add -> #2 -> must log NO stale warning.
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
        const staleReject = Promise.withResolvers<{ ok: true; entries: [] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(staleReject.promise);
        seedProjectDevice('track-1', {
            id: 'grinder-aba-channel-reject',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        const firstRejectCold = hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-aba-channel-reject',
            logger: { warn: loggerWarn },
            force: false,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(2));

        mocks.getTrackStoreState.mockReturnValue({ tracks: [], selectedTrackId: null, ghostClips: [] });
        reconcileGrinderNeuralModelsFromProject();
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [entryA, entryB],
        });
        seedProjectDevice('track-1', {
            id: 'grinder-aba-channel-reject',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryB),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-aba-channel-reject',
            logger: { warn: loggerWarn },
            force: false,
        });
        loggerWarn.mockClear();

        staleReject.reject(new Error('stale ABA cold failure'));
        await firstRejectCold;
        expect(loggerWarn).not.toHaveBeenCalled();
        vi.mocked(updateDevicePatch).mockClear();

        // (a3) Web-channel generation ABA (resolve path): cold webOnly restore #1 starts (gen 1) -> remove -> re-add + warm webOnly #2 (gen 3) -> #1 resolves and must stay fenced.
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
        const staleWebResolve = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(staleWebResolve.promise);
        seedProjectDevice('track-1', {
            id: 'grinder-aba-web-resolve',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        const firstWebCold = hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-aba-web-resolve',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(3));

        // Remove/prune device -> bumpIfPresent advances webGeneration to 2 (deleting would reset to 0!).
        mocks.getTrackStoreState.mockReturnValue({ tracks: [], selectedTrackId: null, ghostClips: [] });
        reconcileGrinderNeuralModelsFromProject();

        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [entryA, entryB],
        });
        seedProjectDevice('track-1', {
            id: 'grinder-aba-web-resolve',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryB),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-aba-web-resolve',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        vi.mocked(updateDevicePatch).mockClear();

        staleWebResolve.resolve({ ok: true, entries: [entryA, entryB] });
        await firstWebCold;
        expect(updateDevicePatch).not.toHaveBeenCalled();

        // (a4) Web-channel generation ABA (reject path): stale webOnly restore #1 rejects after remove -> re-add -> #2 -> must log NO stale warning.
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
        const staleWebReject = Promise.withResolvers<{ ok: true; entries: [] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(staleWebReject.promise);
        seedProjectDevice('track-1', {
            id: 'grinder-aba-web-reject',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        const firstWebRejectCold = hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-aba-web-reject',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(4));

        mocks.getTrackStoreState.mockReturnValue({ tracks: [], selectedTrackId: null, ghostClips: [] });
        reconcileGrinderNeuralModelsFromProject();

        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [entryA, entryB],
        });
        seedProjectDevice('track-1', {
            id: 'grinder-aba-web-reject',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryB),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-aba-web-reject',
            logger: { warn: loggerWarn },
            force: true,
            webOnly: true,
        });
        loggerWarn.mockClear();

        staleWebReject.reject(new Error('stale web ABA cold failure'));
        await firstWebRejectCold;
        expect(loggerWarn).not.toHaveBeenCalled();

        // (b) Explicit sync generation ABA: applyRectifierHeavyRuntime #1 (syncGen 1) -> remove -> re-add + #2 (syncGen 3) -> #1 rejects -> must NOT roll back #2's digest!
        const encodeFor = (entry: typeof entryA) =>
            Object.fromEntries(
                encodeGrinderPatchCommands(
                    migrateGrinderPatch({
                        ...DEFAULT_PATCH,
                        neuralModelSource: 'imported',
                        neuralModelProfile: entry.profile,
                    })
                ).flatMap((cmd) => (cmd.kind === 'parameter' ? [[cmd.key, cmd.value]] : []))
            );
        const valuesA = encodeFor(entryA);
        const valuesB = encodeFor(entryB);
        const deviceA: Device = {
            id: 'grinder-aba-sync',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: valuesA,
        };
        const deviceB: Device = {
            id: 'grinder-aba-sync',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: valuesB,
        };
        seedProjectDevice('track-1', deviceA);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [deviceA])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const play1 = Promise.withResolvers<void>();
        const run1 = applyRectifierHeavyRuntime(
            {
                trackId: 'track-1',
                deviceId: 'grinder-aba-sync',
                presetId: 'gr-rectifier-heavy' as const,
                direction: 'undo' as const,
                deviceIds: ['grinder-aba-sync'],
                ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
                before: valuesA,
                after: { neuralModelMode: 0, neuralModelSlot: 0 },
            },
            { play: () => play1.promise, readEffectiveValue: () => undefined }
        );

        // Prune grinder-aba-sync via CRDT reconcile (bumps syncGeneration to 2; map.delete would reset to 0!).
        mocks.getTrackStoreState.mockReturnValue({ tracks: [], selectedTrackId: null, ghostClips: [] });
        reconcileGrinderNeuralModelsFromProject();

        // Re-add same ID with entryB and start applyRectifierHeavyRuntime #2 (syncGen 3; collides with 1 if deleted!).
        seedProjectDevice('track-1', deviceB);
        trackStore.set({
            tracks: [makeTrackWithDevices('track-1', [deviceB])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        const play2 = Promise.withResolvers<void>();
        const run2 = applyRectifierHeavyRuntime(
            {
                trackId: 'track-1',
                deviceId: 'grinder-aba-sync',
                presetId: 'gr-rectifier-heavy' as const,
                direction: 'undo' as const,
                deviceIds: ['grinder-aba-sync'],
                ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
                before: valuesB,
                after: { neuralModelMode: 0, neuralModelSlot: 0 },
            },
            { play: () => play2.promise, readEffectiveValue: () => undefined }
        );
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-aba-sync')).toBe(entryB.profile.modelDigest);

        // #1 rejects now: must NOT roll back #2's hydrated digest and must NOT log or notify!
        vi.mocked(notifyUser).mockClear();
        errorSpy.mockClear();
        play1.reject(new Error('stale ABA explicit sync failure'));
        await run1;
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-aba-sync')).toBe(entryB.profile.modelDigest);
        expect(notifyUser).not.toHaveBeenCalled();
        expect(errorSpy).not.toHaveBeenCalled();

        play2.resolve();
        await run2;
    });

    it('fences cold applyRectifierHeavyRuntime when syncGrinderPatchToAudio switches to another same-placement/tier NAM during restore await (resolve, reject, and orphaned digest)', async () => {
        const errorSpy = vi.spyOn(appLogger, 'error').mockImplementation(() => {});
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const entryB = makeImportedEntry('amp-b', MODEL_B_DOCUMENT);
        const encodeFor = (profile: typeof entryA.profile) =>
            Object.fromEntries(
                encodeGrinderPatchCommands(
                    migrateGrinderPatch({
                        ...DEFAULT_PATCH,
                        neuralModelSource: 'imported',
                        neuralModelProfile: profile,
                    })
                ).flatMap((cmd) => (cmd.kind === 'parameter' ? [[cmd.key, cmd.value]] : []))
            );
        const valuesA = encodeFor(entryA.profile);
        const valuesB = encodeFor(entryB.profile);
        // Real captureRectifierHeavyPreset payload.before omits neuralCustom* keys, so switching to another
        // same-placement/tier NAM keeps currentProjectValues(payload) matching unless syncGrinderPatchToAudio clears the installation.
        const presetBefore = {
            engineMode: valuesA.engineMode ?? 1,
            neuralEnabled: valuesA.neuralEnabled ?? 1,
            neuralModelMode: valuesA.neuralModelMode ?? 1,
            neuralPlacement: valuesA.neuralPlacement ?? 0,
            neuralTier: valuesA.neuralTier ?? 0,
        };
        const seedDevice = (deviceId: string, parameterValues: Record<string, number>) => {
            const dev: Device = { id: deviceId, name: 'Grinder', type: 'grinder', bypassed: false, parameterValues };
            seedProjectDevice('track-1', dev);
            trackStore.set({
                tracks: [makeTrackWithDevices('track-1', [dev])],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
        };
        const makeUndoPayload = (deviceId: string) => ({
            trackId: 'track-1',
            deviceId,
            presetId: 'gr-rectifier-heavy' as const,
            direction: 'undo' as const,
            deviceIds: [deviceId],
            ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
            before: presetBefore,
            after: { neuralModelMode: 0, neuralModelSlot: 0 },
        });
        const runExplicitSync = (deviceId: string, profile: typeof entryB.profile) => {
            syncGrinderPatchToAudio({
                patch: migrateGrinderPatch({
                    ...DEFAULT_PATCH,
                    neuralModelSource: 'imported',
                    neuralModelProfile: profile,
                }),
                ref: { trackId: 'track-1', deviceId },
                persist_device_param: vi.fn(),
                update_device_param: vi.fn(),
                update_device_patch: vi.fn(),
                resolve_eligible_device_write_target: () => ({
                    status: 'eligible',
                    trackId: 'track-1',
                    deviceId,
                }),
            });
        };

        // (a) Resolve path after explicit switch to NAM B.
        const restoreResolve = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(restoreResolve.promise);
        seedDevice('grinder-sync-fence-resolve', valuesA);
        const playResolve = vi.fn<Parameters<typeof applyRectifierHeavyRuntime>[1]['play']>(async () => {});
        const runResolve = applyRectifierHeavyRuntime(makeUndoPayload('grinder-sync-fence-resolve'), {
            play: playResolve,
            readEffectiveValue: () => undefined,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1));
        runExplicitSync('grinder-sync-fence-resolve', entryB.profile);
        seedDevice('grinder-sync-fence-resolve', valuesB);
        restoreResolve.resolve({ ok: true, entries: [entryA, entryB] });
        await runResolve;
        expect(playResolve).not.toHaveBeenCalled();
        expect(errorSpy).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();

        // (b) Reject path after explicit switch to NAM B.
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
        const restoreReject = Promise.withResolvers<{ ok: true; entries: [] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(restoreReject.promise);
        seedDevice('grinder-sync-fence-reject', valuesA);
        const playReject = vi.fn<Parameters<typeof applyRectifierHeavyRuntime>[1]['play']>(async () => {});
        const runReject = applyRectifierHeavyRuntime(makeUndoPayload('grinder-sync-fence-reject'), {
            play: playReject,
            readEffectiveValue: () => undefined,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(2));
        runExplicitSync('grinder-sync-fence-reject', entryB.profile);
        seedDevice('grinder-sync-fence-reject', valuesB);
        restoreReject.reject(new Error('stale restore after explicit sync'));
        await runReject;
        expect(playReject).not.toHaveBeenCalled();
        expect(errorSpy).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();

        // (c) Orphaned digested profile B (model: null, modelDigest: digestB) during cold undo.
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
        const restoreOrphan = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(restoreOrphan.promise);
        seedDevice('grinder-sync-fence-orphan', valuesA);
        const playOrphan = vi.fn<Parameters<typeof applyRectifierHeavyRuntime>[1]['play']>(async () => {});
        const runOrphan = applyRectifierHeavyRuntime(makeUndoPayload('grinder-sync-fence-orphan'), {
            play: playOrphan,
            readEffectiveValue: () => undefined,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(3));
        runExplicitSync('grinder-sync-fence-orphan', { ...entryB.profile, model: null });
        seedDevice('grinder-sync-fence-orphan', valuesB);
        restoreOrphan.resolve({ ok: true, entries: [entryA] });
        await runOrphan;
        expect(playOrphan).not.toHaveBeenCalled();
        expect(errorSpy).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('uses post-await refreshedValues in both play() and grinderStore when compatible device parameters change during cold applyRectifierHeavyRuntime restore', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const entryB = makeImportedEntry('amp-b', MODEL_B_DOCUMENT);
        const pendingRestore = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(pendingRestore.promise);

        const initialValues = {
            ...makeSavedParams(entryA),
            gain: 5.0,
        };
        const updatedValues = {
            ...makeSavedParams(entryB),
            gain: 8.75,
        };
        const seedWith = (parameterValues: Record<string, number>) => {
            const dev: Device = {
                id: 'grinder-cold-refreshed-values',
                name: 'Grinder',
                type: 'grinder',
                bypassed: false,
                parameterValues,
            };
            seedProjectDevice('track-1', dev);
            trackStore.set({
                tracks: [makeTrackWithDevices('track-1', [dev])],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
        };
        seedWith(initialValues);

        const play = vi.fn<Parameters<typeof applyRectifierHeavyRuntime>[1]['play']>(async () => {});
        const undoRun = applyRectifierHeavyRuntime(
            {
                trackId: 'track-1',
                deviceId: 'grinder-cold-refreshed-values',
                presetId: 'gr-rectifier-heavy' as const,
                direction: 'undo' as const,
                deviceIds: ['grinder-cold-refreshed-values'],
                ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
                before: { neuralModelMode: 1 },
                after: { neuralModelMode: 0, neuralModelSlot: 0 },
            },
            { play, readEffectiveValue: () => undefined }
        );
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1));

        // Update compatible neural capture (entryA -> entryB) and gain while restoreGrinderNeuralLibrary() is suspended.
        seedWith(updatedValues);
        pendingRestore.resolve({ ok: true, entries: [entryA, entryB] });
        await undoRun;

        expect(play).toHaveBeenCalledTimes(1);
        const sentPlayback = play.mock.calls[0]?.[0];
        if (!sentPlayback) {
            throw new Error('Expected applyRectifierHeavyRuntime to pass a playback payload to play()');
        }
        expect(JSON.parse(sentPlayback.native.modelJson ?? 'null')).toEqual(MODEL_B_DOCUMENT);
        expect(getGrinderState('grinder-cold-refreshed-values').patch.gain).toBe(8.75);
        expect(getGrinderState('grinder-cold-refreshed-values').patch.neuralModelProfile?.modelDigest).toBe(
            entryB.profile.modelDigest
        );
    });

    it('skips duplicate hydration and preserves in-flight grinderStore edits when a cold dual restore lands back on an already-hydrated digest', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const entryB = makeImportedEntry('amp-b', MODEL_B_DOCUMENT);

        // First hydrate entryA so lastHydratedDigest === digestA.
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [entryA],
        });
        seedProjectDevice('track-1', {
            id: 'grinder-cold-post-await-dedupe',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-cold-post-await-dedupe',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-cold-post-await-dedupe')).toBe(
            entryA.profile.modelDigest
        );
        vi.mocked(updateDevicePatch).mockClear();

        // Simulate unhydrated library missing entryB -> CRDT references entryB and starts a non-forced dual cold restore.
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
        const pendingRestore = Promise.withResolvers<{ ok: true; entries: (typeof entryA)[] }>();
        mocks.restoreGrinderNeuralLibraryResult.mockReturnValueOnce(pendingRestore.promise);
        seedProjectDevice('track-1', {
            id: 'grinder-cold-post-await-dedupe',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryB),
        });
        const coldRun = hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-cold-post-await-dedupe',
            logger: { warn: loggerWarn },
            force: false,
        });
        await vi.waitFor(() => expect(mocks.restoreGrinderNeuralLibraryResult).toHaveBeenCalledTimes(1));

        // Before IndexedDB resolves, CRDT switches back to already-hydrated entryA while an in-flight knob edit lives in grinderStore.
        seedProjectDevice('track-1', {
            id: 'grinder-cold-post-await-dedupe',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { ...makeSavedParams(entryA), gain: 3.0 },
        });
        replaceGrinderProjectParameters('grinder-cold-post-await-dedupe', { ...makeSavedParams(entryA), gain: 9.25 });

        pendingRestore.resolve({ ok: true, entries: [entryA, entryB] });
        await coldRun;

        expect(updateDevicePatch).not.toHaveBeenCalled();
        expect(getGrinderState('grinder-cold-post-await-dedupe').patch.gain).toBe(9.25);
    });

    it('unsubscribes both audioDevice.loaded and audioDevice.removed handlers when initGrinderSubscribers disposer is called', async () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [entryA],
        });
        seedProjectDevice('track-1', {
            id: 'grinder-disposed-sub',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: makeSavedParams(entryA),
        });

        const bus = createEventBus();
        const dispose = initGrinderSubscribers({ eventBus: bus, logger: { warn: loggerWarn } });

        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-disposed-sub',
            logger: { warn: loggerWarn },
            force: false,
        });
        const activeToken = grinderNeuralHydration.begin('grinder-disposed-sub', 'dual');
        vi.mocked(updateDevicePatch).mockClear();

        dispose();

        bus.emit('audioDevice.loaded', { deviceId: 'grinder-disposed-sub', deviceType: 'grinder' });
        bus.emit('audioDevice.removed', { deviceId: 'grinder-disposed-sub', deviceType: 'grinder' });

        expect(updateDevicePatch).not.toHaveBeenCalled();
        expect(grinderNeuralHydration.lastHydratedDigest('grinder-disposed-sub')).toBe(entryA.profile.modelDigest);
        expect(grinderNeuralHydration.isCurrent('grinder-disposed-sub', activeToken)).toBe(true);
    });

    it('fences pending applyRectifierHeavyRuntime on dual legacy-none unload without false errors or loaded-model rollback', async () => {
        const errorSpy = vi.spyOn(appLogger, 'error').mockImplementation(() => {});
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [entryA],
        });
        const encodeFor = (profile: typeof entryA.profile) =>
            Object.fromEntries(
                encodeGrinderPatchCommands(
                    migrateGrinderPatch({
                        ...DEFAULT_PATCH,
                        neuralModelSource: 'imported',
                        neuralModelProfile: profile,
                    })
                ).flatMap((cmd) => (cmd.kind === 'parameter' ? [[cmd.key, cmd.value]] : []))
            );
        const valuesA = encodeFor(entryA.profile);
        const legacyProfile = {
            ...entryA.profile,
            inputDrive: 0.77,
            outputTrim: 0.42,
            model: null,
            modelDigest: null,
        };
        const legacyValues = encodeFor(legacyProfile);
        // Real captureRectifierHeavyPreset payload.before omits neuralCustom* keys, so transitioning to a
        // same-placement/tier legacy model-less imported profile keeps currentProjectValues(payload) matching.
        const presetBefore = {
            engineMode: valuesA.engineMode ?? 1,
            neuralEnabled: valuesA.neuralEnabled ?? 1,
            neuralModelMode: valuesA.neuralModelMode ?? 1,
            neuralPlacement: valuesA.neuralPlacement ?? 0,
            neuralTier: valuesA.neuralTier ?? 0,
        };
        const seedDevice = (deviceId: string, parameterValues: Record<string, number>) => {
            const dev: Device = { id: deviceId, name: 'Grinder', type: 'grinder', bypassed: false, parameterValues };
            seedProjectDevice('track-1', dev);
            trackStore.set({
                tracks: [makeTrackWithDevices('track-1', [dev])],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
        };
        const makeUndoPayload = (deviceId: string) => ({
            trackId: 'track-1',
            deviceId,
            presetId: 'gr-rectifier-heavy' as const,
            direction: 'undo' as const,
            deviceIds: [deviceId],
            ownerIncarnation: { trackObjectId: 'track-obj-1', deviceObjectId: 'device-obj-1' },
            before: presetBefore,
            after: { neuralModelMode: 0, neuralModelSlot: 0 },
        });

        // (a) Real captureRectifierHeavyPreset payload.before (without neuralCustom*) + pending play() superseded by dual handleNoneHydration -> NO logger.error / notifyUser.
        seedDevice('grinder-legacy-none-fence', valuesA);
        const pendingPlayA = Promise.withResolvers<void>();
        const runA = applyRectifierHeavyRuntime(makeUndoPayload('grinder-legacy-none-fence'), {
            play: () => pendingPlayA.promise,
            readEffectiveValue: () => undefined,
        });

        // CRDT peer transitions to legacy model-less imported profile while play() is still pending.
        seedDevice('grinder-legacy-none-fence', legacyValues);
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-legacy-none-fence',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        vi.mocked(updateDevicePatch).mockClear();

        vi.mocked(notifyUser).mockClear();
        errorSpy.mockClear();
        pendingPlayA.reject(new Error('superseded by dual legacy-none unload'));
        await runA;
        expect(errorSpy).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();

        // (b) Non-empty priorLoadedModels ({ web: true, dual: true }) before applyRectifierHeavyRuntime -> superseded by dual handleNoneHydration -> rejection must NOT restore loaded models or cause subsequent unrelated CRDT reconciles to clobber grinderStore!
        seedDevice('grinder-legacy-none-prior', valuesA);
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-legacy-none-prior',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(grinderNeuralHydration.snapshotLoadedModels('grinder-legacy-none-prior')).toEqual({
            web: true,
            dual: true,
        });
        vi.mocked(updateDevicePatch).mockClear();

        const pendingPlayB = Promise.withResolvers<void>();
        const runB = applyRectifierHeavyRuntime(makeUndoPayload('grinder-legacy-none-prior'), {
            play: () => pendingPlayB.promise,
            readEffectiveValue: () => undefined,
        });

        seedDevice('grinder-legacy-none-prior', legacyValues);
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-legacy-none-prior',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        expect(grinderNeuralHydration.snapshotLoadedModels('grinder-legacy-none-prior')).toEqual({
            web: false,
            dual: false,
        });
        vi.mocked(updateDevicePatch).mockClear();

        vi.mocked(notifyUser).mockClear();
        errorSpy.mockClear();
        pendingPlayB.reject(new Error('superseded with prior loaded models'));
        await runB;
        expect(errorSpy).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();
        expect(grinderNeuralHydration.snapshotLoadedModels('grinder-legacy-none-prior')).toEqual({
            web: false,
            dual: false,
        });

        // Subsequent unrelated CRDT reconcile must emit NO redundant updateDevicePatch and preserve an in-flight grinderStore knob edit.
        replaceGrinderProjectParameters('grinder-legacy-none-prior', { ...legacyValues, gain: 9.5 });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-legacy-none-prior',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(updateDevicePatch).not.toHaveBeenCalled();
        expect(getGrinderState('grinder-legacy-none-prior').patch.gain).toBe(9.5);

        // (c) Positive control: no-op legacy-none restore (neither carrier loaded) does NOT bump syncGeneration, so genuine play() rejections still surface.
        seedDevice('grinder-legacy-none-noop', legacyValues);
        const pendingPlayNoop = Promise.withResolvers<void>();
        const runNoop = applyRectifierHeavyRuntime(makeUndoPayload('grinder-legacy-none-noop'), {
            play: () => pendingPlayNoop.promise,
            readEffectiveValue: () => undefined,
        });
        await hydrateGrinderNeuralModelFromProject({
            deviceId: 'grinder-legacy-none-noop',
            logger: { warn: loggerWarn },
            force: false,
        });
        expect(updateDevicePatch).not.toHaveBeenCalled();
        vi.mocked(notifyUser).mockClear();
        errorSpy.mockClear();
        pendingPlayNoop.reject(new Error('genuine play failure during no-op legacy-none'));
        await runNoop;
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(notifyUser).toHaveBeenCalledTimes(1);
    });
});
