import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadPlugin as loadPluginFromHost } from '../../../repositories/pluginBridge/loadPlugin';
import { readClapAuxOutputs } from '../../../repositories/pluginBridge/readClapAuxOutputs';
import { activateExternalPlugin } from '../activateExternalPlugin';
import { clearLoadedExternalPlugins } from '../clearLoadedExternalPlugins';
import { forgetRetiredPluginInstances } from '../forgetRetiredPluginInstances';
import { listClapAuxOutputs } from '../listClapAuxOutputs';

vi.mock('../../../repositories/pluginBridge/loadPlugin', () => ({ loadPlugin: vi.fn() }));
vi.mock('../../../repositories/pluginBridge/readClapAuxOutputs', () => ({ readClapAuxOutputs: vi.fn() }));

const INSTANCE_ID = 'loaded-instrument';
const PLUGIN_ID = 'clap:fixture.instrument';
const RETURN_A = { portId: 12, name: 'Return A', layoutWitness: '57', channelCount: 1 as const };
const LOADED_INSTRUMENT = {
    instance_id: INSTANCE_ID,
    plugin_id: PLUGIN_ID,
    name: 'Instrument',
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

describe('listClapAuxOutputs', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        clearLoadedExternalPlugins();
    });

    afterEach(clearLoadedExternalPlugins);

    it('does not ask the host for outputs when the instrument has not been loaded', async () => {
        await expect(listClapAuxOutputs(INSTANCE_ID)).resolves.toEqual({
            outputs: [],
            reason: 'The plug-in is not loaded.',
        });
        expect(readClapAuxOutputs).not.toHaveBeenCalled();
    });

    it('returns the declared output IDs, names and layout witness of the active instrument', async () => {
        await activateInstrument();
        const outputs = [{ portId: 13, name: 'Return B', layoutWitness: '57', channelCount: 2 as const }, RETURN_A];
        vi.mocked(readClapAuxOutputs).mockResolvedValueOnce(outputs);

        await expect(listClapAuxOutputs(INSTANCE_ID)).resolves.toEqual({ outputs, reason: null });
        expect(readClapAuxOutputs).toHaveBeenCalledExactlyOnceWith(INSTANCE_ID);
    });

    it('surfaces the reason a native output read was refused', async () => {
        await activateInstrument();
        vi.mocked(readClapAuxOutputs).mockRejectedValueOnce(
            new TypeError('The native CLAP auxiliary output list is unavailable.')
        );

        await expect(listClapAuxOutputs(INSTANCE_ID)).resolves.toEqual({
            outputs: [],
            reason: 'The native CLAP auxiliary output list is unavailable.',
        });
        expect(readClapAuxOutputs).toHaveBeenCalledExactlyOnceWith(INSTANCE_ID);
    });

    it('discards a delayed read after retirement and reactivation using the same instance ID', async () => {
        await activateInstrument();
        const delayed = Promise.withResolvers<(typeof RETURN_A)[]>();
        vi.mocked(readClapAuxOutputs).mockReturnValueOnce(delayed.promise);

        const oldRead = listClapAuxOutputs(INSTANCE_ID);
        expect(readClapAuxOutputs).toHaveBeenCalledExactlyOnceWith(INSTANCE_ID);
        forgetRetiredPluginInstances([INSTANCE_ID]);
        await activateInstrument();

        delayed.resolve([RETURN_A]);
        await expect(oldRead).resolves.toEqual({
            outputs: [],
            reason: 'The loaded plug-in changed. Select a current output.',
        });
        const current = [{ ...RETURN_A, layoutWitness: '58' }];
        vi.mocked(readClapAuxOutputs).mockResolvedValueOnce(current);
        await expect(listClapAuxOutputs(INSTANCE_ID)).resolves.toEqual({ outputs: current, reason: null });
    });
});
