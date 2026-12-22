import { describe, expect, it } from 'vitest';

import { parsePortablePluginId } from '../parsePortablePluginId';

describe('parsePortablePluginId', () => {
    it('splits on the first colon only', () => {
        expect(parsePortablePluginId('clap:urn:vendor:reverb')).toEqual({
            format: 'clap',
            descriptorId: 'urn:vendor:reverb',
        });
    });

    it.each([undefined, '', 'clap', ':com.vendor.reverb', 'clap:'])('gives none for %j', (text) => {
        expect(parsePortablePluginId(text)).toBeUndefined();
    });
});
