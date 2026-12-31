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

import { type MicPositionType } from '../../models/LevainPatch';
import { levainStore, setLoadedMicPositions } from '../../stores/levainStore';
import { getLevainHandlers } from '../getLevainHandlers';
import { type LevainDevice } from '../levainParamBridge/helpers';
import { levainBridge } from '../levainParamBridge/levainBridge';
import { registerLevainDevice } from '../levainParamBridge/registerLevainDevice';
import { setMacroWithAudio } from '../levainParamBridge/setMacroWithAudio';
import { unregisterLevainDevice } from '../levainParamBridge/unregisterLevainDevice';
import { loadInstrument } from '../loadPreset';
import { prepareOfflineLevain } from '../prepareOfflineLevain';

type BankMics = readonly MicPositionType[];

const mocks = vi.hoisted(() => ({
    autoLoadLevainSamples: vi.fn<() => Promise<BankMics>>(),
}));

vi.mock('../autoLoadSamples', () => ({
    autoLoadLevainSamples: mocks.autoLoadLevainSamples,
}));

const DEVICE_ID = 'levain-1';
const BANK_MICS: BankMics = ['close', 'decca-tree', 'room'];

/** Dynamics, Expression, Vibrato, Tightness, Space, Tone, Attack, Release — none at its default. */
const MOVED_KNOBS = [0.2, 0.2, 0.7, 0.9, 0.8, 0.9, 0.8, 0.1];

type Engine = Record<string, number>;

/** What an instance holds, before anything is sent to it, for the controls a patch does not carry. */
function freshEngine(): Engine {
    return { cc1: 64, cc2: 0, cc11: 127, tone: 0.5, attack: 0.5, release: 0.5 };
}

function write(engine: Engine, name: string, value: number): void {
    engine[name === 'humanize_amount' ? 'humanize' : name] = value;
}

function workletDevice(engine: Engine): LevainDevice {
    return {
        setParam: (name, value) => write(engine, name, value),
        handleCc: (controller, value) => write(engine, `cc${controller}`, value),
    };
}

function port(): MessagePort {
    return { postMessage: vi.fn() } as unknown as MessagePort;
}

let worklet: Engine;
let native: Engine;
let workletPort: MessagePort;

function readState() {
    const state = levainStore.value?.[DEVICE_ID];
    if (!state) {
        throw new Error('Expected the registered Levain session');
    }
    return state;
}

function expectKnobsToSound(): void {
    const [dynamics, expression, vibrato, , , tone, attack, release] = readState().patch.macros;
    const shown = {
        cc1: Math.round(dynamics * 127),
        cc11: Math.round(expression * 127),
        cc2: Math.round(vibrato * 127),
        tone,
        attack,
        release,
    };
    expect(worklet).toMatchObject(shown);
    expect(native).toMatchObject(shown);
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
    const engine = freshEngine();
    const offlinePort = {
        postMessage: ({ name, value }: { name?: string; value?: number }) => {
            if (name !== undefined && value !== undefined) {
                write(engine, name, value);
            }
        },
    } as unknown as MessagePort;
    await prepareOfflineLevain({ deviceId: DEVICE_ID, port: offlinePort });
    return engine;
}

/** The engine a reopened project builds: no session state, a fresh instance, registration. */
async function reopenedEngine(): Promise<Engine> {
    unregisterLevainDevice(DEVICE_ID, workletPort);
    const engine = freshEngine();
    workletPort = port();
    await registerLevainDevice(DEVICE_ID, workletDevice(engine), workletPort);
    return engine;
}

function seedViolins(): void {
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
                        parameterValues: {},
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

function injectCarriers(): void {
    injectDependencies(levainBridge, {
        persistDeviceParam,
        resolveEligibleDeviceWriteTarget,
        autoLoadLevainSamples: mocks.autoLoadLevainSamples,
        setLoadedMicPositions,
        writeNativeBuiltinParameters: (_trackId: string, _deviceId: string, values: Engine) => {
            for (const [name, value] of Object.entries(values)) {
                write(native, name, value);
            }
        },
        sendNativeLiveMidiControl: ({ controller, value }: { controller: number; value: number }) => {
            write(native, `cc${controller}`, value);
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
        worklet = freshEngine();
        native = freshEngine();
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

    it('sounds what every knob shows, live, exported and reopened', async () => {
        turnEveryKnob();
        expect(worklet.cc11).toBe(25);

        await loadInstrument(DEVICE_ID, 'violin-2');

        const { patch } = readState();
        expect(patch.instrumentId).toBe('violin-2');
        expectKnobsToSound();
        expect(worklet).toMatchObject({
            humanize: patch.humanize.amount,
            mic_0_volume: patch.micPositions[0]?.volume,
            mic_2_volume: patch.micPositions[2]?.volume,
        });
        expect(await exportedEngine()).toEqual(worklet);
        expect(await reopenedEngine()).toEqual(worklet);
    });

    it('sounds what every knob shows after Undo and Redo of the change', async () => {
        await loadInstrument(DEVICE_ID, 'violin-2');
        await waitForBank();
        turnEveryKnob();

        await undo();

        expect(readState().patch.instrumentId).toBe('violin-1');
        expectKnobsToSound();
        expect(await exportedEngine()).toEqual(worklet);
        await waitForBank();
        turnEveryKnob();

        await redo();

        expect(readState().patch.instrumentId).toBe('violin-2');
        expectKnobsToSound();
        expect(await exportedEngine()).toEqual(worklet);
    });

    it('holds through two quick changes whose banks finish loading afterwards', async () => {
        const finishLoads: (() => void)[] = [];
        mocks.autoLoadLevainSamples.mockImplementation(
            () =>
                new Promise((resolve) => {
                    finishLoads.push(() => resolve(BANK_MICS));
                })
        );
        turnEveryKnob();

        await loadInstrument(DEVICE_ID, 'violin-2');
        await loadInstrument(DEVICE_ID, 'viola');
        for (const finish of finishLoads) {
            finish();
        }
        await waitForBank();

        expect(readState().patch.instrumentId).toBe('viola');
        expectKnobsToSound();
        expect(await exportedEngine()).toEqual(worklet);
    });

    it('leaves a controller the panel never moved where the player put it', async () => {
        workletDevice(worklet).handleCc(1, 100);
        write(native, 'cc1', 100);

        await loadInstrument(DEVICE_ID, 'violin-2');

        expect(worklet.cc1).toBe(100);
        expect(native.cc1).toBe(100);
    });
});
