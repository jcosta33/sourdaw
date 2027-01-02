import { createStore } from '#/infra/store/createStore';

import {
    defaultNativeAudioSettingsState,
    type NativeAudioSettingsState,
} from '../models/NativeAudioDeviceSettings';

export const nativeAudioSettingsStore = createStore<NativeAudioSettingsState>({
    initialData: defaultNativeAudioSettingsState,
});
