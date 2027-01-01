import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { initDeviceStateReconciliation } from '#/app/initDeviceStateReconciliation';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { resolveEligibleDeviceWriteTarget, type Track, trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { leaveSession } from '#/modules/Collaboration/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import * as commandUseCases from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    settlePendingProjectWritesAndCaptureRevision,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { defaultGrooveTemplateState, grooveTemplateStore } from '#/modules/MIDI/stores';
import { getScopedGrooveConsumerId } from '#/modules/MIDI/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import {
    setNotificationEventBus,
    type NotifyPayload,
    type ConfirmPayload,
    type PromptPayload,
} from '#/utils/Notification/notificationEventBus';

import { createDefaultKit } from '../../../models/ToasterKit';
import { fromToasterKitState, toToasterKitState } from '../../../models/ToasterKitState';
import {
    registerToasterDevice,
    resetToasterDeviceLifecycleState,
    toasterStore,
    updatePad,
} from '../../../stores/toasterStore';
import { getToasterHandlers } from '../../../useCases/getToasterHandlers';
import { getToasterPadCapabilities } from '../../../useCases/getToasterPadCapabilities';
import { getToasterPatternGrooveStatus } from '../../../useCases/getToasterPatternGrooveStatus';
import { getToasterPresetKit } from '../../../useCases/getToasterPresetKit';
import { initToasterKitPersistence } from '../../../useCases/initToasterKitPersistence';
import { activeNoteRepeatSessions } from '../../../useCases/noteRepeatState';
import { projectToasterKitToEngineMessages } from '../../../useCases/projectToasterKitToEngineMessages';
import { selectToasterFactoryKit } from '../../../useCases/selectToasterFactoryKit';
import { startNoteRepeat } from '../../../useCases/startNoteRepeat';
import { stopNoteRepeat } from '../../../useCases/stopNoteRepeat';
import { stopSequencer } from '../../../useCases/stopSequencer';
import { setToasterPadParam } from '../../../useCases/toasterParamBridge/setToasterPadParam';
import { ToasterPanel } from '../ToasterPanel';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const engine = vi.hoisted(() => ({
    getAudioTime: vi.fn(() => 0),
    getTrackStrip: vi.fn(),
    ensureTrackStrip: vi.fn(),
    getToasterDeviceControls: vi.fn(),
    writeNativeBuiltinParameters: vi.fn(),
}));
// The panel, owning stores, bridge, persistence command and real sequencer stay
// connected. Only the live AudioEngine boundary is observed in this environment.
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getTrackStrip: engine.getTrackStrip,
    ensureTrackStrip: engine.ensureTrackStrip,
    getToasterDeviceControls: engine.getToasterDeviceControls,
    writeNativeBuiltinParameters: engine.writeNativeBuiltinParameters,
    getAudioTime: engine.getAudioTime,
    getAudioSampleRate: () => 48000,
    reconcileAutoInputMonitoring: vi.fn(),
    stopTrackInputMonitoring: vi.fn(),
    rearmCommittedTrackInputMonitoring: vi.fn(),
}));

const DEVICE_ID = 'toaster-current';
const OTHER_ID = 'toaster-other';
const notificationBus = createEventBus<{
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
}>();
function controls() {
    return {
        ready: true,
        setParam: vi.fn(),
        setPadParam: vi.fn(),
        noteOn: vi.fn(),
        noteOff: vi.fn(),
        allNotesOff: vi.fn(),
        cancelScheduled: vi.fn(),
        scheduleHit: vi.fn(),
        setFillActive: vi.fn(),
    };
}
const current = controls();
const other = controls();
function track(): Track {
    return {
        id: 'track-1',
        name: 'Toaster track',
        kind: 'midi',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#00ff88',
        clips: [],
        devices: [DEVICE_ID, OTHER_ID].map((id) => ({
            id,
            name: id,
            type: 'toaster',
            bypassed: false,
            parameterValues: {},
            deviceState: toToasterKitState(createDefaultKit()),
        })),
        midiFx: [],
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
    };
}
/** Shows a section: the sequence box's two views are tabs, and Kits is a key that opens the list over them. */
function view(value: 'Kits' | 'Pattern' | 'Mixer'): void {
    fireEvent.click(screen.getByRole(value === 'Kits' ? 'button' : 'tab', { name: value }));
}
async function choosePattern(name: string): Promise<void> {
    fireEvent.keyDown(screen.getByRole('button', { name: /, choose pattern$/ }), { key: 'Enter' });
    await act(async () => {
        fireEvent.click(screen.getByRole('menuitemradio', { name }));
    });
}
function selectedState() {
    const state = toasterStore.value?.[DEVICE_ID];
    if (!state) {
        throw new Error('Expected current Toaster instance');
    }
    return state;
}

async function startRepeatOverKickPattern(): Promise<void> {
    const kit = createDefaultKit();
    const kickTrack = kit.patterns[0]?.tracks.find((track) => track.padIndex === 0);
    if (!kickTrack) {
        throw new Error('Expected a Kick track');
    }
    for (const step of kickTrack.steps) {
        step.active = true;
    }
    await act(async () => {
        toasterStore.set({ ...toasterStore.value, [DEVICE_ID]: { ...selectedState(), kit } });
    });
    vi.useFakeTimers();
    const startTime = Date.now();
    engine.getAudioTime.mockImplementation(() => (Date.now() - startTime) / 1000);
    render(<ToasterPanel deviceId={DEVICE_ID} />);
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    fireEvent.click(screen.getByRole('button', { name: 'Note repeat mode' }));
    expect(current.scheduleHit).toHaveBeenCalledWith(expect.objectContaining({ pad: 0 }));
    vi.clearAllMocks();
}

function advancePlayback(): void {
    act(() => {
        vi.advanceTimersByTime(500);
    });
}

function expectNoDeviceCalls({ ready: _ready, ...spies }: ReturnType<typeof controls>): void {
    for (const spy of Object.values(spies)) {
        expect(spy).not.toHaveBeenCalled();
    }
}

function expectIndependentKickScheduling(): void {
    expect(current.scheduleHit).toHaveBeenCalled();
    for (const call of current.scheduleHit.mock.calls) {
        expect(call[0]).toEqual(expect.objectContaining({ pad: 0 }));
    }
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();
    expect(current.allNotesOff).not.toHaveBeenCalled();
    expect(current.noteOff).not.toHaveBeenCalled();
    expect(engine.writeNativeBuiltinParameters).not.toHaveBeenCalled();
    expectNoDeviceCalls(other);
}

