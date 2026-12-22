import { describe, expect, it } from 'vitest';

import { TrackDummy } from '../../__tests__/TrackDummy';
import { keepLiveSaveWrittenFields, withSaveWrittenDeviceFieldsFrom } from '../SaveWrittenDeviceFields';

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

describe('keepLiveSaveWrittenFields', () => {
    const device = { id: 'device-1', type: 'external', name: 'Reverb', bypassed: false, parameterValues: {} };

    it("takes the live device's save-written fields and everything else from the restored one", () => {
        const restored = TrackDummy.create({ devices: [{ ...device, externalStateChunk: 'b2xk' }] });
        const live = TrackDummy.create({ devices: [{ ...device, bypassed: true, ...source }] });

        const [track] = keepLiveSaveWrittenFields([restored], [live]);

        expect(track?.devices).toEqual([{ ...device, ...source }]);
    });

    it('leaves a device with no live counterpart as the snapshot holds it', () => {
        const restored = TrackDummy.create({ devices: [{ ...device, externalStateChunk: 'b2xk' }] });

        const [track] = keepLiveSaveWrittenFields([restored], [TrackDummy.create()]);

        expect(track?.devices).toEqual(restored.devices);
    });
});
