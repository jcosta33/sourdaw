import { type AppAction } from '#/utils/handlerContract';

import { type AgentRunScope } from '../models/AgentRun';
import { type ProjectContext } from '../models/ProjectContext';

import { findRangePhrases } from './agentReference/groundingStrategies/findRangePhrases';
import { coversArrangement } from './coversArrangement';
import { readPlaceInTime } from './readPlaceInTime';

/**
 * The beats the request names that a batch of whole-object commands cannot honour: every range the request states
 * short of the whole song, and none as soon as one command has a place or is compared some other way.
 */
export function findRangesNoCommandCanHonour(
    actions: readonly AppAction[],
    prompt: string,
    context: ProjectContext
): AgentRunScope['targetRanges'] {
    if (!actions.every((action) => readPlaceInTime(action) === 'whole-object')) {
        return [];
    }
    return findRangePhrases(prompt, context).flatMap((phrase) => {
        if ('refusal' in phrase || coversArrangement([phrase], context)) {
            return [];
        }
        return [{ startBeat: phrase.startBeat, endBeat: phrase.endBeat }];
    });
}
