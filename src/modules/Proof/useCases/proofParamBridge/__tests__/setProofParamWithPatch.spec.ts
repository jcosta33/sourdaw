import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';

import { resolveEligibleDeviceWriteTarget, type TrackStoreState } from '#/modules/Arrangement/stores';
import { type getTrackStoreState, persistDevicePatch } from '#/modules/Arrangement/useCases';
import { updateDeviceParam, updateDevicePatch } from '#/modules/AudioEngine/useCases';
import { executeUserAppAction, executeUserAppActionBatch } from '#/modules/Command/useCases';

import { DEFAULT_PATCH } from '../../../models/ProofPatch';
import { getProofState, loadProofPatch, proofStore } from '../../../stores/proofStore';
import { bridges, type ProofAudioBridge } from '../helpers';
import { proofLimiterCeiling } from '../proofLimiterCeiling';
import { proofParamCommit } from '../proofParamCommit';
import { proofLimiterCeilingProjection } from '../reconcileProofLimiterCeiling';
import { proofPatchProjection } from '../reconcileProofPatch';
import { setProofParamWithPatch } from '../setProofParamWithPatch';

const readTrackState = vi.hoisted(() => vi.fn<() => TrackStoreState | null>(() => null));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/useCases')>();
    return {
        ...actual,
        // The mounted integration spec exercises the raw owner; this fixture only has a synthetic track.
        captureDevicePatchCommitValidation: () => ({ matchesCommittedParameters: () => true }),
        getTrackStoreState: readTrackState,
        persistDevicePatch: vi.fn(),
    };
});

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/stores')>();
    return {
        ...actual,
        resolveEligibleDeviceWriteTarget: vi.fn(),
        trackStore: {
            get value() {
                return readTrackState();
            },
            subscribe: vi.fn(() => () => undefined),
        },
    };
});

// The door every live Proof write reaches the DSP through, and the only one a
// natively carried body is behind. Asserting on it rather than on the worklet
// bridge is what says a panel gesture is heard by whichever carrier is sounding.
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        updateDeviceParam: vi.fn(),
        updateDevicePatch: vi.fn(),
        captureDeviceParameterRuntimeWriteAuthority: () => ({
            owner: Symbol(),
            canCommit: () => true,
            isCurrent: () => true,
            release: () => undefined,
        }),
    };
});

vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Command/useCases')>();
    return {
        ...actual,
        executeUserAppAction: vi.fn(),
        executeUserAppActionBatch: vi.fn(),
    };
});

type MockedProofBridge = {
    [K in keyof ProofAudioBridge]: Mock<ProofAudioBridge[K]>;
};

function makeBridge(): MockedProofBridge {
    return {
        reorderModules: vi.fn<ProofAudioBridge['reorderModules']>(),
        resetIntegrated: vi.fn<ProofAudioBridge['resetIntegrated']>(),
    };
}

function makeTrackState(
    deviceId: string,
    parameterValues: Record<string, number>
): NonNullable<ReturnType<typeof getTrackStoreState>> {
    return {
        tracks: [
            {
                id: 'track-1',
                name: 'Master',
                kind: 'audio',
                muted: false,
                soloed: false,
                armed: false,
                gain: 1,
                pan: 0,
                color: '#ffffff',
                clips: [],
                devices: [
                    {
                        id: deviceId,
                        name: 'Proof',
                        type: 'proof',
                        bypassed: false,
                        parameterValues,
                    },
                ],
                sends: [],
                midiFx: [],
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
                activeAlternativeId: 'track-1-alt-default',
                alternatives: [{ id: 'track-1-alt-default', name: 'Alternative 1', clips: [] }],
                vcaGroupId: null,
                midiOutputTrackId: null,
                followChordTrack: false,
            },
        ],
        selectedTrackId: 'track-1',
        ghostClips: [],
    };
}

