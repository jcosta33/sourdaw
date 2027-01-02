import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';

import { resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';
import { getTrackStoreState, persistDevicePatch } from '#/modules/Arrangement/useCases';
import { updateDeviceParam, updateDevicePatch } from '#/modules/AudioEngine/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { DEFAULT_PATCH, type ProofPatch } from '../../../models/ProofPatch';
import { getProofPatchParameterValues } from '../../../services/getProofPatchParameterValues';
import { getProofState, proofStore, setProofAbBypass } from '../../../stores/proofStore';
import { PROOF_PRESETS } from '../../proofPresets';
import { bridges, type ProofAudioBridge } from '../helpers';
import { loadProofPatchWithAudio } from '../loadProofPatchWithAudio';
import { proofParamCommit } from '../proofParamCommit';
import { proofPatchProjection } from '../reconcileProofPatch';
import { setProofParamWithPatch } from '../setProofParamWithPatch';
import { syncFullPatch } from '../syncFullPatch';

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    captureDevicePatchCommitValidation: () => ({ matchesCommittedParameters: () => true }),
    getTrackStoreState: vi.fn(() => null),
    persistDevicePatch: vi.fn(),
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    trackStore: {
        get value() {
            return getTrackStoreState();
        },
        subscribe: () => () => undefined,
    } satisfies Pick<typeof import('#/modules/Arrangement/stores').trackStore, 'value' | 'subscribe'>,
    resolveEligibleDeviceWriteTarget: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    captureDeviceParameterRuntimeWriteAuthority: () => ({
        owner: Symbol(),
        canCommit: () => true,
        isCurrent: () => true,
        release: () => undefined,
    }),
    updateDeviceParam: vi.fn(),
    updateDevicePatch: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
    executeUserAppActionBatch: vi.fn(),
}));

type MockedProofBridge = {
    [K in keyof ProofAudioBridge]: Mock<ProofAudioBridge[K]>;
};

function makeBridge(): MockedProofBridge {
    return {
        reorderModules: vi.fn<ProofAudioBridge['reorderModules']>(),
        resetIntegrated: vi.fn<ProofAudioBridge['resetIntegrated']>(),
    };
}

// Every live Proof write reaches the DSP through `updateDeviceParam`, so the
// engine side of a patch load is read off that door rather than off the worklet
// bridge, which a natively carried device never registers.
function paramCalls(): Map<string, number> {
    const map = new Map<string, number>();
    for (const [, , name, value] of vi.mocked(updateDeviceParam).mock.calls) {
        map.set(name, value);
    }
    return map;
}

