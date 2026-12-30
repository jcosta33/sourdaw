import { AGENT_DATA_CATEGORIES } from '../../models/AgentDataPolicy';

import { isRecord, readNonNegativeInteger, readNullableString, readString, readStringArray } from './readPrimitives';

import type { AgentRunProviderUsage } from '../../models/AgentRun';
import type { UnknownRecord } from './readPrimitives';

const PROVIDER_USAGE_PROVENANCES: readonly AgentRunProviderUsage['provenance'][] = [
    'provider-reported',
    'versioned-estimate',
    'unavailable',
];
const PROVIDER_USAGE_STATUSES: readonly NonNullable<AgentRunProviderUsage['status']>[] = [
    'complete',
    'partial',
    'failed',
    'cancelled',
    'unavailable',
];
const PROVIDER_USAGE_PARTIAL_OUTPUT_DISPOSITIONS: readonly NonNullable<
    AgentRunProviderUsage['partialOutputDisposition']
>[] = ['none', 'preserve', 'discard'];
const PROVIDER_USAGE_EXECUTORS: readonly NonNullable<AgentRunProviderUsage['executor']>[] = [
    'webllm',
    'cloud',
    'legacy-unknown',
];

function readOptionalNonNegativeInteger(value: unknown): number | null | undefined {
    if (value === undefined) {
        return undefined;
    }
    return readNonNegativeInteger(value);
}

function readNullableNonNegativeInteger(value: unknown): number | null {
    if (value === null) {
        return null;
    }
    return readNonNegativeInteger(value);
}

function readOptionalNullableNonNegativeInteger(value: unknown): number | null | undefined {
    if (value === undefined) {
        return undefined;
    }
    if (value === null) {
        return null;
    }
    return readNonNegativeInteger(value);
}

function readOptionalString(value: unknown): string | null | undefined {
    if (value === undefined) {
        return undefined;
    }
    return readString(value);
}

function readOptionalNullableString(value: unknown): string | null | undefined {
    if (value === undefined) {
        return undefined;
    }
    return readNullableString(value);
}

function readOptionalEnumeration<TEnum extends string>(value: unknown, allowed: readonly TEnum[]): TEnum | undefined {
    if (value === undefined) {
        return undefined;
    }
    return allowed.find((candidate) => candidate === value);
}

function readProviderUsageExecutor(value: unknown): AgentRunProviderUsage['executor'] {
    if (value === 'native') {
        return 'legacy-unknown';
    }
    if (value === undefined) {
        return undefined;
    }
    return PROVIDER_USAGE_EXECUTORS.find((candidate) => candidate === value);
}

function readProviderUsageTokenFields(value: UnknownRecord): {
    inputTokens: number | null;
    outputTokens: number | null;
    cachedInputTokens: number | null | undefined;
    cacheWriteInputTokens: number | null | undefined;
} | null {
    const inputTokens = readNullableNonNegativeInteger(value.inputTokens);
    if (inputTokens === null && value.inputTokens !== null) {
        return null;
    }
    const outputTokens = readNullableNonNegativeInteger(value.outputTokens);
    if (outputTokens === null && value.outputTokens !== null) {
        return null;
    }
    const cachedInputTokens = readOptionalNullableNonNegativeInteger(value.cachedInputTokens);
    if (cachedInputTokens === null && value.cachedInputTokens !== null) {
        return null;
    }
    const cacheWriteInputTokens = readOptionalNullableNonNegativeInteger(value.cacheWriteInputTokens);
    if (cacheWriteInputTokens === null && value.cacheWriteInputTokens !== null) {
        return null;
    }
    return { inputTokens, outputTokens, cachedInputTokens, cacheWriteInputTokens };
}

function isUnknownDisclosureRetention(value: unknown): boolean {
    if (!isRecord(value)) {
        return false;
    }
    if (Object.keys(value).length !== 5) {
        return false;
    }
    return (
        value.applicationState === 'unknown' &&
        value.abuseMonitoring === 'unknown' &&
        value.promptCache === 'unknown' &&
        value.safetyLegalException === 'unknown' &&
        value.unknown === 'unknown'
    );
}

