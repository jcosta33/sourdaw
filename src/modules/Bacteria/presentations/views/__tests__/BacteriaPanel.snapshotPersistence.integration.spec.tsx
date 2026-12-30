import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtimeIo = vi.hoisted(() => ({
    clearRuntimeCachedAudioBuffers: vi.fn(),
    compactProject: vi.fn(() => Promise.resolve()),
    importCachedAudioBuffers: vi.fn(() => Promise.resolve({ persist: () => Promise.resolve(true), publish: () => 0 })),
    prepareCachedAudioBuffersFromIdb: vi.fn(() => Promise.resolve({ cancel: () => undefined, publish: () => 0 })),
    resetAudioGraph: vi.fn(),
    setMasterGainValue: vi.fn(),
    startCrdtAutoSave: vi.fn(() => () => undefined),
    unloadPlugin: vi.fn(() => Promise.resolve()),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        clearRuntimeCachedAudioBuffers: runtimeIo.clearRuntimeCachedAudioBuffers,
        getAudioContext: vi.fn(() => ({})),
        importCachedAudioBuffers: runtimeIo.importCachedAudioBuffers,
        prepareCachedAudioBuffersFromIdb: runtimeIo.prepareCachedAudioBuffersFromIdb,
        resetAudioGraph: runtimeIo.resetAudioGraph,
        setMasterGainValue: runtimeIo.setMasterGainValue,
    };
});

vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>();
    return {
        ...actual,
        compactProject: runtimeIo.compactProject,
        startCrdtAutoSave: runtimeIo.startCrdtAutoSave,
    };
});

vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/PluginHost/useCases')>();
    return { ...actual, unloadPlugin: runtimeIo.unloadPlugin };
});

