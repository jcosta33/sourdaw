import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillTransportRegisteredPorts } from '#/app/__tests__/fillTransportRegisteredPorts';
import { initDeviceStateReconciliation } from '#/app/initDeviceStateReconciliation';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { installTransactionalIndexedDb } from '#/infra/testing/installTransactionalIndexedDb';
import { trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, resetActionReplayAuthority, undo } from '#/modules/Command/useCases';
import {
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';
import {
    applyImportedProjectData,
    buildProjectData,
    setProjectIdentityTransitionDependencies,
} from '#/modules/Project/useCases';
import {
    setNotificationEventBus,
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
} from '#/utils/Notification/notificationEventBus';

import { createDefaultKit } from '../../../models/ToasterKit';
import { fromToasterKitState, toToasterKitState } from '../../../models/ToasterKitState';
import {
    pendingPadSelectionStore,
    registerToasterDevice,
    selectPad,
    toasterStore,
    updateKit,
} from '../../../stores/toasterStore';
import { getToasterHandlers } from '../../../useCases/getToasterHandlers';
import { initToasterKitPersistence } from '../../../useCases/initToasterKitPersistence';
import { resetToasterForProject } from '../../../useCases/resetToasterForProject';
import { ToasterPanel } from '../ToasterPanel';

const notificationBus = createEventBus<{
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
}>();

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioContext: () => ({}),
    clearRuntimeCachedAudioBuffers: vi.fn(() => Promise.resolve()),
    importCachedAudioBuffers: vi.fn(() => Promise.resolve({ persist: () => Promise.resolve(true), publish: () => 0 })),
    prepareCachedAudioBuffersFromIdb: vi.fn(() => Promise.resolve({ cancel: () => undefined, publish: () => 0 })),
    exportCachedAudioBuffers: vi.fn(() => Promise.resolve({})),
    resetAudioGraph: vi.fn(),
    stopAllScheduled: vi.fn(),
    stopAudioRecording: vi.fn(),
    forgetProjectLatchedPedals: vi.fn(),
    setMasterGainValue: vi.fn(),
    getTrackStrip: vi.fn(() => ({ deviceNodes: [] })),
    ensureTrackStrip: vi.fn(() => ({ status: 'ready', externalPluginActivations: [] })),
    applyRuntimeGraphDelta: vi.fn(() => ({ acceptance: 'accepted', application: 'applied' })),
    mirrorDeviceChainDelta: vi.fn(() => Promise.resolve()),
    deactivateTrackStrip: vi.fn(),
    clearReportedLatency: vi.fn(),
    initializeTrackStripFromSnapshot: vi.fn(() => ({ acceptance: 'accepted', application: 'applied' })),
    matchesRuntimeDeviceChainTopology: vi.fn(() => true),
    getToasterDeviceControls: vi.fn(() => ({
        ready: true,
        setParam: vi.fn(),
        setPadParam: vi.fn(),
        noteOn: vi.fn(),
        noteOff: vi.fn(),
        allNotesOff: vi.fn(),
        cancelScheduled: vi.fn(),
        scheduleHit: vi.fn(),
        setFillActive: vi.fn(),
    })),
    writeNativeBuiltinParameters: vi.fn(),
    getAudioTime: () => 0,
    getAudioSampleRate: () => 48000,
    reconcileAutoInputMonitoring: vi.fn(),
    stopTrackInputMonitoring: vi.fn(),
    rearmCommittedTrackInputMonitoring: vi.fn(),
    cancelTrackAutomationRamps: vi.fn(),
}));

vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/useCases')>()),
    unloadPlugin: vi.fn(() => Promise.resolve()),
    unloadPluginsBeforeProjectSwitch: vi.fn(() => Promise.resolve()),
    settleProjectSwitchPluginTeardown: vi.fn(),
}));

vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    compactProject: vi.fn(() => Promise.resolve()),
    persistCrdtProject: vi.fn(() => Promise.resolve()),
    startCrdtAutoSave: vi.fn(() => vi.fn()),
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    stopPlayback: vi.fn(() => Promise.resolve()),
    countSettledTakes: () => 0,
    ensureTrackStrips: vi.fn(() => ({ status: 'ready', externalPluginActivations: [] })),
}));

