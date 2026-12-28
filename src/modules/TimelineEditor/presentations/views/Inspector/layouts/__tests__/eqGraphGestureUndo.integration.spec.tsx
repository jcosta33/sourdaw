import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { useStore } from '#/infra/store/useStore';
import { installTransactionalIndexedDb } from '#/infra/testing/installTransactionalIndexedDb';
import { type Device, type Track, trackStore } from '#/modules/Arrangement/stores';
import { beginDeviceParameterPreview, createTrack, getPluginById } from '#/modules/Arrangement/useCases';
import {
    captureDeviceParameterRuntimeWriteAuthority,
    initEngineDeviceCollaborators,
    readAudioEngine,
    updateDeviceParam,
} from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { setAutomationRecordingDependencies, stopAutomationRecording } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, macroStore, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeUserAppAction,
    reconcileSessionUndoForProject,
    redo,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    stampSessionUndoWitness,
    undo,
} from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    captureDurableDocumentWitness,
    captureProjectRootIdentity,
    clearActionHistory,
    compactProject,
    createCrdtDoc,
    getCrdtDoc,
    hasCrdtDoc,
    loadCrdtProject,
    markActionHistoryEntryReverted,
    persistCrdtProject,
    projectCrdtToStores,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    sessionUndoWitnessStampPort,
    settlePendingProjectWritesAndCaptureRevision,
    transactSnapshot,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import { defaultTransportState, setGestureClockSource, transportStore } from '#/modules/Transport/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { useDeviceParameterGroupGesture } from '../../../../hooks/useDeviceParameterGroupGesture';
import { resolveDeviceLayout } from '../../deviceLayoutRegistry';

import '../EQLayout';

let recordingContext: AudioContext;

function getRecordingContext(): AudioContext {
    return recordingContext;
}

function getNoCompensationDelay(): number {
    return 0;
}

function requireRegisteredLayout(type: string, missingMessage: string) {
    const layout = resolveDeviceLayout(type);
    if (!layout) {
        throw new Error(missingMessage);
    }
    return layout;
}

const RegisteredEQLayout = requireRegisteredLayout('builtin-eq', 'Missing registered EQ layout');

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioContext: vi.fn(),
    mirrorDeviceChainDelta: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
    projectsToDifferentNativeBank: vi.fn(() => false),
    nativeLiveGraphSessionSplice: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
    isDeviceCarriedByNativeSession: () => false,
    writeNativeBuiltinParameters: vi.fn(),
}));

beforeEach(() => {
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
});

const PROJECT_ID = 'eq-graph-gesture-project';
const SESSION_KEY = 'sourdaw-undo-session';
const TRACK_ID = 'track-1';
const DEVICE_ID = 'eq-1';
const MID_GAIN = 'eq-mid-gain';
const MID_FREQ = 'eq-mid-freq';
const SLIDER_GAIN = 24;
const DRAG_GAIN = -10;
const DRAG_FREQ = 640;
const EQ_WIDTH = 240;
const EQ_HEIGHT = 100;

function makeDevice(): Device {
    return {
        id: DEVICE_ID,
        name: 'EQ',
        type: 'builtin-eq',
        bypassed: false,
        parameterValues: {
            'eq-low-gain': 0,
            'eq-low-freq': 100,
            'eq-low-q': 1,
            'eq-mid-gain': 0.2,
            'eq-mid-freq': 1000,
            'eq-mid-q': 1,
            'eq-high-gain': 0,
            'eq-high-freq': 8000,
            'eq-high-q': 1,
        },
    };
}

function targetTrack(device: Device): Track {
    return {
        ...createTrack({ id: TRACK_ID, name: 'Guitar', kind: 'audio', withoutDefaultDevice: true }),
        devices: [device],
    };
}

const engineWrites: { trackId: string; deviceId: string; paramId: string; value: number }[] = [];

function installEngineDevice(device: Device, trackId: string): void {
    const strip = readAudioEngine().ensureTrackStrip(trackId);
    strip.deviceNodes.length = 0;
    const node = new AudioContext().createGain();
    strip.deviceNodes.push({
        deviceId: device.id,
        type: device.type,
        nodes: [node],
        inputNode: node,
        outputNode: node,
        controller: {
            setParam: (paramId, value) => engineWrites.push({ trackId, deviceId: device.id, paramId, value }),
        },
    });
}

