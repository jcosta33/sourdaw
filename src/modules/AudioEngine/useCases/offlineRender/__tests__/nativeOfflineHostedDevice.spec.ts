import { afterEach, describe, expect, it } from 'vitest';

import { defaultPluginScanState, pluginScanStore } from '#/modules/PluginHost/stores';

import { classifyNativeOfflineHostedDevice } from '../nativeOfflineHostedDevice';
import { readScannedPluginKind } from '../readScannedPluginKind';

describe('classifying a moved hosted plugin for offline render', () => {
    afterEach(() => {
        pluginScanStore.set(defaultPluginScanState);
    });

    it.each([
        ['reverb', 'effect'],
        ['instrument', 'instrument'],
    ])('classifies a %s row that only the portable id finds as %s', (category, verdict) => {
        pluginScanStore.set({
            ...defaultPluginScanState,
            scannedPlugins: [
                {
                    id: 'new-path',
                    descriptor_id: 'com.vendor.moved',
                    name: 'Moved',
                    vendor: 'Vendor',
                    format: 'clap',
                    category,
                    path: '/plugins/moved.clap',
                    version: '1.0',
                    num_inputs: 2,
                    num_outputs: 2,
                    num_parameters: 0,
                    has_custom_ui: false,
                },
            ],
        });
        const device = {
            type: 'external-plugin',
            externalPluginId: 'old-path',
            externalPluginPortableId: 'clap:com.vendor.moved',
            externalInstanceId: 'instance-1',
        };

        expect(
            classifyNativeOfflineHostedDevice(device, {
                loadedInstanceIds: new Set(['instance-1']),
                onDesktopRuntime: true,
                pluginKind: readScannedPluginKind,
            })
        ).toBe(verdict);
    });
});
