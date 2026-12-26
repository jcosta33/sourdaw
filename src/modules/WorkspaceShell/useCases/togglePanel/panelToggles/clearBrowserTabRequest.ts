import { browserTabRequestStore } from '../../../stores/browserTabRequestStore';

export const clearBrowserTabRequest = (): void => {
    browserTabRequestStore.set({ tab: null });
};
