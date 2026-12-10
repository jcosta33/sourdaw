import { type ProjectContext } from '../../../models/ProjectContext';

import { getPromptClauses } from './getPromptClauses';
import { maskObjectNames } from './maskObjectNames';
import { maskQuotedLabels } from './maskQuotedLabels';
import { withoutCarriedTimelineEditFigures } from './withoutCarriedTimelineEditFigures';

/**
 * The request text a timeline edit's range is read from: its own command clause, split as the whole-request
 * time-phrase guard splits the request (object names and quoted labels masked), with the figures the edit's own
 * values carry set aside (`withoutCarriedTimelineEditFigures`). A later clause is never read: one stating no time
 * ("and import the MP3 file", ", thanks") is no part of the range, and one stating a time the guard gives this
 * command is the guard's to refuse.
 */
export function readTimelineEditStatement(scopeStart: number, prompt: string, context: ProjectContext): string {
    const clauses = getPromptClauses(prompt, maskQuotedLabels(maskObjectNames(prompt, context, [])));
    const own = clauses.findLast((clause) => clause.start <= scopeStart);
    return withoutCarriedTimelineEditFigures(prompt.slice(scopeStart, own?.end ?? prompt.length));
}
