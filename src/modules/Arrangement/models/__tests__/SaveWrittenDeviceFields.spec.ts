import { describe, expect, it } from 'vitest';

import { withSaveWrittenDeviceFieldsFrom } from '../SaveWrittenDeviceFields';

const source = { externalStateChunk: 'c2F2ZWQ=', externalPluginPortableId: 'clap:com.vendor.reverb' };

describe('withSaveWrittenDeviceFieldsFrom', () => {
    it.each([
        ['no save-written field', {}],
        ['only a portable id', { externalPluginPortableId: 'clap:com.vendor.old' }],
        ['only a chunk', { externalStateChunk: 'b2xk' }],
    ])('writes the chunk then the portable id onto a device with %s', (_name, held) => {
        const result = withSaveWrittenDeviceFieldsFrom({ id: 'device-1', ...held }, source);

        expect(Object.entries(result)).toEqual([['id', 'device-1'], ...Object.entries(source)]);
    });
});
