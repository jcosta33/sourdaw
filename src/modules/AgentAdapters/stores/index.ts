// Public contract surface for cross-module store access.
// Re-exports only from files within this folder.
//
// Read-only for foreign modules: enabling a transport, issuing a grant and
// revoking one are use cases, because every one of them is an approval.

export { externalClientSessionStore, resetExternalClientSession } from './externalClientSessionStore';
export type { ExternalClientSessionState } from './externalClientSessionStore';
