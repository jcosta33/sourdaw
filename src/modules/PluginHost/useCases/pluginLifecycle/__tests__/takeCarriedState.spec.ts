import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ScannedPluginDummy } from '../../../__tests__/ScannedPluginDummy';
import { defaultPluginScanState, pluginScanStore } from '../../../stores/pluginScanStore';
import { carriedExternalPluginStateFence, carriedExternalPluginStates } from '../carriedExternalPluginStates';
import { takeCarriedState } from '../takeCarriedState';

const mocks = vi.hoisted(() => ({
    warn: vi.fn<(message: string) => void>(),
    notify: vi.fn<(message: string, kind: string) => void>(),
}));

vi.mock('#/infra/logger/appLogger', () => ({ logger: { warn: mocks.warn } }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notify }));

const PORTABLE_ID = 'clap:com.vendor.reverb';
const OTHER_PORTABLE_ID = 'clap:com.vendor.other';
const device = { pluginId: 'row-a', pluginName: 'Big Reverb' };
const atSavedPath = { portableId: PORTABLE_ID, foundElsewhere: false };
const elsewhere = { portableId: PORTABLE_ID, foundElsewhere: true };
const carried = { pluginId: 'row-a', portableId: PORTABLE_ID, stateChunk: 'bGl2ZQ==' };

describe('takeCarriedState', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        carriedExternalPluginStateFence.dropAll();
        pluginScanStore.set(defaultPluginScanState);
    });

    it('answers the carry of the same plugin and advances the slot, keeping the entry', () => {
        carriedExternalPluginStates.set('instance-1', carried);

        expect(takeCarriedState('instance-1', device, atSavedPath)).toBe(carried);
        expect(carriedExternalPluginStateFence.slotVersion('instance-1')).toBe(1);
        expect(carriedExternalPluginStates.get('instance-1')).toBe(carried);
    });

    it('advances the slot when there is no carry', () => {
        expect(takeCarriedState('instance-1', device, atSavedPath)).toBeUndefined();
        expect(carriedExternalPluginStateFence.slotVersion('instance-1')).toBe(1);
    });

    it('drops a carry from another project id', () => {
        carriedExternalPluginStates.set('instance-1', carried);

        expect(takeCarriedState('instance-1', { ...device, pluginId: 'row-b' }, atSavedPath)).toBeUndefined();
        expect(carriedExternalPluginStates.has('instance-1')).toBe(false);
        expect(mocks.notify).not.toHaveBeenCalled();
    });

    it.each([
        ['loaded at the saved id, the carry naming another plugin', false, OTHER_PORTABLE_ID],
        ['loaded at the saved id, the carry naming none', false, undefined],
        ['found elsewhere, the carry naming the plugin loaded', true, PORTABLE_ID],
    ])('keeps the carry when %s', (_name, foundElsewhere, carriedPortableId) => {
        const entry = { ...carried, portableId: carriedPortableId };
        carriedExternalPluginStates.set('instance-1', entry);

        const loaded = foundElsewhere ? elsewhere : atSavedPath;

        expect(takeCarriedState('instance-1', device, loaded)).toBe(entry);
        expect(carriedExternalPluginStates.get('instance-1')).toBe(entry);
        expect(mocks.notify).not.toHaveBeenCalled();
    });

    it.each([
        ['naming another plugin, by its scanned name', OTHER_PORTABLE_ID, 'Other Reverb'],
        ['naming no plugin, beside a scanned row with no descriptor id', undefined, 'another plugin'],
    ])('drops a carry %s when found elsewhere, and says so', (_name, carriedPortableId, lostName) => {
        pluginScanStore.set({
            ...defaultPluginScanState,
            scannedPlugins: [
                ScannedPluginDummy.create({ id: 'path-hash-2', name: 'Unrelated', descriptor_id: '' }),
                ScannedPluginDummy.create({ name: 'Other Reverb', descriptor_id: 'com.vendor.other' }),
            ],
        });
        carriedExternalPluginStates.set('instance-1', { ...carried, portableId: carriedPortableId });

        expect(takeCarriedState('instance-1', device, elsewhere)).toBeUndefined();
        expect(carriedExternalPluginStates.has('instance-1')).toBe(false);
        expect(mocks.notify.mock.calls).toEqual([
            [
                `Unsaved edits in ${lostName} could not be restored, because Big Reverb is loaded in its place.`,
                'warning',
            ],
        ]);
        expect(mocks.warn).toHaveBeenCalledOnce();
    });
});
