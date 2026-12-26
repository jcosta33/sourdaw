import { type ApplicationToolReceipt } from '../models/ApplicationOwnedTool';
import {
    AUTO_TOOL_CHOICE,
    type HostedToolChoiceDirective,
} from '../repositories/cloudLlm/cloudInference/hostedToolPlan';
import { type ToolCallResult } from '../transformers/toolCallParser';

import { type WholeRequestIntakePhase } from './projectPlanningProviderToolSchemas';
import { buildSingleCallIntakeRefusals } from './singleCallIntakeRecovery';
import { toolChoiceRefusal } from './toolChoiceRefusal';

type SingleCallIntakeState = {
    wholeRequestIntake: WholeRequestIntakePhase;
    answerIntake: unknown;
    answerEntry: boolean;
    isFinalTurn: boolean;
    turn: number;
};

export function createSingleCallIntakeStep(
    input: { requireWholeRequestIntake?: true },
    limits: { maxReceiptBytesPerCall: number },
    state: SingleCallIntakeState
) {
    const recoverable =
        input.requireWholeRequestIntake === true &&
        state.wholeRequestIntake === 'pending' &&
        state.answerIntake === null &&
        !state.answerEntry &&
        !state.isFinalTurn;

    return {
        applyDirective(directive: HostedToolChoiceDirective): HostedToolChoiceDirective {
            if (recoverable && directive === AUTO_TOOL_CHOICE) {
                return { mode: 'auto', parallelToolCalls: false };
            }
            return directive;
        },
        checkRefusal(
            measurementStepToolName: string | undefined,
            musicalReadPending: boolean,
            outcome: { toolCalls: readonly ToolCallResult[] },
            directive: HostedToolChoiceDirective
        ): string | null {
            if (measurementStepToolName !== undefined || musicalReadPending || recoverable) {
                return null;
            }
            return toolChoiceRefusal(outcome.toolCalls, directive, state.isFinalTurn);
        },
        recover(calls: readonly { call: ToolCallResult; callId: string }[]): ApplicationToolReceipt[] | null {
            if (!recoverable || calls.length <= 1) {
                return null;
            }
            return buildSingleCallIntakeRefusals(calls, state.turn, limits.maxReceiptBytesPerCall);
        },
    };
}
