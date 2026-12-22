import { beforeEach, describe, expect, it } from 'vitest';

import { carriedExternalPluginStateFence, carriedExternalPluginStates } from '../carriedExternalPluginStates';
import { loadedExternalInstancePortableIds } from '../loadedExternalInstances';
import { takeCarriedState } from '../takeCarriedState';

const carried = { pluginId: 'row-a', portableId: 'clap:com.vendor.reverb', stateChunk: 'bGl2ZQ==' };

describe('takeCarriedState', () => {
    beforeEach(() => {
        carriedExternalPluginStateFence.dropAll();
        loadedExternalInstancePortableIds.clear();
    });

    it('answers the carry of the same plugin and advances the slot, keeping the entry', () => {
        carriedExternalPluginStates.set('instance-1', carried);

        expect(takeCarriedState('instance-1', 'row-a')).toBe(carried);
        expect(carriedExternalPluginStateFence.slotVersion('instance-1')).toBe(1);
        expect(carriedExternalPluginStates.get('instance-1')).toBe(carried);
    });

    it('advances the slot when there is no carry', () => {
        expect(takeCarriedState('instance-1', 'row-a')).toBeUndefined();
        expect(carriedExternalPluginStateFence.slotVersion('instance-1')).toBe(1);
    });

    it.each([
        ['another project id', 'row-b', 'clap:com.vendor.reverb'],
        ['another portable id', 'row-a', 'clap:com.vendor.delay'],
    ])('drops a carry from %s', (_name, pluginId, loadedPortableId) => {
        carriedExternalPluginStates.set('instance-1', carried);
        loadedExternalInstancePortableIds.set('instance-1', loadedPortableId);

        expect(takeCarriedState('instance-1', pluginId)).toBeUndefined();
        expect(carriedExternalPluginStates.has('instance-1')).toBe(false);
    });
});
