/** A key-order-independent form of a call's arguments, for comparing the change two calls make. */
export function canonicalGroundingJson(value: unknown): string {
    if (Array.isArray(value)) {
        return `[${value.map(canonicalGroundingJson).join(',')}]`;
    }
    if (typeof value === 'object' && value !== null) {
        const record = value as Readonly<Record<string, unknown>>;
        return `{${Object.keys(record)
            .sort()
            .map((key) => `${JSON.stringify(key)}:${canonicalGroundingJson(record[key])}`)
            .join(',')}}`;
    }
    // `String` because `JSON.stringify` returns undefined for an undefined value, which its type does not say.
    return String(JSON.stringify(value));
}
