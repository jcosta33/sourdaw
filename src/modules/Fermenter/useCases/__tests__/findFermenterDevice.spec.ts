import { describe, expect, it } from 'vitest';

import { findFermenterDevice } from '../findFermenterDevice';

describe('findFermenterDevice', () => {
    it('returns the first Fermenter device in list order and no other type', () => {
        const devices = [
            { id: 'eq', type: 'builtin-eq' },
            { id: 'f2', type: 'fermenter' },
            { id: 'f1', type: 'fermenter' },
        ];
        expect(findFermenterDevice(devices)?.id).toBe('f2');
    });

    it.each([
        'Fermenter',
        'FERMENTER',
        'builtin-fermenter',
        '',
        'external-plugin',
        'constructor',
        '__proto__',
        'toString',
    ])('does not claim a device of type %j', (type) => {
        expect(findFermenterDevice([{ id: 'd', type }])).toBeUndefined();
    });

    it('returns undefined for an empty device list', () => {
        expect(findFermenterDevice([])).toBeUndefined();
    });
});
