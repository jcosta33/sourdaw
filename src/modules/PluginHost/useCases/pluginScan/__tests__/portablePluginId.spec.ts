import { describe, expect, it } from 'vitest';

import { ScannedPluginDummy } from '../../../__tests__/ScannedPluginDummy';
import { buildPortablePluginId } from '../buildPortablePluginId';

describe('buildPortablePluginId', () => {
    it.each([
        ['clap', 'com.vendor.reverb', 'clap:com.vendor.reverb'],
        ['vst3', '1122334455667788AABBCCDDEEFF0011', 'vst3:1122334455667788AABBCCDDEEFF0011'],
        ['clap', ' Com.Vendor:Reverb:2 ', 'clap: Com.Vendor:Reverb:2 '],
    ])('writes the %s descriptor id %j exactly as scanned', (format, descriptorId, expected) => {
        const plugin = ScannedPluginDummy.create({ format, descriptor_id: descriptorId });

        expect(buildPortablePluginId(plugin)).toBe(expected);
    });

    it.each([
        ['an empty descriptor id', { descriptor_id: '' }],
        ['an empty format', { format: '' }],
    ])('gives none for %s', (_name, overrides) => {
        expect(buildPortablePluginId(ScannedPluginDummy.create(overrides))).toBeUndefined();
    });
});
