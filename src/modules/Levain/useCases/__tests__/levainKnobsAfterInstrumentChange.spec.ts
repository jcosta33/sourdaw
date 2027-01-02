import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { initDeviceStateReconciliation } from '#/app/initDeviceStateReconciliation';
import { nativeSampleBankKey } from '#/app/nativeSampleBanks';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    defaultTrackState,
    persistDeviceParam,
    resolveEligibleDeviceWriteTarget,
    sanitizeTrackSnapshot,
    trackStore,
} from '#/modules/Arrangement/stores';
import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, redo, undo } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';

import { LEVAIN_MACRO_PARAM_IDS } from '../../models/LevainMacros';
import { type InstrumentId, type MicPositionType } from '../../models/LevainPatch';
import { levainStore, setLoadedMicPositions } from '../../stores/levainStore';
import { getLevainHandlers } from '../getLevainHandlers';
import { createLevainMacroControl } from '../levainParamBridge/createLevainMacroControl';
import { type LevainDevice } from '../levainParamBridge/helpers';
import { levainBridge } from '../levainParamBridge/levainBridge';
import { registerLevainDevice } from '../levainParamBridge/registerLevainDevice';
import { sendMicParamToEngine } from '../levainParamBridge/sendMicParamToEngine';
import { setLevainParamWithAudio } from '../levainParamBridge/setLevainParamWithAudio';
import { setMacroWithAudio } from '../levainParamBridge/setMacroWithAudio';
import { unregisterLevainDevice } from '../levainParamBridge/unregisterLevainDevice';
import { loadInstrument } from '../loadPreset';
import { prepareOfflineLevain } from '../prepareOfflineLevain';
import { reconcileLevainDeviceStatesFromProject } from '../reconcileLevainDeviceStatesFromProject';
import { selectLevainArticulation } from '../selectLevainArticulation';

type BankMics = readonly MicPositionType[];

const mocks = vi.hoisted(() => ({
    autoLoadLevainSamples: vi.fn<() => Promise<BankMics>>(),
}));

vi.mock('../autoLoadSamples', () => ({
    autoLoadLevainSamples: mocks.autoLoadLevainSamples,
}));

const DEVICE_ID = 'levain-1';
const BANK_MICS: BankMics = ['close', 'decca-tree', 'room'];

/** Dynamics, Expression, Vibrato, Tightness, Space, Tone, Attack, Release. */
const DEFAULT_KNOBS = [0.5, 1, 0, 0.5, 0.5, 0.5, 0.5, 0.5];
const MOVED_KNOBS = [0.2, 0.2, 0.7, 0.9, 0.8, 0.9, 0.8, 0.1];

/** What the six knobs with their own engine control send at their defaults. */
const DEFAULT_SENDS: [string, number][] = [
    ['cc1', 64],
    ['cc11', 127],
    ['cc2', 0],
    ['tone', 0.5],
    ['attack', 0.5],
    ['release', 0.5],
];

type Engine = Record<string, number>;
type Carrier = { engine: Engine; received: [string, number][] };

/** An instance nothing was sent to already holds the six knob defaults. */
function freshCarrier(): Carrier {
    return { engine: Object.fromEntries(DEFAULT_SENDS), received: [] };
}

function receive(carrier: Carrier, name: string, value: number): void {
    carrier.received.push([name, value]);
    if (name === 'vibrato_depth') {
        // The engine holds one vibrato control, which this parameter and CC2 both set.
        carrier.engine.cc2 = Math.trunc(value * 127);
        return;
    }
    carrier.engine[name === 'humanize_amount' ? 'humanize' : name] = value;
}

function workletDevice(carrier: Carrier): LevainDevice {
    return {
        setParam: (name, value) => receive(carrier, name, value),
        handleCc: (controller, value) => receive(carrier, `cc${controller}`, value),
    };
}

function port(): MessagePort {
    return { postMessage: vi.fn() } as unknown as MessagePort;
}

let worklet: Carrier;
let native: Carrier;
let workletPort: MessagePort;
let stopReconciliation: () => void = () => undefined;

function clearReceived(): void {
    worklet.received = [];
    native.received = [];
}

function valuesReceived(carrier: Carrier, name: string): number[] {
    return carrier.received.filter(([received]) => received === name).map(([, value]) => value);
}

function readState() {
    const state = levainStore.value?.[DEVICE_ID];
    if (!state) {
        throw new Error('Expected the registered Levain session');
    }
    return state;
}

