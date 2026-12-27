import { canonicalJson } from '#/utils/canonicalDigest';

import { ANALYSIS_DETECT_TRANSIENTS_TOOL_NAME } from '../../models/AgentToolCatalogNames';
import { type ApplicationToolReceipt } from '../../models/ApplicationOwnedTool';
import { type ToolCallResult } from '../../transformers/toolCallParser';
import { AGENT_CATALOG_DISCOVERY_TOOL_NAME, getAgentToolCatalogSchemas } from '../agentToolCatalog';

type ToolCatalogSchema = ReturnType<typeof getAgentToolCatalogSchemas>[number];

function isTransientDiscoveryCall(call: ToolCallResult): boolean {
    if (call.name !== AGENT_CATALOG_DISCOVERY_TOOL_NAME) {
        return false;
    }
    if (call.arguments.category !== 'analysis') {
        return false;
    }
    if (!Array.isArray(call.arguments.names)) {
        return false;
    }
    return call.arguments.names.includes(ANALYSIS_DETECT_TRANSIENTS_TOOL_NAME);
}

function isSuccessfulTransientDiscoveryReceipt(
    receipt: ApplicationToolReceipt | undefined,
    canonical: ToolCatalogSchema
): boolean {
    if (receipt?.status !== 'success') {
        return false;
    }
    if (typeof receipt.data !== 'object') {
        return false;
    }
    if (receipt.data === null) {
        return false;
    }
    if (Array.isArray(receipt.data)) {
        return false;
    }
    const data = receipt.data as Record<string, unknown>;
    if (data.schema !== 'sourdaw.agent-tool-catalog') {
        return false;
    }
    if (data.schemaVersion !== 1) {
        return false;
    }
    if (data.category !== 'analysis') {
        return false;
    }
    if (!Array.isArray(data.items)) {
        return false;
    }
    return data.items.some((item: unknown) => canonicalJson(item) === canonicalJson(canonical));
}

export function hasAdmittedTransientDiscovery(
    calls: readonly { call: ToolCallResult; callId: string }[],
    receipts: readonly ApplicationToolReceipt[]
): boolean {
    const canonical = getAgentToolCatalogSchemas().find(
        (schema) => schema.function.name === ANALYSIS_DETECT_TRANSIENTS_TOOL_NAME
    );
    if (canonical === undefined) {
        return false;
    }
    return calls.some(({ call, callId }) => {
        if (!isTransientDiscoveryCall(call)) {
            return false;
        }
        const receipt = receipts.find((entry) => entry.callId === callId && entry.toolName === call.name);
        return isSuccessfulTransientDiscoveryReceipt(receipt, canonical);
    });
}
