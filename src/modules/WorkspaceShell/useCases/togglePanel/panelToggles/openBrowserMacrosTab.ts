import { updateWorkspaceState } from '../../../repositories/updateWorkspaceState';
import { browserTabRequestStore } from '../../../stores/browserTabRequestStore';

/** Opens the browser panel on its Macros tab. */
export const openBrowserMacrosTab = (): void => {
    browserTabRequestStore.set({ tab: 'macros' });
    updateWorkspaceState({ sidebarOpen: true });
};