/** Every knob reads its default, both carriers were sent the six, and only stored levels reached the rest. */
function expectDefaultKnobsToSound(): void {
    const { patch } = readState();
    expect(patch.macros).toEqual(DEFAULT_KNOBS);
    for (const carrier of [worklet, native]) {
        expect(carrier.received).toEqual(expect.arrayContaining(DEFAULT_SENDS));
        expect(carrier.engine).toMatchObject(Object.fromEntries(DEFAULT_SENDS));
        expect(carrier.engine.humanize).toBe(patch.humanize.amount);
        expect(valuesReceived(carrier, 'humanize')).toEqual([]);
        expect(new Set(valuesReceived(carrier, 'mic_0_volume'))).toEqual(new Set([patch.micPositions[0]?.volume]));
        expect(new Set(valuesReceived(carrier, 'mic_2_volume'))).toEqual(new Set([patch.micPositions[2]?.volume]));
    }
}

async function waitForBank(): Promise<void> {
    await vi.waitFor(() => expect(readState().loadedMicPositions).toEqual(BANK_MICS));
}

function turnEveryKnob(): void {
    for (const [index, value] of MOVED_KNOBS.entries()) {
        setMacroWithAudio(DEVICE_ID, index, value);
    }
}

/** The engine an export builds: a fresh instance plus what offline preparation posts to it. */
async function exportedEngine(): Promise<Engine> {
    const carrier = freshCarrier();
    const offlinePort = {
        postMessage: ({ type, cc, name, value }: { type?: string; cc?: number; name?: string; value?: number }) => {
            if (type === 'cc' && cc !== undefined && value !== undefined) {
                receive(carrier, `cc${cc}`, value);
            } else if (name !== undefined && value !== undefined) {
                receive(carrier, name, value);
            }
        },
    } as unknown as MessagePort;
    await prepareOfflineLevain({ deviceId: DEVICE_ID, port: offlinePort });
    return carrier.engine;
}

/** Fresh instances registered from the project, as opening it or loading a preset builds them. */
async function openDeviceFromProject(): Promise<void> {
    unregisterLevainDevice(DEVICE_ID, workletPort);
    worklet = freshCarrier();
    native = freshCarrier();
    workletPort = port();
    await registerLevainDevice(DEVICE_ID, workletDevice(worklet), workletPort);
}

function seedViolins(parameterValues: Record<string, number> = {}): void {
    const { tracks } = sanitizeTrackSnapshot({
        tracks: [
            {
                id: 'track-1',
                name: 'Violins',
                kind: 'midi',
                devices: [
                    {
                        id: DEVICE_ID,
                        name: 'Levain',
                        type: 'levain',
                        bypassed: false,
                        parameterValues,
                        deviceState: { version: 1, data: { instrumentId: 'violin-1', currentArticulation: 'sustain' } },
                    },
                ],
            },
        ],
        selectedTrackId: null,
    });
    trackStore.set({ ...defaultTrackState, tracks });
    flushAutomergeStorageWrites();
}

/** An instrument change that reaches the project without any local action, as a collaborator's does. */
function receiveFromCollaborator(instrumentId: InstrumentId, { frozen = false } = {}): void {
    const state = trackStore.value ?? defaultTrackState;
    const deviceState = { version: 1, data: { instrumentId, currentArticulation: 'sustain' } };
    trackStore.set({
        ...state,
        tracks: state.tracks.map((track) => ({
            ...track,
            frozen,
            devices: track.devices.map((device) => ({ ...device, deviceState })),
        })),
    });
    flushAutomergeStorageWrites();
    reconcileLevainDeviceStatesFromProject();
}

function injectCarriers(): void {
    injectDependencies(levainBridge, {
        persistDeviceParam,
        resolveEligibleDeviceWriteTarget,
        autoLoadLevainSamples: mocks.autoLoadLevainSamples,
        setLoadedMicPositions,
        writeNativeBuiltinParameters: (_trackId: string, _deviceId: string, values: Engine) => {
            for (const [name, value] of Object.entries(values)) {
                receive(native, name, value);
            }
        },
        sendNativeLiveMidiControl: ({ controller, value }: { controller: number; value: number }) => {
            receive(native, `cc${controller}`, value);
            return Promise.resolve(true);
        },
    });
}

