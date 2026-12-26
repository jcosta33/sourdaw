/** A plain copy of a document row, keeping its numbers (including -0) exact. */
export function copyDocumentValue(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(copyDocumentValue);
    }
    if (typeof value === 'object' && value !== null) {
        const copy: Record<string, unknown> = {};
        for (const [key, entry] of Object.entries(value)) {
            copy[key] = copyDocumentValue(entry);
        }
        return copy;
    }
    return value;
}

/** The row a moved identity is placed as: the reconciled document row, else the desired new row. */
export function rowToReinsert(
    identity: string,
    desiredRow: unknown,
    reconciledRows: ReadonlyMap<string, unknown>
): unknown {
    const reconciled = reconciledRows.get(identity);
    return reconciled === undefined ? desiredRow : copyDocumentValue(reconciled);
}
