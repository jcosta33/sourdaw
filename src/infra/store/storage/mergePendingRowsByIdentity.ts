type Row = Readonly<Record<string, unknown>>;

type MergePendingRowsInput = {
    baseRows: unknown;
    pendingRows: unknown;
    authorityRows: unknown;
    sameRow: (left: unknown, right: unknown) => boolean;
};

function rowsById(rows: unknown): Map<string, Row> | null {
    if (!Array.isArray(rows)) {
        return null;
    }
    const byId = new Map<string, Row>();
    for (const row of rows as unknown[]) {
        if (typeof row !== 'object' || row === null || Array.isArray(row)) {
            return null;
        }
        const id = (row as Row).id;
        if (typeof id !== 'string' || byId.has(id)) {
            return null;
        }
        byId.set(id, row as Row);
    }
    return byId;
}

/** Where a pending-only row goes: right after the nearest row before it in pending order already placed, else first. */
function indexAfterNearestPlacedPredecessor(
    placed: readonly Row[],
    pendingRows: readonly Row[],
    index: number
): number {
    for (let before = index - 1; before >= 0; before -= 1) {
        const placedIndex = placed.findIndex((candidate) => candidate.id === pendingRows[before]?.id);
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
    const kept: Row[] = [];
    for (const [id, authorityRow] of authority) {
        const baseRow = base.get(id);
        if (baseRow === undefined || !input.sameRow(authorityRow, baseRow)) {
            kept.push(authorityRow);
            continue;
        }
        const pendingRow = pending.get(id);
        if (pendingRow !== undefined) {
            kept.push(pendingRow);
        }
    }
    const pendingRows = [...pending.values()];
    for (const [index, pendingRow] of pendingRows.entries()) {
        const id = pendingRow.id as string;
        if (base.has(id) || authority.has(id)) {
            continue;
        }
        kept.splice(indexAfterNearestPlacedPredecessor(kept, pendingRows, index), 0, pendingRow);
    }
    return kept;
}
