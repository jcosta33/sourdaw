import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import {
    configureAutomergeStoragePort,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import { useStore } from '#/infra/store/useStore';
import { type Device, type Track, readDeviceParameterPreview, trackStore } from '#/modules/Arrangement/stores';
import {
    createMappedDeviceParameterGesture,
    getArrangementHandlers,
    getPluginById,
    setDeviceParameter,
} from '#/modules/Arrangement/useCases';
import {
    captureDeviceParameterRuntimeWriteAuthority,
    getAudioContext,
    initEngineDeviceCollaborators,
    isDeviceCarriedByNativeSession,
    readAudioEngine,
    updateDeviceParam,
} from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import * as automationUseCases from '#/modules/Automation/useCases';
import {
    captureTouchAutomationRecordingAuthority,
    setAutomationRecordingDependencies,
    stopAutomationRecording,
} from '#/modules/Automation/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeUserAppAction,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import { midiLearnStore } from '#/modules/ControlSurface/stores';
import {
    createMappedDeviceParameterCoordinator,
    handleMidiMessage,
    setMidiLearnDependencies,
} from '#/modules/ControlSurface/useCases';
import { agentProjectRepairStateStore, captureProjectRootIdentity } from '#/modules/CrdtDocument/stores';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    settlePendingProjectWritesAndCaptureRevision,
    transactSnapshot,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import { defaultTransportState, setGestureClockSource, transportStore } from '#/modules/Transport/stores';
import { seekPlayhead, stopPlayback } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { useDeviceParameterGesture } from '../../../hooks/useDeviceParameterGesture';
import { formatDisplayValue } from '../deviceParameter/deviceParameterValueModel';
import { DeviceParameterControl } from '../DeviceParameterControl';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

registerDeviceEnginePorts();

// Command, Arrangement, Automerge and history stay real. This is the engine's
// shared Web Audio/native parameter boundary; the actual RotaryKnob and Radix Slider stay real.
const engineWrites: { trackId: string; deviceId: string; paramId: string; value: number }[] = [];
let afterEngineWrite: (() => void) | null = null;
let recordingContext: AudioContext;

function getRecordingContext(): AudioContext {
    return recordingContext;
}

function getNoCompensationDelay(): number {
    return 0;
}
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    cancelPendingAudioBufferImport: vi.fn(),
    reconcileAutoInputMonitoring: vi.fn(),
    stopTrackInputMonitoring: vi.fn(),
    rearmCommittedTrackInputMonitoring: vi.fn(),

    startFaustNote: vi.fn(),
    takesCarriedNativeNotes: vi.fn(() => false),
    writeNativeBuiltinParameters: vi.fn(),
    mirrorDeviceChainDelta: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
    projectsToDifferentNativeBank: vi.fn(() => false),
    nativeLiveGraphSessionSplice: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
    discardDecodedAudioFile: vi.fn(),
    updateDevicePatch: vi.fn(),
    addMidiFxToStrip: vi.fn(),
    analyzePitchForClip: vi.fn(),
    applyNoteExpression: vi.fn(),
    applyRuntimeGraphDelta: vi.fn(),
    cacheAudioBuffer: vi.fn(),
    clearReportedLatency: vi.fn(),
    createRuntimeGraphTopologyFingerprint: vi.fn(),
    decodeAudioFile: vi.fn(),
    ensureBusStrip: vi.fn(),
    garbageCollectCachedAudioBuffersByAge: vi.fn(),
    garbageCollectCachedAudioBuffersBySize: vi.fn(),
    garbageCollectFreezeAudioBuffers: vi.fn(),
    getAudioContext: vi.fn(),
    getCachedAudioBuffer: vi.fn(),
    getCompensationDelay: vi.fn(),
    getMixLatencySeconds: vi.fn(),
    getDefaultBendRangeSemitones: vi.fn(),
    getDeviceChainTailSeconds: vi.fn(),
    getEngineState: vi.fn(),
    getFactoryDrumKitByIndex: vi.fn(),
    getRuntimeGraphRevision: vi.fn(),
    getTrackStrip: vi.fn(),
    initializeTrackStripFromSnapshot: vi.fn(),
    matchesRuntimeDeviceChainTopology: vi.fn(),
    removeBusStrip: vi.fn(),
    removeMidiFxFromStrip: vi.fn(),
    removeSend: vi.fn(),
    removeTrackStrip: vi.fn(),
    deactivateTrackStrip: vi.fn(),
    renderTrackSubgraphOffline: vi.fn(),
    reportLatency: vi.fn(),
    resolveToasterPadBinding: vi.fn(),
    setBusGain: vi.fn(),
    setSend: vi.fn(),
    setTrackGain: vi.fn(),
    setTrackMute: vi.fn(),
    setTrackOutput: vi.fn(),
    setTrackPan: vi.fn(),
    setTrackSoloGate: vi.fn(),
    startInputMonitoring: vi.fn(),
    stopInputMonitoring: vi.fn(),
    unwireSidechainRoute: vi.fn(),
    updateDeviceBypass: vi.fn(),
    updateMidiFxBypass: vi.fn(),
    updateMidiFxParam: vi.fn(),
    wireSidechainRoute: vi.fn(),
    isDeviceCarriedByNativeSession: vi.fn(() => false),
    sendNativeLiveMidiControl: () => Promise.resolve(true),
    sendNativeLiveMidiNote: () => Promise.resolve(true),
}));

function installEngineDevice(device: Device, trackId = 'track-1'): void {
    const strip = readAudioEngine().ensureTrackStrip(trackId);
    const node = new AudioContext().createGain();
    strip.deviceNodes.push({
        deviceId: device.id,
        type: device.type,
        nodes: [node],
        inputNode: node,
        outputNode: node,
        controller: {
            setParam: (paramId, value) => {
                engineWrites.push({ trackId, deviceId: device.id, paramId, value });
                afterEngineWrite?.();
            },
        },
    });
}

function testTrack(devices: Device[]): Track {
    return {
        id: 'track-1',
        name: 'Guitar',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#00ff88',
        clips: [],
        devices,
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
    };
}

const synth: Device = {
    id: 'synth-1',
    name: 'Synth',
    type: 'builtin-synth',
    bypassed: false,
    parameterValues: { detune: 5, gain: 0.3, filterCutoff: 5000 },
};
const compressor: Device = {
    id: 'compressor-1',
    name: 'Compressor',
    type: 'builtin-compressor',
    bypassed: false,
    parameterValues: { 'comp-threshold': -20, 'comp-ratio': 4 },
};
const GLUTEN_ID = 'gluten-1';
function placeGluten(parameterValues: Record<string, number>): void {
    const gluten: Device = { id: GLUTEN_ID, name: 'Gluten', type: 'gluten', bypassed: false, parameterValues };
    installEngineDevice(gluten);
    trackStore.set({ tracks: [testTrack([gluten, compressor])], selectedTrackId: 'track-1', ghostClips: [] });
    settlePendingProjectWritesAndCaptureRevision();
}
function values(deviceId = synth.id): Record<string, number> {
    const device = trackStore.value?.tracks[0]?.devices.find((candidate) => candidate.id === deviceId);
    if (!device) {
        throw new Error(`Missing fixture device ${deviceId}`);
    }
    return device.parameterValues;
}
function rawValues(deviceId = synth.id): Record<string, number> | undefined {
    return getCrdtDoc<{ tracks: { tracks: Track[] } }>('root')?.tracks.tracks[0]?.devices.find(
        (device) => device.id === deviceId
    )?.parameterValues;
}
function depth(): number {
    return undoStore.value?.past.length ?? 0;
}
function writes(deviceId = synth.id): number[] {
    return engineWrites.filter((write) => write.deviceId === deviceId).map((write) => write.value);
}
function Control({
    deviceId = synth.id,
    paramId = 'detune',
    displayed,
}: {
    deviceId?: string;
    paramId?: string;
    displayed?: Device;
}) {
    const state = useStore(trackStore, { tracks: [], selectedTrackId: null });
    const device = displayed ?? state.tracks[0]?.devices.find((candidate) => candidate.id === deviceId);
    if (!device) {
        return null;
    }
    const param = getPluginById(device.type)?.parameters.find((candidate) => candidate.id === paramId);
    if (!param) {
        throw new Error(`Missing declared parameter ${paramId}`);
    }
    return <DeviceParameterControl device={device} param={param} trackId="track-1" />;
}
async function activateProject(): Promise<void> {
    const transition = runProjectLoadTransaction();
    expect(await transition.prepare()).toBe(true);
    expect(transition.activate()).toBe(true);
}
function setRepairRequired(): void {
    agentProjectRepairStateStore.set({
        audioGraphValid: false,
        detectedRevision: 'repair-revision',
        inspectionAvailable: true,
        projectInvariantsValid: false,
        rawProjectRetained: true,
        repairCandidates: [],
        status: 'repair-required',
    });
}
function knob(): HTMLElement {
    return screen.getByRole('slider', { name: 'Detune' });
}
function capturePointer(element: HTMLElement): void {
    Object.defineProperties(element, {
        setPointerCapture: { configurable: true, value: vi.fn() },
        releasePointerCapture: { configurable: true, value: vi.fn() },
        hasPointerCapture: { configurable: true, value: () => true },
    });
}
function beginKnob(element = knob()): void {
    capturePointer(element);
    fireEvent.pointerDown(element, { button: 0, pointerId: 1, clientY: 100 });
}
function moveKnob(clientY: number, element = knob()): void {
    fireEvent.pointerMove(element, { pointerId: 1, clientY });
}
function endKnob(element = knob()): void {
    fireEvent.pointerUp(element, { pointerId: 1 });
}
async function expectCommitted(
    paramId: string,
    value: number,
    historyDepth: number,
    deviceId = synth.id
): Promise<void> {
    await waitFor(() => {
        expect(values(deviceId)[paramId]).toBe(value);
        expect(rawValues(deviceId)?.[paramId]).toBe(value);
        expect(depth()).toBe(historyDepth);
    });
}
function installMidiDetuneMapping(): void {
    const sample = createMappedDeviceParameterCoordinator(beginMappedDeviceParameterGesture);
    setMidiLearnDependencies({
        setTrackGainArrangement: () => {},
        setTrackPanArrangement: () => {},
        setDeviceParameter: sample,
        setFermenterMappedParam: () => {},
        findFermenterDevice: () => undefined,
        recordAutomationValue: () => {},
        getTransportIsPlaying: () => false,
        getTransportPlayheadPosition: () => 0,
        getAllTracks: () => [],
        resolveDeviceParameterRange: () => null,
        resolveFermenterParameterRange: () => null,
    });
    midiLearnStore.set({
        mappingsSchemaVersion: 1,
        isLearning: false,
        learningTarget: null,
        mappings: [
            {
                id: 'detune-mapping',
                channel: 0,
                cc: 74,
                targetType: 'deviceParam',
                deviceId: synth.id,
                paramId: 'detune',
                minValue: 0,
                maxValue: 100,
            },
        ],
    });
}

function sliderTrack(): HTMLElement {
    const root = screen.getByRole('slider', { name: 'Threshold' }).closest('[data-slot="slider"]');
    if (!(root instanceof HTMLElement)) {
        throw new TypeError('Missing real Slider root');
    }
    capturePointer(root);
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({
        x: 0,
        y: 0,
        top: 0,
        bottom: 20,
        left: 0,
        right: 100,
        width: 100,
        height: 20,
        toJSON: () => ({}),
    });
    return root;
}

const beginMappedDeviceParameterGesture = createMappedDeviceParameterGesture({
    captureRuntimeAuthority: captureDeviceParameterRuntimeWriteAuthority,
    captureRecordingAuthority: captureTouchAutomationRecordingAuthority,
});

