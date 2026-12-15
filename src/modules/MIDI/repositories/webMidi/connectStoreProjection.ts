import { webMidiStore } from '../../stores/webMidiStore';

import { getState } from './getState';
import { webMidiRuntime } from './state';
import { subscribe } from './subscribe';

export function connectStoreProjection(): void {
    if (webMidiRuntime.storeProjectionDispose) {
        return;
    }
    webMidiRuntime.storeProjectionDispose = subscribe(() => webMidiStore.set(getState()));
    webMidiStore.set(getState());
}
