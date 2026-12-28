import { describe, expect, it } from 'vitest';

import { DEFAULT_PATCH } from '../../../models/GlutenPatch';
import { isGlutenParamId } from '../isGlutenParamId';

describe('isGlutenParamId', () => {
    it('accepts every parameter the Gluten patch declares', () => {
        const parameterIds = Object.keys(DEFAULT_PATCH).filter((paramId) => paramId !== 'name');
        expect(parameterIds.length).toBeGreaterThan(0);
        for (const paramId of parameterIds) {
            expect(isGlutenParamId(paramId), paramId).toBe(true);
        }
    });

    it('accepts the parameters linked Gluten gestures write', () => {
        for (const paramId of ['amount', 'threshold', 'ratio', 'vcaType', 'vcaCharacter']) {
            expect(isGlutenParamId(paramId), paramId).toBe(true);
        }
    });

    it('rejects ids named only by the DSP translation table', () => {
        for (const paramId of ['bypass', 'peakReduction', 'limiterThreshold']) {
            expect(isGlutenParamId(paramId), paramId).toBe(false);
        }
    });

    it('rejects the patch name field', () => {
        expect(isGlutenParamId('name')).toBe(false);
    });

    it('rejects unknown ids', () => {
        expect(isGlutenParamId('unknownParameter')).toBe(false);
        expect(isGlutenParamId('')).toBe(false);
    });
});