function isKnownAgentDataCategory(value: unknown): boolean {
    return typeof value === 'string' && (AGENT_DATA_CATEGORIES as readonly string[]).includes(value);
}

function readProviderUsageDisclosure(value: unknown): AgentRunProviderUsage['disclosure'] | null | undefined {
    if (value === undefined) {
        return undefined;
    }
    if (!isRecord(value)) {
        return null;
    }
    const requestId = readString(value.requestId);
    const categories = readStringArray(value.categories);
    const retention = value.retention;
    if (requestId === null) {
        return null;
    }
    if (categories === null) {
        return null;
    }
    if (!categories.every(isKnownAgentDataCategory)) {
        return null;
    }
    if (!isUnknownDisclosureRetention(retention)) {
        return null;
    }
    return {
        requestId,
        categories,
        retention: {
            applicationState: 'unknown' as const,
            abuseMonitoring: 'unknown' as const,
            promptCache: 'unknown' as const,
            safetyLegalException: 'unknown' as const,
            unknown: 'unknown' as const,
        },
    };
}

type ProviderUsageReadFields = {
    provider: string | null;
    attempt: number | null | undefined;
    model: string | null | undefined;
    inputTokens: number | null;
    outputTokens: number | null;
    cachedInputTokens: number | null | undefined;
    provenance: AgentRunProviderUsage['provenance'] | undefined;
    correlationId: string | null | undefined;
    status: AgentRunProviderUsage['status'];
    retryable: boolean | null | undefined;
    retryableValid: boolean;
    partialOutputDisposition: AgentRunProviderUsage['partialOutputDisposition'];
    routeId: string | null | undefined;
    executor: AgentRunProviderUsage['executor'];
    fallbackReason: string | null | undefined;
    disclosure: AgentRunProviderUsage['disclosure'] | null | undefined;
    strictToolSchemas: boolean | undefined;
    strictToolSchemasValid: boolean;
    cacheWriteInputTokens: number | null | undefined;
};

type ProviderUsageValidFields = ProviderUsageReadFields & {
    provider: string;
    attempt: number | undefined;
    model: string | null;
    provenance: AgentRunProviderUsage['provenance'];
    correlationId: string | undefined;
    routeId: string | undefined;
    fallbackReason: string | null | undefined;
    disclosure: AgentRunProviderUsage['disclosure'];
};

function areProviderUsageFieldsValid(
    value: UnknownRecord,
    fields: ProviderUsageReadFields
): fields is ProviderUsageValidFields {
    const invalid = [
        fields.provider === null,
        fields.attempt === null || (fields.attempt !== undefined && fields.attempt < 1),
        fields.model === undefined,
        fields.provenance === undefined,
        fields.correlationId === null,
        value.status !== undefined && fields.status === undefined,
        !fields.retryableValid,
        value.partialOutputDisposition !== undefined && fields.partialOutputDisposition === undefined,
        fields.routeId === null,
        value.executor !== undefined && fields.executor === undefined,
        value.fallbackReason !== undefined && fields.fallbackReason === undefined,
        fields.disclosure === null,
        !fields.strictToolSchemasValid,
    ];
    return !invalid.some(Boolean);
}

