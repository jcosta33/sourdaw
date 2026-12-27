import { executeUserAppAction } from '#/modules/Command/useCases';

import { type AdjustmentEffectType } from '../../stores/adjustmentLayer';

/** The effects a new adjustment layer can be made of, in the order menus list them. */
export const ADJUSTMENT_EFFECT_TYPES: readonly AdjustmentEffectType[] = [
    'eq',
    'compressor',
    'reverb',
    'delay',
    'saturation',
    'filter',
    'stereo-width',
    'volume',
    'pan',
];

export const getAdjustmentEffectLabel = (effectType: AdjustmentEffectType): string =>
    `${effectType.charAt(0).toUpperCase()}${effectType.slice(1)}`;

export const createAdjustmentLayerOfType = (effectType: AdjustmentEffectType): void => {
    // The layer shows up through the store; nothing here waits on the command.
    void executeUserAppAction({
        type: 'createAdjustmentLayer',
        payload: { name: `${getAdjustmentEffectLabel(effectType)} Layer`, effectType },
    });
};
