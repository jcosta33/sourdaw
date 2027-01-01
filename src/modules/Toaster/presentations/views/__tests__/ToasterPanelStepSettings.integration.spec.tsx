import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
import { clearUndoHistory, resetActionReplayAuthority } from '#/modules/Command/useCases';
import {
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { applyImportedProjectData, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import {
    setNotificationEventBus,
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
} from '#/utils/Notification/notificationEventBus';

import { createDefaultKit, type Step, type ToasterKit } from '../../../models/ToasterKit';
import { fromToasterKitState, toToasterKitState } from '../../../models/ToasterKitState';
import { toasterStore } from '../../../stores/toasterStore';
import { getToasterHandlers } from '../../../useCases/getToasterHandlers';
import { initToasterKitPersistence } from '../../../useCases/initToasterKitPersistence';
import { resetToasterForProject } from '../../../useCases/resetToasterForProject';
import { ToasterPanel } from '../ToasterPanel';

const controls = vi.hoisted(() => ({
    ready: true,
    setParam: () => undefined,
    setPadParam: () => undefined,
    noteOn: () => undefined,
    noteOff: () => undefined,
    allNotesOff: () => undefined,
    cancelScheduled: () => undefined,
    scheduleHit: () => undefined,
    setFillActive: () => undefined,
}));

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
    getTrackStrip: () => ({ deviceNodes: [{ deviceId: 'toaster-1', toasterControls: controls }] }),
    getToasterDeviceControls: () => controls,
    ensureTrackStrip: vi.fn(() => ({ status: 'ready', externalPluginActivations: [] })),
    applyRuntimeGraphDelta: vi.fn(() => ({ acceptance: 'accepted', application: 'applied' })),
    mirrorDeviceChainDelta: vi.fn(() => Promise.resolve()),
    deactivateTrackStrip: vi.fn(),
    clearReportedLatency: vi.fn(),
    initializeTrackStripFromSnapshot: vi.fn(() => ({ acceptance: 'accepted', application: 'applied' })),
    matchesRuntimeDeviceChainTopology: vi.fn(() => true),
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

const DEVICE_ID = 'toaster-1';
/** A row that is not the first, so that a write landing on the wrong pad shows. */
const PAD = 2;
const STEP = 5;

const notificationBus = createEventBus<{
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
}>();

function seedProjectData() {
    return {
        version: 2,
        meta: {
            projectId: 'cccccccc-cccc-8ccc-8ccc-cccccccccccc',
            name: 'Toaster Step Settings',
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
                    name: 'Toaster Track',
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
                            id: DEVICE_ID,
                            name: 'Toaster 1',
                            type: 'toaster',
                            bypassed: false,
                            parameterValues: {},
                            deviceState: toToasterKitState(createDefaultKit()),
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
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        },
    };
}

function readStep(kit: ToasterKit | undefined, padIndex: number): Step | undefined {
    const pattern = kit?.patterns.find((candidate) => candidate.id === kit.activePatternId);
    return pattern?.tracks.find((track) => track.padIndex === padIndex)?.steps[STEP];
}

function storedStep(padIndex = PAD): Step | undefined {
    return readStep(toasterStore.value?.[DEVICE_ID]?.kit, padIndex);
}

function savedStep(padIndex = PAD): Step | undefined {
    const device = trackStore.value?.tracks.find((track) => track.id === 'track-1')?.devices[0];
    return readStep(fromToasterKitState(device?.deviceState), padIndex);
}

function openPanel(): HTMLElement {
    render(<ToasterPanel deviceId={DEVICE_ID} />);
    return screen.getByTestId(`toaster-step-${PAD}-${STEP}`);
}

function clickStep(cell: HTMLElement): void {
    fireEvent.pointerDown(cell, { button: 0 });
}

describe('step edits in the Toaster panel, through to the saved kit', () => {
    let disposers: Array<() => void> = [];
    let indexedDb: ReturnType<typeof installTransactionalIndexedDb> | undefined;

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
        resetCrdtProjectAuthority('Toaster step settings');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        registerProjectLifecycle();
        registerSupportingServicePorts();
        registerDeviceEnginePorts();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getToasterHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        resetToasterForProject();
        disposers = [setupProjectionBridge(), initDeviceStateReconciliation(), initToasterKitPersistence()];

        if (!(await applyImportedProjectData({ data: seedProjectData() }))) {
            throw new Error('Failed to seed project data');
        }
    });

    afterEach(async () => {
        for (const dispose of disposers.reverse()) {
            dispose();
        }
        cleanup();
        resetToasterForProject();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        removeCrdtDoc('root');
        await indexedDb?.dispose();
        vi.unstubAllGlobals();
        Container.clear();
    });

    it('takes a click on a step to the store and the saved kit, for that pad only', async () => {
        clickStep(openPanel());

        expect(storedStep()?.active).toBe(true);
        expect(storedStep(0)?.active).toBe(false);
        await waitFor(() => {
            expect(savedStep()?.active).toBe(true);
        });
        expect(savedStep(0)?.active).toBe(false);
    });

    it('takes Alt and Up on a step to the store and the saved kit', async () => {
        const cell = openPanel();
        clickStep(cell);
        const before = storedStep()?.velocity ?? Number.NaN;
        // Two down and one up, which ends one step below wherever the step started.
        const lowered = expect.closeTo(before - 0.05);

        fireEvent.keyDown(cell, { key: 'ArrowDown', altKey: true });
        fireEvent.keyDown(cell, { key: 'ArrowDown', altKey: true });
        fireEvent.keyDown(cell, { key: 'ArrowUp', altKey: true });

        expect(storedStep()?.velocity).toEqual(lowered);
        await waitFor(() => {
            expect(savedStep()?.velocity).toEqual(lowered);
        });
    });

    it('takes a choice in the card to the store and the saved kit', async () => {
        const cell = openPanel();
        clickStep(cell);
        cell.focus();
        fireEvent.keyDown(cell, { key: 'l' });

        fireEvent.click(screen.getByRole('menuitemradio', { name: '3×' }));

        expect(storedStep()?.retriggerCount).toBe(2);
        expect(storedStep(0)?.retriggerCount).toBe(0);
        await waitFor(() => {
            expect(savedStep()?.retriggerCount).toBe(2);
        });
    });
});
