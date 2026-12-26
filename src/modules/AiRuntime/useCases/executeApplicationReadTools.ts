import { getMixRecipeCatalog } from '#/modules/Arrangement/useCases';
import {
    getExecutableAppActionIntentCatalogUnicodeLength,
    MAX_EXECUTABLE_APP_ACTION_INTENT_CATALOG_INTENT_LENGTH,
} from '#/modules/Command/useCases';
import {
    bindMusicalContentQuery,
    type captureMusicalContentBinding,
    parseAgentDiscoveryInput,
    parseSemanticProjectQueryInput,
    queryAgentDiscovery,
    querySemanticProject,
} from '#/modules/Project/useCases';

import { APPLICATION_OWNED_CAPABILITY_OPERATIONS } from '../models/AgentCapabilityOperations';
import { AGENT_CATALOG_CATEGORIES, type AgentCatalogCategory } from '../models/AgentToolCatalogNames';
import { type ApplicationToolReceipt } from '../models/ApplicationOwnedTool';
import { failureReceipt } from '../services/applicationToolReceiptBudget';
import { type ToolCallResult } from '../transformers/toolCallParser';

import {
    AGENT_CAPABILITIES_TOOL_NAME,
    AGENT_CATALOG_CURSOR_MAX_LENGTH,
    AGENT_CATALOG_CURSOR_PATTERN,
    AGENT_CATALOG_DISCOVERY_TOOL_NAME,
    AGENT_COMMAND_INDEX_SEARCH_TOOL_NAME,
    AGENT_DEVICE_MANIFEST_TOOL_NAME,
    COMMAND_HISTORY_TOOL_NAME,
    PROJECT_DISCOVERY_TOOL_NAME,
    PROJECT_QUERY_TOOL_NAME,
    PROJECT_RESOLVE_TOOL_NAME,
    RECIPE_DISCOVERY_TOOL_NAME,
} from './agentToolCatalog';
import { DEFERRED_AGENT_CAPABILITIES } from './deferredAgentCapabilities';
import { discoverMixRecipes } from './discoverMixRecipes';
import { executeDeviceManifest } from './executeDeviceManifestRead';
import { getAgentToolCatalogEntries } from './getAgentToolCatalogEntries';
import { parseRecipeDiscoveryInput } from './parseRecipeDiscoveryInput';
import { readMusicalContentRefusalMessage } from './readMusicalContentRefusalMessage';

const MAX_FILTER_STRING_LENGTH = 256;
const CATALOG_CURSOR_PATTERN = new RegExp(AGENT_CATALOG_CURSOR_PATTERN, 'u');

type QueryInput = Parameters<typeof querySemanticProject>[0];
type DiscoveryInput = Parameters<typeof queryAgentDiscovery>[0];
type DiscoveryVerdict = Exclude<ReturnType<typeof queryAgentDiscovery>, { status: 'receipt' }>;
type ParsedQuery = { status: 'valid'; input: QueryInput } | { status: 'invalid'; reason: string };
type ParsedDiscovery = { status: 'valid'; input: DiscoveryInput } | { status: 'invalid'; reason: string };

