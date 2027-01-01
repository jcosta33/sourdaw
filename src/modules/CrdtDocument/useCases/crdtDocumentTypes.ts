/**
 * Re-export of the canonical CRDT document types.
 *
 * The model layer owns these types, and the repository layer may import the
 * model but not use cases. This barrel keeps use-case-relative callers working
 * without duplicating the definitions — change the types in one place.
 */
export * from '../models/CrdtDocumentTypes';
