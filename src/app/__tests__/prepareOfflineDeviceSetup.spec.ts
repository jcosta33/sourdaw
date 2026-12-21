import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type Device } from '#/modules/Arrangement/stores';
import { createTrack, getTrackStoreState } from '#/modules/Arrangement/useCases';
import { prepareOfflineBacteria } from '#/modules/Bacteria/useCases';
import { prepareCrumbsEngine } from '#/modules/Crumbs/useCases';
import {
    createGrandBouleStore,
    createDefaultGrandBouleState,
    resetGrandBouleStores,
} from '#/modules/GrandBoule/stores';
import { prepareOfflineGrandBoule } from '#/modules/GrandBoule/useCases';
import { DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, grinderNeuralLibraryStore } from '#/modules/Grinder/stores';
import { prepareOfflineLevain } from '#/modules/Levain/useCases';
import { defaultToasterState, toasterStore } from '#/modules/Toaster/stores';
import { prepareOfflineToaster } from '#/modules/Toaster/useCases';
import { NATIVE_DSP_DEVICE_TYPES } from '#/utils/nativeDspDeviceTypes';

import { prepareOfflineDeviceSetup, captureOfflineDeviceSetup } from '../prepareOfflineDeviceSetup';

// Only the project read is faked. The Proof use case under test, its chain-order
// decode and the worklet message it posts are all real — the point of this spec
// is that the order the *project* holds is the order that reaches the engine,
// so nothing between the two may be stubbed.
vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/useCases')>();
    return { ...actual, getTrackStoreState: vi.fn() };
});

// Levain's offline setup fetches sample manifests; this spec never exercises it.
vi.mock('#/modules/Levain/useCases', () => ({
    prepareOfflineLevain: vi.fn(() => Promise.resolve()),
    captureOfflineLevain: vi.fn(() => {
        throw new Error('this fixture does not capture Levain state');
    }),
    getLevainArticulationId: vi.fn(),
}));

// Crumbs' offline setup reads a sample off disk over the native bridge and
// decodes it; likewise never exercised here.
vi.mock('#/modules/Crumbs/useCases', () => ({
    prepareCrumbsEngine: vi.fn(() => Promise.resolve('ready')),
    captureCrumbsEngine: vi.fn(() => {
        throw new Error('this fixture does not capture Crumbs state');
    }),
    markCrumbsEngineAttached: vi.fn(),
}));
vi.mock('#/modules/GrandBoule/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/GrandBoule/useCases')>();
    return { ...actual, prepareOfflineGrandBoule: vi.fn(actual.prepareOfflineGrandBoule) };
});
// Keep owner capture and projection real while observing the table's argument shape.
vi.mock('#/modules/Toaster/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Toaster/useCases')>();
    return { ...actual, prepareOfflineToaster: vi.fn(actual.prepareOfflineToaster) };
});
vi.mock('#/modules/Bacteria/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Bacteria/useCases')>();
    return { ...actual, prepareOfflineBacteria: vi.fn(actual.prepareOfflineBacteria) };
});

type ReorderMessage = { type: string; order: number[] };
type PortSpy = ReturnType<typeof vi.fn<(message: unknown) => void>>;

function makePort(): { port: MessagePort; postMessage: PortSpy } {
    const postMessage = vi.fn<(message: unknown) => void>();
    const port = { postMessage } as unknown as MessagePort;
    return { port, postMessage };
}

function projectWithProofChainOrder(order: readonly number[]): void {
    const parameterValues: Record<string, number> = { lim_ceiling: -0.8 };
    for (const [index, moduleId] of order.entries()) {
        parameterValues[`chain_order_${index}`] = moduleId;
    }

    const track = {
        ...createTrack({ name: 'Master', kind: 'audio' }),
        devices: [{ id: 'proof-1', name: 'Proof Mastering', type: 'proof', bypassed: false, parameterValues }],
    };

    vi.mocked(getTrackStoreState).mockReturnValue({ tracks: [track], selectedTrackId: null });
}

function reorderMessages(postMessage: PortSpy): ReorderMessage[] {
    const messages: ReorderMessage[] = [];
    for (const [message] of postMessage.mock.calls) {
        if (typeof message !== 'object' || message === null) {
            continue;
        }
        if (!('type' in message) || !('order' in message)) {
            continue;
        }
        const { type, order } = message;
        if (typeof type === 'string' && Array.isArray(order)) {
            messages.push({ type, order: order.map(Number) });
        }
    }
    return messages;
}

