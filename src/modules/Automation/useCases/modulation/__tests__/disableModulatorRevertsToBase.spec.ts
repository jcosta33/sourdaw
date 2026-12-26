import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * Unchecking "Enabled" on a modulator must hand the parameter back.
 *
 * `applyModulationToEngine` writes an override on every scheduler tick while a
 * mapping is live, and skips the modulator entirely once `enabled` is false.
 * Skipping the write does not undo the last one, so the engine keeps whatever
 * the LFO happened to be holding at the moment of the click — forever, and at
 * an arbitrary point of the waveform. `revertMappingsToBase` exists for exactly
 * this and its docblock names this failure, but until now only the *removal*
 * paths called it.
 *
 * The observable here is the engine seam (`updateDeviceParam`), which is the
 * value the DSP actually receives. The fixture separates the base (500) from
 * the modulated value the engine is holding (1000) by half the parameter range
 * so "reverted" cannot be confused with "the LFO happened to be at base".
 */

type MockParamRange = {
    min: number;
    max: number;
    defaultValue: number;
    automatable: boolean;
};

type MockTrackStoreValue = {
    tracks: Array<{
        id: string;
        devices: Array<{
            id: string;
            type: string;
            parameterValues: Record<string, number>;
        }>;
    }>;
} | null;

type UpdateDeviceParam = (trackId: string, deviceId: string, paramId: string, value: number) => void;
type GetPluginParamRange = (deviceType: string, paramId: string) => MockParamRange | null;

const { mocks } = vi.hoisted(() => {
    const trackStore: { value: MockTrackStoreValue } = { value: null };
    return {
        mocks: {
            updateDeviceParam: vi.fn<UpdateDeviceParam>(),
            getPluginParamRange: vi.fn<GetPluginParamRange>(),
            trackStore,
        },
    };
});

vi.mock('#/modules/Arrangement/stores', () => ({
    trackStore: mocks.trackStore,
    resolveEligibleDeviceWriteTarget: (deviceId: string) => {
        const track = mocks.trackStore.value?.tracks.find((candidate) =>
            candidate.devices.some((device) => device.id === deviceId)
        );
        if (!track) {
            return { status: 'missing' };
        }
        return { status: 'eligible', trackId: track.id, deviceId };
    },
}));

import { configureUnlinkedModulationRestore } from '../../../__tests__/configureUnlinkedModulationRestore';
import { automationStore } from '../../../stores/automationStore';
import { modulationStore } from '../../../stores/modulationStore';

import { applyModulationToEngine } from '../applyModulationToEngine';
import { setModulationDependencies } from '../modulationDependencies';
import { resetModulationSlew } from '../resetModulationSlew';
import { updateModulator } from '../updateModulator';

const BASE_VALUE = 500;

function setTrackBase(baseValue: number): void {
    mocks.trackStore.value = {
        tracks: [
            {
                id: 't1',
                devices: [
                    {
                        id: 'd1',
                        type: 'builtin-filter',
                        parameterValues: { cutoff: baseValue },
                    },
                ],
            },
        ],
    };
}

function createMapping(amount: number) {
    return { targetTrackId: 't1', targetDeviceId: 'd1', targetParamId: 'cutoff', amount };
}

function setModulator(
    store: typeof modulationStore,
    options: { amount: number; enabled: boolean; mappings?: ReturnType<typeof createMapping>[] }
): void {
    store.set({
        modulators: [
            {
                id: 'lfo1',
                name: 'LFO',
                trackId: 't1',
                kind: 'lfo',
                config: { kind: 'lfo', waveform: 'sine', rate: 4, sync: true, phase: 0, depth: 1 },
                mappings: options.mappings ?? [createMapping(options.amount)],
                enabled: options.enabled,
            },
        ],
    });
}

function setDependencies(): void {
    setModulationDependencies({
        updateDeviceParam: mocks.updateDeviceParam,
        getPluginParamRange: mocks.getPluginParamRange,
        // Identity so the restore is observed as the exact base value rather
        // than a rounded neighbour of it.
        quantiseValue: ({ value }) => value,
    });
}

