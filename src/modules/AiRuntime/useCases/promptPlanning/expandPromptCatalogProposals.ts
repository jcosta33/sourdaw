import { MAX_LLM_ACTIONS_PER_BATCH } from '../../models/LlmActionLimits';
import { normalizeAgentPlanProposal } from '../../transformers/normalizeAgentPlanProposal';
import { type ToolCallResult } from '../../transformers/toolCallParser';
import {
    ANALYSIS_REQUEST_TOOL_NAME,
    COMMAND_BATCH_PROPOSAL_TOOL_NAME,
    RENDER_REQUEST_TOOL_NAME,
} from '../agentToolCatalog';

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type CatalogExpansion = { status: 'invalid'; reason: string } | { status: 'valid'; calls: ToolCallResult[] };

function invalidCatalogExpansion(reason: string): CatalogExpansion {
    return { status: 'invalid', reason };
}

function validateCatalogProposalArguments(
    value: Record<string, unknown>
): value is { commands: unknown[]; plan?: unknown } {
    if (Object.keys(value).some((key) => key !== 'commands' && key !== 'plan' && key !== 'constraints')) {
        return false;
    }
    if (!Array.isArray(value.commands)) {
        return false;
    }
    return value.plan === undefined || normalizeAgentPlanProposal(value.plan) !== null;
}

function readCatalogCommand(value: unknown): ToolCallResult | CatalogExpansion {
    if (!isRecord(value) || Object.keys(value).some((key) => key !== 'name' && key !== 'arguments')) {
        return invalidCatalogExpansion('Provider command batch proposal has an invalid command shape.');
    }
    if (
        typeof value.name !== 'string' ||
        value.name.length === 0 ||
        value.name.length > 128 ||
        !isRecord(value.arguments)
    ) {
        return invalidCatalogExpansion('Provider command batch proposal has an invalid command.');
    }
    return { name: value.name, arguments: value.arguments };
}

function readCatalogProposalCalls(proposal: ToolCallResult): ToolCallResult[] | CatalogExpansion {
    const arguments_ = proposal.arguments;
    if (!validateCatalogProposalArguments(arguments_)) {
        return invalidCatalogExpansion('Provider command batch proposal does not match the strict catalog contract.');
    }
    const commands = arguments_.commands;
    if (commands.length === 0 || commands.length > MAX_LLM_ACTIONS_PER_BATCH) {
        return invalidCatalogExpansion('Provider command batch proposal exceeds the command budget.');
    }
    const expandedCommands: ToolCallResult[] = [];
    for (const command of commands) {
        const read = readCatalogCommand(command);
        if ('status' in read) {
            return read;
        }
        expandedCommands.push(read);
    }
    return expandedCommands;
}

function readRenderRequestExpansion(call: ToolCallResult): CatalogExpansion {
    const sectionIds = call.arguments.sectionIds;
    if (
        Object.keys(call.arguments).length !== 1 ||
        !Array.isArray(sectionIds) ||
        sectionIds.length === 0 ||
        sectionIds.length > 32 ||
        sectionIds.some(
            (sectionId) => typeof sectionId !== 'string' || sectionId.length === 0 || sectionId.length > 256
        )
    ) {
        return invalidCatalogExpansion('Provider render request does not match the strict catalog contract.');
    }
    return { status: 'valid', calls: [{ name: 'renderProjectSections', arguments: { sectionIds } }] };
}

function readAnalysisRequestExpansion(call: ToolCallResult): CatalogExpansion {
    if (Object.keys(call.arguments).length !== 1 || call.arguments.scope !== 'mix') {
        return invalidCatalogExpansion('Provider analysis request does not match the strict catalog contract.');
    }
    return { status: 'valid', calls: [{ name: 'analyzeMix', arguments: {} }] };
}

export function expandCatalogProposals(calls: readonly ToolCallResult[]): CatalogExpansion {
    const proposals = calls.filter((call) => call.name === COMMAND_BATCH_PROPOSAL_TOOL_NAME);
    if (proposals.length > 1) {
        return invalidCatalogExpansion('Provider proposed more than one command batch.');
    }
    const proposal = proposals[0];
    const expandedByCall = new Map<ToolCallResult, ToolCallResult[]>();
    if (proposal) {
        const expanded = readCatalogProposalCalls(proposal);
        if (!Array.isArray(expanded)) {
            return expanded;
        }
        expandedByCall.set(proposal, expanded);
    }
    for (const proposalCall of calls) {
        let expansion: CatalogExpansion | null = null;
        if (proposalCall.name === RENDER_REQUEST_TOOL_NAME) {
            expansion = readRenderRequestExpansion(proposalCall);
        } else if (proposalCall.name === ANALYSIS_REQUEST_TOOL_NAME) {
            expansion = readAnalysisRequestExpansion(proposalCall);
        }
        if (expansion === null) {
            continue;
        }
        if (expansion.status === 'invalid') {
            return expansion;
        }
        expandedByCall.set(proposalCall, expansion.calls);
    }
    return { status: 'valid', calls: calls.flatMap((call) => expandedByCall.get(call) ?? [call]) };
}