function readProviderUsageFields(
    value: UnknownRecord,
    tokenFields: {
        inputTokens: number | null;
        outputTokens: number | null;
        cachedInputTokens: number | null | undefined;
        cacheWriteInputTokens: number | null | undefined;
    }
): ProviderUsageReadFields {
    return {
        provider: readString(value.provider),
        attempt: readOptionalNonNegativeInteger(value.attempt),
        model: readNullableString(value.model),
        inputTokens: tokenFields.inputTokens,
        outputTokens: tokenFields.outputTokens,
        cachedInputTokens: tokenFields.cachedInputTokens,
        provenance: readOptionalEnumeration(value.provenance, PROVIDER_USAGE_PROVENANCES),
        correlationId: readOptionalString(value.correlationId),
        status: readOptionalEnumeration(value.status, PROVIDER_USAGE_STATUSES),
        retryable: typeof value.retryable === 'boolean' || value.retryable === null ? value.retryable : undefined,
        retryableValid:
            value.retryable === undefined || value.retryable === null || typeof value.retryable === 'boolean',
        partialOutputDisposition: readOptionalEnumeration(
            value.partialOutputDisposition,
            PROVIDER_USAGE_PARTIAL_OUTPUT_DISPOSITIONS
        ),
        routeId: readOptionalString(value.routeId),
        executor: readProviderUsageExecutor(value.executor),
        fallbackReason: readOptionalNullableString(value.fallbackReason),
        disclosure: readProviderUsageDisclosure(value.disclosure),
        strictToolSchemas: typeof value.strictToolSchemas === 'boolean' ? value.strictToolSchemas : undefined,
        strictToolSchemasValid: value.strictToolSchemas === undefined || typeof value.strictToolSchemas === 'boolean',
        cacheWriteInputTokens: tokenFields.cacheWriteInputTokens,
    };
}

function assignProviderUsageIdentityFields(usage: AgentRunProviderUsage, fields: ProviderUsageValidFields): void {
    if (fields.attempt !== undefined) {
        usage.attempt = fields.attempt;
    }
    if (fields.cachedInputTokens !== undefined) {
        usage.cachedInputTokens = fields.cachedInputTokens;
    }
    if (fields.correlationId !== undefined) {
        usage.correlationId = fields.correlationId;
    }
    if (fields.status !== undefined) {
        usage.status = fields.status;
    }
    if (fields.retryable !== undefined) {
        usage.retryable = fields.retryable;
    }
    if (fields.partialOutputDisposition !== undefined) {
        usage.partialOutputDisposition = fields.partialOutputDisposition;
    }
}

function assignProviderUsageRoutingFields(usage: AgentRunProviderUsage, fields: ProviderUsageValidFields): void {
    if (fields.routeId !== undefined) {
        usage.routeId = fields.routeId;
    }
    if (fields.executor !== undefined) {
        usage.executor = fields.executor;
    }
    if (fields.fallbackReason !== undefined) {
        usage.fallbackReason = fields.fallbackReason;
    }
    if (fields.disclosure !== undefined) {
        usage.disclosure = fields.disclosure;
    }
    if (fields.strictToolSchemas !== undefined) {
        usage.strictToolSchemas = fields.strictToolSchemas;
    }
    if (fields.cacheWriteInputTokens !== undefined) {
        usage.cacheWriteInputTokens = fields.cacheWriteInputTokens;
    }
}

function buildProviderUsage(fields: ProviderUsageValidFields): AgentRunProviderUsage {
    const attemptFields: Pick<AgentRunProviderUsage, 'attempt'> = {};
    if (typeof fields.attempt === 'number') {
        attemptFields.attempt = fields.attempt;
    }
    const cachedInputTokenFields: Pick<AgentRunProviderUsage, 'cachedInputTokens'> = {};
    if (fields.cachedInputTokens !== undefined) {
        cachedInputTokenFields.cachedInputTokens = fields.cachedInputTokens;
    }
    const usage: AgentRunProviderUsage = {
        ...attemptFields,
        provider: fields.provider,
        model: fields.model,
        inputTokens: fields.inputTokens,
        outputTokens: fields.outputTokens,
        ...cachedInputTokenFields,
        provenance: fields.provenance,
    };
    assignProviderUsageIdentityFields(usage, fields);
    assignProviderUsageRoutingFields(usage, fields);
    return usage;
}

export function readProviderUsage(value: unknown): AgentRunProviderUsage | null {
    if (!isRecord(value)) {
        return null;
    }
    const tokenFields = readProviderUsageTokenFields(value);
    if (tokenFields === null) {
        return null;
    }
    const fields = readProviderUsageFields(value, tokenFields);
    if (!areProviderUsageFieldsValid(value, fields)) {
        return null;
    }
    return buildProviderUsage(fields);
}
