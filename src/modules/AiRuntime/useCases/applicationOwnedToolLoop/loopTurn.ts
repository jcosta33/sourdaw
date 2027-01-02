import { type ApplicationToolReceipt } from '../../models/ApplicationOwnedTool';
import {
    AUTO_TOOL_CHOICE,
    type HostedToolChoiceDirective,
} from '../../repositories/cloudLlm/cloudInference/hostedToolPlan';
import {
    admitTurnReadReceipts,
    boundReceipt,
    serializeRemainingBudgetNote,
} from '../../services/applicationToolReceiptBudget';
import { AGENT_COMMAND_INDEX_SEARCH_TOOL_NAME } from '../agentToolCatalog';

import {
    ApplicationOwnedToolLoopRequestError,
    type ApplicationOwnedToolLoopOutcome,
    type ApplicationToolPlanningOutcome,
    type CompleteApplicationToolPlanningOutcome,
    type IdentifiedToolCall,
    type RunApplicationOwnedToolLoopInput,
} from './contracts';
import { admitTurnReceipts } from './loopReceipts';
import { type ApplicationOwnedToolLoopState } from './loopState';
import { retainExecutedCompilations } from './retainedCompilations';
import { hasAdmittedTransientDiscovery } from './transientDiscovery';
import { admitTurnCalls } from './turnCallAdmission';
import { executeSingleTurnRead, type SingleTurnReadContext } from './turnReads';

function rejectedOutcome(
    state: ApplicationOwnedToolLoopState,
    turn: number,
    reason: string,
    userFacingRefusal?: true
): ApplicationOwnedToolLoopOutcome {
    if (userFacingRefusal === true) {
        return { status: 'rejected', reason, userFacingRefusal: true, receipts: state.receipts, turns: turn };
    }
    return { status: 'rejected', reason, receipts: state.receipts, turns: turn };
}

function preTurnRejection(state: ApplicationOwnedToolLoopState, turn: number): ApplicationOwnedToolLoopOutcome | null {
    if (state.input.signal?.aborted) {
        return rejectedOutcome(state, turn - 1, 'Application-owned tool loop was cancelled.');
    }
    if (state.musicalTracker?.isStale()) {
        return rejectedOutcome(state, turn - 1, 'Musical evidence is stale; start a fresh request.');
    }
    return null;
}

function postPlanningRejection(
    state: ApplicationOwnedToolLoopState,
    turn: number
): ApplicationOwnedToolLoopOutcome | null {
    if (state.musicalTracker?.isStale()) {
        return rejectedOutcome(state, turn, 'Musical evidence is stale; start a fresh request.');
    }
    if (state.input.signal?.aborted) {
        return rejectedOutcome(state, turn, 'Application-owned tool loop was cancelled.');
    }
    return null;
}

function turnRequestDirective(state: ApplicationOwnedToolLoopState, turn: number): HostedToolChoiceDirective {
    if (turn === state.limits.maxTurns) {
        return { mode: 'required', toolNames: [...state.input.terminalToolNames] };
    }
    return AUTO_TOOL_CHOICE;
}

async function requestPlanningTurn(
    state: ApplicationOwnedToolLoopState,
    turn: number
): Promise<ApplicationToolPlanningOutcome> {
    const limits = state.limits;
    const remaining = {
        turns: limits.maxTurns - turn + 1,
        calls: limits.maxTotalCalls - state.totalCalls,
        receiptBytes: limits.maxTotalReceiptBytes - state.totalReceiptBytes,
    };
    const lastRecordedTurn = state.history.at(-1)?.turn;
    let budgetNote = '';
    if (lastRecordedTurn !== undefined) {
        budgetNote = serializeRemainingBudgetNote(lastRecordedTurn, remaining);
    }
    const transientFields: { transientOnsetsDiscovered?: true } = {};
    if (state.transientOnsetsDiscovered) {
        transientFields.transientOnsetsDiscovered = true;
    }
    const request: Parameters<RunApplicationOwnedToolLoopInput['requestTurn']>[0] = {
        turn,
        receiptContext: state.receiptContext,
        history: [...state.history],
        ...transientFields,
        budgetNote,
        remaining,
        directive: turnRequestDirective(state, turn),
    };
    try {
        return await state.input.requestTurn(request);
    } catch (error) {
        throw new ApplicationOwnedToolLoopRequestError(error, state.receipts, turn);
    }
}

