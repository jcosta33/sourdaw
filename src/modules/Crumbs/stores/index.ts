// Public contract surface for cross-module store access.
//
// Read-only: the mirror and its reader. Writing an attachment is a use case
// (`markCrumbsEngineAttached`, `retractEveryCrumbsEngineAttachment`), because a
// foreign module mutates through this module's use cases rather than its store
// mutators.

export { crumbsEngineAttachmentStore, readAttachedCrumbsInstanceIds } from './crumbsEngineAttachmentStore';
export { setCrumbsEventBus } from './crumbsEventBus';
export { subscribeToCrumbsSamples } from './subscribeToCrumbsSamples';
