import { type ExecutableAppActionEffect } from '../../models/ExecutableAppActionEffect';

export const transportCountInEffectsByType = {
    toggleCountIn: {
        dimensions: ['transport'],
        scope: 'project',
    },
    setCountInBars: {
        dimensions: ['transport'],
        scope: 'project',
    },
    togglePreRoll: {
        dimensions: ['transport'],
        scope: 'project',
    },
    setPreRollBars: {
        dimensions: ['transport'],
        scope: 'project',
    },
} as const satisfies Record<
    'toggleCountIn' | 'setCountInBars' | 'togglePreRoll' | 'setPreRollBars',
    ExecutableAppActionEffect
>;
