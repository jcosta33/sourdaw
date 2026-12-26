import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';

import { answeringStatus } from '../../stores/answeringStatus';
import { type ToolPlanningOutcome } from '../../transformers/toolCallParser';

import { runToolPlanningTurn } from './planning/runToolPlanningTurn';
import { type ToolPlanningTurnArgs } from './planning/toolPlanningTypes';

export { WEBLLM_TOOL_BUDGET } from './planning/prepareProviderTurnRequest';
export type {
    HostedTurnRequest,
    ProviderAttemptAdmission,
    ProviderAttemptAdmissionResult,
} from './planning/toolPlanningTypes';

/**
 * Send a prompt to the model and get parsed tool calls.
 * Uses a tiered fallback chain: tries each backend in order until one succeeds.
 *
 * Backend dispatch:
 * - cloud: hosted provider tool-use API (structured tool calls)
 * - webllm: browser WebLLM tool calling API (structured tool calls)
 */
export const generateToolPlanningOutcome = inject({ logger })(({ logger }) => {
    return async function generateToolPlanningOutcome(...args: ToolPlanningTurnArgs): Promise<ToolPlanningOutcome> {
        const answeringTurn = answeringStatus.openTurn();
        try {
            return await runToolPlanningTurn({ logger, answeringTurn, args });
        } finally {
            // Every exit settles its turn inside; an unexpected throw leaves the engine as it was.
            answeringStatus.settle(answeringTurn, answeringStatus.readSettled());
        }
    };
});
