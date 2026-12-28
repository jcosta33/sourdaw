import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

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
    type Track,
} from '#/modules/Arrangement/stores';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';

import { levainStore } from '../../../stores/levainStore';
import { getLevainHandlers } from '../../../useCases/getLevainHandlers';
import { type LevainDevice } from '../../../useCases/levainParamBridge/helpers';
import { levainBridge } from '../../../useCases/levainParamBridge/levainBridge';
import { registerLevainDevice } from '../../../useCases/levainParamBridge/registerLevainDevice';
import { prepareOfflineLevain } from '../../../useCases/prepareOfflineLevain';
import { LevainPanel } from '../LevainPanel';

const mocks = vi.hoisted(() => ({
    autoLoadLevainSamples: vi.fn(() => Promise.resolve(null)),
    setLoadedMicPositions: vi.fn(),
}));

vi.mock('../../../useCases/autoLoadSamples', () => ({
    autoLoadLevainSamples: mocks.autoLoadLevainSamples,
}));

const DEVICE_ID = 'levain-1';

/**
 * The native carrier's half of `setRuntimeParam`.
 *
 * A Levain strip has two carriers, and the bridge writes both on every
 * engine-spelled edit: the worklet keeps the value for the moment a native
 * session's gate reopens, and the native engine is what sounds the strip while
 * it is carried. A panel edit that reached only the worklet would be inaudible
 * on a natively carried strip.
 */
const writeNativeBuiltinParameters = vi.fn();
const sendNativeLiveMidiControl = vi.fn(() => Promise.resolve(true));

/** Value the native carrier was last told for one engine parameter, or undefined. */
function lastNativeValue(name: string): number | undefined {
    const call = writeNativeBuiltinParameters.mock.calls.findLast(
        (candidate) => name in (candidate[2] as Record<string, number>)
    );
    if (!call) {
        return undefined;
    }
    return (call[2] as Record<string, number>)[name];
}

type PostedMessage = { type: string; name?: string; value?: number };

type SetParamMock = Mock<LevainDevice['setParam']>;

function fakePort(): { port: MessagePort; posted: PostedMessage[] } {
    const posted: PostedMessage[] = [];
    const port = {
        postMessage: (message: PostedMessage) => {
            posted.push(message);
        },
    } as unknown as MessagePort;
    return { port, posted };
}

function makeLevainTracks(): Track[] {
    return sanitizeTrackSnapshot({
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
                        // Retain this device's saved legacy tier while editing its patch.
                        deviceState: {
                            version: 1,
                            data: {
                                instrumentId: 'violin-1',
                                currentArticulation: 'sustain',
                                disclosureTier: 'expert',
                            },
                        },
                    },
                ],
            },
        ],
        selectedTrackId: null,
    }).tracks;
}

/** Last value the live worklet was told for one engine parameter, or undefined. */
function lastLiveValue(setParam: SetParamMock, name: string): number | undefined {
    const call = setParam.mock.calls.findLast((candidate) => candidate[0] === name);
    if (!call) {
        return undefined;
    }
    return call[1];
}

/** Value the offline render will apply for one engine parameter, or undefined. */
function offlineValue(posted: PostedMessage[], name: string): number | undefined {
    return posted.findLast((message) => message.type === 'param' && message.name === name)?.value;
}

function clickArticulation(name: string): void {
    const region = screen.getByRole('region', { name: 'Articulations' });
    fireEvent.click(within(region).getByRole('button', { name: new RegExp(`^${name}`) }));
}

function openArticulations(): void {
    fireEvent.change(screen.getByRole('combobox', { name: 'Levain section' }), { target: { value: 'Articulations' } });
}

