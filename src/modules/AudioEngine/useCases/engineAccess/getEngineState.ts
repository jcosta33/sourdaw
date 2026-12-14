import { type AudioEngineState } from '../../models/AudioEngineState';

import { readAudioEngine } from './readAudioEngine';

export function getEngineState(): AudioEngineState {
    return readAudioEngine().getState();
}
