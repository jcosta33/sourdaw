import { useStore } from '#/infra/store/useStore';
import { workspaceStore, defaultWorkspaceState, type WorkspaceState } from '#/modules/WorkspaceShell/stores';

export const useWorkspaceState = (): WorkspaceState => {
    return useStore(workspaceStore, defaultWorkspaceState);
};