const STRICT_CONTRACT_PART: Readonly<Record<'arguments' | 'filters' | 'page' | 'revision', string>> = {
    arguments: 'arguments do not match',
    filters: 'filters do not match',
    page: 'page does not match',
    revision: 'revision does not match',
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseProjectQueryArguments(
    argumentsValue: Record<string, unknown>,
    binding?: ReturnType<typeof captureMusicalContentBinding>
): ParsedQuery {
    if (argumentsValue.type === 'musical-content' && binding === undefined) {
        return { status: 'invalid', reason: 'Musical evidence binding is unavailable.' };
    }
    let parsed: ReturnType<typeof parseSemanticProjectQueryInput>;
    if (argumentsValue.type === 'musical-content' && binding !== undefined) {
        parsed = bindMusicalContentQuery(argumentsValue, binding);
    } else {
        parsed = parseSemanticProjectQueryInput(argumentsValue);
    }
    if (parsed.status === 'invalid') {
        return {
            status: 'invalid',
            reason: `project.query ${STRICT_CONTRACT_PART[parsed.reason]} the strict query contract`,
        };
    }
    return { status: 'valid', input: parsed.input };
}

function parseProjectDiscoveryArguments(argumentsValue: Record<string, unknown>): ParsedDiscovery {
    const parsed = parseAgentDiscoveryInput(argumentsValue);
    if (parsed.status === 'invalid') {
        return {
            status: 'invalid',
            reason: `project.discover ${STRICT_CONTRACT_PART[parsed.reason]} the strict discovery contract`,
        };
    }
    return { status: 'valid', input: parsed.input };
}

function executeSemanticProjectQuery(
    input: QueryInput,
    toolName: string,
    callId: string,
    turn: number
): ApplicationToolReceipt {
    try {
        const receipt = querySemanticProject(input);
        return {
            schema: 'sourdaw.application-tool-receipt',
            schemaVersion: 1,
            callId,
            toolName,
            turn,
            status: 'success',
            revision: receipt.revisionToken,
            data: receipt,
            summary: `${receipt.queryType}: ${String(receipt.items.length)} of ${String(receipt.page.total)} item(s)`,
            warnings: [...receipt.warnings],
            error: null,
        };
    } catch (error) {
        if (input.type === 'musical-content' && error instanceof Error) {
            const safeMessage = readMusicalContentRefusalMessage(error.message);
            if (safeMessage !== undefined) {
                return failureReceipt({
                    callId,
                    turn,
                    toolName,
                    code: 'musical-content-refused',
                    safeMessage,
                    retryable: true,
                });
            }
        }
        return failureReceipt({
            callId,
            turn,
            code: 'tool-execution-failed',
            safeMessage: 'Project query failed inside the application authority.',
            retryable: true,
        });
    }
}

function executeProjectQuery(
    call: ToolCallResult,
    callId: string,
    turn: number,
    binding?: ReturnType<typeof captureMusicalContentBinding>
): ApplicationToolReceipt {
    const parsed = parseProjectQueryArguments(call.arguments, binding);
    if (parsed.status === 'invalid') {
        return failureReceipt({
            callId,
            turn,
            code: 'invalid-tool-arguments',
            safeMessage: parsed.reason,
            retryable: true,
        });
    }
    return executeSemanticProjectQuery(parsed.input, PROJECT_QUERY_TOOL_NAME, callId, turn);
}

function discoveryVerdictReceipt(verdict: DiscoveryVerdict, callId: string, turn: number): ApplicationToolReceipt {
    const safeMessage = `${PROJECT_DISCOVERY_TOOL_NAME} ${verdict.domain}: ${verdict.status} (${verdict.reason})`;
    return {
        schema: 'sourdaw.application-tool-receipt',
        schemaVersion: 1,
        callId,
        toolName: PROJECT_DISCOVERY_TOOL_NAME,
        turn,
        status: 'failure',
        revision: null,
        data: { status: verdict.status, domain: verdict.domain, reason: verdict.reason },
        summary: safeMessage,
        warnings: [],
        error: {
            code: verdict.status === 'unavailable' ? 'unavailable-tool' : 'invalid-tool-arguments',
            safeMessage,
            retryable: false,
        },
    };
}

function executeProjectDiscovery(call: ToolCallResult, callId: string, turn: number): ApplicationToolReceipt {
    const parsed = parseProjectDiscoveryArguments(call.arguments);
    if (parsed.status === 'invalid') {
        return failureReceipt({
            callId,
            toolName: PROJECT_DISCOVERY_TOOL_NAME,
            turn,
            code: 'invalid-tool-arguments',
            safeMessage: parsed.reason,
            retryable: true,
        });
    }
    try {
        const result = queryAgentDiscovery(parsed.input);
        if (result.status !== 'receipt') {
            return discoveryVerdictReceipt(result, callId, turn);
        }
        const receipt = result.receipt;
        return {
            schema: 'sourdaw.application-tool-receipt',
            schemaVersion: 1,
            callId,
            toolName: PROJECT_DISCOVERY_TOOL_NAME,
            turn,
            status: 'success',
            revision: receipt.revisionToken,
            data: receipt,
            summary: `${receipt.domain}: ${String(receipt.items.length)} of ${String(receipt.page.total)} item(s)`,
            warnings: [...receipt.warnings],
            error: null,
        };
    } catch {
        return failureReceipt({
            callId,
            toolName: PROJECT_DISCOVERY_TOOL_NAME,
            turn,
            code: 'tool-execution-failed',
            safeMessage: 'Project discovery failed inside the application authority.',
            retryable: true,
        });
    }
}

function executeProjectResolve(call: ToolCallResult, callId: string, turn: number): ApplicationToolReceipt {
    if (
        Object.keys(call.arguments).length !== 1 ||
        typeof call.arguments.stableId !== 'string' ||
        call.arguments.stableId.length === 0 ||
        call.arguments.stableId.length > MAX_FILTER_STRING_LENGTH
    ) {
        return failureReceipt({
            callId,
            toolName: PROJECT_RESOLVE_TOOL_NAME,
            turn,
            code: 'invalid-tool-arguments',
            safeMessage: 'project.resolve arguments do not match the strict resolve contract',
            retryable: true,
        });
    }
    return executeSemanticProjectQuery(
        { type: 'object', filters: { stableId: call.arguments.stableId } },
        PROJECT_RESOLVE_TOOL_NAME,
        callId,
        turn
    );
}

function executeCommandHistory(call: ToolCallResult, callId: string, turn: number): ApplicationToolReceipt {
    const parsed = parseProjectQueryArguments({ type: 'history', ...call.arguments });
    if (parsed.status === 'invalid') {
        return failureReceipt({
            callId,
            toolName: COMMAND_HISTORY_TOOL_NAME,
            turn,
            code: 'invalid-tool-arguments',
            safeMessage: 'command.history arguments do not match the strict history contract',
            retryable: true,
        });
    }
    return executeSemanticProjectQuery(parsed.input, COMMAND_HISTORY_TOOL_NAME, callId, turn);
}

function executeCapabilities(call: ToolCallResult, callId: string, turn: number): ApplicationToolReceipt {
    if (Object.keys(call.arguments).length > 0) {
        return failureReceipt({
            callId,
            toolName: AGENT_CAPABILITIES_TOOL_NAME,
            turn,
            code: 'invalid-tool-arguments',
            safeMessage: 'agent.capabilities accepts no arguments',
            retryable: true,
        });
    }
    const operations = [...APPLICATION_OWNED_CAPABILITY_OPERATIONS, ...DEFERRED_AGENT_CAPABILITIES];
    return {
        schema: 'sourdaw.application-tool-receipt',
        schemaVersion: 1,
        callId,
        toolName: AGENT_CAPABILITIES_TOOL_NAME,
        turn,
        status: 'success',
        revision: null,
        data: {
            schema: 'sourdaw.agent-capabilities',
            schemaVersion: 1,
            operations,
        },
        summary: `${String(operations.length)} application-owned capability contract(s)`,
        warnings: [
            'Command preview, approval, and commit remain application-managed lifecycle steps.',
            'Deferred capabilities are reported for planning only; calling one is refused before any application work.',
        ],
        error: null,
    };
}

function isCatalogCategory(value: unknown): value is AgentCatalogCategory {
    return typeof value === 'string' && AGENT_CATALOG_CATEGORIES.some((category) => category === value);
}

function isValidCatalogCursor(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        value.length > 0 &&
        value.length <= AGENT_CATALOG_CURSOR_MAX_LENGTH &&
        CATALOG_CURSOR_PATTERN.test(value)
    );
}

