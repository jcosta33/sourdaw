import { describe, expect, it } from 'vitest';

import { BUILTIN_DEVICE_TYPES } from '#/utils/builtinDeviceTypes';

import { tracksDevicePatchOwner } from '../DevicePatchOwnerTrackingByDeviceType';

describe('tracksDevicePatchOwner', () => {
    it.each(BUILTIN_DEVICE_TYPES.map((type) => [type, type === 'grinder']))('answers %s with %s', (type, expected) => {
        expect(tracksDevicePatchOwner(type)).toBe(expected);
    });

    it.each([
        undefined,
        'Grinder',
        'GRINDER',
        'grinder-x',
        'builtin-grinder',
        'external-plugin',
        'faust-grinder',
        'builtin-drum-machine-x',
        'builtin-synth-x',
        'Knead',
        '',
        'constructor',
        '__proto__',
        'toString',
        'hasOwnProperty',
    ])('does not track %j', (type) => {
        expect(tracksDevicePatchOwner(type)).toBe(false);
    });

    it.each([null, 7, true, {}, ['grinder']])('does not track the malformed raw type %j', (type) => {
        expect(tracksDevicePatchOwner(type)).toBe(false);
    });
});
