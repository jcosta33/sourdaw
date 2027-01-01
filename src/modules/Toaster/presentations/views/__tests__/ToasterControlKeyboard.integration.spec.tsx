import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { initDeviceStateReconciliation } from '#/app/initDeviceStateReconciliation';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { leaveSession } from '#/modules/Collaboration/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import { clearUndoHistory, resetActionReplayAuthority, setActionHistoryMetadataPort } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import {
    setNotificationEventBus,
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
} from '#/utils/Notification/notificationEventBus';
import { isRecord } from '#/utils/structuralEquality';

import { createDefaultKit } from '../../../models/ToasterKit';
import { fromToasterKitState, toToasterKitState } from '../../../models/ToasterKitState';
import { registerToasterDevice, resetToasterDeviceLifecycleState, toasterStore } from '../../../stores/toasterStore';
import { createDefaultToasterDeviceState } from '../../../useCases/createDefaultToasterDeviceState';
import { getToasterHandlers } from '../../../useCases/getToasterHandlers';
import { initToasterKitPersistence } from '../../../useCases/initToasterKitPersistence';
import { stopSequencer } from '../../../useCases/stopSequencer';
import { setToasterPadParam } from '../../../useCases/toasterParamBridge/setToasterPadParam';
import { ToasterPanel } from '../ToasterPanel';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const engine = vi.hoisted(() => ({
    getTrackStrip: vi.fn(),
    ensureTrackStrip: vi.fn(),
    getToasterDeviceControls: vi.fn(),
    writeNativeBuiltinParameters: vi.fn(),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    ...engine,
    getAudioTime: () => 0,
    getAudioSampleRate: () => 48000,
    reconcileAutoInputMonitoring: vi.fn(),
    stopTrackInputMonitoring: vi.fn(),
    rearmCommittedTrackInputMonitoring: vi.fn(),
}));
const DEVICE = 'toaster-controls';
const OTHER = 'toaster-other';
const PROJECT_ID = 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa';
const controls = {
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
function state() {
    const instance = toasterStore.value?.[DEVICE];
    if (!instance) {
        throw new Error('Expected Toaster instance');
    }
    return instance;
}
function savedKit() {
    return fromToasterKitState(trackStore.value?.tracks[0]?.devices[0]?.deviceState);
}

async function loadBlankFlour() {
    fireEvent.click(screen.getByRole('button', { name: 'Kits' }));
    fireEvent.click(screen.getByRole('button', { name: 'Load kit Blank Flour' }));
    await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Load kit Blank Flour', pressed: true })).toBeInTheDocument();
        expect(state().kit.circuitCrunch).toBe(true);
        expect(savedKit().circuitCrunch).toBe(true);
    });
    controls.setPadParam.mockClear();
}

