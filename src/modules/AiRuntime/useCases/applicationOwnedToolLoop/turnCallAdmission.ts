import { type ApplicationToolReceipt } from '../../models/ApplicationOwnedTool';
import { type ToolArgumentSchemaViolation } from '../../models/ToolCallResult';
import { boundReceipt, failureReceipt } from '../../services/applicationToolReceiptBudget';
import { extractAgentPlanProposal } from '../../transformers/normalizeAgentPlanProposal';
import { type ToolCallResult } from '../../transformers/toolCallParser';
import { COMMAND_BATCH_PROPOSAL_TOOL_NAME } from '../agentToolCatalog';

import {
    type ApplicationOwnedToolLoopOutcome,
    type CompleteApplicationToolPlanningOutcome,
    type IdentifiedToolCall,
} from './contracts';
import { admitTurnReceipts } from './loopReceipts';
import { type ApplicationOwnedToolLoopState } from './loopState';
import { validateCatalogTerminalCalls } from './terminalCalls';

const MAX_CALL_ID_LENGTH = 256;
/** What a provider's own call identifier may hold, across the dialects that return one. */
const PROVIDER_CALL_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;
/**
 * What a synthesised identifier may hold: the narrowest hosted pattern, Anthropic's
 * `tool_use.id`. A call the loop names is replayed under that name on every wire, so a
 * character one dialect refuses would strand the turn that carries it.
 */
const SYNTHESISED_CALL_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export type TurnCallsDecision =
    | { status: 'continue' }
    | { status: 'reads'; calls: IdentifiedToolCall[] }
    | { status: 'return'; outcome: ApplicationOwnedToolLoopOutcome };

type IdentifiedCallsDecision =
    | { status: 'accepted'; calls: IdentifiedToolCall[] }
    | { status: 'return'; outcome: ApplicationOwnedToolLoopOutcome };

type ClassifiedTurnCalls =
    | { status: 'accepted'; safeReadCalls: IdentifiedToolCall[]; terminalCalls: IdentifiedToolCall[] }
    | { status: 'return'; outcome: ApplicationOwnedToolLoopOutcome };

type CompleteOutcome = Extract<ApplicationOwnedToolLoopOutcome, { status: 'complete' }>;

type CompletionInput = {
    state: ApplicationOwnedToolLoopState;
    outcome: CompleteApplicationToolPlanningOutcome;
    turn: number;
    terminalCalls: readonly IdentifiedToolCall[];
    decline: CompleteOutcome['decline'];
    answer: CompleteOutcome['answer'];
};

function rejectedOutcome(
    state: ApplicationOwnedToolLoopState,
    turn: number,
    reason: string
): ApplicationOwnedToolLoopOutcome {
    return { status: 'rejected', reason, receipts: state.receipts, turns: turn };
}

function describeArgumentSchemaViolation(toolName: string, violation: ToolArgumentSchemaViolation): string {
    const location = violation.path === '' ? 'the arguments root' : violation.path;
    return `${toolName} arguments do not match the advertised tool schema at ${location}: ${SCHEMA_VIOLATION_KIND_TEXT[violation.kind]}.`;
}

const SCHEMA_VIOLATION_KIND_TEXT: Readonly<Record<ToolArgumentSchemaViolation['kind'], string>> = {
    'missing-property': 'a required property is missing',
    'undeclared-property': 'the property is not declared',
    'invalid-value': 'the value does not match',
};

function isSchemaInvalid({ call }: IdentifiedToolCall): boolean {
    return call.argumentSchemaViolation !== undefined;
}

function resolveCallId(call: ToolCallResult, loopId: string, turn: number, index: number): string | null {
    if (call.id === undefined) {
        const synthesised = `${loopId}-${String(turn)}-${String(index)}`;
        if (synthesised.length > MAX_CALL_ID_LENGTH || !SYNTHESISED_CALL_ID_PATTERN.test(synthesised)) {
            return null;
        }
        return synthesised;
    }
    if (call.id.length === 0 || call.id.length > MAX_CALL_ID_LENGTH) {
        return null;
    }
    return PROVIDER_CALL_ID_PATTERN.test(call.id) ? call.id : null;
}

