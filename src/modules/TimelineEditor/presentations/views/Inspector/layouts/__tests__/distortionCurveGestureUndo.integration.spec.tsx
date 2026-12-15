import { clone as cloneDoc } from '@automerge/automerge';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import {
    configureAutomergeStoragePort,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import { useStore } from '#/infra/store/useStore';
import { installTransactionalIndexedDb } from '#/infra/testing/installTransactionalIndexedDb';
import { type Device, type Track, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getPluginById, setDeviceParameter } from '#/modules/Arrangement/useCases';
import { initEngineDeviceCollaborators, readAudioEngine, updateDeviceParam } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import * as automationUseCases from '#/modules/Automation/useCases';
import { setAutomationRecordingDependencies, stopAutomationRecording } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, macroStore, undoStore } from '#/modules/Command/stores';
import * as commandUseCases from '#/modules/Command/useCases';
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
    captureProjectRootIdentity,
    captureDurableDocumentWitness,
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
    replaceCrdtDoc,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    sessionUndoWitnessStampPort,
    settlePendingProjectWritesAndCaptureRevision,
    transactSnapshot,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import { defaultTransportState, setGestureClockSource, transportStore } from '#/modules/Transport/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { resolveDeviceLayout } from '../../deviceLayoutRegistry';

import '../DistortionLayout';

beforeEach(() => {
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
});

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
const RegisteredDistortionLayout = requireRegisteredLayout(
    'builtin-distortion',
    'Missing registered Distortion layout'
);

// Keep the real runtime writer and its owner receipts; only the terminal controller is controlled.
const engineWrites: { trackId: string; deviceId: string; paramId: string; value: number }[] = [];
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

const PROJECT_ID = 'distortion-curve-project';
const SESSION_KEY = 'sourdaw-undo-session';
const DEVICE_ID = 'distortion-1';
const PARAM_ID = 'dist-drive';

function makeDevice(absent = false): Device {
    return {
        id: DEVICE_ID,
        name: 'Distortion',
        type: 'builtin-distortion',
        bypassed: false,
        parameterValues: absent ? {} : { [PARAM_ID]: 20 },
    };
}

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

function targetTrack(device: Device): Track {
    return {
        ...createTrack({ id: 'track-1', name: 'Guitar', kind: 'audio', withoutDefaultDevice: true }),
        devices: [device],
    };
}

function seed(absent = false): void {
    trackStore.set({
        tracks: [
            targetTrack(makeDevice(absent)),
            {
                ...targetTrack({ ...makeDevice(), id: 'settlement-device' }),
                id: 'settlement-track',
            },
        ],
        selectedTrackId: 'track-1',
        ghostClips: [],
    });
    for (const track of trackStore.value?.tracks ?? []) {
        for (const device of track.devices) {
            installEngineDevice(device, track.id);
        }
    }
    settlePendingProjectWritesAndCaptureRevision();
}

function values(): Record<string, number> {
    const device = trackStore.value?.tracks[0]?.devices.find((candidate) => candidate.id === DEVICE_ID);
    if (!device) {
        throw new Error('Missing real projected Distortion');
    }
    return device.parameterValues;
}

