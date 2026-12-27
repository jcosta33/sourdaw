import { type ApplicationToolReceipt } from '../models/ApplicationOwnedTool';
import { boundReceipt, failureReceipt } from '../services/applicationToolReceiptBudget';
import { type ToolCallResult } from '../transformers/toolCallParser';

export const SINGLE_CALL_INTAKE_REQUIRED_CODE = 'single-call-intake-required';

const SINGLE_CALL_INTAKE_MESSAGE =
    'Only one tool call is allowed before whole-request intake completes; nothing in this turn ran. Send one tool call on the next turn, calling the intake tool alone before any preparation or other tool.';

export function buildSingleCallIntakeRefusals(
    calls: readonly { call: ToolCallResult; callId: string }[],
    turn: number,
    maxReceiptBytesPerCall: number
): ApplicationToolReceipt[] {
    return calls.map(({ call, callId }) =>
        boundReceipt(
            failureReceipt({
                callId,
                toolName: call.name,
                turn,
                code: SINGLE_CALL_INTAKE_REQUIRED_CODE,
                safeMessage: SINGLE_CALL_INTAKE_MESSAGE,
                retryable: true,
            }),
            maxReceiptBytesPerCall
        )
    );
}
