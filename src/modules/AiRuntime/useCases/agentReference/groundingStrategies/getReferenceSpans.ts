import { findAgentReferenceNameSpans, type AgentReferenceNameSpan } from '../findAgentReferenceNameSpans';

/**
 * Every range of the command that states the reference, with how closely it states it, read by the shared name
 * finder admission reads names with, so no path takes a name to be something admission does not. Sibling names let
 * that finder read their list separators as admission does.
 */
export function getReferenceSpans(
    commandSource: string,
    reference: string,
    siblingNames: readonly string[] = []
): AgentReferenceNameSpan[] {
    const spans: AgentReferenceNameSpan[] = [];
    for (const span of findAgentReferenceNameSpans(commandSource, reference, 'exact', siblingNames)) {
        if (!spans.some((range) => range.start === span.start && range.end === span.end)) {
            spans.push(span);
        }
    }
    return spans;
}
