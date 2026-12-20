import { mergePendingRowsByIdentity } from './mergePendingRowsByIdentity';

type DurableFields = Readonly<Record<string, unknown>>;

type RebaseDurableFieldsInput = {
    base: DurableFields;
    pending: DurableFields;
    authority: DurableFields;
    sameValue: (left: unknown, right: unknown) => boolean;
};

function isScalarField(value: unknown): boolean {
    return typeof value !== 'object' || value === null;
}

/**
 * The durable fields a pending write keeps over fresh document authority,
 * decided field by field, three ways against the base the write was derived
 * from. A document value equal to the base means nobody else touched the
 * field, so the write's value stands (a nested edit included); else a field
 * the write did not change takes the document; else both changed it, and a
 * scalar keeps the write's value while a list of rows carrying unique string
 * `id`s merges row by row (`mergePendingRowsByIdentity`, issue 7488: a row the
 * document changed takes the document, every other row takes the write's
 * version) and any other nested value takes the document, because merging
 * those needs the identity-aware `rebasePending` a store supplies (issue 5521).
 * Fields absent from the result are the ones the document owns.
 */
export function rebaseDurableFields(input: RebaseDurableFieldsInput): Record<string, unknown> {
    const { base, pending, authority, sameValue } = input;
    const keptFromWrite = Object.entries(pending).flatMap(([field, pendingField]): [string, unknown][] => {
        const baseField = base[field];
        const authorityField = authority[field];
        if (!Object.hasOwn(authority, field) || sameValue(authorityField, baseField)) {
            return [[field, pendingField]];
        }
        if (sameValue(pendingField, baseField)) {
            return [];
        }
        if (isScalarField(pendingField)) {
            return [[field, pendingField]];
        }
        const mergedRows = mergePendingRowsByIdentity({
            baseRows: baseField,
            pendingRows: pendingField,
            authorityRows: authorityField,
            sameRow: sameValue,
        });
        return mergedRows ? [[field, mergedRows]] : [];
    });
    return Object.fromEntries(keptFromWrite);
}