function seed(device: Device = makeDevice()): void {
    trackStore.set({ tracks: [targetTrack(device)], selectedTrackId: TRACK_ID, ghostClips: [] });
    installEngineDevice(device, TRACK_ID);
    settlePendingProjectWritesAndCaptureRevision();
}

function values(): Record<string, number> {
    const device = trackStore.value?.tracks[0]?.devices.find((candidate) => candidate.id === DEVICE_ID);
    if (!device) {
        throw new Error('Missing real projected EQ');
    }
    return device.parameterValues;
}

function rawTracks(): Track[] {
    const tracks = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root')?.tracks.tracks;
    if (!tracks) {
        throw new Error('Missing raw CRDT track map');
    }
    return tracks;
}

function rawValues(): Record<string, number> {
    const device = rawTracks()[0]?.devices.find((candidate) => candidate.id === DEVICE_ID);
    if (!device) {
        throw new Error('Missing raw CRDT EQ');
    }
    return device.parameterValues;
}

function depth(): number {
    return undoHistoryStore.value?.past.length ?? 0;
}

function Layout() {
    const state = useStore(trackStore, { tracks: [], selectedTrackId: null });
    const device = state.tracks[0]?.devices.find((candidate) => candidate.id === DEVICE_ID);
    if (!device) {
        return null;
    }
    const descriptor = getPluginById(device.type);
    if (!descriptor) {
        throw new Error('Missing real EQ descriptor');
    }
    return <RegisteredEQLayout device={device} parameters={descriptor.parameters} trackId={TRACK_ID} />;
}

function GroupPreviewProbe({ device }: { device: Device }) {
    const params = (getPluginById(device.type)?.parameters ?? []).filter(
        (param) => param.id === MID_GAIN || param.id === MID_FREQ
    );
    const gesture = useDeviceParameterGroupGesture({
        device,
        trackId: TRACK_ID,
        params,
        groupLabel: 'Change EQ band',
    });
    return (
        <>
            <output data-testid="preview-keys">{Object.keys(gesture.previews).join(',')}</output>
            <output data-testid="preview-value">{String(gesture.previews[MID_GAIN])}</output>
        </>
    );
}

function curve(): HTMLCanvasElement {
    const element = screen.getByRole('img', { name: 'EQ frequency response — drag band dots to adjust' });
    if (!(element instanceof HTMLCanvasElement)) {
        throw new TypeError('Required real EQ canvas is absent');
    }
    return element;
}

function xForFreq(freq: number): number {
    return (Math.log10(freq / 20) / Math.log10(1000)) * EQ_WIDTH;
}

function yForGain(gain: number): number {
    return EQ_HEIGHT / 2 - (gain / 24) * (EQ_HEIGHT / 2);
}

function begin(): HTMLCanvasElement {
    const canvas = curve();
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: EQ_WIDTH,
        bottom: EQ_HEIGHT,
        width: EQ_WIDTH,
        height: EQ_HEIGHT,
        toJSON: () => ({}),
    });
    fireEvent.pointerDown(canvas, { button: 0, pointerId: 5, clientX: xForFreq(1000), clientY: yForGain(24) });
    return canvas;
}

function moveTo(canvas: HTMLCanvasElement, freq: number, gain: number): void {
    fireEvent.pointerMove(canvas, { pointerId: 5, clientX: xForFreq(freq), clientY: yForGain(gain) });
}

function end(canvas: HTMLCanvasElement): void {
    fireEvent.pointerUp(canvas, { pointerId: 5 });
}

async function activateProject(): Promise<void> {
    const transition = runProjectLoadTransaction();
    expect(await transition.prepare()).toBe(true);
    expect(transition.activate()).toBe(true);
}

