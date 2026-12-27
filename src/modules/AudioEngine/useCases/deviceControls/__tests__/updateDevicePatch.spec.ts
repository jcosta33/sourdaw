/**
 * Where a whole patch lands, and that it lands whole (#3893).
 *
 * A patch load is one gesture. The Web Audio node always gets it, carried or
 * not: gated out of the mix while the native session carries the strip, that
 * node is still the fallback carrier for the moment Stop reopens the gate, and
 * it has to already hold the current patch then. A carried built-in gets the
 * same patch additionally, over the graph command path. What is under test is
 * that the web write always lands, that the native send lands only when
 * carried, and that nothing of the patch is lost on the way.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { trackStore, type Device, type Track } from '#/modules/Arrangement/stores';

import { isDeviceCarriedByNativeSession } from '../../livePlayback/isDeviceCarriedByNativeSession';
import { sendNativeDeviceParameters } from '../../livePlayback/sendNativeDeviceParameters';
import { sendNativeGrinderNeuralPatch } from '../../livePlayback/sendNativeGrinderNeuralPatch';
import { updateDevicePatch } from '../updateDevicePatch';

registerDeviceEnginePorts();

const audioEngine = vi.hoisted(() => ({
    updateDevicePatch: vi.fn(),
}));

vi.mock('../../livePlayback/isDeviceCarriedByNativeSession', () => ({
    isDeviceCarriedByNativeSession: vi.fn(() => false),
}));

vi.mock('../../livePlayback/sendNativeDeviceParameters', () => ({
    sendNativeDeviceParameters: vi.fn(async () => true),
}));

vi.mock('../../livePlayback/sendNativeGrinderNeuralPatch', () => ({
    sendNativeGrinderNeuralPatch: vi.fn(async () => {}),
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

function createDevice(overrides: Partial<Device> & { id: string }): Device {
    return { name: overrides.id, type: 'fermenter', bypassed: false, parameterValues: {}, ...overrides };
}

/** Puts one device on one track, which is where the write path reads its body from. */
function projectHolding(device: Device): void {
    trackStore.set({
        tracks: [{ id: 't1', name: 'Lead', devices: [device] } as unknown as Track],
        selectedTrackId: null,
        ghostClips: [],
    });
}

/**
 * A patch already spelled the way the engine spells one, larger than a single
 * record's ceiling — which is what the Fermenter patch bridge sends, and what
 * proves the projection does not quietly drop or rename a snake_case key.
 */
function enginePatchOf(count: number): Record<string, number> {
    return Object.fromEntries(Array.from({ length: count }, (_value, index) => [`param_${index}`, index / 100]));
}

