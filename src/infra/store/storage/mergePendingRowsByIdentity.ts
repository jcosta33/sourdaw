type Row = Readonly<Record<string, unknown>>;
type IdentifiedRow = readonly [id: string, row: Row];

type MergePendingRowsInput = {
    baseRows: unknown;
    pendingRows: unknown;
    authorityRows: unknown;
    sameRow: (left: unknown, right: unknown) => boolean;
};

function isRow(value: unknown): value is Row {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rowsById(rows: unknown): Map<string, Row> | null {
    if (!Array.isArray(rows)) {
        return null;
    }
    const byId = new Map<string, Row>();
    for (const row of rows) {
        if (!isRow(row)) {
            return null;
        }
        const id = row.id;
        if (typeof id !== 'string' || byId.has(id)) {
            return null;
        }
        byId.set(id, row);
    }
    return byId;
}

/** Where a pending-only row goes: right after the nearest row before it in pending order already placed, else first. */
function indexAfterNearestPlacedPredecessor(
    placed: readonly IdentifiedRow[],
    pendingRows: readonly IdentifiedRow[],
    index: number
): number {
    for (let before = index - 1; before >= 0; before -= 1) {
        const placedIndex = placed.findIndex(([id]) => id === pendingRows[before]?.[0]);
        if (placedIndex >= 0) {
            return placedIndex + 1;
        }
    }
    return 0;
}

/**
 * A pending write's rows laid over the document's rows, row by row on the
 * `id` each row carries, three ways against the rows the write was derived
 * from (issue 7488). A row the document changed or added takes the document,
 * the rule a field both sides changed already follows; every other row takes
 * the write's version, its edit, its removal, or its addition. The rows keep
 * the document's order; a row only the write added goes right after the
 * nearest row before it in the write's order that is already placed.
 *
 * Null when any side is not a list of rows with unique string ids, so the
 * caller keeps the document's list whole.
 */
export function mergePendingRowsByIdentity(input: MergePendingRowsInput): Row[] | null {
    const base = rowsById(input.baseRows);
    const pending = rowsById(input.pendingRows);
    const authority = rowsById(input.authorityRows);
    if (!base || !pending || !authority) {
        return null;
    }
    const kept: IdentifiedRow[] = [];
    for (const [id, authorityRow] of authority) {
        const baseRow = base.get(id);
        if (baseRow === undefined || !input.sameRow(authorityRow, baseRow)) {
            kept.push([id, authorityRow]);
            continue;
        }
        const pendingRow = pending.get(id);
        if (pendingRow !== undefined) {
            kept.push([id, pendingRow]);
        }
    }
    const pendingEntries = [...pending];
    for (const [index, entry] of pendingEntries.entries()) {
        const [id] = entry;
        if (base.has(id) || authority.has(id)) {
            continue;
        }
        kept.splice(indexAfterNearestPlacedPredecessor(kept, pendingEntries, index), 0, entry);
    }
    return kept.map(([, row]) => row);
}