describe('actual registered EQ graph gesture through real project and history', () => {
    let indexedDb: ReturnType<typeof installTransactionalIndexedDb>;
    beforeAll(() => {
        indexedDb = installTransactionalIndexedDb();
    });
    afterAll(async () => {
        await indexedDb.dispose();
    });
    beforeEach(async () => {
        vi.clearAllMocks();
        engineWrites.length = 0;
        fillAudioEngineToken();
        Object.assign(readAudioEngine().context, createMockAudioContext());
        initEngineDeviceCollaborators();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('EQ graph gesture');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        await compactProject();
        clearHandlerRegistry();
        clearUndoHistory();
        sessionStorage.removeItem(SESSION_KEY);
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        resetActionReplayAuthority();
        clearActionHistory();
        setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });
        sessionUndoWitnessStampPort.setProvider(stampSessionUndoWitness);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        await activateProject();
        seed();
        automationStore.set({ lanes: [] });
        transportStore.set({ ...defaultTransportState, isPlaying: false });
        recordingContext = new AudioContext();
        setAutomationRecordingDependencies({
            getAudioContext: getRecordingContext,
            getCompensationDelay: getNoCompensationDelay,
        });
        reconcileSessionUndoForProject({ projectId: PROJECT_ID, captureWitness: captureDurableDocumentWitness });
        settlePendingProjectWritesAndCaptureRevision();
    });
    afterEach(() => {
        cleanup();
        stopAutomationRecording();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        clearActionHistory();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' as const }),
            clear: () => undefined,
        });
        readAudioEngine().setUseCaseDeviceCollaborators(null);
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        automationStore.set({ lanes: [] });
        agentProjectRepairStateStore.set(null);
        transportStore.set({ ...defaultTransportState, isPlaying: false });
        setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => null });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        sessionStorage.removeItem(SESSION_KEY);
        vi.restoreAllMocks();
    });

    it('undoes one EQ graph gesture as a single step after Save, then its preceding slider edit, and redoes both', async () => {
        const view = render(<Layout />);

        fireEvent.keyDown(screen.getByRole('slider', { name: 'Mid Gain' }), { key: 'End' });
        await waitFor(() => {
            expect(rawValues()[MID_GAIN]).toBe(SLIDER_GAIN);
            expect(values()[MID_GAIN]).toBe(SLIDER_GAIN);
            expect(depth()).toBe(1);
        });

        const canvas = begin();
        moveTo(canvas, DRAG_FREQ, DRAG_GAIN);
        // Dragging previews both values without writing project truth or history.
        expect(rawValues()[MID_GAIN]).toBe(SLIDER_GAIN);
        expect(rawValues()[MID_FREQ]).toBe(1000);
        expect(values()[MID_GAIN]).toBe(SLIDER_GAIN);
        expect(depth()).toBe(1);

        end(canvas);
        await waitFor(() => {
            expect(rawValues()[MID_GAIN]).toBe(DRAG_GAIN);
            expect(rawValues()[MID_FREQ]).toBe(DRAG_FREQ);
            expect(values()[MID_GAIN]).toBe(DRAG_GAIN);
            expect(values()[MID_FREQ]).toBe(DRAG_FREQ);
            expect(depth()).toBe(3);
        });

        const dragEntries = undoHistoryStore.value?.past.slice(-2) ?? [];
        expect(dragEntries).toHaveLength(2);
        expect(dragEntries[0]?.groupId).toBeTruthy();
        expect(dragEntries[0]?.groupId).toBe(dragEntries[1]?.groupId);
        expect(dragEntries[0]?.groupLabel).toBe('Change EQ band');
        expect(dragEntries[1]?.groupLabel).toBe('Change EQ band');
        expect(depth()).toBe(3);

        await waitFor(() => expect(sessionStorage.getItem(SESSION_KEY)).toContain(MID_FREQ));
        await persistCrdtProject();
        const witness = captureDurableDocumentWitness();
        const serialized = sessionStorage.getItem(SESSION_KEY);
        expect(serialized).not.toBeNull();
        const persisted: unknown = JSON.parse(serialized ?? 'null');
        expect(persisted).toMatchObject({ witness });

        view.unmount();
        removeCrdtDoc('root');
        expect(hasCrdtDoc('root')).toBe(false);
        createCrdtDoc('root');
        await expect(loadCrdtProject()).resolves.toBe(true);
        act(() => projectCrdtToStores({ resetProjections: true }));
        expect(captureDurableDocumentWitness()).toBe(witness);
        expect(rawValues()[MID_GAIN]).toBe(DRAG_GAIN);
        expect(rawValues()[MID_FREQ]).toBe(DRAG_FREQ);
        expect(values()[MID_GAIN]).toBe(DRAG_GAIN);
        expect(values()[MID_FREQ]).toBe(DRAG_FREQ);
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }), {
            deferSessionRestore: true,
        });
        expect(depth()).toBe(0);
        reconcileSessionUndoForProject({ projectId: PROJECT_ID, captureWitness: captureDurableDocumentWitness });
        expect(depth()).toBe(3);
        const restoredEntries = undoHistoryStore.value?.past.slice(-2) ?? [];
        expect(restoredEntries[0]?.groupId).toBeTruthy();
        expect(restoredEntries[0]?.groupId).toBe(restoredEntries[1]?.groupId);
        expect(restoredEntries[0]?.groupLabel).toBe('Change EQ band');
        expect(restoredEntries[1]?.groupLabel).toBe('Change EQ band');
        render(<Layout />);

        await act(() => undo());
        expect(rawValues()[MID_GAIN]).toBe(SLIDER_GAIN);
        expect(rawValues()[MID_FREQ]).toBe(1000);
        expect(depth()).toBe(1);
        expect(rawTracks()[0]?.devices.some((device) => device.id === DEVICE_ID)).toBe(true);
        expect(notifyUser).not.toHaveBeenCalledWith(expect.stringContaining('Cannot undo'), 'warning');

        await act(() => undo());
        expect(rawValues()[MID_GAIN]).toBe(0.2);
        expect(rawValues()[MID_FREQ]).toBe(1000);
        expect(rawTracks()[0]?.devices.some((device) => device.id === DEVICE_ID)).toBe(true);

        await act(() => redo());
        expect(rawValues()[MID_GAIN]).toBe(SLIDER_GAIN);
        await act(() => redo());
        expect(rawValues()[MID_GAIN]).toBe(DRAG_GAIN);
        expect(rawValues()[MID_FREQ]).toBe(DRAG_FREQ);
    });

    it('commits an EQ band drag despite a newer runtime write to an untouched band', async () => {
        render(<Layout />);
        const canvas = begin();
        moveTo(canvas, DRAG_FREQ, DRAG_GAIN);

        const lowGainAuthority = captureDeviceParameterRuntimeWriteAuthority(TRACK_ID, DEVICE_ID, 'eq-low-gain');
        updateDeviceParam(TRACK_ID, DEVICE_ID, 'eq-low-gain', 3);
        expect(lowGainAuthority.canCommit()).toBe(false);
        end(canvas);

        await waitFor(() => {
            expect(rawValues()[MID_GAIN]).toBe(DRAG_GAIN);
            expect(rawValues()[MID_FREQ]).toBe(DRAG_FREQ);
            expect(values()[MID_GAIN]).toBe(DRAG_GAIN);
            expect(values()[MID_FREQ]).toBe(DRAG_FREQ);
            expect(depth()).toBe(2);
        });
        expect(rawValues()['eq-low-gain']).toBe(0);
        const lowGainWrites = engineWrites.filter(
            (write) => write.deviceId === DEVICE_ID && write.paramId === 'eq-low-gain'
        );
        expect(lowGainWrites.at(-1)).toMatchObject({ value: 3 });
    });

    it('does not overwrite a newer runtime write to a dragged parameter', async () => {
        render(<Layout />);
        const canvas = begin();
        moveTo(canvas, DRAG_FREQ, DRAG_GAIN);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const snapshot = transactSnapshot(async () => {
            entered.resolve();
            await release.promise;
        });
        try {
            await entered.promise;
            end(canvas);
            const gainAuthority = captureDeviceParameterRuntimeWriteAuthority(TRACK_ID, DEVICE_ID, MID_GAIN);
            updateDeviceParam(TRACK_ID, DEVICE_ID, MID_GAIN, 5);
            expect(gainAuthority.canCommit()).toBe(false);
            await act(async () => {
                release.resolve();
                await snapshot;
            });

            await waitFor(() => {
                expect(rawValues()[MID_GAIN]).toBe(DRAG_GAIN);
                expect(rawValues()[MID_FREQ]).toBe(DRAG_FREQ);
                expect(values()[MID_GAIN]).toBe(DRAG_GAIN);
                expect(values()[MID_FREQ]).toBe(DRAG_FREQ);
                expect(depth()).toBe(2);
            });
            const gainWrites = engineWrites.filter(
                (write) => write.deviceId === DEVICE_ID && write.paramId === MID_GAIN
            );
            expect(gainWrites.at(-1)).toMatchObject({ value: 5 });
            const freqWrites = engineWrites.filter(
                (write) => write.deviceId === DEVICE_ID && write.paramId === MID_FREQ
            );
            expect(freqWrites.at(-1)).toMatchObject({ value: DRAG_FREQ });
        } finally {
            await act(async () => {
                release.resolve();
                await snapshot;
            });
        }
    });

    it('drops an EQ drag whose dragged parameter took a newer runtime write before release', async () => {
        render(<Layout />);
        const canvas = begin();
        moveTo(canvas, DRAG_FREQ, DRAG_GAIN);
        updateDeviceParam(TRACK_ID, DEVICE_ID, MID_GAIN, 5);
        end(canvas);

        await waitFor(() => {
            const freqWrites = engineWrites.filter(
                (write) => write.deviceId === DEVICE_ID && write.paramId === MID_FREQ
            );
            expect(freqWrites.at(-1)).toMatchObject({ value: 1000 });
        });
        expect(rawValues()[MID_GAIN]).toBe(0.2);
        expect(rawValues()[MID_FREQ]).toBe(1000);
        expect(values()[MID_GAIN]).toBe(0.2);
        expect(values()[MID_FREQ]).toBe(1000);
        expect(depth()).toBe(0);
        const gainWrites = engineWrites.filter((write) => write.deviceId === DEVICE_ID && write.paramId === MID_GAIN);
        expect(gainWrites.at(-1)).toMatchObject({ value: 5 });
    });

    it('keeps a newly added EQ when the graph gesture is undone first', async () => {
        readAudioEngine().ensureTrackStrip(TRACK_ID).deviceNodes.length = 0;
        trackStore.set({
            tracks: [createTrack({ id: TRACK_ID, name: 'Guitar', kind: 'audio', withoutDefaultDevice: true })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        settlePendingProjectWritesAndCaptureRevision();
        await act(() =>
            executeUserAppAction({
                type: 'addDevice',
                payload: { trackId: TRACK_ID, deviceType: 'builtin-eq', deviceId: DEVICE_ID },
            })
        );
        await waitFor(() => {
            const devices = trackStore.value?.tracks[0]?.devices ?? [];
            expect(devices.some((device) => device.id === DEVICE_ID)).toBe(true);
        });

        render(<Layout />);
        const canvas = begin();
        moveTo(canvas, DRAG_FREQ, DRAG_GAIN);
        end(canvas);
        await waitFor(() => {
            expect(rawValues()[MID_GAIN]).toBe(DRAG_GAIN);
            expect(rawValues()[MID_FREQ]).toBe(DRAG_FREQ);
        });

        await act(() => undo());
        expect(rawValues()[MID_GAIN]).toBe(0);
        expect(rawValues()[MID_FREQ]).toBe(1000);
        expect(rawTracks()[0]?.devices.some((device) => device.id === DEVICE_ID)).toBe(true);
    });

    it('omits a current preview until it holds a finite value', async () => {
        const preview = beginDeviceParameterPreview(
            JSON.stringify([captureProjectRootIdentity(), TRACK_ID, DEVICE_ID, MID_GAIN]),
            Symbol('unset EQ preview'),
            () => true
        );
        try {
            render(<GroupPreviewProbe device={makeDevice()} />);
            expect(screen.getByTestId('preview-keys').textContent).toBe('');
            await act(() => preview.update(-7.5));
            expect(screen.getByTestId('preview-keys').textContent).toBe(MID_GAIN);
            expect(screen.getByTestId('preview-value').textContent).toBe('-7.5');
            await act(() => preview.update(Number.NaN));
            expect(screen.getByTestId('preview-keys').textContent).toBe('');
            await act(() => preview.update(Number.POSITIVE_INFINITY));
            expect(screen.getByTestId('preview-keys').textContent).toBe('');
        } finally {
            await act(() => preview.release());
        }
    });
});