describe('prepareOfflineDeviceSetup — Proof chain order', () => {
    beforeEach(() => {
        vi.mocked(getTrackStoreState).mockReset();
    });

    // The order lives in `parameterValues` as `chain_order_N`, which the Proof
    // worklet ignores: only a `reorder` message moves its modules. The offline
    // path replayed the params and never sent the message, so every export
    // rendered the default EQ → Dynamics → Imager → Exciter → Limiter regardless
    // of what the project said.
    it('delivers captured Proof order after the project reuses the device identity', async () => {
        projectWithProofChainOrder([4, 3, 0, 2, 1]);
        const device = getTrackStoreState()!.tracks[0]!.devices[0]!;
        const captured = captureOfflineDeviceSetup(device);
        projectWithProofChainOrder([0, 1, 2, 4, 3]);
        const { port, postMessage } = makePort();
        await prepareOfflineDeviceSetup({ deviceId: device.id, deviceType: device.type, captured, port });
        expect(reorderMessages(postMessage)).toEqual([{ type: 'reorder', order: [4, 3, 0, 2, 1] }]);
    });

    it('delivers the order the project holds, not the engine default', async () => {
        // Exciter moved after the limiter — saturating past the ceiling instead of
        // into it. Differs from the default [0,1,2,3,4] only in the last two slots,
        // so an implementation that posts the default fails here.
        projectWithProofChainOrder([0, 1, 2, 4, 3]);
        const { port, postMessage } = makePort();

        await prepareOfflineDeviceSetup({ deviceId: 'proof-1', deviceType: 'proof', port });

        expect(reorderMessages(postMessage)).toEqual([{ type: 'reorder', order: [0, 1, 2, 4, 3] }]);
    });

    it('carries a fully permuted order through unchanged', async () => {
        projectWithProofChainOrder([4, 3, 0, 2, 1]);
        const { port, postMessage } = makePort();

        await prepareOfflineDeviceSetup({ deviceId: 'proof-1', deviceType: 'proof', port });

        expect(reorderMessages(postMessage)).toEqual([{ type: 'reorder', order: [4, 3, 0, 2, 1] }]);
    });

    // A project saved before the order was persisted, or one whose keys are
    // corrupt, has nothing to say about order. The engine constructs itself in the
    // default order already, so the honest move is to leave it alone rather than
    // assert a default the project never chose.
    it('sends nothing when the project holds no usable order', async () => {
        projectWithProofChainOrder([0, 0, 2, 3, 4]);
        const { port, postMessage } = makePort();

        await prepareOfflineDeviceSetup({ deviceId: 'proof-1', deviceType: 'proof', port });

        expect(reorderMessages(postMessage)).toEqual([]);
    });

    it('sends nothing for a device id the project does not carry', async () => {
        projectWithProofChainOrder([0, 1, 2, 4, 3]);
        const { port, postMessage } = makePort();

        await prepareOfflineDeviceSetup({ deviceId: 'proof-absent', deviceType: 'proof', port });

        expect(reorderMessages(postMessage)).toEqual([]);
    });
});

