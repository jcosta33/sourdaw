import { updateWorkspaceState } from '../../../repositories/updateWorkspaceState';
import { browserTabRequestStore } from '../../../stores/browserTabRequestStore';

/** Opens the browser panel on its Project Settings view. */
export function openBrowserProjectTab(): void {
    browserTabRequestStore.set({ tab: 'project' });
    updateWorkspaceState({ sidebarOpen: true });
}
