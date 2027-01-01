import { describe, expect, it } from 'vitest';

import { getPluginById } from '#/modules/Arrangement/useCases';

import { DEFAULT_PATCH } from '../../../models/ProofPatch';
import { getProofPatchParameterValues } from '../../../services/getProofPatchParameterValues';

const EXCLUDED_PARAMETER_IDS = new Set([
    'input_gain',
    'output_gain',
    'lim_lookahead',
    'lim_ceiling',
    'target_mode',
    'target_lufs',
]);

describe('Proof descriptor undeclaredParameterDefaults', () => {
    it('matches DEFAULT_PATCH parameter values minus declared and target parameters', () => {
        const descriptor = getPluginById('proof');
        expect(descriptor).toBeDefined();
        expect(descriptor?.undeclaredParameterDefaults).toBeDefined();

        const expected = Object.fromEntries(
            Object.entries(getProofPatchParameterValues(DEFAULT_PATCH)).filter(
                ([paramId]) => !EXCLUDED_PARAMETER_IDS.has(paramId)
            )
        );

        expect(Object.keys(descriptor?.undeclaredParameterDefaults ?? {}).sort()).toEqual(
            Object.keys(expected).sort()
        );
        expect(descriptor?.undeclaredParameterDefaults).toEqual(expected);
        expect(Object.keys(expected)).toHaveLength(118);
    });
});
