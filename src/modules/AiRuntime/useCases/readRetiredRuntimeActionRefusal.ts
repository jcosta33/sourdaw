import {
    isProviderWithheldAppActionType,
    isYeastProcessorActionType,
    parseVersionedCommandBatchEnvelope,
} from '#/modules/Command/useCases';

import { isRuntimeActionType } from '../models/RuntimeAction';

type ActionTypeRef = { readonly type: string; readonly payload?: unknown };
type OperationRef = { readonly operation: string; readonly arguments: unknown };

type RetiredRuntimeActionRefusalInput = {
    actions?: readonly ActionTypeRef[];
    approvalActions?: readonly ActionTypeRef[];
    operationTypes?: readonly string[];
    operations?: readonly OperationRef[];
    commandBatch?: {
        readonly serialized: string;
        readonly authority: Parameters<typeof parseVersionedCommandBatchEnvelope>[1];
    };
};

function formatRetiredRuntimeActionRefusal(types: readonly string[]): string | null {
    const retiredTypes: string[] = [];
    const seen = new Set<string>();

    for (const type of types) {
        if (isRuntimeActionType(type) || seen.has(type)) {
            continue;
        }
        seen.add(type);
        retiredTypes.push(type);
    }

    if (retiredTypes.length === 0) {
        return null;
    }

    const [singleRetiredType] = retiredTypes;
    if (retiredTypes.length === 1 && singleRetiredType !== undefined) {
        return `This proposal contains an action the AI agent can no longer propose or execute: ${singleRetiredType}.`;
    }

    return `This proposal contains actions the AI agent can no longer propose or execute: ${retiredTypes.join(', ')}.`;
}

function lacksYeastDeviceId(action: { type: string; payload: unknown }): boolean {
    if (!isYeastProcessorActionType(action.type)) {
        return false;
    }
    const payload = action.payload;
    return (
        !payload ||
        typeof payload !== 'object' ||
        !('deviceId' in payload) ||
        typeof payload.deviceId !== 'string' ||
        payload.deviceId.trim().length === 0 ||
        payload.deviceId.startsWith('$')
    );
}

function appendBatchReferences(
    commandBatch: RetiredRuntimeActionRefusalInput['commandBatch'],
    types: string[],
    addressed: Array<{ type: string; payload: unknown }>
): void {
    if (commandBatch === undefined) {
        return;
    }
    const parsed = parseVersionedCommandBatchEnvelope(commandBatch.serialized, commandBatch.authority);
    if (parsed.status === 'valid') {
        for (const command of parsed.envelope.commands) {
            types.push(command.operation);
            addressed.push({ type: command.operation, payload: command.arguments });
        }
    }
}

function collectReferencedActions(input: RetiredRuntimeActionRefusalInput) {
    const types: string[] = [];
    const addressed: Array<{ type: string; payload: unknown }> = [];
    for (const group of [input.actions, input.approvalActions]) {
        if (group === undefined) {
            continue;
        }
        for (const action of group) {
            types.push(action.type);
            addressed.push({ type: action.type, payload: action.payload });
        }
    }
    if (input.operationTypes !== undefined) {
        for (const type of input.operationTypes) {
            types.push(type);
        }
    }
    if (input.operations !== undefined) {
        for (const operation of input.operations) {
            types.push(operation.operation);
            addressed.push({ type: operation.operation, payload: operation.arguments });
        }
    }
    appendBatchReferences(input.commandBatch, types, addressed);
    return { types, addressed };
}

export function readRetiredRuntimeActionRefusal(input: RetiredRuntimeActionRefusalInput): string | null {
    const { types, addressed } = collectReferencedActions(input);
    const retired = formatRetiredRuntimeActionRefusal(types);
    if (retired !== null) {
        return retired;
    }
    const withheld = [...new Set(types.filter(isProviderWithheldAppActionType))];
    if (withheld.length > 0) {
        return `This proposal contains actions currently withheld from AI proposals: ${withheld.join(', ')}.`;
    }
    if (addressed.some(lacksYeastDeviceId)) {
        return 'This proposal contains a Yeast action without an explicit device ID.';
    }
    return null;
}
