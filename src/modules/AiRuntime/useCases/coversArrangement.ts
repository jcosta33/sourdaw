import { type AgentRunScope } from '../models/AgentRun';
import { type ProjectContext } from '../models/ProjectContext';

import { readArrangementRange } from './readArrangementRange';

/** Whether one of the ranges holds the whole song. */
export function coversArrangement(
    ranges: AgentRunScope['targetRanges'],
    context: Pick<ProjectContext, 'tracks'>
): boolean {
    const arrangementEnd = readArrangementRange(context)?.endBeat ?? 0;
    return ranges.some((range) => range.startBeat <= 0 && range.endBeat >= arrangementEnd);
}
