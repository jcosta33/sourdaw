import { getTrackStepCount } from '../models/GetTrackStepCount';
import { getTrackStepIndex } from '../models/GetTrackStepIndex';
import { isToasterPadAudible } from '../models/IsToasterPadAudible';
import { type Step, type ToasterKit } from '../models/ToasterKit';

import { getEffectiveToasterPattern } from './getEffectiveToasterPattern';
import { projectToasterStepEvents } from './projectToasterStepEvents';
import { shouldTriggerSequencerStep } from './shouldTriggerSequencerStep';

type GetToasterStepLightsInput = {
    deviceId: string;
    kit: ToasterKit;
    currentStep: number;
};

export type ToasterStepLight = { padIndex: number; strength: number };

/**
 * Whether the step's hit is the same on every pass. A probability is rolled by the scheduler, a condition
 * depends on the pass or on the engine's fill state, and neither outcome is published.
 */
function isCertainStep(step: Step): boolean {
    return step.condition === 'always' && step.probability >= 1;
}

/** The pads the pattern certainly sounds on this step, each with its hit's velocity from 0 to 1. */
export function getToasterStepLights({ deviceId, kit, currentStep }: GetToasterStepLightsInput): ToasterStepLight[] {
    const effective = getEffectiveToasterPattern(kit);
    if (!effective) {
        return [];
    }
    const { sourcePattern, pattern } = effective;
    const patternStepCount = pattern.stepsPerBar * pattern.bars;
    const lights: ToasterStepLight[] = [];

    for (const track of pattern.tracks) {
        const stepIndex = getTrackStepIndex(track, patternStepCount, currentStep);
        const step = track.steps[stepIndex];
        if (!step || !isCertainStep(step) || !shouldTriggerSequencerStep({ deviceId, step, loopIndex: 0 })) {
            continue;
        }
        if (!isToasterPadAudible(kit.pads, track.padIndex)) {
            continue;
        }

        const projection = projectToasterStepEvents({
            deviceId,
            patternId: sourcePattern.id,
            stepsPerBar: pattern.stepsPerBar,
            loopLengthBeats: getTrackStepCount(track, patternStepCount) * (4 / pattern.stepsPerBar),
            padIndex: track.padIndex,
            stepIndex,
            step,
            swing: kit.swing,
        });
        const firstHit = projection.ok ? projection.hits.find((hit) => hit.retriggerIndex === 0) : undefined;
        if (firstHit) {
            lights.push({ padIndex: track.padIndex, strength: Math.min(1, firstHit.velocity / 127) });
        }
    }

    return lights;
}
