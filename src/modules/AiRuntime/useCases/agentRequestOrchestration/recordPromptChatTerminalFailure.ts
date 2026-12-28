import { agentRunLifecycle } from '../agentRunLifecycle';

export function recordPromptChatTerminalFailure(input: Parameters<typeof agentRunLifecycle.recordError>[0]): void {
    try {
        agentRunLifecycle.recordError(input);
    } catch (error) {
        void error;
        // The user-visible failure remains authoritative when its recovery record cannot persist.
    }
}
