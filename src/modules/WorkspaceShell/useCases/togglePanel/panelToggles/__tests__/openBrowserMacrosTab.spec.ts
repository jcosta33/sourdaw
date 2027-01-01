import { describe, it, expect, vi, beforeEach } from 'vitest';

import { browserTabRequestStore } from '../../../../stores/browserTabRequestStore';
import { openBrowserMacrosTab } from '../openBrowserMacrosTab';

const updateWorkspaceState = vi.hoisted(() => vi.fn());

vi.mock('../../../../repositories/updateWorkspaceState', () => ({ updateWorkspaceState }));

describe('openBrowserMacrosTab', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        browserTabRequestStore.set({ tab: null });
    });

    it('asks the browser for its Macros view and opens the panel', () => {
        openBrowserMacrosTab();

        expect(browserTabRequestStore.value?.tab).toBe('macros');
        expect(updateWorkspaceState).toHaveBeenCalledExactlyOnceWith({ sidebarOpen: true });
    });
});
