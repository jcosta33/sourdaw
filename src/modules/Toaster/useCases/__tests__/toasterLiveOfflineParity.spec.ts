import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type Logger } from '#/infra/logger/types';

const mocks = vi.hoisted(() => ({
    getToasterDeviceControls: vi.fn(),
    resolveEligibleDeviceWriteTarget: vi.fn(),
    getToasterControls: vi.fn(),
    getTrackStrip: vi.fn(),
    writeNativeBuiltinParameters: vi.fn(),
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    resolveEligibleDeviceWriteTarget: mocks.resolveEligibleDeviceWriteTarget,
}));

// `getTrackStrip` is how `setPadParamImmediate` reaches the live worklet. Stubbed
// to "no strip", which is the real state during an offline render: the store write
// still happens, which is the half this spec is about.
vi.mock('#/modules/AudioEngine/useCases', () => ({
    getToasterDeviceControls: mocks.getToasterDeviceControls,
    getTrackStrip: mocks.getTrackStrip,
    writeNativeBuiltinParameters: mocks.writeNativeBuiltinParameters,
}));

vi.mock('../getToasterControls', () => ({ getToasterControls: mocks.getToasterControls }));

import { fromToasterKitState, toToasterKitState } from '../../models/ToasterKitState';
import { registerToasterDevice, toasterStore } from '../../stores/toasterStore';
import { getToasterPresetDeviceState } from '../getToasterPresetDeviceState';
import { getToasterPresetKit } from '../getToasterPresetKit';
import { loadToasterKitPreset } from '../loadToasterKit';
import { prepareOfflineToaster } from '../prepareOfflineToaster';
import { projectToasterKitToNativePatch } from '../projectToasterKitToNativePatch';
import { setPadParamImmediate } from '../setPadParamImmediate';
import { TOASTER_ENGINE_MAP } from '../toasterEngineMap';
import { initToasterSubscribers } from '../toasterSubscriber';

const DEVICE_ID = 'toaster-1';

/**
 * The engine index each pad holds when nothing configures it — `ToasterEngine::new`
 * (`crates/daw-dsp/src/toaster/engine.rs`) read through the `engine_type` match
 * arms in `pad.rs`. Rendering this instead of the project's kit is the defect.
 */
const RUST_DEFAULT_ENGINE_INDEX_BY_PAD = [0, 1, 2, 2, 3, 12, 5, 5, 5, 6, 6, 9, 10, 11, 4, 4] as const;

type Message =
    { type: 'param'; name: string; value: number } | { type: 'padParam'; pad: number; name: string; value: number };

function makeRecordingPort(): { port: MessagePort; sent: Message[] } {
    const sent: Message[] = [];
    const port = {
        postMessage: (message: Message) => {
            sent.push(message);
        },
    } as unknown as MessagePort;
    return { port, sent };
}

/**
 * Capture what the live subscriber pushes, normalised into the same message shape
 * the offline path posts. `ToasterNode.setParam`/`setPadParam` are literally
 * `postMessage({ type: 'param' | 'padParam', … })`, so this is the live wire
 * traffic, not a re-encoding of it.
 */
function captureLiveMessages(): Message[] {
    const sent: Message[] = [];
    mocks.getToasterDeviceControls.mockReturnValue({
        setParam: (name: string, value: number) => {
            sent.push({ type: 'param', name, value });
        },
        setPadParam: (pad: number, name: string, value: number) => {
            sent.push({ type: 'padParam', pad, name, value });
        },
    });

    const handlers: Array<(payload: { deviceId: string; deviceType: string }) => void> = [];
    const eventBus = {
        on: (_event: string, handler: (payload: { deviceId: string; deviceType: string }) => void) => {
            handlers.push(handler);
            return () => {};
        },
    };
    const logger = { info: vi.fn() } as unknown as Logger;
    initToasterSubscribers({ eventBus, logger });
    handlers[0]?.({ deviceId: DEVICE_ID, deviceType: 'toaster' });

    return sent;
}

function padValue(sent: Message[], pad: number, name: string): number | undefined {
    for (const message of sent) {
        if (message.type === 'padParam' && message.pad === pad && message.name === name) {
            return message.value;
        }
    }
    return undefined;
}