describe('Toaster sections keep the real performance connected', () => {
    let raf: MockInstance<typeof requestAnimationFrame>;
    let frames: FrameRequestCallback[];
    let disposePersistence: () => void;
    function flushFrame(): void {
        const queued = frames;
        frames = [];
        act(() => {
            for (const callback of queued) {
                callback(0);
            }
        });
    }
    beforeEach(() => {
        vi.clearAllMocks();
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        setNotificationEventBus(notificationBus);
        engine.getAudioTime.mockReturnValue(0);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Toaster disclosure');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getToasterHandlers());
        commandUseCases.clearUndoHistory();
        commandUseCases.resetActionReplayAuthority();
        commandUseCases.setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' as const }),
            clear: () => undefined,
        });
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
        trackStore.set({ tracks: [track()], selectedTrackId: 'track-1', ghostClips: [] });
        disposePersistence = initToasterKitPersistence();
        registerToasterDevice(DEVICE_ID);
        registerToasterDevice(OTHER_ID);
        const strip = {
            deviceNodes: [
                { deviceId: OTHER_ID, toasterControls: other },
                { deviceId: DEVICE_ID, toasterControls: current },
            ],
        };
        engine.getTrackStrip.mockReturnValue(strip);
        engine.ensureTrackStrip.mockReturnValue(strip);
        engine.getToasterDeviceControls.mockImplementation((id: string) => (id === DEVICE_ID ? current : other));
        frames = [];
        raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
            frames.push(callback);
            return frames.length;
        });
        settlePendingProjectWritesAndCaptureRevision();
    });
    afterEach(() => {
        disposePersistence();
        cleanup();
        stopSequencer(DEVICE_ID);
        stopSequencer(OTHER_ID);
        vi.useRealTimers();
        raf.mockRestore();
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
        commandUseCases.clearUndoHistory();
        commandUseCases.resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        agentProjectRepairStateStore.set(null);
        projectStore.set(defaultProjectStoreState);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });
    it('reaches an independent B from the factory kit and persists its edit and morph controls', async ({
        onTestFailed,
    }) => {
        const started = performance.now();
        const cpuStarted = process.cpuUsage();
        const stages: { stage: string; wallMs: number; cpuUserMs: number; cpuSystemMs: number }[] = [];
        const mark = (stage: string) => {
            const cpu = process.cpuUsage(cpuStarted);
            stages.push({
                stage,
                wallMs: performance.now() - started,
                cpuUserMs: cpu.user / 1000,
                cpuSystemMs: cpu.system / 1000,
            });
        };
        onTestFailed(() => {
            console.error(
                'Toaster persistence phases:',
                "cumulative marks from the case's start;",
                'the last mark names the phase in progress when the case ended.',
                JSON.stringify(stages)
            );
        });
        mark('callback started');
        projectStore.set({ ...defaultProjectStoreState, initialized: true, loading: false });
        mark('render pending');
        render(<ToasterPanel deviceId={DEVICE_ID} />);
        mark('render complete');
        view('Pattern');
        mark('Pattern mounted');
        expect(screen.getByRole('button', { name: 'Copy as B' })).toBeEnabled();
        mark('copy B pending');
        fireEvent.click(screen.getByRole('button', { name: 'Copy as B' }));
        await waitFor(() => expect(selectedState().kit.patterns).toHaveLength(2));
        mark('copy B committed');
        expect(selectedState().kit.activePatternId).toBe('A1');
        const target = screen.getByLabelText('Morph B target', { selector: 'select' });
        expect(target).toHaveValue('B1');
        fireEvent.change(target, { target: { value: '' } });
        await waitFor(() => expect(selectedState().kit.morph?.targetPatternId).toBeNull());
        // With no B chosen there is no morph key to press at all.
        expect(screen.queryByRole('button', { name: /^Morph o/ })).not.toBeInTheDocument();
        fireEvent.change(target, { target: { value: 'B1' } });
        await waitFor(() => expect(selectedState().kit.morph?.targetPatternId).toBe('B1'));
        expect(screen.getByRole('button', { name: 'Morph off' })).toBeEnabled();

        mark('select B pending');
        await choosePattern('Pattern B1');
        await waitFor(() => expect(selectedState().kit.activePatternId).toBe('B1'));
        mark('select B committed');
        mark('B step edit pending');
        fireEvent.keyDown(screen.getByTestId('toaster-step-0-1'), { key: 'Enter' });
        await waitFor(() => expect(selectedState().kit.patterns[1]?.tracks[0]?.steps[1]?.active).toBe(true));
        mark('B step edit observed');
        expect(selectedState().kit.patterns[0]?.tracks[0]?.steps[1]?.active).toBe(false);
        const morphKey = screen.getByRole('button', { name: 'Morph off' });
        expect(morphKey).toBeDisabled();
        expect(within(morphKey).getByText('Off')).toHaveClass('text-text-secondary!');
        expect(morphKey).not.toHaveClass('text-text-secondary!');

        mark('select A pending');
        await choosePattern('Pattern A1');
        await waitFor(() => expect(selectedState().kit.activePatternId).toBe('A1'));
        mark('select A committed');
        mark('enable morph pending');
        fireEvent.click(screen.getByRole('button', { name: 'Morph off' }));
        await waitFor(() => expect(selectedState().kit.morph?.enabled).toBe(true));
        mark('enable morph committed');
        mark('position pending');
        const position = screen.getByRole('spinbutton', { name: 'Morph position' });
        expect(position).toHaveValue('0%');
        fireEvent.change(position, { target: { value: '50' } });
        fireEvent.keyDown(position, { key: 'Enter' });
        await waitFor(() => expect(selectedState().kit.morph?.position).toBe(0.5));
        mark('position committed');
        mark('saved state and restored UI pending');

        const savedChunk = trackStore.value?.tracks[0]?.devices[0]?.deviceState;
        expect(savedChunk).toBeDefined();
        const restored = fromToasterKitState(savedChunk);
        expect(restored.patterns[1]?.tracks[0]?.steps[1]?.active).toBe(true);
        expect(restored.morph).toEqual({ enabled: true, targetPatternId: 'B1', position: 0.5 });

        act(() => {
            toasterStore.set({});
            resetToasterDeviceLifecycleState();
            registerToasterDevice(DEVICE_ID, restored);
        });
        expect(selectedState().kit.patterns[1]?.tracks[0]?.steps[1]?.active).toBe(true);
        expect(screen.getByLabelText('Morph B target', { selector: 'select' })).toHaveValue('B1');
        expect(screen.getByRole('button', { name: 'Morph on' })).toBeEnabled();
        expect(screen.getByRole('spinbutton', { name: 'Morph position' })).toHaveValue('50%');
        mark('saved state and restored UI complete');
        // Multiple bounded waits and section updates share this overall deadline.
    }, 10_000);
    it('routes a step velocity drag to the selected pattern track only', async () => {
        const state = selectedState();
        const kit = {
            ...state.kit,
            patterns: state.kit.patterns.map((pattern, patternIndex) => {
                if (patternIndex !== 0) {
                    return pattern;
                }
                return {
                    ...pattern,
                    tracks: pattern.tracks.map((track) => {
                        if (track.padIndex !== 0) {
                            return track;
                        }
                        return {
                            ...track,
                            steps: track.steps.map((step, stepIndex) =>
                                stepIndex === 1 ? { ...step, velocity: 0.65 } : step
                            ),
                        };
                    }),
                };
            }),
        };
        act(() => toasterStore.set({ ...toasterStore.value, [DEVICE_ID]: { ...state, kit } }));
        render(<ToasterPanel deviceId={DEVICE_ID} />);
        view('Pattern');
        const before = selectedState().kit.patterns[0];
        const cell = screen.getByTestId('toaster-step-0-1');
        fireEvent.keyDown(cell, { key: 'Enter' });
        expect(selectedState().kit.patterns[0]?.tracks[0]?.steps[1]?.active).toBe(true);
        expect(selectedState().kit.patterns[0]?.tracks[0]?.steps[1]?.velocity).toBe(0.65);
        fireEvent.pointerDown(cell, { clientY: 50, pointerId: 1, altKey: true });
        const row = cell.parentElement;
        expect(row).not.toBeNull();
        if (!row) {
            throw new Error('Step row is missing');
        }
        fireEvent.pointerMove(row, { clientY: 70, pointerId: 1 });
        await waitFor(() => expect(selectedState().kit.patterns[0]?.tracks[0]?.steps[1]?.velocity).toBeCloseTo(0.45));
        expect(selectedState().kit.patterns[0]?.tracks[0]?.steps[0]).toEqual(before?.tracks[0]?.steps[0]);
        expect(selectedState().kit.patterns[0]?.tracks[1]).toEqual(before?.tracks[1]);
        expect(cell).toHaveAccessibleName(/velocity 45%/);
    });
    it('draws the chosen pad swatch of a former colour in its replacement', () => {
        const state = selectedState();
        const pads = state.kit.pads.map((pad) => (pad.id === 0 ? { ...pad, color: '#E06060' } : pad));
        toasterStore.set({ ...toasterStore.value, [DEVICE_ID]: { ...state, kit: { ...state.kit, pads } } });
        render(<ToasterPanel deviceId={DEVICE_ID} />);

        // The chosen pad's name is drawn in its colour.
        const name = screen.getByRole('heading', { name: 'Kick' });
        expect(name.style.getPropertyValue('--pad')).toBe('#9d3c38');
    });
    it('keeps the pad grid mounted when navigating sections', () => {
        render(<ToasterPanel deviceId={DEVICE_ID} />);
        const pad = screen.getByTestId('toaster-pad-0');
        for (const section of ['Mixer', 'Pattern'] as const) {
            view(section);
            expect(screen.getByTestId('toaster-pad-0')).toBe(pad);
            expect(screen.getByRole('tab', { name: section })).toHaveAttribute('aria-selected', 'true');
        }
        view('Kits');
        expect(screen.getByTestId('toaster-pad-0')).toBe(pad);
        expect(screen.getByRole('button', { name: 'Kits' })).toHaveAttribute('aria-expanded', 'true');
    });
    it('exposes each task section while keeping performance controls available', () => {
        render(<ToasterPanel deviceId={DEVICE_ID} />);
        view('Kits');
        expect(screen.getByRole('textbox', { name: 'Search Toaster kits' })).toBeInTheDocument();
        for (const name of ['Swing', 'Master', 'Space', 'Spray', 'Bits', 'Dust']) {
            expect(screen.getByRole('slider', { name })).toBeInTheDocument();
        }
        expect(screen.getByRole('slider', { name: 'Hit' })).toBeInTheDocument();
        view('Pattern');
        expect(screen.getByTestId('toaster-step-0-0')).toBeInTheDocument();
        expect(screen.getByRole('combobox', { name: 'Pattern groove template' })).toBeInTheDocument();
        view('Mixer');
        expect(screen.getByRole('slider', { name: 'Kick volume' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument();
    });
    async function prepareMasterProject(): Promise<() => void> {
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: leaveSession });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        trackStore.set({ tracks: [track()], selectedTrackId: 'track-1', ghostClips: [] });
        registerToasterDevice(DEVICE_ID);
        registerToasterDevice(OTHER_ID);
        registerProjectSlotProjections();
        projectStore.set({
            ...defaultProjectStoreState,
            projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
            initialized: true,
        });
        flushAutomergeStorageWrites();
        const stopReconciliation = initDeviceStateReconciliation();
        const stopProjection = setupProjectionBridge();
        return () => {
            stopProjection();
            stopReconciliation();
        };
    }
    it.each(['acoustic-bread', 'jazz-brush'] as const)(
        '%s closed FM hat keeps 16 Levels decay hits in its audible range',
        async (presetId) => {
            const disposeProject = await prepareMasterProject();
            try {
                await act(async () => {
                    await selectToasterFactoryKit(DEVICE_ID, presetId);
                });
                const kit = selectedState().kit;
                const padIndex = kit.pads.findIndex((pad) => pad.engineType === 'hihat-fm-closed');
                expect(padIndex).toBeGreaterThanOrEqual(0);
                const base = structuredClone(kit.pads[padIndex]);
                const chunk = structuredClone(trackStore.value?.tracks[0]?.devices[0]?.deviceState);
                expect(fromToasterKitState(chunk).pads[padIndex]).toEqual(base);
                const history = structuredClone(commandUseCases.captureUndoHistory());
                render(<ToasterPanel deviceId={DEVICE_ID} />);
                fireEvent.click(screen.getByTestId(`toaster-pad-${padIndex}`));
                expect(screen.getByTestId(`toaster-pad-${padIndex}`)).toHaveAttribute('aria-pressed', 'true');
                view('Pattern');
                fireEvent.click(screen.getByRole('button', { name: '16 Levels mode' }));
                fireEvent.change(screen.getByRole('combobox', { name: '16 Levels target' }), {
                    target: { value: 'decay' },
                });
                const cap = (0.06 - 0.01) / 0.79;
                current.noteOn.mockClear();
                for (const index of [0, 7, 15]) {
                    current.scheduleHit.mockClear();
                    const cell = screen.getByTestId(`toaster-pad-${index}`);
                    fireEvent.mouseDown(cell, { button: 0 });
                    fireEvent.mouseUp(cell);
                    expect.soft(current.scheduleHit).toHaveBeenCalledExactlyOnceWith({
                        pad: padIndex,
                        velocity: 127,
                        sampleFrame: 0,
                        padParams: [{ name: 'decay', value: (cap * (index + 1)) / 16 }],
                    });
                }
                fireEvent.click(screen.getByRole('button', { name: 'Note repeat mode' }));
                vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
                let audioTime = 0;
                engine.getAudioTime.mockImplementation(() => audioTime);
                for (const index of [0, 7, 15]) {
                    current.scheduleHit.mockClear();
                    const cell = screen.getByTestId(`toaster-pad-${index}`);
                    fireEvent.mouseDown(cell, { button: 0 });
                    const hit = {
                        pad: padIndex,
                        velocity: 127,
                        sampleFrame: 0,
                        padParams: [{ name: 'decay', value: (cap * (index + 1)) / 16 }],
                    };
                    expect.soft(current.scheduleHit).toHaveBeenCalledExactlyOnceWith(hit);
                    audioTime += 0.125;
                    act(() => {
                        vi.advanceTimersByTime(125);
                    });
                    expect.soft(current.scheduleHit).toHaveBeenCalledTimes(2);
                    expect.soft(current.scheduleHit).toHaveBeenLastCalledWith(hit);
                    fireEvent.mouseUp(cell);
                }
                expect(current.noteOn).not.toHaveBeenCalled();
                expect(selectedState().kit.pads[padIndex]).toEqual(base);
                expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual(chunk);
                expect(commandUseCases.captureUndoHistory()).toEqual(history);
                fireEvent.click(screen.getByRole('button', { name: '16 Levels mode' }));
                fireEvent.click(screen.getByRole('button', { name: 'Note repeat mode' }));
                current.noteOn.mockClear();
                const ordinary = screen.getByTestId(`toaster-pad-${padIndex}`);
                fireEvent.mouseDown(ordinary, { button: 0 });
                fireEvent.mouseUp(ordinary);
                expect(current.noteOn).toHaveBeenCalledExactlyOnceWith(padIndex, 100);
                expect(selectedState().kit.pads[padIndex]).toEqual(base);
                expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual(chunk);
                expect(commandUseCases.captureUndoHistory()).toEqual(history);
            } finally {
                disposeProject();
            }
        }
    );

    it('open FM hat levels 1 and 4 span its physical decay floor', async () => {
        const disposeProject = await prepareMasterProject();
        try {
            await act(async () => {
                await selectToasterFactoryKit(DEVICE_ID, 'acoustic-bread');
            });
            const kit = selectedState().kit;
            const padIndex = kit.pads.findIndex((pad) => pad.engineType === 'hihat-fm-open');
            expect(padIndex).toBeGreaterThanOrEqual(0);
            const base = structuredClone(kit.pads[padIndex]);
            const chunk = structuredClone(trackStore.value?.tracks[0]?.devices[0]?.deviceState);
            expect(fromToasterKitState(chunk).pads[padIndex]).toEqual(base);
            const history = structuredClone(commandUseCases.captureUndoHistory());
            render(<ToasterPanel deviceId={DEVICE_ID} />);
            fireEvent.click(screen.getByTestId(`toaster-pad-${padIndex}`));
            expect(screen.getByTestId(`toaster-pad-${padIndex}`)).toHaveAttribute('aria-pressed', 'true');
            view('Pattern');
            fireEvent.click(screen.getByRole('button', { name: '16 Levels mode' }));
            fireEvent.change(screen.getByRole('combobox', { name: '16 Levels target' }), {
                target: { value: 'decay' },
            });
            const floor = (0.25 - 0.01) / 0.79;
            for (const index of [0, 3]) {
                current.scheduleHit.mockClear();
                const cell = screen.getByTestId(`toaster-pad-${index}`);
                fireEvent.mouseDown(cell, { button: 0 });
                fireEvent.mouseUp(cell);
                expect.soft(current.scheduleHit).toHaveBeenCalledExactlyOnceWith({
                    pad: padIndex,
                    velocity: 127,
                    sampleFrame: 0,
                    padParams: [{ name: 'decay', value: floor + ((1 - floor) * (index + 1)) / 16 }],
                });
            }
            expect(selectedState().kit.pads[padIndex]).toEqual(base);
            expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual(chunk);
            expect(commandUseCases.captureUndoHistory()).toEqual(history);
        } finally {
            disposeProject();
        }
    });

    it('keeps a held 16 Levels repeat temporary while a base edit persists', async () => {
        const disposeProject = await prepareMasterProject();
        try {
            await act(async () => {
                updatePad(DEVICE_ID, 0, { decay: 0.43 });
            });
            await waitFor(() =>
                expect(fromToasterKitState(trackStore.value?.tracks[0]?.devices[0]?.deviceState).pads[0]?.decay).toBe(
                    0.43
                )
            );
            const beforeChunk = structuredClone(trackStore.value?.tracks[0]?.devices[0]?.deviceState);
            const beforeHistory = structuredClone(commandUseCases.captureUndoHistory());
            render(<ToasterPanel deviceId={DEVICE_ID} />);
            view('Pattern');
            fireEvent.click(screen.getByRole('button', { name: '16 Levels mode' }));
            fireEvent.change(screen.getByRole('combobox', { name: '16 Levels target' }), {
                target: { value: 'decay' },
            });
            fireEvent.click(screen.getByRole('button', { name: 'Note repeat mode' }));
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            const pad = screen.getByTestId('toaster-pad-2');
            fireEvent.mouseDown(pad, { button: 0 });
            await act(async () => {
                await Promise.resolve();
            });
            expect.soft(selectedState().kit.pads[0]?.decay).toBe(0.43);
            expect.soft(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual(beforeChunk);
            expect.soft(commandUseCases.captureUndoHistory()).toEqual(beforeHistory);
            expect.soft(current.scheduleHit).toHaveBeenCalledWith(
                expect.objectContaining({
                    pad: 0,
                    velocity: 127,
                    sampleFrame: 0,
                    padParams: [{ name: 'decay', value: 3 / 16 }],
                })
            );
            expect.soft(current.noteOn).not.toHaveBeenCalled();
            expect.soft(other.scheduleHit).not.toHaveBeenCalled();
            expect.soft(other.noteOn).not.toHaveBeenCalled();
            expect.soft(current.setPadParam).not.toHaveBeenCalled();
            expect.soft(engine.writeNativeBuiltinParameters).not.toHaveBeenCalled();
            const initialHit = current.scheduleHit.mock.calls[0]?.[0];

            await act(async () => {
                setToasterPadParam(DEVICE_ID, 0, 'decay', 0.72);
            });
            flushFrame();
            expect(current.setPadParam).toHaveBeenCalledWith(0, 'decay', 0.72);
            const editedChunk = structuredClone(trackStore.value?.tracks[0]?.devices[0]?.deviceState);
            const editedHistory = structuredClone(commandUseCases.captureUndoHistory());
            expect(fromToasterKitState(editedChunk).pads[0]?.decay).toBe(0.72);
            act(() => {
                vi.advanceTimersByTime(125);
            });
            expect.soft(current.scheduleHit).toHaveBeenCalledTimes(2);
            expect.soft(current.scheduleHit.mock.calls[1]?.[0]).toEqual(initialHit);
            expect.soft(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual(editedChunk);
            expect.soft(commandUseCases.captureUndoHistory()).toEqual(editedHistory);
            fireEvent.click(screen.getByRole('button', { name: '16 Levels mode' }));
            act(() => {
                vi.advanceTimersByTime(500);
            });
            expect.soft(current.scheduleHit).toHaveBeenCalledTimes(2);
            fireEvent.mouseUp(pad);
            fireEvent.click(screen.getByRole('button', { name: 'Note repeat mode' }));
            const rootPad = screen.getByTestId('toaster-pad-0');
            fireEvent.mouseDown(rootPad, { button: 0 });
            fireEvent.mouseUp(rootPad);
            expect(current.noteOn).toHaveBeenCalledWith(0, 100);
            expect(other.scheduleHit).not.toHaveBeenCalled();
            expect(other.noteOn).not.toHaveBeenCalled();
            expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual(editedChunk);
            expect(commandUseCases.captureUndoHistory()).toEqual(editedHistory);
            expect(selectedState().kit.pads[0]?.decay).toBe(0.72);
            expect(fromToasterKitState(trackStore.value?.tracks[0]?.devices[0]?.deviceState).pads[0]?.decay).toBe(0.72);
        } finally {
            disposeProject();
        }
    });

    function effectiveEngine(kit: ReturnType<typeof createDefaultKit>): number | undefined {
        return projectToasterKitToEngineMessages({ kit }).findLast(
            (message) => message.type === 'padParam' && message.pad === 0 && message.name === 'engine_type'
        )?.value;
    }

    it('drops a held decay lock after a committed factory kit replacement', async () => {
        const disposeProject = await prepareMasterProject();
        try {
            const before = structuredClone(selectedState().kit);
            const historyBefore = commandUseCases.captureUndoHistory().past.length;
            render(<ToasterPanel deviceId={DEVICE_ID} />);
            view('Pattern');
            fireEvent.click(screen.getByRole('button', { name: '16 Levels mode' }));
            fireEvent.change(screen.getByRole('combobox', { name: '16 Levels target' }), {
                target: { value: 'decay' },
            });
            fireEvent.click(screen.getByRole('button', { name: 'Note repeat mode' }));
            vi.useFakeTimers();
            const pad = screen.getByTestId('toaster-pad-2');
            fireEvent.mouseDown(pad, { button: 0 });
            expect(current.scheduleHit).toHaveBeenCalledWith(
                expect.objectContaining({ pad: 0, velocity: 127, padParams: [{ name: 'decay', value: 3 / 16 }] })
            );
            startNoteRepeat(OTHER_ID, 0, 127, 120, '1/16', { name: 'decay', value: 0.5 });
            other.scheduleHit.mockClear();
            await act(async () => {
                await selectToasterFactoryKit(DEVICE_ID, '808-classic');
            });
            const replacement = selectedState().kit;
            expect(replacement.name).not.toBe(before.name);
            expect(commandUseCases.captureUndoHistory().past.length).toBeGreaterThan(historyBefore);
            expect(fromToasterKitState(trackStore.value?.tracks[0]?.devices[0]?.deviceState)).toEqual(replacement);
            expect(effectiveEngine(replacement)).toBe(effectiveEngine(before));
            expect(effectiveEngine(before)).toBeDefined();
            expect(activeNoteRepeatSessions.get(DEVICE_ID)).toMatchObject({
                padIndex: 0,
                velocity: 127,
            });
            expect.soft(activeNoteRepeatSessions.get(DEVICE_ID)?.lock).toBeUndefined();
            current.scheduleHit.mockClear();
            current.noteOn.mockClear();
            engine.getAudioTime.mockReturnValue(0.125);
            act(() => {
                vi.advanceTimersByTime(125);
            });
            expect.soft(current.noteOn).toHaveBeenCalledExactlyOnceWith(0, 127);
            expect.soft(current.scheduleHit).not.toHaveBeenCalled();
            expect(other.scheduleHit).toHaveBeenCalledWith(
                expect.objectContaining({ pad: 0, velocity: 127, padParams: [{ name: 'decay', value: 0.5 }] })
            );
            fireEvent.mouseUp(pad);
        } finally {
            stopNoteRepeat(OTHER_ID);
            disposeProject();
        }
    });

    it.each(['engine-change', 'hat-closes'] as const)(
        'keeps a held lock across a scalar publication but drops it after %s',
        async (change) => {
            const disposeProject = await prepareMasterProject();
            function verifyOpenHat(): void {
                expect(effectiveEngine(selectedState().kit)).toBe(17);
            }
            try {
                if (change === 'hat-closes') {
                    const initial = structuredClone(selectedState().kit);
                    const initialPad = initial.pads[0];
                    if (!initialPad) {
                        throw new Error('Expected pad 0');
                    }
                    initialPad.engineParams = { engine_type: 17, open: 1 };
                    await act(async () => {
                        await commandUseCases.executeAppAction({
                            type: 'setDeviceState',
                            payload: { deviceId: DEVICE_ID, state: toToasterKitState(initial) },
                        });
                    });
                    verifyOpenHat();
                }
                render(<ToasterPanel deviceId={DEVICE_ID} />);
                view('Pattern');
                fireEvent.click(screen.getByRole('button', { name: '16 Levels mode' }));
                fireEvent.change(screen.getByRole('combobox', { name: '16 Levels target' }), {
                    target: { value: 'decay' },
                });
                fireEvent.click(screen.getByRole('button', { name: 'Note repeat mode' }));
                vi.useFakeTimers();
                const pad = screen.getByTestId('toaster-pad-2');
                fireEvent.mouseDown(pad, { button: 0 });
                expect(current.scheduleHit).toHaveBeenCalledWith(
                    expect.objectContaining({ pad: 0, velocity: 127, padParams: [{ name: 'decay', value: 3 / 16 }] })
                );
                const scalarKit = structuredClone(selectedState().kit);
                const scalarPad = scalarKit.pads[0];
                if (!scalarPad) {
                    throw new Error('Expected pad 0');
                }
                scalarPad.decay = 0.72;
                await act(async () => {
                    await commandUseCases.executeAppAction({
                        type: 'setDeviceState',
                        payload: { deviceId: DEVICE_ID, state: toToasterKitState(scalarKit) },
                    });
                });
                expect(selectedState().kit.pads[0]?.decay).toBe(0.72);
                expect(fromToasterKitState(trackStore.value?.tracks[0]?.devices[0]?.deviceState).pads[0]?.decay).toBe(
                    0.72
                );
                current.scheduleHit.mockClear();
                current.noteOn.mockClear();
                engine.getAudioTime.mockReturnValue(0.125);
                act(() => {
                    vi.advanceTimersByTime(125);
                });
                expect(current.noteOn).not.toHaveBeenCalled();
                expect(current.scheduleHit).toHaveBeenCalledExactlyOnceWith(
                    expect.objectContaining({ pad: 0, velocity: 127, padParams: [{ name: 'decay', value: 3 / 16 }] })
                );
                const changedKit = structuredClone(selectedState().kit);
                const changedPad = changedKit.pads[0];
                if (!changedPad) {
                    throw new Error('Expected pad 0');
                }
                expect(getToasterPadCapabilities(changedKit, changedPad).hit).toBe(true);
                const oldEngine = effectiveEngine(changedKit);
                function verifyEngineChange(pad: NonNullable<(typeof changedKit.pads)[number]>): void {
                    expect(oldEngine).toBe(13);
                    pad.engineParams.engine_type = 14;
                    expect(effectiveEngine(changedKit)).not.toBe(oldEngine);
                    expect(getToasterPadCapabilities(changedKit, pad).hit).toBe(true);
                }
                function verifyHatCloses(pad: NonNullable<(typeof changedKit.pads)[number]>): void {
                    expect(oldEngine).toBe(17);
                    pad.engineParams.open = 0;
                    expect(effectiveEngine(changedKit)).toBe(oldEngine);
                    expect(getToasterPadCapabilities(changedKit, pad).hit).toBe(false);
                }
                if (change === 'engine-change') {
                    verifyEngineChange(changedPad);
                } else {
                    verifyHatCloses(changedPad);
                }
                await act(async () => {
                    await commandUseCases.executeAppAction({
                        type: 'setDeviceState',
                        payload: { deviceId: DEVICE_ID, state: toToasterKitState(changedKit) },
                    });
                });
                expect(selectedState().kit.pads[0]?.engineParams).toEqual(changedPad.engineParams);
                expect(
                    fromToasterKitState(trackStore.value?.tracks[0]?.devices[0]?.deviceState).pads[0]?.engineParams
                ).toEqual(changedPad.engineParams);
                expect(activeNoteRepeatSessions.get(DEVICE_ID)).toMatchObject({
                    padIndex: 0,
                    velocity: 127,
                });
                expect.soft(activeNoteRepeatSessions.get(DEVICE_ID)?.lock).toBeUndefined();
                current.noteOn.mockClear();
                current.scheduleHit.mockClear();
                engine.getAudioTime.mockReturnValue(0.25);
                act(() => {
                    vi.advanceTimersByTime(125);
                });
                expect.soft(current.noteOn).toHaveBeenCalledExactlyOnceWith(0, 127);
                expect.soft(current.scheduleHit).not.toHaveBeenCalled();
                fireEvent.mouseUp(pad);
            } finally {
                disposeProject();
            }
        }
    );

    it.each(['commit', 'rollback', 'validation-rollback', 'post-commit'] as const)(
        'handles a new held Repeat across a gated factory batch: %s',
        async (phase) => {
            const disposeProject = await prepareMasterProject();
            const entered = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            let batch: ReturnType<typeof commandUseCases.executeAppActionBatch> | undefined;
            const refuseCandidate = vi.fn(() => 'Diagnostic candidate refusal');
            try {
                const track = trackStore.value?.tracks[0];
                const device = track?.devices.find((item) => item.id === DEVICE_ID);
                const preset = getToasterPresetKit('808-classic');
                if (!track || !device || !preset) {
                    throw new Error('Expected Toaster and factory kit');
                }
                const trackId = track.id;
                const presetName = preset.name;
                const before = device.deviceState ?? null;
                const replacement = toToasterKitState(preset);
                const after = { ...replacement, data: { ...before?.data, ...replacement.data } };
                function publishedChunk() {
                    const root = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root');
                    const published = root?.tracks.tracks
                        .find((item) => item.id === trackId)
                        ?.devices.find((item) => item.id === DEVICE_ID);
                    if (!published) {
                        throw new Error('Expected published Toaster device');
                    }
                    return published.deviceState ?? null;
                }
                expect(publishedChunk()).toEqual(before);
                const oldKit = structuredClone(selectedState().kit);
                expect(effectiveEngine(oldKit)).toBeDefined();
                expect(effectiveEngine(preset)).toBe(effectiveEngine(oldKit));
                const oldHistory = structuredClone(commandUseCases.captureUndoHistory());
                const newKit = fromToasterKitState(after);
                const oldPad = oldKit.pads[14];
                const newPad = newKit.pads[14];
                if (!oldPad || !newPad) {
                    throw new Error('Expected diagnostic pads');
                }
                expect(oldPad.name).toBe('Perc 1');
                expect(newPad.name).toBe('Low FM Block');
                const projectedEngine = projectToasterKitToEngineMessages({ kit: newKit }).findLast(
                    (message) => message.type === 'padParam' && message.pad === 14 && message.name === 'engine_type'
                );
                if (!projectedEngine || projectedEngine.type !== 'padParam') {
                    throw new Error('Expected replacement pad engine projection');
                }
                const projectedName = projectedEngine.name;
                const projectedValue = projectedEngine.value;
                const oldEngine = projectToasterKitToEngineMessages({ kit: oldKit }).findLast(
                    (message) => message.type === 'padParam' && message.pad === 14 && message.name === 'engine_type'
                );
                if (!oldEngine || oldEngine.type !== 'padParam') {
                    throw new Error('Expected original pad engine projection');
                }
                expect(projectedEngine.value).not.toBe(oldEngine.value);
                async function gate(): Promise<void> {
                    entered.resolve();
                    await release.promise;
                }
                registerHandlerMap({
                    setTempo: {
                        undoable: false,
                        requiresAbortCompensation: false,
                        describe: () => ({ label: 'Diagnostic gate' }),
                        validate: () => true,
                        execute: async () => {
                            if (phase === 'post-commit') {
                                return { status: 'written', afterCommit: gate, afterAmbiguousCommit: () => {} };
                            }
                            await gate();
                            if (phase === 'rollback') {
                                return { status: 'conflict' };
                            }
                            if (phase === 'validation-rollback') {
                                return {
                                    status: 'written',
                                    commitValidation: {
                                        documentId: 'root',
                                        beforeCommit: () => null,
                                        validateDocument: refuseCandidate,
                                        release: () => {},
                                    },
                                };
                            }
                            return { status: 'written' };
                        },
                    },
                });
                const factory = {
                    type: 'setToasterFactoryKit',
                    payload: {
                        trackId: track.id,
                        deviceId: DEVICE_ID,
                        deviceIds: track.devices.map((item) => item.id),
                        before,
                        after,
                        label: 'Load kit',
                    },
                } as const;
                const sibling = { type: 'setTempo', payload: { bpm: 120 } } as const;
                const actions = phase === 'post-commit' ? [sibling, factory] : [factory, sibling];
                current.setParam.mockClear();
                current.setPadParam.mockClear();
                other.setParam.mockClear();
                other.setPadParam.mockClear();
                const pending = commandUseCases.executeAppActionBatch(actions);
                batch = pending;
                const reachedGate = await Promise.race([entered.promise.then(() => true), pending.then(() => false)]);
                expect(reachedGate).toBe(true);
                const visible = trackStore.value?.tracks[0]?.devices.find((item) => item.id === DEVICE_ID);
                function verifyPublishedAtGate(): void {
                    expect(publishedChunk()).toEqual(after);
                    expect(visible?.deviceState).toEqual(after);
                    expect(selectedState().kit).toEqual(fromToasterKitState(after));
                    expect(selectedState().kit.name).toBe(presetName);
                    expect(current.setPadParam).toHaveBeenCalledWith(14, projectedName, projectedValue);
                }
                function verifyStagedAtGate(): void {
                    expect(publishedChunk()).toEqual(before);
                    expect(visible?.deviceState).toEqual(after);
                    expect(selectedState().kit).toEqual(oldKit);
                    expect(current.setParam).not.toHaveBeenCalled();
                    expect(current.setPadParam).not.toHaveBeenCalled();
                    expect(other.setParam).not.toHaveBeenCalled();
                    expect(other.setPadParam).not.toHaveBeenCalled();
                }
                if (phase === 'post-commit') {
                    verifyPublishedAtGate();
                } else {
                    verifyStagedAtGate();
                }
                expect(visible?.id).toBe(DEVICE_ID);
                expect(resolveEligibleDeviceWriteTarget(DEVICE_ID)).toMatchObject({
                    status: 'eligible',
                    trackId: track.id,
                    deviceId: DEVICE_ID,
                });
                render(<ToasterPanel deviceId={DEVICE_ID} />);
                const expectedName = phase === 'post-commit' ? newPad.name : oldPad.name;
                expect(screen.getByRole('button', { name: `Trigger ${expectedName}` })).toBeInTheDocument();
                expect(screen.getByTestId('toaster-pad-0')).toHaveAttribute('aria-pressed', 'true');
                view('Pattern');
                fireEvent.click(screen.getByRole('button', { name: '16 Levels mode' }));
                fireEvent.change(screen.getByRole('combobox', { name: '16 Levels target' }), {
                    target: { value: 'decay' },
                });
                fireEvent.click(screen.getByRole('button', { name: 'Note repeat mode' }));
                vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
                const pad = screen.getByTestId('toaster-pad-2');
                fireEvent.mouseDown(pad, { button: 0 });
                const lock = { name: 'decay', value: 3 / 16 };
                expect(current.scheduleHit).toHaveBeenCalledWith(
                    expect.objectContaining({ pad: 0, velocity: 127, padParams: [lock] })
                );
                const held = activeNoteRepeatSessions.get(DEVICE_ID);
                expect(held).toMatchObject({ padIndex: 0, velocity: 127, lock });
                release.resolve();
                await act(async () => {
                    await pending;
                });
                const outcome = await pending;
                function verifyRefusal(): void {
                    expect(refuseCandidate).toHaveBeenCalledOnce();
                }
                function verifyRollback(): void {
                    expect(outcome).toMatchObject({ status: 'conflicted' });
                    expect(publishedChunk()).toEqual(before);
                    expect(
                        trackStore.value?.tracks[0]?.devices.find((item) => item.id === DEVICE_ID)?.deviceState ?? null
                    ).toEqual(before);
                    expect(commandUseCases.captureUndoHistory()).toEqual(oldHistory);
                    expect(selectedState().kit).toEqual(oldKit);
                    expect(current.setParam).not.toHaveBeenCalled();
                    expect(current.setPadParam).not.toHaveBeenCalled();
                    expect(other.setParam).not.toHaveBeenCalled();
                    expect(other.setPadParam).not.toHaveBeenCalled();
                    expect(held?.lock).toEqual(lock);
                }
                function verifyCommit(): void {
                    expect(outcome).toMatchObject({ status: 'committed' });
                    expect(publishedChunk()).toEqual(after);
                    expect(
                        trackStore.value?.tracks[0]?.devices.find((item) => item.id === DEVICE_ID)?.deviceState
                    ).toEqual(after);
                    expect(selectedState().kit).toEqual(fromToasterKitState(after));
                    expect(selectedState().kit.name).toBe(presetName);
                    expect(current.setPadParam).toHaveBeenCalledWith(14, projectedName, projectedValue);
                    expect(activeNoteRepeatSessions.get(DEVICE_ID)).toBe(held);
                }
                function verifyRetainedLock(): void {
                    expect(held?.lock).toEqual(lock);
                }
                function verifyClearedLock(): void {
                    expect.soft(held?.lock).toBeUndefined();
                }
                if (phase === 'validation-rollback') {
                    verifyRefusal();
                }
                if (phase === 'rollback' || phase === 'validation-rollback') {
                    verifyRollback();
                } else {
                    verifyCommit();
                    if (phase === 'post-commit') {
                        verifyRetainedLock();
                    } else {
                        verifyClearedLock();
                    }
                }
                current.noteOn.mockClear();
                current.scheduleHit.mockClear();
                engine.getAudioTime.mockReturnValue(0.125);
                act(() => {
                    vi.advanceTimersByTime(125);
                });
                function verifyOrdinaryTick(): void {
                    expect.soft(current.noteOn).toHaveBeenCalledExactlyOnceWith(0, 127);
                    expect.soft(current.scheduleHit).not.toHaveBeenCalled();
                }
                function verifyLockedTick(): void {
                    expect(current.scheduleHit).toHaveBeenCalledExactlyOnceWith(
                        expect.objectContaining({ pad: 0, velocity: 127, padParams: [lock] })
                    );
                }
                if (phase === 'commit') {
                    verifyOrdinaryTick();
                } else {
                    verifyLockedTick();
                }
                fireEvent.mouseUp(pad);
            } finally {
                release.resolve();
                try {
                    if (batch) {
                        await batch;
                    }
                } finally {
                    disposeProject();
                }
            }
        }
    );

    it('keeps Master connected to the real owning action in sections and isolates device identities', async () => {
        const disposeProject = await prepareMasterProject();
        try {
            render(<ToasterPanel deviceId={DEVICE_ID} />);
            const untouched = toasterStore.value?.[OTHER_ID];
            const master = screen.getByRole('slider', { name: 'Master' });
            fireEvent.keyDown(master, { key: 'Home' });
            fireEvent.keyUp(master, { key: 'Home' });
            await waitFor(() => expect(selectedState().kit.masterGain).toBe(0));
            expect(current.setParam).toHaveBeenCalledWith('master_gain', 0);
            await waitFor(() =>
                expect(
                    trackStore.value?.tracks[0]?.devices.find((device) => device.id === DEVICE_ID)?.deviceState?.data
                ).toHaveProperty('kit.masterGain', 0)
            );
            view('Mixer');
            expect(screen.getByRole('tab', { name: 'Mixer' })).toHaveAttribute('aria-selected', 'true');
            const mixerMaster = screen.getByRole('slider', { name: 'Master' });
            fireEvent.keyDown(mixerMaster, { key: 'End' });
            fireEvent.keyUp(mixerMaster, { key: 'End' });
            await waitFor(() => expect(selectedState().kit.masterGain).toBe(2));
            expect(current.setParam).toHaveBeenLastCalledWith('master_gain', 2);
            expect(other.setParam).not.toHaveBeenCalled();
            expect(toasterStore.value?.[OTHER_ID]).toBe(untouched);
            await waitFor(() =>
                expect(
                    trackStore.value?.tracks[0]?.devices.find((device) => device.id === DEVICE_ID)?.deviceState?.data
                ).toHaveProperty('kit.masterGain', 2)
            );
        } finally {
            disposeProject();
        }
    });
    it.each([
        { phase: 'queued', beforeCancel: [], afterCancel: [] },
        {
            phase: 'applied',
            beforeCancel: [['master_gain', 1.4]],
            afterCancel: [
                ['master_gain', 1.4],
                ['master_gain', 1],
            ],
        },
    ])('cancels a $phase Master preview without writing', async ({ phase, beforeCancel, afterCancel }) => {
        const disposeProject = await prepareMasterProject();
        const executeBatch = vi.spyOn(commandUseCases, 'executeAppActionBatch');
        try {
            render(<ToasterPanel deviceId={DEVICE_ID} />);
            const slider = screen.getByRole('slider', { name: 'Master' });
            slider.setPointerCapture = vi.fn();
            slider.releasePointerCapture = vi.fn();
            const baseline = selectedState().kit.masterGain;
            expect(baseline).toBe(1);
            const before = trackStore.value?.tracks[0]?.devices[0]?.deviceState;
            const peer = toasterStore.value?.[OTHER_ID];
            const history = undoStore.value?.past.length ?? 0;
            const revision = settlePendingProjectWritesAndCaptureRevision();
            fireEvent.pointerDown(slider, { button: 0, pointerId: 7, clientY: 100 });
            fireEvent.pointerMove(slider, { pointerId: 7, clientY: 70 });
            if (phase === 'applied') {
                flushFrame();
                fireEvent.pointerMove(slider, { pointerId: 7, clientY: 55 });
            }
            expect(current.setParam.mock.calls).toEqual(beforeCancel);
            fireEvent.pointerCancel(slider, { pointerId: 7 });
            expect(slider).toHaveAttribute('aria-valuenow', String(baseline));
            expect(current.setParam.mock.calls).toEqual(afterCancel);
            flushFrame();
            expect(current.setParam.mock.calls).toEqual(afterCancel);
            expect(executeBatch).not.toHaveBeenCalled();
            expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual(before);
            expect(settlePendingProjectWritesAndCaptureRevision()).toBe(revision);
            expect(undoStore.value?.past).toHaveLength(history);
            expect(toasterStore.value?.[OTHER_ID]).toBe(peer);
            expect(other.setParam).not.toHaveBeenCalled();
        } finally {
            executeBatch.mockRestore();
            disposeProject();
        }
    });
    it('coalesces Master samples and restores the gain on return-to-start release', async () => {
        const disposeProject = await prepareMasterProject();
        const executeBatch = vi.spyOn(commandUseCases, 'executeAppActionBatch');
        try {
            render(<ToasterPanel deviceId={DEVICE_ID} />);
            const slider = screen.getByRole('slider', { name: 'Master' });
            slider.setPointerCapture = vi.fn();
            slider.releasePointerCapture = vi.fn();
            const baseline = selectedState().kit.masterGain;
            const before = trackStore.value?.tracks[0]?.devices[0]?.deviceState;
            const peer = toasterStore.value?.[OTHER_ID];
            const history = undoStore.value?.past.length ?? 0;
            const revision = settlePendingProjectWritesAndCaptureRevision();
            fireEvent.pointerDown(slider, { button: 0, pointerId: 7, clientY: 100 });
            fireEvent.pointerMove(slider, { pointerId: 7, clientY: 85 });
            fireEvent.pointerMove(slider, { pointerId: 7, clientY: 70 });
            expect(current.setParam).not.toHaveBeenCalled();
            flushFrame();
            expect(current.setParam).toHaveBeenCalledExactlyOnceWith('master_gain', baseline + 0.4);
            fireEvent.pointerMove(slider, { pointerId: 7, clientY: 100 });
            fireEvent.pointerUp(slider, { pointerId: 7 });
            expect(current.setParam).toHaveBeenLastCalledWith('master_gain', baseline);
            flushFrame();
            expect(current.setParam).toHaveBeenCalledTimes(2);
            expect(slider).toHaveAttribute('aria-valuenow', String(baseline));
            expect(executeBatch).not.toHaveBeenCalled();
            expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual(before);
            expect(settlePendingProjectWritesAndCaptureRevision()).toBe(revision);
            expect(undoStore.value?.past).toHaveLength(history);
            expect(toasterStore.value?.[OTHER_ID]).toBe(peer);
            expect(other.setParam).not.toHaveBeenCalled();
        } finally {
            executeBatch.mockRestore();
            disposeProject();
        }
    });
    it.each(['rejected', 'thrown'] as const)('restores Master after a %s Command outcome', async (outcome) => {
        const disposeProject = await prepareMasterProject();
        const notifications: NotifyPayload[] = [];
        const stopListening = notificationBus.on('ui.notify', (payload) => {
            notifications.push(payload);
        });
        const executeBatch = vi.spyOn(commandUseCases, 'executeAppActionBatch');
        if (outcome === 'rejected') {
            executeBatch.mockResolvedValueOnce({ status: 'rejected', reason: 'Denied', actions: [] });
        } else {
            executeBatch.mockRejectedValueOnce(new Error('Command failed'));
        }
        try {
            render(<ToasterPanel deviceId={DEVICE_ID} />);
            const slider = screen.getByRole('slider', { name: 'Master' });
            const before = trackStore.value?.tracks[0]?.devices[0]?.deviceState;
            const peer = toasterStore.value?.[OTHER_ID];
            const history = undoStore.value?.past.length ?? 0;
            fireEvent.keyDown(slider, { key: 'Home' });
            fireEvent.keyUp(slider, { key: 'Home' });
            expect(current.setParam).toHaveBeenNthCalledWith(1, 'master_gain', 0);
            await waitFor(() => expect(notifications).toHaveLength(1));
            expect(notifications[0]).toEqual({
                message:
                    outcome === 'rejected'
                        ? 'Could not set Toaster Master gain. Denied'
                        : 'Could not set Toaster Master gain.',
                level: outcome === 'rejected' ? 'warning' : 'error',
                action: undefined,
            });
            expect(current.setParam).toHaveBeenLastCalledWith('master_gain', 1);
            expect(slider).toHaveAttribute('aria-valuenow', '1');
            expect(other.setParam).not.toHaveBeenCalled();
            expect(toasterStore.value?.[OTHER_ID]).toBe(peer);
            expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual(before);
            expect(undoStore.value?.past).toHaveLength(history);
        } finally {
            stopListening();
            executeBatch.mockRestore();
            disposeProject();
        }
    });
    it('refuses a held Master drag after its runtime is replaced', async () => {
        const disposeProject = await prepareMasterProject();
        const executeBatch = vi.spyOn(commandUseCases, 'executeAppActionBatch');
        try {
            render(<ToasterPanel deviceId={DEVICE_ID} />);
            const slider = screen.getByRole('slider', { name: 'Master' });
            slider.setPointerCapture = vi.fn();
            slider.releasePointerCapture = vi.fn();
            const before = trackStore.value?.tracks[0]?.devices[0]?.deviceState;
            const history = undoStore.value?.past.length;
            const baseline = slider.getAttribute('aria-valuenow');
            fireEvent.pointerDown(slider, { button: 0, pointerId: 7, clientY: 100 });
            fireEvent.pointerMove(slider, { pointerId: 7, clientY: 70 });
            flushFrame();
            expect(current.setParam).toHaveBeenCalledWith('master_gain', expect.any(Number));
            expect(slider).not.toHaveAttribute('aria-valuenow', baseline);
            const replacement = controls();
            engine.getTrackStrip.mockReturnValue({
                deviceNodes: [{ deviceId: DEVICE_ID, toasterControls: replacement }],
            });
            fireEvent.pointerUp(slider, { pointerId: 7 });
            expect(replacement.setParam).not.toHaveBeenCalled();
            expect(executeBatch).not.toHaveBeenCalled();
            expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual(before);
            expect(undoStore.value?.past).toHaveLength(history ?? 0);
            expect(slider).toHaveAttribute('aria-valuenow', baseline);
        } finally {
            executeBatch.mockRestore();
            disposeProject();
        }
    });
    it('switches sections without kit, project, history, engine or playback effects and keeps Stop and modes reachable', () => {
        render(<ToasterPanel deviceId={DEVICE_ID} />);
        fireEvent.click(screen.getByTestId('toaster-pad-3'));
        fireEvent.click(screen.getByRole('button', { name: '16 Levels mode' }));
        fireEvent.click(screen.getByRole('button', { name: 'Note repeat mode' }));
        fireEvent.click(screen.getByRole('button', { name: 'Play' }));
        const state = selectedState();
        const kit = state.kit;
        const revision = settlePendingProjectWritesAndCaptureRevision();
        const history = undoStore.value;
        vi.clearAllMocks();
        for (const section of ['Mixer', 'Pattern', 'Kits'] as const) {
            view(section);
        }
        expect(selectedState()).toBe(state);
        expect(selectedState().kit).toBe(kit);
        expect(selectedState().selectedPadIndex).toBe(3);
        expect(selectedState().isPlaying).toBe(true);
        expect(selectedState().currentStep).toBe(state.currentStep);
        expect(settlePendingProjectWritesAndCaptureRevision()).toBe(revision);
        expect(undoStore.value).toBe(history);
        expectNoDeviceCalls(current);
        expectNoDeviceCalls(other);
        expect(engine.writeNativeBuiltinParameters).not.toHaveBeenCalled();
        expect(screen.getByRole('button', { name: '16 Levels mode' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Note repeat mode' })).toHaveAttribute('aria-pressed', 'true');
        fireEvent.click(screen.getByRole('button', { name: '16 Levels mode' }));
        fireEvent.click(screen.getByRole('button', { name: 'Note repeat mode' }));
        fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
        expect(selectedState().isPlaying).toBe(false);
        expect(screen.getByRole('button', { name: 'Play' })).toHaveAccessibleDescription(
            /Play sounds the pattern live only/
        );
    });
    it('stops a playing pattern when the selected pattern groove becomes unavailable', async () => {
        const previousGroove = grooveTemplateStore.value;
        const kit = createDefaultKit();
        const pattern = kit.patterns[0];
        if (!pattern) {
            throw new Error('Expected a default pattern');
        }
        const kick = pattern.tracks.find((track) => track.padIndex === 0);
        if (!kick) {
            throw new Error('Expected a Kick track');
        }
        kick.steps[0]!.active = true;
        kit.patterns.push({ ...structuredClone(pattern), id: 'B1' });
        grooveTemplateStore.set({
            templates: [
                ...structuredClone(defaultGrooveTemplateState.templates),
                {
                    id: 'eighth-groove',
                    name: 'Eighth groove',
                    schemaVersion: 1,
                    subdivision: '1/8',
                    slots: [{ index: 0, timingOffset: 0.1, dynamicsOffset: 0 }],
                    provenance: { type: 'user', sourceId: 'test' },
                },
            ],
            assignments: [
                {
                    consumerType: 'toaster-pattern',
                    consumerId: getScopedGrooveConsumerId({ ownerId: DEVICE_ID, localId: 'B1' }),
                    templateId: 'eighth-groove',
                    amount: 1,
                },
            ],
        });
        await act(async () => {
            toasterStore.set({ ...toasterStore.value, [DEVICE_ID]: { ...selectedState(), kit } });
        });
        vi.useFakeTimers();
        const startTime = Date.now();
        engine.getAudioTime.mockImplementation(() => (Date.now() - startTime) / 1000);
        try {
            render(<ToasterPanel deviceId={DEVICE_ID} />);
            expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();
            expect(screen.getByRole('button', { name: 'To timeline' })).toBeEnabled();
            fireEvent.click(screen.getByRole('button', { name: 'Play' }));
            expect(current.scheduleHit).toHaveBeenCalledWith(expect.objectContaining({ pad: 0 }));
            vi.clearAllMocks();

            await act(async () => {
                const state = selectedState();
                toasterStore.set({
                    ...toasterStore.value,
                    [DEVICE_ID]: { ...state, kit: { ...state.kit, activePatternId: 'B1' } },
                });
            });
            expect(
                getToasterPatternGrooveStatus({
                    deviceId: DEVICE_ID,
                    patternId: 'B1',
                    stepsPerBar: pattern.stepsPerBar,
                    grooveState: grooveTemplateStore.value ?? undefined,
                }).status
            ).toBe('unsupported');
            expect(screen.getByRole('button', { name: 'To timeline' })).toBeDisabled();
            expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled();
            fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
            expect(current.allNotesOff).toHaveBeenCalledTimes(1);
            expect(selectedState().isPlaying).toBe(false);
            expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
            expect(other.allNotesOff).not.toHaveBeenCalled();
            advancePlayback();
            expect(current.scheduleHit).not.toHaveBeenCalled();
            expect(current.allNotesOff).toHaveBeenCalledTimes(1);
            expect(other.allNotesOff).not.toHaveBeenCalled();
        } finally {
            act(() => grooveTemplateStore.set(previousGroove));
        }
    });
    it('keeps the pad grid connected to the addressed engine', () => {
        render(<ToasterPanel deviceId={DEVICE_ID} />);
        fireEvent.mouseDown(screen.getByTestId('toaster-pad-2'), { button: 0 });
        fireEvent.mouseUp(screen.getByTestId('toaster-pad-2'));
        expect(current.noteOn).toHaveBeenCalledExactlyOnceWith(2, 100);
        expect(other.noteOn).not.toHaveBeenCalled();
    });
    it('ends the held keyboard repeat on blur and close while the pattern keeps playing', () => {
        const { unmount } = render(<ToasterPanel deviceId={DEVICE_ID} />);
        fireEvent.click(screen.getByRole('button', { name: 'Play' }));
        const releasesAtPlay = current.allNotesOff.mock.calls.length;
        fireEvent.click(screen.getByRole('button', { name: 'Note repeat mode' }));
        const pad = screen.getByTestId('toaster-pad-2');
        const viewControl = screen.getByRole('tab', { name: 'Pattern' });

        act(() => pad.focus());
        fireEvent.keyDown(pad, { key: ' ' });
        expect(current.noteOn).toHaveBeenCalledExactlyOnceWith(2, 100);
        expect(activeNoteRepeatSessions.get(DEVICE_ID)?.padIndex).toBe(2);

        act(() => viewControl.focus());
        expect(viewControl).toHaveFocus();
        expect(activeNoteRepeatSessions.has(DEVICE_ID)).toBe(false);
        expect(selectedState().isPlaying).toBe(true);

        act(() => pad.focus());
        fireEvent.keyDown(pad, { key: ' ' });
        expect(activeNoteRepeatSessions.get(DEVICE_ID)?.padIndex).toBe(2);

        unmount();
        expect(activeNoteRepeatSessions.has(DEVICE_ID)).toBe(false);
        expect(current.allNotesOff).toHaveBeenCalledTimes(releasesAtPlay);
        expect(other.allNotesOff).not.toHaveBeenCalled();
        expect(other.noteOn).not.toHaveBeenCalled();
        expect(selectedState().isPlaying).toBe(true);
    });
    it('stops mouse repeats on window blur without a terminal and keeps the Kick pattern sounding', async () => {
        await startRepeatOverKickPattern();
        const pad = screen.getByTestId('toaster-pad-2');
        fireEvent.mouseDown(pad, { button: 0 });
        advancePlayback();
        expect(current.noteOn.mock.calls.length).toBeGreaterThan(1);
        for (const call of current.noteOn.mock.calls) {
            expect(call).toEqual([2, 100]);
        }

        vi.clearAllMocks();
        fireEvent.blur(window);
        advancePlayback();
        expect(current.noteOn).not.toHaveBeenCalled();
        expectIndependentKickScheduling();

        vi.clearAllMocks();
        fireEvent.blur(window);
        fireEvent.mouseUp(pad, { button: 0 });
        fireEvent.mouseLeave(pad);
        advancePlayback();
        expect(current.noteOn).not.toHaveBeenCalled();
        expectIndependentKickScheduling();

        fireEvent.mouseDown(pad, { button: 0 });
        advancePlayback();
        expect(current.noteOn.mock.calls.length).toBeGreaterThan(1);
        expect(current.noteOn).toHaveBeenLastCalledWith(2, 100);
        fireEvent.mouseUp(pad, { button: 0 });
        current.noteOn.mockClear();
        advancePlayback();
        expect(current.noteOn).not.toHaveBeenCalled();
    });
    it('keeps mouse repeats running when the superseded keyboard pad blurs and releases', async () => {
        await startRepeatOverKickPattern();
        const keyPad = screen.getByTestId('toaster-pad-2');
        const mousePad = screen.getByTestId('toaster-pad-3');
        act(() => keyPad.focus());
        fireEvent.keyDown(keyPad, { key: ' ' });
        advancePlayback();
        expect(current.noteOn.mock.calls.length).toBeGreaterThan(1);
        expect(current.noteOn).toHaveBeenLastCalledWith(2, 100);

        vi.clearAllMocks();
        fireEvent.mouseDown(mousePad, { button: 0 });
        act(() => mousePad.focus());
        expect(mousePad).toHaveFocus();
        fireEvent.keyUp(keyPad, { key: ' ' });
        advancePlayback();
        expect(current.noteOn.mock.calls.length).toBeGreaterThan(1);
        for (const call of current.noteOn.mock.calls) {
            expect(call).toEqual([3, 100]);
        }
        expectIndependentKickScheduling();

        vi.clearAllMocks();
        fireEvent.mouseUp(mousePad, { button: 0 });
        advancePlayback();
        expect(current.noteOn).not.toHaveBeenCalled();
        expectIndependentKickScheduling();
    });
    it('stops a held pad fader drag from writing after Mixer unmounts', async () => {
        render(<ToasterPanel deviceId={DEVICE_ID} />);
        view('Mixer');
        const fader = screen.getByRole('slider', { name: 'Kick volume' });
        vi.spyOn(fader, 'getBoundingClientRect').mockReturnValue({
            x: 0,
            y: 0,
            top: 0,
            right: 12,
            bottom: 50,
            left: 0,
            width: 12,
            height: 50,
            toJSON: () => ({}),
        });

        fireEvent.pointerDown(fader, { clientY: 10 });
        fireEvent.pointerMove(fader, { clientY: 25 });
        flushFrame();
        expect(selectedState().kit.pads[0]?.volume).toBe(0.5);
        expect(current.setPadParam).toHaveBeenCalledWith(0, 'volume', 0.5);
        expect(engine.writeNativeBuiltinParameters).toHaveBeenCalled();
        await waitFor(() =>
            expect(
                trackStore.value?.tracks[0]?.devices.find((device) => device.id === DEVICE_ID)?.deviceState?.data
            ).toHaveProperty('kit.pads.0.volume', 0.5)
        );

        const currentState = selectedState();
        const otherState = toasterStore.value?.[OTHER_ID];
        const persistedState = trackStore.value?.tracks[0]?.devices.find(
            (device) => device.id === DEVICE_ID
        )?.deviceState;
        const persistedOtherState = trackStore.value?.tracks[0]?.devices.find(
            (device) => device.id === OTHER_ID
        )?.deviceState;
        const revision = settlePendingProjectWritesAndCaptureRevision();
        const history = undoStore.value;
        current.setPadParam.mockClear();
        other.setPadParam.mockClear();
        engine.writeNativeBuiltinParameters.mockClear();

        view('Kits');
        expect(screen.queryByRole('slider', { name: 'Kick volume' })).not.toBeInTheDocument();
        fireEvent.pointerMove(document, { clientY: 40 });
        flushFrame();

        expect(selectedState()).toBe(currentState);
        expect(selectedState().kit.pads[0]?.volume).toBe(0.5);
        expect(toasterStore.value?.[OTHER_ID]).toBe(otherState);
        expect(trackStore.value?.tracks[0]?.devices.find((device) => device.id === DEVICE_ID)?.deviceState).toBe(
            persistedState
        );
        expect(trackStore.value?.tracks[0]?.devices.find((device) => device.id === OTHER_ID)?.deviceState).toBe(
            persistedOtherState
        );
        expect(settlePendingProjectWritesAndCaptureRevision()).toBe(revision);
        expect(undoStore.value).toBe(history);
        expect(current.setPadParam).not.toHaveBeenCalled();
        expect(other.setPadParam).not.toHaveBeenCalled();
        expect(engine.writeNativeBuiltinParameters).not.toHaveBeenCalled();
    });
});
