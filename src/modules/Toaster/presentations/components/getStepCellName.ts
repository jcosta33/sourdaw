import { type Step } from '../../models/ToasterKit';

import { isBelowFullChance, isOffBeat } from './stepChoices';

/** The cell's accessible name: the pad, the step, then whatever is set on the step. */
export function getStepCellName(padName: string, stepIndex: number, step: Step): string {
    let name = `${padName} step ${stepIndex + 1}`;

    if (step.active) {
        name += `, on, velocity ${Math.round(step.velocity * 100)}%`;
    } else {
        name += ', off';
    }
    if (step.soundLock) {
        name += `, sound lock ${step.soundLock}`;
    }
    if (step.retriggerCount > 0) {
        name += `, ratchet ${step.retriggerCount + 1}x`;
    }
    if (step.condition && step.condition !== 'always') {
        name += `, condition ${step.condition}`;
    }
    if (isBelowFullChance(step.probability)) {
        name += `, probability ${Math.round(step.probability * 100)}%`;
    }
    if (isOffBeat(step.microTiming)) {
        name += `, nudge ${Math.round(step.microTiming * 100)}%`;
    }

    return name;
}
