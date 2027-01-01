import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillTransportRegisteredPorts } from '#/app/__tests__/fillTransportRegisteredPorts';
import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import { createEventBus } from '#/infra/events/createEventBus';
import * as automergeStorage from '#/infra/store/storage/createAutomergeStorage';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { type Track, trackStore } from '#/modules/Arrangement/stores';
import {
    createTrack,
    getArrangementHandlers,
    getAutomationParameterRange,
    persistBridgedDeviceParameter,
} from '#/modules/Arrangement/useCases';
import * as engineApi from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import * as automationApi from '#/modules/Automation/useCases';
import {
    addAutomationLane,
    setAutomationParameterRangeResolver,
    setAutomationRecordingDependencies,
    stopAutomationRecording,
} from '#/modules/Automation/useCases';
import { leaveSession } from '#/modules/Collaboration/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import * as commandApi from '#/modules/Command/useCases';
import {
    captureUndoHistory,
    clearUndoHistory,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import * as crdtApi from '#/modules/CrdtDocument/useCases';
import {
    clearActionHistory,
    createCrdtDoc,
    getCrdtDoc,
    markActionHistoryEntryReverted,
    mutateCrdtDoc,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import { defaultTransportState, setGestureClockSource, transportStore } from '#/modules/Transport/stores';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { crustStore, getCrustState } from '../../stores/crustStore';
import { createCrustParameterGesture } from '../createCrustParameterGesture';
import { paramBatcher } from '../crustParamBridge/helpers';
import { setCrustParamWithAudio } from '../crustParamBridge/setCrustParamWithAudio';
import { crustParameterPersistencePort } from '../crustParameterPersistencePort';
import { getCrustHandlers } from '../getCrustHandlers';
import { selectCrustFactoryPreset } from '../selectCrustFactoryPreset';
import { setCrustStreamingPreset } from '../setCrustStreamingPreset';

beforeEach(() => {
    fillCommandRegisteredPorts();
    fillTransportRegisteredPorts();
    crustParameterPersistencePort.configure(persistBridgedDeviceParameter);
});

const audio = vi.hoisted(() => ({
    updateDeviceParam: vi.fn(),
    updateDeviceParameters: vi.fn<typeof import('#/modules/AudioEngine/useCases').updateDeviceParameters>(),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam: audio.updateDeviceParam,
    updateDeviceParameters: audio.updateDeviceParameters,
}));

let recordingContext: AudioContext;

function getRecordingContext(): AudioContext {
    return recordingContext;
}

function getNoCompensationDelay(): number {
    return 0;
}

const TRACK = 'crust-track';
const DEVICE = 'crust-device';

function projectedDevice() {
    const device = trackStore.value?.tracks
        .find((track) => track.id === TRACK)
        ?.devices.find((device) => device.id === DEVICE);
    if (!device) {
        throw new Error('Crust device is missing from projection');
    }
    return device;
}

function rawDevice(deviceId = DEVICE) {
    const root = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root');
    const device = root?.tracks.tracks
        .find((track) => track.id === TRACK)
        ?.devices.find((device) => device.id === deviceId);
    if (!device) {
        throw new Error('Crust device is missing from raw authority');
    }
    return device;
}

const controllers: ReturnType<typeof createCrustParameterGesture>[] = [];
function controller(id = DEVICE) {
    const result = createCrustParameterGesture(id);
    controllers.push(result);
    return result;
}

function holdSnapshotAdmission() {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const admitted = Promise.withResolvers<void>();
    const waitOriginal = automergeStorage.waitForAutomergeSnapshotTransaction;
    const wait = vi.spyOn(automergeStorage, 'waitForAutomergeSnapshotTransaction').mockImplementation((...args) => {
        admitted.resolve();
        return waitOriginal(...args);
    });
    const snapshot = crdtApi.transactSnapshot(async () => {
        entered.resolve();
        await release.promise;
    });
    return {
        entered: entered.promise,
        admitted: admitted.promise,
        release: async (pending: Promise<void>) => {
            release.resolve();
            await Promise.allSettled([snapshot, pending]);
            wait.mockRestore();
            await pending;
        },
    };
}

describe('Crust numeric controller with real Command and CRDT', () => {
    let notices: NotifyPayload[];

    beforeEach(async () => {
        notices = [];
        const bus = createEventBus<{
            'ui.notify': NotifyPayload;
            'ui.confirm': ConfirmPayload;
            'ui.prompt': PromptPayload;
        }>();
        bus.on('ui.notify', (notice) => {
            notices.push(notice);
        });
        setNotificationEventBus(bus);
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: leaveSession });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Crust parameter integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });
        projectStore.set({ ...defaultProjectStoreState, createdAt: 100, updatedAt: 100, loading: false });
        trackStore.set({
            tracks: [
                {
                    ...createTrack({ id: TRACK, name: 'Crust', kind: 'audio' }),
                    color: '#123456',
                    devices: [
                        {
                            id: DEVICE,
                            type: 'crust',
                            name: 'Crust',
                            bypassed: false,
                            parameterValues: { gain: 0, ceiling: -0.3 },
                        },
                    ],
                },
            ],
            selectedTrackId: TRACK,
            ghostClips: [],
        });
        crustStore.set({});
        flushAutomergeStorageWrites();
        audio.updateDeviceParam.mockReset();
        audio.updateDeviceParameters.mockReset();
        setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => 0 });
        transportStore.set({ ...defaultTransportState, isPlaying: false });
        vi.stubGlobal(
            'AudioContext',
            vi.fn(function () {
                return createMockAudioContext();
            })
        );
        setAutomationParameterRangeResolver(getAutomationParameterRange, () => null);
        recordingContext = new AudioContext();
        setAutomationRecordingDependencies({
            getAudioContext: getRecordingContext,
            getCompensationDelay: getNoCompensationDelay,
        });
    });

    afterEach(() => {
        paramBatcher.cancelAll();
        for (const current of controllers.splice(0)) {
            current.dispose();
        }
        vi.restoreAllMocks();
        stopAutomationRecording();
        transportStore.set({ ...defaultTransportState, isPlaying: false });
        setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => 0 });
        vi.unstubAllGlobals();
        agentProjectRepairStateStore.set(null);
        registerCrdtStorageRuntime();
        flushAutomergeStorageWrites();
        clearHandlerRegistry();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
    });

    it('projects removed peer choices and switches and commits a local style', async () => {
        async function changePeerChoices(remove: boolean): Promise<void> {
            await crdtApi.transactSnapshot((snapshotTransaction) => {
                mutateCrdtDoc<{ tracks: { tracks: Track[] } }>({
                    id: 'root',
                    snapshotTransaction,
                    changeFn: (doc) => {
                        const values = doc.tracks.tracks.find((track) => track.id === TRACK)!.devices[0]!
                            .parameterValues;
                        if (remove) {
                            delete values.style;
                            delete values.algorithm;
                            delete values.satAlgorithm;
                            delete values.attackAuto;
                        } else {
                            Object.assign(values, { style: 2, algorithm: 7, satAlgorithm: 2, attackAuto: 0 });
                        }
                    },
                });
                return Promise.resolve();
            });
            trackStore.hydrate();
        }

        await changePeerChoices(false);
        controller();
        expect(getCrustState(DEVICE).patch).toMatchObject({
            style: 'loud',
            algorithm: 'wall',
            satAlgorithm: 'tape',
            attackAuto: false,
        });

        await changePeerChoices(true);
        expect(Object.hasOwn(rawDevice().parameterValues, 'style')).toBe(false);
        expect(getCrustState(DEVICE).patch).toMatchObject({
            style: 'transparent',
            algorithm: 'transparent',
            satAlgorithm: 'soft',
            attackAuto: true,
        });

        setCrustParamWithAudio(DEVICE, 'style', 'loud');
        await vi.waitFor(() => expect(rawDevice().parameterValues).toMatchObject({ style: 2, algorithm: 7 }));
        trackStore.hydrate();
        expect(getCrustState(DEVICE).patch).toMatchObject({ style: 'loud', algorithm: 'wall' });
    });

    it('keeps the latest explicit algorithm when a style and algorithm are both pending', async () => {
        controller();

        setCrustParamWithAudio(DEVICE, 'style', 'loud');
        setCrustParamWithAudio(DEVICE, 'algorithm', 'punchy');
        await vi.waitFor(() => {
            expect(captureUndoHistory().past).toHaveLength(2);
            expect(rawDevice().parameterValues).toEqual({ gain: 0, ceiling: -0.3, style: 2, algorithm: 1 });
            expect(getCrustState(DEVICE).patch).toMatchObject({ style: 'loud', algorithm: 'punchy' });
        });

        await undo();
        expect(rawDevice().parameterValues).toEqual({ gain: 0, ceiling: -0.3, style: 2, algorithm: 7 });
        expect(getCrustState(DEVICE).patch).toMatchObject({ style: 'loud', algorithm: 'wall' });

        await undo();
        expect(rawDevice().parameterValues).toEqual({ gain: 0, ceiling: -0.3 });
        expect(getCrustState(DEVICE).patch).toMatchObject({ style: 'transparent', algorithm: 'transparent' });
    });

    it('prevents a pending choice commit from overwriting a replacement device with the same id', async () => {
        controller();
        const executeSpy = vi.spyOn(commandApi, 'executeUserAppAction');
        const originalWait = automergeStorage.waitForAutomergeSnapshotTransaction;
        const waitSpy = vi
            .spyOn(automergeStorage, 'waitForAutomergeSnapshotTransaction')
            .mockImplementationOnce(async (transaction) => {
                await crdtApi.transactSnapshot((snapshotTransaction) => {
                    mutateCrdtDoc<{ tracks: { tracks: Track[] } }>({
                        id: 'root',
                        snapshotTransaction,
                        changeFn: (doc) => {
                            const track = doc.tracks.tracks.find((candidate) => candidate.id === TRACK)!;
                            track.devices.splice(0, 1, {
                                id: DEVICE,
                                type: 'crust',
                                name: 'Replacement Crust',
                                bypassed: false,
                                parameterValues: { gain: 0, ceiling: -0.3 },
                            });
                        },
                    });
                    return Promise.resolve();
                });
                trackStore.hydrate();
                return originalWait(transaction);
            });

        try {
            setCrustParamWithAudio(DEVICE, 'algorithm', 'punchy');
            await vi.waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(1));
            await executeSpy.mock.results[0]?.value;

            expect(waitSpy).toHaveBeenCalledTimes(1);
            expect(notices).toEqual([]);
            expect(rawDevice().parameterValues).toEqual({ gain: 0, ceiling: -0.3 });
            expect(Object.hasOwn(rawDevice().parameterValues, 'algorithm')).toBe(false);
            expect(getCrustState(DEVICE).patch.algorithm).toBe('transparent');
            expect(captureUndoHistory().past).toHaveLength(0);
            expect(audio.updateDeviceParam).not.toHaveBeenCalled();
        } finally {
            waitSpy.mockRestore();
            executeSpy.mockRestore();
        }
    });

    it('conflicts cleanly when a peer changes algorithm before a pending style commit executes', async () => {
        controller();
        const executeSpy = vi.spyOn(commandApi, 'executeUserAppAction');
        const originalWait = automergeStorage.waitForAutomergeSnapshotTransaction;
        const waitSpy = vi
            .spyOn(automergeStorage, 'waitForAutomergeSnapshotTransaction')
            .mockImplementationOnce(async (transaction) => {
                await crdtApi.transactSnapshot((snapshotTransaction) => {
                    mutateCrdtDoc<{ tracks: { tracks: Track[] } }>({
                        id: 'root',
                        snapshotTransaction,
                        changeFn: (doc) => {
                            const values = doc.tracks.tracks.find((candidate) => candidate.id === TRACK)!.devices[0]!
                                .parameterValues;
                            values.algorithm = 2;
                        },
                    });
                    return Promise.resolve();
                });
                trackStore.hydrate();
                return originalWait(transaction);
            });

        try {
            setCrustParamWithAudio(DEVICE, 'style', 'loud');
            await vi.waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(1));
            await executeSpy.mock.results[0]?.value;

            expect(waitSpy).toHaveBeenCalledTimes(1);
            expect(notices).toContainEqual(expect.objectContaining({ level: 'warning' }));
            expect(rawDevice().parameterValues).toEqual({ gain: 0, ceiling: -0.3, algorithm: 2 });
            expect(Object.hasOwn(rawDevice().parameterValues, 'style')).toBe(false);
            expect(getCrustState(DEVICE).patch).toMatchObject({ style: 'transparent', algorithm: 'dynamic' });
            expect(captureUndoHistory().past).toHaveLength(0);
            expect(audio.updateDeviceParam).not.toHaveBeenCalledWith(TRACK, DEVICE, 'style', 2, expect.any(Symbol));
            expect(audio.updateDeviceParam).not.toHaveBeenCalledWith(TRACK, DEVICE, 'algorithm', 7, expect.any(Symbol));
        } finally {
            waitSpy.mockRestore();
            executeSpy.mockRestore();
        }
    });

    it('aborts a pending style commit without overwriting algorithm when a concurrent runtime receipt lands', async () => {
        controller();
        const engine = engineApi.createAudioEngine();
        engineApi.registerAudioEngine(engine);
        const wire = vi.spyOn(engine, 'setUseCaseDeviceCollaborators');
        engineApi.initEngineDeviceCollaborators();
        const collaborators = wire.mock.calls[0]?.[0];
        if (!collaborators) {
            throw new Error('Expected AudioEngine device collaborators');
        }

        const capturedAuthorities: ReturnType<typeof engineApi.captureDeviceParameterRuntimeWriteAuthority>[] = [];
        const originalCaptureAuthority = engineApi.captureDeviceParameterRuntimeWriteAuthority;
        const authoritySpy = vi
            .spyOn(engineApi, 'captureDeviceParameterRuntimeWriteAuthority')
            .mockImplementation((...args) => {
                const authority = originalCaptureAuthority(...args);
                capturedAuthorities.push(authority);
                return authority;
            });
        const executeSpy = vi.spyOn(commandApi, 'executeUserAppAction');
        const originalWait = automergeStorage.waitForAutomergeSnapshotTransaction;
        const waitSpy = vi
            .spyOn(automergeStorage, 'waitForAutomergeSnapshotTransaction')
            .mockImplementationOnce((transaction) => {
                collaborators.captureParameterWriteReceipt(TRACK, DEVICE, 'algorithm').begin()();
                return originalWait(transaction);
            });

        try {
            setCrustParamWithAudio(DEVICE, 'style', 'loud');
            await vi.waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(1));
            await executeSpy.mock.results[0]?.value;

            expect(waitSpy).toHaveBeenCalledTimes(1);
            expect(capturedAuthorities).toHaveLength(2);
            expect(capturedAuthorities.every((authority) => !authority.isCurrent())).toBe(true);
            expect(audio.updateDeviceParam).not.toHaveBeenCalled();
            expect(rawDevice().parameterValues).toEqual({ gain: 0, ceiling: -0.3 });
            expect(captureUndoHistory().past).toHaveLength(0);
        } finally {
            engine.setUseCaseDeviceCollaborators(null);
            wire.mockRestore();
            waitSpy.mockRestore();
            authoritySpy.mockRestore();
            executeSpy.mockRestore();
        }
    });

    it('conflicts cleanly when a peer changes algorithm before a pending algorithm commit executes', async () => {
        controller();
        const originalWait = automergeStorage.waitForAutomergeSnapshotTransaction;
        const waitSpy = vi
            .spyOn(automergeStorage, 'waitForAutomergeSnapshotTransaction')
            .mockImplementationOnce(async (transaction) => {
                await crdtApi.transactSnapshot((snapshotTransaction) => {
                    mutateCrdtDoc<{ tracks: { tracks: Track[] } }>({
                        id: 'root',
                        snapshotTransaction,
                        changeFn: (doc) => {
                            const values = doc.tracks.tracks.find((candidate) => candidate.id === TRACK)!.devices[0]!
                                .parameterValues;
                            values.algorithm = 2;
                        },
                    });
                    return Promise.resolve();
                });
                trackStore.hydrate();
                return originalWait(transaction);
            });

        setCrustParamWithAudio(DEVICE, 'algorithm', 'punchy');

        await vi.waitFor(() => {
            expect(waitSpy).toHaveBeenCalledTimes(1);
            expect(notices).toContainEqual(expect.objectContaining({ level: 'warning' }));
            expect(rawDevice().parameterValues.algorithm).toBe(2);
            expect(getCrustState(DEVICE).patch.algorithm).toBe('dynamic');
            expect(captureUndoHistory().past).toHaveLength(0);
        });
        expect(audio.updateDeviceParam).not.toHaveBeenCalledWith(TRACK, DEVICE, 'algorithm', 1, expect.any(Symbol));
    });

    it('preserves an active numeric drag preview when committing a switch choice', async () => {
        const edit = controller();
        await edit.change('gain', 9, true);
        expect(getCrustState(DEVICE).patch.gain).toBe(9);
        expect(rawDevice().parameterValues.gain).toBe(0);

        setCrustParamWithAudio(DEVICE, 'truePeak', false);
        await vi.waitFor(() => {
            expect(rawDevice().parameterValues.truePeak).toBe(0);
            expect(captureUndoHistory().past).toHaveLength(1);
        });

        expect(getCrustState(DEVICE).patch.gain).toBe(9);
        expect(getCrustState(DEVICE).patch.truePeak).toBe(false);
        expect(rawDevice().parameterValues.gain).toBe(0);
        expect(projectedDevice().parameterValues.gain).toBe(0);

        await edit.settle('gain');
        expect(rawDevice().parameterValues.gain).toBe(9);
        expect(captureUndoHistory().past).toHaveLength(2);
    });

    it('keeps samples runtime-only then records one clamped final action and replays it', async () => {
        const edit = controller();
        edit.start('gain');
        await edit.change('gain', 3, true);
        await edit.change('gain', 99, true);
        expect(rawDevice().parameterValues.gain).toBe(0);
        expect(getCrustState(DEVICE).patch.gain).toBe(18);
        expect(captureUndoHistory().past).toHaveLength(0);
        await edit.settle('gain');
        expect(rawDevice().parameterValues.gain).toBe(18);
        expect(projectedDevice()).toEqual(rawDevice());
        expect(captureUndoHistory().past).toHaveLength(1);
        await undo();
        expect(rawDevice().parameterValues.gain).toBe(0);
        expect(getCrustState(DEVICE).patch.gain).toBe(0);
        await redo();
        expect(rawDevice().parameterValues.gain).toBe(18);
        await undo();
        expect(rawDevice().parameterValues.gain).toBe(0);
    });

    it('retires held previews on the preset device while preserving another Crust edit', async () => {
        registerHandlerMap(getCrustHandlers());
        const state = trackStore.value;
        const track = state?.tracks[0];
        if (!state || !track) {
            throw new Error('Missing Crust track');
        }
        const otherDeviceId = 'other-crust';
        trackStore.set({
            ...state,
            tracks: [
                {
                    ...track,
                    devices: [
                        ...track.devices,
                        { ...projectedDevice(), id: otherDeviceId, parameterValues: { gain: 4 } },
                    ],
                },
            ],
        });
        flushAutomergeStorageWrites();

        const edit = controller();
        const otherEdit = controller(otherDeviceId);
        const gainToken = edit.start('gain');
        const otherGainToken = otherEdit.start('gain');
        await edit.change('gain', 9, true);
        await edit.change('ceiling', -6, true);
        await otherEdit.change('gain', 11, true);
        expect(edit.isCurrent('gain', gainToken)).toBe(true);
        expect(getCrustState(DEVICE).patch).toMatchObject({ name: 'Init', gain: 9, ceiling: -6 });
        expect(getCrustState(otherDeviceId).patch.gain).toBe(11);
        expect(rawDevice().parameterValues).toEqual({ gain: 0, ceiling: -0.3 });
        audio.updateDeviceParam.mockClear();

        const readPatch = () => {
            const { name, gain, ceiling } = getCrustState(DEVICE).patch;
            return { name, gain, ceiling };
        };
        const patchSnapshots = [readPatch()];
        const unsubscribe = crustStore.subscribe(() => {
            const next = readPatch();
            const previous = patchSnapshots.at(-1);
            if (next.name !== previous?.name || next.gain !== previous.gain || next.ceiling !== previous.ceiling) {
                patchSnapshots.push(next);
            }
        });
        try {
            await selectCrustFactoryPreset(DEVICE, 'punchy-bus');
        } finally {
            unsubscribe();
        }

        expect(patchSnapshots).toEqual([
            { name: 'Init', gain: 9, ceiling: -6 },
            { name: 'Punchy Bus', gain: 2, ceiling: -0.3 },
        ]);
        expect(audio.updateDeviceParam).not.toHaveBeenCalled();
        expect(audio.updateDeviceParameters).toHaveBeenCalledTimes(1);
        const [trackId, deviceId, values] = audio.updateDeviceParameters.mock.calls[0]!;
        expect([trackId, deviceId]).toEqual([TRACK, DEVICE]);
        expect(values).toHaveLength(27);
        expect(values.slice(0, 2)).toEqual([
            ['gain', 2],
            ['ceiling', -0.3],
        ]);
        expect(rawDevice().parameterValues).toMatchObject({ gain: 2, ceiling: -0.3 });
        expect(projectedDevice()).toEqual(rawDevice());
        expect(captureUndoHistory().past).toMatchObject([{ action: { type: 'setCrustFactoryPreset' } }]);
        audio.updateDeviceParameters.mockClear();

        const presetRevision = crdtApi.captureProjectRevision();
        expect(edit.isCurrent('gain', gainToken)).toBe(false);
        await edit.change('gain', 9);
        await edit.settle('ceiling');
        expect(crdtApi.captureProjectRevision()).toBe(presetRevision);
        expect(captureUndoHistory().past).toHaveLength(1);
        expect(getCrustState(DEVICE).patch).toMatchObject({ name: 'Punchy Bus', gain: 2, ceiling: -0.3 });
        expect(audio.updateDeviceParam).not.toHaveBeenCalled();
        expect(audio.updateDeviceParameters).not.toHaveBeenCalled();
        expect(notices).toEqual([]);

        expect(rawDevice(otherDeviceId).parameterValues.gain).toBe(4);
        expect(getCrustState(otherDeviceId).patch.gain).toBe(11);
        expect(otherEdit.isCurrent('gain', otherGainToken)).toBe(true);
        await otherEdit.settle('gain');
        expect(rawDevice(otherDeviceId).parameterValues.gain).toBe(11);
        expect(captureUndoHistory().past).toHaveLength(2);
    });

    it('keeps independent settled parameters and gestures as distinct history entries', async () => {
        const edit = controller();
        await edit.change('gain', 3);
        await edit.change('ceiling', -1);
        await edit.change('gain', 6);
        expect(captureUndoHistory().past).toHaveLength(3);
        await undo();
        expect(rawDevice().parameterValues).toMatchObject({ gain: 3, ceiling: -1 });
        await undo();
        expect(rawDevice().parameterValues).toMatchObject({ gain: 3, ceiling: -0.3 });
        await undo();
        expect(rawDevice().parameterValues.gain).toBe(0);
    });

    it('settles a return-to-start preview without a canonical write or history', async () => {
        const before = crdtApi.captureProjectRevision();
        const edit = controller();
        await edit.change('gain', 9, true);
        await edit.change('gain', 0, true);
        await edit.settle('gain');
        expect(crdtApi.captureProjectRevision()).toBe(before);
        expect(captureUndoHistory().past).toHaveLength(0);
        expect(getCrustState(DEVICE).patch.gain).toBe(0);
    });

    it('preserves a successor started while retiring a no-op commit', async () => {
        let edit: ReturnType<typeof createCrustParameterGesture>;
        let shouldStartSuccessor = true;
        let successorToken = -1;
        vi.spyOn(engineApi, 'captureDeviceParameterRuntimeWriteAuthority').mockReturnValueOnce({
            owner: Symbol('controlled engine receipt'),
            isCurrent: () => true,
            canCommit: () => true,
            release: () => {
                if (!shouldStartSuccessor) {
                    return;
                }
                shouldStartSuccessor = false;
                successorToken = edit.start('gain');
            },
        });
        edit = controller();
        await edit.change('gain', 9, true);
        await edit.change('gain', 0, true);

        await edit.settle('gain');

        expect(successorToken).toBeGreaterThan(0);
        expect(edit.isCurrent('gain', successorToken)).toBe(true);
    });

    it('reports a no-op runtime release failure and recovers with one canonical write', async () => {
        const recordingRelease = vi.fn();
        const runtimeRelease = vi.fn(() => {
            throw new Error('Runtime release failed');
        });
        vi.spyOn(automationApi, 'captureTouchAutomationRecordingAuthority').mockReturnValueOnce({
            owner: Symbol('controlled recording receipt'),
            release: recordingRelease,
            discard: recordingRelease,
        });
        vi.spyOn(engineApi, 'captureDeviceParameterRuntimeWriteAuthority').mockReturnValueOnce({
            owner: Symbol('controlled engine receipt'),
            isCurrent: () => true,
            canCommit: () => true,
            release: runtimeRelease,
        });
        const edit = controller();
        await edit.change('gain', 9, true);
        await edit.change('gain', 0, true);

        const failed = edit.settle('gain');
        await failed.catch(() => undefined);

        expect(notices).toEqual([{ message: 'Runtime release failed', level: 'error' }]);
        expect(recordingRelease).toHaveBeenCalledTimes(1);
        expect(runtimeRelease).toHaveBeenCalledTimes(1);
        expect(rawDevice().parameterValues.gain).toBe(0);
        expect(captureUndoHistory().past).toHaveLength(0);

        const token = edit.start('gain');
        const recovered = edit.change('gain', 6);
        expect(token).toBeGreaterThan(0);
        expect(recovered).not.toBe(failed);
        await recovered;

        expect(rawDevice().parameterValues.gain).toBe(6);
        expect(projectedDevice()).toEqual(rawDevice());
        expect(getCrustState(DEVICE).patch.gain).toBe(6);
        expect(captureUndoHistory().past).toHaveLength(1);
    });

    it('reports a recording release failure after an admitted canonical write', async () => {
        const recordingRelease = vi.fn().mockImplementationOnce(() => {
            throw new Error('Recording release failed');
        });
        const runtimeRelease = vi.fn();
        vi.spyOn(automationApi, 'captureTouchAutomationRecordingAuthority').mockReturnValueOnce({
            owner: Symbol('controlled recording receipt'),
            release: recordingRelease,
            discard: recordingRelease,
        });
        vi.spyOn(engineApi, 'captureDeviceParameterRuntimeWriteAuthority').mockReturnValueOnce({
            owner: Symbol('controlled engine receipt'),
            isCurrent: () => true,
            canCommit: () => true,
            release: runtimeRelease,
        });
        const edit = controller();
        await edit.change('gain', 9, true);

        const failed = edit.settle('gain');
        await failed.catch(() => undefined);

        expect(notices).toEqual([{ message: 'Recording release failed', level: 'error' }]);
        expect(recordingRelease).toHaveBeenCalledTimes(1);
        expect(runtimeRelease).toHaveBeenCalledTimes(1);
        expect(rawDevice().parameterValues.gain).toBe(9);
        expect(projectedDevice()).toEqual(rawDevice());
        expect(getCrustState(DEVICE).patch.gain).toBe(9);
        expect(captureUndoHistory().past).toHaveLength(1);

        const token = edit.start('gain');
        const recovered = edit.change('gain', 6);
        expect(token).toBeGreaterThan(0);
        expect(recovered).not.toBe(failed);
        await recovered;

        expect(rawDevice().parameterValues.gain).toBe(6);
        expect(projectedDevice()).toEqual(rawDevice());
        expect(getCrustState(DEVICE).patch.gain).toBe(6);
        expect(captureUndoHistory().past).toHaveLength(2);
    });

    it('reports canonical and restoration failures once with the original error', async () => {
        const runtimeRelease = vi.fn();
        vi.spyOn(engineApi, 'captureDeviceParameterRuntimeWriteAuthority').mockReturnValueOnce({
            owner: Symbol('controlled engine receipt'),
            isCurrent: () => true,
            canCommit: () => true,
            release: runtimeRelease,
        });
        const edit = controller();
        await edit.change('gain', 9, true);
        audio.updateDeviceParam
            .mockImplementationOnce(() => {
                throw new Error('Canonical write failed');
            })
            .mockImplementation(() => {
                throw new Error('Restoration failed');
            });

        const failed = edit.settle('gain');
        await failed.catch(() => undefined);

        expect(notices).toHaveLength(1);
        expect(notices[0]?.level).toBe('error');
        expect(notices[0]?.message).toContain('Canonical write failed');
        expect(notices[0]?.message).toContain('Runtime parameter rollback failed');
        expect(notices[0]?.message).toContain('Restoration failed');
        expect(runtimeRelease).toHaveBeenCalledTimes(1);
        expect(rawDevice().parameterValues.gain).toBe(0);
        expect(captureUndoHistory().past).toHaveLength(0);
    });

    it('reports a recording release failure without restoring over the admitted write', async () => {
        const recordingRelease = vi.fn(() => {
            throw new Error('Recording release failed');
        });
        const runtimeRelease = vi.fn();
        vi.spyOn(automationApi, 'captureTouchAutomationRecordingAuthority').mockReturnValueOnce({
            owner: Symbol('controlled recording receipt'),
            release: recordingRelease,
            discard: recordingRelease,
        });
        vi.spyOn(engineApi, 'captureDeviceParameterRuntimeWriteAuthority').mockReturnValueOnce({
            owner: Symbol('controlled engine receipt'),
            isCurrent: () => true,
            canCommit: () => true,
            release: runtimeRelease,
        });
        const edit = controller();
        await edit.change('gain', 9, true);

        const failed = edit.settle('gain');
        await failed.catch(() => undefined);

        expect(recordingRelease).toHaveBeenCalledTimes(1);
        expect(runtimeRelease).toHaveBeenCalledTimes(1);
        expect(notices).toEqual([{ message: 'Recording release failed', level: 'error' }]);
        expect(rawDevice().parameterValues.gain).toBe(9);
        expect(projectedDevice()).toEqual(rawDevice());
        expect(getCrustState(DEVICE).patch.gain).toBe(9);
        expect(audio.updateDeviceParam).not.toHaveBeenCalledWith(TRACK, DEVICE, 'gain', 0);
        expect(captureUndoHistory().past).toHaveLength(1);

        const token = edit.start('gain');
        const recovered = edit.change('gain', 6);
        expect(token).toBeGreaterThan(0);
        expect(recovered).not.toBe(failed);
        await recovered;

        expect(rawDevice().parameterValues.gain).toBe(6);
        expect(projectedDevice()).toEqual(rawDevice());
        expect(getCrustState(DEVICE).patch.gain).toBe(6);
        expect(captureUndoHistory().past).toHaveLength(2);
    });

    it('reports every distinct compound cleanup fault once', async () => {
        const recordingRelease = vi.fn(() => {
            throw new Error('Final recording release failed');
        });
        const runtimeRelease = vi.fn(() => {
            throw new Error('Runtime release failed');
        });
        vi.spyOn(automationApi, 'captureTouchAutomationRecordingAuthority').mockReturnValueOnce({
            owner: Symbol('controlled recording receipt'),
            release: recordingRelease,
            discard: recordingRelease,
        });
        vi.spyOn(engineApi, 'captureDeviceParameterRuntimeWriteAuthority').mockReturnValueOnce({
            owner: Symbol('controlled engine receipt'),
            isCurrent: () => true,
            canCommit: () => true,
            release: runtimeRelease,
        });
        const edit = controller();
        await edit.change('gain', 9, true);
        audio.updateDeviceParam
            .mockImplementationOnce(() => {
                throw new Error('Canonical write failed');
            })
            .mockImplementation(() => {
                throw new Error('Restoration failed');
            });

        const failed = edit.settle('gain');
        await failed.catch(() => undefined);

        expect(notices).toHaveLength(1);
        const message = notices[0]?.message ?? '';
        expect(message).toContain('Canonical write failed');
        expect(message).toContain('Runtime parameter rollback failed');
        expect(message).toContain('Final recording release failed');
        expect(message).toContain('Runtime release failed');
        expect(message.match(/Restoration failed/g)).toHaveLength(1);
        expect(recordingRelease).toHaveBeenCalledTimes(1);
        expect(runtimeRelease).toHaveBeenCalledTimes(1);
        expect(rawDevice().parameterValues.gain).toBe(0);
        expect(captureUndoHistory().past).toHaveLength(0);
    });

    it('hydrates the durable baseline when the restoration write fails', async () => {
        const runtimeRelease = vi.fn();
        vi.spyOn(engineApi, 'captureDeviceParameterRuntimeWriteAuthority').mockReturnValueOnce({
            owner: Symbol('controlled engine receipt'),
            isCurrent: () => true,
            canCommit: () => true,
            release: runtimeRelease,
        });
        const edit = controller();
        await edit.change('gain', 9, true);
        audio.updateDeviceParam
            .mockImplementationOnce(() => {
                throw new Error('Canonical write failed');
            })
            .mockImplementation(() => {
                throw new Error('Restoration failed');
            });

        const failed = edit.settle('gain');
        await failed.catch(() => undefined);

        expect(rawDevice().parameterValues.gain).toBe(0);
        expect(projectedDevice()).toEqual(rawDevice());
        expect(getCrustState(DEVICE).patch.gain).toBe(0);
        expect(runtimeRelease).toHaveBeenCalledTimes(1);
        expect(notices).toHaveLength(1);
        expect(captureUndoHistory().past).toHaveLength(0);

        audio.updateDeviceParam.mockReset();
        const token = edit.start('gain');
        const recovered = edit.change('gain', 6);
        expect(token).toBeGreaterThan(0);
        expect(recovered).not.toBe(failed);
        await recovered;
        expect(rawDevice().parameterValues.gain).toBe(6);
        expect(getCrustState(DEVICE).patch.gain).toBe(6);
        expect(captureUndoHistory().past).toHaveLength(1);

        await undo();
        expect(rawDevice().parameterValues.gain).toBe(0);
        expect(getCrustState(DEVICE).patch.gain).toBe(0);
        await redo();
        expect(rawDevice().parameterValues.gain).toBe(6);
        expect(getCrustState(DEVICE).patch.gain).toBe(6);
    });

    it.each(['removed', 'duplicate', 'frozen'] as const)(
        'refuses a preview terminal after its %s target changes',
        async (change) => {
            const edit = controller();
            await edit.change('gain', 9, true);
            const track = trackStore.value?.tracks[0];
            if (!track) {
                throw new Error('Missing track');
            }
            let changedTrack: Track;
            if (change === 'removed') {
                changedTrack = { ...track, devices: [] };
            } else if (change === 'duplicate') {
                changedTrack = { ...track, devices: [...track.devices, ...track.devices] };
            } else {
                changedTrack = { ...track, frozen: true };
            }
            trackStore.set({
                tracks: [changedTrack],
                selectedTrackId: TRACK,
                ghostClips: [],
            });
            flushAutomergeStorageWrites();
            await edit.settle('gain');
            expect(captureUndoHistory().past).toHaveLength(0);
            expect(trackStore.value?.tracks[0]?.devices.every((device) => device.parameterValues.gain === 0)).toBe(
                true
            );
        }
    );

    it('fences a queued final against project transition even when all visible IDs survive', async () => {
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const admitted = Promise.withResolvers<void>();
        const waitOriginal = automergeStorage.waitForAutomergeSnapshotTransaction;
        const wait = vi.spyOn(automergeStorage, 'waitForAutomergeSnapshotTransaction').mockImplementation((...args) => {
            admitted.resolve();
            return waitOriginal(...args);
        });
        let snapshot: ReturnType<typeof crdtApi.transactSnapshot> | undefined;
        let pending: Promise<void> | undefined;
        try {
            snapshot = crdtApi.transactSnapshot(async () => {
                entered.resolve();
                await release.promise;
            });
            await entered.promise;
            const edit = controller();
            pending = edit.change('gain', 9);
            await admitted.promise;
            const transition = runProjectLoadTransaction();
            expect(await transition.prepare()).toBe(true);
            expect(transition.activate()).toBe(true);
        } finally {
            release.resolve();
            await Promise.allSettled([snapshot, pending]);
            wait.mockRestore();
        }
        await pending;
        expect(rawDevice().parameterValues.gain).toBe(0);
        expect(captureUndoHistory().past).toHaveLength(0);
    });

    it('keeps a same-key legacy frame from overwriting the later numeric command', async () => {
        const frame = Promise.withResolvers<FrameRequestCallback>();
        const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementationOnce((callback) => {
            frame.resolve(callback);
            return 12345;
        });
        setCrustParamWithAudio(DEVICE, 'gain', 12);
        const callback = await frame.promise;
        raf.mockRestore();
        const edit = controller();
        await edit.change('gain', 3);
        callback(0);
        flushAutomergeStorageWrites();
        expect(rawDevice().parameterValues.gain).toBe(3);
        expect(getCrustState(DEVICE).patch.gain).toBe(3);
        expect(captureUndoHistory().past).toHaveLength(1);
    });

    it('reacquires a cancelled preview for a later terminal edit without an explicit start', async () => {
        const edit = controller();
        await edit.change('gain', 9, true);
        edit.cancel('gain');
        expect(rawDevice().parameterValues.gain).toBe(0);
        expect(getCrustState(DEVICE).patch.gain).toBe(0);
        expect(captureUndoHistory().past).toHaveLength(0);

        await edit.change('gain', 6);

        expect(rawDevice().parameterValues.gain).toBe(6);
        expect(projectedDevice()).toEqual(rawDevice());
        expect(getCrustState(DEVICE).patch.gain).toBe(6);
        expect(captureUndoHistory().past).toHaveLength(1);
    });

    it('keeps cancellation idempotent across store updates and settle before reacquiring', async () => {
        const runtimeRelease = vi.fn();
        vi.spyOn(engineApi, 'captureDeviceParameterRuntimeWriteAuthority').mockReturnValueOnce({
            owner: Symbol('controlled engine receipt'),
            isCurrent: () => true,
            canCommit: () => true,
            release: runtimeRelease,
        });
        const edit = controller();
        await edit.change('gain', 9, true);
        edit.cancel('gain');
        const track = trackStore.value?.tracks[0];
        if (!track) {
            throw new Error('Missing track');
        }

        trackStore.set({ tracks: [{ ...track, frozen: true }], selectedTrackId: TRACK, ghostClips: [] });
        trackStore.set({ tracks: [track], selectedTrackId: TRACK, ghostClips: [] });
        await edit.settle('gain');

        expect(runtimeRelease).toHaveBeenCalledTimes(1);
        await edit.change('gain', 6);
        expect(rawDevice().parameterValues.gain).toBe(6);
        expect(projectedDevice()).toEqual(rawDevice());
        expect(getCrustState(DEVICE).patch.gain).toBe(6);
        expect(captureUndoHistory().past).toHaveLength(1);
    });

    it('lets a held terminal commit once after disposal without restoring over it', async () => {
        const hold = holdSnapshotAdmission();
        await hold.entered;
        const edit = controller();
        const pending = edit.change('gain', 9);
        try {
            await hold.admitted;
            edit.dispose();
            expect(edit.start('gain')).toBe(-1);
        } finally {
            await hold.release(pending);
        }

        expect(rawDevice().parameterValues.gain).toBe(9);
        expect(projectedDevice()).toEqual(rawDevice());
        expect(getCrustState(DEVICE).patch.gain).toBe(9);
        expect(captureUndoHistory().past).toHaveLength(1);
        expect(audio.updateDeviceParam).not.toHaveBeenCalledWith(TRACK, DEVICE, 'gain', 0);
    });

    it('flushes an admitted terminal cancelled mid-flush exactly once', async () => {
        let beat = 4;
        setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => beat });
        const track = trackStore.value?.tracks[0];
        if (!track) {
            throw new Error('Missing track');
        }
        trackStore.set({ tracks: [{ ...track, automationMode: 'touch' }], selectedTrackId: TRACK, ghostClips: [] });
        flushAutomergeStorageWrites();
        transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120 });
        addAutomationLane(TRACK, `${DEVICE}:gain`, 'Input gain');
        const recordingRelease = vi.fn();
        const recordingDiscard = vi.fn();
        const captureRecording = automationApi.captureTouchAutomationRecordingAuthority;
        vi.spyOn(automationApi, 'captureTouchAutomationRecordingAuthority').mockImplementation(
            (...args: Parameters<typeof captureRecording>) => {
                const authority = captureRecording(...args);
                return {
                    owner: authority.owner,
                    release: () => {
                        recordingRelease();
                        authority.release();
                    },
                    discard: () => {
                        recordingDiscard();
                        authority.discard();
                    },
                };
            }
        );
        const runtimeRelease = vi.fn();
        vi.spyOn(engineApi, 'captureDeviceParameterRuntimeWriteAuthority').mockReturnValueOnce({
            owner: Symbol('controlled engine receipt'),
            isCurrent: () => true,
            canCommit: () => true,
            release: runtimeRelease,
        });
        const edit = controller();
        await edit.change('gain', 9, true);
        beat = 6;
        const hold = holdSnapshotAdmission();
        await hold.entered;
        const pending = edit.change('gain', 7);
        try {
            await hold.admitted;
        } finally {
            const released = hold.release(pending);
            try {
                while (captureUndoHistory().past.length === 0) {
                    await Promise.resolve();
                }
                edit.cancel('gain');
                await pending;
            } finally {
                await released;
            }
        }

        expect(rawDevice().parameterValues.gain).toBe(7);
        expect(projectedDevice()).toEqual(rawDevice());
        expect(getCrustState(DEVICE).patch.gain).toBe(7);
        expect(captureUndoHistory().past).toHaveLength(1);
        const points = automationStore.value?.lanes.flatMap((lane) => lane.points) ?? [];
        expect(points.map((point) => point.value)).toContain(9);
        expect(recordingRelease).toHaveBeenCalledTimes(1);
        expect(recordingDiscard).not.toHaveBeenCalled();
        expect(runtimeRelease).toHaveBeenCalledTimes(1);
        stopAutomationRecording();
    });

    it.each(['cancel', 'dispose'] as const)(
        'discards a refused touch terminal on %s without durable automation or history',
        async (termination) => {
            setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => 4 });
            const track = trackStore.value?.tracks[0];
            if (!track) {
                throw new Error('Missing track');
            }
            trackStore.set({ tracks: [{ ...track, automationMode: 'touch' }], selectedTrackId: TRACK, ghostClips: [] });
            flushAutomergeStorageWrites();
            transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120 });
            addAutomationLane(TRACK, `${DEVICE}:gain`, 'Input gain');
            const runtimeRelease = vi.fn();
            vi.spyOn(engineApi, 'captureDeviceParameterRuntimeWriteAuthority').mockReturnValueOnce({
                owner: Symbol('controlled engine receipt'),
                isCurrent: () => true,
                canCommit: () => true,
                release: runtimeRelease,
            });
            const hold = holdSnapshotAdmission();
            await hold.entered;
            const edit = controller();
            const pending = edit.change('gain', 9);
            try {
                await hold.admitted;
                agentProjectRepairStateStore.set({
                    audioGraphValid: false,
                    detectedRevision: 'repair-revision',
                    inspectionAvailable: true,
                    projectInvariantsValid: false,
                    rawProjectRetained: true,
                    repairCandidates: [],
                    status: 'repair-required',
                });
                if (termination === 'cancel') {
                    edit.cancel('gain');
                } else {
                    edit.dispose();
                }
            } finally {
                await hold.release(pending);
            }
            stopAutomationRecording();

            expect(rawDevice().parameterValues.gain).toBe(0);
            expect(projectedDevice()).toEqual(rawDevice());
            expect(getCrustState(DEVICE).patch.gain).toBe(0);
            expect(captureUndoHistory().past).toHaveLength(0);
            expect(automationStore.value?.lanes.flatMap((lane) => lane.points) ?? []).toEqual([]);
            expect(runtimeRelease).toHaveBeenCalledTimes(1);
            expect(notices).toHaveLength(1);
            expect(notices.map((notice) => notice.message).join(';')).toMatch(/refused|repair/i);
        }
    );

    it("discards only a refused terminal's samples while a foreign tail keeps recording authority", async () => {
        let beat = 2;
        setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => beat });
        const track = trackStore.value?.tracks[0];
        if (!track) {
            throw new Error('Missing track');
        }
        trackStore.set({ tracks: [{ ...track, automationMode: 'touch' }], selectedTrackId: TRACK, ghostClips: [] });
        flushAutomergeStorageWrites();
        transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120 });
        const parameterId = `${DEVICE}:gain`;
        addAutomationLane(TRACK, parameterId, 'Input gain');
        const lanePoints = () =>
            automationStore.value?.lanes.find((lane) => lane.trackId === TRACK && lane.parameterId === parameterId)
                ?.points ?? [];

        const captureRecording = automationApi.captureTouchAutomationRecordingAuthority;
        let departed: ReturnType<typeof captureRecording> | undefined;
        vi.spyOn(automationApi, 'captureTouchAutomationRecordingAuthority').mockImplementationOnce(
            (...args: Parameters<typeof captureRecording>) => {
                const authority = captureRecording(...args);
                departed = authority;
                return authority;
            }
        );
        const edit = controller();
        await edit.change('gain', 6, true);
        beat = 4;
        const hold = holdSnapshotAdmission();
        await hold.entered;
        const pending = edit.change('gain', 9);
        const foreign = automationApi.captureTouchAutomationRecordingAuthority(TRACK, parameterId);
        try {
            await hold.admitted;
            beat = 6;
            automationApi.recordAutomationValue(TRACK, parameterId, 3, beat, foreign.owner);
            beat = 8;
            automationApi.recordAutomationValue(TRACK, parameterId, 5, beat, foreign.owner);
            agentProjectRepairStateStore.set({
                audioGraphValid: false,
                detectedRevision: 'repair-revision',
                inspectionAvailable: true,
                projectInvariantsValid: false,
                rawProjectRetained: true,
                repairCandidates: [],
                status: 'repair-required',
            });
            edit.cancel('gain');
        } finally {
            await hold.release(pending);
        }
        if (!departed) {
            throw new Error('Crust gesture did not capture recording authority');
        }

        expect(rawDevice().parameterValues.gain).toBe(0);
        expect(captureUndoHistory().past).toHaveLength(0);
        expect(lanePoints()).toEqual([]);
        expect(automationApi.isRecordingAutomation(TRACK, parameterId)).toBe(true);

        departed.release();

        expect(lanePoints()).toEqual([]);
        expect(automationApi.isRecordingAutomation(TRACK, parameterId)).toBe(true);

        foreign.release();

        expect(automationApi.isRecordingAutomation(TRACK, parameterId)).toBe(false);
        expect(lanePoints()).toHaveLength(2);
        expect(lanePoints()).toMatchObject([
            { value: 3, curve: 'linear', tension: 0 },
            { value: 5, curve: 'linear', tension: 0 },
        ]);
        stopAutomationRecording();
    });

    it('reports every distinct explicit-cancel cleanup fault once', async () => {
        const recordingRelease = vi.fn(() => {
            throw new Error('Cancel recording release failed');
        });
        const runtimeRelease = vi.fn(() => {
            throw new Error('Cancel runtime release failed');
        });
        vi.spyOn(automationApi, 'captureTouchAutomationRecordingAuthority').mockReturnValueOnce({
            owner: Symbol('controlled recording receipt'),
            release: recordingRelease,
            discard: recordingRelease,
        });
        vi.spyOn(engineApi, 'captureDeviceParameterRuntimeWriteAuthority').mockReturnValueOnce({
            owner: Symbol('controlled engine receipt'),
            isCurrent: () => true,
            canCommit: () => true,
            release: runtimeRelease,
        });
        const edit = controller();
        await edit.change('gain', 9, true);
        audio.updateDeviceParam.mockImplementation(() => {
            throw new Error('Cancel restoration failed');
        });

        edit.cancel('gain');

        expect(notices).toHaveLength(1);
        const message = notices[0]?.message ?? '';
        expect(message).toContain('Cancel recording release failed');
        expect(message).toContain('Cancel restoration failed');
        expect(message).toContain('Cancel runtime release failed');
        expect(recordingRelease).toHaveBeenCalledTimes(1);
        expect(runtimeRelease).toHaveBeenCalledTimes(1);
        expect(rawDevice().parameterValues.gain).toBe(0);
        expect(getCrustState(DEVICE).patch.gain).toBe(0);
        expect(captureUndoHistory().past).toHaveLength(0);

        audio.updateDeviceParam.mockReset();
        await edit.change('gain', 6);
        expect(rawDevice().parameterValues.gain).toBe(6);
        expect(getCrustState(DEVICE).patch.gain).toBe(6);
        expect(captureUndoHistory().past).toHaveLength(1);
    });

    it('reports preview and cleanup faults together for one failed terminal', async () => {
        const recordingRelease = vi.fn(() => {
            throw new Error('Preview recording release failed');
        });
        const runtimeRelease = vi.fn(() => {
            throw new Error('Preview runtime release failed');
        });
        vi.spyOn(automationApi, 'captureTouchAutomationRecordingAuthority').mockReturnValueOnce({
            owner: Symbol('controlled recording receipt'),
            release: recordingRelease,
            discard: recordingRelease,
        });
        vi.spyOn(engineApi, 'captureDeviceParameterRuntimeWriteAuthority').mockReturnValueOnce({
            owner: Symbol('controlled engine receipt'),
            isCurrent: () => true,
            canCommit: () => true,
            release: runtimeRelease,
        });
        const edit = controller();
        await edit.change('gain', 9, true);
        audio.updateDeviceParam
            .mockImplementationOnce(() => {
                throw new Error('Preview write failed');
            })
            .mockImplementation(() => {
                throw new Error('Preview restoration failed');
            });

        await edit.change('gain', 6);

        expect(notices).toHaveLength(1);
        const message = notices[0]?.message ?? '';
        expect(message).toContain('Preview write failed');
        expect(message).toContain('Preview recording release failed');
        expect(message).toContain('Preview restoration failed');
        expect(message).toContain('Preview runtime release failed');
        expect(recordingRelease).toHaveBeenCalledTimes(1);
        expect(runtimeRelease).toHaveBeenCalledTimes(1);
        expect(rawDevice().parameterValues.gain).toBe(0);
        expect(getCrustState(DEVICE).patch.gain).toBe(0);
        expect(captureUndoHistory().past).toHaveLength(0);

        audio.updateDeviceParam.mockReset();
        await edit.change('gain', 6);
        expect(rawDevice().parameterValues.gain).toBe(6);
        expect(getCrustState(DEVICE).patch.gain).toBe(6);
        expect(captureUndoHistory().past).toHaveLength(1);
    });

    it('restores an emitted preview after a later engine failure without adding history', async () => {
        const edit = controller();
        await edit.change('gain', 9, true);
        expect(rawDevice().parameterValues.gain).toBe(0);
        expect(getCrustState(DEVICE).patch.gain).toBe(9);
        expect(audio.updateDeviceParam).toHaveBeenLastCalledWith(TRACK, DEVICE, 'gain', 9, expect.any(Symbol));

        audio.updateDeviceParam.mockImplementationOnce(() => {
            throw new Error('Engine refused gain');
        });
        await edit.change('gain', 12);

        expect(rawDevice().parameterValues.gain).toBe(0);
        expect(getCrustState(DEVICE).patch.gain).toBe(0);
        expect(captureUndoHistory().past).toHaveLength(0);
    });

    it('clears a failed commit after restoration failure so a recovered edit can start', async () => {
        vi.spyOn(engineApi, 'captureDeviceParameterRuntimeWriteAuthority').mockReturnValueOnce({
            owner: Symbol('controlled engine receipt'),
            isCurrent: () => true,
            canCommit: () => true,
            release: vi.fn(),
        });
        const edit = controller();
        await edit.change('gain', 9, true);
        audio.updateDeviceParam.mockImplementation(() => {
            throw new Error('Engine refused gain');
        });

        const failed = edit.settle('gain');
        await failed.catch(() => undefined);
        expect(rawDevice().parameterValues.gain).toBe(0);
        expect(captureUndoHistory().past).toHaveLength(0);

        audio.updateDeviceParam.mockReset();
        const token = edit.start('gain');
        const recovered = edit.change('gain', 6);
        expect(token).toBeGreaterThan(0);
        expect(recovered).not.toBe(failed);
        await recovered;

        expect(rawDevice().parameterValues.gain).toBe(6);
        expect(projectedDevice()).toEqual(rawDevice());
        expect(getCrustState(DEVICE).patch.gain).toBe(6);
        expect(captureUndoHistory().past).toHaveLength(1);
    });

    it('does not restore over a newer runtime producer under controlled public runtime authority', async () => {
        let current = true;
        const release = vi.fn();
        vi.spyOn(engineApi, 'captureDeviceParameterRuntimeWriteAuthority').mockReturnValueOnce({
            owner: Symbol('controlled engine receipt'),
            isCurrent: () => current,
            canCommit: () => current,
            release,
        });
        const edit = controller();
        await edit.change('gain', 9, true);
        current = false;
        engineApi.updateDeviceParam(TRACK, DEVICE, 'gain', 2);
        const calls = audio.updateDeviceParam.mock.calls.length;
        edit.cancel('gain');
        expect(audio.updateDeviceParam).toHaveBeenCalledTimes(calls);
        expect(rawDevice().parameterValues.gain).toBe(0);
        expect(captureUndoHistory().past).toHaveLength(0);
        expect(release).toHaveBeenCalledTimes(1);
    });

    it.each(['write', 'touch', 'latch'] as const)(
        'records actual %s samples at movement and physical release while suppressing canonical/replay recording',
        async (automationMode) => {
            let beat = 1;
            setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => beat });
            const track = trackStore.value?.tracks[0];
            if (!track) {
                throw new Error('Missing track');
            }
            trackStore.set({ tracks: [{ ...track, automationMode }], selectedTrackId: TRACK, ghostClips: [] });
            flushAutomergeStorageWrites();
            transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120 });
            const recording = vi.spyOn(automationApi, 'recordAutomationValue');
            const edit = controller();
            await edit.change('gain', 3, true);
            beat = 2;
            await edit.change('gain', 6, true);
            expect(recording.mock.calls).toEqual([
                [TRACK, `${DEVICE}:gain`, 3, 1, expect.any(Symbol)],
                [TRACK, `${DEVICE}:gain`, 6, 2, expect.any(Symbol)],
            ]);
            beat = 9;
            await edit.change('gain', 6, false);
            expect(recording.mock.calls).toEqual([
                [TRACK, `${DEVICE}:gain`, 3, 1, expect.any(Symbol)],
                [TRACK, `${DEVICE}:gain`, 6, 2, expect.any(Symbol)],
                [TRACK, `${DEVICE}:gain`, 6, 9, expect.any(Symbol)],
            ]);
            expect(captureUndoHistory().past).toHaveLength(1);
            await undo();
            await redo();
            expect(recording).toHaveBeenCalledTimes(3);
        }
    );
    it.each(['custom', 'club_dance'] as const)(
        'preserves an active ceiling preview through an unchanged %s Target edit and its replay',
        async (target) => {
            registerHandlerMap(getCrustHandlers());
            const edit = controller();
            await edit.change('ceiling', -2, true);
            expect(getCrustState(DEVICE).patch.ceiling).toBe(-2);
            expect(rawDevice().parameterValues.ceiling).toBe(-0.3);
            audio.updateDeviceParam.mockClear();
            const runtimeCapture = vi.spyOn(engineApi, 'captureDeviceParameterRuntimeWriteAuthority');
            expect(await setCrustStreamingPreset(DEVICE, target)).toBe(true);
            expect(rawDevice().deviceState?.data.streamingPreset).toBe(target);
            expect(rawDevice().parameterValues.ceiling).toBe(-0.3);
            expect(getCrustState(DEVICE).patch.ceiling).toBe(-2);
            expect(runtimeCapture).not.toHaveBeenCalled();
            expect(audio.updateDeviceParam).not.toHaveBeenCalled();
            await undo();
            await redo();
            expect(getCrustState(DEVICE).patch.ceiling).toBe(-2);
            expect(audio.updateDeviceParam).not.toHaveBeenCalled();
            await edit.settle('ceiling');
            expect(rawDevice().parameterValues.ceiling).toBe(-2);
            expect(captureUndoHistory().past).toHaveLength(2);
        }
    );
    it('reconciles a published Target once without recording when publication notification fails', async () => {
        const handler = getCrustHandlers().setCrustFactoryPreset;
        if (handler.previewExecution !== 'unsupported-external') {
            throw new Error('Expected the real Crust runtime handler');
        }
        registerHandlerMap({
            setCrustFactoryPreset: {
                ...handler,
                execute: async (action, context) => {
                    const result = await handler.execute(action, context);
                    if (!result?.commitValidation) {
                        throw new Error('Expected real Target commit validation');
                    }
                    return {
                        ...result,
                        commitValidation: {
                            ...result.commitValidation,
                            afterPublication: () => {
                                throw new Error('Publication notification unavailable');
                            },
                        },
                    };
                },
            },
        });
        const recording = vi.spyOn(automationApi, 'recordAutomationValue');
        expect(await setCrustStreamingPreset(DEVICE, 'youtube')).toBe(false);
        expect(rawDevice().parameterValues).toEqual({ gain: 0, ceiling: -1 });
        expect(rawDevice().deviceState).toEqual({ version: 1, data: { streamingPreset: 'youtube' } });
        expect(audio.updateDeviceParam.mock.calls).toEqual([[TRACK, DEVICE, 'ceiling', -1, expect.any(Symbol)]]);
        expect(recording).not.toHaveBeenCalled();
        expect(notices).toMatchObject([
            { level: 'warning', message: 'The loudness target was saved, but Crust could not finish applying it.' },
        ]);
    });
    it('sends one forward ceiling write and one suppressed write for each Target replay', async () => {
        registerHandlerMap(getCrustHandlers());
        expect(await setCrustStreamingPreset(DEVICE, 'youtube')).toBe(true);
        expect(audio.updateDeviceParam.mock.calls).toEqual([[TRACK, DEVICE, 'ceiling', -1, expect.any(Symbol)]]);
        await undo();
        expect(audio.updateDeviceParam.mock.calls).toEqual([
            [TRACK, DEVICE, 'ceiling', -1, expect.any(Symbol)],
            [TRACK, DEVICE, 'ceiling', -0.3],
        ]);
        await redo();
        expect(audio.updateDeviceParam.mock.calls).toEqual([
            [TRACK, DEVICE, 'ceiling', -1, expect.any(Symbol)],
            [TRACK, DEVICE, 'ceiling', -0.3],
            [TRACK, DEVICE, 'ceiling', -1],
        ]);
    });
    it.each(['write', 'touch', 'latch'] as const)(
        'records one forward Target ceiling sample in %s without sampling Undo or Redo',
        async (automationMode) => {
            registerHandlerMap(getCrustHandlers());
            setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => 3 });
            const track = trackStore.value?.tracks[0];
            if (!track) {
                throw new Error('Missing track');
            }
            trackStore.set({ tracks: [{ ...track, automationMode }], selectedTrackId: TRACK, ghostClips: [] });
            flushAutomergeStorageWrites();
            transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120 });
            const recording = vi.spyOn(automationApi, 'recordAutomationValue');
            expect(await setCrustStreamingPreset(DEVICE, 'youtube')).toBe(true);
            expect(rawDevice().parameterValues.ceiling).toBe(-1);
            expect(recording.mock.calls).toEqual([[TRACK, `${DEVICE}:ceiling`, -1, 3, expect.any(Symbol)]]);
            expect(captureUndoHistory().past).toHaveLength(1);
            await undo();
            expect(rawDevice().parameterValues.ceiling).toBe(-0.3);
            await redo();
            expect(rawDevice().parameterValues.ceiling).toBe(-1);
            expect(recording).toHaveBeenCalledTimes(1);
        }
    );
    it('replays a hidden bit-depth choice with exact absent-field restoration and effective engine default', async () => {
        const edit = controller();
        expect(Object.hasOwn(rawDevice().parameterValues, 'outputBitDepth')).toBe(false);
        expect(getCrustState(DEVICE).patch.outputBitDepth).toBe(24);
        await edit.change('outputBitDepth', 32);
        expect(rawDevice().parameterValues.outputBitDepth).toBe(32);
        expect(projectedDevice()).toEqual(rawDevice());
        expect(getCrustState(DEVICE).patch.outputBitDepth).toBe(32);
        expect(captureUndoHistory().past).toHaveLength(1);
        expect(captureUndoHistory().past[0]).toMatchObject({
            kind: 'action',
            action: {
                type: 'setDeviceParameter',
                payload: { paramId: 'outputBitDepth', value: 32, expectedValuePresent: false },
            },
            inverseAction: {
                type: 'setDeviceParameter',
                payload: { paramId: 'outputBitDepth', value: 24, deleteParameter: true },
            },
        });
        audio.updateDeviceParam.mockClear();
        await undo();
        expect(Object.hasOwn(rawDevice().parameterValues, 'outputBitDepth')).toBe(false);
        expect(projectedDevice()).toEqual(rawDevice());
        expect(getCrustState(DEVICE).patch.outputBitDepth).toBe(24);
        expect(audio.updateDeviceParam).toHaveBeenLastCalledWith(TRACK, DEVICE, 'outputBitDepth', 24);
        await redo();
        expect(rawDevice().parameterValues.outputBitDepth).toBe(32);
        expect(audio.updateDeviceParam).toHaveBeenLastCalledWith(TRACK, DEVICE, 'outputBitDepth', 32);
        await undo();
        expect(Object.hasOwn(rawDevice().parameterValues, 'outputBitDepth')).toBe(false);
        expect(getCrustState(DEVICE).patch.outputBitDepth).toBe(24);
        expect(audio.updateDeviceParam).toHaveBeenLastCalledWith(TRACK, DEVICE, 'outputBitDepth', 24);
    });

    it.each(['write', 'touch', 'latch'] as const)(
        'commits the hidden 32-bit choice in %s without recording automation',
        async (automationMode) => {
            const track = trackStore.value?.tracks[0];
            if (!track) {
                throw new Error('Missing track');
            }
            trackStore.set({ tracks: [{ ...track, automationMode }], selectedTrackId: TRACK, ghostClips: [] });
            flushAutomergeStorageWrites();
            setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => 1 });
            transportStore.set({ ...defaultTransportState, isPlaying: true });
            const recording = vi.spyOn(automationApi, 'recordAutomationValue');
            const edit = controller();
            await edit.change('outputBitDepth', 32);
            expect(rawDevice().parameterValues.outputBitDepth).toBe(32);
            expect(captureUndoHistory().past).toHaveLength(1);
            expect(recording).not.toHaveBeenCalled();
            await undo();
            expect(Object.hasOwn(rawDevice().parameterValues, 'outputBitDepth')).toBe(false);
            await redo();
            expect(rawDevice().parameterValues.outputBitDepth).toBe(32);
            expect(recording).not.toHaveBeenCalled();
        }
    );

    it.each([0, 17, 64])(
        'refuses invalid hidden bit depth %s without project, history or runtime writes',
        async (value) => {
            const edit = controller();
            await edit.change('outputBitDepth', value);
            expect(Object.hasOwn(rawDevice().parameterValues, 'outputBitDepth')).toBe(false);
            expect(captureUndoHistory().past).toHaveLength(0);
            expect(audio.updateDeviceParam).not.toHaveBeenCalled();
        }
    );
});