describe('prepareOfflineDeviceSetup — hydration table routing', () => {
    beforeEach(() => {
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
        vi.mocked(getTrackStoreState).mockReset();
        vi.mocked(getTrackStoreState).mockReturnValue({ tracks: [], selectedTrackId: null });
        vi.mocked(prepareOfflineLevain).mockClear();
        vi.mocked(prepareCrumbsEngine).mockReset().mockResolvedValue('ready');
        vi.mocked(prepareOfflineToaster).mockClear();
        vi.mocked(prepareOfflineGrandBoule).mockClear();
        vi.mocked(prepareOfflineBacteria).mockClear();
    });

    afterEach(() => {
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
    });

    it('routes levain to its own hydration, forwarding the abort signal it needs to cancel a fetch', async () => {
        const { port } = makePort();
        const controller = new AbortController();

        await prepareOfflineDeviceSetup({
            deviceId: 'levain-1',
            deviceType: 'levain',
            port,
            signal: controller.signal,
        });

        expect(prepareOfflineLevain).toHaveBeenCalledExactlyOnceWith({
            deviceId: 'levain-1',
            port,
            signal: controller.signal,
        });
    });

    // Crumbs is the third hydrating entry. A `CrumbsInstance` is built with an
    // empty sample pool and `note_on` returns before allocating a voice when
    // there is no active sample, so `null` here would have rendered every
    // Crumbs track as digital silence with every parameter faithfully replayed.
    // It takes the signal because it reads a file and decodes it.
    it('routes crumbs to its own hydration, forwarding the abort signal its decode needs', async () => {
        const { port } = makePort();
        const controller = new AbortController();

        await prepareOfflineDeviceSetup({
            deviceId: 'crumbs-1',
            deviceType: 'builtin-crumbs',
            port,
            signal: controller.signal,
        });

        expect(prepareCrumbsEngine).toHaveBeenCalledExactlyOnceWith({
            deviceId: 'crumbs-1',
            port,
            signal: controller.signal,
        });
    });

    it('rejects an offline graph whose Crumbs sample cannot commit', async () => {
        const { port } = makePort();
        vi.mocked(prepareCrumbsEngine).mockResolvedValueOnce('failed');

        await expect(
            prepareOfflineDeviceSetup({ deviceId: 'crumbs-1', deviceType: 'builtin-crumbs', port })
        ).rejects.toThrow('Crumbs content preparation failed for crumbs-1');
    });

    // Nine of the twelve native types are an explicit `null` in the table. That is
    // a recorded decision — their whole state arrives as `parameterValues` — so the
    // observable contract is that they post nothing at all, not that they happen to
    // have no branch.
    const HYDRATING_TYPES = [
        'levain',
        'proof',
        'toaster',
        'builtin-crumbs',
        'grand-boule',
        'bacteria',
        'grinder',
    ] as const;
    const NON_HYDRATING_TYPES = NATIVE_DSP_DEVICE_TYPES.filter(
        (type) => !HYDRATING_TYPES.some((hydrating) => hydrating === type)
    );

    it.each(NON_HYDRATING_TYPES)('posts nothing at the port for %s', async (deviceType) => {
        const { port, postMessage } = makePort();

        await prepareOfflineDeviceSetup({ deviceId: `${deviceType}-1`, deviceType, port });

        expect(postMessage).not.toHaveBeenCalled();
        expect(prepareOfflineLevain).not.toHaveBeenCalled();
        expect(prepareCrumbsEngine).not.toHaveBeenCalled();
    });

    it('covers every native device type, so a new one cannot arrive untested', () => {
        // Guards the split above: if a device moves off `null`, this count changes
        // and whoever moved it has to say so here. Crumbs arrived hydrating
        // rather than `null`, taking the table from 11 rows to 12; Toaster then
        // moved off `null`, taking the non-hydrating count from 9 to 8. Crust
        // then arrived as a native device with nothing to hydrate — every
        // control it owns is a `parameterValue` — taking the table to 13 rows
        // and the non-hydrating count to 9. Bacteria then moved off `null` for
        // its modulation-routing table, taking the non-hydrating count to 7
        // (and 8 after transient-shaper). Grinder now moves off `null` to load
        // imported `.nam` neural models offline, taking the non-hydrating count to 7.
        expect(NON_HYDRATING_TYPES).toHaveLength(7);
        expect(NATIVE_DSP_DEVICE_TYPES).toHaveLength(14);
    });

    it('fails fast when a Grinder device references an imported NAM model that is unavailable', async () => {
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [] });
        const device: Device = {
            id: 'grinder-missing',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 1, neuralCustomModelDigest0: 0x1234 },
        };
        const captured = captureOfflineDeviceSetup(device);
        const { port } = makePort();

        await expect(
            prepareOfflineDeviceSetup({
                deviceId: device.id,
                deviceType: device.type,
                captured,
                port,
                applyPatch: vi.fn(),
            })
        ).rejects.toThrow(/Imported Grinder NAM content is unavailable/);
    });

    it('hydrates and fails fast from snapshotted parameterValues on uncaptured offline paths even when live trackStore diverged', async () => {
        const model = {
            architecture: 'Linear' as const,
            version: '0.5.4',
            sampleRate: 48_000,
            config: { receptive_field: 2, bias: false },
            weights: [0.25, -0.5],
        };
        const digest = '0102-0304-0506-0708';
        const importedParams = {
            neuralModelMode: 1,
            neuralCustomTier: 0,
            neuralCustomInputDrive: 1,
            neuralCustomAsymmetry: 0,
            neuralCustomOutputTrim: 1,
            neuralCustomContourMix: 0.2,
            neuralCustomLstmBias: 0,
            neuralCustomConvWeight0_0: 0.1,
            neuralCustomConvWeight0_1: 0.2,
            neuralCustomConvWeight0_2: 0.3,
            neuralCustomModelDigest0: 0x0102,
            neuralCustomModelDigest1: 0x0304,
            neuralCustomModelDigest2: 0x0506,
            neuralCustomModelDigest3: 0x0708,
        };
        // Live trackStore has reverted/removed the Grinder device; uncaptured offline render still has parameterValues.
        vi.mocked(getTrackStoreState).mockReturnValue({
            tracks: [
                {
                    ...createTrack({ name: 'Guitar', kind: 'audio' }),
                    devices: [
                        {
                            id: 'grinder-uncaptured',
                            name: 'Grinder',
                            type: 'grinder',
                            bypassed: false,
                            parameterValues: { neuralModelMode: 0, neuralModelSlot: 1 },
                        },
                    ],
                },
            ],
            selectedTrackId: null,
        });
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [
                {
                    id: 'imported-uncaptured',
                    source: 'imported',
                    name: 'Test Amp',
                    family: 'NAM import',
                    placement: 'amp-capture',
                    description: 'Test',
                    importedAt: 1,
                    sourceFileName: 'test.nam',
                    sourceFileText: null,
                    profile: {
                        derivedFrom: 'nam',
                        sourceArchitecture: 'Linear',
                        sourceSampleRate: 48_000,
                        sourceWeightCount: 2,
                        preferredTier: 'standard',
                        inputDrive: 1,
                        asymmetry: 0,
                        outputTrim: 1,
                        contourMix: 0.2,
                        recurrentBias: 0,
                        convWeights: [[0.1, 0.2, 0.3]],
                        model,
                        modelDigest: digest,
                    },
                },
            ],
        });
        const applyPatch = vi.fn();
        const { port } = makePort();

        await prepareOfflineDeviceSetup({
            deviceId: 'grinder-uncaptured',
            deviceType: 'grinder',
            parameterValues: importedParams,
            port,
            applyPatch,
        });

        expect(applyPatch).toHaveBeenCalledTimes(1);
        expect(applyPatch).toHaveBeenCalledWith(
            expect.objectContaining({
                neuralModelMode: 'imported',
                modelJson: expect.any(String),
            })
        );

        // When library is missing the entry, uncaptured render with snapshotted parameterValues still fails fast.
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [] });
        await expect(
            prepareOfflineDeviceSetup({
                deviceId: 'grinder-uncaptured',
                deviceType: 'grinder',
                parameterValues: importedParams,
                port,
                applyPatch: vi.fn(),
            })
        ).rejects.toThrow(/Imported Grinder NAM content is unavailable/);
    });

    it('hydrates an offline Grinder NAM model through applyPatch and ignores builtin mode', async () => {
        const model = {
            architecture: 'Linear' as const,
            version: '0.5.4',
            sampleRate: 48_000,
            config: { receptive_field: 2, bias: false },
            weights: [0.25, -0.5],
        };
        const digest = '0102-0304-0506-0708';
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [
                {
                    id: 'imported-test',
                    source: 'imported',
                    name: 'Test Amp',
                    family: 'NAM import',
                    placement: 'amp-capture',
                    description: 'Test',
                    importedAt: 1,
                    sourceFileName: 'test.nam',
                    sourceFileText: null,
                    profile: {
                        derivedFrom: 'nam',
                        sourceArchitecture: 'Linear',
                        sourceSampleRate: 48_000,
                        sourceWeightCount: 2,
                        preferredTier: 'standard',
                        inputDrive: 1,
                        asymmetry: 0,
                        outputTrim: 1,
                        contourMix: 0.2,
                        recurrentBias: 0,
                        convWeights: [[0.1, 0.2, 0.3]],
                        model,
                        modelDigest: digest,
                    },
                },
            ],
        });
        const importedDevice: Device = {
            id: 'grinder-nam',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: {
                neuralModelMode: 1,
                neuralCustomTier: 0,
                neuralCustomInputDrive: 1,
                neuralCustomAsymmetry: 0,
                neuralCustomOutputTrim: 1,
                neuralCustomContourMix: 0.2,
                neuralCustomLstmBias: 0,
                neuralCustomConvWeight0_0: 0.1,
                neuralCustomConvWeight0_1: 0.2,
                neuralCustomConvWeight0_2: 0.3,
                neuralCustomModelDigest0: 0x0102,
                neuralCustomModelDigest1: 0x0304,
                neuralCustomModelDigest2: 0x0506,
                neuralCustomModelDigest3: 0x0708,
            },
        };
        const applyPatch = vi.fn();
        const { port } = makePort();
        const captured = captureOfflineDeviceSetup(importedDevice);

        await prepareOfflineDeviceSetup({
            deviceId: importedDevice.id,
            deviceType: importedDevice.type,
            captured,
            port,
            applyPatch,
        });

        expect(applyPatch).toHaveBeenCalledTimes(1);
        const sent = applyPatch.mock.calls[0]?.[0] as { neuralModelMode: string; modelJson: string };
        expect(sent.neuralModelMode).toBe('imported');
        expect(JSON.parse(sent.modelJson)).toEqual({
            architecture: 'Linear',
            version: '0.5.4',
            sample_rate: 48_000,
            config: { receptive_field: 2, bias: false },
            weights: [0.25, -0.5],
        });

        applyPatch.mockClear();
        const builtinDevice: Device = {
            id: 'grinder-builtin',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { neuralModelMode: 0, neuralModelSlot: 1 },
        };
        const capturedBuiltin = captureOfflineDeviceSetup(builtinDevice);
        await prepareOfflineDeviceSetup({
            deviceId: builtinDevice.id,
            deviceType: builtinDevice.type,
            captured: capturedBuiltin,
            port,
            applyPatch,
        });
        expect(applyPatch).not.toHaveBeenCalled();
    });

    it('keeps explicit null captured Grinder distinct from live trackStore without hydrating from live state', async () => {
        const model = {
            architecture: 'Linear' as const,
            version: '0.5.4',
            sampleRate: 48_000,
            config: { receptive_field: 2, bias: false },
            weights: [0.25, -0.5],
        };
        const digest = '0102-0304-0506-0708';
        vi.mocked(getTrackStoreState).mockReturnValue({
            tracks: [
                {
                    ...createTrack({ name: 'Guitar', kind: 'audio' }),
                    devices: [
                        {
                            id: 'grinder-explicit-null',
                            name: 'Grinder',
                            type: 'grinder',
                            bypassed: false,
                            parameterValues: {
                                neuralModelMode: 1,
                                neuralCustomModelDigest0: 0x0102,
                                neuralCustomModelDigest1: 0x0304,
                                neuralCustomModelDigest2: 0x0506,
                                neuralCustomModelDigest3: 0x0708,
                            },
                        },
                    ],
                },
            ],
            selectedTrackId: null,
        });
        grinderNeuralLibraryStore.set({
            ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
            hydrated: true,
            entries: [
                {
                    id: 'imported-live-only',
                    source: 'imported',
                    name: 'Live Amp',
                    family: 'NAM import',
                    placement: 'amp-capture',
                    description: 'Live',
                    importedAt: 1,
                    sourceFileName: 'live.nam',
                    sourceFileText: null,
                    profile: {
                        derivedFrom: 'nam',
                        sourceArchitecture: 'Linear',
                        sourceSampleRate: 48_000,
                        sourceWeightCount: 2,
                        preferredTier: 'standard',
                        inputDrive: 1,
                        asymmetry: 0,
                        outputTrim: 1,
                        contourMix: 0.2,
                        recurrentBias: 0,
                        convWeights: [[0.1, 0.2, 0.3]],
                        model,
                        modelDigest: digest,
                    },
                },
            ],
        });
        const applyPatch = vi.fn();
        const { port } = makePort();

        await prepareOfflineDeviceSetup({
            deviceId: 'grinder-explicit-null',
            deviceType: 'grinder',
            captured: { kind: 'grinder', value: null },
            port,
            applyPatch,
        });

        expect(applyPatch).not.toHaveBeenCalled();
    });

    // Pins the table entry itself, not just the module function behind it. Written
    // after a mutation check: reverting `toaster` to `null` in the table produced
    // no red at all, because the Toaster spec calls `prepareOfflineToaster`
    // directly and the non-hydrating sweep above cannot tell "no row" from "row
    // whose device has no store record". This drives the real registration use case
    // so the store record exists, which is what makes the two distinguishable.
    it('routes a toaster device to the Toaster module, passing its id and port', async () => {
        const { port } = makePort();
        const deviceState = { version: 1, data: { kit: { name: 'snapshot kit' } } };

        await prepareOfflineDeviceSetup({ deviceId: 'toaster-1', deviceType: 'toaster', deviceState, port });

        // No signal: the kit push is a bounded run of postMessage calls with
        // nothing to abort, unlike Levain's sample fetch.
        expect(prepareOfflineToaster).toHaveBeenCalledExactlyOnceWith({ deviceId: 'toaster-1', deviceState, port });
    });

    it('routes a bacteria device to the Bacteria module, passing its deviceState and port', async () => {
        const { port } = makePort();
        const deviceState = {
            version: 1,
            data: { modAssignments: [{ sourceId: 'lfo1', targetParam: 'band0_gain', amount: 0.5, bipolar: true }] },
        };

        await prepareOfflineDeviceSetup({ deviceId: 'bacteria-1', deviceType: 'bacteria', deviceState, port });

        // No deviceId: `prepareOfflineBacteria` only needs the chunk and the port.
        expect(prepareOfflineBacteria).toHaveBeenCalledExactlyOnceWith({ deviceState, port });
    });

    it('routes Grand Boule with the immutable render snapshot', async () => {
        const { port } = makePort();
        const deviceState = { version: 1, data: { morphPosition: 0.25 } };

        await prepareOfflineDeviceSetup({ deviceId: 'grand-1', deviceType: 'grand-boule', deviceState, port });

        expect(prepareOfflineGrandBoule).toHaveBeenCalledExactlyOnceWith({ deviceId: 'grand-1', deviceState, port });
    });

    it('does nothing for a device type no native factory builds', async () => {
        const { port, postMessage } = makePort();

        await prepareOfflineDeviceSetup({ deviceId: 'synth-1', deviceType: 'synth', port });

        expect(postMessage).not.toHaveBeenCalled();
        expect(prepareOfflineLevain).not.toHaveBeenCalled();
        expect(prepareCrumbsEngine).not.toHaveBeenCalled();
    });
});

