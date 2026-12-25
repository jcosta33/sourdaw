import { describe, expect, it } from 'vitest';

import { FILTER_LEVEL_FLOOR_DB, fermenterFilterResponse } from '../FermenterFilterResponse';
import { DEFAULT_PATCH } from '../FermenterPatch';

const FREQUENCIES = [20, 440, 5_000, 20_000];
const BROKEN = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
const EXTREME = [-1e39, -1, 0, 1e-9, 1e9, 1e39];
const FIELDS = ['filterModel', 'filterMode', 'filterCutoff', 'filterResonance'] as const;

describe('fermenterFilterResponse with broken stored values', () => {
    // Model 1 keeps resonance and cutoff visible in the levels, model 5 the type.
    for (const model of [1, 5]) {
        for (const field of FIELDS) {
            for (const broken of BROKEN) {
                it(`counts ${broken} as the default of ${field} on model ${model}`, () => {
                    const setting = { ...DEFAULT_PATCH, filterModel: model, filterMode: 2, filterCutoff: 700 };

                    expect(fermenterFilterResponse({ ...setting, [field]: broken }, FREQUENCIES)).toEqual(
                        fermenterFilterResponse({ ...setting, [field]: DEFAULT_PATCH[field] }, FREQUENCIES)
                    );
                });
            }
        }
    }

    it('gives only finite levels, none below the floor, for any stored value', () => {
        for (const model of [0, 1, 2, 3, 4, 5]) {
            for (const field of FIELDS) {
                for (const stored of [...BROKEN, ...EXTREME]) {
                    const setting = { ...DEFAULT_PATCH, filterModel: model, [field]: stored };
                    const response = fermenterFilterResponse(setting, [0, ...FREQUENCIES]);
                    if (response.kind === 'noCurve') {
                        continue;
                    }

                    for (const level of response.levels) {
                        expect(Number.isFinite(level)).toBe(true);
                        expect(level).toBeGreaterThanOrEqual(FILTER_LEVEL_FLOOR_DB);
                    }
                }
            }
        }
    });

    it('puts silence at the floor', () => {
        const highPass = { ...DEFAULT_PATCH, filterMode: 1 };

        expect(fermenterFilterResponse(highPass, [0])).toEqual({
            kind: 'response',
            levels: Float32Array.of(FILTER_LEVEL_FLOOR_DB),
        });
    });
});
