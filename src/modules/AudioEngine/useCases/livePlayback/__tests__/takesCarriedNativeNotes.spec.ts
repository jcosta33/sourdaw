import { describe, expect, it } from 'vitest';

import { soundsNativeNotes } from '../soundsNativeNotes';
import { takesCarriedNativeNotes } from '../takesCarriedNativeNotes';

describe('takesCarriedNativeNotes', () => {
    // Crumbs has no engine body, so `soundsNativeNotes` is false for it; the
    // carried sampler still takes live notes through its own note store.
    it('answers true for the exact Crumbs id although no engine body sounds notes for it', () => {
        expect(soundsNativeNotes('builtin-crumbs')).toBe(false);
        expect(takesCarriedNativeNotes('builtin-crumbs')).toBe(true);
    });

    it.each(['fermenter', 'Fermenter', 'grand-boule', 'levain'])(
        'answers true for %j, a body that sounds notes',
        (type) => {
            expect(takesCarriedNativeNotes(type)).toBe(true);
        }
    );

    it.each([
        'Builtin-Crumbs',
        'builtin-crumbs-x',
        'crumbs',
        'knead',
        'yeast',
        'external-plugin',
        '',
        'constructor',
        '__proto__',
        'toString',
    ])('answers false for %j', (type) => {
        expect(takesCarriedNativeNotes(type)).toBe(false);
    });
});
