import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
import { clearUndoHistory, resetActionReplayAuthority } from '#/modules/Command/useCases';
import {
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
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

import { createDefaultKit, TOASTER_PAD_COUNT } from '../../../models/ToasterKit';
import { fromToasterKitState, toToasterKitState } from '../../../models/ToasterKitState';
import { toasterStore } from '../../../stores/toasterStore';
import { getToasterHandlers } from '../../../useCases/getToasterHandlers';
import { initToasterKitPersistence } from '../../../useCases/initToasterKitPersistence';
import { resetToasterForProject } from '../../../useCases/resetToasterForProject';
import { initToasterSubscribers } from '../../../useCases/toasterSubscriber';
import { ToasterPanel } from '../ToasterPanel';

/**
 * What the engine has been told about each pad's `muted` and `soloed`. Those two flags are all the DSP
 * reads to silence a pad, so the store saying a pad is muted proves nothing about the sound.
 */
const engine = vi.hoisted(() => {
    const flags = { muted: new Map<number, number>(), soloed: new Map<number, number>() };
    const volumes = new Map<number, number>();
    const controls = {
        ready: true,
        setParam: () => undefined,
        noteOn: () => undefined,
        noteOff: () => undefined,
        allNotesOff: () => undefined,
        cancelScheduled: () => undefined,
        scheduleHit: () => undefined,
        setFillActive: () => undefined,
        setPadParam: (pad: number, name: string, value: number) => {
            if (name === 'muted' || name === 'soloed') {
                flags[name].set(pad, value);
            }
            if (name === 'volume') {
                volumes.set(pad, value);
            }
        },
    };
    return { flags, volumes, controls };
});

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
    getTrackStrip: () => ({ deviceNodes: [{ deviceId: 'toaster-1', toasterControls: engine.controls }] }),
    getToasterDeviceControls: () => engine.controls,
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
const PAD_NAMES = createDefaultKit().pads.map((pad) => pad.name);

const notificationBus = createEventBus<{
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
}>();

function seedProjectData() {
    return {
        version: 2,
        meta: {
            projectId: 'bbbbbbbb-bbbb-8bbb-8bbb-bbbbbbbbbbbb',
            name: 'Toaster Mute and Solo',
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

/** The pads, by index, the engine holds with the flag raised. */
function engineRaised(flag: 'muted' | 'soloed'): number[] {
    return Array.from(engine.flags[flag])
        .filter(([, value]) => value === 1)
        .map(([pad]) => pad);
}

/** The pads, by index, whose key on the strip is drawn pressed. */
function panelPressed(key: 'Mute' | 'Solo'): number[] {
    return PAD_NAMES.flatMap((name, pad) =>
        screen.getByRole('button', { name: `${key} ${name}` }).getAttribute('aria-pressed') === 'true' ? [pad] : []
    );
}

function openMixer(): void {
    render(<ToasterPanel deviceId={DEVICE_ID} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Mixer' }));
}

function savedPads() {
    const device = trackStore.value?.tracks.find((track) => track.id === 'track-1')?.devices[0];
    return fromToasterKitState(device?.deviceState).pads;
}

describe('the Toaster mixer in the panel, through to the engine', () => {
    let disposers: Array<() => void> = [];
    let indexedDb: ReturnType<typeof installTransactionalIndexedDb> | undefined;
    let raf: MockInstance<typeof requestAnimationFrame> | undefined;
    let frames: FrameRequestCallback[] = [];

    /** The frame on which the panel writes to the engine. */
    function runFrame(): void {
        for (const frame of frames.splice(0)) {
            frame(0);
        }
    }

    /** A press on a pad's M or S, then that frame. */
    function press(key: 'Mute' | 'Solo', pad: number): void {
        fireEvent.click(screen.getByRole('button', { name: `${key} ${String(PAD_NAMES[pad])}` }));
        runFrame();
    }

    beforeEach(async () => {
        engine.flags.muted.clear();
        engine.flags.soloed.clear();
        engine.volumes.clear();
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
        resetCrdtProjectAuthority('Toaster mute and solo');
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

        frames = [];
        raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
            frames.push(callback);
            return frames.length;
        });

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
        raf?.mockRestore();
        resetToasterForProject();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        removeCrdtDoc('root');
        await indexedDb?.dispose();
        vi.unstubAllGlobals();
        Container.clear();
    });

    it("chooses a strip's pad for the whole panel when its name is pressed", () => {
        openMixer();
        const name = PAD_NAMES[2] ?? '';

        fireEvent.click(screen.getByRole('button', { name }));

        expect(screen.getByTestId('toaster-pad-2')).toHaveAttribute('aria-pressed', 'true');
        const knobs = screen.getByRole('region', { name: 'Selected pad' });
        expect(within(knobs).getByRole('heading', { name })).toBeInTheDocument();
    });

    it("takes a volume set from a fader's keys to the engine and into the saved project", async () => {
        openMixer();

        fireEvent.keyDown(screen.getByRole('slider', { name: `${String(PAD_NAMES[3])} volume` }), { key: 'Home' });
        runFrame();

        expect([...engine.volumes]).toEqual([[3, 0]]);
        await waitFor(() => {
            expect(savedPads()[3]?.volume).toBe(0);
        });
    });

    it('lets the knobs under stacked pads run as wide as the pads', () => {
        openMixer();

        // jsdom lays nothing out: these are the caps the two columns are drawn to.
        expect(screen.getByRole('region', { name: 'Pads' })).toHaveClass('max-w-[390px]');
        const knobs = screen.getByRole('region', { name: 'Selected pad' });
        expect(knobs).toHaveClass('max-w-[390px]', '@min-[936px]:max-w-[382px]');
    });

    it('mutes the pad whose M is pressed, and no other', () => {
        openMixer();

        press('Mute', 2);

        expect(engineRaised('muted')).toEqual([2]);
        expect(panelPressed('Mute')).toEqual([2]);
    });

    it('solos the pad whose S is pressed, and no other', () => {
        openMixer();

        press('Solo', 4);

        expect(engineRaised('soloed')).toEqual([4]);
        expect(panelPressed('Solo')).toEqual([4]);
    });

    it('leaves the muted pad muted and no pad soloed once solo goes off again', () => {
        openMixer();
        press('Mute', 2);
        press('Solo', 4);
        expect(engineRaised('soloed')).toEqual([4]);
        expect(engineRaised('muted')).toEqual([2]);

        press('Solo', 4);

        expect(engineRaised('soloed')).toEqual([]);
        expect(engineRaised('muted')).toEqual([2]);
        expect(panelPressed('Solo')).toEqual([]);
        expect(panelPressed('Mute')).toEqual([2]);
    });

    it('shows a saved mute and solo after reopening, and tells the loading engine every pad', async () => {
        openMixer();
        press('Mute', 2);
        press('Solo', 4);
        await waitFor(() => {
            expect(savedPads()[2]?.muted).toBe(true);
            expect(savedPads()[4]?.soloed).toBe(true);
        });
        const saved = await buildProjectData({ includeAudioBuffers: false });
        if (!saved) {
            throw new Error('Failed to build the project data');
        }
        cleanup();

        expect(await applyImportedProjectData({ data: saved.data })).toBe(true);
        // Nothing of the session is left: the panel and the engine have only what was saved.
        expect(toasterStore.value).toEqual({});
        engine.flags.muted.clear();
        engine.flags.soloed.clear();
        const audio = createEventBus<{
            'audioDevice.loaded': { deviceId: string; deviceType: string };
            'audioDevice.removed': { deviceId: string; deviceType: string };
        }>();
        disposers.push(initToasterSubscribers({ eventBus: audio, logger: { info: () => undefined } }));
        openMixer();
        await audio.emit('audioDevice.loaded', { deviceId: DEVICE_ID, deviceType: 'toaster' });

        expect(panelPressed('Mute')).toEqual([2]);
        expect(panelPressed('Solo')).toEqual([4]);
        expect(engine.flags.muted.size).toBe(TOASTER_PAD_COUNT);
        expect(engine.flags.soloed.size).toBe(TOASTER_PAD_COUNT);
        expect(engineRaised('muted')).toEqual([2]);
        expect(engineRaised('soloed')).toEqual([4]);
    });
});