vi.mock('#/modules/Transport/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Transport/useCases')>();
    return {
        ...actual,
        ensureTrackStrips: vi.fn(() => ({ status: 'ready', externalPluginActivations: [] })),
        stopPlayback: vi.fn(() => Promise.resolve()),
    };
});

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { createEventBus } from '#/infra/events/createEventBus';
import * as automergeStorage from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { installTransactionalIndexedDb } from '#/infra/testing/installTransactionalIndexedDb';
import { type Device, type Track, trackStore } from '#/modules/Arrangement/stores';
import {
    createTrack,
    getArrangementHandlers,
    persistBridgedDeviceParameter,
    setArrangementEventBus,
} from '#/modules/Arrangement/useCases';
import {
    configureAudioDeviceRuntimeSink,
    initEngineDeviceCollaborators,
    readAudioEngine,
} from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    isAppActionCommittedError,
    redo,
    resetActionReplayAuthority,
    undo,
} from '#/modules/Command/useCases';
import {
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import {
    applyImportedProjectData,
    buildProjectData,
    newProject,
    setProjectIdentityTransitionDependencies,
} from '#/modules/Project/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { toBacteriaModAssignmentsState } from '../../../models/BacteriaModAssignmentsState';
import { DEFAULT_PATCH, type BacteriaModAssignment, type BacteriaSnapshot } from '../../../models/BacteriaPatch';
import { fromBacteriaSnapshotsState, toBacteriaSnapshotsState } from '../../../models/BacteriaSnapshotsState';
import {
    bacteriaStore,
    getBacteriaState,
    setBacteriaSnapshotValues,
    setBacteriaUiLevel,
    updateBacteriaMeters,
} from '../../../stores/bacteriaStore';
import { applyBacteriaMorphWithAudio } from '../../../useCases/bacteriaParamBridge/applyBacteriaMorph';
import { captureBacteriaSnapshot } from '../../../useCases/bacteriaParamBridge/captureBacteriaSnapshot';
import { paramBatcher } from '../../../useCases/bacteriaParamBridge/helpers';
import { selectBacteriaFactoryPreset } from '../../../useCases/bacteriaParamBridge/selectBacteriaFactoryPreset';
import { setBacteriaBandParamWithAudio } from '../../../useCases/bacteriaParamBridge/setBacteriaBandParamWithAudio';
import { setBacteriaParamWithAudio } from '../../../useCases/bacteriaParamBridge/setBacteriaParamWithAudio';
import { bacteriaParameterPersistencePort } from '../../../useCases/bacteriaParameterPersistencePort';
import { getBacteriaHandlers } from '../../../useCases/getBacteriaHandlers';
import { hydrateBacteriaPatchFromProject } from '../../../useCases/hydrateBacteriaPatchFromProject';
import { initBacteriaModAssignmentsPersistence } from '../../../useCases/initBacteriaModAssignmentsPersistence';
import { resetBacteriaForProject } from '../../../useCases/resetBacteriaForProject';
import { BacteriaPanel } from '../BacteriaPanel';

/** Renders, then opens the tab that holds the morph pad and its snapshot keys on every panel. */
function renderOnMotion(panels: Parameters<typeof render>[0]): ReturnType<typeof render> {
    const view = render(panels);
    for (const motion of view.getAllByRole('tab', { name: 'Motion' })) {
        fireEvent.click(motion);
    }
    return view;
}

const TRACK = 'guitar';
const DEVICE = 'bacteria-guitar';
const SENTINEL = 'bacteria-sentinel';
const BITCRUSH = 'bac-bitcrush-cascade';
const ROWS: BacteriaModAssignment[] = [{ sourceId: 'macro1', targetParam: 'band0_gain', amount: 0.4, bipolar: false }];
const CORNERS = ['A', 'B', 'C', 'D'] as const;

const scalar = vi.fn<(trackId: string, deviceId: string, key: string, value: number) => void>();
const persistSpy = vi.fn(persistBridgedDeviceParameter);
let stopPersistence: () => void = () => undefined;
let rafCallbacks: FrameRequestCallback[] = [];
let indexedDb: ReturnType<typeof installTransactionalIndexedDb> | null = null;

function flushRaf(): void {
    const pending = rafCallbacks.splice(0);
    for (const callback of pending) {
        callback(0);
    }
}

function watchAudioEngine(): void {
    const wire = vi.spyOn(readAudioEngine(), 'setUseCaseDeviceCollaborators');
    initEngineDeviceCollaborators();
    const collaborators = wire.mock.calls[0]?.[0];
    if (!collaborators) {
        throw new Error('Expected the AudioEngine parameter receipt wiring');
    }
    vi.spyOn(readAudioEngine(), 'updateDeviceParam').mockImplementation((trackId, deviceId, key, value) => {
        const complete = collaborators.captureParameterWriteReceipt(trackId, deviceId, key).begin();
        scalar(trackId, deviceId, key, value);
        complete();
    });
}

function device(id: string, parameterValues: Device['parameterValues'], deviceState?: Device['deviceState']): Device {
    if (deviceState === undefined) {
        return { id, type: 'bacteria', name: 'Bacteria', bypassed: false, parameterValues };
    }
    return { id, type: 'bacteria', name: 'Bacteria', bypassed: false, parameterValues, deviceState };
}

function seedBacteriaTrack(devices: Device[]): void {
    const owner = createTrack({ id: TRACK, name: 'Guitar', kind: 'audio' });
    trackStore.set({
        tracks: [{ ...owner, devices }],
        selectedTrackId: TRACK,
        ghostClips: [],
    });
    automergeStorage.flushAutomergeStorageWrites();
}

function rawDevice(id = DEVICE): Device {
    automergeStorage.flushAutomergeStorageWrites();
    const root = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root');
    const value = root?.tracks.tracks.flatMap((track) => track.devices).find((candidate) => candidate.id === id);
    if (!value) {
        throw new Error(`Expected Bacteria device ${id} in the CRDT root`);
    }
    return structuredClone(value);
}

function expectCapturePopulated(container: HTMLElement, corner: (typeof CORNERS)[number]): void {
    const button = within(container).getByRole('button', { name: `Capture snapshot ${corner}` });
    expect(button).toHaveAttribute('aria-description', 'Populated; capturing overwrites the stored snapshot');
    expect(button).toHaveClass('text-[var(--color-accent-mint)]');
}

function expectCaptureUnpopulated(container: HTMLElement, corner: (typeof CORNERS)[number]): void {
    const button = within(container).getByRole('button', { name: `Capture snapshot ${corner}` });
    expect(button).not.toHaveAttribute('aria-description');
    expect(button).not.toHaveClass('text-[var(--color-accent-mint)]');
}

async function ignoreCommittedRuntimeError(action: () => Promise<unknown>): Promise<void> {
    try {
        await action();
    } catch (error) {
        if (!isAppActionCommittedError(error)) {
            throw error;
        }
    }
}

describe('Bacteria snapshot persistence round-trip', () => {
    beforeEach(async () => {
        vi.clearAllMocks();
        stopPersistence = () => undefined;
        fillActionDispatchRegisteredPorts();
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        setNotificationEventBus(
            createEventBus<{ 'ui.notify': NotifyPayload; 'ui.confirm': ConfirmPayload; 'ui.prompt': PromptPayload }>()
        );
        setArrangementEventBus({ emit: () => Promise.resolve() });

        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        rafCallbacks = [];
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
            rafCallbacks.push(callback);
            return rafCallbacks.length;
        });
        vi.stubGlobal('cancelAnimationFrame', vi.fn());
        indexedDb = installTransactionalIndexedDb();

        automergeStorage.configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Bacteria snapshot round-trip');
        registerCrdtStorageRuntime();
        registerProjectLifecycle();
        registerSupportingServicePorts();
        registerProjectSlotProjections();
        registerDeviceEnginePorts();
        fillAudioEngineToken();
        readAudioEngine().resetGraph();
        watchAudioEngine();
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        bacteriaParameterPersistencePort.configure(persistSpy);

        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getBacteriaHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();

        expect(await newProject('Bacteria Snapshot Round Trip')).toBe(true);
        resetBacteriaForProject();

        const chunk = toBacteriaModAssignmentsState(ROWS);
        seedBacteriaTrack([
            device(
                DEVICE,
                { mix: 0.5, band0_drive: 25, band0_filterCutoff: 8000 },
                {
                    ...chunk,
                    data: { ...chunk.data, exportMetadata: { label: 'Guitar' } },
                }
            ),
            device(SENTINEL, { mix: 0.42 }),
        ]);
        stopPersistence = initBacteriaModAssignmentsPersistence();
    });

    afterEach(async () => {
        cleanup();
        paramBatcher.cancelAll();
        stopPersistence();
        stopPersistence = () => undefined;
        readAudioEngine().setUseCaseDeviceCollaborators(null);
        readAudioEngine().resetGraph();
        vi.restoreAllMocks();
        clearHandlerRegistry();
        clearUndoHistory();
        resetActionReplayAuthority();
        resetBacteriaForProject();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        automergeStorage.configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        await indexedDb?.dispose();
        indexedDb = null;
        vi.unstubAllGlobals();
    });

    it('persists all four captured morph snapshots through JSON export/import and drives fresh XY interpolation', async () => {
        const { container } = renderOnMotion(<BacteriaPanel deviceId={DEVICE} />);

        const cornerStates = [
            { corner: 'A', mix: 0.1, drive: 10, cutoff: 1000 },
            { corner: 'B', mix: 0.9, drive: 80, cutoff: 4000 },
            { corner: 'C', mix: 0.3, drive: 40, cutoff: 12000 },
            { corner: 'D', mix: 0.7, drive: 95, cutoff: 18000 },
        ] as const;

        for (const state of cornerStates) {
            act(() => {
                setBacteriaParamWithAudio(DEVICE, 'mix', state.mix);
                setBacteriaBandParamWithAudio(DEVICE, 0, 'drive', state.drive);
                setBacteriaBandParamWithAudio(DEVICE, 0, 'filterCutoff', state.cutoff);
                flushRaf();
            });
            fireEvent.click(screen.getByRole('button', { name: `Capture snapshot ${state.corner}` }));
        }

        for (const corner of CORNERS) {
            expectCapturePopulated(container, corner);
        }

        await waitFor(() => {
            expect(rawDevice(DEVICE).deviceState?.data).toMatchObject({
                modAssignments: ROWS,
                exportMetadata: { label: 'Guitar' },
                snapshots: cornerStates.map((state) => ({
                    id: state.corner,
                    name: state.corner,
                    paramValues: expect.objectContaining({
                        mix: state.mix,
                        band0_drive: state.drive,
                        band0_filterCutoff: state.cutoff,
                    }),
                })),
            });
        });

        const built = await buildProjectData({ includeAudioBuffers: false });
        if (!built) {
            throw new Error('Expected built project data');
        }
        const serialized = JSON.stringify(built.data);
        const parsed: unknown = JSON.parse(serialized);

        cleanup();
        expect(await applyImportedProjectData({ data: parsed, outgoingProject: 'discard' })).toBe(true);
        expect(bacteriaStore.value).toEqual({});

        scalar.mockClear();
        persistSpy.mockClear();

        renderOnMotion(
            <>
                <div data-testid="panel-device">
                    <BacteriaPanel deviceId={DEVICE} />
                </div>
                <div data-testid="panel-sentinel">
                    <BacteriaPanel deviceId={SENTINEL} />
                </div>
            </>
        );

        const devicePanel = screen.getByTestId('panel-device');
        const sentinelPanel = screen.getByTestId('panel-sentinel');

        for (const corner of CORNERS) {
            expectCapturePopulated(devicePanel, corner);
            expectCaptureUnpopulated(sentinelPanel, corner);
        }

        const morphPad = devicePanel.querySelector<HTMLElement>('.cursor-crosshair');
        expect(morphPad).not.toBeNull();
        morphPad!.getBoundingClientRect = () => ({
            left: 0,
            top: 0,
            width: 200,
            height: 200,
            right: 200,
            bottom: 200,
            x: 0,
            y: 0,
            toJSON: () => ({}),
        });

        // (clientX=40, clientY=80) on 200x200 => x=0.2, y=0.6
        // Bilinear weights: A=0.32, B=0.08, C=0.48, D=0.12
        fireEvent.pointerDown(morphPad!, { clientX: 40, clientY: 80, pointerId: 1 });
        act(() => {
            flushRaf();
        });

        const expectedMix = 0.332;
        const expectedDrive = 40.2;
        const expectedCutoff = 8560;

        const mixCall = scalar.mock.calls.find(([t, d, key]) => t === TRACK && d === DEVICE && key === 'mix');
        const driveCall = scalar.mock.calls.find(([t, d, key]) => t === TRACK && d === DEVICE && key === 'band0_drive');
        const cutoffCall = scalar.mock.calls.find(
            ([t, d, key]) => t === TRACK && d === DEVICE && key === 'band0_filterCutoff'
        );

        expect(mixCall?.[3]).toBeCloseTo(expectedMix, 6);
        expect(driveCall?.[3]).toBeCloseTo(expectedDrive, 6);
        expect(cutoffCall?.[3]).toBeCloseTo(expectedCutoff, 6);

        const persistedMix = persistSpy.mock.calls.find(([d, key]) => d === DEVICE && key === 'mix');
        const persistedDrive = persistSpy.mock.calls.find(([d, key]) => d === DEVICE && key === 'band0_drive');
        const persistedCutoff = persistSpy.mock.calls.find(([d, key]) => d === DEVICE && key === 'band0_filterCutoff');

        expect(persistedMix?.[2]).toBeCloseTo(expectedMix, 6);
        expect(persistedDrive?.[2]).toBeCloseTo(expectedDrive, 6);
        expect(persistedCutoff?.[2]).toBeCloseTo(expectedCutoff, 6);
        expect(scalar).not.toHaveBeenCalledWith(TRACK, SENTINEL, expect.any(String), expect.any(Number));
    });

    it('leaves default empty corners when importing a legacy device with absent snapshots or deviceState', async () => {
        seedBacteriaTrack([device(DEVICE, { mix: 0.65 }), device(SENTINEL, { mix: 0.42 })]);
        const built = await buildProjectData({ includeAudioBuffers: false });
        if (!built) {
            throw new Error('Expected built project data');
        }
        const serialized = JSON.stringify(built.data);
        const parsed: unknown = JSON.parse(serialized);

        expect(await applyImportedProjectData({ data: parsed, outgoingProject: 'discard' })).toBe(true);
        const { container } = renderOnMotion(<BacteriaPanel deviceId={DEVICE} />);

        for (const corner of CORNERS) {
            expectCaptureUnpopulated(container, corner);
        }
        expect(getBacteriaState(DEVICE).patch.mix).toBe(0.65);
        expect(getBacteriaState(DEVICE).patch.snapshots).toEqual([
            { id: 'A', name: 'A', paramValues: {} },
            { id: 'B', name: 'B', paramValues: {} },
            { id: 'C', name: 'C', paramValues: {} },
            { id: 'D', name: 'D', paramValues: {} },
        ]);
    });

    it('preserves captured snapshots in CRDT deviceState and store across factory preset, Undo, and Redo', async () => {
        const { container } = renderOnMotion(<BacteriaPanel deviceId={DEVICE} />);

        act(() => {
            setBacteriaParamWithAudio(DEVICE, 'mix', 0.22);
            setBacteriaBandParamWithAudio(DEVICE, 0, 'drive', 64);
            flushRaf();
        });
        fireEvent.click(screen.getByRole('button', { name: 'Capture snapshot A' }));
        expectCapturePopulated(container, 'A');

        await waitFor(() => {
            expect(rawDevice(DEVICE).deviceState?.data.snapshots).toBeDefined();
        });
        const capturedSnapshots = structuredClone(getBacteriaState(DEVICE).patch.snapshots);
        expect(capturedSnapshots[0]?.paramValues).toMatchObject({ mix: 0.22, band0_drive: 64 });

        await act(async () => {
            await selectBacteriaFactoryPreset(DEVICE, BITCRUSH);
        });
        expect(undoStore.value?.past.length).toBeGreaterThanOrEqual(1);
        expect(rawDevice(DEVICE).deviceState?.data.snapshots).toEqual(capturedSnapshots);
        expect(rawDevice(DEVICE).deviceState?.data.exportMetadata).toEqual({ label: 'Guitar' });
        expect(getBacteriaState(DEVICE).patch.snapshots).toEqual(capturedSnapshots);
        expectCapturePopulated(container, 'A');

        await act(undo);
        expect(rawDevice(DEVICE).deviceState?.data.snapshots).toEqual(capturedSnapshots);
        expect(getBacteriaState(DEVICE).patch.snapshots).toEqual(capturedSnapshots);
        expectCapturePopulated(container, 'A');

        await act(redo);
        expect(rawDevice(DEVICE).deviceState?.data.snapshots).toEqual(capturedSnapshots);
        expect(getBacteriaState(DEVICE).patch.snapshots).toEqual(capturedSnapshots);
        expectCapturePopulated(container, 'A');
    });

    it('preserves a later snapshot capture across factory preset Undo and Redo', async () => {
        const { container } = renderOnMotion(<BacteriaPanel deviceId={DEVICE} />);

        await act(async () => {
            await selectBacteriaFactoryPreset(DEVICE, BITCRUSH);
        });
        expect(getBacteriaState(DEVICE).patch.name).toBe('Bitcrush Cascade');
        expect(getBacteriaState(DEVICE).patch.bandCount).toBe(3);
        fireEvent.click(screen.getByRole('button', { name: 'Capture snapshot A' }));
        expectCapturePopulated(container, 'A');

        await waitFor(() => {
            expect(rawDevice(DEVICE).deviceState?.data.snapshots).toBeDefined();
        });
        const capturedSnapshots = structuredClone(getBacteriaState(DEVICE).patch.snapshots);
        expect(capturedSnapshots[0]?.paramValues).toMatchObject({ mix: 1, bandCount: 3 });

        await act(() => ignoreCommittedRuntimeError(undo));
        expect(getBacteriaState(DEVICE).patch.name).toBe('Init');
        expect(getBacteriaState(DEVICE).patch.mix).toBe(0.5);
        expect(getBacteriaState(DEVICE).patch.bandCount).toBe(1);
        expect(getBacteriaState(DEVICE).patch.crossoverFreq1).toBe(200);
        expect(getBacteriaState(DEVICE).patch.modAssignments).toEqual(ROWS);
        expect(rawDevice(DEVICE).deviceState?.data.modAssignments).toEqual(ROWS);
        expect(rawDevice(DEVICE).deviceState?.data.exportMetadata).toEqual({ label: 'Guitar' });
        expect(rawDevice(DEVICE).deviceState?.data.snapshots).toEqual(capturedSnapshots);
        expect(getBacteriaState(DEVICE).patch.snapshots).toEqual(capturedSnapshots);
        expectCapturePopulated(container, 'A');

        await act(() => ignoreCommittedRuntimeError(redo));
        expect(getBacteriaState(DEVICE).patch.name).toBe('Bitcrush Cascade');
        expect(getBacteriaState(DEVICE).patch.bandCount).toBe(3);
        expect(getBacteriaState(DEVICE).patch.modAssignments).toEqual([]);
        expect(rawDevice(DEVICE).deviceState?.data.modAssignments).toEqual([]);
        expect(rawDevice(DEVICE).deviceState?.data.exportMetadata).toEqual({ label: 'Guitar' });
        expect(rawDevice(DEVICE).deviceState?.data.snapshots).toEqual(capturedSnapshots);
        expect(getBacteriaState(DEVICE).patch.snapshots).toEqual(capturedSnapshots);
        expectCapturePopulated(container, 'A');
    });

    it('applies a legacy six-key factory patch only to modAssignments and keeps its snapshot and export siblings', async () => {
        const savedSnapshots: BacteriaSnapshot[] = [
            { id: 'A', name: 'A', paramValues: { mix: 0.2 } },
            { id: 'B', name: 'B', paramValues: { mix: 0.4 } },
            { id: 'C', name: 'C', paramValues: { mix: 0.6 } },
            { id: 'D', name: 'D', paramValues: { mix: 0.8 } },
        ];
        const modAssignmentsState = toBacteriaModAssignmentsState(ROWS);
        seedBacteriaTrack([
            device(
                DEVICE,
                { mix: 0.5, band0_drive: 25, band0_filterCutoff: 8000 },
                {
                    version: 1,
                    data: {
                        ...modAssignmentsState.data,
                        ...toBacteriaSnapshotsState(savedSnapshots).data,
                        exportMetadata: { label: 'Guitar' },
                    },
                }
            ),
            device(SENTINEL, { mix: 0.42 }),
        ]);

        const replacement: BacteriaModAssignment[] = [
            { sourceId: 'lfo1', targetParam: 'mix', amount: -0.3, bipolar: true },
        ];
        const legacyPayload = {
            trackId: TRACK,
            deviceId: DEVICE,
            deviceIds: [DEVICE, SENTINEL],
            label: 'Load Bitcrush Cascade',
            before: { name: 'Init', deviceState: modAssignmentsState, parameterValues: { mix: 0.5 } },
            after: {
                name: 'Bitcrush Cascade',
                deviceState: toBacteriaModAssignmentsState(replacement),
                parameterValues: { mix: 0.75 },
            },
        };
        expect(Object.keys(legacyPayload)).toHaveLength(6);

        await executeAppAction({ type: 'setBacteriaFactoryPatch', payload: legacyPayload });

        const written = rawDevice(DEVICE);
        expect(written.deviceState?.data).toEqual({
            modAssignments: replacement,
            snapshots: savedSnapshots,
            exportMetadata: { label: 'Guitar' },
        });
        expect(written.parameterValues).toEqual({ mix: 0.75, band0_drive: 25, band0_filterCutoff: 8000 });
    });

    it('returns the store to default corners when a redone addDevice has no snapshots chunk', async () => {
        const ADDED_DEVICE = 'bacteria-added';
        await act(async () => {
            await ignoreCommittedRuntimeError(() =>
                executeAppAction({
                    type: 'addDevice',
                    payload: { trackId: TRACK, deviceType: 'bacteria', deviceId: ADDED_DEVICE },
                })
            );
        });

        const { container } = renderOnMotion(<BacteriaPanel deviceId={ADDED_DEVICE} />);
        act(() => {
            setBacteriaParamWithAudio(ADDED_DEVICE, 'mix', 0.22);
            flushRaf();
        });
        fireEvent.click(screen.getByRole('button', { name: 'Capture snapshot A' }));
        expectCapturePopulated(container, 'A');
        expect(getBacteriaState(ADDED_DEVICE).patch.snapshots[0]?.paramValues).toMatchObject({ mix: 0.22 });

        await waitFor(() => {
            expect(rawDevice(ADDED_DEVICE).deviceState?.data.snapshots).toBeDefined();
        });

        await act(() => ignoreCommittedRuntimeError(undo));
        expect(
            trackStore.value?.tracks.some((track) => track.devices.some((device) => device.id === ADDED_DEVICE))
        ).toBe(false);
        await act(() => ignoreCommittedRuntimeError(redo));

        expect(rawDevice(ADDED_DEVICE).deviceState?.data.snapshots).toBeUndefined();
        expect(getBacteriaState(ADDED_DEVICE).patch.snapshots).toEqual(DEFAULT_PATCH.snapshots);
        expectCaptureUnpopulated(container, 'A');
    });

    it('captures current project parameter values on first sight without a mounted panel or prior param edits', async () => {
        seedBacteriaTrack([device(DEVICE, { mix: 0.35 }), device(SENTINEL, { mix: 0.42 })]);
        expect(bacteriaStore.value).toEqual({});

        captureBacteriaSnapshot(DEVICE, 0);

        await waitFor(() => {
            expect(rawDevice(DEVICE).deviceState?.data.snapshots).toEqual([
                expect.objectContaining({
                    id: 'A',
                    name: 'A',
                    paramValues: expect.objectContaining({ mix: 0.35 }),
                }),
                { id: 'B', name: 'B', paramValues: {} },
                { id: 'C', name: 'C', paramValues: {} },
                { id: 'D', name: 'D', paramValues: {} },
            ]);
        });
    });

    it('captures and round-trips a fresh default-parameter device snapshot without a mounted panel or prior edits', async () => {
        seedBacteriaTrack([device(DEVICE, {}), device(SENTINEL, { mix: 0.42 })]);
        expect(bacteriaStore.value).toEqual({});
        expect(rawDevice(DEVICE).deviceState).toBeUndefined();

        captureBacteriaSnapshot(DEVICE, 0);

        await waitFor(() => {
            expect(rawDevice(DEVICE).deviceState?.data.snapshots).toEqual([
                expect.objectContaining({
                    id: 'A',
                    name: 'A',
                    paramValues: expect.objectContaining({ mix: 1 }),
                }),
                { id: 'B', name: 'B', paramValues: {} },
                { id: 'C', name: 'C', paramValues: {} },
                { id: 'D', name: 'D', paramValues: {} },
            ]);
        });

        const built = await buildProjectData({ includeAudioBuffers: false });
        if (!built) {
            throw new Error('Expected built project data');
        }
        const serialized = JSON.stringify(built.data);
        const parsed: unknown = JSON.parse(serialized);

        expect(await applyImportedProjectData({ data: parsed, outgoingProject: 'discard' })).toBe(true);
        expect(bacteriaStore.value).toEqual({});

        const { container } = renderOnMotion(<BacteriaPanel deviceId={DEVICE} />);
        expectCapturePopulated(container, 'A');
        expectCaptureUnpopulated(container, 'B');
        expectCaptureUnpopulated(container, 'C');
        expectCaptureUnpopulated(container, 'D');
        expect(getBacteriaState(DEVICE).patch.snapshots[0]?.paramValues).toMatchObject({ mix: 1 });

        act(() => {
            setBacteriaParamWithAudio(DEVICE, 'mix', 0);
            flushRaf();
        });
        for (const corner of ['B', 'C', 'D'] as const) {
            fireEvent.click(within(container).getByRole('button', { name: `Capture snapshot ${corner}` }));
        }

        scalar.mockClear();
        act(() => {
            applyBacteriaMorphWithAudio(DEVICE, 0.5, 0.5);
            flushRaf();
        });

        const mixCall = scalar.mock.calls.find(([t, d, key]) => t === TRACK && d === DEVICE && key === 'mix');
        expect(mixCall?.[3]).toBeCloseTo(0.25, 6);
    });

    it('hydrates saved snapshots before morphing when pre-mount meters and UI level populated bacteriaStore first', () => {
        const savedSnapshots: BacteriaSnapshot[] = [
            { id: 'A', name: 'A', paramValues: { mix: 0.2, band0_drive: 10 } },
            { id: 'B', name: 'B', paramValues: { mix: 0.8, band0_drive: 90 } },
            { id: 'C', name: 'C', paramValues: { mix: 0.4, band0_drive: 20 } },
            { id: 'D', name: 'D', paramValues: { mix: 0.8, band0_drive: 80 } },
        ];
        seedBacteriaTrack([
            device(DEVICE, { mix: 0.5, band0_drive: 25 }, toBacteriaSnapshotsState(savedSnapshots)),
            device(SENTINEL, { mix: 0.42 }),
        ]);
        expect(bacteriaStore.value).toEqual({});

        updateBacteriaMeters(DEVICE, -18, -18);
        setBacteriaUiLevel(DEVICE, 2);
        expect(DEVICE in (bacteriaStore.value ?? {})).toBe(true);

        scalar.mockClear();
        persistSpy.mockClear();

        applyBacteriaMorphWithAudio(DEVICE, 0.5, 0.5);
        flushRaf();

        const mixCall = scalar.mock.calls.find(([t, d, key]) => t === TRACK && d === DEVICE && key === 'mix');
        const driveCall = scalar.mock.calls.find(([t, d, key]) => t === TRACK && d === DEVICE && key === 'band0_drive');
        expect(mixCall?.[3]).toBeCloseTo(0.55, 6);
        expect(driveCall?.[3]).toBeCloseTo(50, 6);

        const persistedMix = persistSpy.mock.calls.find(([d, key]) => d === DEVICE && key === 'mix');
        const persistedDrive = persistSpy.mock.calls.find(([d, key]) => d === DEVICE && key === 'band0_drive');
        expect(persistedMix?.[2]).toBeCloseTo(0.55, 6);
        expect(persistedDrive?.[2]).toBeCloseTo(50, 6);
    });

    it('projects external deviceState snapshot updates into a mounted panel even when parameterValues keeps the same reference', () => {
        seedBacteriaTrack([device(DEVICE, { mix: 0.5, band0_drive: 25 }), device(SENTINEL, { mix: 0.42 })]);

        const { container } = renderOnMotion(<BacteriaPanel deviceId={DEVICE} />);
        expectCaptureUnpopulated(container, 'A');

        const savedSnapshots: BacteriaSnapshot[] = [
            { id: 'A', name: 'A', paramValues: { mix: 0.15, band0_drive: 12 } },
            { id: 'B', name: 'B', paramValues: { mix: 0.85, band0_drive: 88 } },
            { id: 'C', name: 'C', paramValues: { mix: 0.35, band0_drive: 42 } },
            { id: 'D', name: 'D', paramValues: { mix: 0.75, band0_drive: 95 } },
        ];
        const currentState = trackStore.value;
        const ownerTrack = currentState?.tracks[0];
        const currentDevice = ownerTrack?.devices.find((candidate) => candidate.id === DEVICE);
        if (!currentState || !ownerTrack || !currentDevice) {
            throw new Error('Expected seeded Bacteria device in trackStore');
        }
        const unchangedParameterValues = currentDevice.parameterValues;

        act(() => {
            trackStore.set({
                ...currentState,
                tracks: [
                    {
                        ...ownerTrack,
                        devices: ownerTrack.devices.map((candidate) => {
                            if (candidate.id !== DEVICE) {
                                return candidate;
                            }
                            return {
                                ...candidate,
                                parameterValues: unchangedParameterValues,
                                deviceState: toBacteriaSnapshotsState(savedSnapshots),
                            };
                        }),
                    },
                ],
            });
        });

        expectCapturePopulated(container, 'A');
        expect(getBacteriaState(DEVICE).patch.snapshots).toEqual(savedSnapshots);
    });

    it('hydrates saved snapshots before capturing corner A when pre-mount UI level populated bacteriaStore first', async () => {
        const savedSnapshots: BacteriaSnapshot[] = [
            { id: 'A', name: 'A', paramValues: { mix: 0.1, band0_drive: 5 } },
            { id: 'B', name: 'B', paramValues: { mix: 0.9, band0_drive: 90 } },
            { id: 'C', name: 'C', paramValues: { mix: 0.3, band0_drive: 30 } },
            { id: 'D', name: 'D', paramValues: { mix: 0.7, band0_drive: 70 } },
        ];
        seedBacteriaTrack([
            device(DEVICE, { mix: 0.42, band0_drive: 33 }, toBacteriaSnapshotsState(savedSnapshots)),
            device(SENTINEL, { mix: 0.42 }),
        ]);
        expect(bacteriaStore.value).toEqual({});

        setBacteriaUiLevel(DEVICE, 2);
        expect(DEVICE in (bacteriaStore.value ?? {})).toBe(true);

        captureBacteriaSnapshot(DEVICE, 0);

        await waitFor(() => {
            expect(rawDevice(DEVICE).deviceState?.data.snapshots).toEqual([
                expect.objectContaining({
                    id: 'A',
                    name: 'A',
                    paramValues: expect.objectContaining({ mix: 0.42, band0_drive: 33 }),
                }),
                savedSnapshots[1],
                savedSnapshots[2],
                savedSnapshots[3],
            ]);
        });
    });

    it.each(['capture-first', 'preset-first'] as const)(
        'applies Bitcrush Cascade when a snapshot capture races the factory preset (%s)',
        async (order) => {
            renderOnMotion(<BacteriaPanel deviceId={DEVICE} />);

            await act(async () => {
                if (order === 'capture-first') {
                    captureBacteriaSnapshot(DEVICE, 0);
                    await selectBacteriaFactoryPreset(DEVICE, BITCRUSH);
                } else {
                    const selection = selectBacteriaFactoryPreset(DEVICE, BITCRUSH);
                    captureBacteriaSnapshot(DEVICE, 0);
                    await selection;
                }
            });

            expect(getBacteriaState(DEVICE).patch.name).toBe('Bitcrush Cascade');
            await waitFor(() => {
                expect(fromBacteriaSnapshotsState(rawDevice(DEVICE).deviceState)?.[0]?.paramValues.mix).toBeCloseTo(
                    0.5,
                    6
                );
            });
        }
    );

    it('advances the hydrated baseline for a snapshot commit that lands after the panel unmounted', async () => {
        const view = renderOnMotion(<BacteriaPanel deviceId={DEVICE} />);
        view.unmount();
        act(() => {
            setBacteriaParamWithAudio(DEVICE, 'mix', 0.25);
            flushRaf();
        });
        act(() => {
            captureBacteriaSnapshot(DEVICE, 0);
        });
        await waitFor(() => {
            expect(fromBacteriaSnapshotsState(rawDevice(DEVICE).deviceState)?.[0]?.paramValues.mix).toBeCloseTo(
                0.25,
                6
            );
        });

        await act(async () => {
            await executeAppAction({
                type: 'setDeviceState',
                payload: { deviceId: DEVICE, state: { version: 1, data: {} } },
            });
        });
        act(() => {
            hydrateBacteriaPatchFromProject(DEVICE);
        });

        expect(getBacteriaState(DEVICE).patch.snapshots).toEqual(DEFAULT_PATCH.snapshots);
    });

    it('eventually persists a snapshot after concurrent deviceState writes exhaust the retry burst and stop', async () => {
        let writes = 0;
        const waitSpy = vi
            .spyOn(automergeStorage, 'waitForAutomergeSnapshotTransaction')
            .mockImplementation(async () => {
                if (writes >= 5) {
                    return;
                }
                writes += 1;
                const current = trackStore.value;
                if (!current) {
                    throw new Error('Expected a loaded track store');
                }
                const tracks = structuredClone(current.tracks);
                const target = tracks[0]?.devices.find(({ id }) => id === DEVICE);
                if (!target) {
                    throw new Error('Expected Bacteria device in trackStore');
                }
                target.deviceState = { version: 1, data: { exportMetadata: { label: `Writer-${writes}` } } };
                trackStore.set({ ...current, tracks });
            });

        try {
            act(() => {
                hydrateBacteriaPatchFromProject(DEVICE);
            });
            act(() => {
                setBacteriaSnapshotValues(DEVICE, 0, { mix: 0.55 });
            });
            await waitFor(() => {
                expect(rawDevice(DEVICE).deviceState?.data.snapshots).toEqual(
                    DEFAULT_PATCH.snapshots.map((snapshot, index) =>
                        index === 0 ? { ...snapshot, paramValues: { mix: 0.55 } } : snapshot
                    )
                );
            });
            expect(writes).toBe(5);
            expect(rawDevice(DEVICE).deviceState?.data.exportMetadata).toEqual({ label: 'Writer-5' });
        } finally {
            waitSpy.mockRestore();
        }
    });

    it('keeps an externally changed corner when capturing another corner with no panel mounted', async () => {
        const saved: BacteriaSnapshot[] = [
            { id: 'A', name: 'A', paramValues: { mix: 0.2 } },
            { id: 'B', name: 'B', paramValues: { mix: 0.4 } },
            { id: 'C', name: 'C', paramValues: { mix: 0.6 } },
            { id: 'D', name: 'D', paramValues: { mix: 0.8 } },
        ];
        const chunk = toBacteriaModAssignmentsState(ROWS);
        seedBacteriaTrack([
            device(
                DEVICE,
                { mix: 0.5, band0_drive: 25, band0_filterCutoff: 8000 },
                {
                    version: 1,
                    data: {
                        ...chunk.data,
                        ...toBacteriaSnapshotsState(saved).data,
                        exportMetadata: { label: 'Guitar' },
                    },
                }
            ),
            device(SENTINEL, { mix: 0.42 }),
        ]);

        const view = renderOnMotion(<BacteriaPanel deviceId={DEVICE} />);
        await waitFor(() => expect(bacteriaStore.value?.[DEVICE]?.patch.snapshots).toEqual(saved));
        view.unmount();

        const externallyChanged = saved.map((snapshot, index) =>
            index === 0 ? { ...snapshot, paramValues: { mix: 0.99 } } : snapshot
        );
        await act(async () => {
            await executeAppAction({
                type: 'setDeviceState',
                payload: {
                    deviceId: DEVICE,
                    state: {
                        version: 1,
                        data: {
                            ...chunk.data,
                            ...toBacteriaSnapshotsState(externallyChanged).data,
                            exportMetadata: { label: 'Guitar' },
                        },
                    },
                },
            });
        });

        act(() => {
            captureBacteriaSnapshot(DEVICE, 1);
        });

        await waitFor(() => {
            expect(fromBacteriaSnapshotsState(rawDevice(DEVICE).deviceState)?.[1]?.paramValues).toMatchObject({
                mix: 0.5,
            });
        });

        expect(fromBacteriaSnapshotsState(rawDevice(DEVICE).deviceState)?.[0]?.paramValues).toEqual({ mix: 0.99 });
    });

    it('writes morph scalars from an externally changed corner with no panel mounted', async () => {
        const saved: BacteriaSnapshot[] = [
            { id: 'A', name: 'A', paramValues: { mix: 0.2, band0_drive: 10 } },
            { id: 'B', name: 'B', paramValues: { mix: 0.8, band0_drive: 90 } },
            { id: 'C', name: 'C', paramValues: { mix: 0.4, band0_drive: 20 } },
            { id: 'D', name: 'D', paramValues: { mix: 0.8, band0_drive: 80 } },
        ];
        seedBacteriaTrack([
            device(DEVICE, { mix: 0.5, band0_drive: 25 }, toBacteriaSnapshotsState(saved)),
            device(SENTINEL, { mix: 0.42 }),
        ]);

        const view = renderOnMotion(<BacteriaPanel deviceId={DEVICE} />);
        await waitFor(() => expect(bacteriaStore.value?.[DEVICE]?.patch.snapshots).toEqual(saved));
        view.unmount();

        const externallyChanged = saved.map((snapshot, index) =>
            index === 0 ? { ...snapshot, paramValues: { mix: 0.95, band0_drive: 70 } } : snapshot
        );
        await act(async () => {
            await executeAppAction({
                type: 'setDeviceState',
                payload: {
                    deviceId: DEVICE,
                    state: { version: 1, data: toBacteriaSnapshotsState(externallyChanged).data },
                },
            });
        });

        scalar.mockClear();
        persistSpy.mockClear();
        act(() => {
            applyBacteriaMorphWithAudio(DEVICE, 0, 0);
            flushRaf();
        });

        const mixCall = scalar.mock.calls.find(([t, d, key]) => t === TRACK && d === DEVICE && key === 'mix');
        const driveCall = scalar.mock.calls.find(([t, d, key]) => t === TRACK && d === DEVICE && key === 'band0_drive');
        expect(mixCall?.[3]).toBeCloseTo(0.95, 6);
        expect(driveCall?.[3]).toBeCloseTo(70, 6);

        const persistedMix = persistSpy.mock.calls.find(([d, key]) => d === DEVICE && key === 'mix');
        const persistedDrive = persistSpy.mock.calls.find(([d, key]) => d === DEVICE && key === 'band0_drive');
        expect(persistedMix?.[2]).toBeCloseTo(0.95, 6);
        expect(persistedDrive?.[2]).toBeCloseTo(70, 6);
    });
});
