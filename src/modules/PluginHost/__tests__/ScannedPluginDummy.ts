import { type ScannedPlugin } from '../models/ScannedPlugin';

export const ScannedPluginDummy = {
    create: (overrides?: Partial<ScannedPlugin>): ScannedPlugin => ({
        id: 'path-hash-1',
        name: 'Reverb',
        vendor: 'Vendor',
        format: 'clap',
        category: 'effect',
        path: '/plugins/reverb.clap',
        version: '1.0.0',
        descriptor_id: 'com.vendor.reverb',
        num_inputs: 2,
        num_outputs: 2,
        num_parameters: 0,
        has_custom_ui: true,
        ...overrides,
    }),
};
