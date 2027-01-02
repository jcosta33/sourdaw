import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadPlugin as loadPluginFromHost } from '../../../repositories/pluginBridge/loadPlugin';
import { readVst3AuxOutputs } from '../../../repositories/pluginBridge/readVst3AuxOutputs';
import { activateExternalPlugin } from '../activateExternalPlugin';
import { clearLoadedExternalPlugins } from '../clearLoadedExternalPlugins';
import { forgetRetiredPluginInstances } from '../forgetRetiredPluginInstances';
import { listVst3AuxOutputs } from '../listVst3AuxOutputs';

vi.mock('../../../repositories/pluginBridge/loadPlugin', () => ({ loadPlugin: vi.fn() }));
vi.mock('../../../repositories/pluginBridge/readVst3AuxOutputs', () => ({ readVst3AuxOutputs: vi.fn() }));

const INSTANCE_ID = 'loaded-vst3-instrument';
const PLUGIN_ID = 'vst3:fixture.instrument';
const MONO_RETURN = { portName: 'Mono Return', layoutWitness: '57', channelCount: 1 as const };
const LOADED_INSTRUMENT = {
    instance_id: INSTANCE_ID,
    plugin_id: PLUGIN_ID,
    name: 'VST3 Instrument',
    parameters: [],
    is_active: true,
    latency_samples: 0,
    latency_ms: 0,
    tail_samples: 0,
    tail_sequence: 0,
    engine_plugin_id: 1,
};

async function activateInstrument() {
    vi.mocked(loadPluginFromHost).mockResolvedValueOnce(LOADED_INSTRUMENT);
    const activation = await activateExternalPlugin({ pluginId: PLUGIN_ID, instanceId: INSTANCE_ID });
    expect(activation.status).toBe('active');
    expect(loadPluginFromHost).toHaveBeenLastCalledWith(PLUGIN_ID, INSTANCE_ID);
}

describe('listVst3AuxOutputs', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        clearLoadedExternalPlugins();
    });

    afterEach(clearLoadedExternalPlugins);

    it('does not ask the host for outputs when the instrument has not been loaded', async () => {
        await expect(listVst3AuxOutputs(INSTANCE_ID)).resolves.toEqual({
            outputs: [],
            reason: 'The plug-in is not loaded.',
        });
        expect(readVst3AuxOutputs).not.toHaveBeenCalled();
    });

    it(
        'returns the declared output port names, layout witnesses, and channel counts of the active instrument',
        async () => {
        await activateInstrument();
        const outputs = [{ portName: 'Return B', layoutWitness: '57', channelCount: 2 as const }, MONO_RETURN];
        vi.mocked(readVst3AuxOutputs).mockResolvedValueOnce(outputs);

        await expect(listVst3AuxOutputs(INSTANCE_ID)).resolves.toEqual({ outputs, reason: null });
        expect(readVst3AuxOutputs).toHaveBeenCalledExactlyOnceWith(INSTANCE_ID);
    });

    it('surfaces the reason a native output read was refused', async () => {
        await activateInstrument();
        vi.mocked(readVst3AuxOutputs).mockRejectedValueOnce(
            new TypeError('The native VST3 auxiliary output list is unavailable.')
        );

        await expect(listVst3AuxOutputs(INSTANCE_ID)).resolves.toEqual({
            outputs: [],
            reason: 'The native VST3 auxiliary output list is unavailable.',
        });
        expect(readVst3AuxOutputs).toHaveBeenCalledExactlyOnceWith(INSTANCE_ID);
    });

    it('discards a delayed read after retirement and reactivation using the same instance ID', async () => {
        await activateInstrument();
        const delayed = Promise.withResolvers<(typeof MONO_RETURN)[]>();
        vi.mocked(readVst3AuxOutputs).mockReturnValueOnce(delayed.promise);

        const oldRead = listVst3AuxOutputs(INSTANCE_ID);
        expect(readVst3AuxOutputs).toHaveBeenCalledExactlyOnceWith(INSTANCE_ID);
        forgetRetiredPluginInstances([INSTANCE_ID]);
        await activateInstrument();

        delayed.resolve([MONO_RETURN]);
        await expect(oldRead).resolves.toEqual({
            outputs: [],
            reason: 'The loaded plug-in changed. Select a current output.',
        });
        const current = [{ ...MONO_RETURN, layoutWitness: '58' }];
        vi.mocked(readVst3AuxOutputs).mockResolvedValueOnce(current);
        await expect(listVst3AuxOutputs(INSTANCE_ID)).resolves.toEqual({ outputs: current, reason: null });
    });
});
