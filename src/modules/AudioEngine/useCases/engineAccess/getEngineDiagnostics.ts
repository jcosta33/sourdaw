import { readAudioEngine } from './readAudioEngine';

import type { AudioEngineDiagnostics } from '../../models/AudioEngineState';

export function getEngineDiagnostics(): AudioEngineDiagnostics {
    return readAudioEngine().getDiagnostics();
}