function rawValues(): Record<string, number> {
    const device = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root')?.tracks.tracks[0]?.devices.find(
        (candidate) => candidate.id === DEVICE_ID
    );
    if (!device) {
        throw new Error('Missing raw CRDT Distortion');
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

function depth(): number {
    return undoStore.value?.past.length ?? 0;
}

function Layout({ displayed, driveAvailable = true }: { displayed?: Device; driveAvailable?: boolean }) {
    const state = useStore(trackStore, { tracks: [], selectedTrackId: null });
    const device = displayed ?? state.tracks[0]?.devices.find((candidate) => candidate.id === DEVICE_ID);
    if (!device) {
        throw new Error('Required Distortion layout was not mounted');
    }
    const descriptor = getPluginById(device.type);
    if (!descriptor) {
        throw new Error('Missing real Distortion descriptor');
    }
    let parameters = descriptor.parameters;
    if (!driveAvailable) {
        parameters = parameters.filter((parameter) => parameter.id !== PARAM_ID);
    }
    return <RegisteredDistortionLayout device={device} parameters={parameters} trackId="track-1" />;
}

function curve(): HTMLCanvasElement {
    const element = screen.getByRole('img', { name: 'Distortion transfer curve' });
    if (!(element instanceof HTMLCanvasElement)) {
        throw new TypeError('Required real Distortion canvas is absent');
    }
    return element;
}

function begin(): HTMLCanvasElement {
    const canvas = curve();
    fireEvent.pointerDown(canvas, { button: 0, pointerId: 5, clientY: 100 });
    return canvas;
}

function move(clientY: number, canvas = curve()): void {
    fireEvent.pointerMove(canvas, { pointerId: 5, clientY });
}

function end(canvas = curve()): void {
    fireEvent.pointerUp(canvas, { pointerId: 5 });
}

async function drainActions(): Promise<void> {
    await act(() =>
        executeUserAppAction({
            type: 'setDeviceParameter',
            payload: {
                deviceId: 'settlement-device',
                paramId: PARAM_ID,
                value: 20,
                automationRecordingPolicy: 'suppressed',
            },
        })
    );
}

function writes(): typeof engineWrites {
    return engineWrites.filter((write) => write.deviceId === DEVICE_ID);
}

async function committed(value: number, historyDepth = 1): Promise<void> {
    await waitFor(() => {
        expect(rawValues()[PARAM_ID]).toBe(value);
        expect(values()[PARAM_ID]).toBe(value);
        expect(depth()).toBe(historyDepth);
    });
    expect(writes().at(-1)).toMatchObject({ trackId: 'track-1', deviceId: DEVICE_ID, paramId: PARAM_ID, value });
}

function recordMode(mode: 'read' | 'touch' | 'write' | 'latch'): void {
    trackStore.set({
        ...trackStore.value!,
        tracks: trackStore.value!.tracks.map((track) =>
            track.id === 'track-1' ? { ...track, automationMode: mode } : track
        ),
    });
    transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120 });
    automationStore.set({
        lanes: [
            {
                id: 'distortion-ride',
                trackId: 'track-1',
                parameterId: `${DEVICE_ID}:${PARAM_ID}`,
                parameterName: 'Drive',
                points: [],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: 0,
                maxValue: 100,
            },
        ],
    });
    settlePendingProjectWritesAndCaptureRevision();
}

async function activateProject(): Promise<void> {
    const transition = runProjectLoadTransaction();
    expect(await transition.prepare()).toBe(true);
    expect(transition.activate()).toBe(true);
}

