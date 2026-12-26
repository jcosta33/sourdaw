import { type PlanningOutcome } from '../models/PlanningOutcome';
import { type ProjectContext } from '../models/ProjectContext';

import { readUnplannedChordMentionNotice } from './readUnplannedChordMentionNotice';

/**
 * Appends the chord-omission advisory to an empty-batch notice only when the
 * planning outcome is absent or `no-match` (leaving all other outcomes
 * untouched).
 */
export function formatEmptyBatchNotice(input: {
    baseText: string;
    outcome: PlanningOutcome | undefined;
    prompt: string;
    context: ProjectContext;
}): string {
    if (input.outcome !== undefined && input.outcome.kind !== 'no-match') {
        return input.baseText;
    }
    const notice = readUnplannedChordMentionNotice({ prompt: input.prompt, actions: [], context: input.context });
    return notice !== null ? `${input.baseText} ${notice}` : input.baseText;
}
