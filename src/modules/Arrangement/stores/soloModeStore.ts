import { createStore } from '#/infra/store/createStore';

import { type SoloMode } from '../services/applySoloLogic';

// How a solo is heard: solo-in-place or pre-fader listen.
// Solo logic and the mode it reads stay together here. Runtime-only and
// memory-backed: the persisted choice is the Preferences `soloMode`, which
// `syncSoloModePreference` mirrors here.

export type SoloModeState = {
    soloMode: SoloMode;
};

export const defaultSoloModeState: SoloModeState = {
    soloMode: 'sip',
};

export const soloModeStore = createStore<SoloModeState>({
    initialData: defaultSoloModeState,
});
