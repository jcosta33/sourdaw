// Public contract surface for cross-module store access.
// Re-exports only from files within this folder.

export { workspaceStore, defaultWorkspaceState } from './workspaceStore';
export type { WorkspaceState, EditingTool } from './workspaceStore';
export { toolSwapStore } from './toolSwapStore';

export { undoHistoryFocusRequestStore } from './undoHistoryFocusRequestStore';

export { alphaNoticeStore } from './alphaNoticeStore';

export { engineFallbackNoticeStore } from './engineFallbackNoticeStore';

export { safeStartPromptStore } from './safeStartStore';
export type { SafeStartPluginSummary, SafeStartPromptState } from './safeStartStore';
