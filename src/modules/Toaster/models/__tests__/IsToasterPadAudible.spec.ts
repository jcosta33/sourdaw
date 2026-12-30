import { describe, expect, it } from 'vitest';

import { isToasterPadAudible } from '../IsToasterPadAudible';
import { createDefaultKit, type PadState } from '../ToasterKit';

function pads(changes: Record<number, Partial<PadState>>): PadState[] {
    return createDefaultKit().pads.map((pad, index) => ({ ...pad, ...changes[index] }));
}

describe('isToasterPadAudible', () => {
    it('lets every pad sound while none is muted or soloed', () => {
        expect(isToasterPadAudible(pads({}), 3)).toBe(true);
    });

    it('silences a muted pad, soloed or not', () => {
        expect(isToasterPadAudible(pads({ 1: { muted: true } }), 1)).toBe(false);
        expect(isToasterPadAudible(pads({ 1: { muted: true, soloed: true } }), 1)).toBe(false);
    });

    it('lets only the soloed pads sound while any pad is soloed', () => {
        const soloed = pads({ 2: { soloed: true } });

        expect(isToasterPadAudible(soloed, 2)).toBe(true);
        expect(isToasterPadAudible(soloed, 0)).toBe(false);
    });

    it('has nothing to sound for a pad that is not there', () => {
        expect(isToasterPadAudible(pads({}), 99)).toBe(false);
    });
});