describe('updateDevicePatch', () => {
    beforeEach(() => {
        fillAudioEngineToken(audioEngine as unknown as Parameters<typeof fillAudioEngineToken>[0]);
        vi.mocked(audioEngine.updateDevicePatch).mockClear();
        vi.mocked(sendNativeDeviceParameters).mockClear();
        vi.mocked(isDeviceCarriedByNativeSession).mockReset();
        vi.mocked(isDeviceCarriedByNativeSession).mockReturnValue(false);
        projectHolding(createDevice({ id: 'd1' }));
    });

    afterEach(() => {
        trackStore.set(null);
    });

    it('writes the Web Audio node and hands the carried native body the whole patch in one write', () => {
        vi.mocked(isDeviceCarriedByNativeSession).mockReturnValue(true);
        const patch = enginePatchOf(130);

        updateDevicePatch('t1', 'd1', patch);

        expect(audioEngine.updateDevicePatch).toHaveBeenCalledTimes(1);
        expect(audioEngine.updateDevicePatch).toHaveBeenCalledWith('t1', 'd1', patch);
        expect(sendNativeDeviceParameters).toHaveBeenCalledTimes(1);
        expect(sendNativeDeviceParameters).toHaveBeenCalledWith({ trackId: 't1', deviceId: 'd1', values: patch });
    });

    // The panel's own ids are what project truth stores, so a patch authored
    // there has to reach the engine respelled rather than refused by name; the
    // Web Audio node keeps the patch in the caller's own spelling.
    it('writes the Web Audio node as authored and spells the carried native body in the names the instrument answers to', () => {
        vi.mocked(isDeviceCarriedByNativeSession).mockReturnValue(true);
        const patch = { oscEngine: 2, filterCutoff: 800 };

        updateDevicePatch('t1', 'd1', patch);

        expect(audioEngine.updateDevicePatch).toHaveBeenCalledWith('t1', 'd1', patch);
        expect(sendNativeDeviceParameters).toHaveBeenCalledWith({
            trackId: 't1',
            deviceId: 'd1',
            values: { engine: 2, cutoff: 800 },
        });
    });

    it('keeps the web write for a device no native session is carrying', () => {
        const patch = { oscEngine: 2 };

        updateDevicePatch('t1', 'd1', patch);

        expect(audioEngine.updateDevicePatch).toHaveBeenCalledWith('t1', 'd1', patch);
        expect(sendNativeDeviceParameters).not.toHaveBeenCalled();
    });

    // A Bacteria patch's `modAssignments` rides the same native batch as its
    // parameter records (#4685 slice 2), read through the same
    // `extractBacteriaModAssignments` the Web Audio worklet's own patch door
    // uses, so both carriers agree on what counts as a well-formed table.
    it('carries a well-formed modAssignments table into the same native send as the patch', () => {
        projectHolding(createDevice({ id: 'd1', type: 'bacteria' }));
        vi.mocked(isDeviceCarriedByNativeSession).mockReturnValue(true);
        const row = { sourceId: 0, targetParam: 1, amount: 0.9 };
        const patch = { mix: 0.5, modAssignments: [row] };

        updateDevicePatch('t1', 'd1', patch);

        expect(audioEngine.updateDevicePatch).toHaveBeenCalledWith('t1', 'd1', patch);
        expect(sendNativeDeviceParameters).toHaveBeenCalledWith({
            trackId: 't1',
            deviceId: 'd1',
            values: { mix: 0.5 },
            modAssignments: [row],
        });
    });

    // A malformed table must never travel as a partial or coerced one — the
    // native send leaves the engine's routing untouched, exactly as an absent
    // table does.
    it('sends no modAssignments for a malformed table, leaving the patch write otherwise unchanged', () => {
        projectHolding(createDevice({ id: 'd1', type: 'bacteria' }));
        vi.mocked(isDeviceCarriedByNativeSession).mockReturnValue(true);
        const patch = { mix: 0.5, modAssignments: 'not a table' };

        updateDevicePatch('t1', 'd1', patch);

        expect(sendNativeDeviceParameters).toHaveBeenCalledWith({
            trackId: 't1',
            deviceId: 'd1',
            values: { mix: 0.5 },
        });
        const sent = vi.mocked(sendNativeDeviceParameters).mock.calls[0]?.[0];
        expect(sent).not.toHaveProperty('modAssignments');
    });

    it('keeps the web write for a carried device the engine builds no built-in body for', () => {
        projectHolding(
            createDevice({
                id: 'd1',
                name: 'Pro-Q',
                type: 'external-plugin',
                externalPluginId: 'clap:com.example.eq',
                externalInstanceId: 'inst-1',
            })
        );
        vi.mocked(isDeviceCarriedByNativeSession).mockReturnValue(true);
        const patch = { threshold: 0.5 };

        updateDevicePatch('t1', 'd1', patch);

        expect(audioEngine.updateDevicePatch).toHaveBeenCalledWith('t1', 'd1', patch);
        expect(sendNativeDeviceParameters).not.toHaveBeenCalled();
    });
});

