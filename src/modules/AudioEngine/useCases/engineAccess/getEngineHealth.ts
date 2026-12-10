import { readAudioEngine } from './readAudioEngine';

import type { AudioEngineHealth } from '../../models/AudioEngineState';

export function getEngineHealth(): AudioEngineHealth {
    return readAudioEngine().getHealth();
}
