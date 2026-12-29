// Public contract surface for external-client admission.
// Re-exports only from files within this folder.
//
// Nothing here executes, commits or confirms: the surface is approval, refusal
// and read-only routing.

export { externalClientManifestPort } from './externalClientManifestPort';
export { enableExternalClientTransport } from './enableExternalClientTransport';
export { disableExternalClientTransport } from './disableExternalClientTransport';
export { setExternalClientActiveProject } from './setExternalClientActiveProject';
export { issueExternalClientGrant } from './issueExternalClientGrant';
export { revokeExternalClientGrant } from './revokeExternalClientGrant';
export { normalizeExternalClientContract } from './normalizeExternalClientContract';
export { admitExternalClientRequest } from './admitExternalClientRequest';
export { runCliClientRequest } from './runCliClientRequest';
