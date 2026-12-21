import {
    MODEL_PROVIDER_USAGE_COUNTER_NAMES,
    type ModelProviderEvent,
    type ModelProviderFinish,
    type ModelProviderUsageCounterName,
} from '../../models/ModelProviderProtocol';
import { isJsonValue } from '../../validators/matchesJsonSchema';

const MAX_PROVIDER_ID_LENGTH = 256;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidIdentityPart(value: string): boolean {
    return value.trim().length > 0 && value.length <= MAX_PROVIDER_ID_LENGTH;
}

function isUsageCounter(value: unknown): value is number | null {
    return value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}

function isUsageCounterName(value: unknown): value is ModelProviderUsageCounterName {
    return typeof value === 'string' && MODEL_PROVIDER_USAGE_COUNTER_NAMES.some((counterName) => counterName === value);
}

function isValidUnavailableCounters(value: unknown): value is readonly ModelProviderUsageCounterName[] {
    if (!Array.isArray(value) || value.length > MODEL_PROVIDER_USAGE_COUNTER_NAMES.length) {
        return false;
    }
    const counters = new Set<ModelProviderUsageCounterName>();
    for (const counter of value) {
        if (!isUsageCounterName(counter) || counters.has(counter)) {
            return false;
        }
        counters.add(counter);
    }
    return true;
}

function throwInvalidEventShape(): never {
    throw new TypeError('Provider stream event has an invalid runtime shape.');
}

function isTextOrReasoningType(value: string): boolean {
    return value === 'text' || value === 'reasoning';
}

function isStructuredOutputEventShape(value: Record<string, unknown>): boolean {
    return 'value' in value && isJsonValue(value.value);
}

function isTextOrReasoningEventShape(value: Record<string, unknown>): boolean {
    return (value.mode === 'delta' || value.mode === 'cumulative-snapshot') && typeof value.text === 'string';
}

function isToolCallSchemaMismatch(value: unknown): boolean {
    return value === undefined || value === 'fail-attempt' || value === 'admit-as-violation';
}

function isToolCallEventShape(value: Record<string, unknown>): boolean {
    const call = value.call;
    if (!isRecord(call)) {
        return false;
    }
    return (
        isToolCallSchemaMismatch(value.schemaMismatch) &&
        typeof call.id === 'string' &&
        typeof call.name === 'string' &&
        isRecord(call.arguments) &&
        isJsonValue(call.arguments)
    );
}

function isProviderUsageCountersShape(usage: unknown): boolean {
    if (!isRecord(usage)) {
        return false;
    }
    if (
        !isUsageCounter(usage.inputTokens) ||
        !isUsageCounter(usage.outputTokens) ||
        !isUsageCounter(usage.cachedInputTokens) ||
        !isUsageCounter(usage.reasoningTokens)
    ) {
        return false;
    }
    if (usage.cacheWriteInputTokens !== undefined && !isUsageCounter(usage.cacheWriteInputTokens)) {
        return false;
    }
    return true;
}

function isUsageProvenance(value: unknown): boolean {
    return value === 'provider-reported' || value === 'versioned-estimate' || value === 'unavailable';
}

function assertEventRecord(value: unknown): asserts value is Record<string, unknown> {
    if (!isRecord(value)) {
        throwInvalidEventShape();
    }
}

function isUsageEventShape(value: Record<string, unknown>): boolean {
    if (value.mode !== 'delta' && value.mode !== 'cumulative-snapshot' && value.mode !== 'final') {
        return false;
    }
    if (!isProviderUsageCountersShape(value.usage)) {
        return false;
    }
    if (value.unavailableCounters !== undefined && !isValidUnavailableCounters(value.unavailableCounters)) {
        return false;
    }
    return isUsageProvenance(value.provenance);
}

function assertEventShape(value: unknown): asserts value is ModelProviderEvent {
    assertEventRecord(value);
    if (typeof value.type !== 'string') {
        throwInvalidEventShape();
    }
    if (isTextOrReasoningType(value.type)) {
        if (!isTextOrReasoningEventShape(value)) {
            throwInvalidEventShape();
        }
        return;
    }
    if (value.type === 'tool-call') {
        if (!isToolCallEventShape(value)) {
            throwInvalidEventShape();
        }
        return;
    }
    if (value.type === 'structured-output') {
        if (!isStructuredOutputEventShape(value)) {
            throwInvalidEventShape();
        }
        return;
    }
    if (value.type === 'usage') {
        if (!isUsageEventShape(value)) {
            throwInvalidEventShape();
        }
        return;
    }
    if (value.type === 'unknown') {
        if (typeof value.providerEventType !== 'string') {
            throwInvalidEventShape();
        }
        return;
    }
    throwInvalidEventShape();
}

function isSuccessfulFinishReason(reason: unknown): boolean {
    return reason === 'stop' || reason === 'length' || reason === 'cancelled';
}

function isFailedFinishReason(reason: unknown): boolean {
    return reason === 'error' || reason === 'refusal';
}

function isFailureDetailShape(value: Record<string, unknown>): boolean {
    return (
        typeof value.code === 'string' &&
        isValidIdentityPart(value.code) &&
        typeof value.retryable === 'boolean' &&
        typeof value.safeMessage === 'string' &&
        value.safeMessage.trim().length > 0
    );
}

function assertFinishRecord(value: unknown): asserts value is Record<string, unknown> {
    if (!isRecord(value) || typeof value.reason !== 'string') {
        throw new TypeError('Provider stream terminal has an invalid runtime shape.');
    }
}

function assertFinishShape(value: unknown): asserts value is ModelProviderFinish {
    assertFinishRecord(value);
    if (isSuccessfulFinishReason(value.reason)) {
        return;
    }
    if (!isFailedFinishReason(value.reason)) {
        throw new TypeError('Provider stream terminal has an invalid runtime shape.');
    }
    if (!isRecord(value.failure) || !isFailureDetailShape(value.failure)) {
        throw new TypeError('Provider stream terminal has an invalid runtime shape.');
    }
}

export function assertProviderStreamShape(kind: 'event', value: unknown): asserts value is ModelProviderEvent;
export function assertProviderStreamShape(kind: 'finish', value: unknown): asserts value is ModelProviderFinish;
export function assertProviderStreamShape(kind: 'event' | 'finish', value: unknown): void {
    if (kind === 'event') {
        assertEventShape(value);
        return;
    }
    assertFinishShape(value);
}
