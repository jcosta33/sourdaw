import { createStore } from '#/infra/store/createStore';
import { getPlatformCapabilities } from '#/utils/platformCapabilities';

import { type WebMidiState } from '../models/WebMidiTypes';

export const defaultWebMidiState: WebMidiState = {
    isSupported: false,
    inputs: [],
    selectedInputId: null,
    enumerationError: null,
    accessDenied: false,
    enumerationCompleted: false,
};

export const webMidiStore = createStore<WebMidiState>({
    initialData: { ...defaultWebMidiState, isSupported: getPlatformCapabilities().hasMidiInput },
});
