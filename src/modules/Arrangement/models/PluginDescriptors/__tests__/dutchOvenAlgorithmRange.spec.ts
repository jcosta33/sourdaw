import { describe, expect, it } from 'vitest';

import { NATIVE_DSP_DESCRIPTORS } from '../NativeDspDescriptors';

/**
 * Pins the declared range of the `dutch-oven` algorithm selector to the wire
 * values the product can actually produce.
 *
 * The declared range is enforced on writes, but it does not express legality:
 * 4 and 5 remain inside the numeric range and are mapped to Plate by both the
 * legal-set fallback and the engine dispatch. They belong to the
 * convolution-backed engines, which need an impulse response no code can
 * supply.
 *
 * So this assertion is about the range honestly matching the wire values the
 * selector can produce.
 */
describe('dutch-oven algorithm range', () => {
    const dutchOven = NATIVE_DSP_DESCRIPTORS.find((descriptor) => descriptor.id === 'dutch-oven');
    const algorithm = dutchOven?.parameters.find((param) => param.id === 'algorithm');

    it('declares an integer selector defaulting to the plate algorithm', () => {
        expect(algorithm?.type).toBe('int');
        expect(algorithm?.defaultValue).toBe(0);
        expect(algorithm?.minValue).toBe(0);
    });

    it('covers every wire value the selector can produce, including reverse at 6', () => {
        expect(algorithm?.maxValue).toBe(6);
    });

    it('stays off the automation lane, which cannot express a discrete engine swap', () => {
        expect(algorithm?.automatable).toBe(false);
    });
});
