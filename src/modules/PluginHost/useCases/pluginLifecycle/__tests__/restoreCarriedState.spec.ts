import { beforeEach, describe, expect, it, vi } from 'vitest';

import { carriedExternalPluginStateFence, carriedExternalPluginStates } from '../carriedExternalPluginStates';
import { loadedExternalInstancePluginNames } from '../loadedExternalInstances';
import { restoreCarriedState } from '../restoreCarriedState';

const mocks = vi.hoisted(() => ({
    restorePluginState: vi.fn<(instanceId: string, stateChunk: string) => Promise<void>>(),
    notifyUser: vi.fn<(message: string, level?: string) => void>(),
    warn: vi.fn<(message: string, ...rest: unknown[]) => void>(),
}));

vi.mock('../restorePluginState', () => ({ restorePluginState: mocks.restorePluginState }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));
vi.mock('#/infra/logger/appLogger', () => ({ logger: { warn: mocks.warn } }));

const carried = { pluginId: 'row-a', stateChunk: 'bGl2ZQ==' };
const current = { isCurrentActivation: () => true, holdsInstance: () => true };

function restore(activation = current) {
    return restoreCarriedState('instance-1', 'row-a', carried, activation);
}

describe('restoreCarriedState', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        loadedExternalInstancePluginNames.clear();
        carriedExternalPluginStateFence.dropAll();
        carriedExternalPluginStates.set('instance-1', carried);
        mocks.restorePluginState.mockResolvedValue();
    });

    it('restores the carried chunk and keeps the entry for the activation to release', async () => {
        await expect(restore()).resolves.toBe('restored');

        expect(mocks.restorePluginState).toHaveBeenCalledWith('instance-1', 'bGl2ZQ==');
        expect(carriedExternalPluginStates.has('instance-1')).toBe(true);
    });

    it('reports an accepted restore a teardown overtook', async () => {
        await expect(restore({ ...current, isCurrentActivation: () => false })).resolves.toBe('overtaken');
    });

    it('drops a refused carry and tells the musician once', async () => {
        const refusal = new Error('state refused');
        mocks.restorePluginState.mockRejectedValue(refusal);

        await expect(restore()).resolves.toBe('rejected');

        expect(carriedExternalPluginStates.has('instance-1')).toBe(false);
        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining('could not restore'), refusal);
    });

    it('names the device in the notice, even when the name is forgotten while the restore runs', async () => {
        loadedExternalInstancePluginNames.set('instance-1', 'Poly Synth');
        mocks.restorePluginState.mockImplementation(() => {
            loadedExternalInstancePluginNames.clear();
            return Promise.reject(new Error('state refused'));
        });

        await restore();

        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Unsaved edits in Poly Synth could not be restored after the plugin was reloaded.',
            'warning'
        );
    });

    it('does not call a plugin with no device name by its id', async () => {
        mocks.restorePluginState.mockRejectedValue(new Error('state refused'));

        await restore();

        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Unsaved edits in a plugin could not be restored after the plugin was reloaded.',
            'warning'
        );
    });

    it('keeps a carry refused by an instance that is already gone', async () => {
        mocks.restorePluginState.mockRejectedValue(new Error('No plugin instance'));

        await expect(restore({ ...current, holdsInstance: () => false })).resolves.toBe('superseded');

        expect(carriedExternalPluginStates.has('instance-1')).toBe(true);
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });
});
