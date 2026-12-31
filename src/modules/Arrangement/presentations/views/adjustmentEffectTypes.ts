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

const ADJUSTMENT_EFFECT_LABELS: Record<AdjustmentEffectType, string> = {
    eq: 'EQ',
    compressor: 'Compressor',
    reverb: 'Reverb',
    delay: 'Delay',
    saturation: 'Saturation',
    filter: 'Filter',
    'stereo-width': 'Stereo Width',
    volume: 'Volume',
    pan: 'Pan',
};

export const getAdjustmentEffectLabel = (effectType: AdjustmentEffectType): string =>
    ADJUSTMENT_EFFECT_LABELS[effectType];

// Projects save this name, so its spelling stays as it is whatever the menu item reads.
const getNewAdjustmentLayerName = (effectType: AdjustmentEffectType): string =>
    `${effectType.charAt(0).toUpperCase()}${effectType.slice(1)} Layer`;

export const createAdjustmentLayerOfType = (effectType: AdjustmentEffectType): void => {
    // The layer shows up through the store; nothing here waits on the command.
    void executeUserAppAction({
        type: 'createAdjustmentLayer',
        payload: { name: getNewAdjustmentLayerName(effectType), effectType },
    });
};
