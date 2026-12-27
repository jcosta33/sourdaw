import { type ApplicationToolReceipt } from '../../models/ApplicationOwnedTool';
import { byteLength, serializeReceiptContext } from '../../services/applicationToolReceiptBudget';
import { formatReceiptContext } from '../formatReceiptContext';

import { type CompleteApplicationToolPlanningOutcome, type IdentifiedToolCall } from './contracts';
import { type ApplicationOwnedToolLoopState } from './loopState';

export type TurnReceiptBudgetInput = {
    turn: number;
    outcome: CompleteApplicationToolPlanningOutcome;
    identifiedCalls: readonly IdentifiedToolCall[];
    turnReceipts: readonly ApplicationToolReceipt[];
};

export type TurnReceiptBudgetFailure = { reason: string; receipts: ApplicationToolReceipt[] };

export function admitTurnReceipts(
    state: ApplicationOwnedToolLoopState,
    input: TurnReceiptBudgetInput
): TurnReceiptBudgetFailure | null {
    const { turn, outcome, identifiedCalls, turnReceipts } = input;
    const limits = state.limits;
    const overBudget = 'Application tool receipts exceeded the bounded context budget.';
    const turnBytes = byteLength(serializeReceiptContext(turnReceipts, turn));
    if (
        turnBytes > limits.maxReceiptBytesPerTurn ||
        state.totalReceiptBytes + turnBytes > limits.maxTotalReceiptBytes
    ) {
        return { reason: overBudget, receipts: [...state.receipts, ...turnReceipts] };
    }
    state.receipts.push(...turnReceipts);
    state.totalReceiptBytes += turnBytes;
    const serializedReceiptContext = serializeReceiptContext(state.receipts, turn);
    state.receiptContext = serializedReceiptContext;
    if (byteLength(serializedReceiptContext) > limits.maxTotalReceiptBytes) {
        return { reason: overBudget, receipts: state.receipts };
    }
    const textReceiptCharacterBudget = state.input.textReceiptCharacterBudget;
    let receiptContext = serializedReceiptContext;
    if (textReceiptCharacterBudget !== undefined) {
        receiptContext = formatReceiptContext(serializedReceiptContext, turn, textReceiptCharacterBudget);
        state.receiptContext = receiptContext;
    }
    if (
        outcome.providerTurn === undefined &&
        textReceiptCharacterBudget !== undefined &&
        receiptContext.length > textReceiptCharacterBudget
    ) {
        return {
            reason: 'Application tool receipts exceeded the bounded text context budget.',
            receipts: state.receipts,
        };
    }
    if (outcome.providerTurn !== undefined) {
        state.history.push({
            turn,
            provider: outcome.providerTurn.provider,
            assistantItems: outcome.providerTurn.assistantItems,
            calls: identifiedCalls.map(({ call, callId }) => ({
                id: callId,
                name: call.name,
                arguments: call.arguments,
            })),
            receipts: [...turnReceipts],
        });
    }
    return null;
}
