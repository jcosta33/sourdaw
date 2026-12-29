import { browserTabRequestStore } from '../../../stores/browserTabRequestStore';

export function clearBrowserTabRequest(): void {
    browserTabRequestStore.set({ tab: null });
}
