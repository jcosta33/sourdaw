import { createStore } from '#/infra/store/createStore';

import { type EditingTool } from '../models/EditingTool';
import { defaultWorkspaceState, type WorkspaceState } from '../models/WorkspaceState';

export { defaultWorkspaceState };

// Public state types live on the stores barrel; use-case barrels must not
// re-export types.
export type { WorkspaceState, EditingTool };

export const workspaceStore = createStore<WorkspaceState>({
    initialData: defaultWorkspaceState,
});