describe('Toaster live/offline parity', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        toasterStore.set({});
        mocks.resolveEligibleDeviceWriteTarget.mockReturnValue({
            status: 'eligible',
            trackId: 'track-1',
            deviceId: DEVICE_ID,
        });
        mocks.getToasterControls.mockReturnValue(undefined);
    });

    afterEach(() => {
        toasterStore.set({});
    });

    /**
     * AC-003: the fixture reaches its non-default configuration through the real
     * live use case the UI calls, not by seeding the store.
     *
     * This matters more than it looks. An earlier attempt at this fix seeded
     * `toasterStore` directly and produced a green mutation score against a state
     * production could not reach — at the time nothing created a store record at
     * all, so every assertion pinned an unreachable branch while reading as proof.
     * Driving `registerToasterDevice` + `setPadParamImmediate` means the state under
     * test is the state a user editing pads actually produces.
     */
    function editPadsThroughTheLiveUseCase(): void {
        registerToasterDevice(DEVICE_ID);
        // Values chosen to differ from `Pad::new`'s defaults (volume 0.8, tune 0,
        // decay 0.5, tone 0.5, drive 0, sends 0) so rendering an unconfigured
        // engine cannot satisfy them. Do not tidy these towards the defaults.
        setPadParamImmediate({ deviceId: DEVICE_ID, padIndex: 1, key: 'volume', value: 0.42 });
        setPadParamImmediate({ deviceId: DEVICE_ID, padIndex: 1, key: 'tune', value: -7 });
        setPadParamImmediate({ deviceId: DEVICE_ID, padIndex: 1, key: 'decay', value: 0.13 });
        setPadParamImmediate({ deviceId: DEVICE_ID, padIndex: 1, key: 'drive', value: 6.5 });
        setPadParamImmediate({ deviceId: DEVICE_ID, padIndex: 1, key: 'sendReverb', value: 0.77 });
    }

    it('posts the pad edits a user made through the panel, not the engine defaults', () => {
        editPadsThroughTheLiveUseCase();
        const { port, sent } = makeRecordingPort();

        prepareOfflineToaster({ deviceId: DEVICE_ID, port });

        expect(padValue(sent, 1, 'volume')).toBe(0.42);
        expect(padValue(sent, 1, 'tune')).toBe(-7);
        expect(padValue(sent, 1, 'decay')).toBe(0.13);
        expect(padValue(sent, 1, 'drive')).toBe(6.5);
        expect(padValue(sent, 1, 'send_reverb')).toBe(0.77);
    });

    it('posts an engine type that is not the one the engine would pick for itself', () => {
        registerToasterDevice(DEVICE_ID);
        const { port, sent } = makeRecordingPort();

        prepareOfflineToaster({ deviceId: DEVICE_ID, port });

        // engine_type selects the synthesis model, so it is the strongest
        // discriminator: the application kit is the 808/909 circuit-faithful set
        // and the engine constructs itself with the generic voices.
        expect(padValue(sent, 0, 'engine_type')).toBe(TOASTER_ENGINE_MAP['kick-808']);
        expect(padValue(sent, 0, 'engine_type')).not.toBe(RUST_DEFAULT_ENGINE_INDEX_BY_PAD[0]);
        expect(padValue(sent, 1, 'engine_type')).toBe(TOASTER_ENGINE_MAP['snare-808']);
        expect(padValue(sent, 1, 'engine_type')).not.toBe(RUST_DEFAULT_ENGINE_INDEX_BY_PAD[1]);
        expect(sent).toContainEqual({ type: 'param', name: 'voice_calibration', value: 0 });
    });

    it('projects persisted kit state when the transient session store is empty', () => {
        const kit = getToasterPresetKit('fm-metallic');
        if (kit === null) {
            throw new Error('expected the FM preset fixture');
        }
        const deviceState = toToasterKitState(kit);
        const { port, sent } = makeRecordingPort();

        prepareOfflineToaster({ deviceId: DEVICE_ID, deviceState, port });

        expect(padValue(sent, 0, 'engine_type')).toBe(36);
        expect(padValue(sent, 1, 'engine_type')).toBe(TOASTER_ENGINE_MAP['fm-perc']);
        expect(padValue(sent, 1, 'mod_ratio')).toBe(2.3);
        expect(padValue(sent, 1, 'mod_amount')).toBe(3);
        expect(padValue(sent, 1, 'feedback')).toBe(0.2);
        expect(sent).toContainEqual({ type: 'param', name: 'master_gain', value: kit.masterGain });
        expect(sent).toContainEqual({ type: 'param', name: 'voice_calibration', value: 1 });
        expect(sent).toContainEqual({ type: 'param', name: 'circuit_crunch', value: 1 });
    });

    it.each([0, 1] as const)('re-saves and exports a nonzero pad drive with Crunch mode %i', (enabled) => {
        const kit = getToasterPresetKit('trap-heavy');
        if (kit === null) {
            throw new Error('expected the Trap Dough preset fixture');
        }
        if (enabled === 0) {
            delete kit.circuitCrunch;
        }

        const saved = toToasterKitState(kit);
        const resaved = toToasterKitState(fromToasterKitState(saved));
        expect(resaved).toEqual(saved);
        const { port, sent } = makeRecordingPort();
        prepareOfflineToaster({ deviceId: DEVICE_ID, deviceState: resaved, port });

        expect(sent).toContainEqual({ type: 'param', name: 'circuit_crunch', value: enabled });
        expect(padValue(sent, 0, 'drive')).toBe(2);
        expect(padValue(sent, 0, 'engine_type')).toBe(TOASTER_ENGINE_MAP['kick-808']);
    });

    /**
     * The property the owner actually cares about: an export sounds like the
     * session. Stronger than either side being individually correct, because it
     * fails if the two ever diverge for any reason — a field added to one
     * projection caller, a filter applied on one side only, an ordering change.
     */
    it('posts exactly what the live subscriber posts, for the same device', () => {
        editPadsThroughTheLiveUseCase();

        const live = captureLiveMessages();
        const { port, sent: offline } = makeRecordingPort();
        prepareOfflineToaster({ deviceId: DEVICE_ID, port });

        expect(offline).toEqual(live);
        // Guard against the assertion passing because both are empty.
        expect(offline.length).toBeGreaterThan(16 * 10);
    });

    it('keeps Metallic Grain voicing and gain identical across preset load, reload, and export', () => {
        const kit = getToasterPresetKit('fm-metallic');
        if (kit === null) {
            throw new Error('expected the FM preset fixture');
        }
        registerToasterDevice(DEVICE_ID);

        const initial: Message[] = [];
        mocks.getToasterControls.mockReturnValue({
            setParam: (name: string, value: number) => initial.push({ type: 'param', name, value }),
            setPadParam: (pad: number, name: string, value: number) =>
                initial.push({ type: 'padParam', pad, name, value }),
        });
        loadToasterKitPreset(DEVICE_ID, kit);

        const reloaded = captureLiveMessages();
        const deviceState = toToasterKitState(kit);
        toasterStore.set({});
        const { port, sent: offline } = makeRecordingPort();
        prepareOfflineToaster({ deviceId: DEVICE_ID, deviceState, port });

        expect(reloaded).toEqual(initial);
        expect(offline).toEqual(initial);
        expect(initial).toContainEqual({ type: 'param', name: 'master_gain', value: 0.39 });
        expect(projectToasterKitToNativePatch({ deviceState }).master_gain).toBe(0.39);
        expect(initial).toContainEqual({ type: 'param', name: 'circuit_crunch', value: 1 });
        expect(padValue(initial, 0, 'engine_type')).toBe(36);
        expect(padValue(initial, 1, 'mod_ratio')).toBe(2.3);
        expect(padValue(initial, 1, 'mod_amount')).toBe(3);
        expect(padValue(initial, 1, 'feedback')).toBe(0.2);
    });

    it('posts the same factory cymbal settings on live reload and persisted offline preparation', () => {
        const deviceState = getToasterPresetDeviceState('init');
        const kit = getToasterPresetKit('init');
        if (kit === null) {
            throw new Error('expected the Blank Flour preset');
        }
        registerToasterDevice(DEVICE_ID, kit);
        const live = captureLiveMessages();

        toasterStore.set({});
        const { port, sent: offline } = makeRecordingPort();
        prepareOfflineToaster({ deviceId: DEVICE_ID, deviceState, port });
        expect(offline).toEqual(live);
        for (const [pad, articulation] of [
            [9, 2],
            [10, 1],
        ] as const) {
            expect(padValue(offline, pad, 'engine_type')).toBe(TOASTER_ENGINE_MAP.cymbal);
            expect(padValue(offline, pad, 'cymbal_articulation')).toBe(articulation);
            const typeIndex = offline.findIndex(
                (message) => message.type === 'padParam' && message.pad === pad && message.name === 'engine_type'
            );
            const articulationIndex = offline.findIndex(
                (message) =>
                    message.type === 'padParam' && message.pad === pad && message.name === 'cymbal_articulation'
            );
            expect(articulationIndex).toBeGreaterThan(typeIndex);
        }
    });

    it('uses the stored modal model on reload, offline construction and native writes, including a switch to a legacy kit', () => {
        const kit = getToasterPresetKit('world-perc');
        if (kit === null) {
            throw new Error('expected the World Grain kit');
        }
        const named = toToasterKitState(kit);
        delete kit.modalVoicing;
        const legacy = toToasterKitState(kit);
        const cases = [
            { deviceState: named, engineIds: [7, 29, 29, 30, 31] },
            { deviceState: legacy, engineIds: [7, 7, 7, 7, 7] },
        ];

        registerToasterDevice(DEVICE_ID);
        const sent: Message[] = [];
        mocks.getToasterControls.mockReturnValue({
            setParam: (name: string, value: number) => sent.push({ type: 'param', name, value }),
            setPadParam: (pad: number, name: string, value: number) =>
                sent.push({ type: 'padParam', pad, name, value }),
        });

        for (const { deviceState, engineIds } of cases) {
            sent.length = 0;
            loadToasterKitPreset(DEVICE_ID, fromToasterKitState(deviceState));
            const reloaded = captureLiveMessages();
            const { port, sent: offline } = makeRecordingPort();
            prepareOfflineToaster({ deviceId: DEVICE_ID, deviceState, port });
            const nativePatch = projectToasterKitToNativePatch({ deviceState });

            expect(reloaded).toEqual(sent);
            expect(offline).toEqual(sent);
            expect(engineIds.map((_, index) => padValue(sent, index, 'engine_type'))).toEqual(engineIds);
            expect(engineIds.map((_, index) => nativePatch[`pad${index}_engine_type`])).toEqual(engineIds);
            expect(mocks.writeNativeBuiltinParameters).toHaveBeenLastCalledWith('track-1', DEVICE_ID, nativePatch);
        }
    });

    it('replays and resets percussion shaping and calibration independently across live, offline and native', () => {
        const kit = getToasterPresetKit('trap-heavy');
        if (!kit) {
            throw new Error('expected the Trap Dough factory kit');
        }
        const authored = toToasterKitState(kit);
        delete kit.percussionShaping;
        const calibrationOnly = toToasterKitState(kit);
        kit.percussionShaping = true;
        delete kit.voiceCalibration;
        const shapingOnly = toToasterKitState(kit);
        delete kit.percussionShaping;
        const legacy = toToasterKitState(kit);
        registerToasterDevice(DEVICE_ID);

        const live: Message[] = [];
        mocks.getToasterControls.mockReturnValue({
            setParam: (name: string, value: number) => live.push({ type: 'param', name, value }),
            setPadParam: (pad: number, name: string, value: number) =>
                live.push({ type: 'padParam', pad, name, value }),
        });

        for (const [deviceState, calibration, shaping] of [
            [authored, 1, 1],
            [calibrationOnly, 1, 0],
            [shapingOnly, 0, 1],
            [legacy, 0, 0],
        ] as const) {
            live.length = 0;
            const restored = fromToasterKitState(deviceState);
            expect(toToasterKitState(restored)).toEqual(deviceState);
            loadToasterKitPreset(DEVICE_ID, restored);
            const { port, sent } = makeRecordingPort();
            prepareOfflineToaster({ deviceId: DEVICE_ID, deviceState, port });
            const patch = projectToasterKitToNativePatch({ deviceState });

            expect(live).toContainEqual({ type: 'param', name: 'circuit_crunch', value: 1 });
            expect(live).toContainEqual({ type: 'param', name: 'voice_calibration', value: calibration });
            expect(live).toContainEqual({ type: 'param', name: 'percussion_shaping', value: shaping });
            expect(padValue(live, 5, 'engine_type')).toBe(TOASTER_ENGINE_MAP['fm-perc']);
            expect(padValue(live, 5, 'tone')).toBe(1);
            expect(padValue(live, 5, 'mod_amount')).toBe(3);
            expect(padValue(sent, 5, 'mod_amount')).toBe(3);
            expect(patch.pad5_mod_amount).toBe(3);
            expect(patch.voice_calibration).toBe(calibration);
            expect(patch.percussion_shaping).toBe(shaping);
            expect(mocks.writeNativeBuiltinParameters).toHaveBeenLastCalledWith('track-1', DEVICE_ID, patch);
            expect(captureLiveMessages()).toEqual(live);
            expect(sent).toEqual(live);
        }
    });

    it('replays the saved tuning mode and clears it on a legacy kit replacement', () => {
        const kit = getToasterPresetKit('dnb-roller');
        if (!kit) {
            throw new Error('expected the DnB Roller factory kit');
        }
        const authoredState = toToasterKitState(kit);
        const oldState = { version: 1, data: { kit: { pads: [{ engineType: 'kick-808', tune: -5 }] } } };
        registerToasterDevice(DEVICE_ID);
        const live: Message[] = [];
        mocks.getToasterControls.mockReturnValue({
            setParam: (name: string, value: number) => live.push({ type: 'param', name, value }),
            setPadParam: (pad: number, name: string, value: number) =>
                live.push({ type: 'padParam', pad, name, value }),
        });

        for (const [deviceState, mode] of [
            [authoredState, 1],
            [oldState, 0],
        ] as const) {
            live.length = 0;
            loadToasterKitPreset(DEVICE_ID, fromToasterKitState(deviceState));
            const { port, sent } = makeRecordingPort();
            prepareOfflineToaster({ deviceId: DEVICE_ID, deviceState, port });
            expect(padValue(live, 0, 'tune')).toBe(-5);
            expect(padValue(live, 0, 'resonator_tuning')).toBe(mode);
            expect(sent).toEqual(live);
            expect(captureLiveMessages()).toEqual(live);
        }
    });

    it('writes one articulation per 909 pad after its engine selection, even when the saved control is absent', () => {
        const live: Message[] = [];
        registerToasterDevice(DEVICE_ID);
        mocks.getToasterControls.mockReturnValue({
            setParam: (name: string, value: number) => live.push({ type: 'param', name, value }),
            setPadParam: (pad: number, name: string, value: number) =>
                live.push({ type: 'padParam', pad, name, value }),
        });

        const cases = [
            { engineType: 'hihat-open', engineId: 16, engineParams: {}, open: 1 },
            { engineType: 'hihat-909', engineId: 17, engineParams: {}, open: 0 },
            { engineType: 'hihat-909', engineId: 17, engineParams: { open: 1 }, open: 1 },
            { engineType: 'hihat-909', engineId: 17, engineParams: { open: 0 }, open: 0 },
            { engineType: 'hihat-909', engineId: 17, open: 0 },
            { engineType: 'hihat-open', engineId: 16, engineParams: {}, open: 1 },
        ] as const;

        for (const entry of cases) {
            const { engineType, engineId, open } = entry;
            const hat = 'engineParams' in entry ? { engineType, engineParams: entry.engineParams } : { engineType };
            const deviceState = { version: 1, data: { kit: { pads: [null, null, hat, hat] } } };
            live.length = 0;
            loadToasterKitPreset(DEVICE_ID, fromToasterKitState(deviceState));

            expect(captureLiveMessages()).toEqual(live);
            const { port, sent } = makeRecordingPort();
            prepareOfflineToaster({ deviceId: DEVICE_ID, deviceState, port });
            expect(sent).toEqual(live);

            const nativePatch = projectToasterKitToNativePatch({ deviceState });
            expect(mocks.writeNativeBuiltinParameters).toHaveBeenLastCalledWith('track-1', DEVICE_ID, nativePatch);

            for (const pad of [2, 3]) {
                expect(
                    live.filter(
                        (message) =>
                            message.type === 'padParam' &&
                            message.pad === pad &&
                            (message.name === 'engine_type' || message.name === 'open')
                    )
                ).toEqual([
                    { type: 'padParam', pad, name: 'engine_type', value: engineId },
                    { type: 'padParam', pad, name: 'open', value: open },
                ]);
                expect(nativePatch[`pad${pad}_engine_type`]).toBe(engineId);
                expect(nativePatch[`pad${pad}_open`]).toBe(open);
            }
        }
    });

    it('sends the Rye 909 voices after switching kits, rebuilding the node and preparing export', () => {
        const classic = getToasterPresetKit('808-classic');
        const rye = getToasterPresetKit('909-punchy');
        if (!classic || !rye) {
            throw new Error('Expected the 808 and 909 factory kits');
        }
        registerToasterDevice(DEVICE_ID);

        const sent: Message[] = [];
        mocks.getToasterControls.mockReturnValue({
            setParam: (name: string, value: number) => sent.push({ type: 'param', name, value }),
            setPadParam: (pad: number, name: string, value: number) =>
                sent.push({ type: 'padParam', pad, name, value }),
        });
        loadToasterKitPreset(DEVICE_ID, classic);
        const classicMessages = sent.splice(0);
        loadToasterKitPreset(DEVICE_ID, rye);
        const ryeMessages = sent.splice(0);
        const loadedKit = toasterStore.value?.[DEVICE_ID]?.kit;
        expect(loadedKit).toEqual(rye);

        const voices = ryeMessages.filter(
            (message) =>
                message.type === 'padParam' &&
                message.pad >= 2 &&
                message.pad <= 4 &&
                ['engine_type', 'choke_group', 'open', 'cymbal_source'].includes(message.name)
        );
        expect(voices).toEqual([
            { type: 'padParam', pad: 2, name: 'engine_type', value: 17 },
            { type: 'padParam', pad: 2, name: 'choke_group', value: 1 },
            { type: 'padParam', pad: 2, name: 'open', value: 0 },
            { type: 'padParam', pad: 2, name: 'cymbal_source', value: 1 },
            { type: 'padParam', pad: 3, name: 'engine_type', value: 17 },
            { type: 'padParam', pad: 3, name: 'choke_group', value: 1 },
            { type: 'padParam', pad: 3, name: 'open', value: 1 },
            { type: 'padParam', pad: 3, name: 'cymbal_source', value: 1 },
            { type: 'padParam', pad: 4, name: 'engine_type', value: 19 },
            { type: 'padParam', pad: 4, name: 'choke_group', value: 0 },
        ]);
        expect(mocks.writeNativeBuiltinParameters).toHaveBeenLastCalledWith(
            'track-1',
            DEVICE_ID,
            expect.objectContaining({
                pad2_engine_type: 17,
                pad2_open: 0,
                pad2_cymbal_source: 1,
                pad3_engine_type: 17,
                pad3_open: 1,
                pad3_cymbal_source: 1,
                pad4_engine_type: 19,
            })
        );
        expect(captureLiveMessages()).toEqual(ryeMessages);

        // Export must use the saved Rye kit while the live session plays another kit.
        const deviceState = toToasterKitState(rye);
        loadToasterKitPreset(DEVICE_ID, classic);
        expect(sent).toEqual(classicMessages);
        expect(padValue(sent, 2, 'engine_type')).toBe(16);
        expect(padValue(sent, 3, 'open')).toBe(1);
        expect(padValue(sent, 4, 'engine_type')).toBe(18);
        const { port, sent: offline } = makeRecordingPort();
        prepareOfflineToaster({ deviceId: DEVICE_ID, deviceState, port });
        expect(offline).toEqual(ryeMessages);
    });

    it('projects the application default kit when no persisted or transient state exists', () => {
        const live = captureLiveMessages();
        toasterStore.set({});
        const { port, sent: offline } = makeRecordingPort();

        prepareOfflineToaster({ deviceId: 'never-registered', port });

        expect(offline).toEqual(live);
        expect(offline).toContainEqual({ type: 'param', name: 'circuit_crunch', value: 0 });
        expect(padValue(offline, 0, 'engine_type')).toBe(TOASTER_ENGINE_MAP['kick-808']);
        expect(offline.length).toBeGreaterThan(16 * 10);
    });

    it('never posts a non-finite value, matching the guard ToasterNode applies live', () => {
        registerToasterDevice(DEVICE_ID);
        setPadParamImmediate({ deviceId: DEVICE_ID, padIndex: 0, key: 'decay', value: Number.NaN });
        const { port, sent } = makeRecordingPort();

        prepareOfflineToaster({ deviceId: DEVICE_ID, port });

        expect(sent.every((message) => Number.isFinite(message.value))).toBe(true);
        expect(padValue(sent, 0, 'decay')).toBeUndefined();
        // One bad field drops that field only.
        expect(padValue(sent, 0, 'engine_type')).toBe(TOASTER_ENGINE_MAP['kick-808']);
    });
});
