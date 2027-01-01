import { describe, expect, it } from 'vitest';

import { BUILTIN_DEVICE_TYPES } from '#/utils/builtinDeviceTypes';

import { deviceStateSignatureKind } from '../DeviceStateSignatureByDeviceType';

describe('deviceStateSignatureKind', () => {
    const projections: Partial<Record<string, string>> = {
        bacteria: 'bacteria-projection',
        'grand-boule': 'grand-boule-projection',
    };
    it.each(BUILTIN_DEVICE_TYPES.map((type) => [type, projections[type] ?? 'raw']))(
        'answers %s with %s',
        (type, expected) => {
            expect(deviceStateSignatureKind(type)).toBe(expected);
        }
    );

    it.each([
        'Grand-Boule',
        'GRAND-BOULE',
        'grand-boule-x',
        'builtin-grand-boule',
        'external-plugin',
        'faust-grand-boule',
        'builtin-drum-machine-x',
        'builtin-synth-x',
        'Knead',
        '',
        'constructor',
        '__proto__',
        'toString',
        'hasOwnProperty',
    ])('signs %j raw', (type) => {
        expect(deviceStateSignatureKind(type)).toBe('raw');
    });
});
