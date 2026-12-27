import { AgentPlanScopeMismatchError } from '../../errors/AgentPlanScopeMismatchError';

/** The assistant content for a prompt failure, naming a stated scope that did not hold and any settlement warning. */
export function readPromptFailureContent(input: {
    error: unknown;
    configurationChanged: boolean;
    settlementWarning: string | null;
}): string {
    let content = 'Failed to execute prompt command.';
    if (input.configurationChanged) {
        content = 'Prompt cancelled because the AI configuration changed.';
    } else {
        if (input.error instanceof AgentPlanScopeMismatchError) {
            content = "Command not executed: the plan's stated scope did not match its commands. Nothing was changed.";
        }
        if (input.settlementWarning) {
            content = `${content}\n\n_${input.settlementWarning}_`;
        }
    }
    return content;
}
