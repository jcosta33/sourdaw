import { type PlanningAnswer } from '../../models/AnswerRespond';
import { type ApplicationToolReceipt } from '../../models/ApplicationOwnedTool';
import { type CommandBatchDecline } from '../../models/CommandBatchDecline';
import { type ProjectContext } from '../../models/ProjectContext';
import { type RetainedCompilation } from '../../models/RetainedCompilation';
import { parseAnswerRespond } from '../../transformers/parseAnswerRespond';
import { parseCommandBatchDecline } from '../../transformers/parseCommandBatchDecline';
import { type ToolCallResult } from '../../transformers/toolCallParser';
import {
    ANSWER_RESPOND_TOOL_NAME,
    COMMAND_BATCH_DECLINE_TOOL_NAME,
    COMMAND_BATCH_PROPOSAL_TOOL_NAME,
} from '../agentToolCatalog';
import { resolveAnswerRespond } from '../resolveAnswerRespond';
import { validateCommandBatchProposal } from '../validateCommandBatchProposal';
import { validateOneProposalPerTurn } from '../validateOneProposalPerTurn';

type TerminalCallRejection = { status: 'rejected'; reason: string };
type ValidatedDecline = { status: 'accepted'; decline: CommandBatchDecline | null } | TerminalCallRejection;
type ValidatedAnswer = { status: 'accepted'; answer: PlanningAnswer | null } | TerminalCallRejection;
export type ValidatedTerminalCalls =
    { status: 'accepted'; decline: CommandBatchDecline | null; answer: PlanningAnswer | null } | TerminalCallRejection;

export type TerminalCallValidationContext = {
    retainedCompilations: ReadonlyMap<string, RetainedCompilation>;
    compilationRevisions: Readonly<Record<RetainedCompilation['kind'], string | undefined>>;
    receipts: readonly ApplicationToolReceipt[];
    projectContext?: ProjectContext;
};

function validateDeclineIsAlone(calls: readonly { call: ToolCallResult }[]): ValidatedDecline {
    const declineCall = calls.find(({ call }) => call.name === COMMAND_BATCH_DECLINE_TOOL_NAME);
    if (declineCall === undefined) {
        return { status: 'accepted', decline: null };
    }
    if (calls.length > 1) {
        return { status: 'rejected', reason: 'Provider combined a decline with another terminal call.' };
    }
    const parsed = parseCommandBatchDecline(declineCall.call.arguments);
    if (parsed.status === 'rejected') {
        return { status: 'rejected', reason: parsed.reason };
    }
    return { status: 'accepted', decline: parsed.decline };
}

function validateAnswerIsAlone(
    calls: readonly { call: ToolCallResult }[],
    receipts: readonly ApplicationToolReceipt[],
    projectContext?: ProjectContext
): ValidatedAnswer {
    const answerCall = calls.find(({ call }) => call.name === ANSWER_RESPOND_TOOL_NAME);
    if (answerCall === undefined) {
        return { status: 'accepted', answer: null };
    }
    if (calls.length > 1) {
        return { status: 'rejected', reason: 'Provider combined an answer with another terminal call.' };
    }
    const parsed = parseAnswerRespond(answerCall.call.arguments);
    if (parsed.status === 'rejected') {
        return parsed;
    }
    return resolveAnswerRespond(parsed.answer, receipts, projectContext);
}

export function validateCatalogTerminalCalls(
    calls: readonly { call: ToolCallResult }[],
    context: TerminalCallValidationContext
): ValidatedTerminalCalls {
    const declineValidation = validateDeclineIsAlone(calls);
    if (declineValidation.status === 'rejected') {
        return declineValidation;
    }
    const answerValidation = validateAnswerIsAlone(calls, context.receipts, context.projectContext);
    if (answerValidation.status === 'rejected') {
        return answerValidation;
    }
    const proposalCountRejection = validateOneProposalPerTurn(calls);
    if (proposalCountRejection !== null) {
        return { status: 'rejected', reason: proposalCountRejection };
    }
    for (const { call } of calls) {
        if (call.name !== COMMAND_BATCH_PROPOSAL_TOOL_NAME) {
            continue;
        }
        const rejection = validateCommandBatchProposal(call, context.retainedCompilations);
        if (rejection !== null) {
            return { status: 'rejected', reason: rejection };
        }
        const references = call.arguments.compiledCallIds;
        if (
            Array.isArray(references) &&
            references.some((callId: unknown) => {
                const retained = typeof callId === 'string' ? context.retainedCompilations.get(callId) : undefined;
                return retained === undefined || retained.revision !== context.compilationRevisions[retained.kind];
            })
        ) {
            return {
                status: 'rejected',
                reason: 'Provider referenced a stale transform compilation or recipe expansion, or measured preview.',
            };
        }
    }
    return { status: 'accepted', decline: declineValidation.decline, answer: answerValidation.answer };
}