/**
 * Drive one modulation tick so the engine is holding a modulated override, and
 * prove it diverged from the base before anything is disabled. Without this the
 * revert assertion could be satisfied by an engine that was never moved.
 */
function armEngineAwayFromBase(): void {
    setTrackBase(BASE_VALUE);
    setModulator(modulationStore, { amount: 0.5, enabled: true });

    applyModulationToEngine(1);

    expect(mocks.updateDeviceParam).toHaveBeenCalledTimes(1);
    const [, , , modulatedValue] = mocks.updateDeviceParam.mock.calls[0]!;
    expect(modulatedValue).toBeCloseTo(1000);
    expect(Math.abs(modulatedValue - BASE_VALUE)).toBeGreaterThan(400);
    mocks.updateDeviceParam.mockClear();
}

describe('disabling a modulator', () => {
    beforeEach(() => {
        mocks.updateDeviceParam.mockReset();
        mocks.getPluginParamRange.mockReset();
        mocks.getPluginParamRange.mockReturnValue({ min: 0, max: 1000, defaultValue: 500, automatable: true });
        mocks.trackStore.value = null;
        automationStore.set({ lanes: [] });
        modulationStore.set({ modulators: [] });
        resetModulationSlew();
        setDependencies();
        configureUnlinkedModulationRestore();
    });

    it('hands the parameter back to its persisted base instead of freezing it at the last modulated value', () => {
        armEngineAwayFromBase();

        updateModulator('lfo1', { enabled: false });

        expect(mocks.updateDeviceParam).toHaveBeenCalledTimes(1);
        expect(mocks.updateDeviceParam).toHaveBeenLastCalledWith('t1', 'd1', 'cutoff', BASE_VALUE);
    });

    it('leaves the parameter at the base across subsequent ticks, not back at the modulated value', () => {
        armEngineAwayFromBase();

        updateModulator('lfo1', { enabled: false });
        mocks.updateDeviceParam.mockClear();

        // A disabled modulator is skipped, so the reverted base must survive the
        // next ticks. Asserting the revert call alone would not distinguish a
        // revert from a revert immediately overwritten again.
        applyModulationToEngine(2);
        applyModulationToEngine(3);

        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
    });

    it('reverts every distinct destination the modulator was driving', () => {
        mocks.trackStore.value = {
            tracks: [
                {
                    id: 't1',
                    devices: [{ id: 'd1', type: 'builtin-filter', parameterValues: { cutoff: 500, resonance: 120 } }],
                },
            ],
        };
        setModulator(modulationStore, {
            amount: 0.5,
            enabled: true,
            mappings: [createMapping(0.5), { ...createMapping(0.25), targetParamId: 'resonance' }],
        });

        updateModulator('lfo1', { enabled: false });

        expect(mocks.updateDeviceParam.mock.calls).toEqual([
            ['t1', 'd1', 'cutoff', 500],
            ['t1', 'd1', 'resonance', 120],
        ]);
    });

    // --- negatives: the revert must be caused by the disable, not by any patch ---

    it('does not touch the engine when the patch only renames an enabled modulator', () => {
        armEngineAwayFromBase();

        updateModulator('lfo1', { name: 'Wobble' });

        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
        expect(modulationStore.value?.modulators[0]?.name).toBe('Wobble');
    });

    it('does not revert when the patch enables a modulator', () => {
        setTrackBase(BASE_VALUE);
        setModulator(modulationStore, { amount: 0.5, enabled: false });

        updateModulator('lfo1', { enabled: true });

        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
        expect(modulationStore.value?.modulators[0]?.enabled).toBe(true);
    });

    it('does not revert when the modulator was already disabled', () => {
        setTrackBase(BASE_VALUE);
        setModulator(modulationStore, { amount: 0.5, enabled: false });

        updateModulator('lfo1', { enabled: false });

        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
    });
});
