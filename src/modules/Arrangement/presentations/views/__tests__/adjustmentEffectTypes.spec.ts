import { beforeEach, describe, expect, it, vi } from 'vitest';

import { executeUserAppAction } from '#/modules/Command/useCases';

import { type AdjustmentEffectType } from '../../../stores/adjustmentLayer';
import { ADJUSTMENT_EFFECT_TYPES, createAdjustmentLayerOfType } from '../adjustmentEffectTypes';

vi.mock('#/modules/Command/useCases', () => ({
    executeUserAppAction: vi.fn(),
}));

/** What a project saves as the name of each new layer, in the order menus list the effects. */
const SAVED_LAYER_NAMES: Record<AdjustmentEffectType, string> = {
    eq: 'Eq Layer',
    compressor: 'Compressor Layer',
    reverb: 'Reverb Layer',
    delay: 'Delay Layer',
    saturation: 'Saturation Layer',
    filter: 'Filter Layer',
    'stereo-width': 'Stereo-width Layer',
    volume: 'Volume Layer',
    pan: 'Pan Layer',
};

describe('createAdjustmentLayerOfType', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('has a saved name pinned here for every effect type a menu offers', () => {
        expect(Object.keys(SAVED_LAYER_NAMES)).toEqual(ADJUSTMENT_EFFECT_TYPES);
    });

    it.each(ADJUSTMENT_EFFECT_TYPES)('saves a new %s layer under its pinned name', (effectType) => {
        createAdjustmentLayerOfType(effectType);

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'createAdjustmentLayer',
            payload: { name: SAVED_LAYER_NAMES[effectType], effectType },
        });
    });
});
