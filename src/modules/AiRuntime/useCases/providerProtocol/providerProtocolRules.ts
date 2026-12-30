import { AGENT_DATA_CATEGORIES, type AgentDataCategory } from '../../models/AgentDataPolicy';

const MAX_PROVIDER_ID_LENGTH = 256;

function hasAdmissibleRemoteDataCategories(categories: unknown): categories is AgentDataCategory[] {
    return (
        Array.isArray(categories) &&
        categories.length > 0 &&
        categories.every((category: unknown) => (AGENT_DATA_CATEGORIES as readonly unknown[]).includes(category)) &&
        new Set(categories).size === categories.length
    );
}

function stringifyProviderPayload(value: unknown): string | undefined {
    return JSON.stringify(value);
}

function encodedJsonBytes(value: unknown): number {
    let serialized: string | undefined;
    try {
        serialized = stringifyProviderPayload(value);
    } catch {
        throw new TypeError('Provider stream payload is not valid bounded JSON.');
    }
    if (serialized === undefined) {
        throw new TypeError('Provider stream payload is not valid bounded JSON.');
    }
    return new TextEncoder().encode(serialized).byteLength;
}

function isValidIdentityPart(value: string): boolean {
    return value.trim().length > 0 && value.length <= MAX_PROVIDER_ID_LENGTH;
}

export const providerProtocolRules = {
    MAX_PROVIDER_ID_LENGTH,
    hasAdmissibleRemoteDataCategories,
    encodedJsonBytes,
    isValidIdentityPart,
};
