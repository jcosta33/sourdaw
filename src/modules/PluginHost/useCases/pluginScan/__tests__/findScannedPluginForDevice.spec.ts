import { describe, expect, it } from 'vitest';

import { ScannedPluginDummy } from '../../../__tests__/ScannedPluginDummy';
import { findScannedPluginForDevice } from '../findScannedPluginForDevice';

const SAVED_ID = 'path-hash-old';
const PORTABLE_ID = 'clap:com.vendor.reverb';

const moved = ScannedPluginDummy.create({ id: 'path-hash-new' });
const unrelatedAtSavedPath = ScannedPluginDummy.create({ id: SAVED_ID, descriptor_id: 'com.vendor.other' });
const sameAtSavedPath = ScannedPluginDummy.create({ id: SAVED_ID });

describe('findScannedPluginForDevice', () => {
    it('prefers the row matching both the saved id and the portable id', () => {
        const found = findScannedPluginForDevice(
            { externalPluginId: SAVED_ID, externalPluginPortableId: PORTABLE_ID },
            [moved, sameAtSavedPath]
        );

        expect(found).toBe(sameAtSavedPath);
    });

    it('finds the original by portable id over a different plugin at the saved path', () => {
        const found = findScannedPluginForDevice(
            { externalPluginId: SAVED_ID, externalPluginPortableId: PORTABLE_ID },
            [unrelatedAtSavedPath, moved]
        );

        expect(found).toBe(moved);
    });

    it.each([
        ['changed its own id', 'com.vendor.reverb2'],
        ['was scanned with an empty id', ''],
    ])('keeps loading the plugin at the saved path that %s', (_name, descriptorId) => {
        const row = ScannedPluginDummy.create({ id: SAVED_ID, descriptor_id: descriptorId });

        const found = findScannedPluginForDevice(
            { externalPluginId: SAVED_ID, externalPluginPortableId: PORTABLE_ID },
            [row]
        );

        expect(found).toBe(row);
    });

    it.each([
        ['another format', ScannedPluginDummy.create({ id: 'vst3-row', format: 'vst3' })],
        ['a differently cased id', ScannedPluginDummy.create({ id: 'x', descriptor_id: 'com.vendor.Reverb' })],
        ['an unsupported format', ScannedPluginDummy.create({ id: SAVED_ID, format: 'au' })],
    ])('matches nothing in %s', (_name, row) => {
        const found = findScannedPluginForDevice(
            { externalPluginId: SAVED_ID, externalPluginPortableId: PORTABLE_ID },
            [row]
        );

        expect(found).toBeUndefined();
    });

    it('matches a saved id that is a descriptor id, preferring a row whose id it is', () => {
        const byDescriptor = ScannedPluginDummy.create({ id: 'hash-a', descriptor_id: SAVED_ID });
        const byId = ScannedPluginDummy.create({ id: SAVED_ID, descriptor_id: 'com.vendor.other' });

        expect(findScannedPluginForDevice({ externalPluginId: SAVED_ID }, [byDescriptor])).toBe(byDescriptor);
        expect(findScannedPluginForDevice({ externalPluginId: SAVED_ID }, [byDescriptor, byId])).toBe(byId);
    });

    it('matches nothing for a device with no saved id and no portable id', () => {
        expect(findScannedPluginForDevice({}, [moved])).toBeUndefined();
    });
});
