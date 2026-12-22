import { type AgentRunProviderProposal } from '../models/AgentRun';

/**
 * A proposal declaring every object the application protects. The application applies its own reading
 * of the request, so protection a provider left out is added; anything else it declared stays for the
 * scope comparison to refuse.
 */
export function withProtectedTargets(
    proposal: AgentRunProviderProposal | null,
    protectedObjectIds: readonly string[]
): AgentRunProviderProposal | null {
    if (proposal === null || protectedObjectIds.length === 0) {
        return proposal;
    }
    return {
        ...proposal,
        scope: {
            ...proposal.scope,
            protectedTargetIds: [...new Set([...proposal.scope.protectedTargetIds, ...protectedObjectIds])],
        },
    };
}
