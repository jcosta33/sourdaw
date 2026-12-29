import { appendChatMessage } from '../../stores/chatStore';
import { describePlanningRejection } from '../../transformers/describePlanningRejection';
import { normalizeAgentFailure } from '../agentErrorAndSaga';
import { appendUserChatMessage } from '../appendUserChatMessage';
import { preparedStemImportResources } from '../stemImport/registerPreparedStemImportResources';

import { type PromptPlanRefusalInput, type PromptPlanResult } from './promptChatRequestContracts';
import { recordPromptChatTerminalFailure } from './recordPromptChatTerminalFailure';

/** Before confirmation owns them, prepared import stems still belong to their planning run. */
async function discardUntransferredPreparedStems(runId: string, actions: PromptPlanResult['actions']): Promise<void> {
    const stems = actions.flatMap((action) => {
        if (action.type === 'importStemSet') {
            return action.payload.stems;
        }
        return [];
    });
    if (stems.length > 0) {
        await preparedStemImportResources.discard({ runId, stems });
    }
}

/** Ends the run on a plan it will not carry out and tells the user why, beside their request. */
export async function refusePromptChatPlan(input: PromptPlanRefusalInput): Promise<void> {
    const { request, admission, reason, category, actions } = input;
    await discardUntransferredPreparedStems(admission.runId, actions);
    recordPromptChatTerminalFailure({
        runId: admission.runId,
        error: normalizeAgentFailure({ category, source: 'provider-planning', knownDomain: true }),
        terminal: true,
    });
    appendUserChatMessage({
        id: `msg-${crypto.randomUUID()}`,
        role: 'user',
        content: request.userText,
        timestamp: Date.now(),
    });
    appendChatMessage({
        id: `msg-${crypto.randomUUID()}`,
        role: 'assistant',
        content: `Command not executed: ${describePlanningRejection(reason)}`,
        timestamp: Date.now(),
        error: reason,
    });
}