describe('Toaster real controls', () => {
    let disposePersistence: (() => void) | undefined;
    let stopReconciliation: (() => void) | undefined;
    let stopProjection: (() => void) | undefined;
    beforeEach(async () => {
        vi.clearAllMocks();
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        configureAutomergeStoragePort(null);
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: leaveSession });
        setNotificationEventBus(
            createEventBus<{ 'ui.notify': NotifyPayload; 'ui.confirm': ConfirmPayload; 'ui.prompt': PromptPayload }>()
        );
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        resetCrdtProjectAuthority(PROJECT_ID);
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getToasterHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        projectStore.set({ ...defaultProjectStoreState, projectId: PROJECT_ID, initialized: true, loading: false });
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
        trackStore.set({
            tracks: [
                {
                    ...createTrack({ id: 'track', name: 'Track', kind: 'midi' }),
                    devices: [DEVICE, OTHER].map((id) => ({
                        id,
                        name: id,
                        type: 'toaster',
                        bypassed: false,
                        parameterValues: {},
                        deviceState: toToasterKitState(createDefaultKit()),
                    })),
                },
            ],
            selectedTrackId: 'track',
            ghostClips: [],
        });
        disposePersistence = initToasterKitPersistence();
        registerToasterDevice(DEVICE);
        registerToasterDevice(OTHER);
        const strip = { deviceNodes: [{ deviceId: DEVICE, toasterControls: controls }] };
        engine.getTrackStrip.mockReturnValue(strip);
        engine.ensureTrackStrip.mockReturnValue(strip);
        engine.getToasterDeviceControls.mockReturnValue(controls);
        flushAutomergeStorageWrites();
        stopReconciliation = initDeviceStateReconciliation();
        stopProjection = setupProjectionBridge();
    });
    afterEach(() => {
        stopProjection?.();
        stopReconciliation?.();
        disposePersistence?.();
        stopProjection = undefined;
        stopReconciliation = undefined;
        disposePersistence = undefined;
        cleanup();
        stopSequencer(DEVICE);
        stopSequencer(OTHER);
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();
        projectStore.set(defaultProjectStoreState);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });
    it('holds fill from the pattern panel and releases it on the same device', () => {
        render(<ToasterPanel deviceId={DEVICE} />);
        expect(screen.getByRole('region', { name: 'Pattern steps' })).toBeInTheDocument();
        const fill = screen.getByRole('button', { name: 'Hold Fill' });

        fireEvent.keyDown(fill, { key: ' ' });
        expect(fill).toHaveAttribute('aria-pressed', 'true');
        expect(engine.getToasterDeviceControls).toHaveBeenCalledWith(DEVICE);
        expect(controls.setFillActive).toHaveBeenLastCalledWith(true);
        fireEvent.keyUp(fill, { key: ' ' });
        expect(fill).toHaveAttribute('aria-pressed', 'false');
        expect(controls.setFillActive).toHaveBeenLastCalledWith(false);
    });

    it('keeps fill active until every held key is released', () => {
        render(<ToasterPanel deviceId={DEVICE} />);
        const fill = screen.getByRole('button', { name: 'Hold Fill' });

        fireEvent.keyDown(fill, { key: ' ' });
        fireEvent.keyDown(fill, { key: 'Enter' });
        fireEvent.keyUp(fill, { key: ' ' });
        expect(fill).toHaveAttribute('aria-pressed', 'true');
        expect(controls.setFillActive).toHaveBeenLastCalledWith(true);
        fireEvent.keyUp(fill, { key: 'Enter' });
        expect(fill).toHaveAttribute('aria-pressed', 'false');
        expect(controls.setFillActive).toHaveBeenLastCalledWith(false);
    });

    it('keeps a pointer hold active after releasing a key', () => {
        render(<ToasterPanel deviceId={DEVICE} />);
        const fill = screen.getByRole('button', { name: 'Hold Fill' });
        fill.setPointerCapture = vi.fn();
        function pointerEvent(type: string): MouseEvent {
            const event = new MouseEvent(type, { bubbles: true, button: 0 });
            Object.defineProperty(event, 'pointerId', { value: 1 });
            return event;
        }

        fireEvent(fill, pointerEvent('pointerdown'));
        fireEvent.keyDown(fill, { key: ' ' });
        fireEvent.keyUp(fill, { key: ' ' });
        expect(fill).toHaveAttribute('aria-pressed', 'true');
        fireEvent(fill, pointerEvent('pointerup'));
        expect(fill).toHaveAttribute('aria-pressed', 'false');
    });

    it('releases fill on window blur and panel unmount', () => {
        const { unmount } = render(<ToasterPanel deviceId={DEVICE} />);
        const fill = screen.getByRole('button', { name: 'Hold Fill' });

        fireEvent.keyDown(fill, { key: 'Enter' });
        fireEvent(window, new Event('blur'));
        expect(fill).toHaveAttribute('aria-pressed', 'false');
        expect(controls.setFillActive).toHaveBeenLastCalledWith(false);
        fireEvent.keyDown(fill, { key: 'Enter' });
        unmount();
        expect(controls.setFillActive).toHaveBeenLastCalledWith(false);
    });

    it.each([
        ['Swing', 'swing', 0, 0.01, 'ArrowUp', 'swing', []],
        ['Space', 'reverbMix', 0.15, 0.16, 'ArrowUp', 'reverb_mix', []],
        ['Spray', 'delayMix', 0, 0.01, 'ArrowUp', 'delay_mix', []],
        ['Dust', 'lofiMix', 0, 0.01, 'ArrowUp', 'lofi_mix', []],
        ['Bits', 'lofiBits', 16, 15, 'ArrowDown', 'lofi_bits', []],
        ['Master', 'masterGain', 1, 1.01, 'ArrowUp', 'master_gain', ['setToasterMasterGain']],
    ] as const)(
        'routes %s keyboard step to its kit field',
        async (label, key, before, after, arrow, param, actions) => {
            render(<ToasterPanel deviceId={DEVICE} />);
            const other = toasterStore.value?.[OTHER];
            const previous = state().kit;
            const control = screen.getByRole('slider', { name: label });
            expect(control).toHaveAttribute('aria-valuenow', String(before));
            control.focus();
            fireEvent.keyDown(control, { key: arrow });
            fireEvent.keyUp(control, { key: arrow });
            await waitFor(() => {
                expect(control).toHaveAttribute('aria-valuenow', String(after));
                expect(state().kit[key]).toBeCloseTo(after, 5);
                expect(savedKit()[key]).toBeCloseTo(after, 5);
                expect(controls.setParam).toHaveBeenCalledWith(param, expect.closeTo(after, 5));
                expect(undoHistoryStore.value?.past).toMatchObject(actions.map((type) => ({ action: { type } })));
            });
            expect({ ...state().kit, [key]: before }).toEqual(previous);
            expect(toasterStore.value?.[OTHER]).toBe(other);
        }
    );
    it.each([
        ['newly authored device', createDefaultToasterDeviceState(), { kind: 'value', value: 1 }, 'named'],
        ['historical chunkless device', undefined, { kind: 'missing-chunk' }, undefined],
        ['markerless kit', { version: 1, data: { kit: { name: 'Legacy' } } }, { kind: 'missing-gain' }, undefined],
    ] as const)('captures and persists Master gain for a %s', async (_label, chunk, before, voicing) => {
        const snapshot = trackStore.value;
        if (!snapshot) {
            throw new Error('Expected tracks');
        }
        trackStore.set({
            ...snapshot,
            tracks: snapshot.tracks.map((track) => ({
                ...track,
                devices: track.devices.map((device) => {
                    if (device.id !== DEVICE) {
                        return device;
                    }
                    const { deviceState: _deviceState, ...withoutState } = device;
                    return chunk ? { ...withoutState, deviceState: chunk } : withoutState;
                }),
            })),
        });
        flushAutomergeStorageWrites();
        render(<ToasterPanel deviceId={DEVICE} />);
        const control = screen.getByRole('slider', { name: 'Master' });
        control.focus();
        fireEvent.keyDown(control, { key: 'ArrowUp' });
        fireEvent.keyUp(control, { key: 'ArrowUp' });
        await waitFor(() => {
            expect(undoHistoryStore.value?.past).toMatchObject([
                {
                    action: {
                        type: 'setToasterMasterGain',
                        payload: { before, after: { kind: 'value', value: 1.01 } },
                    },
                },
            ]);
            expect(savedKit().masterGain).toBeCloseTo(1.01);
            expect(savedKit().modalVoicing).toBe(voicing);
            expect(state().kit.modalVoicing).toBe(voicing);
        });
        const entry = undoHistoryStore.value?.past[0];
        if (entry?.kind !== 'action') {
            throw new Error('Expected a Master gain action in undo history');
        }
        expect(JSON.stringify(entry.action)).toContain(`"before":${JSON.stringify(before)}`);
        const rawKit = trackStore.value?.tracks[0]?.devices[0]?.deviceState?.data.kit;
        const originalKit = isRecord(chunk?.data.kit) ? chunk.data.kit : {};
        expect(rawKit).toEqual({ ...originalKit, masterGain: 1.01 });

        fireEvent.click(screen.getByRole('tab', { name: /^Pattern$/ }));
        fireEvent.contextMenu(screen.getByRole('checkbox', { name: /^Kick step 1, off$/ }));
        expect(screen.getByRole('menuitemradio', { name: 'Kick 808' })).toBeInTheDocument();
        const soundChoices = within(screen.getByRole('group', { name: 'Sound' }))
            .getAllByRole('menuitemradio')
            .map((item) => item.textContent);
        const baseSounds = [
            "Pad's own",
            'Kick 808',
            'Snare 808',
            'Clap',
            'Closed hat',
            'Open hat',
            'Rimshot',
            'Cowbell',
            'Clave',
            'Tom 808',
            'Kick 909',
            'Clap 909',
            'Hat 909',
            'FM perc',
            'FM kick',
        ];
        expect(soundChoices).toEqual(
            voicing === 'named' ? [...baseSounds, 'Tabla', 'Bongo', 'Woodblock', 'Metal'] : baseSounds
        );
    });
    it('maps the closed FM hat Hit control across its audible range', async () => {
        render(<ToasterPanel deviceId={DEVICE} />);
        fireEvent.click(screen.getByRole('button', { name: 'Kits' }));
        fireEvent.click(screen.getByRole('button', { name: 'Load kit Sourdough Acoustic' }));
        await waitFor(() => expect(state().kit.pads[2]?.engineType).toBe('hihat-fm-closed'));
        controls.setPadParam.mockClear();
        fireEvent.click(screen.getByRole('button', { name: 'Trigger CH' }));
        const hit = screen.getByRole('slider', { name: 'Hit' });
        const cap = (0.06 - 0.01) / 0.79;
        expect(Number(hit.getAttribute('aria-valuenow'))).toBeCloseTo(0.035 / cap, 5);
        expect(state().kit.pads[2]?.decay).toBe(0.035);
        expect(controls.setPadParam).not.toHaveBeenCalledWith(2, 'decay', expect.anything());
        fireEvent.keyDown(hit, { key: 'End' });
        fireEvent.keyUp(hit, { key: 'End' });
        await waitFor(() => expect(state().kit.pads[2]?.decay).toBeCloseTo(cap, 6));
        expect(savedKit().pads[2]?.decay).toBeCloseTo(cap, 6);
        await waitFor(() => expect(controls.setPadParam).toHaveBeenCalledWith(2, 'decay', expect.closeTo(cap, 6)));
        fireEvent.keyDown(hit, { key: 'ArrowDown' });
        fireEvent.keyUp(hit, { key: 'ArrowDown' });
        await waitFor(() => expect(state().kit.pads[2]?.decay).toBeCloseTo(cap * 0.99, 6));
        fireEvent.keyDown(hit, { key: 'Home' });
        fireEvent.keyUp(hit, { key: 'Home' });
        await waitFor(() => expect(state().kit.pads[2]?.decay).toBe(0));
        fireEvent.doubleClick(hit);
        await waitFor(() => expect(state().kit.pads[2]?.decay).toBeCloseTo(cap, 6));
        act(() => setToasterPadParam(DEVICE, 2, 'decay', 0.5));
        await waitFor(() => expect(hit).toHaveAttribute('aria-valuenow', '1'));
        expect(savedKit().pads[2]?.decay).toBe(0.5);
        fireEvent.keyDown(hit, { key: 'ArrowDown', shiftKey: true });
        fireEvent.keyUp(hit, { key: 'ArrowDown', shiftKey: true });
        await waitFor(() => expect(state().kit.pads[2]?.decay).toBeCloseTo(cap * 0.999, 6));
    });
    it('does not carry a closed hat Hit drag into an open hat', async () => {
        render(<ToasterPanel deviceId={DEVICE} />);
        fireEvent.click(screen.getByRole('button', { name: 'Kits' }));
        fireEvent.click(screen.getByRole('button', { name: 'Load kit Sourdough Acoustic' }));
        await waitFor(() => expect(state().kit.pads[2]?.engineType).toBe('hihat-fm-closed'));
        fireEvent.click(screen.getByRole('button', { name: 'Trigger CH' }));
        const hit = screen.getByRole('slider', { name: 'Hit' });
        fireEvent.pointerDown(hit, { button: 0, pointerId: 4, clientY: 100 });
        fireEvent.pointerMove(hit, { pointerId: 4, clientY: 70 });
        fireEvent.click(screen.getByRole('button', { name: 'Trigger OH' }));
        fireEvent.pointerUp(hit, { pointerId: 4 });
        expect(state().kit.pads[3]?.decay).toBe(0.36);
        expect(savedKit().pads[3]?.decay).toBe(0.36);
    });
    it('cancels a Hit drag when the selected hat changes articulation', async () => {
        render(<ToasterPanel deviceId={DEVICE} />);
        fireEvent.click(screen.getByRole('button', { name: 'Kits' }));
        fireEvent.click(screen.getByRole('button', { name: 'Load kit Sourdough Acoustic' }));
        await waitFor(() => expect(state().kit.pads[2]?.engineType).toBe('hihat-fm-closed'));
        fireEvent.click(screen.getByRole('button', { name: 'Trigger CH' }));
        const hit = screen.getByRole('slider', { name: 'Hit' });
        const initialDecay = state().kit.pads[2]!.decay;
        fireEvent.pointerDown(hit, { button: 0, pointerId: 4, clientY: 100 });
        fireEvent.pointerMove(hit, { pointerId: 4, clientY: 70 });
        const transientDecay = state().kit.pads[2]!.decay;
        expect(transientDecay).not.toBe(initialDecay);
        await waitFor(() => expect(savedKit().pads[2]?.decay).toBe(transientDecay));
        const current = state();
        const kit = structuredClone(current.kit);
        kit.pads[2]!.engineParams.open = 1;
        act(() => toasterStore.set({ ...toasterStore.value, [DEVICE]: { ...current, kit } }));
        expect(Number(hit.getAttribute('aria-valuenow'))).toBeCloseTo(transientDecay, 8);
        fireEvent.pointerUp(hit, { pointerId: 4 });
        expect(state().kit.pads[2]?.decay).toBe(transientDecay);
        expect(savedKit().pads[2]?.decay).toBe(transientDecay);
    });
    it('keeps the open FM hat Hit mapping until its articulation is explicitly closed', async () => {
        render(<ToasterPanel deviceId={DEVICE} />);
        fireEvent.click(screen.getByRole('button', { name: 'Kits' }));
        fireEvent.click(screen.getByRole('button', { name: 'Load kit Sourdough Acoustic' }));
        await waitFor(() => expect(state().kit.pads[3]?.engineType).toBe('hihat-fm-open'));
        fireEvent.click(screen.getByRole('button', { name: 'Trigger OH' }));
        const hit = screen.getByRole('slider', { name: 'Hit' });
        expect(hit).toHaveAttribute('aria-valuenow', '0.36');
        const current = state();
        const kit = structuredClone(current.kit);
        kit.pads[3]!.engineParams.open = 0;
        act(() => toasterStore.set({ ...toasterStore.value, [DEVICE]: { ...current, kit } }));
        expect(hit).toHaveAttribute('aria-valuenow', '1');
        fireEvent.keyDown(hit, { key: 'ArrowDown' });
        fireEvent.keyUp(hit, { key: 'ArrowDown' });
        await waitFor(() => expect(state().kit.pads[3]?.decay).toBeCloseTo(((0.06 - 0.01) / 0.79) * 0.99, 6));
    });
    it('filters kits without changing the current pad or kit', () => {
        render(<ToasterPanel deviceId={DEVICE} />);
        fireEvent.click(screen.getByRole('button', { name: 'Trigger Snare' }));
        const previous = state();
        const pad = screen.getByTestId('toaster-pad-1');
        fireEvent.click(screen.getByRole('button', { name: 'Kits' }));
        const search = screen.getByRole('textbox', { name: 'Search Toaster kits' });
        fireEvent.change(search, { target: { value: 'no matching kit' } });
        expect(screen.queryByRole('button', { name: 'Load kit Sourdough 808' })).not.toBeInTheDocument();
        expect(screen.getByTestId('toaster-pad-1')).toBe(pad);
        expect(state()).toBe(previous);
        fireEvent.change(search, { target: { value: '' } });
        expect(screen.getByRole('button', { name: 'Load kit Sourdough 808' })).toBeInTheDocument();
        expect(screen.getByTestId('toaster-pad-1')).toBe(pad);
        expect(state()).toBe(previous);
    });
    it.each([
        ['Tone', 'tone', 0.5, 0.51, 'ArrowUp'],
        ['Level', 'volume', 0.8, 0.81, 'ArrowUp'],
        ['Pan', 'pan', 0, 0.01, 'ArrowUp'],
        ['Bright', 'filterCutoff', 20000, 19990, 'ArrowDown'],
        ['Hit', 'decay', 0.5, 0.51, 'ArrowUp'],
        ['Crunch', 'drive', 0, 0.1, 'ArrowUp'],
    ] as const)('routes Kick %s keyboard step to its pad field', async (label, key, before, after, arrow) => {
        render(<ToasterPanel deviceId={DEVICE} />);
        if (label === 'Crunch') {
            await loadBlankFlour();
        }
        expect(screen.getByRole('button', { name: 'Trigger Kick' })).toHaveAttribute('aria-pressed', 'true');
        const previous = state().kit;
        const other = toasterStore.value?.[OTHER];
        const control = screen.getByRole('slider', { name: label });
        expect(control).toHaveAttribute('aria-valuenow', String(before));
        control.focus();
        fireEvent.keyDown(control, { key: arrow });
        fireEvent.keyUp(control, { key: arrow });
        await waitFor(() => {
            expect(control).toHaveAttribute('aria-valuenow', String(after));
            expect(state().kit.pads[0]?.[key]).toBeCloseTo(after, 5);
            expect(savedKit().pads[0]?.[key]).toBeCloseTo(after, 5);
            expect(controls.setPadParam).toHaveBeenCalledWith(0, key, expect.closeTo(after, 5));
        });
        expect({ ...state().kit.pads[0], [key]: before }).toEqual(previous.pads[0]);
        expect(state().kit.pads.slice(1)).toEqual(previous.pads.slice(1));
        expect({ ...state().kit, pads: previous.pads }).toEqual(previous);
        expect(toasterStore.value?.[OTHER]).toBe(other);
        if (label === 'Crunch') {
            fireEvent.keyDown(control, { key: 'ArrowDown' });
            fireEvent.keyUp(control, { key: 'ArrowDown' });
            await waitFor(() => {
                expect(control).toHaveAttribute('aria-valuenow', '0');
                expect(state().kit.pads[0]?.drive).toBe(0);
                expect(savedKit().pads[0]?.drive).toBe(0);
                expect(controls.setPadParam).toHaveBeenCalledWith(0, 'drive', 0);
            });
        }
    });
    it('keeps legacy Kick Crunch focusable and inert without writing the pad', async () => {
        render(<ToasterPanel deviceId={DEVICE} />);
        const previous = structuredClone(state().kit);
        const saved = structuredClone(savedKit());
        controls.setPadParam.mockClear();
        const control = screen.getByRole('slider', { name: 'Crunch' });
        expect(control).toHaveAttribute('aria-disabled', 'true');
        expect(control).toHaveAttribute('title', 'Crunch is unavailable for this pad sound');
        expect(control).toHaveAttribute('tabindex', '0');
        control.focus();
        expect(control).toHaveFocus();
        fireEvent.keyDown(control, { key: 'ArrowUp' });
        fireEvent.keyUp(control, { key: 'ArrowUp' });
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        expect(control).toHaveAttribute('aria-valuenow', '0');
        expect(state().kit).toEqual(previous);
        expect(savedKit()).toEqual(saved);
        expect(controls.setPadParam).not.toHaveBeenCalledWith(0, 'drive', expect.anything());
    });
});
