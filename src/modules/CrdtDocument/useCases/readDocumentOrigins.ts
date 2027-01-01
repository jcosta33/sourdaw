import { type Doc, type Heads, getChangesMetaSince } from '@automerge/automerge';

/**
 * The sorted hashes of the changes in `doc` that depend on nothing, among those
 * not already covered by `since`. Copies of one project keep the same origins,
 * so a document with other origins was created separately.
 */
export function readDocumentOrigins(doc: Doc<unknown>, since: Heads = []): string[] {
    return getChangesMetaSince(doc, since)
        .filter((meta) => meta.deps.length === 0)
        .map((meta) => meta.hash)
        .toSorted();
}