describe('actual registered Distortion curve through real project and history', () => {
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
        resetCrdtProjectAuthority('Distortion canvas gesture');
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
        const context = new AudioContext();
        recordingContext = context;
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

    it('previews a physical canvas drag without changing truth, then commits one undoable drive edit', async () => {
        const dispatch = vi.spyOn(commandUseCases, 'executeUserAppAction');
        render(<Layout />);
        const canvas = begin();
        const context = canvas.getContext('2d');
        if (!context) {
            throw new Error('Missing actual Distortion canvas drawing context');
        }
        const stroke = vi.spyOn(context, 'lineTo');
        const before = structuredClone(rawValues());
        const revision = settlePendingProjectWritesAndCaptureRevision();
        for (const [index, clientY] of [80, 60, -100, -120, 0].entries()) {
            move(clientY, canvas);
            const drive = [30, 40, 100, 100, 40][index]!;
            expect(screen.getByRole('slider', { name: 'Drive' })).toHaveAttribute('aria-valuenow', String(drive));
            const k = (drive / 100) * 4;
            const expectedOutput = (0.5 + Math.tanh(0.5 * k) / Math.tanh(k)) / 2;
            expect(stroke).toHaveBeenCalledWith(116, expect.closeTo(122 - ((expectedOutput + 1) / 2) * 114, 8));
            expect(rawValues()).toEqual(before);
            expect(values()).toEqual(before);
            expect(depth()).toBe(0);
            expect(dispatch).not.toHaveBeenCalled();
        }
        expect(writes().map(({ value }) => value)).toEqual([30, 40, 100, 100, 40]);
        expect(screen.getByRole('slider', { name: 'Drive' })).toHaveAttribute('aria-valuenow', '40');
        expect(settlePendingProjectWritesAndCaptureRevision()).toBe(revision);
        expect(rawValues()).toEqual(before);
        expect(values()).toEqual(before);
        expect(depth()).toBe(0);
        end(canvas);
        fireEvent.lostPointerCapture(canvas, { pointerId: 5 });
        end(canvas);
        await committed(40);
        expect(dispatch).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                type: 'setDeviceParameter',
                payload: expect.objectContaining({
                    deviceId: DEVICE_ID,
                    paramId: PARAM_ID,
                    value: 40,
                    automationRecordingPolicy: 'suppressed',
                }),
            }),
            expect.any(Object)
        );
        expect(writes().map(({ value }) => value)).toEqual([30, 40, 100, 100, 40, 40]);
        await act(() => undo());
        expect(rawValues()).toEqual(before);
        expect(values()).toEqual(before);
        expect(writes().at(-1)?.value).toBe(20);
        await act(() => redo());
        expect(rawValues()[PARAM_ID]).toBe(40);
        expect(values()[PARAM_ID]).toBe(40);
        expect(writes().at(-1)?.value).toBe(40);
    });

    it('starts a fresh drag after pointer capture acquisition is refused', async () => {
        render(<Layout />);
        const canvas = curve();
        const before = structuredClone(rawValues());
        const revision = settlePendingProjectWritesAndCaptureRevision();
        const captureError = new DOMException('Pointer is not active', 'NotFoundError');
        const setPointerCapture = canvas.setPointerCapture.bind(canvas);
        const capture = vi.spyOn(canvas, 'setPointerCapture').mockImplementation((pointerId) => {
            if (pointerId === 5) {
                throw captureError;
            }
            setPointerCapture(pointerId);
        });
        const suppressExpectedCaptureError = (event: ErrorEvent): void => {
            if (event.error === captureError) {
                event.preventDefault();
            }
        };
        window.addEventListener('error', suppressExpectedCaptureError);

        try {
            fireEvent.pointerDown(canvas, { button: 0, pointerId: 5, clientY: 100 });
            expect(capture).toHaveBeenCalledWith(5);
        } finally {
            window.removeEventListener('error', suppressExpectedCaptureError);
            capture.mockRestore();
        }

        expect(settlePendingProjectWritesAndCaptureRevision()).toBe(revision);
        expect(rawValues()).toEqual(before);
        expect(values()).toEqual(before);
        expect(depth()).toBe(0);
        expect(writes()).toEqual([]);

        try {
            fireEvent.pointerDown(canvas, { button: 0, pointerId: 6, clientY: 100 });
            fireEvent.pointerMove(canvas, { pointerId: 6, clientY: 80 });
            fireEvent.pointerUp(canvas, { pointerId: 6 });
            await committed(30);
            expect(depth()).toBe(1);
            expect(writes().map(({ value }) => value)).toEqual([30, 30]);

            await act(() => undo());
            expect(rawValues()).toEqual(before);
            expect(values()).toEqual(before);
            expect(depth()).toBe(0);
            expect(writes().at(-1)?.value).toBe(20);
        } finally {
            fireEvent.pointerCancel(canvas, { pointerId: 5 });
        }
    });

    it('keeps two curve drags and a later Drive control edit separate', async () => {
        render(<Layout />);
        begin();
        move(80);
        end();
        await committed(30);
        begin();
        move(60);
        end();
        await committed(50, 2);
        fireEvent.keyDown(screen.getByRole('slider', { name: 'Drive' }), { key: 'End' });
        await waitFor(() => expect(depth()).toBe(3));
        await act(() => undo());
        expect(rawValues()[PARAM_ID]).toBe(50);
        await act(() => undo());
        expect(rawValues()[PARAM_ID]).toBe(30);
        await act(() => undo());
        expect(rawValues()[PARAM_ID]).toBe(20);
    });

    it.each([false, true])('restores absent=%s drive field and default after undo', async (absent) => {
        seed(absent);
        const before = structuredClone(rawValues());
        render(<Layout />);
        begin();
        move(80);
        end();
        await committed(30);
        await act(() => undo());
        expect(rawValues()).toEqual(before);
        expect(values()).toEqual(before);
        expect(writes().at(-1)?.value).toBe(20);
        await act(() => redo());
        expect(rawValues()[PARAM_ID]).toBe(30);
    });

    it.each([false, true])('keeps click and returned-to-start edit absent=%s out of history', async (absent) => {
        seed(absent);
        render(<Layout />);
        end();
        begin();
        end();
        expect(writes()).toEqual([]);
        begin();
        move(80);
        move(100);
        end();
        await drainActions();
        expect(Object.hasOwn(rawValues(), PARAM_ID)).toBe(!absent);
        expect(rawValues()[PARAM_ID]).toBe(absent ? undefined : 20);
        expect(depth()).toBe(0);
        expect(writes().map(({ value }) => value)).toEqual([30, 20]);
    });

    it.each(['pointerCancel', 'lostPointerCapture', 'windowBlur', 'hidden', 'unmount', 'nonfinite'])(
        'restores only runtime after %s without a history entry',
        async (finish) => {
            const view = render(<Layout />);
            const canvas = begin();
            move(80, canvas);
            if (finish === 'pointerCancel') {
                fireEvent.pointerCancel(canvas, { pointerId: 5 });
            } else if (finish === 'lostPointerCapture') {
                fireEvent.lostPointerCapture(canvas, { pointerId: 5 });
            } else if (finish === 'windowBlur') {
                fireEvent.blur(window);
            } else if (finish === 'hidden') {
                vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
                fireEvent(document, new Event('visibilitychange'));
            } else if (finish === 'unmount') {
                view.unmount();
            } else {
                const malformed = new Event('pointermove', { bubbles: true });
                Object.defineProperties(malformed, { pointerId: { value: 5 }, clientY: { value: Number.NaN } });
                fireEvent(canvas, malformed);
            }
            end(canvas);
            await drainActions();
            expect(rawValues()[PARAM_ID]).toBe(20);
            expect(values()[PARAM_ID]).toBe(20);
            expect(depth()).toBe(0);
            expect(writes().map(({ value }) => value)).toEqual([30, 20]);
        }
    );

    it('refuses a final when project admission fails and restores its displayed preview', async () => {
        render(<Layout />);
        begin();
        move(80);
        act(() =>
            agentProjectRepairStateStore.set({
                audioGraphValid: false,
                detectedRevision: 'repair-revision',
                inspectionAvailable: true,
                projectInvariantsValid: false,
                rawProjectRetained: true,
                repairCandidates: [],
                status: 'repair-required',
            })
        );
        end();
        await waitFor(() => expect(notifyUser).toHaveBeenCalledWith(expect.any(String), 'warning'));
        await drainActions();
        expect(rawValues()[PARAM_ID]).toBe(20);
        expect(values()[PARAM_ID]).toBe(20);
        expect(depth()).toBe(0);
        expect(writes().map(({ value }) => value)).toEqual([30, 20]);
    });

    it.each([
        'value',
        'frozen',
        'chain',
        'duplicate-device-owner',
        'duplicate-track-owner',
        'device-removed',
        'same-id-type-successor',
        'project-epoch',
    ])('refuses the queued final after %s changes without overwriting incoming truth', async (change) => {
        render(<Layout displayed={makeDevice()} />);
        const canvas = begin();
        move(80, canvas);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const snapshot = transactSnapshot(async (transaction) => {
            entered.resolve();
            await release.promise;
            if (change === 'project-epoch') {
                return;
            }
            const write = runWithAutomergeStorageTransaction(transaction, () => {
                const state = trackStore.value!;
                const track = state.tracks[0]!;
                const device = track.devices[0]!;
                let replacement = track;
                if (change === 'value') {
                    replacement = {
                        ...track,
                        devices: [{ ...device, parameterValues: { ...device.parameterValues, [PARAM_ID]: 12 } }],
                    };
                } else if (change === 'frozen') {
                    replacement = { ...track, frozen: true };
                } else if (change === 'chain') {
                    replacement = { ...track, devices: [device, { ...makeDevice(), id: 'extra-device' }] };
                } else if (change === 'device-removed') {
                    replacement = { ...track, devices: [] };
                } else if (change === 'same-id-type-successor') {
                    replacement = {
                        ...track,
                        devices: [
                            { ...makeDevice(), type: 'builtin-filter', parameterValues: { 'filter-cutoff': 900 } },
                        ],
                    };
                }
                const tracks = [replacement, ...state.tracks.slice(1)];
                if (change === 'duplicate-device-owner') {
                    tracks.push({ ...track, id: 'other-track' });
                }
                if (change === 'duplicate-track-owner') {
                    tracks.push({ ...track, devices: [] });
                }
                trackStore.set({ ...state, tracks });
            });
            write.commit();
        });
        try {
            await entered.promise;
            end(canvas);
            expect(depth()).toBe(0);
            if (change === 'project-epoch') {
                await activateProject();
                engineWrites.length = 0;
            }
            await act(async () => {
                release.resolve();
                await snapshot;
            });
            await drainActions();
            expect(depth()).toBe(0);
            expect(rawTracks()).toEqual(trackStore.value?.tracks);
            if (change === 'value') {
                expect(rawValues()[PARAM_ID]).toBe(12);
                expect(writes().at(-1)?.value).toBe(12);
            } else if (change === 'same-id-type-successor') {
                expect(rawValues()).toEqual({ 'filter-cutoff': 900 });
                expect(writes().map(({ value }) => value)).toEqual([30]);
            } else if (change === 'project-epoch') {
                expect(rawValues()[PARAM_ID]).toBe(20);
                expect(writes()).toEqual([]);
            } else if (change === 'device-removed') {
                expect(rawTracks()[0]?.devices).toEqual([]);
                expect(writes().map(({ value }) => value)).toEqual([30]);
            } else {
                expect(rawValues()[PARAM_ID]).toBe(20);
                expect(writes().map(({ value }) => value)).toEqual(change === 'frozen' ? [30, 20] : [30]);
            }
        } finally {
            await act(async () => {
                release.resolve();
                await snapshot;
            });
        }
    });

    it('fences a live preview from a same-ID incoming project', async () => {
        render(<Layout />);
        const canvas = begin();
        move(80, canvas);
        await act(() => activateProject());
        act(() => seed());
        engineWrites.length = 0;
        move(60, canvas);
        end(canvas);
        await drainActions();
        expect(rawValues()[PARAM_ID]).toBe(20);
        expect(depth()).toBe(0);
        expect(writes()).toEqual([]);
    });

    it('retires a live preview when the root document is replaced by a clone', async () => {
        render(<Layout />);
        const canvas = begin();
        move(80, canvas);
        expect(writes().map(({ value }) => value)).toEqual([30]);
        expect(rawValues()[PARAM_ID]).toBe(20);
        expect(values()[PARAM_ID]).toBe(20);
        expect(depth()).toBe(0);

        const previousIdentity = captureProjectRootIdentity();
        const currentDoc = getCrdtDoc('root');
        if (!currentDoc) {
            throw new Error('Missing live root document');
        }
        act(() => {
            replaceCrdtDoc({ id: 'root', doc: cloneDoc(currentDoc) });
            projectCrdtToStores({ resetProjections: true });
        });
        expect(captureProjectRootIdentity()).not.toBe(previousIdentity);
        expect(rawValues()[PARAM_ID]).toBe(20);
        expect(values()[PARAM_ID]).toBe(20);

        engineWrites.length = 0;
        end(canvas);
        fireEvent.lostPointerCapture(canvas, { pointerId: 5 });
        await drainActions();
        expect(rawValues()[PARAM_ID]).toBe(20);
        expect(values()[PARAM_ID]).toBe(20);
        expect(depth()).toBe(0);
        expect(writes()).toEqual([]);
    });

    it('keeps a real Drive gesture coherent when an older curve pointer is canceled', async () => {
        render(<Layout />);
        const canvas = begin();
        move(80, canvas);
        const drive = screen.getByRole('slider', { name: 'Drive' });
        fireEvent.pointerDown(drive, { button: 0, pointerId: 6, clientY: 100 });
        expect(drive).toHaveAttribute('data-dragging', '');
        fireEvent.pointerMove(drive, { pointerId: 6, clientY: 85 });
        expect(drive).toHaveAttribute('aria-valuenow', '40');
        expect(writes().map(({ value }) => value)).toEqual([30, 40]);
        expect(rawValues()[PARAM_ID]).toBe(20);
        expect(depth()).toBe(0);

        fireEvent.pointerCancel(canvas, { pointerId: 5 });
        expect(drive).toHaveAttribute('data-dragging', '');
        expect(drive).toHaveAttribute('aria-valuenow', '40');
        expect(writes().at(-1)?.value).toBe(40);
        expect(rawValues()[PARAM_ID]).toBe(20);
        expect(depth()).toBe(0);

        fireEvent.pointerUp(drive, { pointerId: 6 });
        await committed(40);
        await act(() => undo());
        expect(rawValues()[PARAM_ID]).toBe(20);
        expect(values()[PARAM_ID]).toBe(20);
        expect(depth()).toBe(0);
    });

    it('keeps an initially missing Drive descriptor read-only without writes or history', async () => {
        render(<Layout driveAvailable={false} />);
        const canvas = begin();
        move(80, canvas);
        end(canvas);
        await drainActions();
        expect(canvas.style.cursor).toBe('');
        expect(rawValues()[PARAM_ID]).toBe(20);
        expect(depth()).toBe(0);
        expect(writes()).toEqual([]);
    });

    it.each(['cancel', 'unmount', 'release'] as const)(
        'preserves a newer effective runtime write after former curve %s',
        async (ending) => {
            const view = render(<Layout />);
            const canvas = begin();
            move(80, canvas);
            updateDeviceParam('track-1', DEVICE_ID, PARAM_ID, 70);
            const before = [...writes()];
            if (ending === 'unmount') {
                view.unmount();
            } else if (ending === 'cancel') {
                fireEvent.pointerCancel(canvas, { pointerId: 5 });
            } else {
                end(canvas);
            }
            await drainActions();
            expect(writes()).toEqual(before);
            expect(rawValues()[PARAM_ID]).toBe(20);
            expect(depth()).toBe(0);
        }
    );

    it('admits fresh physical movement after an intervening runtime producer', async () => {
        render(<Layout />);
        const canvas = begin();
        move(80, canvas);
        updateDeviceParam('track-1', DEVICE_ID, PARAM_ID, 70);
        move(60, canvas);
        expect(writes().map(({ value }) => value)).toEqual([30, 70, 40]);
        expect(screen.getByRole('slider', { name: 'Drive' })).toHaveAttribute('aria-valuenow', '40');
        expect(rawValues()[PARAM_ID]).toBe(20);
        expect(depth()).toBe(0);
        end(canvas);
        await committed(40);
        await act(() => undo());
        expect(rawValues()[PARAM_ID]).toBe(20);
        expect(writes().at(-1)?.value).toBe(20);
    });

    it.each(['touch', 'latch', 'write'] as const)(
        'preserves the successor Drive recording owner in %s mode after old curve cancellation',
        async (mode) => {
            recordMode(mode);
            let beat = 1;
            setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => beat });
            render(<Layout />);
            const canvas = begin();
            move(80, canvas);
            const drive = screen.getByRole('slider', { name: 'Drive' });
            fireEvent.pointerDown(drive, { button: 0, pointerId: 6, clientY: 100 });
            beat = 2;
            fireEvent.pointerMove(drive, { pointerId: 6, clientY: 85 });
            const before = [...writes()];
            fireEvent.pointerCancel(canvas, { pointerId: 5 });
            end(canvas);
            expect(writes()).toEqual(before);
            expect(drive).toHaveAttribute('aria-valuenow', '40');
            expect(automationUseCases.isRecordingAutomation('track-1', `${DEVICE_ID}:${PARAM_ID}`)).toBe(true);
            fireEvent.pointerUp(drive, { pointerId: 6 });
            await committed(40);
            expect(automationUseCases.isRecordingAutomation('track-1', `${DEVICE_ID}:${PARAM_ID}`)).toBe(
                mode !== 'touch'
            );
        }
    );

    it('preserves a newer same-key MIDI Touch producer on curve cancellation', () => {
        recordMode('touch');
        render(<Layout />);
        const canvas = begin();
        move(80, canvas);
        act(() => {
            setDeviceParameter(DEVICE_ID, PARAM_ID, 70, { transient: true });
        });
        const before = [...writes()];
        fireEvent.pointerCancel(canvas, { pointerId: 5 });
        expect(writes()).toEqual(before);
        expect(automationUseCases.isRecordingAutomation('track-1', `${DEVICE_ID}:${PARAM_ID}`)).toBe(true);
        expect(rawValues()[PARAM_ID]).toBe(20);
        expect(depth()).toBe(0);
    });

    it('retires a drag when its descriptor disappears so a restored target accepts a fresh drag', async () => {
        const view = render(<Layout />);
        const canvas = begin();
        move(80, canvas);
        expect(writes().map(({ value }) => value)).toEqual([30]);
        view.rerender(<Layout driveAvailable={false} />);
        await drainActions();
        expect(rawValues()[PARAM_ID]).toBe(20);
        expect(values()[PARAM_ID]).toBe(20);
        expect(depth()).toBe(0);
        expect(writes().map(({ value }) => value)).toEqual([30, 20]);
        view.rerender(<Layout />);
        begin();
        move(60);
        end();
        await committed(40);
        expect(writes().map(({ value }) => value)).toEqual([30, 20, 40, 40]);
    });

    it.each(['read', 'touch', 'write', 'latch'] as const)(
        'records physical moves at event time in %s mode without a release sample',
        async (mode) => {
            recordMode(mode);
            const recording = vi.spyOn(automationUseCases, 'recordAutomationValue');
            let beat = 1;
            setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => beat });
            render(<Layout />);
            begin();
            for (const [index, clientY] of [80, 50, 40].entries()) {
                beat = index + 1;
                move(clientY);
            }
            expect(writes().map(({ value }) => value)).toEqual([30, 45, 50]);
            const recordingOwner = recording.mock.calls[0]?.[4];
            const expected: [string, string, number, number, symbol | undefined][] = [];
            if (mode !== 'read') {
                expect(recordingOwner).toEqual(expect.any(Symbol));
                expected.push(
                    ['track-1', `${DEVICE_ID}:${PARAM_ID}`, 30, 1, recordingOwner],
                    ['track-1', `${DEVICE_ID}:${PARAM_ID}`, 45, 2, recordingOwner],
                    ['track-1', `${DEVICE_ID}:${PARAM_ID}`, 50, 3, recordingOwner]
                );
            }
            expect(recording.mock.calls).toEqual(expected);
            const entered = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            const snapshot = transactSnapshot(async () => {
                entered.resolve();
                await release.promise;
            });
            try {
                await entered.promise;
                beat = 4;
                end();
                expect(automationUseCases.isRecordingAutomation('track-1', `${DEVICE_ID}:${PARAM_ID}`)).toBe(
                    mode === 'latch' || mode === 'write'
                );
                expect(recording.mock.calls).toEqual(expected);
                expect(rawValues()[PARAM_ID]).toBe(20);
                expect(depth()).toBe(0);
                beat = 19;
                await act(async () => {
                    release.resolve();
                    await snapshot;
                });
                await committed(50);
                await act(() => undo());
                await act(() => redo());
                expect(recording.mock.calls).toEqual(expected);
                stopAutomationRecording(3);
                const expectedPoints: [number, number][] = [];
                if (mode !== 'read') {
                    expectedPoints.push([1, 30], [2, 45], [3, 50]);
                }
                expect(automationStore.value?.lanes[0]?.points.map(({ beat: at, value }) => [at, value])).toEqual(
                    expectedPoints
                );
            } finally {
                await act(async () => {
                    release.resolve();
                    await snapshot;
                });
            }
        }
    );

    it('does not record canceled preview restoration as an automation sample', async () => {
        recordMode('touch');
        const recording = vi.spyOn(automationUseCases, 'recordAutomationValue');
        setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => 2 });
        render(<Layout />);
        const canvas = begin();
        move(80, canvas);
        fireEvent.pointerCancel(canvas, { pointerId: 5 });
        end(canvas);
        await drainActions();
        expect(recording.mock.calls).toEqual([['track-1', `${DEVICE_ID}:${PARAM_ID}`, 30, 2, expect.any(Symbol)]]);
        expect(writes().map(({ value }) => value)).toEqual([30, 20]);
        expect(depth()).toBe(0);
    });

    it.each([false, true])(
        'reconstructs persisted truth and history with drive initially absent=%s',
        async (absent) => {
            seed(absent);
            const before = structuredClone(rawValues());
            const view = render(<Layout />);
            begin();
            move(80);
            end();
            await committed(30);
            const liveEntry = undoStore.value?.past[0];
            expect(liveEntry).toBeDefined();
            await waitFor(() => expect(sessionStorage.getItem(SESSION_KEY)).toContain(PARAM_ID));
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
            expect(rawValues()[PARAM_ID]).toBe(30);
            expect(values()[PARAM_ID]).toBe(30);
            clearHandlerRegistry();
            registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
            reconcileSessionUndoForProject({ projectId: PROJECT_ID, captureWitness: captureDurableDocumentWitness });
            expect(depth()).toBe(1);
            expect(undoStore.value?.past[0]).not.toBe(liveEntry);
            render(<Layout />);
            await act(() => undo());
            expect(rawValues()).toEqual(before);
            expect(values()).toEqual(before);
            expect(writes().at(-1)?.value).toBe(20);
            await act(() => redo());
            expect(rawValues()[PARAM_ID]).toBe(30);
            expect(values()[PARAM_ID]).toBe(30);
            expect(writes().at(-1)?.value).toBe(30);
        }
    );
});