function installDefaultCommandMocks(): void {
    vi.mocked(executeUserAppAction).mockImplementation(async (action, options) => {
        if (options?.shouldExecute?.() === false || options?.shouldCommit?.() === false) {
            return;
        }
        if (action.type === 'setDeviceParameter') {
            const state = readTrackState();
            const device = state?.tracks[0]?.devices.find((candidate) => candidate.id === action.payload.deviceId);
            if (device) {
                device.parameterValues = {
                    ...device.parameterValues,
                    [action.payload.paramId]: action.payload.value,
                };
            }
        }
        options?.onCommitted?.();
    });
    vi.mocked(executeUserAppActionBatch).mockImplementation(async (actions, options) => {
        if (options?.shouldExecute?.() === false) {
            return;
        }
        const state = readTrackState();
        for (const action of actions) {
            if (action.type === 'setDeviceParameter') {
                const device = state?.tracks[0]?.devices.find((candidate) => candidate.id === action.payload.deviceId);
                if (device) {
                    device.parameterValues = {
                        ...device.parameterValues,
                        [action.payload.paramId]: action.payload.value,
                    };
                }
            }
        }
        options?.onCommitted?.(actions);
    });
}

describe('setProofParamWithPatch', () => {
    beforeEach(() => {
        proofLimiterCeilingProjection.reset();
        proofPatchProjection.reset();
        proofParamCommit.reset();
        bridges.clear();
        proofStore.set({});
        vi.clearAllMocks();
        readTrackState.mockReturnValue(makeTrackState('dev-1', {}));
        vi.mocked(resolveEligibleDeviceWriteTarget).mockImplementation((deviceId) => ({
            status: 'eligible',
            trackId: 'track-1',
            deviceId,
        }));
        installDefaultCommandMocks();
    });

    it('previews the ceiling and releases through one owning action', async () => {
        bridges.set('dev-1', makeBridge());
        readTrackState.mockReturnValue(makeTrackState('dev-1', { lim_ceiling: -1 }));
        vi.mocked(executeUserAppAction).mockImplementationOnce(async (_action, options) => {
            expect(options?.shouldExecute?.()).toBe(true);
            options?.onCommitted?.();
        });

        proofLimiterCeiling.change('dev-1', -2, true);
        expect(getProofState('dev-1').patch.limCeiling).toBe(-2);
        expect(updateDeviceParam).toHaveBeenCalledExactlyOnceWith(
            'track-1',
            'dev-1',
            'lim_ceiling',
            -2,
            expect.any(Symbol)
        );
        expect(executeUserAppAction).not.toHaveBeenCalled();

        proofLimiterCeiling.change('dev-1', -2, false);
        await proofLimiterCeiling.settlement('dev-1')?.done;
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
            {
                type: 'setDeviceParameter',
                payload: {
                    deviceId: 'dev-1',
                    paramId: 'lim_ceiling',
                    value: -2,
                    automationRecordingPolicy: 'suppressed',
                    expectedTrackId: 'track-1',
                    expectedDeviceType: 'proof',
                    expectedDeviceIds: ['dev-1'],
                    expectedTrackFrozen: false,
                    expectedValuePresent: true,
                    expectedValue: -1,
                },
            },
            expect.objectContaining({ onCommitted: expect.any(Function) })
        );
        expect(persistDevicePatch).not.toHaveBeenCalled();
        expect(updateDeviceParam).toHaveBeenCalledTimes(1);
    });

    it('rejects an out-of-range scalar before any write', () => {
        const bridge = makeBridge();
        bridges.set('dev-1', bridge);

        proofLimiterCeiling.change('dev-1', 1, false);
        setProofParamWithPatch({ deviceId: 'dev-1', key: 'inputGain', value: 100 });

        expect(getProofState('dev-1').patch.limCeiling).toBe(DEFAULT_PATCH.limCeiling);
        expect(getProofState('dev-1').patch.inputGain).toBe(DEFAULT_PATCH.inputGain);
        expect(updateDeviceParam).not.toHaveBeenCalled();
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(persistDevicePatch).not.toHaveBeenCalled();
    });

    it('persists a boolean bypass field with the same 0/1 engine convention via setDeviceParameter', async () => {
        const bridge = makeBridge();
        bridges.set('dev-1', bridge);

        setProofParamWithPatch({ deviceId: 'dev-1', key: 'eqBypassed', value: true });
        await proofParamCommit.settlement('dev-1')?.done;

        expect(getProofState('dev-1').patch.eqBypassed).toBe(true);
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
            {
                type: 'setDeviceParameter',
                payload: {
                    deviceId: 'dev-1',
                    paramId: 'eq_bypass',
                    value: 1,
                    expectedTrackId: 'track-1',
                    expectedDeviceType: 'proof',
                    expectedDeviceIds: ['dev-1'],
                    expectedTrackFrozen: false,
                    expectedValuePresent: false,
                    automationRecordingPolicy: 'suppressed',
                },
            },
            expect.objectContaining({ onCommitted: expect.any(Function) })
        );
        expect(persistDevicePatch).not.toHaveBeenCalled();

        vi.clearAllMocks();
        installDefaultCommandMocks();

        setProofParamWithPatch({ deviceId: 'dev-1', key: 'eqBypassed', value: false });
        await proofParamCommit.settlement('dev-1')?.done;

        expect(getProofState('dev-1').patch.eqBypassed).toBe(false);
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
            {
                type: 'setDeviceParameter',
                payload: {
                    deviceId: 'dev-1',
                    paramId: 'eq_bypass',
                    value: 0,
                    expectedTrackId: 'track-1',
                    expectedDeviceType: 'proof',
                    expectedDeviceIds: ['dev-1'],
                    expectedTrackFrozen: false,
                    expectedValuePresent: true,
                    expectedValue: 1,
                    automationRecordingPolicy: 'suppressed',
                },
            },
            expect.objectContaining({ onCommitted: expect.any(Function) })
        );
        expect(persistDevicePatch).not.toHaveBeenCalled();
    });

    it('persists dither mode with the shared engine integer mapping via setDeviceParameter', async () => {
        const bridge = makeBridge();
        bridges.set('dev-1', bridge);

        setProofParamWithPatch({ deviceId: 'dev-1', key: 'ditherMode', value: 'noise_shaped' });
        await proofParamCommit.settlement('dev-1')?.done;

        expect(getProofState('dev-1').patch.ditherMode).toBe('noise_shaped');
        expect(executeUserAppAction).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'setDeviceParameter',
                payload: expect.objectContaining({ deviceId: 'dev-1', paramId: 'dither_mode', value: 2 }),
            }),
            expect.any(Object)
        );
        expect(persistDevicePatch).not.toHaveBeenCalled();
    });

    it('forwards a chain-order change through executeUserAppActionBatch and reorderModules', async () => {
        const bridge = makeBridge();
        bridges.set('dev-1', bridge);

        setProofParamWithPatch({ deviceId: 'dev-1', key: 'chainOrder', value: [4, 3, 2, 1, 0] });
        await proofParamCommit.settlement('dev-1')?.done;

        expect(getProofState('dev-1').patch.chainOrder).toEqual([4, 3, 2, 1, 0]);
        expect(bridge.reorderModules).toHaveBeenCalledWith([4, 3, 2, 1, 0]);
        expect(executeUserAppActionBatch).toHaveBeenCalledExactlyOnceWith(
            [
                expect.objectContaining({ payload: expect.objectContaining({ paramId: 'chain_order_0', value: 4 }) }),
                expect.objectContaining({ payload: expect.objectContaining({ paramId: 'chain_order_1', value: 3 }) }),
                expect.objectContaining({ payload: expect.objectContaining({ paramId: 'chain_order_2', value: 2 }) }),
                expect.objectContaining({ payload: expect.objectContaining({ paramId: 'chain_order_3', value: 1 }) }),
                expect.objectContaining({ payload: expect.objectContaining({ paramId: 'chain_order_4', value: 0 }) }),
            ],
            expect.objectContaining({ groupLabel: 'Reorder Proof signal chain' })
        );
        expect(persistDevicePatch).not.toHaveBeenCalled();
    });

    it('rejects a chain order that is not a permutation before any write', () => {
        const bridge = makeBridge();
        bridges.set('dev-1', bridge);

        setProofParamWithPatch({ deviceId: 'dev-1', key: 'chainOrder', value: [0, 0, 1, 2, 3] });

        expect(getProofState('dev-1').patch.chainOrder).toEqual(DEFAULT_PATCH.chainOrder);
        expect(bridge.reorderModules).not.toHaveBeenCalled();
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(executeUserAppActionBatch).not.toHaveBeenCalled();
        expect(persistDevicePatch).not.toHaveBeenCalled();
    });

    it('sends a scalar through the device door on preview and not through the worklet bridge', async () => {
        const bridge = makeBridge();
        bridges.set('dev-1', bridge);

        setProofParamWithPatch({ deviceId: 'dev-1', key: 'limLookahead', value: 7, isTransient: true });
        expect(updateDeviceParam).toHaveBeenCalledTimes(1);
        expect(updateDeviceParam).toHaveBeenCalledWith('track-1', 'dev-1', 'lim_lookahead', 7, expect.any(Symbol));
        expect(updateDevicePatch).not.toHaveBeenCalled();
        expect(bridge.reorderModules).not.toHaveBeenCalled();
        expect(bridge.resetIntegrated).not.toHaveBeenCalled();

        setProofParamWithPatch({ deviceId: 'dev-1', key: 'limLookahead', value: 7 });
        await proofParamCommit.settlement('dev-1')?.done;
        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(executeUserAppAction).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'setDeviceParameter',
                payload: expect.objectContaining({ deviceId: 'dev-1', paramId: 'lim_lookahead', value: 7 }),
            }),
            expect.any(Object)
        );
    });

    it('sends a chain order as one patch of five keys and as one bridge message', async () => {
        const bridge = makeBridge();
        bridges.set('dev-1', bridge);

        setProofParamWithPatch({ deviceId: 'dev-1', key: 'chainOrder', value: [4, 0, 1, 2, 3] });
        await proofParamCommit.settlement('dev-1')?.done;

        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        expect(updateDevicePatch).toHaveBeenCalledWith('track-1', 'dev-1', {
            chain_order_0: 4,
            chain_order_1: 0,
            chain_order_2: 1,
            chain_order_3: 2,
            chain_order_4: 3,
        });
        expect(bridge.reorderModules).toHaveBeenCalledTimes(1);
        expect(bridge.reorderModules).toHaveBeenCalledWith([4, 0, 1, 2, 3]);
    });

    it.each(['missing', 'ineligible'] as const)('sends nothing to either door for a %s target', (status) => {
        bridges.set('dev-1', makeBridge());
        vi.mocked(resolveEligibleDeviceWriteTarget).mockReturnValue({ status });

        setProofParamWithPatch({ deviceId: 'dev-1', key: 'limLookahead', value: 7 });
        setProofParamWithPatch({ deviceId: 'dev-1', key: 'chainOrder', value: [4, 0, 1, 2, 3] });

        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(executeUserAppActionBatch).not.toHaveBeenCalled();
        expect(updateDeviceParam).not.toHaveBeenCalled();
        expect(updateDevicePatch).not.toHaveBeenCalled();
        expect(persistDevicePatch).not.toHaveBeenCalled();
    });

    it('persists aggregate section edits with the same parameter names used by the bridge', async () => {
        const bridge = makeBridge();
        bridges.set('dev-1', bridge);

        setProofParamWithPatch({ deviceId: 'dev-1', key: 'imgBandWidth', value: [0.1, 0.2, 0.3, 0.4] });
        await proofParamCommit.settlement('dev-1')?.done;

        expect(executeUserAppActionBatch).toHaveBeenCalledExactlyOnceWith(
            [
                expect.objectContaining({ payload: expect.objectContaining({ paramId: 'img_width0', value: 0.1 }) }),
                expect.objectContaining({ payload: expect.objectContaining({ paramId: 'img_width1', value: 0.2 }) }),
                expect.objectContaining({ payload: expect.objectContaining({ paramId: 'img_width2', value: 0.3 }) }),
                expect.objectContaining({ payload: expect.objectContaining({ paramId: 'img_width3', value: 0.4 }) }),
            ],
            expect.objectContaining({ groupLabel: 'Edit Proof imager width' })
        );
        expect(persistDevicePatch).not.toHaveBeenCalled();
    });

    it('rejects an out-of-range changed band member before any write', () => {
        const bridge = makeBridge();
        bridges.set('dev-1', bridge);
        const eqBands = DEFAULT_PATCH.eqBands.map((band, index) => (index === 2 ? { ...band, freq: 1 } : band));

        setProofParamWithPatch({
            deviceId: 'dev-1',
            key: 'eqBands',
            value: eqBands,
            changedParams: [{ bandIndex: 2, field: 'freq' }],
        });

        expect(getProofState('dev-1').patch.eqBands).toEqual(DEFAULT_PATCH.eqBands);
        expect(updateDeviceParam).not.toHaveBeenCalled();
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(executeUserAppActionBatch).not.toHaveBeenCalled();
        expect(persistDevicePatch).not.toHaveBeenCalled();
    });

    it('previews only changed aggregate params and commits once when the gesture commits', async () => {
        const bridge = makeBridge();
        bridges.set('dev-1', bridge);
        const bands = getProofState('dev-1').patch.eqBands.map((band, index) =>
            index === 1 ? { ...band, freq: 1_200 } : band
        );

        setProofParamWithPatch({
            deviceId: 'dev-1',
            key: 'eqBands',
            value: bands,
            changedParams: [{ bandIndex: 1, field: 'freq' }],
            isTransient: true,
        });

        expect(getProofState('dev-1').patch.eqBands[1]?.freq).toBe(1_200);
        expect(updateDeviceParam).toHaveBeenCalledTimes(1);
        expect(updateDeviceParam).toHaveBeenCalledWith('track-1', 'dev-1', 'eq_band1_freq', 1_200, expect.any(Symbol));
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(persistDevicePatch).not.toHaveBeenCalled();

        vi.mocked(updateDeviceParam).mockClear();
        setProofParamWithPatch({
            deviceId: 'dev-1',
            key: 'eqBands',
            value: bands,
            changedParams: [],
            isTransient: false,
        });
        await proofParamCommit.settlement('dev-1')?.done;

        expect(updateDeviceParam).not.toHaveBeenCalled();
        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(executeUserAppAction).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'setDeviceParameter',
                payload: expect.objectContaining({ deviceId: 'dev-1', paramId: 'eq_band1_freq', value: 1_200 }),
            }),
            expect.any(Object)
        );
        expect(persistDevicePatch).not.toHaveBeenCalled();
    });

    it('merges a declared aggregate delta into the latest patch', async () => {
        const bridge = makeBridge();
        bridges.set('dev-1', bridge);
        const staleBands = getProofState('dev-1').patch.dynBands.map((band) => ({ ...band }));
        const concurrentBands = staleBands.map((band, index) => (index === 1 ? { ...band, ratio: 4 } : band));
        setProofParamWithPatch({ deviceId: 'dev-1', key: 'dynBands', value: concurrentBands });
        await proofParamCommit.settlement('dev-1')?.done;
        vi.clearAllMocks();
        installDefaultCommandMocks();

        const staleEdit = staleBands.map((band, index) => (index === 0 ? { ...band, threshold: -30 } : band));
        setProofParamWithPatch({
            deviceId: 'dev-1',
            key: 'dynBands',
            value: staleEdit,
            changedParams: [{ bandIndex: 0, field: 'threshold' }],
        });
        await proofParamCommit.settlement('dev-1')?.done;

        expect(getProofState('dev-1').patch.dynBands[1]?.ratio).toBe(4);
        expect(getProofState('dev-1').patch.dynBands[0]?.threshold).toBe(-30);
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                type: 'setDeviceParameter',
                payload: expect.objectContaining({ deviceId: 'dev-1', paramId: 'dyn_band0_threshold', value: -30 }),
            }),
            expect.any(Object)
        );
        expect(persistDevicePatch).not.toHaveBeenCalled();
    });

    it('commits an aggregate gesture without repeating its final engine preview', async () => {
        const bridge = makeBridge();
        bridges.set('dev-1', bridge);
        const bands = getProofState('dev-1').patch.eqBands.map((band, index) =>
            index === 1 ? { ...band, freq: 1_200 } : band
        );
        const changedParams = [{ bandIndex: 1, field: 'freq' as const }];

        setProofParamWithPatch({
            deviceId: 'dev-1',
            key: 'eqBands',
            value: bands,
            changedParams,
            isTransient: true,
        });
        vi.mocked(updateDeviceParam).mockClear();

        setProofParamWithPatch({
            deviceId: 'dev-1',
            key: 'eqBands',
            value: bands,
            changedParams,
            isTransient: false,
        });
        await proofParamCommit.settlement('dev-1')?.done;

        expect(updateDeviceParam).not.toHaveBeenCalled();
        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
    });

    it('preserves preset identity during preview and clears it on commit', async () => {
        const bridge = makeBridge();
        bridges.set('dev-1', bridge);
        loadProofPatch({ deviceId: 'dev-1', patch: { ...DEFAULT_PATCH, presetId: 'streaming' } });
        readTrackState.mockReturnValue(makeTrackState('dev-1', { lim_ceiling: -1 }));
        vi.mocked(executeUserAppAction).mockImplementationOnce(async (_action, options) => options?.onCommitted?.());

        proofLimiterCeiling.change('dev-1', -2, true);

        expect(getProofState('dev-1').patch.presetId).toBe('streaming');

        proofLimiterCeiling.change('dev-1', -2, false);

        await proofLimiterCeiling.settlement('dev-1')?.done;
        expect(getProofState('dev-1').patch.presetId).toBeUndefined();
    });

    it('rejects a non-ascending dynamics crossover edit before any write', () => {
        const bridge = makeBridge();
        bridges.set('dev-1', bridge);

        setProofParamWithPatch({
            deviceId: 'dev-1',
            key: 'dynCrossoverFreqs',
            value: [10_000, 1_000, 8_000],
            changedParams: [{ crossoverIndex: 0 }],
        });

        expect(getProofState('dev-1').patch.dynCrossoverFreqs).toEqual([120, 1_000, 8_000]);
        expect(updateDeviceParam).not.toHaveBeenCalled();
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(executeUserAppActionBatch).not.toHaveBeenCalled();
        expect(persistDevicePatch).not.toHaveBeenCalled();
    });

    it('still commits to the device and store when no bridge is registered', async () => {
        readTrackState.mockReturnValue(makeTrackState('no-bridge', {}));

        setProofParamWithPatch({ deviceId: 'no-bridge', key: 'outputGain', value: 5 });
        await proofParamCommit.settlement('no-bridge')?.done;

        expect(getProofState('no-bridge').patch.outputGain).toBe(5);
        expect(executeUserAppAction).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'setDeviceParameter',
                payload: expect.objectContaining({ deviceId: 'no-bridge', paramId: 'output_gain', value: 5 }),
            }),
            expect.any(Object)
        );
        expect(persistDevicePatch).not.toHaveBeenCalled();
    });

    it('hydrates the store from a restorable row without a full sync before bridge registration', async () => {
        readTrackState.mockReturnValue(makeTrackState('dev-1', { input_gain: 3.5 }));

        setProofParamWithPatch({ deviceId: 'dev-1', key: 'outputGain', value: 5 });
        await proofParamCommit.settlement('dev-1')?.done;

        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(executeUserAppAction).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'setDeviceParameter',
                payload: expect.objectContaining({ deviceId: 'dev-1', paramId: 'output_gain', value: 5 }),
            }),
            expect.any(Object)
        );
        expect(getProofState('dev-1').patch.inputGain).toBe(3.5);
        expect(getProofState('dev-1').patch.outputGain).toBe(5);
    });

    it.each(['missing', 'ineligible'] as const)(
        'rejects a %s owner before patch, persistence, or engine effects',
        (status) => {
            const bridge = makeBridge();
            bridges.set('dev-1', bridge);
            vi.mocked(resolveEligibleDeviceWriteTarget).mockReturnValue({ status });

            proofLimiterCeiling.change('dev-1', -2, false);
            setProofParamWithPatch({ deviceId: 'dev-1', key: 'outputGain', value: 5 });

            expect(getProofState('dev-1').patch.limCeiling).toBe(DEFAULT_PATCH.limCeiling);
            expect(getProofState('dev-1').patch.outputGain).toBe(DEFAULT_PATCH.outputGain);
            expect(executeUserAppAction).not.toHaveBeenCalled();
            expect(persistDevicePatch).not.toHaveBeenCalled();
            expect(updateDeviceParam).not.toHaveBeenCalled();
        }
    );

    it.each([
        { key: 'dynBypassed', value: true, paramId: 'dyn_bypass', encoded: 1 },
        { key: 'imgBypassed', value: true, paramId: 'img_bypass', encoded: 1 },
        { key: 'excBypassed', value: false, paramId: 'exc_bypass', encoded: 0 },
        { key: 'imgAutoMonoBass', value: false, paramId: 'img_auto_mono_bass', encoded: 0 },
        { key: 'limRelease', value: 250, paramId: 'lim_release', encoded: 250 },
        { key: 'limLookahead', value: 3, paramId: 'lim_lookahead', encoded: 3 },
        { key: 'imgMonoBassFreq', value: 150, paramId: 'img_mono_bass_freq', encoded: 150 },
        { key: 'ditherBits', value: 24, paramId: 'dither_bits', encoded: 24 },
    ] as const)('commits $key to $paramId via setDeviceParameter', async ({ key, value, paramId, encoded }) => {
        const bridge = makeBridge();
        bridges.set('dev-1', bridge);

        setProofParamWithPatch({ deviceId: 'dev-1', key, value } as Parameters<typeof setProofParamWithPatch>[0]);
        await proofParamCommit.settlement('dev-1')?.done;

        expect(getProofState('dev-1').patch[key]).toBe(value);
        expect(executeUserAppAction).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'setDeviceParameter',
                payload: expect.objectContaining({ deviceId: 'dev-1', paramId, value: encoded }),
            }),
            expect.any(Object)
        );
        expect(persistDevicePatch).not.toHaveBeenCalled();
    });

    it('commits only changed EQ bands on a full-array replacement with no changedParams', async () => {
        const bridge = makeBridge();
        bridges.set('dev-1', bridge);
        const bands = DEFAULT_PATCH.eqBands.map((band, index) =>
            index === 3 ? { ...band, freq: 900, gain: 2 } : band
        );

        setProofParamWithPatch({ deviceId: 'dev-1', key: 'eqBands', value: bands });
        await proofParamCommit.settlement('dev-1')?.done;

        expect(getProofState('dev-1').patch.eqBands[3]).toEqual({ ...DEFAULT_PATCH.eqBands[3], freq: 900, gain: 2 });
        expect(executeUserAppActionBatch).toHaveBeenCalledExactlyOnceWith(
            [
                expect.objectContaining({ payload: expect.objectContaining({ paramId: 'eq_band3_freq', value: 900 }) }),
                expect.objectContaining({ payload: expect.objectContaining({ paramId: 'eq_band3_gain', value: 2 }) }),
            ],
            expect.objectContaining({ groupLabel: 'Edit Proof EQ' })
        );
    });

    it('commits only changed exciter bands on a full-array replacement with no changedParams', async () => {
        const bridge = makeBridge();
        bridges.set('dev-1', bridge);
        const bands = DEFAULT_PATCH.excBands.map((band, index) =>
            index === 1 ? { ...band, drive: 0.9, enabled: true } : band
        );

        setProofParamWithPatch({ deviceId: 'dev-1', key: 'excBands', value: bands });
        await proofParamCommit.settlement('dev-1')?.done;

        expect(getProofState('dev-1').patch.excBands[1]).toEqual({
            ...DEFAULT_PATCH.excBands[1],
            drive: 0.9,
            enabled: true,
        });
        expect(executeUserAppActionBatch).toHaveBeenCalledExactlyOnceWith(
            [
                expect.objectContaining({
                    payload: expect.objectContaining({ paramId: 'exc_band1_drive', value: 0.9 }),
                }),
                expect.objectContaining({
                    payload: expect.objectContaining({ paramId: 'exc_band1_enabled', value: 1 }),
                }),
            ],
            expect.objectContaining({ groupLabel: 'Edit Proof exciter' })
        );
    });

    it('merges a changed imager band width and drops an unchanged sibling from the delta', async () => {
        const bridge = makeBridge();
        bridges.set('dev-1', bridge);
        const widths = getProofState('dev-1').patch.imgBandWidth.map((width, index) =>
            index === 2 ? 1.9 : width
        ) as typeof DEFAULT_PATCH.imgBandWidth;

        setProofParamWithPatch({
            deviceId: 'dev-1',
            key: 'imgBandWidth',
            value: widths,
            changedParams: [{ bandIndex: 2 }, { bandIndex: 0 }],
        });
        await proofParamCommit.settlement('dev-1')?.done;

        expect(getProofState('dev-1').patch.imgBandWidth).toEqual([
            DEFAULT_PATCH.imgBandWidth[0],
            DEFAULT_PATCH.imgBandWidth[1],
            1.9,
            DEFAULT_PATCH.imgBandWidth[3],
        ]);
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                type: 'setDeviceParameter',
                payload: expect.objectContaining({ deviceId: 'dev-1', paramId: 'img_width2', value: 1.9 }),
            }),
            expect.any(Object)
        );
        expect(executeUserAppActionBatch).not.toHaveBeenCalled();
    });

    it('translates dynBands autoMakeup and bypassed changed-fields to their engine param names', async () => {
        const bridge = makeBridge();
        bridges.set('dev-1', bridge);
        const bands = getProofState('dev-1').patch.dynBands.map((band, index) => {
            if (index === 0) {
                return { ...band, autoMakeup: false };
            }
            if (index === 1) {
                return { ...band, bypassed: true };
            }
            return band;
        });

        setProofParamWithPatch({
            deviceId: 'dev-1',
            key: 'dynBands',
            value: bands,
            changedParams: [
                { bandIndex: 0, field: 'autoMakeup' },
                { bandIndex: 1, field: 'bypassed' },
            ],
        });
        await proofParamCommit.settlement('dev-1')?.done;

        expect(getProofState('dev-1').patch.dynBands[0]?.autoMakeup).toBe(false);
        expect(getProofState('dev-1').patch.dynBands[1]?.bypassed).toBe(true);
        expect(executeUserAppActionBatch).toHaveBeenCalledExactlyOnceWith(
            [
                expect.objectContaining({
                    payload: expect.objectContaining({ paramId: 'dyn_band0_auto_makeup', value: 0 }),
                }),
                expect.objectContaining({
                    payload: expect.objectContaining({ paramId: 'dyn_band1_bypass', value: 1 }),
                }),
            ],
            expect.objectContaining({ groupLabel: 'Edit Proof dynamics' })
        );
    });

    it('sends nothing when a scalar edit repeats the current value', async () => {
        const bridge = makeBridge();
        bridges.set('dev-1', bridge);

        setProofParamWithPatch({ deviceId: 'dev-1', key: 'outputGain', value: DEFAULT_PATCH.outputGain });
        await proofParamCommit.settlement('dev-1')?.done;

        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(executeUserAppActionBatch).not.toHaveBeenCalled();
        expect(updateDeviceParam).not.toHaveBeenCalled();
    });
});
