/**
 * Stands for "no base-capture snapshot was provided". It propagates through
 * the recursion so an undecided caller keeps the deletion-respecting behavior
 * at every depth, never the seed write.
 */
export const uncapturedDocumentPresence = Symbol('uncaptured document presence');

export type CapturedCollectionPresence = {
    readonly uniqueRowByIdentity: ReadonlyMap<string, unknown>;
    readonly duplicateIdentities: ReadonlySet<string>;
    readonly absenceProven: boolean;
};

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Index captured rows without discarding uniquely identifiable members when
 * another row in the snapshot is duplicated or unidentifiable (#6883).
 * Ambiguous, unidentifiable, or non-array snapshots stay uncertain rather than
 * reading as proven absence, so peer-deleted rows are not resurrected.
 */
export function indexCapturedCollectionPresence(
    presence: unknown,
    identify: (row: Record<string, unknown>) => string | null
): CapturedCollectionPresence {
    const uniqueRowByIdentity = new Map<string, unknown>();
    const duplicateIdentities = new Set<string>();
    if (presence === undefined) {
        return { uniqueRowByIdentity, duplicateIdentities, absenceProven: true };
    }
    if (presence === uncapturedDocumentPresence || !Array.isArray(presence)) {
        return { uniqueRowByIdentity, duplicateIdentities, absenceProven: false };
    }
    let absenceProven = true;
    for (const row of presence) {
        if (!isUnknownRecord(row)) {
            absenceProven = false;
            continue;
        }
        const identity = identify(row);
        if (identity === null) {
            absenceProven = false;
            continue;
        }
        if (duplicateIdentities.has(identity)) {
            continue;
        }
        if (uniqueRowByIdentity.has(identity)) {
            uniqueRowByIdentity.delete(identity);
            duplicateIdentities.add(identity);
            continue;
        }
        uniqueRowByIdentity.set(identity, row);
    }
    return { uniqueRowByIdentity, duplicateIdentities, absenceProven };
}

export function capturedRowPresence(collectionPresence: CapturedCollectionPresence, identity: string): unknown {
    if (collectionPresence.uniqueRowByIdentity.has(identity)) {
        return collectionPresence.uniqueRowByIdentity.get(identity);
    }
    if (collectionPresence.duplicateIdentities.has(identity) || !collectionPresence.absenceProven) {
        return uncapturedDocumentPresence;
    }
    return undefined;
}

export function wasRowCapturedOrUncertain(collectionPresence: CapturedCollectionPresence, identity: string): boolean {
    return (
        !collectionPresence.absenceProven ||
        collectionPresence.uniqueRowByIdentity.has(identity) ||
        collectionPresence.duplicateIdentities.has(identity)
    );
}