function isValidCatalogLimit(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 8;
}

function parseCatalogPage(pageValue: unknown): { cursor?: string; limit?: number } | null | undefined {
    if (pageValue === undefined) {
        return undefined;
    }
    if (!isRecord(pageValue) || Object.keys(pageValue).some((key) => key !== 'cursor' && key !== 'limit')) {
        return null;
    }
    if (pageValue.cursor !== undefined && !isValidCatalogCursor(pageValue.cursor)) {
        return null;
    }
    if (pageValue.limit !== undefined && !isValidCatalogLimit(pageValue.limit)) {
        return null;
    }
    const page: { cursor?: string; limit?: number } = {};
    if (typeof pageValue.cursor === 'string') {
        page.cursor = pageValue.cursor;
    }
    if (typeof pageValue.limit === 'number') {
        page.limit = pageValue.limit;
    }
    return page;
}

function parseCatalogDiscoveryNames(namesValue: unknown): string[] | null {
    if (!Array.isArray(namesValue) || namesValue.length === 0 || namesValue.length > 8) {
        return null;
    }
    const names: string[] = [];
    for (const name of namesValue) {
        if (typeof name !== 'string' || name.length === 0 || name.length > 128 || names.includes(name)) {
            return null;
        }
        names.push(name);
    }
    return names;
}

