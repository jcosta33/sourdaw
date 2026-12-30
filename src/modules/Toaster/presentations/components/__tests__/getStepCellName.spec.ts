import { describe, expect, it } from 'vitest';

import { type Step } from '../../../models/ToasterKit';
import { getStepCellName } from '../getStepCellName';

const plainStep: Step = {
    active: false,
    velocity: 0.8,
    probability: 1,
    microTiming: 0,
    retriggerCount: 0,
    condition: 'always',
    paramLocks: {},
};

describe('getStepCellName', () => {
    it('names a step with nothing set as off', () => {
        expect(getStepCellName('Kick', 0, plainStep)).toBe('Kick step 1, off');
    });

    it('lists everything set on a hit in order', () => {
        const step: Step = {
            ...plainStep,
            active: true,
            velocity: 0.35,
            soundLock: 'kick-909',
            retriggerCount: 3,
            condition: 'not-fill',
            probability: 0.25,
            microTiming: -0.1,
        };

        expect(getStepCellName('Kick', 6, step)).toBe(
            'Kick step 7, on, velocity 35%, sound lock kick-909, ratchet 4x, condition not-fill, probability 25%, nudge -10%'
        );
    });
});
