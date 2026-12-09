import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { desktopInvoke } from '#/utils/desktopBridge';

import { activateExternalPlugin } from '../activateExternalPlugin';
import { clearLoadedExternalPlugins } from '../clearLoadedExternalPlugins';
import { forgetRetiredPluginInstances } from '../forgetRetiredPluginInstances';
import { listClapAuxOutputs } from '../listClapAuxOutputs';

vi.mock('#/utils/desktopBridge', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/utils/desktopBridge')>()),
    desktopInvoke: vi.fn(),
    desktopListen: vi.fn(async () => () => undefined),
    isDesktopRuntime: () => true,
}));

const INSTANCE_ID = 'loaded-instrument';
const PLUGIN_ID = 'clap:fixture.instrument';
const RETURN_A = { portId: 12, name: 'Return A', layoutWitness: '57' };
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
    vi.mocked(desktopInvoke).mockResolvedValueOnce(LOADED_INSTRUMENT);
    const activation = await activateExternalPlugin({ pluginId: PLUGIN_ID, instanceId: INSTANCE_ID });
    expect(activation.status).toBe('active');
    expect(desktopInvoke).toHaveBeenLastCalledWith('load_plugin', { pluginId: PLUGIN_ID, instanceId: INSTANCE_ID });
}

describe('listClapAuxOutputs', () => {
    beforeEach(() => {
        vi.mocked(desktopInvoke).mockReset();
        clearLoadedExternalPlugins();
    });

    afterEach(clearLoadedExternalPlugins);

    it('avoids the native bridge when the instrument has not been loaded', async () => {
        await expect(listClapAuxOutputs(INSTANCE_ID)).resolves.toEqual({
            outputs: [],
            reason: 'The plug-in is not loaded.',
        });
        expect(desktopInvoke).not.toHaveBeenCalled();
    });

    it('returns the declared output IDs, names and layout witness of the active instrument', async () => {
        await activateInstrument();
        const outputs = [{ portId: 13, name: 'Return B', layoutWitness: '57' }, RETURN_A];
        vi.mocked(desktopInvoke).mockResolvedValueOnce(outputs);

        await expect(listClapAuxOutputs(INSTANCE_ID)).resolves.toEqual({ outputs, reason: null });
        expect(desktopInvoke).toHaveBeenLastCalledWith('read_clap_aux_outputs', { instanceId: INSTANCE_ID });
    });

    it.each([
        { description: 'a malformed port beside a valid port', reply: [RETURN_A, { ...RETURN_A, layoutWitness: '0' }] },
        { description: 'more ports than the IPC contract allows', reply: Array.from({ length: 65 }, () => RETURN_A) },
    ])('refuses the complete result for $description', async ({ reply }) => {
        await activateInstrument();
        vi.mocked(desktopInvoke).mockResolvedValueOnce(reply);

        await expect(listClapAuxOutputs(INSTANCE_ID)).resolves.toEqual({
            outputs: [],
            reason: 'The native CLAP auxiliary output list is unavailable.',
        });
        expect(desktopInvoke).toHaveBeenLastCalledWith('read_clap_aux_outputs', { instanceId: INSTANCE_ID });
    });

    it('discards a delayed read after retirement and reactivation using the same instance ID', async () => {
        await activateInstrument();
        const delayed = Promise.withResolvers<(typeof RETURN_A)[]>();
        vi.mocked(desktopInvoke).mockReturnValueOnce(delayed.promise);

        const oldRead = listClapAuxOutputs(INSTANCE_ID);
        expect(desktopInvoke).toHaveBeenLastCalledWith('read_clap_aux_outputs', { instanceId: INSTANCE_ID });
        forgetRetiredPluginInstances([INSTANCE_ID]);
        await activateInstrument();

        delayed.resolve([RETURN_A]);
        await expect(oldRead).resolves.toEqual({
            outputs: [],
            reason: 'The loaded plug-in changed. Select a current output.',
        });
        const current = [{ ...RETURN_A, layoutWitness: '58' }];
        vi.mocked(desktopInvoke).mockResolvedValueOnce(current);
        await expect(listClapAuxOutputs(INSTANCE_ID)).resolves.toEqual({ outputs: current, reason: null });
    });
});