function identifyTurnCalls(
    toolCalls: readonly ToolCallResult[],
    loopId: string,
    turn: number,
    seenCallIds: Set<string>
): IdentifiedToolCall[] | null {
    const identifiedCalls: IdentifiedToolCall[] = [];
    for (const [index, call] of toolCalls.entries()) {
        const callId = resolveCallId(call, loopId, turn, index);
        if (callId === null || seenCallIds.has(callId)) {
            return null;
        }
        seenCallIds.add(callId);
        identifiedCalls.push({ call, callId });
    }
    return identifiedCalls;
}

function schemaRefusalReceipt(
    state: ApplicationOwnedToolLoopState,
    call: ToolCallResult,
    callId: string,
    turn: number
): ApplicationToolReceipt {
    let safeMessage: string;
    if (call.argumentSchemaViolation === undefined) {
        safeMessage = `${call.name} did not run: another call of this turn does not match its advertised tool schema.`;
    } else {
        safeMessage = describeArgumentSchemaViolation(call.name, call.argumentSchemaViolation);
    }
    return boundReceipt(
        failureReceipt({
            callId,
            toolName: call.name,
            turn,
            code: 'invalid-tool-arguments',
            safeMessage,
            retryable: true,
        }),
        state.limits.maxReceiptBytesPerCall
    );
}

function admitIdentifiedTurnCalls(
    state: ApplicationOwnedToolLoopState,
    outcome: CompleteApplicationToolPlanningOutcome,
    turn: number
): IdentifiedCallsDecision {
    const calls = identifyTurnCalls(outcome.toolCalls, state.input.loopId, turn, state.seenCallIds);
    if (calls === null) {
        return {
            status: 'return',
            outcome: rejectedOutcome(state, turn, 'Provider returned an invalid or duplicate tool-call identity.'),
        };
    }
    if (calls.length > state.limits.maxCallsPerTurn) {
        return {
            status: 'return',
            outcome: rejectedOutcome(state, turn, 'Provider exceeded the application tool-call budget for one turn.'),
        };
    }
    state.totalCalls += calls.length;
    if (state.totalCalls > state.limits.maxTotalCalls) {
        return {
            status: 'return',
            outcome: rejectedOutcome(state, turn, 'Provider exceeded the total application tool-call budget.'),
        };
    }
    return { status: 'accepted', calls };
}

function settleSchemaInvalidCalls(
    state: ApplicationOwnedToolLoopState,
    outcome: CompleteApplicationToolPlanningOutcome,
    turn: number,
    calls: readonly IdentifiedToolCall[]
): TurnCallsDecision | null {
    if (!calls.some(isSchemaInvalid)) {
        return null;
    }
    if (turn === state.limits.maxTurns) {
        return {
            status: 'return',
            outcome: rejectedOutcome(
                state,
                turn,
                'Provider tool arguments missed the advertised contract on the final application tool-loop turn.'
            ),
        };
    }
    const refusals = calls.map(({ call, callId }) => schemaRefusalReceipt(state, call, callId, turn));
    const overBudget = admitTurnReceipts(state, { turn, outcome, identifiedCalls: calls, turnReceipts: refusals });
    if (overBudget !== null) {
        return { status: 'return', outcome: { status: 'rejected', ...overBudget, turns: turn } };
    }
    return { status: 'continue' };
}

function classifyTurnCalls(
    state: ApplicationOwnedToolLoopState,
    outcome: CompleteApplicationToolPlanningOutcome,
    turn: number,
    calls: readonly IdentifiedToolCall[]
): ClassifiedTurnCalls {
    const safeReadCalls = calls.filter(({ call }) => state.safeReadToolNames.has(call.name));
    const terminalCalls = calls.filter(
        ({ call }) => !state.safeReadToolNames.has(call.name) && state.input.terminalToolNames.has(call.name)
    );
    if (safeReadCalls.length + terminalCalls.length !== outcome.toolCalls.length) {
        return {
            status: 'return',
            outcome: rejectedOutcome(state, turn, 'Provider requested an unavailable application tool.'),
        };
    }
    if (safeReadCalls.length > 0 && terminalCalls.length > 0) {
        return {
            status: 'return',
            outcome: rejectedOutcome(
                state,
                turn,
                'Provider mixed project reads with terminal action calls in one turn.'
            ),
        };
    }
    return { status: 'accepted', safeReadCalls, terminalCalls };
}

