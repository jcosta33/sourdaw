import { findAgentReferenceNameSpans, type AgentReferenceNameSpan } from '../findAgentReferenceNameSpans';

/**
 * Every range of the command that states the reference, with how closely it states it, read by the shared name
 * finder admission reads names with, so no path takes a name to be something admission does not.
 */
export function getReferenceSpans(commandSource: string, reference: string): AgentReferenceNameSpan[] {
    const spans: AgentReferenceNameSpan[] = [];
    for (const span of findAgentReferenceNameSpans(commandSource, reference, 'exact', [])) {
        if (!spans.some((range) => range.start === span.start && range.end === span.end)) {
            spans.push(span);
        }
    }
    return spans;
}