describe('captureOfflineDeviceSetup explicit project source', () => {
    beforeEach(() => {
        toasterStore.set({});
        resetGrandBouleStores();
    });
    afterEach(() => {
        toasterStore.set({});
        resetGrandBouleStores();
    });

    function device(type: string, deviceState?: Device['deviceState']): Device {
        return { id: 'same-id', name: type, type, bypassed: false, parameterValues: {}, deviceState };
    }

    function parameterMessages(postMessage: PortSpy, name: string): unknown[] {
        return postMessage.mock.calls.flatMap(([message]) => {
            if (typeof message !== 'object' || message === null || !('name' in message) || message.name !== name) {
                return [];
            }
            return [message];
        });
    }

    it('uses the application kit for a chunkless explicit project while the same live device has another kit', async () => {
        const live = structuredClone(defaultToasterState);
        live.kit.masterGain = 0.19;
        live.kit.voiceCalibration = 'balanced';
        toasterStore.set({ 'same-id': live });
        const supplied = device('toaster');
        const captured = captureOfflineDeviceSetup(supplied, { projectOnly: true, calibration: null });
        const { port, postMessage } = makePort();

        await prepareOfflineDeviceSetup({ deviceId: supplied.id, deviceType: supplied.type, captured, port });

        expect(parameterMessages(postMessage, 'master_gain')).toEqual([
            { type: 'param', name: 'master_gain', value: defaultToasterState.kit.masterGain },
        ]);
        expect(parameterMessages(postMessage, 'voice_calibration')).toEqual([
            { type: 'param', name: 'voice_calibration', value: 0 },
        ]);
        expect(toasterStore.value?.['same-id']?.kit.masterGain).toBe(0.19);
        expect(toasterStore.value?.['same-id']?.kit.voiceCalibration).toBe('balanced');
    });

    it('retains the live kit fallback when no explicit project source is supplied', async () => {
        const live = structuredClone(defaultToasterState);
        live.kit.masterGain = 0.19;
        toasterStore.set({ 'same-id': live });
        const supplied = device('toaster');
        const captured = captureOfflineDeviceSetup(supplied);
        const { port, postMessage } = makePort();
        await prepareOfflineDeviceSetup({ deviceId: supplied.id, deviceType: supplied.type, captured, port });
        expect(parameterMessages(postMessage, 'master_gain')).toEqual([
            { type: 'param', name: 'master_gain', value: 0.19 },
        ]);
    });

    it('posts an alternate persisted kit without changing the same-id live kit', async () => {
        toasterStore.set({ 'same-id': structuredClone(defaultToasterState) });
        const supplied = device('toaster', { version: 1, data: { kit: { masterGain: 0.33 } } });
        const captured = captureOfflineDeviceSetup(supplied, { projectOnly: true, calibration: null });
        const { port, postMessage } = makePort();
        await prepareOfflineDeviceSetup({ deviceId: supplied.id, deviceType: supplied.type, captured, port });
        expect(parameterMessages(postMessage, 'master_gain')).toEqual([
            { type: 'param', name: 'master_gain', value: 0.33 },
        ]);
        expect(toasterStore.value?.['same-id']?.kit.masterGain).toBe(defaultToasterState.kit.masterGain);
    });

    it('uses supplied calibration and keeps explicit absence distinct from live calibration', async () => {
        const live = createDefaultGrandBouleState();
        live.midiCalibration.sustainThreshold = 0.2;
        createGrandBouleStore('same-id').set(live);
        const supplied = device('grand-boule');
        const captured = captureOfflineDeviceSetup(supplied, {
            projectOnly: true,
            calibration: { sustain_threshold: 0.44, cc_smoothing_ms: 31 },
        });
        const absent = captureOfflineDeviceSetup(supplied, { projectOnly: true, calibration: null });
        const { port, postMessage } = makePort();
        await prepareOfflineDeviceSetup({ deviceId: supplied.id, deviceType: supplied.type, captured, port });
        expect(parameterMessages(postMessage, 'sustain_threshold')).toEqual([
            { type: 'param', name: 'sustain_threshold', value: 0.44 },
        ]);
        postMessage.mockClear();
        await prepareOfflineDeviceSetup({ deviceId: supplied.id, deviceType: supplied.type, captured: absent, port });
        expect(parameterMessages(postMessage, 'sustain_threshold')).toEqual([]);
        expect(createGrandBouleStore('same-id').value?.midiCalibration.sustainThreshold).toBe(0.2);
    });

    it('captures a bacteria device’s chunk into a detached assignments value (#4756)', () => {
        const supplied = device('bacteria', {
            version: 1,
            data: { modAssignments: [{ sourceId: 'lfo1', targetParam: 'band0_gain', amount: 0.5, bipolar: true }] },
        });

        const captured = captureOfflineDeviceSetup(supplied);

        expect(captured).toEqual({
            kind: 'bacteria',
            value: { assignments: [{ sourceId: 'lfo1', targetParam: 'band0_gain', amount: 0.5, bipolar: true }] },
        });
    });

    it('prepares the captured bacteria table without a deviceState', async () => {
        const supplied = device('bacteria', {
            version: 1,
            data: { modAssignments: [{ sourceId: 'lfo1', targetParam: 'band0_gain', amount: 0.5, bipolar: true }] },
        });
        const captured = captureOfflineDeviceSetup(supplied);
        const { port, postMessage } = makePort();

        await prepareOfflineDeviceSetup({ deviceId: supplied.id, deviceType: supplied.type, captured, port });

        expect(postMessage).toHaveBeenCalledExactlyOnceWith({
            type: 'set-mod-assignments',
            assignments: [{ sourceId: 0, targetParam: 1, amount: 0.5 }],
        });
    });

    it('captures the same bacteria table regardless of an explicit project source', () => {
        const supplied = device('bacteria', {
            version: 1,
            data: { modAssignments: [{ sourceId: 'lfo1', targetParam: 'band0_gain', amount: 0.5, bipolar: true }] },
        });

        const withoutSource = captureOfflineDeviceSetup(supplied);
        const withSource = captureOfflineDeviceSetup(supplied, { projectOnly: true, calibration: null });

        expect(withSource).toEqual(withoutSource);
    });

    it('posts nothing when the captured bacteria device has no chunk', async () => {
        const supplied = device('bacteria');
        const captured = captureOfflineDeviceSetup(supplied);
        const { port, postMessage } = makePort();

        await prepareOfflineDeviceSetup({ deviceId: supplied.id, deviceType: supplied.type, captured, port });

        expect(postMessage).not.toHaveBeenCalled();
    });
});
