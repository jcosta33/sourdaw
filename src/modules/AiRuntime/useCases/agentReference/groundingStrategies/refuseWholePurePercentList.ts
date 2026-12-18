import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';
import { type LlmActionRejection } from '../../../transformers/llmActionBridge';
import { type ToolCallResult } from '../../../transformers/toolCallParser';
import { readUngroundedReason } from '../readUngroundedReason';

import { getPromptClauses } from './getPromptClauses';
import { maskActionPrompt } from './maskActionPrompt';
import { readsPurePercentList } from './readsPurePercentList';
import { splitAttachedSourceClauses } from './splitAttachedSourceClauses';

const ACTION_NAME = 'setTrackGain';

/**
 * Makes a pure percent list all-or-nothing across the bridge's per-call grounding: when the request reads as one
 * and any track gain call was rejected (a name the call's own reading finds ambiguous, say), every other track
 * gain call is rejected too, as ungrounded, and replaced in `groundedCalls` by the rejected-call placeholder.
 * A request that is no such list, or whose calls all grounded, is left as it is.
 */
export function refuseWholePurePercentList(input: {
    calls: readonly ToolCallResult[];
    catalog: ReturnType<typeof getExecutableAppActionGroundingCatalog>;
    context: ProjectContext;
    groundedCalls: ToolCallResult[];
    groundingRejections: Map<number, LlmActionRejection>;
    prompt: string;
}): void {
    const { calls, groundingRejections } = input;
    const listIndexes = calls.flatMap((call, index) => (call.name === ACTION_NAME ? [index] : []));
    if (!listIndexes.some((index) => groundingRejections.has(index))) {
        return;
    }
    const maskedPrompt = maskActionPrompt({
        actionName: ACTION_NAME,
        context: input.context,
        masksProjectReferences: true,
        prompt: input.prompt,
    });
    const clauses = splitAttachedSourceClauses(getPromptClauses(input.prompt, maskedPrompt), input.catalog);
    if (readsPurePercentList(ACTION_NAME, clauses, input.context) === null) {
        return;
    }
    for (const index of listIndexes) {
        if (!groundingRejections.has(index)) {
            groundingRejections.set(index, { index, name: ACTION_NAME, reason: readUngroundedReason(ACTION_NAME, []) });
            input.groundedCalls[index] = { name: '<rejected-target-reference>', arguments: {} };
        }
    }
}