describe('Levain knobs across an instrument change', () => {
    beforeEach(async () => {
        configureAudioDeviceRuntimeSink({ ...createNoopAudioDeviceRuntimeSink(), nativeSampleBankKey });
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        configureAutomergeStoragePort(null);
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        resetCrdtProjectAuthority('Levain knobs across an instrument change');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        stopReconciliation = initDeviceStateReconciliation();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getLevainHandlers());
        clearUndoHistory();
        mocks.autoLoadLevainSamples.mockReset();
        mocks.autoLoadLevainSamples.mockResolvedValue(BANK_MICS);
        worklet = freshCarrier();
        native = freshCarrier();
        workletPort = port();
        injectCarriers();
        fillAudioEngineToken();
        setNotificationEventBus({ emit: vi.fn(() => Promise.resolve()), on: vi.fn() });
        seedViolins();
        levainStore.set({});
        await registerLevainDevice(DEVICE_ID, workletDevice(worklet), workletPort);
        await waitForBank();
    });

    afterEach(() => {
        stopReconciliation();
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        clearHandlerRegistry();
        clearUndoHistory();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
    });

    it('puts every knob at its default and sends it when another instrument is chosen', async () => {
        turnEveryKnob();
        expect(worklet.engine.cc11).toBe(25);
        clearReceived();

        await loadInstrument(DEVICE_ID, 'violin-2');

        expect(readState().patch.instrumentId).toBe('violin-2');
        expectDefaultKnobsToSound();
        expect(await exportedEngine()).toEqual(worklet.engine);
    });

    it('does the same when the same instrument is chosen again to reset its settings', async () => {
        turnEveryKnob();
        clearReceived();

        await loadInstrument(DEVICE_ID, 'violin-1');

        expect([readState().patch.macros[1], worklet.engine.cc11, native.engine.cc11]).toEqual([1, 127, 127]);
        expectDefaultKnobsToSound();
    });

    it('does the same on Undo and on Redo of the change', async () => {
        await loadInstrument(DEVICE_ID, 'violin-2');
        await waitForBank();
        turnEveryKnob();
        clearReceived();

        await undo();

        expect(readState().patch.instrumentId).toBe('violin-1');
        expectDefaultKnobsToSound();
        await waitForBank();
        turnEveryKnob();
        clearReceived();

        await redo();

        expect(readState().patch.instrumentId).toBe('violin-2');
        expectDefaultKnobsToSound();
    });

    it('does the same when a collaborator changes the instrument', () => {
        turnEveryKnob();
        clearReceived();

        receiveFromCollaborator('cello');

        expect(readState().patch.instrumentId).toBe('cello');
        expectDefaultKnobsToSound();
    });

    it('resets a knob turned between two changes while the first bank is still loading', async () => {
        const finishLoads: (() => void)[] = [];
        mocks.autoLoadLevainSamples.mockImplementation(
            () =>
                new Promise((resolve) => {
                    finishLoads.push(() => resolve(BANK_MICS));
                })
        );
        await loadInstrument(DEVICE_ID, 'violin-2');
        turnEveryKnob();
        expect(worklet.engine.cc11).toBe(25);
        clearReceived();

        await loadInstrument(DEVICE_ID, 'viola');

        expect(readState().patch.instrumentId).toBe('viola');
        expectDefaultKnobsToSound();
        clearReceived();
        for (const finish of [...finishLoads].reverse()) {
            finish();
        }
        await waitForBank();
        expect(worklet.received).toEqual([]);
        expect(native.received).toEqual([]);
    });

    it('sends an untouched knob its default over a controller that moved it', async () => {
        receive(worklet, 'cc1', 100);
        receive(native, 'cc1', 100);
        clearReceived();

        await loadInstrument(DEVICE_ID, 'violin-2');

        expect([worklet.engine.cc1, native.engine.cc1]).toEqual([64, 64]);
        expectDefaultKnobsToSound();
    });

    it('keeps a saved vibrato depth sounding when the instrument change resets the Vibrato knob', async () => {
        seedViolins({ vibratoDepth: 0.4 });
        turnEveryKnob();
        expect(worklet.engine.cc2).toBe(89);
        clearReceived();

        await loadInstrument(DEVICE_ID, 'violin-2');

        expect(readState().patch.macros).toEqual(DEFAULT_KNOBS);
        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues.vibratoDepth).toBe(0.4);
        for (const carrier of [worklet, native]) {
            expect(valuesReceived(carrier, 'vibrato_depth')).toEqual([0.4]);
            expect(valuesReceived(carrier, 'cc2')).toEqual([]);
            expect(carrier.engine.cc2).toBe(50);
        }
    });

    it('opens a device from the project with knobs the fresh instance already sounds', async () => {
        await loadInstrument(DEVICE_ID, 'violin-2');
        await waitForBank();
        turnEveryKnob();

        await openDeviceFromProject();

        expect(readState().patch.instrumentId).toBe('violin-2');
        expect(readState().patch.macros).toEqual(DEFAULT_KNOBS);
        expect(worklet.engine).toEqual(await exportedEngine());
        expect(native.engine).toEqual(worklet.engine);
        expect(worklet.engine).toMatchObject(Object.fromEntries(DEFAULT_SENDS));
    });

    it('leaves all eight knobs alone when only the articulation is chosen', async () => {
        turnEveryKnob();
        clearReceived();

        await selectLevainArticulation(DEVICE_ID, 'spiccato');

        expect(readState().patch.macros).toEqual(MOVED_KNOBS);
        expect(worklet.received).toEqual([['current_articulation', 7]]);
        expect(native.received).toEqual([['current_articulation', 7]]);
    });

    it('sends a frozen track nothing', () => {
        turnEveryKnob();
        clearReceived();

        receiveFromCollaborator('cello', { frozen: true });

        expect(readState().patch.macros).toEqual(MOVED_KNOBS);
        expect(worklet.received).toEqual([]);
        expect(native.received).toEqual([]);
    });

    describe('persisted performance knobs', () => {
        async function commitMacro(index: number, value: number): Promise<void> {
            const control = createLevainMacroControl(DEVICE_ID, index, () => undefined);
            const disconnect = control.connect();
            try {
                control.gestureAuthority.acquire();
                control.change(value, true);
                control.change(value, false);
                const paramId = LEVAIN_MACRO_PARAM_IDS[index]!;
                await vi.waitFor(() => {
                    expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues[paramId]).toBe(value);
                });
                await vi.waitFor(() => {
                    expect(readState().patch.macros[index]).toBe(value);
                });
            } finally {
                disconnect();
            }
        }

        function expectMovedKnobsToSound(targetEngine: Engine): void {
            expect(targetEngine.cc1).toBe(Math.round(MOVED_KNOBS[0]! * 127));
            expect(targetEngine.cc11).toBe(Math.round(MOVED_KNOBS[1]! * 127));
            expect(targetEngine.cc2).toBe(Math.round(MOVED_KNOBS[2]! * 127));
            expect(targetEngine.humanize).toBeCloseTo(1 - MOVED_KNOBS[3]!);
            expect(targetEngine.mic_0_volume).toBeCloseTo(1 - MOVED_KNOBS[4]! * 0.5);
            expect(targetEngine.mic_2_volume).toBeCloseTo(MOVED_KNOBS[4]!);
            expect(targetEngine.tone).toBe(MOVED_KNOBS[5]);
            expect(targetEngine.attack).toBe(MOVED_KNOBS[6]);
            expect(targetEngine.release).toBe(MOVED_KNOBS[7]);
        }

        it('preserves all eight persisted knobs across project reopen and offline export', async () => {
            for (const [index, value] of MOVED_KNOBS.entries()) {
                await commitMacro(index, value);
            }

            await openDeviceFromProject();
            await waitForBank();

            expect(readState().patch.macros).toEqual(MOVED_KNOBS);
            expectMovedKnobsToSound(worklet.engine);
            expectMovedKnobsToSound(native.engine);
            expectMovedKnobsToSound(await exportedEngine());
        });

        it('resets all eight knobs on instrument change and restores them atomically on Undo and Redo', async () => {
            for (const [index, value] of MOVED_KNOBS.entries()) {
                await commitMacro(index, value);
            }

            await loadInstrument(DEVICE_ID, 'violin-2');
            await waitForBank();

            expect(readState().patch.instrumentId).toBe('violin-2');
            expect(readState().patch.macros).toEqual(DEFAULT_KNOBS);
            for (const paramId of LEVAIN_MACRO_PARAM_IDS) {
                expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues[paramId]).toBeUndefined();
            }

            clearReceived();
            await undo();
            await waitForBank();

            expect(readState().patch.instrumentId).toBe('violin-1');
            expect(readState().patch.macros).toEqual(MOVED_KNOBS);
            expectMovedKnobsToSound(worklet.engine);
            expectMovedKnobsToSound(native.engine);
            expectMovedKnobsToSound(await exportedEngine());

            clearReceived();
            await redo();
            await waitForBank();

            expect(readState().patch.instrumentId).toBe('violin-2');
            expect(readState().patch.macros).toEqual(DEFAULT_KNOBS);
            expectDefaultKnobsToSound();
        });

        it('leaves an older project without macro keys untouched on reopen and export', async () => {
            seedViolins({
                humanize: 0.35,
                mic0Volume: 0.66,
                mic2Volume: 0.22,
                vibratoDepth: 0.4,
            });
            await openDeviceFromProject();
            await waitForBank();

            expect(readState().patch.macros).toEqual(DEFAULT_KNOBS);
            for (const carrier of [worklet, native]) {
                expect(carrier.engine.humanize).toBe(0.35);
                expect(valuesReceived(carrier, 'humanize')).toEqual([]);
                expect(carrier.engine.mic_0_volume).toBe(0.66);
                expect(carrier.engine.mic_2_volume).toBe(0.22);
                expect(valuesReceived(carrier, 'cc2')).toEqual([]);
            }
            const exported = await exportedEngine();
            expect(exported.humanize).toBe(0.35);
            expect(exported.mic_0_volume).toBe(0.66);
            expect(exported.mic_2_volume).toBe(0.22);
            expect(exported.cc2).toBe(0);
        });

        it('clears Tightness or Space when humanize or Close/Room mic volumes move afterward', async () => {
            const rafCallbacks: FrameRequestCallback[] = [];
            vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
                rafCallbacks.push(callback);
                return rafCallbacks.length;
            });
            vi.stubGlobal('cancelAnimationFrame', vi.fn());
            function flushFrames(): void {
                for (const callback of rafCallbacks.splice(0)) {
                    callback(0);
                }
            }
            try {
                await commitMacro(3, 0.9);
                await commitMacro(4, 0.8);

                setLevainParamWithAudio(DEVICE_ID, 'humanize', {
                    ...readState().patch.humanize,
                    amount: 0.2,
                });
                await vi.waitFor(() => {
                    expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues.macroTightness).toBeUndefined();
                });
                flushFrames();
                expect(readState().patch.macros[3]).toBe(0.5);
                expect(worklet.engine.humanize).toBe(0.2);
                expect(native.engine.humanize).toBe(0.2);

                sendMicParamToEngine(DEVICE_ID, 2, 'volume', 0.25);
                await vi.waitFor(() => {
                    expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues.macroSpace).toBeUndefined();
                });
                flushFrames();
                expect(readState().patch.macros[4]).toBe(0.5);
                expect(worklet.engine.mic_0_volume).toBe(0.8);
                expect(worklet.engine.mic_2_volume).toBe(0.25);
                expect(native.engine.mic_0_volume).toBe(0.8);
                expect(native.engine.mic_2_volume).toBe(0.25);

                await commitMacro(4, 0.7);
                sendMicParamToEngine(DEVICE_ID, 0, 'volume', 0.4);
                await vi.waitFor(() => {
                    expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues.macroSpace).toBeUndefined();
                });
                flushFrames();
                expect(readState().patch.macros[4]).toBe(0.5);
                expect(worklet.engine.mic_0_volume).toBe(0.4);
                expect(worklet.engine.mic_2_volume).toBe(0.25);
                expect(native.engine.mic_0_volume).toBe(0.4);
                expect(native.engine.mic_2_volume).toBe(0.25);
            } finally {
                vi.unstubAllGlobals();
            }
        });

        it('restores engine defaults when saved macros are deleted immediately after reopen', async () => {
            seedViolins({ macroExpression: 0.2, macroSpace: 0.8 });
            await openDeviceFromProject();
            await waitForBank();
            expect(worklet.engine.cc11).toBe(25);
            expect(worklet.engine.mic_0_volume).toBeCloseTo(0.6);
            expect(worklet.engine.mic_2_volume).toBe(0.8);

            const current = trackStore.value ?? defaultTrackState;
            trackStore.set({
                ...current,
                tracks: current.tracks.map((track) => ({
                    ...track,
                    devices: track.devices.map((device) => ({
                        ...device,
                        parameterValues: {},
                    })),
                })),
            });
            reconcileLevainDeviceStatesFromProject();

            expect(readState().patch.macros[1]).toBe(1);
            expect(readState().patch.macros[4]).toBe(0.5);
            for (const carrier of [worklet, native]) {
                expect(carrier.engine.cc11).toBe(127);
                expect(carrier.engine.mic_0_volume).toBe(0.8);
                expect(carrier.engine.mic_2_volume).toBe(0.3);
            }
        });

        it('keeps macroTightness and engine humanize intact when unrelated humanize spread controls move', async () => {
            const rafCallbacks: FrameRequestCallback[] = [];
            vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
                rafCallbacks.push(callback);
                return rafCallbacks.length;
            });
            vi.stubGlobal('cancelAnimationFrame', vi.fn());
            try {
                await commitMacro(3, 0.9);
                expect(worklet.engine.humanize).toBeCloseTo(0.1);

                setLevainParamWithAudio(DEVICE_ID, 'humanize', {
                    ...readState().patch.humanize,
                    timingMaxMs: 22,
                });
                for (const callback of rafCallbacks.splice(0)) {
                    callback(0);
                }

                expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues.macroTightness).toBe(0.9);
                expect(readState().patch.macros[3]).toBe(0.9);
                expect(worklet.engine.humanize).toBeCloseTo(0.1);
                expect(native.engine.humanize).toBeCloseTo(0.1);
            } finally {
                vi.unstubAllGlobals();
            }
        });

        it('restores saved macros including Space on Undo and Redo of a same-bank instrument reset', async () => {
            await commitMacro(1, 0.2);
            await commitMacro(4, 0.8);

            await loadInstrument(DEVICE_ID, 'violin-1');
            expect(readState().patch.macros).toEqual(DEFAULT_KNOBS);
            expect(worklet.engine.cc11).toBe(127);
            expect(worklet.engine.mic_0_volume).toBe(0.8);
            expect(worklet.engine.mic_2_volume).toBe(0.3);

            await undo();
            expect(readState().patch.macros[1]).toBe(0.2);
            expect(readState().patch.macros[4]).toBe(0.8);
            for (const carrier of [worklet, native]) {
                expect(carrier.engine.cc11).toBe(25);
                expect(carrier.engine.mic_0_volume).toBeCloseTo(0.6);
                expect(carrier.engine.mic_2_volume).toBe(0.8);
            }

            await redo();
            expect(readState().patch.macros).toEqual(DEFAULT_KNOBS);
            for (const carrier of [worklet, native]) {
                expect(carrier.engine.cc11).toBe(127);
                expect(carrier.engine.mic_0_volume).toBe(0.8);
                expect(carrier.engine.mic_2_volume).toBe(0.3);
            }
        });

        it('steps cleanly across multi-step single-knob Undo and Redo', async () => {
            await commitMacro(3, 0.2);
            await commitMacro(3, 0.8);
            expect(worklet.engine.humanize).toBeCloseTo(0.2);

            await undo();
            await vi.waitFor(() => {
                expect(readState().patch.macros[3]).toBe(0.2);
            });
            expect(worklet.engine.humanize).toBeCloseTo(0.8);
            expect(native.engine.humanize).toBeCloseTo(0.8);

            await undo();
            await vi.waitFor(() => {
                expect(readState().patch.macros[3]).toBe(0.5);
            });
            expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues.macroTightness).toBeUndefined();
            expect(worklet.engine.humanize).toBe(readState().patch.humanize.amount);

            await redo();
            await vi.waitFor(() => {
                expect(readState().patch.macros[3]).toBe(0.2);
            });
            expect(worklet.engine.humanize).toBeCloseTo(0.8);

            await redo();
            await vi.waitFor(() => {
                expect(readState().patch.macros[3]).toBe(0.8);
            });
            expect(worklet.engine.humanize).toBeCloseTo(0.2);
        });

        it('restores both panel and live engine when undoing and redoing a single performance knob edit', async () => {
            await commitMacro(3, 0.9);
            expect(worklet.engine.humanize).toBeCloseTo(0.1);

            await undo();
            await vi.waitFor(() => {
                expect(readState().patch.macros[3]).toBe(0.5);
            });
            expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues.macroTightness).toBeUndefined();
            expect(worklet.engine.humanize).toBe(readState().patch.humanize.amount);
            expect(native.engine.humanize).toBe(readState().patch.humanize.amount);

            await redo();
            await vi.waitFor(() => {
                expect(readState().patch.macros[3]).toBe(0.9);
            });
            expect(worklet.engine.humanize).toBeCloseTo(0.1);
            expect(native.engine.humanize).toBeCloseTo(0.1);
        });
    });
});