/**
 * What the panel sends the live engine must be what the export renders.
 *
 * `registerLevainDevice` and `prepareOfflineLevain` both apply the whole patch
 * through `projectLevainPatchToEngineParameters`. The panel's live edits are the
 * only path that applies a subset, so a control the panel forwards to the store
 * but not to the engine does not fail loudly — it produces an export that does
 * not sound like the monitor, with both surfaces reporting the value the user
 * picked.
 *
 * These specs therefore assert live and offline against **each other** rather
 * than against a literal: an assertion that only checked the offline half would
 * already pass today, and one that only counted mock calls would survive a fix
 * that sent the wrong value.
 */
describe('LevainPanel edits reach the live engine', () => {
    let setParam: SetParamMock;
    let rafCallbacks: FrameRequestCallback[];

    /** Run the rAF batch the param bridge coalesces engine writes into. */
    function flushFrames(): void {
        for (const callback of rafCallbacks.splice(0)) {
            callback(0);
        }
    }

    beforeEach(async () => {
        configureAudioDeviceRuntimeSink({ ...createNoopAudioDeviceRuntimeSink(), nativeSampleBankKey });
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        configureAutomergeStoragePort(null);
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        resetCrdtProjectAuthority('Levain panel engine integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        clearHandlerRegistry();
        registerHandlerMap(getLevainHandlers());
        clearUndoHistory();
        mocks.autoLoadLevainSamples.mockClear();
        mocks.autoLoadLevainSamples.mockImplementation(() => Promise.resolve(null));
        mocks.setLoadedMicPositions.mockClear();
        setParam = vi.fn<LevainDevice['setParam']>();
        rafCallbacks = [];
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
            rafCallbacks.push(callback);
            return rafCallbacks.length;
        });
        vi.stubGlobal('cancelAnimationFrame', vi.fn());

        injectDependencies(levainBridge, {
            persistDeviceParam,
            resolveEligibleDeviceWriteTarget,
            autoLoadLevainSamples: mocks.autoLoadLevainSamples,
            setLoadedMicPositions: mocks.setLoadedMicPositions,
            writeNativeBuiltinParameters,
            sendNativeLiveMidiControl,
        });
        setNotificationEventBus({ emit: vi.fn(() => Promise.resolve()), on: vi.fn() });

        trackStore.set({ ...defaultTrackState, tracks: makeLevainTracks() });
        flushAutomergeStorageWrites();
        levainStore.set({});

        await registerLevainDevice(DEVICE_ID, { setParam, handleCc: vi.fn() }, fakePort().port);
        // Registration applies the whole patch to both carriers. Cleared
        // together so each case reads only what the panel edit sent.
        setParam.mockClear();
        writeNativeBuiltinParameters.mockClear();
    });

    afterEach(() => {
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        clearHandlerRegistry();
        clearUndoHistory();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        vi.unstubAllGlobals();
    });

    it('sends an articulation picked in the rail to the engine the monitor is playing', async () => {
        render(<LevainPanel deviceId={DEVICE_ID} />);

        // Tremolo is articulation id 13 at patch index 2, so this also fails if the
        // engine id ever regresses to the positional index it used to be, and it is
        // not the default (sustain, id 0) — which the engine already holds from
        // registration and would therefore agree on for the wrong reason.
        openArticulations();
        await act(async () => clickArticulation('Tremolo'));

        const { port, posted } = fakePort();
        await prepareOfflineLevain({ deviceId: DEVICE_ID, port });

        expect(offlineValue(posted, 'current_articulation')).toBe(13);
        expect(lastLiveValue(setParam, 'current_articulation')).toBe(offlineValue(posted, 'current_articulation'));
        // The strip's other carrier. Natively carried, the worklet is gated
        // shut, so this is the write a musician actually hears.
        expect(lastNativeValue('current_articulation')).toBe(offlineValue(posted, 'current_articulation'));
    });

    it('keeps the panel readout on the articulation it sent', async () => {
        render(<LevainPanel deviceId={DEVICE_ID} />);

        openArticulations();
        await act(async () => clickArticulation('Tremolo'));

        // The readout is the display name resolved from the patch entry, not the
        // raw type. A fix that reached the engine by routing around the store
        // mutator would send 13 and leave this reading "Long".
        expect(levainStore.value?.[DEVICE_ID]?.currentArticulationDisplay).toBe('Tremolo');
        expect(screen.getByRole('combobox', { name: 'Selected patch articulation' })).toHaveValue('tremolo');
        expect(screen.getByRole('combobox', { name: 'Selected patch articulation' })).toHaveDisplayValue('Tremolo D1');
        expect(levainStore.value?.[DEVICE_ID]?.patch.currentArticulation).toBe('tremolo');
    });

    it('routes the inline choice to the engine and reconciles the detailed grid', async () => {
        render(<LevainPanel deviceId={DEVICE_ID} />);
        const selector = screen.getByRole('combobox', { name: 'Selected patch articulation' });
        expect(selector).toHaveValue('sustain');
        await act(async () => fireEvent.change(selector, { target: { value: 'tremolo' } }));
        expect(selector).toHaveValue('tremolo');
        expect(selector).toHaveDisplayValue('Tremolo D1');
        expect(lastLiveValue(setParam, 'current_articulation')).toBe(13);
        openArticulations();
        expect(screen.getByRole('button', { name: /Tremolo/ })).toHaveAttribute('aria-pressed', 'true');
    });

    it('does not send to a device the write boundary rejects', async () => {
        // Companion negative. Without it, "always call setParam" would satisfy the
        // spec above; Levain writes are gated on the device still being in the
        // project, so a panel left open across a device delete must not resurrect it.
        injectDependencies(levainBridge, {
            persistDeviceParam,
            resolveEligibleDeviceWriteTarget: () => ({ status: 'missing' as const }),
            autoLoadLevainSamples: mocks.autoLoadLevainSamples,
            setLoadedMicPositions: mocks.setLoadedMicPositions,
            writeNativeBuiltinParameters,
            sendNativeLiveMidiControl,
        });
        setNotificationEventBus({ emit: vi.fn(() => Promise.resolve()), on: vi.fn() });
        render(<LevainPanel deviceId={DEVICE_ID} />);

        openArticulations();
        await act(async () => clickArticulation('Tremolo'));

        expect(lastLiveValue(setParam, 'current_articulation')).toBeUndefined();
        expect(lastNativeValue('current_articulation')).toBeUndefined();
    });

    it('resends the mic mix to the engine when the instrument changes under it', async () => {
        // M-131. The store is replaced wholesale by the new instrument's defaults,
        // so the panel shows default mics while the engine keeps the previous
        // instrument's — an interior value, not an end, because a clamp at either
        // extreme would agree with the default for the wrong reason.
        render(<LevainPanel deviceId={DEVICE_ID} />);

        levainBridge().sendMicParamToEngine(DEVICE_ID, 0, 'volume', 0.31);
        flushFrames();
        flushAutomergeStorageWrites();
        expect(lastLiveValue(setParam, 'mic_0_volume')).toBe(0.31);

        const detail = screen.getByRole('region', { name: 'Selection detail' });
        fireEvent.click(screen.getByRole('button', { name: 'Browse instruments' }));
        await act(async () => fireEvent.click(screen.getByRole('button', { name: /^Cellos/ })));
        expect(screen.getByRole('region', { name: 'Selection detail' })).toBe(detail);
        expect(detail).toHaveTextContent('Cellos');
        expect(levainStore.value?.[DEVICE_ID]?.uiLevel).toBe(6);
        flushFrames();

        const { port, posted } = fakePort();
        await prepareOfflineLevain({ deviceId: DEVICE_ID, port });

        expect(offlineValue(posted, 'mic_0_volume')).toBe(0.8);
        expect(lastLiveValue(setParam, 'mic_0_volume')).toBe(offlineValue(posted, 'mic_0_volume'));
    });
});
