import { type AppAction } from '#/utils/handlerContract';

import { type AgentRunScope } from '../models/AgentRun';
import { type ProjectContext } from '../models/ProjectContext';

import { findRangePhrases } from './agentReference/groundingStrategies/findRangePhrases';
import { coversArrangement } from './coversArrangement';
import { readPlaceInTime } from './readPlaceInTime';

/**
 * The places the request names that a batch of whole-object commands cannot honour: every range the request states
 * short of the whole song, and the law's reason for the first place the project cannot settle. Both are empty as soon
 * as one command has a place or is compared some other way.
 */
export function findRangesNoCommandCanHonour(
    actions: readonly AppAction[],
    prompt: string,
    context: ProjectContext
): { ranges: AgentRunScope['targetRanges']; refusal: string | null } {
    const ranges: AgentRunScope['targetRanges'] = [];
    let refusal: string | null = null;
    if (!actions.every((action) => readPlaceInTime(action) === 'whole-object')) {
        return { ranges, refusal };
    }
    for (const phrase of findRangePhrases(prompt, context)) {
        if ('refusal' in phrase) {
            refusal ??= phrase.refusal;
        } else if (!coversArrangement([phrase], context)) {
            ranges.push({ startBeat: phrase.startBeat, endBeat: phrase.endBeat });
        }
    }
    return { ranges, refusal };
}
