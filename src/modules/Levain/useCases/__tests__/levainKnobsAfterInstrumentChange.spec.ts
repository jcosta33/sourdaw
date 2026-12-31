import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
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

import { type InstrumentId, type MicPositionType } from '../../models/LevainPatch';
import { levainStore, setLoadedMicPositions } from '../../stores/levainStore';
import { getLevainHandlers } from '../getLevainHandlers';
import { type LevainDevice } from '../levainParamBridge/helpers';
import { levainBridge } from '../levainParamBridge/levainBridge';
import { registerLevainDevice } from '../levainParamBridge/registerLevainDevice';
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
        postMessage: ({ name, value }: { name?: string; value?: number }) => {
            if (name !== undefined && value !== undefined) {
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
        clearHandlerRegistry();
        registerHandlerMap(getLevainHandlers());
        clearUndoHistory();
        setNotificationEventBus({ emit: vi.fn(() => Promise.resolve()), on: vi.fn() });
        mocks.autoLoadLevainSamples.mockReset();
        mocks.autoLoadLevainSamples.mockResolvedValue(BANK_MICS);
        worklet = freshCarrier();
        native = freshCarrier();
        workletPort = port();
        injectCarriers();
        seedViolins();
        levainStore.set({});
        await registerLevainDevice(DEVICE_ID, workletDevice(worklet), workletPort);
        await waitForBank();
    });

    afterEach(() => {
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
});
