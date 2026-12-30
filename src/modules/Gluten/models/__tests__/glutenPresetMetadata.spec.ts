import { describe, expect, it } from 'vitest';

import { applyGlutenPresetMetadataToDeviceState, DEFAULT_PATCH, glutenPresetMetadataFromState } from '../GlutenPatch';

describe('Gluten preset metadata chunk helpers', () => {
    it('writes presetName into a version-1 chunk while preserving disclosure and unrelated keys', () => {
        const priorData = { disclosureTier: 'shape', sentinel: 'keep', count: 3 };
        const prior = { version: 1, data: priorData };

        const result = applyGlutenPresetMetadataToDeviceState(prior, { presetName: 'Gentle Glue' });

        expect(result).toEqual({
            status: 'ok',
            deviceState: {
                version: 1,
                data: { disclosureTier: 'shape', sentinel: 'keep', count: 3, presetName: 'Gentle Glue' },
            },
        });
        expect(prior).toEqual({ version: 1, data: { disclosureTier: 'shape', sentinel: 'keep', count: 3 } });
        expect(prior.data).toBe(priorData);
    });

    it('round-trips a written preset name through the chunk reader', () => {
        const written = applyGlutenPresetMetadataToDeviceState(null, { presetName: 'Bus Glue' });
        expect(written).toEqual({ status: 'ok', deviceState: { version: 1, data: { presetName: 'Bus Glue' } } });
        if (written.status !== 'ok' || written.deviceState === null) {
            throw new Error('Expected a version-1 chunk');
        }

        expect(glutenPresetMetadataFromState(written.deviceState)).toEqual({ presetName: 'Bus Glue' });
        expect(DEFAULT_PATCH.name).toBe('Init');
    });

    it('clears only presetName and returns null when no data keys remain', () => {
        const withSibling = applyGlutenPresetMetadataToDeviceState(
            { version: 1, data: { disclosureTier: 'build', presetName: 'Bus Glue' } },
            { presetName: null }
        );
        expect(withSibling).toEqual({
            status: 'ok',
            deviceState: { version: 1, data: { disclosureTier: 'build' } },
        });

        const emptyResult = applyGlutenPresetMetadataToDeviceState(
            { version: 1, data: { presetName: 'Bus Glue' } },
            { presetName: null }
        );
        expect(emptyResult).toEqual({ status: 'ok', deviceState: null });

        expect(applyGlutenPresetMetadataToDeviceState(null, { presetName: null })).toEqual({
            status: 'ok',
            deviceState: null,
        });
    });

    it('refuses non-version-1 chunks without mutating them', () => {
        const prior = { version: 2, data: { presetName: 'Future Preset', disclosureTier: 'lab' } };

        expect(applyGlutenPresetMetadataToDeviceState(prior, { presetName: 'Bus Glue' })).toEqual({
            status: 'unsupported-version',
        });
        expect(prior).toEqual({ version: 2, data: { presetName: 'Future Preset', disclosureTier: 'lab' } });
        expect(glutenPresetMetadataFromState(prior)).toEqual({ presetName: null });
    });

    it('reads null for missing, blank, non-string or non-version-1 presetName values', () => {
        expect(glutenPresetMetadataFromState(undefined)).toEqual({ presetName: null });
        expect(glutenPresetMetadataFromState({ version: 1, data: {} })).toEqual({ presetName: null });
        expect(glutenPresetMetadataFromState({ version: 1, data: { presetName: '' } })).toEqual({ presetName: null });
        expect(glutenPresetMetadataFromState({ version: 1, data: { presetName: '   ' } })).toEqual({
            presetName: null,
        });
        expect(glutenPresetMetadataFromState({ version: 1, data: { presetName: 42 } })).toEqual({
            presetName: null,
        });
        expect(glutenPresetMetadataFromState({ version: 99, data: { presetName: 'Bus Glue' } })).toEqual({
            presetName: null,
        });
    });
});
