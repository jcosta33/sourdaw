import { readAudioEngine } from './readAudioEngine';

import { readAudioEngine } from './readAudioEngine';

export function getAudioContext(): AudioContext {
    return readAudioEngine().context;
}