function makeTrackState(parameterValues: Record<string, number>): NonNullable<ReturnType<typeof getTrackStoreState>> {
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
                        id: DEVICE_ID,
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

const DEVICE_ID = 'dev-1';

type FixedAggregateKey = 'chainOrder' | 'eqBands' | 'dynCrossoverFreqs' | 'dynBands' | 'imgBandWidth' | 'excBands';

const SPARSE_AGGREGATES: Array<[name: string, key: FixedAggregateKey, index: number]> = [
    ['chain order', 'chainOrder', 2],
    ['EQ bands', 'eqBands', 2],
    ['dynamics crossovers', 'dynCrossoverFreqs', 1],
    ['dynamics bands', 'dynBands', 1],
    ['imager widths', 'imgBandWidth', 1],
    ['exciter bands', 'excBands', 1],
];

// The exact name set `syncFullPatch` must reach through the device door on
// the default patch's own band counts (8 EQ bands, 4 dynamics bands, 4
// exciter bands, a fixed 4-wide imager). Spelled as literal names rather than
// derived from `DEFAULT_PATCH` or the sync helpers under test, so a helper
// that silently drops a send (as `lim_lookahead` did) cannot also shrink the
// set it is checked against.
const FULL_SYNC_SCALAR_NAMES = [
    'ab_bypass',
    'input_gain',
    'output_gain',
    'eq_bypass',
    'dyn_bypass',
    'img_bypass',
    'exc_bypass',
    'lim_bypass',
    'lim_ceiling',
    'lim_release',
    'lim_lookahead',
    'dither_mode',
    'dither_bits',
];

const FULL_SYNC_EQ_BAND_NAMES = [0, 1, 2, 3, 4, 5, 6, 7].flatMap((i) => [
    `eq_band${i}_freq`,
    `eq_band${i}_gain`,
    `eq_band${i}_q`,
    `eq_band${i}_type`,
    `eq_band${i}_channel`,
    `eq_band${i}_enabled`,
]);

const FULL_SYNC_DYN_XOVER_NAMES = ['dyn_xover0', 'dyn_xover1', 'dyn_xover2'];

const FULL_SYNC_DYN_BAND_NAMES = [0, 1, 2, 3].flatMap((i) => [
    `dyn_band${i}_threshold`,
    `dyn_band${i}_ratio`,
    `dyn_band${i}_attack`,
    `dyn_band${i}_release`,
    `dyn_band${i}_knee`,
    `dyn_band${i}_makeup`,
    `dyn_band${i}_auto_makeup`,
    `dyn_band${i}_bypass`,
]);

const FULL_SYNC_IMAGER_NAMES = [
    'img_width0',
    'img_width1',
    'img_width2',
    'img_width3',
    'img_auto_mono_bass',
    'img_mono_bass_freq',
];

const FULL_SYNC_EXC_BAND_NAMES = [0, 1, 2, 3].flatMap((i) => [
    `exc_band${i}_type`,
    `exc_band${i}_drive`,
    `exc_band${i}_blend`,
    `exc_band${i}_enabled`,
]);

const FULL_SYNC_PARAM_NAMES = new Set([
    ...FULL_SYNC_SCALAR_NAMES,
    ...FULL_SYNC_EQ_BAND_NAMES,
    ...FULL_SYNC_DYN_XOVER_NAMES,
    ...FULL_SYNC_DYN_BAND_NAMES,
    ...FULL_SYNC_IMAGER_NAMES,
    ...FULL_SYNC_EXC_BAND_NAMES,
]);

describe('loadProofPatchWithAudio', () => {
    beforeEach(() => {
        bridges.clear();
        proofStore.set({});
        vi.clearAllMocks();
        proofPatchProjection.reset();
        proofParamCommit.reset();
        vi.mocked(getTrackStoreState).mockReturnValue(null);
        vi.mocked(resolveEligibleDeviceWriteTarget).mockImplementation((deviceId) => ({
            status: 'eligible',
            trackId: 'track-1',
            deviceId,
        }));
        vi.mocked(executeUserAppAction).mockImplementation(async (action, options) => {
            if (options?.shouldExecute?.() === false || options?.shouldCommit?.() === false) {
                return;
            }
            if (action.type === 'setDeviceParameter') {
                const state = getTrackStoreState();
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
    });

    afterEach(() => {
        proofPatchProjection.reset();
        proofParamCommit.reset();
    });

    it('projects a committed patch into the store and sends the full patch to the engine', () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        const patch: ProofPatch = {
            ...DEFAULT_PATCH,
            name: 'Streaming Master',
            presetId: 'streaming',
            limCeiling: -1.5,
        };

        loadProofPatchWithAudio({ deviceId: DEVICE_ID, patch });

        // Store now holds the loaded patch (identity preserved).
        expect(getProofState(DEVICE_ID).patch.presetId).toBe('streaming');
        expect(getProofState(DEVICE_ID).patch.limCeiling).toBe(-1.5);

        // The engine receives the scalar params and the chain reorder.
        const calls = paramCalls();
        expect(calls.get('lim_ceiling')).toBe(-1.5);
        expect(calls.get('input_gain')).toBe(DEFAULT_PATCH.inputGain);
        expect(bridge.reorderModules).toHaveBeenCalledWith(DEFAULT_PATCH.chainOrder);
        expect(persistDevicePatch).not.toHaveBeenCalled();
    });

    // The full sync's contract is the exact name set it reaches the device
    // door with, not merely that a handful of representative names arrived.
    // A dropped send (deleting the `lim_lookahead` line, say) shrinks the set
    // this compares against without touching any of the individual-name
    // assertions elsewhere in this file.
    it('sends exactly the full-sync parameter name set and one chain-order patch', () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);

        syncFullPatch(DEVICE_ID);

        const sentNames = new Set(vi.mocked(updateDeviceParam).mock.calls.map(([, , name]) => name));
        expect(sentNames).toEqual(FULL_SYNC_PARAM_NAMES);

        expect(updateDevicePatch).toHaveBeenCalledTimes(1);
        expect(updateDevicePatch).toHaveBeenCalledWith('track-1', DEVICE_ID, {
            chain_order_0: DEFAULT_PATCH.chainOrder[0],
            chain_order_1: DEFAULT_PATCH.chainOrder[1],
            chain_order_2: DEFAULT_PATCH.chainOrder[2],
            chain_order_3: DEFAULT_PATCH.chainOrder[3],
            chain_order_4: DEFAULT_PATCH.chainOrder[4],
        });
    });

    it('rejects an invalid full patch before any write', () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);

        loadProofPatchWithAudio({ deviceId: DEVICE_ID, patch: { ...DEFAULT_PATCH, limCeiling: 1 } });

        expect(getProofState(DEVICE_ID).patch).toEqual(DEFAULT_PATCH);
        expect(persistDevicePatch).not.toHaveBeenCalled();
        expect(updateDeviceParam).not.toHaveBeenCalled();
        expect(bridge.reorderModules).not.toHaveBeenCalled();
    });

    it.each(SPARSE_AGGREGATES)('rejects sparse %s before any write', (_name, key, index) => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        const patch = structuredClone(DEFAULT_PATCH);
        Reflect.deleteProperty(patch[key], index);

        loadProofPatchWithAudio({ deviceId: DEVICE_ID, patch });

        expect(getProofState(DEVICE_ID).patch).toEqual(DEFAULT_PATCH);
        expect(persistDevicePatch).not.toHaveBeenCalled();
        expect(updateDeviceParam).not.toHaveBeenCalled();
        expect(bridge.reorderModules).not.toHaveBeenCalled();
    });

    it('should rehydrate restored scalar device params before syncing a default Proof patch', () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        vi.mocked(getTrackStoreState).mockReturnValue(
            makeTrackState({
                input_gain: 3.5,
                eq_bypass: 1,
                exc_bypass: 0,
                lim_ceiling: -3.25,
                dither_mode: 2,
                dither_bits: 24,
                target_lufs: -9,
            })
        );

        syncFullPatch(DEVICE_ID);

        const patch = getProofState(DEVICE_ID).patch;
        expect(patch.inputGain).toBe(3.5);
        expect(patch.eqBypassed).toBe(true);
        expect(patch.excBypassed).toBe(false);
        expect(patch.limCeiling).toBe(-3.25);
        expect(patch.ditherMode).toBe('noise_shaped');
        expect(patch.ditherBits).toBe(24);
        expect(patch.targetLufs).toBe(DEFAULT_PATCH.targetLufs);

        const calls = paramCalls();
        expect(calls.get('input_gain')).toBe(3.5);
        expect(calls.get('eq_bypass')).toBe(1);
        expect(calls.get('exc_bypass')).toBe(0);
        expect(calls.get('lim_ceiling')).toBe(-3.25);
        expect(calls.get('dither_mode')).toBe(2);
        expect(calls.get('dither_bits')).toBe(24);
        expect(bridge.reorderModules).toHaveBeenCalledWith(DEFAULT_PATCH.chainOrder);
    });

    it('rehydrates factory preset identity when all saved values still match', () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        const preset = PROOF_PRESETS.find((candidate) => candidate.id === 'streaming')!;
        vi.mocked(getTrackStoreState).mockReturnValue(makeTrackState(getProofPatchParameterValues(preset.patch)));

        syncFullPatch(DEVICE_ID);

        const patch = getProofState(DEVICE_ID).patch;
        expect(patch.presetId).toBe('streaming');
        expect(patch.name).toBe('Streaming Master');
    });

    it('should rehydrate restored Proof sections before syncing a default patch', () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        vi.mocked(getTrackStoreState).mockReturnValue(
            makeTrackState({
                eq_band1_freq: 1200,
                eq_band1_gain: 3.5,
                eq_band1_q: 2.25,
                eq_band1_type: 2,
                eq_band1_channel: 1,
                eq_band1_enabled: 0,
                dyn_xover0: 180,
                dyn_band2_threshold: -10,
                dyn_band2_ratio: 4,
                dyn_band2_attack: 12,
                dyn_band2_release: 220,
                dyn_band2_knee: 8,
                dyn_band2_makeup: 1.5,
                dyn_band2_auto_makeup: 0,
                dyn_band2_bypass: 1,
                img_width2: 1.4,
                img_auto_mono_bass: 0,
                img_mono_bass_freq: 110,
                exc_band3_type: 2,
                exc_band3_drive: 0.7,
                exc_band3_blend: 0.6,
                exc_band3_enabled: 1,
                chain_order_0: 4,
                chain_order_1: 1,
                chain_order_2: 2,
                chain_order_3: 3,
                chain_order_4: 0,
            })
        );

        syncFullPatch(DEVICE_ID);

        const patch = getProofState(DEVICE_ID).patch;
        expect(patch.eqBands[1]).toMatchObject({
            freq: 1200,
            gain: 3.5,
            q: 2.25,
            type: 2,
            channel: 1,
            enabled: false,
        });
        expect(patch.dynCrossoverFreqs[0]).toBe(180);
        expect(patch.dynBands[2]).toMatchObject({
            threshold: -10,
            ratio: 4,
            attack: 12,
            release: 220,
            knee: 8,
            makeup: 1.5,
            autoMakeup: false,
            bypassed: true,
        });
        expect(patch.imgBandWidth[2]).toBe(1.4);
        expect(patch.imgAutoMonoBass).toBe(false);
        expect(patch.imgMonoBassFreq).toBe(110);
        expect(patch.excBands[3]).toMatchObject({ type: 2, drive: 0.7, blend: 0.6, enabled: true });
        expect(patch.chainOrder[0]).toBe(4);

        const calls = paramCalls();
        expect(calls.get('eq_band1_freq')).toBe(1200);
        expect(calls.get('dyn_xover0')).toBe(180);
        expect(calls.get('dyn_band2_threshold')).toBe(-10);
        expect(calls.get('img_width2')).toBe(1.4);
        expect(calls.get('exc_band3_drive')).toBe(0.7);
        expect(bridge.reorderModules).toHaveBeenCalledWith([4, 1, 2, 3, 0]);
    });

    it('rejects persisted numeric values outside the Proof parameter contract', () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        vi.mocked(getTrackStoreState).mockReturnValue(
            makeTrackState({
                input_gain: 24.5,
                output_gain: -24,
                eq_band1_freq: 19,
                eq_band1_gain: 18.5,
                eq_band1_q: 0.09,
                dyn_xover0: 20_001,
                dyn_band2_threshold: -60.5,
                dyn_band2_ratio: 20.5,
                dyn_band2_attack: 0.5,
                dyn_band2_release: 2_001,
                dyn_band2_knee: 12.5,
                dyn_band2_makeup: 24.5,
                img_width2: 2.01,
                img_mono_bass_freq: 201,
                exc_band3_drive: -0.01,
                exc_band3_blend: 1.01,
                lim_ceiling: 0.1,
                lim_release: 9,
                lim_lookahead: 0.4,
                dither_bits: 8,
            })
        );

        syncFullPatch(DEVICE_ID);

        const patch = getProofState(DEVICE_ID).patch;
        expect(patch.inputGain).toBe(DEFAULT_PATCH.inputGain);
        expect(patch.outputGain).toBe(-24);
        expect(patch.eqBands[1]).toMatchObject(DEFAULT_PATCH.eqBands[1]!);
        expect(patch.dynCrossoverFreqs[0]).toBe(DEFAULT_PATCH.dynCrossoverFreqs[0]);
        expect(patch.dynBands[2]).toMatchObject(DEFAULT_PATCH.dynBands[2]!);
        expect(patch.imgBandWidth[2]).toBe(DEFAULT_PATCH.imgBandWidth[2]);
        expect(patch.imgMonoBassFreq).toBe(DEFAULT_PATCH.imgMonoBassFreq);
        expect(patch.excBands[3]).toMatchObject(DEFAULT_PATCH.excBands[3]!);
        expect(patch.limCeiling).toBe(DEFAULT_PATCH.limCeiling);
        expect(patch.limRelease).toBe(DEFAULT_PATCH.limRelease);
        expect(patch.limLookahead).toBe(DEFAULT_PATCH.limLookahead);
        expect(patch.ditherBits).toBe(DEFAULT_PATCH.ditherBits);
    });

    it.each([
        { restoredValue: 0, expectedMode: 'off' },
        { restoredValue: 1, expectedMode: 'tpdf' },
        { restoredValue: 2, expectedMode: 'noise_shaped' },
    ] as const)('should rehydrate dither_mode $restoredValue as $expectedMode', ({ restoredValue, expectedMode }) => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        vi.mocked(getTrackStoreState).mockReturnValue(makeTrackState({ dither_mode: restoredValue }));

        syncFullPatch(DEVICE_ID);

        expect(getProofState(DEVICE_ID).patch.ditherMode).toBe(expectedMode);
        expect(paramCalls().get('dither_mode')).toBe(restoredValue);
    });

    it('rehydrates an atomically persisted target and loudness value', () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        vi.mocked(getTrackStoreState).mockReturnValue(
            makeTrackState({
                target_mode: 3,
                target_lufs: -23,
            })
        );

        syncFullPatch(DEVICE_ID);

        const patch = getProofState(DEVICE_ID).patch;
        expect(patch.target).toBe('broadcast');
        expect(patch.targetLufs).toBe(-23);
    });

    it('rejects a restored non-ascending dynamics crossover tuple', () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        vi.mocked(getTrackStoreState).mockReturnValue(
            makeTrackState({
                dyn_xover0: 10_000,
                dyn_xover1: 1_000,
                dyn_xover2: 8_000,
            })
        );

        syncFullPatch(DEVICE_ID);

        expect(getProofState(DEVICE_ID).patch.dynCrossoverFreqs).toEqual(DEFAULT_PATCH.dynCrossoverFreqs);
        expect(paramCalls().get('dyn_xover0')).toBe(DEFAULT_PATCH.dynCrossoverFreqs[0]);
    });

    it('rejects a restored target and loudness pair that contradicts the target contract', () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        vi.mocked(getTrackStoreState).mockReturnValue(
            makeTrackState({
                target_mode: 0,
                target_lufs: -23,
            })
        );

        syncFullPatch(DEVICE_ID);

        const patch = getProofState(DEVICE_ID).patch;
        expect(patch.target).toBe(DEFAULT_PATCH.target);
        expect(patch.targetLufs).toBe(DEFAULT_PATCH.targetLufs);
    });

    it('accepts an in-range custom target loudness value', () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        vi.mocked(getTrackStoreState).mockReturnValue(
            makeTrackState({
                target_mode: 5,
                target_lufs: -18,
            })
        );

        syncFullPatch(DEVICE_ID);

        const patch = getProofState(DEVICE_ID).patch;
        expect(patch.target).toBe('custom');
        expect(patch.targetLufs).toBe(-18);
    });

    it('should rehydrate restored scalars when runtime-only state already created the Proof entry', () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        setProofAbBypass({ deviceId: DEVICE_ID, abBypass: true });
        vi.mocked(getTrackStoreState).mockReturnValue(
            makeTrackState({
                input_gain: 2.25,
                lim_ceiling: -4.5,
            })
        );

        syncFullPatch(DEVICE_ID);

        const patch = getProofState(DEVICE_ID).patch;
        expect(patch.inputGain).toBe(2.25);
        expect(patch.limCeiling).toBe(-4.5);
        expect(getProofState(DEVICE_ID).abBypass).toBe(true);

        const calls = paramCalls();
        expect(calls.get('ab_bypass')).toBe(1);
        expect(calls.get('input_gain')).toBe(2.25);
        expect(calls.get('lim_ceiling')).toBe(-4.5);
    });

    it('hydrates saved fields before an edit made ahead of bridge registration', async () => {
        vi.mocked(getTrackStoreState).mockReturnValue(
            makeTrackState({
                eq_band1_freq: 1_200,
                lim_ceiling: -4.5,
            })
        );

        setProofParamWithPatch({ deviceId: DEVICE_ID, key: 'inputGain', value: 3 });
        await proofParamCommit.settlement(DEVICE_ID)?.done;

        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        syncFullPatch(DEVICE_ID);

        const patch = getProofState(DEVICE_ID).patch;
        expect(patch.inputGain).toBe(3);
        expect(patch.eqBands[1]?.freq).toBe(1_200);
        expect(patch.limCeiling).toBe(-4.5);
        const calls = paramCalls();
        expect(calls.get('input_gain')).toBe(3);
        expect(calls.get('eq_band1_freq')).toBe(1_200);
        expect(calls.get('lim_ceiling')).toBe(-4.5);
    });

    // ── Fix 7: ab_bypass is forwarded on a full sync ──
    it('forwards the runtime A/B compare flag (ab_bypass) on a full sync', () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        // Seed an active A/B compare, then run a full sync as preset load would.
        setProofAbBypass({ deviceId: DEVICE_ID, abBypass: true });

        syncFullPatch(DEVICE_ID);

        expect(paramCalls().get('ab_bypass')).toBe(1);
    });

    it('forwards ab_bypass as 0 when compare is inactive', () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        setProofAbBypass({ deviceId: DEVICE_ID, abBypass: false });

        syncFullPatch(DEVICE_ID);

        expect(paramCalls().get('ab_bypass')).toBe(0);
    });

    it('is a no-op on the engine when no bridge is registered, but still loads the store', () => {
        const patch: ProofPatch = { ...DEFAULT_PATCH, name: 'Local only' };
        expect(() => loadProofPatchWithAudio({ deviceId: 'no-bridge', patch })).not.toThrow();
        expect(getProofState('no-bridge').patch.name).toBe('Local only');
    });

    it.each(['missing', 'ineligible'] as const)(
        'rejects a %s owner before load, persistence, or engine effects',
        (status) => {
            const bridge = makeBridge();
            bridges.set(DEVICE_ID, bridge);
            vi.mocked(resolveEligibleDeviceWriteTarget).mockReturnValue({ status });

            loadProofPatchWithAudio({ deviceId: DEVICE_ID, patch: { ...DEFAULT_PATCH, limCeiling: -2 } });

            expect(getProofState(DEVICE_ID).patch.limCeiling).toBe(DEFAULT_PATCH.limCeiling);
            expect(persistDevicePatch).not.toHaveBeenCalled();
            expect(updateDeviceParam).not.toHaveBeenCalled();
            expect(bridge.reorderModules).not.toHaveBeenCalled();
        }
    );

    it('rejects full sync before hydration when the owner becomes ineligible', () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        vi.mocked(resolveEligibleDeviceWriteTarget).mockReturnValue({ status: 'ineligible' });

        syncFullPatch(DEVICE_ID);

        expect(getTrackStoreState).not.toHaveBeenCalled();
        expect(updateDeviceParam).not.toHaveBeenCalled();
        expect(bridge.reorderModules).not.toHaveBeenCalled();
    });
});