describe('Inspector continuous parameter gestures through real history', () => {
    initEngineDeviceCollaborators();
    beforeEach(async () => {
        engineWrites.length = 0;
        afterEngineWrite = null;
        vi.clearAllMocks();
        vi.mocked(isDeviceCarriedByNativeSession).mockReturnValue(false);
        Object.assign(readAudioEngine().context, createMockAudioContext());
        vi.spyOn(readAudioEngine(), 'updateDeviceParam');
        readAudioEngine().ensureTrackStrip('track-1').deviceNodes.length = 0;
        installEngineDevice(synth);
        installEngineDevice(compressor);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Inspector gestures');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' as const }),
            clear: () => undefined,
        });
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        await activateProject();
        trackStore.set({
            tracks: [testTrack([structuredClone(synth), structuredClone(compressor)])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        automationStore.set({ lanes: [] });
        transportStore.set({ ...defaultTransportState, isPlaying: false });
        const context = new AudioContext();
        vi.mocked(getAudioContext).mockReturnValue(context);
        recordingContext = context;
        setAutomationRecordingDependencies({
            getAudioContext: getRecordingContext,
            getMixLatencySeconds: getNoCompensationDelay,
        });
        settlePendingProjectWritesAndCaptureRevision();
    });
    afterEach(() => {
        cleanup();
        afterEngineWrite = null;
        stopAutomationRecording();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        automationStore.set({ lanes: [] });
        agentProjectRepairStateStore.set(null);
        transportStore.set({ ...defaultTransportState, isPlaying: false });
        setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => null });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        vi.restoreAllMocks();
    });

    it('keeps a later MIDI burst responsive while the earlier project commit waits', async () => {
        const sample = createMappedDeviceParameterCoordinator(beginMappedDeviceParameterGesture);
        setMidiLearnDependencies({
            setTrackGainArrangement: () => {},
            setTrackPanArrangement: () => {},
            setDeviceParameter: sample,
            setFermenterMappedParam: () => {},
            findFermenterDevice: () => undefined,
            recordAutomationValue: () => {},
            getTransportIsPlaying: () => false,
            getTransportPlayheadPosition: () => 0,
            getAllTracks: () => [],
            resolveDeviceParameterRange: () => null,
            resolveFermenterParameterRange: () => null,
        });
        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            isLearning: false,
            learningTarget: null,
            mappings: [
                {
                    id: 'm1',
                    channel: 0,
                    cc: 74,
                    targetType: 'deviceParam',
                    deviceId: synth.id,
                    paramId: 'detune',
                    minValue: 0,
                    maxValue: 100,
                    scaleMode: 'linear',
                },
            ],
        });
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const snapshot = transactSnapshot(async () => {
            entered.resolve();
            await release.promise;
        });
        vi.useFakeTimers();
        try {
            await entered.promise;
            handleMidiMessage(0, 74, 32, 0.25);
            await vi.advanceTimersByTimeAsync(250);
            expect(rawValues()?.detune).toBe(5);
            handleMidiMessage(0, 74, 83, 0.65);
            expect(writes()).toEqual([25, 65]);
            release.resolve();
            await snapshot;
            await vi.advanceTimersByTimeAsync(0);
            expect(rawValues()?.detune).toBe(25);
            expect(depth()).toBe(1);
            expect(writes()).toEqual([25, 65]);
            await vi.advanceTimersByTimeAsync(250);
            vi.useRealTimers();
            await expectCommitted('detune', 65, 2);
            await act(() => undo());
            expect(rawValues()?.detune).toBe(25);
            await act(() => undo());
            expect(rawValues()?.detune).toBe(5);
        } finally {
            release.resolve();
            await snapshot;
            vi.useRealTimers();
            midiLearnStore.set(null);
        }
    });

    it('settles a later MIDI movement after an unchanged held predecessor', async () => {
        installMidiDetuneMapping();
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const snapshot = transactSnapshot(async () => {
            entered.resolve();
            await release.promise;
        });
        vi.useFakeTimers();
        try {
            await entered.promise;
            handleMidiMessage(0, 74, 6, 0.05);
            await vi.advanceTimersByTimeAsync(250);
            handleMidiMessage(0, 74, 83, 0.65);
            expect(writes()).toEqual([5, 65]);
            await vi.advanceTimersByTimeAsync(250);
            release.resolve();
            await snapshot;
            vi.useRealTimers();
            await expectCommitted('detune', 65, 1);
            await act(() => undo());
            expect(rawValues()?.detune).toBe(5);
        } finally {
            release.resolve();
            await snapshot;
            vi.useRealTimers();
            midiLearnStore.set(null);
        }
    });

    it('keeps a newer MIDI Threshold preview while an earlier Amount settles', async () => {
        placeGluten({ amount: 50, threshold: -18, ratio: 4 });
        const sample = createMappedDeviceParameterCoordinator(beginMappedDeviceParameterGesture);
        setMidiLearnDependencies({
            setTrackGainArrangement: () => {},
            setTrackPanArrangement: () => {},
            setDeviceParameter: sample,
            setFermenterMappedParam: () => {},
            findFermenterDevice: () => undefined,
            recordAutomationValue: () => {},
            getTransportIsPlaying: () => false,
            getTransportPlayheadPosition: () => 0,
            getAllTracks: () => [],
            resolveDeviceParameterRange: () => null,
            resolveFermenterParameterRange: () => null,
        });
        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            isLearning: false,
            learningTarget: null,
            mappings: [
                {
                    id: 'amount',
                    channel: 0,
                    cc: 20,
                    targetType: 'deviceParam',
                    deviceId: GLUTEN_ID,
                    paramId: 'amount',
                    minValue: 0,
                    maxValue: 100,
                },
                {
                    id: 'threshold',
                    channel: 0,
                    cc: 21,
                    targetType: 'deviceParam',
                    deviceId: GLUTEN_ID,
                    paramId: 'threshold',
                    minValue: -60,
                    maxValue: 0,
                },
            ],
        });
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const snapshot = transactSnapshot(async () => {
            entered.resolve();
            await release.promise;
        });
        vi.useFakeTimers();
        try {
            await entered.promise;
            handleMidiMessage(0, 20, 127);
            await vi.advanceTimersByTimeAsync(250);
            handleMidiMessage(0, 21, 127);
            const thresholdWrites = () =>
                engineWrites.filter((write) => write.deviceId === GLUTEN_ID && write.paramId === 'threshold');
            expect(thresholdWrites().at(-1)?.value).toBe(0);
            release.resolve();
            await snapshot;
            await vi.advanceTimersByTimeAsync(0);
            expect(rawValues(GLUTEN_ID)?.amount).toBe(100);
            expect(thresholdWrites().at(-1)?.value).toBe(0);
            await vi.advanceTimersByTimeAsync(250);
            vi.useRealTimers();
            await waitFor(() => expect(rawValues(GLUTEN_ID)?.threshold).toBe(0));
            expect(thresholdWrites().at(-1)?.value).toBe(0);
            await act(() => undo());
            expect(rawValues(GLUTEN_ID)?.threshold).toBe(-40);
            await act(() => undo());
            expect(rawValues(GLUTEN_ID)?.threshold).toBe(-18);
        } finally {
            release.resolve();
            await snapshot;
            vi.useRealTimers();
            midiLearnStore.set(null);
        }
    });

    it.each([false, true])(
        'settles an earlier MIDI Threshold while a newer linked Amount previews (sealed: %s)',
        async (sealed) => {
            placeGluten({ amount: 50, threshold: -18, ratio: 4 });
            const sample = createMappedDeviceParameterCoordinator(beginMappedDeviceParameterGesture);
            setMidiLearnDependencies({
                setTrackGainArrangement: () => {},
                setTrackPanArrangement: () => {},
                setDeviceParameter: sample,
                setFermenterMappedParam: () => {},
                findFermenterDevice: () => undefined,
                recordAutomationValue: () => {},
                getTransportIsPlaying: () => false,
                getTransportPlayheadPosition: () => 0,
                getAllTracks: () => [],
                resolveDeviceParameterRange: () => null,
                resolveFermenterParameterRange: () => null,
            });
            midiLearnStore.set({
                mappingsSchemaVersion: 1,
                isLearning: false,
                learningTarget: null,
                mappings: [
                    {
                        id: 'amount',
                        channel: 0,
                        cc: 20,
                        targetType: 'deviceParam',
                        deviceId: GLUTEN_ID,
                        paramId: 'amount',
                        minValue: 0,
                        maxValue: 100,
                    },
                    {
                        id: 'threshold',
                        channel: 0,
                        cc: 21,
                        targetType: 'deviceParam',
                        deviceId: GLUTEN_ID,
                        paramId: 'threshold',
                        minValue: -60,
                        maxValue: 0,
                    },
                ],
            });
            const entered = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            const snapshot = transactSnapshot(async () => {
                entered.resolve();
                await release.promise;
            });
            vi.useFakeTimers();
            try {
                await entered.promise;
                handleMidiMessage(0, 21, 127);
                if (sealed) {
                    await vi.advanceTimersByTimeAsync(250);
                }
                handleMidiMessage(0, 20, 127);
                const thresholdWrites = () =>
                    engineWrites.filter((write) => write.deviceId === GLUTEN_ID && write.paramId === 'threshold');
                const thresholdDuringAmount = thresholdWrites().at(-1)?.value;
                expect(thresholdDuringAmount).toBe(-40);
                release.resolve();
                await snapshot;
                await vi.advanceTimersByTimeAsync(0);
                expect(rawValues(GLUTEN_ID)).toEqual({ amount: 50, threshold: 0, ratio: 4 });
                expect(thresholdWrites().at(-1)?.value).toBe(thresholdDuringAmount);
                await vi.advanceTimersByTimeAsync(250);
                vi.useRealTimers();
                await waitFor(() => expect(rawValues(GLUTEN_ID)).toEqual({ amount: 100, threshold: -40, ratio: 8 }));
                await act(() => undo());
                expect(rawValues(GLUTEN_ID)).toEqual({ amount: 50, threshold: 0, ratio: 4 });
                await act(() => undo());
                expect(rawValues(GLUTEN_ID)).toEqual({ amount: 50, threshold: -18, ratio: 4 });
            } finally {
                release.resolve();
                await snapshot;
                vi.useRealTimers();
                midiLearnStore.set(null);
            }
        }
    );

    it('restores owned Ratio without disturbing a newer Threshold when Amount is refused', async () => {
        setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => 1 });
        placeGluten({ amount: 50, threshold: -18, ratio: 4 });
        const track = trackStore.value!.tracks[0]!;
        trackStore.set({ ...trackStore.value!, tracks: [{ ...track, automationMode: 'write' }] });
        transportStore.set({ ...defaultTransportState, isPlaying: true });
        settlePendingProjectWritesAndCaptureRevision();
        const recording = vi.spyOn(automationUseCases, 'recordAutomationValue');
        const sample = createMappedDeviceParameterCoordinator(beginMappedDeviceParameterGesture);
        setMidiLearnDependencies({
            setTrackGainArrangement: () => {},
            setTrackPanArrangement: () => {},
            setDeviceParameter: sample,
            setFermenterMappedParam: () => {},
            findFermenterDevice: () => undefined,
            recordAutomationValue: () => {},
            getTransportIsPlaying: () => false,
            getTransportPlayheadPosition: () => 0,
            getAllTracks: () => [],
            resolveDeviceParameterRange: () => null,
            resolveFermenterParameterRange: () => null,
        });
        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            isLearning: false,
            learningTarget: null,
            mappings: [
                {
                    id: 'amount',
                    channel: 0,
                    cc: 20,
                    targetType: 'deviceParam',
                    deviceId: GLUTEN_ID,
                    paramId: 'amount',
                    minValue: 0,
                    maxValue: 100,
                },
                {
                    id: 'threshold',
                    channel: 0,
                    cc: 21,
                    targetType: 'deviceParam',
                    deviceId: GLUTEN_ID,
                    paramId: 'threshold',
                    minValue: -60,
                    maxValue: 0,
                },
            ],
        });
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const snapshot = transactSnapshot(async () => {
            entered.resolve();
            await release.promise;
        });
        vi.useFakeTimers();
        try {
            await entered.promise;
            handleMidiMessage(0, 20, 127);
            await vi.advanceTimersByTimeAsync(250);
            handleMidiMessage(0, 21, 127);
            const thresholdWrites = () =>
                engineWrites.filter((write) => write.deviceId === GLUTEN_ID && write.paramId === 'threshold');
            expect(thresholdWrites().at(-1)?.value).toBe(0);
            expect(recording).toHaveBeenCalledTimes(2);
            setRepairRequired();
            release.resolve();
            await snapshot;
            vi.useRealTimers();
            await waitFor(() => {
                const ratioWrites = engineWrites.filter(
                    (write) => write.deviceId === GLUTEN_ID && write.paramId === 'ratio'
                );
                expect(ratioWrites.at(-1)?.value).toBe(4);
            });
            expect(thresholdWrites().at(-1)?.value).toBe(0);
            expect(rawValues(GLUTEN_ID)).toEqual({ amount: 50, threshold: -18, ratio: 4 });
            expect(recording).toHaveBeenCalledTimes(2);
        } finally {
            release.resolve();
            await snapshot;
            vi.useRealTimers();
            midiLearnStore.set(null);
        }
    });

    it('preserves an independently committed Threshold while a MIDI Amount gesture is open', async () => {
        placeGluten({ amount: 50, threshold: -18, ratio: 4 });
        const sample = createMappedDeviceParameterCoordinator(beginMappedDeviceParameterGesture);
        setMidiLearnDependencies({
            setTrackGainArrangement: () => {},
            setTrackPanArrangement: () => {},
            setDeviceParameter: sample,
            setFermenterMappedParam: () => {},
            findFermenterDevice: () => undefined,
            recordAutomationValue: () => {},
            getTransportIsPlaying: () => false,
            getTransportPlayheadPosition: () => 0,
            getAllTracks: () => [],
            resolveDeviceParameterRange: () => null,
            resolveFermenterParameterRange: () => null,
        });
        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            isLearning: false,
            learningTarget: null,
            mappings: [
                {
                    id: 'amount',
                    channel: 0,
                    cc: 20,
                    targetType: 'deviceParam',
                    deviceId: GLUTEN_ID,
                    paramId: 'amount',
                    minValue: 0,
                    maxValue: 100,
                },
            ],
        });
        const previewKey = JSON.stringify([captureProjectRootIdentity(), 'track-1', GLUTEN_ID, 'amount']);
        vi.useFakeTimers();
        try {
            handleMidiMessage(0, 20, 127);
            expect(rawValues(GLUTEN_ID)).toEqual({ amount: 50, threshold: -18, ratio: 4 });
            await executeUserAppAction({
                type: 'setDeviceParameter',
                payload: { deviceId: GLUTEN_ID, paramId: 'threshold', value: -10 },
            });
            expect(rawValues(GLUTEN_ID)).toEqual({ amount: 50, threshold: -10, ratio: 4 });
            expect(values(GLUTEN_ID)).toEqual({ amount: 50, threshold: -10, ratio: 4 });
            expect(depth()).toBe(1);
            await vi.advanceTimersByTimeAsync(250);
            vi.useRealTimers();
            await waitFor(() => expect(readDeviceParameterPreview(previewKey)).toBeUndefined());
            expect(rawValues(GLUTEN_ID)?.threshold).toBe(-10);
            expect(rawValues(GLUTEN_ID)).toEqual({ amount: 50, threshold: -10, ratio: 4 });
            expect(values(GLUTEN_ID)).toEqual({ amount: 50, threshold: -10, ratio: 4 });
            expect(
                engineWrites.findLast((write) => write.deviceId === GLUTEN_ID && write.paramId === 'threshold')?.value
            ).toBe(-10);
            expect(depth()).toBe(1);
        } finally {
            vi.useRealTimers();
            midiLearnStore.set(null);
        }
    });

    it('groups linked Gluten Amount and Threshold on one controller and restores both on undo', async () => {
        placeGluten({ amount: 50, threshold: -18, ratio: 4 });
        const sample = createMappedDeviceParameterCoordinator(beginMappedDeviceParameterGesture);
        setMidiLearnDependencies({
            setTrackGainArrangement: () => {},
            setTrackPanArrangement: () => {},
            setDeviceParameter: sample,
            setFermenterMappedParam: () => {},
            findFermenterDevice: () => undefined,
            recordAutomationValue: () => {},
            getTransportIsPlaying: () => false,
            getTransportPlayheadPosition: () => 0,
            getAllTracks: () => [],
            resolveDeviceParameterRange: () => null,
            resolveFermenterParameterRange: () => null,
        });
        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            isLearning: false,
            learningTarget: null,
            mappings: [
                {
                    id: 'amount',
                    channel: 0,
                    cc: 20,
                    targetType: 'deviceParam',
                    deviceId: GLUTEN_ID,
                    paramId: 'amount',
                    minValue: 0,
                    maxValue: 100,
                },
                {
                    id: 'threshold',
                    channel: 0,
                    cc: 20,
                    targetType: 'deviceParam',
                    deviceId: GLUTEN_ID,
                    paramId: 'threshold',
                    minValue: -60,
                    maxValue: 0,
                },
            ],
        });
        try {
            handleMidiMessage(0, 20, 64, 0.5);
            handleMidiMessage(0, 20, 127);
            await waitFor(() => {
                expect(values(GLUTEN_ID)).toEqual({ amount: 100, threshold: 0, ratio: 8 });
                expect(rawValues(GLUTEN_ID)).toEqual({ amount: 100, threshold: 0, ratio: 8 });
            });
            const thresholdWrites = engineWrites.filter(
                (write) => write.deviceId === GLUTEN_ID && write.paramId === 'threshold'
            );
            expect(thresholdWrites.at(-1)?.value).toBe(0);
            await act(() => undo());
            expect(values(GLUTEN_ID)).toEqual({ amount: 50, threshold: -18, ratio: 4 });
            expect(rawValues(GLUTEN_ID)).toEqual({ amount: 50, threshold: -18, ratio: 4 });
            await act(() => redo());
            expect(values(GLUTEN_ID)).toEqual({ amount: 100, threshold: 0, ratio: 8 });
            expect(rawValues(GLUTEN_ID)).toEqual({ amount: 100, threshold: 0, ratio: 8 });
        } finally {
            midiLearnStore.set(null);
        }
    });

    it.each([false, true])(
        'keeps the Threshold-first controller preview when linked Amount returns unchanged (moved: %s)',
        async (moved) => {
            placeGluten({ amount: 50, threshold: -18, ratio: 4 });
            const sample = createMappedDeviceParameterCoordinator(beginMappedDeviceParameterGesture);
            setMidiLearnDependencies({
                setTrackGainArrangement: () => {},
                setTrackPanArrangement: () => {},
                setDeviceParameter: sample,
                setFermenterMappedParam: () => {},
                findFermenterDevice: () => undefined,
                recordAutomationValue: () => {},
                getTransportIsPlaying: () => false,
                getTransportPlayheadPosition: () => 0,
                getAllTracks: () => [],
                resolveDeviceParameterRange: () => null,
                resolveFermenterParameterRange: () => null,
            });
            midiLearnStore.set({
                mappingsSchemaVersion: 1,
                isLearning: false,
                learningTarget: null,
                mappings: [
                    {
                        id: 'threshold',
                        channel: 0,
                        cc: 20,
                        targetType: 'deviceParam',
                        deviceId: GLUTEN_ID,
                        paramId: 'threshold',
                        minValue: -60,
                        maxValue: 0,
                    },
                    {
                        id: 'amount',
                        channel: 0,
                        cc: 20,
                        targetType: 'deviceParam',
                        deviceId: GLUTEN_ID,
                        paramId: 'amount',
                        minValue: 0,
                        maxValue: 100,
                    },
                ],
            });
            try {
                let movedThreshold: number | undefined;
                let movedRatio: number | undefined;
                if (moved) {
                    handleMidiMessage(0, 20, 127, 1);
                    movedThreshold = engineWrites.findLast(
                        (write) => write.deviceId === GLUTEN_ID && write.paramId === 'threshold'
                    )?.value;
                    movedRatio = engineWrites.findLast(
                        (write) => write.deviceId === GLUTEN_ID && write.paramId === 'ratio'
                    )?.value;
                }
                expect(movedThreshold).toBe(moved ? -40 : undefined);
                expect(movedRatio).toBe(moved ? 8 : undefined);
                handleMidiMessage(0, 20, 64, 0.5);
                const thresholdWrite = engineWrites.findLast(
                    (write) => write.deviceId === GLUTEN_ID && write.paramId === 'threshold'
                );
                expect(thresholdWrite?.value).toBe(-30);
                expect(rawValues(GLUTEN_ID)).toEqual({ amount: 50, threshold: -18, ratio: 4 });
                await waitFor(() => {
                    expect(rawValues(GLUTEN_ID)).toEqual({ amount: 50, threshold: -30, ratio: 4 });
                    expect(depth()).toBe(1);
                });
                await act(() => undo());
                expect(rawValues(GLUTEN_ID)).toEqual({ amount: 50, threshold: -18, ratio: 4 });
            } finally {
                midiLearnStore.set(null);
            }
        }
    );

    it('discards a live MIDI gesture after a same-id project replacement', async () => {
        installMidiDetuneMapping();
        const previewKey = JSON.stringify([captureProjectRootIdentity(), 'track-1', synth.id, 'detune']);
        try {
            handleMidiMessage(0, 74, 32, 0.25);
            expect(readDeviceParameterPreview(previewKey)?.value).toBe(25);
            expect(rawValues()?.detune).toBe(5);
            await activateProject();
            engineWrites.length = 0;
            await waitFor(() => expect(readDeviceParameterPreview(previewKey)).toBeUndefined());
            expect(values().detune).toBe(5);
            expect(rawValues()?.detune).toBe(5);
            expect(depth()).toBe(0);
            expect(writes()).toEqual([]);
        } finally {
            midiLearnStore.set(null);
        }
    });

    it('accepts a matching MIDI control in the replacement project before the old idle timer', async () => {
        installMidiDetuneMapping();
        const mapping = midiLearnStore.value;
        if (!mapping) {
            throw new Error('Missing MIDI mapping');
        }
        vi.useFakeTimers();
        try {
            handleMidiMessage(0, 74, 32, 0.25);
            expect(writes()).toEqual([25]);
            expect(rawValues()?.detune).toBe(5);
            await activateProject();
            midiLearnStore.set(mapping);
            expect(midiLearnStore.value?.mappings).toEqual(mapping.mappings);
            engineWrites.length = 0;
            handleMidiMessage(0, 74, 83, 0.65);
            expect(writes()).toEqual([65]);
            await vi.advanceTimersByTimeAsync(250);
            vi.useRealTimers();
            await expectCommitted('detune', 65, 1);
            await act(() => undo());
            expect(rawValues()?.detune).toBe(5);
            expect(depth()).toBe(0);
        } finally {
            vi.useRealTimers();
            midiLearnStore.set(null);
        }
    });

    it('accepts a replacement-project MIDI control while an old sealed gesture waits', async () => {
        installMidiDetuneMapping();
        const mapping = midiLearnStore.value;
        if (!mapping) {
            throw new Error('Missing MIDI mapping');
        }
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const snapshot = transactSnapshot(async () => {
            entered.resolve();
            await release.promise;
        });
        vi.useFakeTimers();
        try {
            await entered.promise;
            handleMidiMessage(0, 74, 32, 0.25);
            expect(writes()).toEqual([25]);
            await vi.advanceTimersByTimeAsync(250);
            await activateProject();
            midiLearnStore.set(mapping);
            engineWrites.length = 0;
            handleMidiMessage(0, 74, 83, 0.65);
            expect(writes()).toEqual([65]);
            await vi.advanceTimersByTimeAsync(250);
            release.resolve();
            await snapshot;
            vi.useRealTimers();
            await expectCommitted('detune', 65, 1);
            await act(() => undo());
            expect(rawValues()?.detune).toBe(5);
            expect(depth()).toBe(0);
        } finally {
            release.resolve();
            await snapshot;
            vi.useRealTimers();
            midiLearnStore.set(null);
        }
    });

    it.each(['write', 'touch'] as const)(
        'records MIDI physical samples once in %s mode without an idle or replay sample',
        async (mode) => {
            let beat = 1;
            const recording = vi.spyOn(automationUseCases, 'recordAutomationValue');
            setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => beat });
            trackStore.set({
                ...trackStore.value!,
                tracks: [{ ...testTrack([structuredClone(synth)]), automationMode: mode }],
            });
            transportStore.set({ ...defaultTransportState, isPlaying: true });
            settlePendingProjectWritesAndCaptureRevision();
            installMidiDetuneMapping();
            try {
                handleMidiMessage(0, 74, 32, 0.25);
                beat = 2;
                handleMidiMessage(0, 74, 83, 0.65);
                const samples = [
                    ['track-1', 'synth-1:detune', 25, 1, expect.any(Symbol)],
                    ['track-1', 'synth-1:detune', 65, 2, expect.any(Symbol)],
                ];
                expect(recording.mock.calls).toEqual(samples);
                expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(true);
                await expectCommitted('detune', 65, 1);
                expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(mode === 'write');
                expect(recording.mock.calls).toEqual(samples);
                await act(() => undo());
                expect(rawValues()?.detune).toBe(5);
                await act(() => redo());
                expect(rawValues()?.detune).toBe(65);
                expect(recording.mock.calls).toEqual(samples);
            } finally {
                midiLearnStore.set(null);
            }
        }
    );

    it('previews every real Synth pointer sample without truth writes, then commits one undo entry', async () => {
        render(<Control />);
        const revision = settlePendingProjectWritesAndCaptureRevision();
        beginKnob();
        for (const y of [85, 70, 55]) {
            moveKnob(y);
            expect(values().detune).toBe(5);
            expect(rawValues()?.detune).toBe(5);
            expect(depth()).toBe(0);
            expect(settlePendingProjectWritesAndCaptureRevision()).toBe(revision);
        }
        expect(writes()).toEqual([25, 45, 65]);
        expect(knob()).toHaveAttribute('aria-valuenow', '65');
        endKnob();
        await expectCommitted('detune', 65, 1);
        expect(writes()).toEqual([25, 45, 65, 65, 65]);
        await act(() => undo());
        expect(rawValues()?.detune).toBe(5);
        expect(values().detune).toBe(5);
        expect(knob()).toHaveAttribute('aria-valuenow', '5');
        expect(writes().at(-1)).toBe(5);
        await act(() => redo());
        expect(rawValues()?.detune).toBe(65);
        expect(writes().at(-1)).toBe(65);
    });

    it('coalesces a real Compressor dB slider drag and keeps its controlled readout live', async () => {
        render(<Control deviceId={compressor.id} paramId="comp-threshold" />);
        const root = sliderTrack();
        const revision = settlePendingProjectWritesAndCaptureRevision();
        fireEvent.pointerDown(root, { button: 0, pointerId: 2, clientX: 40, clientY: 10 });
        fireEvent.pointerMove(root, { pointerId: 2, clientX: 80, clientY: 10 });
        fireEvent.pointerMove(root, { pointerId: 2, clientX: 20, clientY: 10 });
        expect(writes(compressor.id)).toEqual([-36, expect.closeTo(-12, 12), -48]);
        const readouts = screen.getAllByText('-48.0 dB');
        expect(readouts).toHaveLength(1);
        expect(readouts[0]).toBeVisible();
        expect(rawValues(compressor.id)?.['comp-threshold']).toBe(-20);
        expect(settlePendingProjectWritesAndCaptureRevision()).toBe(revision);
        expect(depth()).toBe(0);
        fireEvent.pointerUp(root, { pointerId: 2 });
        fireEvent.blur(screen.getByRole('slider', { name: 'Threshold' }));
        await expectCommitted('comp-threshold', -48, 1, compressor.id);
        await act(() => undo());
        expect(values(compressor.id)['comp-threshold']).toBe(-20);
        expect(rawValues(compressor.id)?.['comp-threshold']).toBe(-20);
        expect(writes(compressor.id).at(-1)).toBe(-20);
        await act(() => redo());
        expect(rawValues(compressor.id)?.['comp-threshold']).toBe(-48);
    });

    it('settles Compressor Threshold with End before blur through project, engine, and undo history', async () => {
        const view = render(<Control deviceId={compressor.id} paramId="comp-threshold" />);
        const slider = screen.getByRole('slider', { name: 'Threshold' });

        fireEvent.keyDown(slider, { key: 'End' });
        await expectCommitted('comp-threshold', 0, 1, compressor.id);
        expect(screen.getAllByText('0.0 dB')).toHaveLength(1);
        expect(writes(compressor.id).at(-1)).toBe(0);

        await act(() => undo());
        expect(values(compressor.id)['comp-threshold']).toBe(-20);
        expect(rawValues(compressor.id)?.['comp-threshold']).toBe(-20);
        expect(writes(compressor.id).at(-1)).toBe(-20);
        await act(() => redo());
        expect(values(compressor.id)['comp-threshold']).toBe(0);
        expect(rawValues(compressor.id)?.['comp-threshold']).toBe(0);
        expect(writes(compressor.id).at(-1)).toBe(0);
        expect(depth()).toBe(1);

        fireEvent.blur(slider);
        view.unmount();
        expect(depth()).toBe(1);
    });

    it('settles End during a held pointer preview before release and replays the terminal value', async () => {
        const view = render(<Control deviceId={compressor.id} paramId="comp-threshold" />);
        const root = sliderTrack();
        const slider = screen.getByRole('slider', { name: 'Threshold' });
        fireEvent.pointerDown(root, { button: 0, pointerId: 2, clientX: 40, clientY: 10 });
        fireEvent.pointerMove(root, { pointerId: 2, clientX: 20, clientY: 10 });
        expect(rawValues(compressor.id)?.['comp-threshold']).toBe(-20);
        expect(values(compressor.id)['comp-threshold']).toBe(-20);
        expect(screen.getAllByText('-48.0 dB')).toHaveLength(1);
        expect(depth()).toBe(0);

        fireEvent.keyDown(slider, { key: 'End' });
        await expectCommitted('comp-threshold', 0, 1, compressor.id);
        expect(screen.getAllByText('0.0 dB')).toHaveLength(1);
        expect(writes(compressor.id)).toEqual([-36, -48, -20, 0, 0, 0]);
        await act(() => undo());
        expect(rawValues(compressor.id)?.['comp-threshold']).toBe(-20);
        expect(values(compressor.id)['comp-threshold']).toBe(-20);
        expect(writes(compressor.id).at(-1)).toBe(-20);
        await act(() => redo());
        expect(rawValues(compressor.id)?.['comp-threshold']).toBe(0);
        expect(values(compressor.id)['comp-threshold']).toBe(0);
        expect(screen.getAllByText('0.0 dB')).toHaveLength(1);
        expect(writes(compressor.id).at(-1)).toBe(0);
        const completedWrites = writes(compressor.id);

        fireEvent.pointerUp(root, { pointerId: 2 });
        fireEvent.keyDown(slider, { key: 'End' });
        fireEvent.blur(slider);
        view.unmount();
        await act(async () => {
            await executeUserAppAction({
                type: 'setDeviceParameter',
                payload: {
                    deviceId: compressor.id,
                    paramId: 'comp-ratio',
                    value: 4,
                    automationRecordingPolicy: 'suppressed',
                },
            });
        });
        expect(depth()).toBe(1);
        expect(rawValues(compressor.id)?.['comp-threshold']).toBe(0);
        expect(writes(compressor.id)).toEqual(completedWrites);
        await act(() => undo());
        expect(rawValues(compressor.id)?.['comp-threshold']).toBe(-20);
    });

    it('keeps Home, arrow and End entries independent through replay and drained cleanup', async () => {
        const view = render(<Control deviceId={compressor.id} paramId="comp-threshold" />);
        const slider = screen.getByRole('slider', { name: 'Threshold' });
        fireEvent.keyDown(slider, { key: 'Home' });
        await expectCommitted('comp-threshold', -60, 1, compressor.id);
        fireEvent.keyDown(slider, { key: 'ArrowRight' });
        await expectCommitted('comp-threshold', -59.7, 2, compressor.id);
        fireEvent.keyDown(slider, { key: 'End' });
        await expectCommitted('comp-threshold', 0, 3, compressor.id);
        for (const value of [-59.7, -60, -20]) {
            await act(() => undo());
            expect(rawValues(compressor.id)?.['comp-threshold']).toBe(value);
            expect(values(compressor.id)['comp-threshold']).toBe(value);
            expect(writes(compressor.id).at(-1)).toBe(value);
        }
        for (const value of [-60, -59.7, 0]) {
            await act(() => redo());
            expect(rawValues(compressor.id)?.['comp-threshold']).toBe(value);
            expect(values(compressor.id)['comp-threshold']).toBe(value);
            expect(writes(compressor.id).at(-1)).toBe(value);
        }
        fireEvent.keyDown(slider, { key: 'End' });
        fireEvent.blur(slider);
        view.unmount();
        await act(async () => {
            await executeUserAppAction({
                type: 'setDeviceParameter',
                payload: {
                    deviceId: compressor.id,
                    paramId: 'comp-ratio',
                    value: 4,
                    automationRecordingPolicy: 'suppressed',
                },
            });
        });
        expect(depth()).toBe(3);
        expect(writes(compressor.id).at(-1)).toBe(0);
        await act(() => undo());
        expect(rawValues(compressor.id)?.['comp-threshold']).toBe(-59.7);
    });

    it.each(['write', 'touch', 'latch'] as const)(
        'records the terminal End sample once after a held pointer preview in %s mode',
        async (automationMode) => {
            let beat = 1;
            const recording = vi.spyOn(automationUseCases, 'recordAutomationValue');
            setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => beat });
            trackStore.set({
                ...trackStore.value!,
                tracks: [{ ...testTrack([structuredClone(compressor)]), automationMode }],
            });
            transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120 });
            const view = render(<Control deviceId={compressor.id} paramId="comp-threshold" />);
            const root = sliderTrack();
            const slider = screen.getByRole('slider', { name: 'Threshold' });
            fireEvent.pointerDown(root, { button: 0, pointerId: 2, clientX: 40, clientY: 10 });
            beat = 2;
            fireEvent.pointerMove(root, { pointerId: 2, clientX: 20, clientY: 10 });
            beat = 3;
            fireEvent.keyDown(slider, { key: 'End' });
            await expectCommitted('comp-threshold', 0, 1, compressor.id);
            const expectedSamples = [
                ['track-1', 'compressor-1:comp-threshold', -36, 1, expect.any(Symbol)],
                ['track-1', 'compressor-1:comp-threshold', -48, 2, expect.any(Symbol)],
                ['track-1', 'compressor-1:comp-threshold', 0, 3, expect.any(Symbol)],
            ];
            expect(recording.mock.calls).toEqual(expectedSamples);
            beat = 4;
            fireEvent.pointerUp(root, { pointerId: 2 });
            fireEvent.keyDown(slider, { key: 'End' });
            fireEvent.blur(slider);
            view.unmount();
            await act(async () => {
                await executeUserAppAction({
                    type: 'setDeviceParameter',
                    payload: {
                        deviceId: compressor.id,
                        paramId: 'comp-ratio',
                        value: 4,
                        automationRecordingPolicy: 'suppressed',
                    },
                });
            });
            expect(recording.mock.calls).toEqual(expectedSamples);
            expect(depth()).toBe(1);
        }
    );

    it('gives two parameter identities on two devices two independent entries', async () => {
        render(
            <>
                <Control />
                <Control deviceId={compressor.id} paramId="comp-ratio" />
            </>
        );
        beginKnob();
        moveKnob(85);
        endKnob();
        await expectCommitted('detune', 25, 1);
        const ratio = screen.getByRole('slider', { name: 'Ratio' });
        fireEvent.keyDown(ratio, { key: 'End' });
        fireEvent.keyUp(ratio, { key: 'End' });
        const maximum = getPluginById(compressor.type)?.parameters.find((p) => p.id === 'comp-ratio')?.maxValue;
        await waitFor(() => expect(depth()).toBe(2));
        expect(values(compressor.id)['comp-ratio']).toBe(maximum);
        await act(() => undo());
        expect(values(compressor.id)['comp-ratio']).toBe(4);
        expect(rawValues()?.detune).toBe(25);
        await act(() => undo());
        expect(rawValues()?.detune).toBe(5);
    });

    it('keeps two parameters on one device in separate undo entries', async () => {
        render(
            <>
                <Control />
                <Control paramId="gain" />
            </>
        );
        beginKnob();
        moveKnob(85);
        endKnob();
        await expectCommitted('detune', 25, 1);
        const gain = screen.getByRole('slider', { name: 'Gain' });
        fireEvent.keyDown(gain, { key: 'End' });
        fireEvent.keyUp(gain, { key: 'End' });
        await expectCommitted('gain', 1, 2);
        await act(() => undo());
        expect(rawValues()?.gain).toBe(0.3);
        expect(rawValues()?.detune).toBe(25);
        await act(() => undo());
        expect(rawValues()?.detune).toBe(5);
    });

    it('keeps logarithmic previews in native units and restores the prior value', async () => {
        render(<Control paramId="filterCutoff" />);
        const parameter = getPluginById(synth.type)?.parameters.find((candidate) => candidate.id === 'filterCutoff');
        if (!parameter) {
            throw new Error('Missing Synth cutoff descriptor');
        }
        const control = screen.getByRole('slider', { name: parameter.name });
        beginKnob(control);
        moveKnob(85, control);
        const preview = engineWrites.at(-1)?.value;
        expect(preview).toBeGreaterThan(5000);
        expect(preview).toBeLessThanOrEqual(parameter.maxValue);
        expect(rawValues()?.filterCutoff).toBe(5000);
        expect(depth()).toBe(0);
        endKnob(control);
        await waitFor(() => expect(depth()).toBe(1));
        expect(rawValues()?.filterCutoff).toBe(preview);
        await act(() => undo());
        expect(rawValues()?.filterCutoff).toBe(5000);
        expect(engineWrites.at(-1)?.value).toBe(5000);
    });

    it('restores an absent field and its engine default rather than persisting a preview on undo', async () => {
        trackStore.set({ ...trackStore.value!, tracks: [testTrack([{ ...synth, parameterValues: { gain: 0.3 } }])] });
        render(<Control />);
        beginKnob();
        moveKnob(85);
        endKnob();
        await expectCommitted('detune', 20, 1);
        await act(() => undo());
        expect(Object.hasOwn(values(), 'detune')).toBe(false);
        expect(Object.hasOwn(rawValues() ?? {}, 'detune')).toBe(false);
        expect(writes().at(-1)).toBe(0);
        await act(() => redo());
        expect(rawValues()?.detune).toBe(20);
    });

    it('settles a return-to-start drag without creating history or retaining a stale preview', async () => {
        render(<Control />);
        beginKnob();
        moveKnob(85);
        moveKnob(100);
        endKnob();
        await executeUserAppAction({
            type: 'setDeviceParameter',
            payload: { deviceId: compressor.id, paramId: 'comp-ratio', value: 4 },
        });
        expect(writes()).toEqual([25, 5, 5]);
        expect(rawValues()?.detune).toBe(5);
        expect(depth()).toBe(0);
    });

    it.each(['pointerCancel', 'lostPointerCapture', 'blur', 'windowBlur'])(
        'settles %s at most once even if pointer-up follows',
        async (finish) => {
            render(<Control />);
            const control = knob();
            beginKnob(control);
            moveKnob(85, control);
            if (finish === 'pointerCancel') {
                fireEvent.pointerCancel(control, { pointerId: 1 });
            } else if (finish === 'lostPointerCapture') {
                fireEvent.lostPointerCapture(control, { pointerId: 1 });
            } else if (finish === 'blur') {
                fireEvent.blur(control);
            } else {
                fireEvent.blur(window);
            }
            endKnob(control);
            await expectCommitted('detune', 25, 1);
            expect(writes()).toEqual([25, 25, 25]);
        }
    );

    it.each<{ name: string; saved: Record<string, number>; played: number[] }>([
        { name: 'an older Threshold and Ratio', saved: { threshold: -12, ratio: 3 }, played: [50, -12, 3] },
        { name: 'nothing', saved: {}, played: [50, -18, 4] },
        { name: 'Amount at the default', saved: { amount: 50, threshold: -12, ratio: 3 }, played: [50, -12, 3] },
    ])('writes nothing when an Amount drag returns to the default over $name', async ({ saved, played }) => {
        placeGluten(saved);
        render(<Control deviceId={GLUTEN_ID} paramId="amount" />);
        const control = screen.getByRole('slider', { name: 'Amount' });

        beginKnob(control);
        moveKnob(145, control);
        moveKnob(100, control);
        endKnob(control);
        await executeUserAppAction({
            type: 'setDeviceParameter',
            payload: { deviceId: compressor.id, paramId: 'comp-ratio', value: 4 },
        });

        expect(values(GLUTEN_ID)).toEqual(saved);
        expect(depth()).toBe(0);
        expect(engineWrites.slice(-3).map((write) => write.value)).toEqual(played);
        expect(control).toHaveAttribute('aria-valuenow', '50');
    });

    it('saves Amount with Threshold and Ratio in one undo step when the drag ends elsewhere', async () => {
        placeGluten({ threshold: -12, ratio: 3 });
        render(<Control deviceId={GLUTEN_ID} paramId="amount" />);
        const control = screen.getByRole('slider', { name: 'Amount' });

        beginKnob(control);
        moveKnob(145, control);
        endKnob(control);

        await waitFor(() => expect(depth()).toBe(1));
        expect(Object.keys(values(GLUTEN_ID)).sort()).toEqual(['amount', 'ratio', 'threshold']);
        await act(() => undo());
        expect(values(GLUTEN_ID)).toEqual({ threshold: -12, ratio: 3 });
    });

    it('commits the default over a saved Amount that was elsewhere', async () => {
        placeGluten({ amount: 80, threshold: -12, ratio: 3 });
        render(<Control deviceId={GLUTEN_ID} paramId="amount" />);
        const control = screen.getByRole('slider', { name: 'Amount' });

        beginKnob(control);
        moveKnob(145, control);
        endKnob(control);

        await expectCommitted('amount', 50, 1, GLUTEN_ID);
        expect(values(GLUTEN_ID)).toEqual({ amount: 50, threshold: -22.5, ratio: 5 });
    });

    it.each<{ name: string; saved: Record<string, number>; playing: number }>([
        { name: 'what its Amount sets', saved: { amount: 90 }, playing: -36.5 },
        { name: 'its own saved value', saved: { amount: 90, threshold: -10 }, playing: -10 },
        { name: 'the default', saved: {}, playing: -18 },
    ])('puts a cancelled Threshold drag back to $name', ({ saved, playing }) => {
        placeGluten(saved);
        const view = render(<Control deviceId={GLUTEN_ID} paramId="threshold" />);
        const root = sliderTrack();

        fireEvent.pointerDown(root, { button: 0, pointerId: 2, clientX: 40, clientY: 10 });
        fireEvent.pointerMove(root, { pointerId: 2, clientX: 20, clientY: 10 });
        view.unmount();

        expect(writes(GLUTEN_ID)).toEqual([-36, -48, playing]);
        expect(values(GLUTEN_ID)).toEqual(saved);
        expect(depth()).toBe(0);
    });

    it.each<{ name: string; saved: Record<string, number>; paramId: string; shown: number }>([
        { name: 'the Threshold its Amount sets', saved: { amount: 90 }, paramId: 'threshold', shown: -36.5 },
        { name: 'the Ratio its Amount sets', saved: { amount: 90 }, paramId: 'ratio', shown: 7.4 },
        {
            name: 'a saved Threshold over its Amount',
            saved: { amount: 90, threshold: -10 },
            paramId: 'threshold',
            shown: -10,
        },
        { name: 'the default with nothing saved', saved: {}, paramId: 'threshold', shown: -18 },
        { name: 'the default of a parameter Amount does not set', saved: { amount: 90 }, paramId: 'attack', shown: 10 },
    ])('shows $name', ({ saved, paramId, shown }) => {
        placeGluten(saved);
        const param = getPluginById('gluten')?.parameters.find((candidate) => candidate.id === paramId);
        if (!param) {
            throw new Error(`Missing declared parameter ${paramId}`);
        }

        render(<Control deviceId={GLUTEN_ID} paramId={paramId} />);

        const unit = param.unit ? ` ${param.unit}` : '';
        expect(screen.getAllByText(`${formatDisplayValue(shown, param)}${unit}`)).toHaveLength(1);
    });

    it.each<{
        name: string;
        saved: Record<string, number>;
        end: number;
        kept: Record<string, number>;
        entries: number;
    }>([
        {
            name: 'on the value its Amount sets',
            saved: { amount: 90 },
            end: -36.5,
            kept: { amount: 90 },
            entries: 0,
        },
        {
            name: 'on the plain default',
            saved: { amount: 90 },
            end: -18,
            kept: { amount: 90, threshold: -18 },
            entries: 1,
        },
        {
            name: 'on the saved value',
            saved: { amount: 90, threshold: -10 },
            end: -10,
            kept: { amount: 90, threshold: -10 },
            entries: 0,
        },
    ])('settles a Threshold gesture that ends $name', async ({ saved, end, kept, entries }) => {
        placeGluten(saved);
        const param = getPluginById('gluten')?.parameters.find((candidate) => candidate.id === 'threshold');
        const device = trackStore.value?.tracks[0]?.devices.find((candidate) => candidate.id === GLUTEN_ID);
        if (!param || !device) {
            throw new Error('Missing the Gluten Threshold');
        }
        const { result } = renderHook(() => useDeviceParameterGesture({ param, device, trackId: 'track-1' }));

        act(() => {
            result.current.startGesture();
        });
        act(() => {
            result.current.change(end, true);
        });
        act(() => {
            result.current.settleGesture();
        });
        await act(async () => {
            await executeUserAppAction({
                type: 'setDeviceParameter',
                payload: { deviceId: compressor.id, paramId: 'comp-ratio', value: 4 },
            });
        });

        expect(values(GLUTEN_ID)).toEqual(kept);
        expect(depth()).toBe(entries);
        expect(writes(GLUTEN_ID).at(-1)).toBe(end);
    });

    it('still saves a parameter that sets nothing along when its drag returns to an unsaved default', async () => {
        trackStore.set({ ...trackStore.value!, tracks: [testTrack([{ ...synth, parameterValues: { gain: 0.3 } }])] });
        render(<Control />);

        beginKnob();
        moveKnob(85);
        moveKnob(100);
        endKnob();

        await expectCommitted('detune', 0, 1);
        expect(values()).toEqual({ gain: 0.3, detune: 0 });
    });

    it('refuses an unmounted preview without committing a ghost edit', async () => {
        const view = render(<Control />);
        beginKnob();
        moveKnob(85);
        view.unmount();
        await executeUserAppAction({
            type: 'setDeviceParameter',
            payload: { deviceId: compressor.id, paramId: 'comp-ratio', value: 4 },
        });
        expect(rawValues()?.detune).toBe(5);
        expect(depth()).toBe(0);
        expect(writes()).toEqual([25, 5]);
    });

    it.each([65, 25])('does not restore over a later runtime producer when its value is %s', (laterRuntimeValue) => {
        const view = render(<Control />);
        beginKnob();
        afterEngineWrite = () => {
            afterEngineWrite = null;
            updateDeviceParam('track-1', synth.id, 'detune', laterRuntimeValue);
        };

        moveKnob(85);
        view.unmount();

        expect(rawValues()?.detune).toBe(5);
        expect(writes()).toEqual([25, laterRuntimeValue]);
        expect(depth()).toBe(0);
    });

    it.each(['absent-target', 'throwing-controller'])(
        'retains restoration authority after a later %s attempt',
        (refusal) => {
            const view = render(<Control />);
            beginKnob();
            moveKnob(85);
            vi.mocked(readAudioEngine().updateDeviceParam).mockImplementationOnce(() => {
                if (refusal === 'throwing-controller') {
                    throw new Error('controller refused write');
                }
            });
            if (refusal === 'throwing-controller') {
                expect(() => updateDeviceParam('track-1', synth.id, 'detune', 65)).toThrow('controller refused write');
            } else {
                updateDeviceParam('track-1', synth.id, 'detune', 65);
            }
            view.unmount();
            expect(writes()).toEqual([25, 5]);
            expect(depth()).toBe(0);
        }
    );

    it.each([65, 25])('commits one edit without overtaking a newer runtime producer at %s', async (laterValue) => {
        render(<Control />);
        beginKnob();
        moveKnob(85);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const snapshot = transactSnapshot(async () => {
            entered.resolve();
            await release.promise;
        });
        try {
            await entered.promise;
            endKnob();
            updateDeviceParam('track-1', synth.id, 'detune', laterValue);
            const beforeSettlement = writes();
            await act(async () => {
                release.resolve();
                await snapshot;
            });
            await expectCommitted('detune', 25, 1);
            expect(writes()).toEqual(beforeSettlement);
            await act(() => undo());
            expect(rawValues()?.detune).toBe(5);
            expect(writes().at(-1)).toBe(5);
            await act(() => redo());
            expect(rawValues()?.detune).toBe(25);
            expect(writes().at(-1)).toBe(25);
        } finally {
            await act(async () => {
                release.resolve();
                await snapshot;
            });
        }
    });

    it.each(['touch', 'read', 'latch', 'write'] as const)(
        'accepts physical knob release after an intervening runtime write in %s mode',
        async (automationMode) => {
            let beat = 1;
            const recording = vi.spyOn(automationUseCases, 'recordAutomationValue');
            setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => beat });
            trackStore.set({
                ...trackStore.value!,
                tracks: [{ ...testTrack([structuredClone(synth)]), automationMode }],
            });
            transportStore.set({ ...defaultTransportState, isPlaying: true });
            render(<Control />);
            beginKnob();
            moveKnob(85);
            updateDeviceParam('track-1', synth.id, 'detune', 65);
            expect(writes()).toEqual([25, 65]);
            expect(rawValues()?.detune).toBe(5);
            expect(depth()).toBe(0);

            const entered = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            const snapshot = transactSnapshot(async () => {
                entered.resolve();
                await release.promise;
            });
            try {
                await entered.promise;
                beat = 2;
                endKnob();
                const expectedSamples: unknown[][] = [];
                if (automationMode !== 'read') {
                    expectedSamples.push(
                        ['track-1', 'synth-1:detune', 25, 1, expect.any(Symbol)],
                        ['track-1', 'synth-1:detune', 25, 2, expect.any(Symbol)]
                    );
                }
                expect(recording.mock.calls).toEqual(expectedSamples);
                expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(
                    automationMode === 'latch' || automationMode === 'write'
                );
                expect(writes()).toEqual([25, 65, 25]);
                expect(rawValues()?.detune).toBe(5);
                expect(depth()).toBe(0);

                updateDeviceParam('track-1', synth.id, 'detune', 85);
                beat = 19;
                await act(async () => {
                    release.resolve();
                    await snapshot;
                });
                await expectCommitted('detune', 25, 1);
                expect(writes()).toEqual([25, 65, 25, 85]);
                expect(recording.mock.calls).toEqual(expectedSamples);
                await act(() => undo());
                expect(rawValues()?.detune).toBe(5);
                expect(writes().at(-1)).toBe(5);
                await act(() => redo());
                expect(rawValues()?.detune).toBe(25);
                expect(writes().at(-1)).toBe(25);
                expect(depth()).toBe(1);
                expect(recording.mock.calls).toEqual(expectedSamples);
            } finally {
                await act(async () => {
                    release.resolve();
                    await snapshot;
                });
            }
        }
    );

    it.each(['read', 'touch'] as const)(
        'admits fresh Ratio movement after an intervening runtime write in %s mode',
        async (automationMode) => {
            trackStore.set({
                ...trackStore.value!,
                tracks: [{ ...testTrack([structuredClone(compressor)]), automationMode }],
            });
            transportStore.set({ ...defaultTransportState, isPlaying: true });
            const recording = vi.spyOn(automationUseCases, 'recordAutomationValue');
            render(<Control deviceId={compressor.id} paramId="comp-ratio" />);
            const control = screen.getByRole('slider', { name: 'Ratio' });
            capturePointer(control);
            fireEvent.pointerDown(control, { button: 0, pointerId: 7, clientY: 100 });
            fireEvent.pointerMove(control, { pointerId: 7, clientY: 80 });
            expect(writes(compressor.id)).toEqual([6.5]);
            updateDeviceParam('track-1', compressor.id, 'comp-ratio', 10);
            expect(writes(compressor.id)).toEqual([6.5, 10]);
            fireEvent.pointerMove(control, { pointerId: 7, clientY: 60 });
            expect(writes(compressor.id)).toEqual([6.5, 10, 9.1]);
            expect(control).toHaveAttribute('aria-valuenow', '9.1');
            expect(rawValues(compressor.id)?.['comp-ratio']).toBe(4);
            expect(values(compressor.id)['comp-ratio']).toBe(4);
            expect(depth()).toBe(0);
            fireEvent.pointerUp(control, { pointerId: 7 });
            await expectCommitted('comp-ratio', 9.1, 1, compressor.id);
            expect(writes(compressor.id)).toEqual([6.5, 10, 9.1, 9.1, 9.1]);
            const samples = automationMode === 'touch' ? 3 : 0;
            expect(recording).toHaveBeenCalledTimes(samples);
            expect(automationUseCases.isRecordingAutomation('track-1', 'compressor-1:comp-ratio')).toBe(false);
            await act(() => undo());
            expect(rawValues(compressor.id)?.['comp-ratio']).toBe(4);
            expect(writes(compressor.id).at(-1)).toBe(4);
            await act(() => redo());
            expect(rawValues(compressor.id)?.['comp-ratio']).toBe(9.1);
            expect(writes(compressor.id).at(-1)).toBe(9.1);
            expect(recording).toHaveBeenCalledTimes(samples);
        }
    );

    it('retains a carried Grinder fallback written by real Read automation when a preview unmounts', async () => {
        const grinder: Device = {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { gain: 5 },
        };
        trackStore.set({ ...trackStore.value!, tracks: [testTrack([grinder])] });
        settlePendingProjectWritesAndCaptureRevision();
        installEngineDevice(grinder);
        const view = render(<Control deviceId={grinder.id} paramId="gain" />);
        const control = screen.getByRole('slider', { name: 'Gain' });
        beginKnob(control);
        moveKnob(85, control);
        expect(writes(grinder.id).length).toBe(1);
        automationStore.set({
            lanes: [
                {
                    id: 'grinder-gain',
                    trackId: 'track-1',
                    parameterId: 'grinder-1:gain',
                    parameterName: 'Gain',
                    enabled: true,
                    points: [{ id: 'gain-point', beat: 0, value: 8, curve: 'linear', tension: 0 }],
                    objects: [],
                    visible: true,
                    collapsed: false,
                    minValue: 0,
                    maxValue: 10,
                },
            ],
        });
        vi.mocked(isDeviceCarriedByNativeSession).mockReturnValue(true);
        let tickScheduler: (() => void) | undefined;
        class SchedulerWorker {
            onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
            postMessage(message: { type: string; generation?: number }): void {
                if (message.type === 'start' && message.generation !== undefined) {
                    tickScheduler = () => {
                        const now = performance.timeOrigin + performance.now();
                        this.onmessage?.(
                            new MessageEvent('message', {
                                data: {
                                    type: 'tick',
                                    generation: message.generation,
                                    sequence: 1,
                                    scheduledAtMs: now,
                                    sentAtMs: now,
                                },
                            })
                        );
                    };
                }
            }
            terminate(): void {}
        }
        vi.stubGlobal('Worker', SchedulerWorker);
        try {
            transportStore.set({ ...defaultTransportState, isPlaying: true });
            await seekPlayhead(0);
            await waitFor(() => expect(tickScheduler).toBeTypeOf('function'));
            if (!tickScheduler) {
                throw new Error('Seek did not restart the real playback scheduler');
            }
            act(() => tickScheduler?.());
            await waitFor(() => expect(writes(grinder.id).at(-1)).toBe(8));
            const beforeUnmount = writes(grinder.id);
            view.unmount();
            expect(writes(grinder.id)).toEqual(beforeUnmount);
            expect(rawValues(grinder.id)?.gain).toBe(5);
            expect(depth()).toBe(0);
        } finally {
            await stopPlayback();
            vi.unstubAllGlobals();
        }
    });

    it.each(['changed-value', 'changed-type', 'removed-device', 'duplicate-owner', 'frozen-change'])(
        'drops a stale gesture after %s without erasing current truth',
        async (change) => {
            render(<Control displayed={structuredClone(synth)} />);
            const control = knob();
            beginKnob(control);
            moveKnob(85, control);
            act(() => {
                const replacement = {
                    ...synth,
                    type: change === 'changed-type' ? 'crust' : synth.type,
                    parameterValues: { ...synth.parameterValues, detune: change === 'changed-value' ? 17 : 5 },
                };
                let devices: Device[];
                if (change === 'removed-device') {
                    devices = [structuredClone(compressor)];
                } else {
                    devices = [replacement, structuredClone(compressor)];
                }
                const track = {
                    ...testTrack(devices),
                    frozen: change === 'frozen-change',
                };
                trackStore.set({
                    ...trackStore.value!,
                    tracks: change === 'duplicate-owner' ? [track, { ...track, id: 'other-track' }] : [track],
                });
            });
            // The seeded tracks are a store write that lands in the document on
            // the next animation frame and is then re-projected with defaults.
            // Settle it now so `before` is the projected truth, not a frame-timing artefact.
            settlePendingProjectWritesAndCaptureRevision();
            const before = structuredClone(trackStore.value?.tracks);
            moveKnob(70, control);
            endKnob(control);
            await waitFor(() => expect(notifyUser).toHaveBeenCalledWith(expect.any(String), 'warning'));
            settlePendingProjectWritesAndCaptureRevision();
            expect(trackStore.value?.tracks).toEqual(before);
            expect(depth()).toBe(0);
            if (change === 'changed-value') {
                expect(writes().at(-1)).toBe(17);
            }
        }
    );

    it('previews and undoes a MIDI movement on an already-frozen owner', async () => {
        trackStore.set({ ...trackStore.value!, tracks: [{ ...testTrack([structuredClone(synth)]), frozen: true }] });
        settlePendingProjectWritesAndCaptureRevision();
        installMidiDetuneMapping();
        try {
            handleMidiMessage(0, 74, 32, 0.25);
            expect(writes()).toEqual([25]);
            expect(rawValues()?.detune).toBe(5);
            await expectCommitted('detune', 25, 1);
            await act(() => undo());
            expect(rawValues()?.detune).toBe(5);
            expect(writes().at(-1)).toBe(5);
        } finally {
            midiLearnStore.set(null);
        }
    });

    it.each([false, true])('refuses a queued MIDI gesture when the frozen state changes from %s', async (frozen) => {
        trackStore.set({ ...trackStore.value!, tracks: [{ ...testTrack([structuredClone(synth)]), frozen }] });
        settlePendingProjectWritesAndCaptureRevision();
        installMidiDetuneMapping();
        const previewKey = JSON.stringify([captureProjectRootIdentity(), 'track-1', synth.id, 'detune']);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const snapshot = transactSnapshot(async (transaction) => {
            entered.resolve();
            await release.promise;
            const write = runWithAutomergeStorageTransaction(transaction, () => {
                trackStore.set({
                    ...trackStore.value!,
                    tracks: [{ ...testTrack([structuredClone(synth)]), frozen: !frozen }],
                });
            });
            write.commit();
        });
        vi.useFakeTimers();
        try {
            await entered.promise;
            handleMidiMessage(0, 74, 32, 0.25);
            expect(writes()).toEqual([25]);
            expect(readDeviceParameterPreview(previewKey)?.value).toBe(25);
            expect(rawValues()?.detune).toBe(5);
            await vi.advanceTimersByTimeAsync(250);
            release.resolve();
            await snapshot;
            await vi.advanceTimersByTimeAsync(0);
            expect(trackStore.value?.tracks[0]?.frozen).toBe(!frozen);
            expect(readDeviceParameterPreview(previewKey)).toBeUndefined();
            expect(rawValues()?.detune).toBe(5);
            expect(depth()).toBe(0);
        } finally {
            release.resolve();
            await snapshot;
            vi.useRealTimers();
            midiLearnStore.set(null);
        }
    });

    it('preserves permission to gesture on an already-frozen owner', async () => {
        trackStore.set({ ...trackStore.value!, tracks: [{ ...testTrack([structuredClone(synth)]), frozen: true }] });
        render(<Control />);
        beginKnob();
        moveKnob(85);
        endKnob();
        await expectCommitted('detune', 25, 1);
        await act(() => undo());
        expect(rawValues()?.detune).toBe(5);
    });

    it('refuses a queued final after its captured owner frozen state changes', async () => {
        render(<Control />);
        beginKnob();
        moveKnob(85);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const snapshot = transactSnapshot(async (transaction) => {
            entered.resolve();
            await release.promise;
            const write = runWithAutomergeStorageTransaction(transaction, () => {
                trackStore.set({
                    ...trackStore.value!,
                    tracks: [{ ...testTrack([structuredClone(synth), structuredClone(compressor)]), frozen: true }],
                });
            });
            write.commit();
        });
        try {
            await entered.promise;
            endKnob();
            await act(async () => {
                release.resolve();
                await snapshot;
            });
            await waitFor(() => expect(notifyUser).toHaveBeenCalledWith(expect.any(String), 'warning'));
            expect(rawValues()?.detune).toBe(5);
            expect(depth()).toBe(0);
            expect(writes().at(-1)).toBe(5);
        } finally {
            await act(async () => {
                release.resolve();
                await snapshot;
            });
        }
    });

    it('fences a queued final commit against a same-id project transition', async () => {
        render(<Control />);
        const control = knob();
        beginKnob(control);
        moveKnob(85, control);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const snapshot = transactSnapshot(async () => {
            entered.resolve();
            await release.promise;
        });
        try {
            await entered.promise;
            endKnob(control);
            await activateProject();
            engineWrites.length = 0;
            release.resolve();
            await snapshot;
            await executeUserAppAction({
                type: 'setDeviceParameter',
                payload: { deviceId: compressor.id, paramId: 'comp-ratio', value: 4 },
            });
            expect(rawValues()?.detune).toBe(5);
            expect(depth()).toBe(0);
            expect(writes()).toEqual([]);
        } finally {
            await act(async () => {
                release.resolve();
                await snapshot;
            });
        }
    });

    it('restores authoritative runtime and UI after a refused final commit', async () => {
        trackStore.set({
            ...trackStore.value!,
            tracks: [{ ...testTrack([structuredClone(synth)]), automationMode: 'touch' }],
        });
        transportStore.set({ ...defaultTransportState, isPlaying: true });
        render(<Control />);
        beginKnob();
        moveKnob(85);
        expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(true);
        setRepairRequired();
        endKnob();
        expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(false);
        await waitFor(() => expect(notifyUser).toHaveBeenCalledWith(expect.any(String), 'warning'));
        await waitFor(() => expect(knob()).toHaveAttribute('aria-valuenow', '5'));
        expect(rawValues()?.detune).toBe(5);
        expect(depth()).toBe(0);
        expect(writes().at(-1)).toBe(5);
    });

    it('releases Touch before a queued physical commit settles without recording a delayed duplicate', async () => {
        const recording = vi.spyOn(automationUseCases, 'recordAutomationValue');
        trackStore.set({
            ...trackStore.value!,
            tracks: [{ ...testTrack([structuredClone(synth)]), automationMode: 'touch' }],
        });
        transportStore.set({ ...defaultTransportState, isPlaying: true });
        render(<Control />);
        beginKnob();
        moveKnob(85);
        expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(true);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const snapshot = transactSnapshot(async () => {
            entered.resolve();
            await release.promise;
        });
        try {
            await entered.promise;
            endKnob();
            const physicalSamples = recording.mock.calls;
            expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(false);
            expect(depth()).toBe(0);

            await act(async () => {
                release.resolve();
                await snapshot;
            });
            await expectCommitted('detune', 25, 1);
            expect(recording.mock.calls).toEqual(physicalSamples);
        } finally {
            await act(async () => {
                release.resolve();
                await snapshot;
            });
        }
    });

    it.each(['release', 'unmount'] as const)(
        'releases its Touch session after switching to Read before physical %s',
        async (ending) => {
            const recording = vi.spyOn(automationUseCases, 'recordAutomationValue');
            trackStore.set({
                ...trackStore.value!,
                tracks: [{ ...testTrack([structuredClone(synth)]), automationMode: 'touch' }],
            });
            transportStore.set({ ...defaultTransportState, isPlaying: true });
            const view = render(<Control />);
            beginKnob();
            moveKnob(85);
            expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(true);
            act(() => {
                trackStore.set({
                    ...trackStore.value!,
                    tracks: trackStore.value!.tracks.map((track) => ({ ...track, automationMode: 'read' })),
                });
            });
            const recordedSamples = recording.mock.calls.length;

            if (ending === 'release') {
                endKnob();
                await expectCommitted('detune', 25, 1);
            } else {
                view.unmount();
                expect(depth()).toBe(0);
            }
            act(() => {
                trackStore.set({
                    ...trackStore.value!,
                    tracks: trackStore.value!.tracks.map((track) => ({ ...track, automationMode: 'touch' })),
                });
            });

            expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(false);
            expect(recording.mock.calls).toHaveLength(recordedSamples);
        }
    );

    it.each(['release', 'unmount'] as const)(
        'releases Touch admitted after a Read start before physical %s',
        async (ending) => {
            const recording = vi.spyOn(automationUseCases, 'recordAutomationValue');
            transportStore.set({ ...defaultTransportState, isPlaying: true });
            const view = render(<Control />);
            beginKnob();
            await act(async () => {
                await executeUserAppAction({
                    type: 'setAutomationMode',
                    payload: { trackId: 'track-1', mode: 'touch' },
                });
            });
            expect(trackStore.value?.tracks[0]?.automationMode).toBe('touch');
            moveKnob(85);
            expect(recording).toHaveBeenCalledWith(
                'track-1',
                'synth-1:detune',
                25,
                expect.any(Number),
                expect.any(Symbol)
            );
            expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(true);
            await act(async () => {
                await executeUserAppAction({
                    type: 'setAutomationMode',
                    payload: { trackId: 'track-1', mode: 'read' },
                });
            });
            expect(trackStore.value?.tracks[0]?.automationMode).toBe('read');
            const samples = recording.mock.calls.length;
            const modeHistory = depth();
            if (ending === 'release') {
                endKnob();
                await expectCommitted('detune', 25, modeHistory + 1);
                await act(async () => {
                    await undo();
                });
                expect(rawValues()?.detune).toBe(5);
                await act(async () => {
                    await redo();
                });
                expect(rawValues()?.detune).toBe(25);
            } else {
                view.unmount();
                expect(rawValues()?.detune).toBe(5);
                expect(writes().at(-1)).toBe(5);
                expect(depth()).toBe(modeHistory);
            }
            await act(async () => {
                await executeUserAppAction({
                    type: 'setAutomationMode',
                    payload: { trackId: 'track-1', mode: 'touch' },
                });
            });
            expect(trackStore.value?.tracks[0]?.automationMode).toBe('touch');
            expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(false);
            expect(recording).toHaveBeenCalledTimes(samples);
        }
    );

    it.each([
        ['latch', 'release'],
        ['latch', 'unmount'],
        ['write', 'release'],
        ['write', 'unmount'],
    ] as const)('retains %s admitted after Touch until Stop after physical %s', async (mode, ending) => {
        const recording = vi.spyOn(automationUseCases, 'recordAutomationValue');
        trackStore.set({
            ...trackStore.value!,
            tracks: [{ ...testTrack([structuredClone(synth)]), automationMode: 'touch' }],
        });
        transportStore.set({ ...defaultTransportState, isPlaying: true });
        const view = render(<Control />);
        beginKnob();
        moveKnob(85);
        await act(async () => {
            await executeUserAppAction({
                type: 'setAutomationMode',
                payload: { trackId: 'track-1', mode },
            });
        });
        expect(trackStore.value?.tracks[0]?.automationMode).toBe(mode);
        moveKnob(70);
        expect(recording.mock.calls.at(-1)).toEqual([
            'track-1',
            'synth-1:detune',
            45,
            expect.any(Number),
            expect.any(Symbol),
        ]);
        expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(true);
        const samples = recording.mock.calls.length;
        const modeHistory = depth();
        if (ending === 'release') {
            endKnob();
            await expectCommitted('detune', 45, modeHistory + 1);
        } else {
            view.unmount();
            expect(rawValues()?.detune).toBe(5);
            expect(writes().at(-1)).toBe(5);
            expect(depth()).toBe(modeHistory);
        }
        expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(true);
        expect(recording).toHaveBeenCalledTimes(samples + (ending === 'release' ? 1 : 0));
        act(() => {
            stopAutomationRecording();
        });
        expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(false);
    });

    it('retains live Latch on knob cancellation without a new movement after switching modes', async () => {
        const recording = vi.spyOn(automationUseCases, 'recordAutomationValue');
        trackStore.set({
            ...trackStore.value!,
            tracks: [{ ...testTrack([structuredClone(synth)]), automationMode: 'touch' }],
        });
        transportStore.set({ ...defaultTransportState, isPlaying: true });
        const view = render(<Control />);
        beginKnob();
        moveKnob(85);
        await act(async () => {
            await executeUserAppAction({
                type: 'setAutomationMode',
                payload: { trackId: 'track-1', mode: 'latch' },
            });
        });
        expect(trackStore.value?.tracks[0]?.automationMode).toBe('latch');
        expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(true);
        const samples = recording.mock.calls.length;
        const modeHistory = depth();

        view.unmount();

        expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(true);
        expect(recording).toHaveBeenCalledTimes(samples);
        expect(rawValues()?.detune).toBe(5);
        expect(writes().at(-1)).toBe(5);
        expect(depth()).toBe(modeHistory);
        act(() => {
            stopAutomationRecording();
        });
        expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(false);
    });

    it.each(['release', 'pointerCancel', 'unmount'] as const)(
        'retains live Latch after slider %s without a new movement after switching modes',
        async (ending) => {
            const recording = vi.spyOn(automationUseCases, 'recordAutomationValue');
            trackStore.set({
                ...trackStore.value!,
                tracks: [{ ...testTrack([structuredClone(compressor)]), automationMode: 'touch' }],
            });
            transportStore.set({ ...defaultTransportState, isPlaying: true });
            const view = render(<Control deviceId={compressor.id} paramId="comp-threshold" />);
            const root = sliderTrack();
            fireEvent.pointerDown(root, { button: 0, pointerId: 2, clientX: 40, clientY: 10 });
            fireEvent.pointerMove(root, { pointerId: 2, clientX: 20, clientY: 10 });
            await act(async () => {
                await executeUserAppAction({
                    type: 'setAutomationMode',
                    payload: { trackId: 'track-1', mode: 'latch' },
                });
            });
            expect(trackStore.value?.tracks[0]?.automationMode).toBe('latch');
            expect(automationUseCases.isRecordingAutomation('track-1', 'compressor-1:comp-threshold')).toBe(true);
            const samples = recording.mock.calls.length;
            const modeHistory = depth();

            if (ending === 'unmount') {
                view.unmount();
                expect(rawValues(compressor.id)?.['comp-threshold']).toBe(-20);
                expect(writes(compressor.id).at(-1)).toBe(-20);
                expect(depth()).toBe(modeHistory);
            } else {
                if (ending === 'release') {
                    fireEvent.pointerUp(root, { pointerId: 2 });
                } else {
                    fireEvent.pointerCancel(root, { pointerId: 2 });
                }
                await expectCommitted('comp-threshold', -48, modeHistory + 1, compressor.id);
                await act(() => undo());
                expect(rawValues(compressor.id)?.['comp-threshold']).toBe(-20);
                await act(() => redo());
                expect(rawValues(compressor.id)?.['comp-threshold']).toBe(-48);
            }
            expect(automationUseCases.isRecordingAutomation('track-1', 'compressor-1:comp-threshold')).toBe(true);
            expect(recording).toHaveBeenCalledTimes(samples);
            act(() => {
                stopAutomationRecording();
            });
            expect(automationUseCases.isRecordingAutomation('track-1', 'compressor-1:comp-threshold')).toBe(false);
        }
    );

    it.each(
        (['touch', 'latch', 'write'] as const).flatMap((sourceMode) =>
            (['read', 'off', 'touch', 'latch', 'write'] as const).flatMap((endMode) =>
                [false, true].flatMap((moveAfterSwitch) =>
                    (['release', 'pointerCancel', 'unmount'] as const).flatMap((ending) =>
                        (['knob', 'slider'] as const).map((control) => ({
                            sourceMode,
                            endMode,
                            moveAfterSwitch,
                            ending,
                            control,
                        }))
                    )
                )
            )
        )
    )(
        'settles $control $sourceMode -> $endMode, moved=$moveAfterSwitch, ending=$ending',
        async ({ sourceMode, endMode, moveAfterSwitch, ending, control }) => {
            const recording = vi.spyOn(automationUseCases, 'recordAutomationValue');
            await act(async () => {
                await executeUserAppAction({
                    type: 'setAutomationMode',
                    payload: { trackId: 'track-1', mode: sourceMode },
                });
            });
            expect(trackStore.value?.tracks[0]?.automationMode).toBe(sourceMode);
            transportStore.set({ ...defaultTransportState, isPlaying: true });
            const isKnob = control === 'knob';
            const deviceId = isKnob ? synth.id : compressor.id;
            const paramId = isKnob ? 'detune' : 'comp-threshold';
            const parameterId = `${deviceId}:${paramId}`;
            const originalValue = isKnob ? 5 : -20;
            let expectedPreviewValue = isKnob ? 25 : -48;
            if (moveAfterSwitch) {
                expectedPreviewValue = isKnob ? 45 : -30;
            }
            const view = render(<Control deviceId={deviceId} paramId={paramId} />);
            const target = isKnob ? knob() : sliderTrack();
            if (isKnob) {
                beginKnob(target);
                moveKnob(85, target);
            } else {
                fireEvent.pointerDown(target, { button: 0, pointerId: 2, clientX: 40, clientY: 10 });
                fireEvent.pointerMove(target, { pointerId: 2, clientX: 20, clientY: 10 });
            }
            expect(automationUseCases.isRecordingAutomation('track-1', parameterId)).toBe(true);
            const sourceSamples = recording.mock.calls.length;
            await act(async () => {
                await executeUserAppAction({
                    type: 'setAutomationMode',
                    payload: { trackId: 'track-1', mode: endMode },
                });
            });
            expect(trackStore.value?.tracks[0]?.automationMode).toBe(endMode);
            expect(recording).toHaveBeenCalledTimes(sourceSamples);
            const endRecords = endMode === 'touch' || endMode === 'latch' || endMode === 'write';
            if (moveAfterSwitch) {
                if (isKnob) {
                    moveKnob(70, target);
                } else {
                    fireEvent.pointerMove(target, { pointerId: 2, clientX: 50, clientY: 10 });
                }
            }
            const finalValue = writes(deviceId).at(-1);
            expect(finalValue).toBeCloseTo(expectedPreviewValue, 12);
            if (finalValue === undefined) {
                throw new Error('Expected the physical preview to reach the engine');
            }
            const samples = sourceSamples + (moveAfterSwitch && endRecords ? 1 : 0);
            expect(recording).toHaveBeenCalledTimes(samples);
            expect(rawValues(deviceId)?.[paramId]).toBe(originalValue);
            const modeHistory = depth();
            if (ending === 'unmount') {
                view.unmount();
                expect(rawValues(deviceId)?.[paramId]).toBe(originalValue);
                expect(writes(deviceId).at(-1)).toBe(originalValue);
                expect(depth()).toBe(modeHistory);
            } else {
                const pointerId = isKnob ? 1 : 2;
                if (ending === 'release') {
                    fireEvent.pointerUp(target, { pointerId });
                } else {
                    fireEvent.pointerCancel(target, { pointerId });
                }
                await expectCommitted(paramId, finalValue, modeHistory + 1, deviceId);
                await act(() => undo());
                expect(rawValues(deviceId)?.[paramId]).toBe(originalValue);
                await act(() => redo());
                expect(rawValues(deviceId)?.[paramId]).toBe(finalValue);
            }
            const terminalSample = isKnob && ending !== 'unmount' && endRecords ? 1 : 0;
            expect(recording).toHaveBeenCalledTimes(samples + terminalSample);
            expect(automationUseCases.isRecordingAutomation('track-1', parameterId)).toBe(
                endMode === 'latch' || endMode === 'write'
            );
            if (endMode === 'read' || endMode === 'off') {
                await act(async () => {
                    await executeUserAppAction({
                        type: 'setAutomationMode',
                        payload: { trackId: 'track-1', mode: 'touch' },
                    });
                });
                expect(trackStore.value?.tracks[0]?.automationMode).toBe('touch');
                expect(automationUseCases.isRecordingAutomation('track-1', parameterId)).toBe(false);
                expect(recording).toHaveBeenCalledTimes(samples + terminalSample);
            }
            act(() => {
                stopAutomationRecording();
            });
            expect(automationUseCases.isRecordingAutomation('track-1', parameterId)).toBe(false);
        }
    );

    it('preserves a newer same-key MIDI Touch writer when the old knob is cancelled', () => {
        trackStore.set({
            ...trackStore.value!,
            tracks: [{ ...testTrack([structuredClone(synth)]), automationMode: 'touch' }],
        });
        transportStore.set({ ...defaultTransportState, isPlaying: true });
        render(<Control />);
        beginKnob();
        moveKnob(85);
        expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(true);

        act(() => {
            expect(setDeviceParameter(synth.id, 'detune', 65)).toBe(true);
        });

        expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(true);
        settlePendingProjectWritesAndCaptureRevision();
        expect(rawValues()?.detune).toBe(65);
        expect(writes()).toEqual([25, 65]);
        expect(knob()).toHaveAttribute('aria-valuenow', '65');
        expect(depth()).toBe(0);
    });

    it('preserves a same-key new-project Touch writer when the old knob unmounts', async () => {
        trackStore.set({
            ...trackStore.value!,
            tracks: [{ ...testTrack([structuredClone(synth)]), automationMode: 'touch' }],
        });
        transportStore.set({ ...defaultTransportState, isPlaying: true });
        const view = render(<Control />);
        beginKnob();
        moveKnob(85);
        expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(true);

        await act(async () => {
            await activateProject();
            automationUseCases.startAutomationRecording();
            automationUseCases.recordAutomationValue('track-1', 'synth-1:detune', 65, 2);
        });
        view.unmount();

        expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(true);
        expect(rawValues()?.detune).toBe(5);
        expect(writes()).toEqual([25]);
        expect(depth()).toBe(0);
    });

    it('releases its unchanged Touch session after a later nonrecording runtime write', () => {
        trackStore.set({
            ...trackStore.value!,
            tracks: [{ ...testTrack([structuredClone(synth)]), automationMode: 'touch' }],
        });
        transportStore.set({ ...defaultTransportState, isPlaying: true });
        const view = render(<Control />);
        beginKnob();
        moveKnob(85);
        updateDeviceParam('track-1', synth.id, 'detune', 65);
        expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(true);

        view.unmount();

        expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(false);
        expect(rawValues()?.detune).toBe(5);
        expect(writes()).toEqual([25, 65]);
        expect(depth()).toBe(0);
    });

    it('releases only the cancelled gesture Touch owner on unmount', () => {
        const secondDevice = { ...structuredClone(compressor), id: 'compressor-2' };
        const secondTrack = { ...testTrack([secondDevice]), id: 'track-2', automationMode: 'touch' as const };
        trackStore.set({
            ...trackStore.value!,
            tracks: [{ ...testTrack([structuredClone(synth)]), automationMode: 'touch' }, secondTrack],
        });
        transportStore.set({ ...defaultTransportState, isPlaying: true });
        automationUseCases.recordAutomationValue('track-1', 'synth-1:gain', 0.3, 1);
        automationUseCases.recordAutomationValue('track-2', 'compressor-2:comp-threshold', -20, 1);
        const view = render(<Control />);
        beginKnob();
        moveKnob(85);
        expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(true);

        view.unmount();

        expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:detune')).toBe(false);
        expect(automationUseCases.isRecordingAutomation('track-1', 'synth-1:gain')).toBe(true);
        expect(automationUseCases.isRecordingAutomation('track-2', 'compressor-2:comp-threshold')).toBe(true);
    });

    it('reports an unexpected engine failure and does not leave a truth edit or preview', async () => {
        render(<Control />);
        beginKnob();
        moveKnob(85);
        afterEngineWrite = () => {
            if (engineWrites.length === 3) {
                throw new Error('Gesture engine rejected');
            }
        };
        endKnob();
        await waitFor(() => expect(notifyUser).toHaveBeenCalledWith('Gesture engine rejected', 'error'));
        expect(rawValues()?.detune).toBe(5);
        expect(depth()).toBe(0);
        expect(writes().at(-1)).toBe(5);
    });

    it.each(['write', 'touch', 'latch'] as const)(
        'records exact event-time samples including release before a delayed final in %s mode',
        async (automationMode) => {
            let beat = 1;
            const recording = vi.spyOn(automationUseCases, 'recordAutomationValue');
            setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => beat });
            trackStore.set({
                ...trackStore.value!,
                tracks: [{ ...testTrack([structuredClone(synth)]), automationMode }],
            });
            transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120 });
            automationStore.set({
                lanes: [
                    {
                        id: 'ride',
                        trackId: 'track-1',
                        parameterId: 'synth-1:detune',
                        parameterName: 'Detune',
                        points: [],
                        objects: [],
                        visible: true,
                        enabled: true,
                        collapsed: false,
                        minValue: -100,
                        maxValue: 100,
                    },
                ],
            });
            render(<Control />);
            beginKnob();
            for (const [index, y] of [85, 115, 55].entries()) {
                beat = index + 1;
                moveKnob(y);
            }
            const entered = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            const snapshot = transactSnapshot(async () => {
                entered.resolve();
                await release.promise;
            });
            try {
                await entered.promise;
                beat = 4;
                endKnob();
                const expectedSamples = [
                    ['track-1', 'synth-1:detune', 25, 1, expect.any(Symbol)],
                    ['track-1', 'synth-1:detune', -15, 2, expect.any(Symbol)],
                    ['track-1', 'synth-1:detune', 65, 3, expect.any(Symbol)],
                    ['track-1', 'synth-1:detune', 65, 4, expect.any(Symbol)],
                ];
                const expectedPoints = [
                    [1, 25],
                    [2, -15],
                    [3, 65],
                    [4, 65],
                ];
                // This spy calls the actual owner; Touch flushes at physical release,
                // while Write and Latch retain their buffered pass until Stop.
                expect(recording.mock.calls).toEqual(expectedSamples);
                expect(rawValues()?.detune).toBe(5);
                expect(
                    automationStore.value?.lanes[0]?.points.map(({ beat: pointBeat, value }) => [pointBeat, value])
                ).toEqual(automationMode === 'touch' ? expectedPoints : []);
                expect(depth()).toBe(0);
                beat = 19;
                await act(async () => {
                    release.resolve();
                    await snapshot;
                });
                await expectCommitted('detune', 65, 1);
                expect(recording.mock.calls).toEqual(expectedSamples);
                await act(() => undo());
                expect(rawValues()?.detune).toBe(5);
                await act(() => redo());
                expect(rawValues()?.detune).toBe(65);
                expect(recording.mock.calls).toEqual(expectedSamples);
                stopAutomationRecording(4);
                const points = automationStore.value?.lanes[0]?.points ?? [];
                expect(points.map(({ beat: pointBeat, value }) => [pointBeat, value])).toEqual(expectedPoints);
            } finally {
                await act(async () => {
                    release.resolve();
                    await snapshot;
                });
            }
        }
    );

    it.each(['write', 'touch', 'latch'] as const)(
        'keeps slider recording at its three change events across a held final queue in %s mode',
        async (automationMode) => {
            let beat = 1;
            const recording = vi.spyOn(automationUseCases, 'recordAutomationValue');
            setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => beat });
            trackStore.set({
                ...trackStore.value!,
                tracks: [{ ...testTrack([structuredClone(compressor)]), automationMode }],
            });
            transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120 });
            automationStore.set({
                lanes: [
                    {
                        id: 'ride',
                        trackId: 'track-1',
                        parameterId: 'compressor-1:comp-threshold',
                        parameterName: 'Threshold',
                        points: [],
                        objects: [],
                        visible: true,
                        enabled: true,
                        collapsed: false,
                        minValue: -60,
                        maxValue: 0,
                    },
                ],
            });
            render(<Control deviceId={compressor.id} paramId="comp-threshold" />);
            const root = sliderTrack();
            fireEvent.pointerDown(root, { button: 0, pointerId: 2, clientX: 40, clientY: 10 });
            beat = 2;
            fireEvent.pointerMove(root, { pointerId: 2, clientX: 80, clientY: 10 });
            beat = 3;
            fireEvent.pointerMove(root, { pointerId: 2, clientX: 20, clientY: 10 });
            const entered = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            const snapshot = transactSnapshot(async () => {
                entered.resolve();
                await release.promise;
            });
            try {
                await entered.promise;
                beat = 4;
                fireEvent.pointerUp(root, { pointerId: 2 });
                const expectedSamples = [
                    ['track-1', 'compressor-1:comp-threshold', -36, 1, expect.any(Symbol)],
                    ['track-1', 'compressor-1:comp-threshold', expect.closeTo(-12, 12), 2, expect.any(Symbol)],
                    ['track-1', 'compressor-1:comp-threshold', -48, 3, expect.any(Symbol)],
                ];
                const expectedPoints = [
                    [1, -36],
                    [2, expect.closeTo(-12, 12)],
                    [3, -48],
                ];
                expect(recording.mock.calls).toEqual(expectedSamples);
                expect(rawValues(compressor.id)?.['comp-threshold']).toBe(-20);
                expect(
                    automationStore.value?.lanes[0]?.points.map(({ beat: pointBeat, value }) => [pointBeat, value])
                ).toEqual(automationMode === 'touch' ? expectedPoints : []);
                expect(depth()).toBe(0);
                beat = 19;
                await act(async () => {
                    release.resolve();
                    await snapshot;
                });
                await expectCommitted('comp-threshold', -48, 1, compressor.id);
                await act(() => undo());
                expect(rawValues(compressor.id)?.['comp-threshold']).toBe(-20);
                await act(() => redo());
                expect(rawValues(compressor.id)?.['comp-threshold']).toBe(-48);
                expect(recording.mock.calls).toEqual(expectedSamples);
                stopAutomationRecording(3);
                expect(
                    automationStore.value?.lanes[0]?.points.map(({ beat: pointBeat, value }) => [pointBeat, value])
                ).toEqual(expectedPoints);
            } finally {
                await act(async () => {
                    release.resolve();
                    await snapshot;
                });
            }
        }
    );

    it.each(['keyboard', 'numeric', 'ctrlKey', 'metaKey', 'blur', 'windowBlur', 'pointerCancel', 'unmount'])(
        'does not add slider recording samples when %s settles or refuses its existing change',
        async (finish) => {
            const recording = vi.spyOn(automationUseCases, 'recordAutomationValue');
            setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => 1 });
            trackStore.set({
                ...trackStore.value!,
                tracks: [{ ...testTrack([structuredClone(compressor)]), automationMode: 'touch' }],
            });
            transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120 });
            const view = render(<Control deviceId={compressor.id} paramId="comp-threshold" />);
            const root = sliderTrack();
            const control = screen.getByRole('slider', { name: 'Threshold' });
            if (finish === 'keyboard') {
                fireEvent.keyDown(control, { key: 'End' });
            } else if (finish === 'numeric') {
                fireEvent.doubleClick(control);
                fireEvent.change(screen.getByRole('textbox'), { target: { value: '-30' } });
                fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
            } else if (finish === 'ctrlKey' || finish === 'metaKey') {
                fireEvent.pointerDown(root, { button: 0, pointerId: 2, [finish]: true });
            } else {
                fireEvent.pointerDown(root, { button: 0, pointerId: 2, clientX: 40, clientY: 10 });
                if (finish === 'blur') {
                    fireEvent.blur(control);
                } else if (finish === 'windowBlur') {
                    fireEvent.blur(window);
                } else if (finish === 'pointerCancel') {
                    fireEvent.pointerCancel(root, { pointerId: 2 });
                } else {
                    view.unmount();
                }
            }
            // Drain real queued work using a separate same-value command, never a fixed delay.
            await executeUserAppAction({
                type: 'setDeviceParameter',
                payload: {
                    deviceId: compressor.id,
                    paramId: 'comp-ratio',
                    value: 4,
                    automationRecordingPolicy: 'suppressed',
                },
            });
            expect(recording.mock.calls).toHaveLength(1);
            expect(recording.mock.calls[0]).toEqual([
                'track-1',
                'compressor-1:comp-threshold',
                expect.any(Number),
                1,
                expect.any(Symbol),
            ]);
        }
    );

    it('retains event-time recording inputs when a delayed final is refused without recording its runtime restoration', async () => {
        let beat = 1;
        const recording = vi.spyOn(automationUseCases, 'recordAutomationValue');
        setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => beat });
        trackStore.set({
            ...trackStore.value!,
            tracks: [{ ...testTrack([structuredClone(synth)]), automationMode: 'touch' }],
        });
        transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120 });
        automationStore.set({
            lanes: [
                {
                    id: 'ride',
                    trackId: 'track-1',
                    parameterId: 'synth-1:detune',
                    parameterName: 'Detune',
                    points: [],
                    objects: [],
                    visible: true,
                    enabled: true,
                    collapsed: false,
                    minValue: -100,
                    maxValue: 100,
                },
            ],
        });
        render(<Control />);
        beginKnob();
        moveKnob(85);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const snapshot = transactSnapshot(async (transaction) => {
            entered.resolve();
            await release.promise;
            const write = runWithAutomergeStorageTransaction(transaction, () => {
                trackStore.set({ ...trackStore.value!, tracks: [{ ...trackStore.value!.tracks[0]!, frozen: true }] });
            });
            write.commit();
        });
        try {
            await entered.promise;
            beat = 4;
            endKnob();
            beat = 19;
            await act(async () => {
                release.resolve();
                await snapshot;
            });
            await waitFor(() => expect(notifyUser).toHaveBeenCalledWith(expect.any(String), 'warning'));
            await waitFor(() => expect(knob()).toHaveAttribute('aria-valuenow', '5'));
            expect(rawValues()?.detune).toBe(5);
            expect(depth()).toBe(0);
            expect(writes().at(-1)).toBe(5);
            expect(recording.mock.calls).toEqual([
                ['track-1', 'synth-1:detune', 25, 1, expect.any(Symbol)],
                ['track-1', 'synth-1:detune', 25, 4, expect.any(Symbol)],
            ]);
            stopAutomationRecording();
            expect(
                automationStore.value?.lanes[0]?.points.map(({ beat: pointBeat, value }) => [pointBeat, value])
            ).toEqual([
                [1, 25],
                [4, 25],
            ]);
        } finally {
            await act(async () => {
                release.resolve();
                await snapshot;
            });
        }
    });
});