function normalizeTerminalProposalCall(call: ToolCallResult): ToolCallResult {
    if (call.name !== COMMAND_BATCH_PROPOSAL_TOOL_NAME) {
        return call;
    }
    const nullableKeys = ['refines', 'constraints', 'requiresConfirmation', 'removePendingCreations'];
    if (Array.isArray(call.arguments.commands)) {
        nullableKeys.push('list', 'plan');
    }
    return {
        ...call,
        arguments: Object.fromEntries(
            Object.entries(call.arguments).filter(([key, value]) => !nullableKeys.includes(key) || value !== null)
        ),
    };
}

function completeTurnOutcome(input: CompletionInput): ApplicationOwnedToolLoopOutcome {
    const { state, outcome, turn } = input;
    return {
        status: 'complete',
        toolCalls: input.terminalCalls.map(({ call }) => normalizeTerminalProposalCall(call)),
        decline: input.decline,
        answer: input.answer,
        searchedIntents: [...state.searchedIntents],
        proposal: outcome.proposal ?? extractAgentPlanProposal(outcome.toolCalls),
        receipts: state.receipts,
        turns: turn,
        retainedCompilations: [...state.retainedCompilations.values()],
        musicalReadProof: state.musicalTracker?.completed(),
    };
}

function settleClassifiedTurnCalls(
    state: ApplicationOwnedToolLoopState,
    outcome: CompleteApplicationToolPlanningOutcome,
    turn: number,
    classification: Extract<ClassifiedTurnCalls, { status: 'accepted' }>
): TurnCallsDecision {
    const validation = validateCatalogTerminalCalls(classification.terminalCalls, {
        retainedCompilations: state.retainedCompilations,
        compilationRevisions: state.compilationRevisions,
        receipts: state.receipts,
        projectContext: state.input.projectContext,
    });
    if (validation.status === 'rejected') {
        return { status: 'return', outcome: rejectedOutcome(state, turn, validation.reason) };
    }
    const isFinalTurn = turn === state.limits.maxTurns;
    if (isFinalTurn && outcome.toolCalls.length === 0) {
        return {
            status: 'return',
            outcome: rejectedOutcome(
                state,
                turn,
                'Provider returned no tool call on the final application tool-loop turn.'
            ),
        };
    }
    if (isFinalTurn && classification.safeReadCalls.length > 0) {
        return {
            status: 'return',
            outcome: rejectedOutcome(
                state,
                turn,
                'Provider returned a tool outside the required application tool-loop set.'
            ),
        };
    }
    if (classification.terminalCalls.length > 0 || outcome.toolCalls.length === 0) {
        return {
            status: 'return',
            outcome: completeTurnOutcome({
                state,
                outcome,
                turn,
                terminalCalls: classification.terminalCalls,
                decline: validation.decline,
                answer: validation.answer,
            }),
        };
    }
    if (isFinalTurn) {
        return {
            status: 'return',
            outcome: rejectedOutcome(state, turn, 'Provider exhausted the bounded application tool-loop turns.'),
        };
    }
    return { status: 'reads', calls: classification.safeReadCalls };
}

export function admitTurnCalls(
    state: ApplicationOwnedToolLoopState,
    outcome: CompleteApplicationToolPlanningOutcome,
    turn: number
): TurnCallsDecision {
    const identified = admitIdentifiedTurnCalls(state, outcome, turn);
    if (identified.status === 'return') {
        return identified;
    }
    const schemaDecision = settleSchemaInvalidCalls(state, outcome, turn, identified.calls);
    if (schemaDecision !== null) {
        return schemaDecision;
    }
    const classification = classifyTurnCalls(state, outcome, turn, identified.calls);
    if (classification.status === 'return') {
        return classification;
    }
    return settleClassifiedTurnCalls(state, outcome, turn, classification);
}