function recordSearchedIntents(
    calls: readonly IdentifiedToolCall[],
    receipts: readonly ApplicationToolReceipt[],
    searchedIntents: string[]
): void {
    for (const [index, receipt] of receipts.entries()) {
        const call = calls[index]?.call;
        if (call?.name !== AGENT_COMMAND_INDEX_SEARCH_TOOL_NAME || receipt.status !== 'success') {
            continue;
        }
        const intent = call.arguments.intent;
        if (typeof intent === 'string' && intent.length > 0 && !searchedIntents.includes(intent)) {
            searchedIntents.push(intent);
        }
    }
}

async function executeTurnReads(
    state: ApplicationOwnedToolLoopState,
    outcome: CompleteApplicationToolPlanningOutcome,
    turn: number,
    safeReadCalls: IdentifiedToolCall[]
): Promise<ApplicationOwnedToolLoopOutcome | null> {
    const firstMeasurementIndex = safeReadCalls.findIndex(({ call }) => state.measurementToolNames.includes(call.name));
    const readContext: SingleTurnReadContext = {
        input: state.input,
        turn,
        firstMeasurementIndex,
        measurementToolNames: state.measurementToolNames,
        retainedCompilations: [...state.retainedCompilations.values()],
        nextRecipeOrdinal: () => {
            state.recipeExpansionCount += 1;
            return state.recipeExpansionCount;
        },
    };
    const executedReads = await Promise.all(
        safeReadCalls.map((identified, index) => executeSingleTurnRead(identified, index, readContext))
    );
    const rawTurnReceipts = executedReads.map(({ receipt }) =>
        boundReceipt(receipt, state.limits.maxReceiptBytesPerCall)
    );
    if (state.input.signal?.aborted) {
        return rejectedOutcome(state, turn, 'Application-owned tool loop was cancelled.');
    }
    const turnReceipts = admitTurnReadReceipts({
        realReceipts: rawTurnReceipts,
        turn,
        totalReceiptBytesSoFar: state.totalReceiptBytes,
        maxReceiptBytesPerTurn: state.limits.maxReceiptBytesPerTurn,
        maxTotalReceiptBytes: state.limits.maxTotalReceiptBytes,
    });
    recordSearchedIntents(safeReadCalls, turnReceipts, state.searchedIntents);
    const overBudget = admitTurnReceipts(state, {
        turn,
        outcome,
        identifiedCalls: safeReadCalls,
        turnReceipts,
    });
    if (overBudget !== null) {
        return { status: 'rejected', ...overBudget, turns: turn };
    }
    if (!state.transientOnsetsDiscovered) {
        state.transientOnsetsDiscovered = hasAdmittedTransientDiscovery(safeReadCalls, turnReceipts);
    }
    const musicalTracker = state.musicalTracker;
    if (musicalTracker !== null) {
        for (const [index, admitted] of turnReceipts.entries()) {
            const raw = rawTurnReceipts[index];
            const call = safeReadCalls[index]?.call;
            if (raw !== undefined && call !== undefined) {
                musicalTracker.admit(call, raw, admitted);
            }
        }
    }
    retainExecutedCompilations(executedReads, turnReceipts, state.retainedCompilations);
    return null;
}

export async function runApplicationOwnedToolLoopTurn(
    state: ApplicationOwnedToolLoopState,
    turn: number
): Promise<ApplicationOwnedToolLoopOutcome | null> {
    const beforeTurn = preTurnRejection(state, turn);
    if (beforeTurn !== null) {
        return beforeTurn;
    }
    const planningOutcome = await requestPlanningTurn(state, turn);
    if (planningOutcome.status === 'rejected') {
        return rejectedOutcome(state, turn, planningOutcome.reason, planningOutcome.userFacingRefusal);
    }
    const afterPlanning = postPlanningRejection(state, turn);
    if (afterPlanning !== null) {
        return afterPlanning;
    }
    const decision = admitTurnCalls(state, planningOutcome, turn);
    if (decision.status === 'continue') {
        return null;
    }
    if (decision.status === 'return') {
        return decision.outcome;
    }
    return executeTurnReads(state, planningOutcome, turn, decision.calls);
}