describe('native Grinder model patch route', () => {
    it('keeps the Web Audio twin current and carries every model byte with its scalar gesture', () => {
        projectHolding(createDevice({ id: 'd-nam', type: 'grinder' }));
        vi.mocked(isDeviceCarriedByNativeSession).mockReturnValue(true);
        vi.mocked(sendNativeDeviceParameters).mockClear();
        const patch = {
            gain: 7,
            neuralModelMode: 'imported',
            modelJson: '{"architecture":"Linear","weights":[0.5]}',
            profile: { modelDigest: 'hint' },
        };
        updateDevicePatch('t1', 'd-nam', patch);
        expect(audioEngine.updateDevicePatch).toHaveBeenCalledWith('t1', 'd-nam', patch);
        expect(sendNativeGrinderNeuralPatch).toHaveBeenCalledWith({
            kind: 'write',
            trackId: 't1',
            deviceId: 'd-nam',
            modelJson: patch.modelJson,
            values: { gain: 7, neuralModelMode: 1 },
        });
        expect(sendNativeDeviceParameters).not.toHaveBeenCalled();
        updateDevicePatch('t1', 'd-nam', { neuralModelMode: 'builtin', neuralModelSlot: 1 });
        expect(sendNativeGrinderNeuralPatch).toHaveBeenLastCalledWith({
            kind: 'write',
            trackId: 't1',
            deviceId: 'd-nam',
            modelJson: null,
            values: { neuralModelSlot: 1, neuralModelMode: 0 },
        });
    });

    it('writes only the Web Audio node and skips native delivery when webOnly is true', () => {
        projectHolding(createDevice({ id: 'd-nam-web', type: 'grinder' }));
        vi.mocked(isDeviceCarriedByNativeSession).mockReturnValue(true);
        vi.mocked(audioEngine.updateDevicePatch).mockClear();
        vi.mocked(sendNativeGrinderNeuralPatch).mockClear();
        vi.mocked(sendNativeDeviceParameters).mockClear();
        const patch = {
            neuralModelMode: 'imported',
            modelJson: '{"architecture":"Linear","weights":[0.5]}',
            profile: { modelDigest: 'hint' },
        };

        updateDevicePatch('t1', 'd-nam-web', patch, { webOnly: true });

        expect(audioEngine.updateDevicePatch).toHaveBeenCalledExactlyOnceWith('t1', 'd-nam-web', patch);
        expect(sendNativeGrinderNeuralPatch).not.toHaveBeenCalled();
        expect(sendNativeDeviceParameters).not.toHaveBeenCalled();

        vi.mocked(audioEngine.updateDevicePatch).mockClear();
        const builtinPatch = { neuralModelMode: 'builtin', neuralModelSlot: 2 };
        updateDevicePatch('t1', 'd-nam-web', builtinPatch, { webOnly: true });

        expect(audioEngine.updateDevicePatch).toHaveBeenCalledExactlyOnceWith('t1', 'd-nam-web', builtinPatch);
        expect(sendNativeGrinderNeuralPatch).not.toHaveBeenCalled();
        expect(sendNativeDeviceParameters).not.toHaveBeenCalled();
    });

    it('projects profile neuralCustom scalars and conv weights onto native set-grinder-model when unloading to model-less imported', () => {
        projectHolding(createDevice({ id: 'd-nam-legacy', type: 'grinder' }));
        vi.mocked(isDeviceCarriedByNativeSession).mockReturnValue(true);
        vi.mocked(audioEngine.updateDevicePatch).mockClear();
        vi.mocked(sendNativeGrinderNeuralPatch).mockClear();
        vi.mocked(sendNativeDeviceParameters).mockClear();

        const patch = {
            neuralModelMode: 'imported',
            neuralCustomInputDrive: 3.7,
            profile: {
                derivedFrom: 'nam',
                sourceArchitecture: 'unknown',
                sourceSampleRate: 0,
                sourceWeightCount: 0,
                preferredTier: 'lite',
                inputDrive: 2.1,
                asymmetry: -0.15,
                outputTrim: 0.85,
                contourMix: 0.4,
                recurrentBias: 0.05,
                convWeights: [
                    [0.1, -0.2, 0.3],
                    [0.4, 0.5, -0.6],
                ],
                model: null,
                modelDigest: null,
            },
        };

        updateDevicePatch('t1', 'd-nam-legacy', patch);

        expect(audioEngine.updateDevicePatch).toHaveBeenCalledExactlyOnceWith('t1', 'd-nam-legacy', patch);
        expect(sendNativeGrinderNeuralPatch).toHaveBeenCalledExactlyOnceWith({
            kind: 'write',
            trackId: 't1',
            deviceId: 'd-nam-legacy',
            modelJson: null,
            values: {
                neuralCustomTier: 1,
                neuralCustomInputDrive: 3.7,
                neuralCustomAsymmetry: -0.15,
                neuralCustomOutputTrim: 0.85,
                neuralCustomContourMix: 0.4,
                neuralCustomLstmBias: 0.05,
                neuralCustomConvWeight0_0: 0.1,
                neuralCustomConvWeight0_1: -0.2,
                neuralCustomConvWeight0_2: 0.3,
                neuralCustomConvWeight1_0: 0.4,
                neuralCustomConvWeight1_1: 0.5,
                neuralCustomConvWeight1_2: -0.6,
                neuralModelMode: 1,
            },
        });
        expect(sendNativeDeviceParameters).not.toHaveBeenCalled();
    });
});
