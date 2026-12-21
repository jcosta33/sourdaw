import {
    MODEL_PROVIDER_USAGE_COUNTER_NAMES,
    type ModelProviderEvent,
    type ModelProviderFinish,
    type ModelProviderUsageCounterName,
} from '../../models/ModelProviderProtocol';
import { isJsonValue } from '../../validators/matchesJsonSchema';

const MAX_IGNORED_PROVIDER_EVENTS = 64;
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

function assertEventShape(value: unknown): asserts value is ModelProviderEvent {
    if (!isRecord(value) || typeof value.type !== 'string') {
        throw new TypeError('Provider stream event has an invalid runtime shape.');
    }
    if (value.type === 'text' || value.type === 'reasoning') {
        if ((value.mode !== 'delta' && value.mode !== 'cumulative-snapshot') || typeof value.text !== 'string') {
            throw new TypeError('Provider stream event has an invalid runtime shape.');
        }
        return;
    }
    if (value.type === 'tool-call') {
        if (
            (value.schemaMismatch !== undefined &&
                value.schemaMismatch !== 'fail-attempt' &&
                value.schemaMismatch !== 'admit-as-violation') ||
            !isRecord(value.call) ||
            typeof value.call.id !== 'string' ||
            typeof value.call.name !== 'string' ||
            !isRecord(value.call.arguments) ||
            !isJsonValue(value.call.arguments)
        ) {
            throw new TypeError('Provider stream event has an invalid runtime shape.');
        }
        return;
    }
    if (value.type === 'structured-output') {
        if (!('value' in value) || !isJsonValue(value.value)) {
            throw new TypeError('Provider stream event has an invalid runtime shape.');
        }
        return;
    }
    if (value.type === 'usage') {
        if (
            (value.mode !== 'delta' && value.mode !== 'cumulative-snapshot' && value.mode !== 'final') ||
            !isRecord(value.usage) ||
            !isUsageCounter(value.usage.inputTokens) ||
            !isUsageCounter(value.usage.outputTokens) ||
            !isUsageCounter(value.usage.cachedInputTokens) ||
            (value.usage.cacheWriteInputTokens !== undefined && !isUsageCounter(value.usage.cacheWriteInputTokens)) ||
            !isUsageCounter(value.usage.reasoningTokens) ||
            (value.unavailableCounters !== undefined && !isValidUnavailableCounters(value.unavailableCounters)) ||
            (value.provenance !== 'provider-reported' &&
                value.provenance !== 'versioned-estimate' &&
                value.provenance !== 'unavailable')
        ) {
            throw new TypeError('Provider stream event has an invalid runtime shape.');
        }
        return;
    }
    if (value.type === 'unknown') {
        if (typeof value.providerEventType !== 'string') {
            throw new TypeError('Provider stream event has an invalid runtime shape.');
        }
        return;
    }
    throw new TypeError('Provider stream event has an invalid runtime shape.');
}

function assertFinishShape(value: unknown): asserts value is ModelProviderFinish {
    if (!isRecord(value) || typeof value.reason !== 'string') {
        throw new TypeError('Provider stream terminal has an invalid runtime shape.');
    }
    if (value.reason === 'stop' || value.reason === 'length' || value.reason === 'cancelled') {
        return;
    }
    if (value.reason !== 'error' && value.reason !== 'refusal') {
        throw new TypeError('Provider stream terminal has an invalid runtime shape.');
    }
    if (
        !isRecord(value.failure) ||
        typeof value.failure.code !== 'string' ||
        !isValidIdentityPart(value.failure.code) ||
        typeof value.failure.retryable !== 'boolean' ||
        typeof value.failure.safeMessage !== 'string' ||
        value.failure.safeMessage.trim().length === 0
    ) {
        throw new TypeError('Provider stream terminal has an invalid runtime shape.');
    }
}

export function assertProviderStreamShape(
    kind: 'event',
    value: unknown
): asserts value is ModelProviderEvent;
export function assertProviderStreamShape(
    kind: 'finish',
    value: unknown
): asserts value is ModelProviderFinish;
export function assertProviderStreamShape(kind: 'event' | 'finish', value: unknown): void {
    if (kind === 'event') {
        assertEventShape(value);
        return;
    }
    assertFinishShape(value);
}