function parseCatalogDiscoveryArguments(
    argumentsValue: Record<string, unknown>
):
    | { status: 'valid'; input: Parameters<typeof getAgentToolCatalogEntries>[0] }
    | { status: 'invalid'; reason: string } {
    if (
        Object.keys(argumentsValue).some(
            (key) => key !== 'category' && key !== 'intent' && key !== 'names' && key !== 'page'
        )
    ) {
        return {
            status: 'invalid',
            reason: 'agent.catalog.discover arguments do not match the strict catalog contract',
        };
    }
    const category = argumentsValue.category;
    if (!isCatalogCategory(category)) {
        return { status: 'invalid', reason: 'agent.catalog.discover category is unavailable' };
    }
    const names = parseCatalogDiscoveryNames(argumentsValue.names);
    if (names === null) {
        return {
            status: 'invalid',
            reason: 'agent.catalog.discover names do not match the strict catalog contract',
        };
    }
    if (argumentsValue.intent !== undefined) {
        return {
            status: 'invalid',
            reason: 'agent.catalog.discover intent is available only for command-index',
        };
    }
    const page = parseCatalogPage(argumentsValue.page);
    if (page === null) {
        return {
            status: 'invalid',
            reason: 'agent.catalog.discover page does not match the strict catalog contract',
        };
    }
    const input: Parameters<typeof getAgentToolCatalogEntries>[0] = { category, names };
    if (page !== undefined) {
        input.page = page;
    }
    return { status: 'valid', input };
}

function parseCommandIndexSearchArguments(
    argumentsValue: Record<string, unknown>
):
    | { status: 'valid'; input: Parameters<typeof getAgentToolCatalogEntries>[0] }
    | { status: 'invalid'; reason: string } {
    if (Object.keys(argumentsValue).some((key) => key !== 'intent' && key !== 'page')) {
        return {
            status: 'invalid',
            reason: 'agent.command-index.search arguments do not match the strict catalog contract',
        };
    }
    const intent = argumentsValue.intent;
    if (typeof intent !== 'string') {
        return {
            status: 'invalid',
            reason: 'agent.command-index.search intent does not match the strict catalog contract',
        };
    }
    const intentLength = getExecutableAppActionIntentCatalogUnicodeLength(intent);
    if (intentLength === 0 || intentLength > MAX_EXECUTABLE_APP_ACTION_INTENT_CATALOG_INTENT_LENGTH) {
        return {
            status: 'invalid',
            reason: 'agent.command-index.search intent does not match the strict catalog contract',
        };
    }
    const page = parseCatalogPage(argumentsValue.page);
    if (page === null) {
        return {
            status: 'invalid',
            reason: 'agent.command-index.search page does not match the strict catalog contract',
        };
    }
    const input: Parameters<typeof getAgentToolCatalogEntries>[0] = { category: 'command-index', intent };
    if (page !== undefined) {
        input.page = page;
    }
    return { status: 'valid', input };
}