vi.mock('#/modules/AiRuntime/useCases', () => ({
    cancelActiveAgentRuns: vi.fn(),
}));

function makePadTracks(prefix: string, parentId: string) {
    return Array.from({ length: 16 }, (_, index) => ({
        id: `${prefix}-${index}`,
        name: index === 0 ? 'Kick' : `Pad ${index}`,
        kind: 'midi' as const,
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#00ff88',
        clips: [],
        devices: [],
        midiFx: [],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' as const },
        parentId,
        collapsed: false,
        inputMonitoring: 'auto' as const,
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read' as const,
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
    }));
}

function seedProjectData() {
    const kit1 = createDefaultKit();
    const kit2 = createDefaultKit();
    kit2.patterns[0]!.tracks[0]!.steps[0]!.active = true;
    kit2.patterns[0]!.tracks[0]!.steps[8]!.active = true;

    return {
        version: 2,
        meta: {
            projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
            name: 'Toaster Integration',
            createdAt: 0,
            updatedAt: 0,
            keyRoot: 0,
            scaleName: 'major',
            tuning: { name: '12-TET', frequencies: [440] },
        },
        tempoMap: { changes: [{ beat: 0, tempo: 120, curve: 'instant' as const, id: 'tempo-1' }] },
        arrangement: {
            tracks: [
                {
                    id: 'track-1',
                    name: 'Toaster Track 1',
                    kind: 'midi' as const,
                    muted: false,
                    soloed: false,
                    armed: false,
                    gain: 1,
                    pan: 0,
                    color: '#00ff88',
                    clips: [],
                    devices: [
                        {
                            id: 'toaster-1',
                            name: 'Toaster 1',
                            type: 'toaster',
                            bypassed: false,
                            parameterValues: {},
                            deviceState: toToasterKitState(kit1),
                        },
                    ],
                    midiFx: [],
                    sends: [],
                    frozen: false,
                    freezeState: { status: 'unfrozen' as const },
                    parentId: null,
                    collapsed: false,
                    inputMonitoring: 'auto' as const,
                    hidden: false,
                    disabled: false,
                    height: 80,
                    outputId: 'master',
                    automationMode: 'read' as const,
                    groupId: null,
                    soloSafe: false,
                    notes: '',
                    inputId: null,
                    activeAlternativeId: 'alt-1',
                    alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
                    vcaGroupId: null,
                    midiOutputTrackId: null,
                    followChordTrack: false,
                },
                ...makePadTracks('pad', 'track-1'),
                {
                    id: 'track-2',
                    name: 'Toaster Track 2',
                    kind: 'midi' as const,
                    muted: false,
                    soloed: false,
                    armed: false,
                    gain: 1,
                    pan: 0,
                    color: '#00ff88',
                    clips: [],
                    devices: [
                        {
                            id: 'toaster-2',
                            name: 'Toaster 2',
                            type: 'toaster',
                            bypassed: false,
                            parameterValues: {},
                            deviceState: toToasterKitState(kit2),
                        },
                    ],
                    midiFx: [],
                    sends: [],
                    frozen: false,
                    freezeState: { status: 'unfrozen' as const },
                    parentId: null,
                    collapsed: false,
                    inputMonitoring: 'auto' as const,
                    hidden: false,
                    disabled: false,
                    height: 80,
                    outputId: 'master',
                    automationMode: 'read' as const,
                    groupId: null,
                    soloSafe: false,
                    notes: '',
                    inputId: null,
                    activeAlternativeId: 'alt-1',
                    alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
                    vcaGroupId: null,
                    midiOutputTrackId: null,
                    followChordTrack: false,
                },
                ...makePadTracks('pad2', 'track-2'),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        },
    };
}

function assertKickStepsInDom(expectedActive: readonly number[]) {
    const activeSet = new Set(expectedActive);
    for (let stepIdx = 0; stepIdx < 16; stepIdx += 1) {
        expect(screen.getByTestId(`toaster-step-0-${stepIdx}`)).toHaveAttribute(
            'aria-checked',
            activeSet.has(stepIdx) ? 'true' : 'false'
        );
    }
}

function assertKickStepsInKit(deviceState: unknown, expectedActive: readonly number[]) {
    const decoded = fromToasterKitState(deviceState);
    const kickTrack = decoded.patterns[0]?.tracks.find((track) => track.padIndex === 0);
    const activeSet = new Set(expectedActive);
    for (let stepIdx = 0; stepIdx < 16; stepIdx += 1) {
        expect(kickTrack?.steps[stepIdx]?.active).toBe(activeSet.has(stepIdx));
    }
}

function assertBakedKickClipNotes() {
    const clip = trackStore.value?.tracks.find((track) => track.id === 'pad-0')?.clips[0];
    if (!clip) {
        throw new Error('Baked clip missing on pad-0');
    }
    const notes = midiStore.value?.notesByClipId[clip.id];
    expect(notes?.map((note) => ({ pitch: note.pitch, startBeat: note.startBeat }))).toEqual([
        { pitch: 36, startBeat: 0 },
        { pitch: 36, startBeat: 0.75 },
        { pitch: 36, startBeat: 1.25 },
    ]);
}

describe('ToasterPanel project import hydration & live step matrix', () => {
    let disposeProjection: (() => void) | undefined;
    let disposeReconciliation: (() => void) | undefined;
    let disposePersistence: (() => void) | undefined;
    let indexedDb: ReturnType<typeof installTransactionalIndexedDb> | undefined;
    let raf: MockInstance<typeof requestAnimationFrame> | undefined;
    let frames: FrameRequestCallback[];

    beforeEach(async () => {
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        indexedDb = installTransactionalIndexedDb();
        Container.clear();
        fillCommandRegisteredPorts();
        fillActionDispatchRegisteredPorts();
        fillAudioEngineToken();
        fillTransportRegisteredPorts();
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        setNotificationEventBus(notificationBus);
        setArrangementEventBus({ emit: () => Promise.resolve() });
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Toaster import hydration');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        registerProjectLifecycle();
        registerSupportingServicePorts();
        registerDeviceEnginePorts();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getMidiNoteTransformHandlers());
        registerHandlerMap(getToasterHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        resetToasterForProject();

        frames = [];
        raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
            frames.push(callback);
            return frames.length;
        });

        disposeProjection = setupProjectionBridge();
        disposeReconciliation = initDeviceStateReconciliation();
        disposePersistence = initToasterKitPersistence();

        const seeded = seedProjectData();
        const success = await applyImportedProjectData({ data: seeded });
        if (!success) {
            throw new Error('Failed to seed project data');
        }

        const track2DeviceState = seeded.arrangement.tracks.find((track) => track.id === 'track-2')?.devices[0]
            ?.deviceState;
        registerToasterDevice('toaster-1');
        registerToasterDevice('toaster-2', fromToasterKitState(track2DeviceState));
    });

    afterEach(async () => {
        disposePersistence?.();
        disposePersistence = undefined;
        disposeReconciliation?.();
        disposeReconciliation = undefined;
        disposeProjection?.();
        disposeProjection = undefined;
        cleanup();
        raf?.mockRestore();
        raf = undefined;
        resetToasterForProject();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        removeCrdtDoc('root');
        await indexedDb?.dispose();
        indexedDb = undefined;
        vi.unstubAllGlobals();
        Container.clear();
    });

    it('restores the saved A1 Kick step matrix, independent second-instance state, baked Kick clip, and fresh re-export round-trip after project import without audioDevice.loaded', async () => {
        render(<ToasterPanel deviceId="toaster-1" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));
        fireEvent.click(screen.getByRole('button', { name: 'Trigger Kick' }));

        const spinbuttons = screen.getAllByRole('spinbutton');
        const hitsInput = spinbuttons[0];
        const stepsInput = spinbuttons[1];
        if (!hitsInput || !stepsInput) {
            throw new Error('Fill spinbuttons not found');
        }

        fireEvent.change(hitsInput, { target: { value: '3' } });
        fireEvent.change(stepsInput, { target: { value: '8' } });
        fireEvent.click(screen.getByRole('button', { name: /toast/i }));

        assertKickStepsInDom([0, 3, 5]);

        await waitFor(() => {
            const deviceState = trackStore.value?.tracks
                .find((track) => track.id === 'track-1')
                ?.devices.find((device) => device.id === 'toaster-1')?.deviceState;
            assertKickStepsInKit(deviceState, [0, 3, 5]);
        });

        fireEvent.click(screen.getByRole('button', { name: /to timeline/i }));
        await waitFor(() => {
            const track = trackStore.value?.tracks.find((item) => item.id === 'pad-0');
            expect(track?.clips.length).toBe(1);
        });
        assertBakedKickClipNotes();

        const exported = await buildProjectData({ includeAudioBuffers: false });
        if (!exported) {
            throw new Error('Failed to build exported project data');
        }
        const exportedDevice1 = exported.data.arrangement.tracks
            .find((track) => track.id === 'track-1')
            ?.devices.find((device) => device.id === 'toaster-1');
        assertKickStepsInKit(exportedDevice1?.deviceState, [0, 3, 5]);

        const exportedDevice2 = exported.data.arrangement.tracks
            .find((track) => track.id === 'track-2')
            ?.devices.find((device) => device.id === 'toaster-2');
        assertKickStepsInKit(exportedDevice2?.deviceState, [0, 8]);

        const exportedPad0 = exported.data.arrangement.tracks.find((track) => track.id === 'pad-0');
        expect(exportedPad0?.clips).toHaveLength(1);

        cleanup();

        const successImport = await applyImportedProjectData({ data: exported.data });
        expect(successImport).toBe(true);
        expect(toasterStore.value).toEqual({});

        render(<ToasterPanel deviceId="toaster-1" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));
        fireEvent.click(screen.getByRole('button', { name: 'Trigger Kick' }));

        assertKickStepsInDom([0, 3, 5]);
        assertBakedKickClipNotes();

        expect(toasterStore.value?.['toaster-2']).toBeUndefined();
        cleanup();

        render(<ToasterPanel deviceId="toaster-2" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));
        fireEvent.click(screen.getByRole('button', { name: 'Trigger Kick' }));
        assertKickStepsInDom([0, 8]);

        const reExported = await buildProjectData({ includeAudioBuffers: false });
        if (!reExported) {
            throw new Error('Failed to re-export project data');
        }
        cleanup();

        const successReImport = await applyImportedProjectData({ data: reExported.data });
        expect(successReImport).toBe(true);
        expect(toasterStore.value).toEqual({});

        render(<ToasterPanel deviceId="toaster-1" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));
        fireEvent.click(screen.getByRole('button', { name: 'Trigger Kick' }));
        assertKickStepsInDom([0, 3, 5]);
        assertBakedKickClipNotes();
    }, 15_000);

    it('persists post-import step edits made in ToasterPanel before audioDevice.loaded', async () => {
        render(<ToasterPanel deviceId="toaster-1" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));
        fireEvent.click(screen.getByRole('button', { name: 'Trigger Kick' }));

        const spinbuttons = screen.getAllByRole('spinbutton');
        const hitsInput = spinbuttons[0];
        const stepsInput = spinbuttons[1];
        if (!hitsInput || !stepsInput) {
            throw new Error('Fill spinbuttons not found');
        }
        fireEvent.change(hitsInput, { target: { value: '3' } });
        fireEvent.change(stepsInput, { target: { value: '8' } });
        fireEvent.click(screen.getByRole('button', { name: /toast/i }));

        await waitFor(() => {
            const deviceState = trackStore.value?.tracks
                .find((track) => track.id === 'track-1')
                ?.devices.find((device) => device.id === 'toaster-1')?.deviceState;
            assertKickStepsInKit(deviceState, [0, 3, 5]);
        });

        const exported = await buildProjectData({ includeAudioBuffers: false });
        if (!exported) {
            throw new Error('Failed to build exported project data');
        }
        cleanup();

        const successImport = await applyImportedProjectData({ data: exported.data });
        expect(successImport).toBe(true);
        expect(toasterStore.value).toEqual({});

        render(<ToasterPanel deviceId="toaster-1" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));
        fireEvent.click(screen.getByRole('button', { name: 'Trigger Kick' }));

        fireEvent.keyDown(screen.getByTestId('toaster-step-0-2'), { key: 'Enter' });
        assertKickStepsInDom([0, 2, 3, 5]);

        await waitFor(() => {
            const state = toasterStore.value?.['toaster-1'];
            const kickTrack = state?.kit.patterns[0]?.tracks.find((track) => track.padIndex === 0);
            expect(kickTrack?.steps[0]?.active).toBe(true);
            expect(kickTrack?.steps[2]?.active).toBe(true);
            expect(kickTrack?.steps[3]?.active).toBe(true);
            expect(kickTrack?.steps[5]?.active).toBe(true);
        });

        await waitFor(() => {
            const deviceState = trackStore.value?.tracks
                .find((track) => track.id === 'track-1')
                ?.devices.find((device) => device.id === 'toaster-1')?.deviceState;
            assertKickStepsInKit(deviceState, [0, 2, 3, 5]);
        });

        const postEditExport = await buildProjectData({ includeAudioBuffers: false });
        if (!postEditExport) {
            throw new Error('Failed to build post-edit exported project data');
        }
        const postEditDevice1 = postEditExport.data.arrangement.tracks
            .find((track) => track.id === 'track-1')
            ?.devices.find((device) => device.id === 'toaster-1');
        assertKickStepsInKit(postEditDevice1?.deviceState, [0, 2, 3, 5]);
    });

    it('restores the saved Kick step matrix and persists post-Undo edits when removeDevice is undone before audioDevice.loaded', async () => {
        render(<ToasterPanel deviceId="toaster-1" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));
        fireEvent.click(screen.getByRole('button', { name: 'Trigger Kick' }));

        const spinbuttons = screen.getAllByRole('spinbutton');
        const hitsInput = spinbuttons[0];
        const stepsInput = spinbuttons[1];
        if (!hitsInput || !stepsInput) {
            throw new Error('Fill spinbuttons not found');
        }
        fireEvent.change(hitsInput, { target: { value: '3' } });
        fireEvent.change(stepsInput, { target: { value: '8' } });
        fireEvent.click(screen.getByRole('button', { name: /toast/i }));

        await waitFor(() => {
            const deviceState = trackStore.value?.tracks
                .find((track) => track.id === 'track-1')
                ?.devices.find((device) => device.id === 'toaster-1')?.deviceState;
            assertKickStepsInKit(deviceState, [0, 3, 5]);
        });

        cleanup();

        await executeAppAction({ type: 'removeDevice', payload: { deviceId: 'toaster-1' } });
        expect(trackStore.value?.tracks.find((track) => track.id === 'track-1')?.devices).toEqual([]);
        await waitFor(() => expect(toasterStore.value?.['toaster-1']).toBeUndefined());

        updateKit('toaster-1', { swing: 0.9 });
        selectPad('toaster-1', 4);
        expect(toasterStore.value?.['toaster-1']).toBeUndefined();
        expect(pendingPadSelectionStore.value?.['toaster-1']).toBeUndefined();

        const undoResult = await undo();
        expect(undoResult.headConsumed).toBe(true);
        expect(toasterStore.value?.['toaster-1']).toBeUndefined();

        render(<ToasterPanel deviceId="toaster-1" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));
        fireEvent.click(screen.getByRole('button', { name: 'Trigger Kick' }));
        assertKickStepsInDom([0, 3, 5]);
        expect(toasterStore.value?.['toaster-1']?.kit.swing).toBe(0);
        expect(toasterStore.value?.['toaster-1']?.selectedPadIndex).toBe(0);

        fireEvent.keyDown(screen.getByTestId('toaster-step-0-2'), { key: 'Enter' });
        assertKickStepsInDom([0, 2, 3, 5]);

        await waitFor(() => {
            const deviceState = trackStore.value?.tracks
                .find((track) => track.id === 'track-1')
                ?.devices.find((device) => device.id === 'toaster-1')?.deviceState;
            assertKickStepsInKit(deviceState, [0, 2, 3, 5]);
        });
    });
});
