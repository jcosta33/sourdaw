import { createStore } from '#/infra/store/createStore';

export type BrowserTabRequestState = {
    /** A browser tab something outside the browser asked for. The browser clears it once shown. */
    tab: 'project' | 'macros' | null;
};

export const browserTabRequestStore = createStore<BrowserTabRequestState>({
    initialData: { tab: null },
});