function executeCatalogDiscovery(call: ToolCallResult, callId: string, turn: number): ApplicationToolReceipt {
    let parsed: ReturnType<typeof parseCatalogDiscoveryArguments>;
    if (call.name === AGENT_COMMAND_INDEX_SEARCH_TOOL_NAME) {
        parsed = parseCommandIndexSearchArguments(call.arguments);
    } else {
        parsed = parseCatalogDiscoveryArguments(call.arguments);
    }
    if (parsed.status === 'invalid') {
        return failureReceipt({
            callId,
            toolName: call.name,
            turn,
            code: 'invalid-tool-arguments',
            safeMessage: parsed.reason,
            retryable: true,
        });
    }
    try {
        const catalog = getAgentToolCatalogEntries(parsed.input);
        const isCommandIndex = catalog.category === 'command-index';
        const warnings: string[] = [];
        if (catalog.truncated) {
            warnings.push(
                isCommandIndex
                    ? 'Command index page is truncated; continue with the same normalized search intent and cursor.'
                    : 'Catalog page is truncated; continue only this exact requested name set.'
            );
        }
        return {
            schema: 'sourdaw.application-tool-receipt',
            schemaVersion: 1,
            callId,
            toolName: call.name,
            turn,
            status: 'success',
            revision: null,
            data: catalog,
            summary: isCommandIndex
                ? `command-index: ${String(catalog.items.length)} command(s)`
                : `${catalog.category}: ${String(catalog.items.length)} schema(s)`,
            warnings,
            error: null,
        };
    } catch {
        return failureReceipt({
            callId,
            toolName: call.name,
            turn,
            code: 'invalid-tool-arguments',
            safeMessage: 'Catalog request was rejected by the application contract.',
            retryable: true,
        });
    }
}

function executeRecipeDiscovery(call: ToolCallResult, callId: string, turn: number): ApplicationToolReceipt {
    const parsed = parseRecipeDiscoveryInput(call.arguments, getMixRecipeCatalog().roles);
    if (parsed.status === 'invalid') {
        return failureReceipt({
            callId,
            toolName: RECIPE_DISCOVERY_TOOL_NAME,
            turn,
            code: 'invalid-tool-arguments',
            safeMessage: parsed.reason,
            retryable: true,
        });
    }
    try {
        const result = discoverMixRecipes(parsed.input);
        if (result.status === 'invalid-target') {
            return failureReceipt({
                callId,
                toolName: RECIPE_DISCOVERY_TOOL_NAME,
                turn,
                code: 'invalid-tool-arguments',
                safeMessage: `recipe.discover targetId "${result.targetId}" is not a track in the project.`,
                retryable: true,
            });
        }
        return {
            schema: 'sourdaw.application-tool-receipt',
            schemaVersion: 1,
            callId,
            toolName: RECIPE_DISCOVERY_TOOL_NAME,
            turn,
            status: 'success',
            revision: null,
            data: result.data,
            summary: `${String(result.data.candidates.length)} of ${String(result.data.total)} recipe(s)`,
            warnings: [...result.warnings],
            error: null,
        };
    } catch {
        return failureReceipt({
            callId,
            toolName: RECIPE_DISCOVERY_TOOL_NAME,
            turn,
            code: 'tool-execution-failed',
            safeMessage: 'Recipe discovery failed inside the application authority.',
            retryable: true,
        });
    }
}

export function executeSafeRead(
    call: ToolCallResult,
    callId: string,
    turn: number,
    binding?: ReturnType<typeof captureMusicalContentBinding>
): ApplicationToolReceipt {
    switch (call.name) {
        case PROJECT_QUERY_TOOL_NAME:
            return executeProjectQuery(call, callId, turn, binding);
        case PROJECT_DISCOVERY_TOOL_NAME:
            return executeProjectDiscovery(call, callId, turn);
        case PROJECT_RESOLVE_TOOL_NAME:
            return executeProjectResolve(call, callId, turn);
        case AGENT_CAPABILITIES_TOOL_NAME:
            return executeCapabilities(call, callId, turn);
        case AGENT_DEVICE_MANIFEST_TOOL_NAME:
            return executeDeviceManifest(call, callId, turn);
        case AGENT_CATALOG_DISCOVERY_TOOL_NAME:
        case AGENT_COMMAND_INDEX_SEARCH_TOOL_NAME:
            return executeCatalogDiscovery(call, callId, turn);
        case COMMAND_HISTORY_TOOL_NAME:
            return executeCommandHistory(call, callId, turn);
        case RECIPE_DISCOVERY_TOOL_NAME:
            return executeRecipeDiscovery(call, callId, turn);
        default:
            return failureReceipt({
                callId,
                toolName: call.name,
                turn,
                code: 'unavailable-tool',
                safeMessage: 'Requested application tool is unavailable.',
                retryable: false,
            });
    }
}
