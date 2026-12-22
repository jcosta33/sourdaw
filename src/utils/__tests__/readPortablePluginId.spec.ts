import { describe, expect, it } from 'vitest';

import { readPortablePluginId } from '../readPortablePluginId';

describe('readPortablePluginId', () => {
    it('keeps the stored text of a portable id', () => {
        expect(readPortablePluginId('clap:urn:vendor:reverb')).toBe('clap:urn:vendor:reverb');
    });

    it.each([undefined, null, 42, '', 'com.vendor.reverb', 'clap:'])('reads none from %j', (value) => {
        expect(readPortablePluginId(value)).toBeUndefined();
    });
});
