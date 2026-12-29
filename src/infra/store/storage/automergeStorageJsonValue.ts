/**
 * Detach a value for the Automerge storage wire format.
 *
 * JSON's own conversion is the contract here, not a convenience clone: it
 * detaches Automerge proxy values, drops `undefined` object fields that
 * Automerge refuses to store, and converts non-finite numbers to `null`.
 * `structuredClone` preserves `undefined` and therefore cannot replace it.
 * Keeping the conversion in one boundary also keeps every owner on the same
 * JSON-compatible result.
 */
export function detachAutomergeJsonValue<Value>(value: Value): Value {
    const serialized: unknown = JSON.stringify(value);
    if (typeof serialized !== 'string') {
        return value;
    }
    const parsed: unknown = JSON.parse(serialized);
    return parsed as Value;
}

/** Parse a string this storage boundary already serialized in JSON form. */
export function parseAutomergeJsonValue(serialized: string): unknown {
    return JSON.parse(serialized);
}
