/**
 * A key-order-independent form of a JSON value, for comparing what two calls or commands state. It writes
 * `undefined` inside arrays, unlike the one in `#/utils/canonicalDigest`.
 */
export function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) {
        return `[${value.map(canonicalJson).join(',')}]`;
    }
    if (typeof value === 'object' && value !== null) {
        const record = value as Readonly<Record<string, unknown>>;
        return `{${Object.keys(record)
            .sort()
            .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
            .join(',')}}`;
    }
    // `String` because `JSON.stringify` returns undefined for an undefined value, which its type does not say.
    return String(JSON.stringify(value));
}
