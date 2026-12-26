/**
 * Counts Unicode code points in `value` without allocating per character, matching JSON Schema's
 * `minLength` / `maxLength` semantics (each astral surrogate pair counts as one; lone surrogates
 * count as one each).
 */
export function countCodePoints(value: string): number {
    let count = 0;
    let index = 0;
    while (index < value.length) {
        const codePoint = value.codePointAt(index);
        index += codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
        count += 1;
    }
    return count;
}
